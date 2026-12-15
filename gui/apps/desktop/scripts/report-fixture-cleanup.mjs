import { spawn } from "node:child_process";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { waitForChildExit } from "./child-process-helpers.mjs";

const windowsSupervisor = fileURLToPath(new URL("./report-fixture-windows.py", import.meta.url));

export function startReportFixtureChild(exe, args, { cwd, env }) {
  const child = process.platform === "win32"
    ? spawn("python.exe", ["-I", "-B", windowsSupervisor, exe, ...args], {
        cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      })
    : spawn(exe, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  child.on("error", error => { child.startupError = error; });
  child.stdin?.on("error", error => { child.stopPipeError = error; });
  child.tail = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", chunk => { child.tail = (child.tail + chunk).slice(-1800); });
  }
  return child;
}

export async function stopReportFixtureChild(child, { platform = process.platform } = {}) {
  if (child.startupError) return;
  if (platform === "win32") {
    // EOF asks the supervisor to terminate its job. A clean exit acknowledges
    // that the entire job is empty, including descendants of an exited launcher.
    if (child.exitCode === null && child.signalCode === null) child.stdin.end();
    const exited = await waitForChildExit(child, 12_000);
    if (!exited) {
      // Signal the owned supervisor handle. Closing its Job Object then
      // terminates any remaining fixtures even if its own shutdown was stuck.
      child.kill();
      await waitForChildExit(child, 2_000);
    }
    if (!exited || child.exitCode !== 0) {
      const detail = child.tail?.trim();
      // A failed job can still own inherited pipe handles. Preserve the
      // workspace and let the driver report the failure within its deadline.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref?.();
      throw new Error(`Windows report QA job did not confirm shutdown (${child.exitCode}/${child.signalCode}).${detail ? `\n${detail}` : ""}`,
        { cause: child.stopPipeError });
    }
    return;
  }
  if (child.exitCode !== null || child.signalCode !== null) return;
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
  const attempt = async (step) => {
    try { await step(); return true; } catch (error) { errors.push(error); return false; }
  };
  await attempt(run);
  for (const ws of channels) await attempt(() => ws.close());
  let stopped = true;
  for (const child of [...children].reverse()) {
    if (!(await attempt(() => stopChild(child)))) stopped = false;
  }
  if (stopped) {
    await attempt(() => removeFixture(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }));
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) {
    throw new AggregateError(errors, "Report QA failed; see test and cleanup errors below.");
  }
}
