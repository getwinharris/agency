import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";

const fixture = new URL("./worker.mjs", import.meta.url);
const revision = "a".repeat(40);
function child(root, op, args = []) {
  const proc = fork(fixture, [root, op, "account-a", "business-a", ...args], {
    silent: true, execArgv: [],
  });
  let stdout = "", stderr = "";
  proc.stdout.on("data", d => { stdout += d; });
  proc.stderr.on("data", d => { stderr += d; });
  const done = new Promise((resolve, reject) => {
    proc.on("error", reject);
    proc.on("close", (code, signal) => resolve({code, signal, stdout, stderr}));
  });
  return {proc, done};
}
async function call(root, op, ...args) {
  const r = await child(root, op, args).done;
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout);
}
async function killAt(root, phase) {
  const {proc, done} = child(root, "advance", ["project-a", revision, phase]);
  const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
  let reached = false;
  proc.on("message", msg => {
    assert.equal(msg, phase);
    reached = true;
    proc.kill("SIGKILL");
  });
  try {
    const result = await done;
    assert.equal(reached, true, result.stderr);
    assert.equal(result.signal, "SIGKILL");
  } finally {
    clearTimeout(timer);
  }
}
async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), "agency-durable-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  return root;
}

test("survives killed workers after build and provider commit without repeating either effect", async t => {
  const root = await sandbox(t);
  await killAt(root, "after-build");
  const preview = await call(root, "advance", "project-a", revision);
  assert.equal(preview.state, "awaiting-approval");
  assert.equal(preview.builds, 1);
  assert.equal(preview.effects, 0);
  await call(root, "approve", "project-a", revision, preview.preview);
  await killAt(root, "after-provider");
  const ambiguous = await call(root, "status", "project-a", revision);
  assert.equal(ambiguous.state, "deploying");
  assert.equal(ambiguous.effects, 1);
  assert.equal(ambiguous.deployment, null);
  const recovered = await call(root, "advance", "project-a", revision);
  assert.equal(recovered.state, "verified");
  assert.equal(recovered.effects, 1);
  assert.equal(recovered.builds, 1);
  assert.ok(recovered.deployment);
  assert.deepEqual(await call(root, "advance", "project-a", revision), recovered);
});

test("rejects stale or cross-project preview approvals and isolates identical source", async t => {
  const root = await sandbox(t);
  const a = await call(root, "advance", "project-a", revision);
  const b = await call(root, "advance", "project-b", revision);
  assert.notEqual(a.preview, b.preview);
  assert.notEqual(a.operation, b.operation);
  for (const wrong of [a.preview, "f".repeat(64)]) {
    const bad = await child(root, "approve", ["project-b", revision, wrong]).done;
    assert.notEqual(bad.code, 0);
    assert.match(bad.stderr, /preview does not match/);
  }
  await call(root, "approve", "project-a", revision, a.preview);
  assert.equal((await call(root, "advance", "project-b", revision)).effects, 0);
  assert.equal((await call(root, "advance", "project-a", revision)).state, "verified");
});

test("concurrent approved resumes converge on one provider effect and one receipt", async t => {
  const root = await sandbox(t);
  const p = await call(root, "advance", "project-a", revision);
  await call(root, "approve", "project-a", revision, p.preview);
  const results = await Promise.all(Array.from({length: 5}, () =>
    call(root, "advance", "project-a", revision)));
  for (const x of results) {
    assert.equal(x.state, "verified");
    assert.equal(x.effects, 1);
    assert.equal(x.deployment, results[0].deployment);
  }
});

test("denial is final and a different revision requires a new approval", async t => {
  const root = await sandbox(t);
  const p = await call(root, "advance", "project-a", revision);
  assert.equal((await call(root, "deny", "project-a", revision, p.preview)).state, "denied");
  const denied = await call(root, "advance", "project-a", revision);
  assert.equal(denied.state, "denied");
  assert.equal(denied.effects, 0);
  const another = await call(root, "advance", "project-a", "b".repeat(40));
  assert.equal(another.state, "awaiting-approval");
  assert.notEqual(another.preview, p.preview);
  assert.equal(another.effects, 0);
});

test("fail closed when the provider ledger is replaced after an ambiguous deployment", async t => {
  const root = await sandbox(t);
  const p = await call(root, "advance", "project-a", revision);
  await call(root, "approve", "project-a", revision, p.preview);
  await killAt(root, "after-provider");
  await rename(join(root, "provider.sqlite"), join(root, "detached.sqlite"));
  await writeFile(join(root, "provider.sqlite"), "");
  const blocked = await child(root, "advance", ["project-a", revision]).done;
  assert.notEqual(blocked.code, 0);
  assert.match(blocked.stderr, /Provider reconciliation unavailable/);
  await rm(join(root, "provider.sqlite"));
  await rename(join(root, "detached.sqlite"), join(root, "provider.sqlite"));
  const recovered = await call(root, "advance", "project-a", revision);
  assert.equal(recovered.state, "verified");
  assert.equal(recovered.effects, 1);
});

test("Chromium renders the exact preview and verified deployment", {
  skip: !process.env.BAPX_FIXTURE_CHROME && "set BAPX_FIXTURE_CHROME to a Chromium binary",
}, async t => {
  const root = await sandbox(t);
  const preview = await call(root, "advance", "project-a", revision);
  async function render(command, deployment) {
    const {proc, done} = child(root, command, ["project-a", revision]);
    try {
      const url = await new Promise((resolve, reject) => {
        let buffer = "";
        const timer = setTimeout(() => reject(new Error("Fixture did not start")), 5000);
        proc.stdout.on("data", data => {
          buffer += data;
          if (buffer.includes("\n")) {
            clearTimeout(timer);
            resolve(buffer.split("\n", 1)[0]);
          }
        });
        done.then(result => {
          clearTimeout(timer);
          reject(new Error(result.stderr || "Fixture server exited"));
        }, reject);
      });
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      const response = await fetch(url, {signal: AbortSignal.timeout(3000)});
      assert.equal(response.headers.get("x-fixture-deployment"), deployment);
      assert.equal(response.headers.get("x-fixture-artifact"), preview.artifact);
      await response.text();
      const {stdout} = await promisify(execFile)(process.env.BAPX_FIXTURE_CHROME, [
        "--headless", "--disable-background-networking", "--no-first-run",
        `--user-data-dir=${join(root, command + "-chrome")}`, "--dump-dom", url,
      ], {timeout: 15000});
      assert.match(stdout, /<h1>Verified fixture<\/h1>/);
      assert.match(stdout, /<p>project-a<\/p>/);
      assert.ok(stdout.includes(`<code>${revision}</code>`));
    } finally {
      proc.kill("SIGTERM");
      await done;
    }
  }
  await render("serve-preview", "preview");
  await call(root, "approve", "project-a", revision, preview.preview);
  const result = await call(root, "advance", "project-a", revision);
  assert.equal(result.state, "verified");
  await render("serve", result.deployment);
});

test("a same-identity provider with missing receipt cannot silently republish", async t => {
  const root = await sandbox(t);
  const p = await call(root, "advance", "project-a", revision);
  await call(root, "approve", "project-a", revision, p.preview);
  await killAt(root, "after-provider");
  const provider = new DatabaseSync(join(root, "provider.sqlite"));
  provider.prepare("DELETE FROM effects WHERE operation=?").run(p.operation);
  provider.close();
  const result = await child(root, "advance", ["project-a", revision]).done;
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /Missing provider receipt/);
  assert.equal((await call(root, "status", "project-a", revision)).effects, 0);
});
