import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { finishReportFixture, stopReportFixtureChild } from "./report-fixture-cleanup.mjs";

function fixtureChild(pid) {
  return Object.assign(new EventEmitter(), {
    pid, exitCode: null, signalCode: null,
    kill() { assert.fail("must not kill only the Windows launcher"); },
  });
}

test("Windows terminates the owned PID and descendants before resolving", async () => {
  const child = fixtureChild(1729);
  let exited = false;
  await stopReportFixtureChild(child, {
    platform: "win32", systemRoot: "C:\\Windows",
    runCommand: async (file, args) => {
      assert.equal(file, "C:\\Windows\\System32\\taskkill.exe");
      assert.deepEqual(args, ["/PID", "1729", "/T", "/F"]);
      setImmediate(() => {
        child.exitCode = 1;
        exited = true;
        child.emit("exit", 1, null);
      });
    },
  });
  assert.equal(exited, true);
});

test("Windows never acts on an already exited or failed-to-spawn fixture", async () => {
  for (const child of [
    Object.assign(fixtureChild(314), { exitCode: 0 }),
    Object.assign(fixtureChild(undefined), { startupError: Error("spawn failed") }),
  ]) {
    await stopReportFixtureChild(child, {
      platform: "win32", systemRoot: "C:\\Windows",
      runCommand: () => assert.fail("must not target a stale PID"),
    });
  }
});

test("cleanup attempts every owned child, in reverse, and removes the workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "report-fixture-cleanup-test-"));
  const seen = [];
  await finishReportFixture(
    () => writeFile(join(root, "fixture"), "synthetic"),
    { root, children: [10, 20], channels: [{ close: () => seen.push("channel") }] },
    { stopChild: (child) => seen.push(child) },
  );
  assert.deepEqual(seen, ["channel", 20, 10]);
  await assert.rejects(stat(root), { code: "ENOENT" });
});

test("a tree-stop failure or persistent directory lock never masks the UI failure", async () => {
  const ui = new Error("UI assertion");
  const stop = new Error("Could not stop fixture tree");
  const busy = Object.assign(new Error("Directory in use"), { code: "EBUSY" });
  await assert.rejects(
    finishReportFixture(() => { throw ui; }, {
      root: "synthetic path", children: [1729], channels: [],
    }, {
      stopChild: () => stopReportFixtureChild(fixtureChild(1729), {
        platform: "win32", systemRoot: "C:\\Windows", runCommand: () => { throw stop; },
      }),
      removeFixture: () => { throw busy; },
    }),
    (error) => error instanceof AggregateError &&
      error.errors[0] === ui && error.errors[1] === stop && error.errors[2] === busy,
  );
});
