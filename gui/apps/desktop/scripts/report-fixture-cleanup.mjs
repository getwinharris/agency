import { execFile } from "node:child_process";
import { rm } from "node:fs/promises";
import { win32 } from "node:path";
import { promisify } from "node:util";
import { waitForChildExit } from "./child-process-helpers.mjs";

const execute = promisify(execFile);

export async function stopReportFixtureChild(child, {
  platform = process.platform,
  systemRoot = process.env.SystemRoot,
  runCommand = execute,
} = {}) {
  // Never act on an identity whose exit has already been observed.
  if (child.exitCode !== null || child.signalCode !== null || child.startupError) return;
  if (platform === "win32") {
    if (!Number.isSafeInteger(child.pid) || child.pid <= 0 || !systemRoot) {
      throw new Error("Missing Windows fixture PID or SystemRoot.");
    }
    // Windows child.kill() terminates only the launcher, skipping its JS
    // signal handlers and leaving server/daemon/provider helpers behind.
    // Kill only this still-live, directly spawned fixture and its descendants.
    await runCommand(win32.join(systemRoot, "System32", "taskkill.exe"),
      ["/PID", String(child.pid), "/T", "/F"], { timeout: 10_000, windowsHide: true });
    if (!(await waitForChildExit(child, 5_000))) {
      throw new Error("Windows report QA fixture did not exit: " + child.pid);
    }
    return;
  }
  child.kill("SIGTERM");
  if (await waitForChildExit(child, 3_500)) return;
  child.kill("SIGKILL");
  if (!(await waitForChildExit(child, 2_000))) {
    throw new Error("Report QA fixture did not exit: " + child.pid);
  }
}

export async function finishReportFixture(run, { root, children, channels }, {
  stopChild = stopReportFixtureChild,
  removeFixture = rm,
} = {}) {
  const errors = [];
  async function attempt(step) {
    try { await step(); } catch (error) { errors.push(error); }
  }
  await attempt(run);
  for (const ws of channels) await attempt(() => ws.close());
  for (const child of [...children].reverse()) await attempt(() => stopChild(child));
  // Recursive removal remains mandatory. Retry short-lived filesystem locks,
  // but report a persistent lock along with any earlier test or cleanup error.
  await attempt(() => removeFixture(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }));
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, "Report QA failed; see test and cleanup errors below.");
  }
}
