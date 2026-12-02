// Native desktop QA: fresh runner profile, packaged runtime + renderer, no provider or GitHub credentials.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { resolvePackagedAppBinary } from "./packaged-app-paths.mjs";
import { finishReportFixture } from "./report-fixture-cleanup.mjs";

const execute = promisify(execFile);
const root = await mkdtemp(join(tmpdir(), "bapx-report-"));
const children = [];
const channels = [];
const endpoint = "http://127.0.0.1:18931";
const inspect = "http://127.0.0.1:18933";
const { platform } = process;
async function waitFor(label, read) {
  const deadline = Date.now() + 45_000;
  let lastError;
  do {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode) throw new Error(label + ": fixture exited, " + child.exitCode + "/" + child.signalCode + " " + child.tail);
      if (child.startupError) throw child.startupError;
    }
    try { const v = await read(); if (v) return v; } catch (err) { lastError = err; }
    await delay(150);
  } while (Date.now() < deadline);
  throw new Error("Timed out: " + label + (lastError ? " (" + lastError.message + ")" : ""));
}

function start(exe, args, env) {
  const child = spawn(exe, args, { env, cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  child.tail = "";
  child.on("error", e => { child.startupError = e; });
  for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { child.tail = (child.tail + chunk).slice(-1800); });
  return child;
}

async function connect(target) {
  const peer = new URL(target.webSocketDebuggerUrl);
  assert.equal(peer.hostname, "127.0.0.1");
  const ws = new WebSocket(peer);
  channels.push(ws);
  await once(ws, "open", { signal: AbortSignal.timeout(5_000) });
  let next = 0;
  const pending = new Map();
  const requests = [];
  ws.addEventListener("message", ({ data }) => {
    const m = JSON.parse(data);
    if (m.method === "Network.requestWillBeSent") requests.push({ method: m.params.request.method, url: m.params.request.url });
    if (m.id) pending.get(m.id)?.(m);
  });
  const call = async (method, params = {}) => {
    const id = ++next;
    return new Promise((done, fail) => {
      const timer = setTimeout(() => { pending.delete(id); fail(new Error(method + " timed out")); }, 8_000);
      pending.set(id, msg => {
        clearTimeout(timer); pending.delete(id);
        if (msg.error) fail(new Error(msg.error.message)); else done(msg.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  };
  const evaluate = async expression => {
    const { result, exceptionDetails } = await call("Runtime.evaluate", { expression, returnByValue: true });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  };
  await call("Network.enable");
  return { call, evaluate, requests };
}

async function run() {
  const projectRoot = join(root, "project");
  const home = join(root, "home");
  await Promise.all([mkdir(home), mkdir(projectRoot)]);
  // Do not inherit runner tokens, a personal Git configuration, or a cloud subscription.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|TEMP|TMP|TMPDIR|LANG|LC_ALL|DISPLAY|XAUTHORITY)$/i.test(k)));
  Object.assign(env, {
    HOME: home, USERPROFILE: home, APPDATA: join(home, "roaming"), LOCALAPPDATA: join(home, "local"),
    XDG_CONFIG_HOME: join(home, "config"), GH_CONFIG_DIR: join(home, "gh"), GIT_CONFIG_NOSYSTEM: "1",
    GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0",
    ROOM_DATA_DIR: join(root, "data"), ROOM_SERVER_URL: endpoint, ROOM_HOST_DAEMON_PORT: "18932", BB_HOST_DAEMON_PORT: "18932",
    BB_DESKTOP_VERSION_FEED_URL: endpoint + "/nonexistent-qa-version-feed", BB_DESKTOP_OPEN_DEVTOOLS: "0",
  });
  const binary = platform === "win32"
    ? join(process.env.LOCALAPPDATA, "Programs", "bapx-agents", "bapX Agents.exe")
    : await resolvePackagedAppBinary({ executableName: "bapx-agents", platform, productName: "bapX Agents", releaseDir: resolve("apps/desktop/release.noindex") });
  const resources = platform === "darwin" ? join(dirname(binary), "..", "Resources") : join(dirname(binary), "resources");
  const dist = join(resources, "app.asar.unpacked", "node_modules", "bb-app", "dist");
  const nodeEnv = { ...env, ELECTRON_RUN_AS_NODE: "1" };
  // Never connect to an existing desktop, project, or debug endpoint.
  for (const url of [endpoint + "/health", "http://127.0.0.1:18932/", inspect + "/json/version"]) {
    let reachable = false;
    try { await fetch(url, { signal: AbortSignal.timeout(1000) }); reachable = true; } catch {}
    if (reachable) throw new Error("Refusing to reuse an occupied QA port: " + new URL(url).port);
  }
  start(binary, [join(dist, "bb-app.js"), "--data-dir", env.ROOM_DATA_DIR, "--server-bind-host", "127.0.0.1", "--server-port", "18931", "--host-daemon-port", "18932"], nodeEnv);
  const json = async (url) => (await fetch(url, { signal: AbortSignal.timeout(2500) })).json();
  await waitFor("packaged backend", async () => (await json(endpoint + "/health")).ok);
  await waitFor("registered local daemon", async () => (await json("http://127.0.0.1:18932/status")).hostId);
  const cli = async (...args) => JSON.parse((await execute(binary, [join(dist, "room-cli.js"), ...args, "--json"], { cwd: projectRoot, env: nodeEnv, timeout: 40_000 })).stdout);
  const project = await cli("project", "create", "--name", "Report QA", "--root", projectRoot);
  const thread = await cli("thread", "spawn", "--project", project.id, "--provider", "codex", "--model", "gpt-5.2", "--prompt", "Dormant test fixture", "--send-at", "7d", "--title", "Report QA");
  assert.ok(project.id && thread.id);
  const route = "/projects/" + encodeURIComponent(project.id) + "/threads/" + encodeURIComponent(thread.id);
  start(binary, ["--attach-only", "--remote-debugging-address=127.0.0.1", "--remote-debugging-port=18933", "--user-data-dir=" + join(root, "profile")], env);
  const target = await waitFor("packaged native renderer", async () => (await json(inspect + "/json/list")).find(t => t.type === "page" && t.url.startsWith(endpoint + "/")));
  const page = await connect(target);
  await page.call("Page.navigate", { url: endpoint + route });
  const button = `[...document.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") || b.innerText.trim()) === "Report a bug")`;
  const text = `[...document.querySelectorAll('[contenteditable="true"]')].filter(e => e.getClientRects().length).map(e => e.innerText).join(" ")`;
  await waitFor("real thread and Electron bridge", () => page.evaluate(`location.pathname === ${JSON.stringify(route)} && typeof window.roomDesktop?.getInfo === "function" && !!(${button})`));
  await page.evaluate(`(${button}).click()`);
  const guidance = "(" + text + ").includes('getwinharris/agency') && (" + text + ").includes('explicit approval')";
  await waitFor("empty composer drafts without navigation", () => page.evaluate("location.pathname === " + JSON.stringify(route) + " && " + guidance));
  // The first click leaves the thread composer occupied; a second must open a new draft instead of sending it.
  await page.evaluate(`(${button}).click()`);
  await waitFor("occupied composer opens a fresh draft", () => page.evaluate("location.pathname === '/' && " + guidance));
  assert.deepEqual(page.requests.filter(r => r.method === "POST" && /(bug-report|\/feedback|\/messages|\/thread[s]?\/(spawn|[^/]+\/send))/.test(new URL(r.url).pathname)).map(r => new URL(r.url).pathname), []);
  await page.call("Page.navigate", { url: endpoint + route });
  const direct = 'button[aria-label="File bug or feature directly"]';
  await waitFor("direct intake action", () => page.evaluate(`!!document.querySelector('${direct}')`));
  await page.evaluate(`document.querySelector('${direct}').click()`);
  // Browse and the details pane can both show an "Install GitHub" button.
  // Exercise the one in the details pane reached from the reporting shortcut.
  const install = 'aside[aria-label="GitHub details" i] button[aria-label="Install GitHub" i]';
  await waitFor("fresh profile reaches official GitHub setup", () => page.evaluate(`location.pathname === "/plugins/github" && !!document.querySelector('${install}')?.getClientRects().length && !document.querySelector('${install}').disabled`));
  await page.evaluate(`document.querySelector('${install}').click()`);
  // Plugin details is itself a dialog; the install confirmation is a second portal.
  // Require the bundled source and the visible submit button in that same dialog.
  const confirm = `[...document.querySelectorAll('[role="dialog"]')].reverse().filter(d => d.getClientRects().length && d.textContent.includes('builtin:github')).flatMap(d => [...d.querySelectorAll('button')]).find(b => b.getClientRects().length && !b.disabled && b.textContent.trim().toLowerCase() === 'install github')`;
  await waitFor("bundled GitHub install review", async () => {
    if (await page.evaluate(`!!(${confirm})`)) return true;
    const state = await page.evaluate(`[...document.querySelectorAll('[role="dialog"]')].map(d => ({ hasBundledSource: d.textContent.includes('builtin:github'), visible: !!d.getClientRects().length, buttons: [...d.querySelectorAll('button')].map(b => (b.textContent || b.getAttribute('aria-label') || '').trim()).filter(t => /install|cancel|github/i.test(t)).slice(-6) }))`);
    throw new Error("dialog state: " + JSON.stringify(state));
  });
  await page.evaluate(`(${confirm}).click()`);
  await waitFor("official plugin install completed", async () => {
    const snapshot = await cli("plugin", "list");
    const rows = Array.isArray(snapshot) ? snapshot : snapshot.plugins;
    return rows?.some(p => p.id === "github" && p.enabled === true && p.source === "builtin:github");
  });
  const detail = "/plugins/github";
  const installedSettings = "/settings/plugins/github";
  const reportPanel = "/plugins/github/github/product-report";
  const probe = () => page.evaluate(`(() => {
    const at = location.pathname;
    const shortcut = document.querySelector('${direct}');
    const enabled = document.querySelector('[role="switch"][aria-label="Disable GitHub" i][aria-checked="true"]');
    return {
      route: at === ${JSON.stringify(route)} ? "thread" : at === ${JSON.stringify(detail)} ? "setup" : at === ${JSON.stringify(installedSettings)} ? "installed-settings" : at === ${JSON.stringify(reportPanel)} ? "report" : "other",
      shortcut: !!shortcut?.getClientRects().length && !shortcut.disabled,
      installed: !!enabled?.getClientRects().length,
      installDialog: [...document.querySelectorAll('[role="dialog"]')].some(d => d.getClientRects().length && d.textContent.includes("builtin:github")),
      report: [...document.querySelectorAll('h2')].some(h => h.getClientRects().length && h.textContent.trim() === "bapX product report"),
    };
  })()`);
  const waitForRenderer = (label, ready) => waitFor(label, async () => {
    const state = await probe();
    if (!ready(state)) throw new Error("renderer state: " + JSON.stringify(state));
    return true;
  });
  // Both the catalog details and installed settings routes render the checked
  // PluginDetail switch from the same installed-plugin query as the shortcut.
  await waitForRenderer("renderer sees installed GitHub", s =>
    (s.route === "setup" || s.route === "installed-settings") && s.installed && !s.installDialog);
  const documentStart = await page.evaluate("performance.timeOrigin");
  // The browse install callback can push an extra installed-settings entry.
  // Return to the exact earlier fixture thread, not an assumed one-step Back.
  const history = await page.call("Page.getNavigationHistory");
  const fixtureEntry = history.entries.slice(0, history.currentIndex).findLast(entry => entry.url === endpoint + route);
  assert.ok(fixtureEntry, "No earlier browser history entry for the exact fixture thread.");
  await page.call("Page.navigateToHistoryEntry", { entryId: fixtureEntry.id });
  await waitForRenderer("back on the same fixture thread", s => s.route === "thread" && s.shortcut);
  assert.equal(await page.evaluate("performance.timeOrigin"), documentStart, "Returning to the fixture thread must preserve the renderer cache.");
  await page.evaluate(`document.querySelector('${direct}').click()`);
  await waitForRenderer("real direct report panel", s => s.route === "report" && s.report);
  assert.equal(await page.evaluate(`document.querySelector("form select").value`), "bug");
  await page.evaluate(`const s=document.querySelector("form select"); s.value="feature"; s.dispatchEvent(new Event("change",{bubbles:true}));`);
  await waitFor("feature form", () => page.evaluate(`document.querySelector("form").innerText.includes("What you need and why") && document.querySelector('form button[type="submit"]').disabled`));
}

await finishReportFixture(run, { root, children, channels });
console.log("PASS " + platform + "/" + process.arch + ": packaged native renderer + preload, both agent composer paths, direct Bug and Feature form. No real submission. Fixture removed.");
