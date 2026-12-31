// Branch-only browser fixture with runner-installed ChromeDriver. No downloads.
import { spawn } from "node:child_process";
import { mkdirSync, chownSync, chmodSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

export async function until(check, description, timeout = 12_000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await delay(100);
  }
  throw new Error("Staging browser timed out: " + description);
}

export function childDone(child) {
  return new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode !== null) resolve();
    else { child.once("exit", resolve); child.once("error", resolve); }
  });
}

export async function chromeDriver({ stage, profile, driver, user, uid, gid, signal }) {
  // Parent holds staging credential files. The browser runs as the ordinary
  // runner user, with only traverse access to the parent private directory.
  mkdirSync(profile, { mode: 0o700 });
  chownSync(stage, 0, gid);
  chmodSync(stage, 0o710);
  chownSync(profile, uid, gid);
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: profile, XDG_CONFIG_HOME: profile, LANG: "C.UTF-8" };
  const args = ["-u", user, "--preserve-environment", "--", driver, "--port=0", "--allowed-ips=127.0.0.1"];
  const child = spawn("/usr/sbin/runuser", args, { env, stdio: ["ignore", "pipe", "pipe"], signal });
  let buffer = "", port, failed = false;
  const output = chunk => {
    buffer = (buffer + chunk.toString()).slice(-4096);
    const match = /ChromeDriver was started successfully on port ([1-9][0-9]*)/.exec(buffer);
    if (match) port = Number(match[1]);
  };
  child.stdout.on("data", output);
  child.stderr.on("data", output);
  child.once("error", () => { failed = true; });
  child.once("exit", () => { failed = true; });
  try {
    await until(() => {
      if (failed) throw new Error("Disposable ChromeDriver exited during startup");
      return Boolean(port);
    }, "ChromeDriver ready", 15_000);
    return { child, port };
  } catch (error) {
    child.kill("SIGTERM");
    await Promise.race([childDone(child), delay(2000)]);
    child.kill("SIGKILL");
    throw error;
  }
}

