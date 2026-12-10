import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { finishReportFixture, startReportFixtureChild, stopReportFixtureChild } from "./report-fixture-cleanup.mjs";

function fixtureChild() {
  return Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: null,
  });
}

test("Windows waits for the job supervisor's clean exit after EOF", async () => {
  const child = fixtureChild();
  child.stdin = {
    end() {
      setImmediate(() => {
        child.exitCode = 0;
        child.emit("exit", 0, null);
      });
    },
  };
  await stopReportFixtureChild(child, { platform: "win32" });
  assert.equal(child.exitCode, 0);
});

test("Windows distinguishes a completed supervisor from a failed or interrupted one", async () => {
  await stopReportFixtureChild(Object.assign(fixtureChild(), { exitCode: 0 }), { platform: "win32" });
  for (const state of [{ exitCode: 1 }, { signalCode: "SIGTERM" }]) {
    await assert.rejects(stopReportFixtureChild(Object.assign(fixtureChild(), state), { platform: "win32" }),
      /did not confirm shutdown/);
  }
});

test("a failed Windows job releases output pipes inherited by its fixtures", async () => {
  const released = [];
  const child = Object.assign(fixtureChild(), {
    exitCode: 1,
    stdout: { destroy: () => released.push("stdout") },
    stderr: { destroy: () => released.push("stderr") },
    unref: () => released.push("process"),
  });
  await assert.rejects(stopReportFixtureChild(child, { platform: "win32" }), /did not confirm shutdown/);
  assert.deepEqual(released, ["stdout", "stderr", "process"]);
});

test("Windows terminates a stalled supervisor and preserves the fixture without a clean drain", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const phases = [];
  const child = Object.assign(fixtureChild(), {
    stdin: { end: () => phases.push("EOF") },
    kill() {
      phases.push("terminate supervisor");
      this.signalCode = "SIGTERM";
      this.emit("exit", null, this.signalCode);
    },
  });
  const rejected = assert.rejects(finishReportFixture(() => {}, {
    root: "synthetic path", children: [child], channels: [],
  }, {
    stopChild: () => stopReportFixtureChild(child, { platform: "win32" }),
    removeFixture: () => assert.fail("must preserve a workspace without a clean drain"),
  }), /did not confirm shutdown/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(phases, ["EOF"]);
  t.mock.timers.tick(12_000);
  await rejected;
  assert.deepEqual(phases, ["EOF", "terminate supervisor"]);
});

test("Windows stops a running launcher and descendant before removing fixture data", {
  skip: process.platform !== "win32",
  timeout: 30_000,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "report fixture tree-"));
  const child = startReportFixtureChild(process.execPath, ["--input-type=commonjs", "-e", `
    const { spawn } = require("node:child_process");
    const descendant = spawn(process.execPath, ["-e", "console.log(process.ppid,process.pid);setInterval(()=>{},1000)"],
      { stdio: "inherit" });
    descendant.on("error", error => { throw error; });
  `], { cwd: root });
  const lines = createInterface({ input: child.stdout });
  let pids;
  await finishReportFixture(async () => {
    const [line] = await once(lines, "line", { signal: AbortSignal.timeout(10_000) });
    pids = line.trim().split(/\s+/).map(Number);
    assert.equal(pids.length, 2);
    assert.ok(pids.every(pid => Number.isSafeInteger(pid) && pid > 0));
    for (const pid of pids) assert.equal(process.kill(pid, 0), true);
  }, { root, children: [child], channels: [lines] });
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  await assert.rejects(stat(root), { code: "ENOENT" });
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

test("a stop failure preserves the workspace and still attempts every fixture child", async () => {
  const ui = new Error("UI assertion");
  const stop = new Error("Could not stop fixture tree");
  const stopped = [];
  await assert.rejects(
    finishReportFixture(() => { throw ui; }, {
      root: "synthetic path", children: [10, 20], channels: [],
    }, {
      stopChild: (child) => {
        stopped.push(child);
        if (child === 20) throw stop;
      },
      removeFixture: () => assert.fail("must preserve a workspace used by a live fixture"),
    }),
    (error) => error instanceof AggregateError && error.errors[0] === ui && error.errors[1] === stop,
  );
  assert.deepEqual(stopped, [20, 10]);
});

test("a persistent directory lock after shutdown never masks the UI failure", async () => {
  const ui = new Error("UI assertion");
  const busy = Object.assign(new Error("Directory in use"), { code: "EBUSY" });
  await assert.rejects(
    finishReportFixture(() => { throw ui; }, {
      root: "synthetic path", children: [], channels: [],
    }, {
      removeFixture: () => { throw busy; },
    }),
    (error) => error instanceof AggregateError && error.errors[0] === ui && error.errors[1] === busy,
  );
});
