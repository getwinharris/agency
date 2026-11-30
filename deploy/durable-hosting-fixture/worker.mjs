import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const [root, command, account, business, project, revision, option] = process.argv.slice(2);
const slug = /^[a-z0-9][a-z0-9-]{0,62}$/;
if (![account, business, project].every(value => typeof value === "string" && slug.test(value)) ||
    !/^[a-f0-9]{40}$/.test(revision ?? "") || !root ||
    !["advance", "status", "approve", "deny", "serve", "serve-preview"].includes(command)) {
  throw new Error("Expected fixture directory, action, account, business, project, and full revision");
}
if (command === "advance" && option && !["after-build", "after-provider"].includes(option)) {
  throw new Error("Unknown fault checkpoint");
}

const digest = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const scope = [account, business, project, revision];
const runId = digest("run", ...scope);
const operation = digest("deploy", runId);
const html = `<!doctype html><meta charset="utf-8"><title>Agency hosting fixture</title><h1>Verified fixture</h1><p>${project}</p><code>${revision}</code>`;
const artifact = digest("artifact", revision, html);
const preview = digest("preview", runId, artifact);

const db = new DatabaseSync(join(root, "runs.sqlite"));
db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS runs (
    key TEXT PRIMARY KEY, state TEXT NOT NULL, artifact TEXT, preview TEXT,
    approval TEXT, deployment TEXT, body TEXT, builds INTEGER NOT NULL DEFAULT 0
  ); CREATE TABLE IF NOT EXISTS marker (slot INTEGER PRIMARY KEY, identity TEXT NOT NULL);`);
const providerFile = join(root, "provider.sqlite");
const provider = new DatabaseSync(providerFile);
provider.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
  CREATE TABLE IF NOT EXISTS effects (
    operation TEXT PRIMARY KEY, run TEXT NOT NULL, artifact TEXT NOT NULL,
    deployment TEXT NOT NULL, body TEXT NOT NULL
  ); CREATE TABLE IF NOT EXISTS marker (slot INTEGER PRIMARY KEY, identity TEXT NOT NULL);`);

function transaction(store, fn) {
  store.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    store.exec("COMMIT");
    return result;
  } catch (error) {
    store.exec("ROLLBACK");
    throw error;
  }
}
const providerIdentity = transaction(provider, () => {
  provider.prepare("INSERT OR IGNORE INTO marker VALUES (1,?)").run(randomUUID());
  return provider.prepare("SELECT identity FROM marker WHERE slot=1").get().identity;
});
transaction(db, () => {
  db.prepare("INSERT OR IGNORE INTO marker VALUES (1,?)").run(providerIdentity);
  if (db.prepare("SELECT identity FROM marker WHERE slot=1").get().identity !== providerIdentity) {
    throw new Error("Provider reconciliation unavailable; refusing to repeat a possible deployment");
  }
});
const run = () => db.prepare("SELECT * FROM runs WHERE key=?").get(runId);
const effect = () => provider.prepare("SELECT * FROM effects WHERE operation=?").get(operation);
function assertEffect(row) {
  if (!row || row.run !== runId || row.artifact !== artifact ||
      row.deployment !== digest("receipt", operation, artifact) || row.body !== html) {
    throw new Error("Provider receipt does not match the approved scope and artifact");
  }
  return row;
}
async function reconcile() {
  // Another worker may be issuing the already-claimed operation. A missing
  // receipt is ambiguous, so a follower may wait briefly but cannot reissue.
  const deadline = Date.now() + 1000;
  do {
    const existing = effect();
    if (existing) return assertEffect(existing);
    await delay(25);
  } while (Date.now() < deadline);
  throw new Error("Missing provider receipt; refusing to deploy again");
}
function view() {
  const row = run();
  return {run: runId, operation, project, revision, state: row?.state ?? "absent",
    artifact: row?.artifact ?? null, preview: row?.preview ?? null,
    deployment: row?.deployment ?? null, builds: row?.builds ?? 0, effects: effect() ? 1 : 0};
}
async function crashPoint(phase) {
  if (phase !== option) return;
  if (!process.send) throw new Error("A fault checkpoint requires an IPC test supervisor");
  process.send(phase);
  await new Promise(resolve => process.once("disconnect", resolve));
  throw new Error("Fault supervisor disconnected without killing worker");
}
function serve(row) {
  return createServer((req, res) => {
    if (req.method !== "GET" || req.url !== "/") {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, {"content-type": "text/html; charset=utf-8",
      "x-fixture-artifact": row.artifact, "x-fixture-deployment": row.deployment});
    res.end(row.body);
  });
}
async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return `http://127.0.0.1:${server.address().port}/`;
}
async function verify(row) {
  const server = serve(row);
  try {
    const url = await listen(server);
    const response = await fetch(url, {redirect: "error", signal: AbortSignal.timeout(3000)});
    if (!response.ok || response.headers.get("x-fixture-artifact") !== artifact ||
        response.headers.get("x-fixture-deployment") !== row.deployment ||
        await response.text() !== html) throw new Error("Served fixture mismatched the approved deployment");
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

if (command === "approve" || command === "deny") {
  transaction(db, () => {
    const row = run();
    if (row?.state !== "awaiting-approval" || row.preview !== option || row.preview !== preview) {
      throw new Error("Current preview does not match the requested approval");
    }
    db.prepare("UPDATE runs SET state=?, approval=? WHERE key=?")
      .run(command === "approve" ? "approved" : "denied", command === "approve" ? option : null, runId);
  });
} else if (command === "advance") {
  const built = transaction(db, () => {
    const result = db.prepare(
      "INSERT OR IGNORE INTO runs (key,state,artifact,body,builds) VALUES (?,'built',?,?,1)"
    ).run(runId, artifact, html);
    return result.changes === 1;
  });
  if (built) await crashPoint("after-build");
  const action = transaction(db, () => {
    const row = run();
    if (row.artifact !== artifact || digest("artifact", revision, row.body) !== artifact) throw new Error("Build artifact does not match this run");
    if (row.state === "built") {
      db.prepare("UPDATE runs SET state='awaiting-approval', preview=? WHERE key=?").run(preview, runId);
      return "idle";
    }
    if (!["approved", "deploying", "deployed", "verified"].includes(row.state)) return "idle";
    if (row.approval !== preview || row.preview !== preview) {
      throw new Error("Approval is not bound to this preview");
    }
    if (row.state === "approved") {
      db.prepare("UPDATE runs SET state='deploying' WHERE key=?").run(runId);
      return "publish";
    }
    return row.state === "verified" ? "idle" : "reconcile";
  });
  if (action !== "idle") {
    const {row, published} = action === "publish" ? transaction(provider, () => {
      const existing = effect();
      if (existing) return {row: assertEffect(existing), published: false};
      if (run().state !== "deploying") throw new Error("Missing provider receipt; refusing to deploy again");
      const receipt = digest("receipt", operation, artifact);
      provider.prepare("INSERT INTO effects VALUES (?,?,?,?,?)").run(operation, runId, artifact, receipt, run().body);
      return {row: assertEffect(effect()), published: true};
    }) : {row: await reconcile(), published: false};
    if (published) await crashPoint("after-provider");
    transaction(db, () => {
      const current = run();
      if (current.deployment && current.deployment !== row.deployment) throw new Error("Conflicting run receipt");
      db.prepare("UPDATE runs SET state='deployed', deployment=? WHERE key=? AND state='deploying'")
        .run(row.deployment, runId);
    });
    await verify(row);
    db.prepare("UPDATE runs SET state='verified' WHERE key=? AND state='deployed' AND deployment=?")
      .run(runId, row.deployment);
  } else if (run()?.state === "verified") {
    if (assertEffect(effect()).deployment !== run().deployment) throw new Error("Missing verified receipt");
  }
} else if (command === "serve") {
  const row = assertEffect(effect());
  if (run()?.state !== "verified" || run().deployment !== row.deployment) throw new Error("Not verified");
  console.log(await listen(serve(row)));
} else if (command === "serve-preview") {
  const row = run();
  if (row?.state !== "awaiting-approval" || row.preview !== preview ||
      digest("artifact", revision, row.body) !== artifact) throw new Error("Preview not available");
  console.log(await listen(serve({artifact, deployment: "preview", body: row.body})));
}
if (!["serve", "serve-preview"].includes(command)) {
  console.log(JSON.stringify(view()));
  provider.close();
  db.close();
}
