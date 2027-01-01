// Test-only demand gate. Never mounted or shipped with the application.
// It cannot choose arbitrary owners, projects, images, network destinations,
// commands or credentials. The existing verify.sh owns all Docker operations.
import assert from "node:assert/strict";
import { createServer, request as requestHttp } from "node:http";
import { request as requestHttps } from "node:https";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";

const [originArg, caPath, baseline, candidate] = process.argv.slice(2);
const origin = new URL(originArg);
assert.equal(origin.protocol, "https:");
assert.equal(origin.hostname, "dynamic-check.example.test");
assert.ok(/^[0-9]+$/.test(origin.port));
assert.ok(/^[0-9a-f]{40}$/.test(baseline) && /^[0-9a-f]{40}$/.test(candidate));
assert.notEqual(baseline, candidate);
const ca = await readFile(caPath);
const hashes = { A: baseline, B: candidate };
const routes = {
  a: { host: origin.hostname, owner: "account-a", site: "site-a" },
  b: { host: "dynamic-peer.example.test", owner: "account-b", site: "site-b" },
};
const idleMs = 400;
const holdPath = "/__bapx-disposable-hold";
const staticBody = Buffer.from("Independent static fixture\n");
const reader = createInterface({ input: process.stdin });
const iterator = reader[Symbol.asyncIterator]();
let lane = Promise.resolve();

function rpc(op, arg = "") {
  const command = lane.then(async () => {
    assert.ok(["START", "STOP", "STATUS", "PROBE", "STATS"].includes(op));
    assert.ok(!arg.includes(" ") && !arg.includes("\n"));
    process.stdout.write(op + (arg ? " " + arg : "") + "\n");
    const { value, done } = await iterator.next();
    assert.equal(done, false, "Lifecycle supervisor ended");
    const fields = /^OK (RUNNING|STOPPED) ([0-9]+) ([0-9]+) (-|a|b) (-|[0-9a-f]{40}) (-|[0-9a-f]{64})$/.exec(value);
    assert.ok(fields, "Malformed lifecycle receipt");
    const [, state, starts, stops, site, revision, id] = fields;
    return { state, starts: Number(starts), stops: Number(stops), site, revision, id };
  });
  lane = command.catch(() => {});
  return command;
}

function requestBounded(request, options, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const req = request(options, (res) => {
      const parts = [];
      let size = 0;
      res.on("data", (chunk) => {
        size += chunk.length;
        if (size > 64 * 1024) {
          res.destroy(new Error("Fixture response limit exceeded"));
          return;
        }
        parts.push(chunk);
      });
      res.on("aborted", () => reject(new Error("Fixture response aborted")));
      res.on("error", reject);
      res.on("end", () => {
        if (!res.complete) {
          reject(new Error("Incomplete fixture response"));
          return;
        }
        resolve({ code: res.statusCode, headers: res.headers, body: Buffer.concat(parts) });
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error("Fixture request timeout")));
    req.on("error", reject);
    req.end();
  });
}

function backend(site, path) {
  assert.ok(path === "/healthz" || path === holdPath);
  return requestBounded(requestHttps, {
    hostname: "127.0.0.1", port: Number(origin.port), servername: routes[site].host,
    ca, path, method: "GET", agent: false, headers: { Host: `${routes[site].host}:${origin.port}` },
  }, path === holdPath ? 8000 : 5000);
}

async function ready(site, revision) {
  const deadline = performance.now() + 15000;
  do {
    try {
      const result = await backend(site, "/healthz");
      if (result.code === 204 && result.headers["x-bapx-fixture-revision"] === revision) {
        if (revision === candidate) assert.equal(result.headers["x-bapx-app-revision"], revision);
        return;
      }
    } catch {
      // A cold worker can be unavailable while the fixed edge DNS/upstream
      // refreshes. No fallback route, proxy bypass or alternate TLS trust.
    }
    await delay(200);
  } while (performance.now() < deadline);
  throw new Error("Cold worker did not become ready through unchanged strict TLS edge");
}

const selected = { a: "A", b: "B" };
let activeSite = null;
let worker = null;
let starting = null;
let stopping = null;
let inFlight = 0;
let timer = null;
let failure = null;
const cold = [];
const observedIds = new Set();

async function ensure(site) {
  if (failure) throw failure;
  assert.equal(activeSite, site);
  assert.equal(stopping, null);
  if (worker) {
    assert.equal(worker.revision, hashes[selected[site]]);
    assert.equal(worker.site, site);
    return worker;
  }
  if (starting) return starting;
  const key = selected[site];
  const from = performance.now();
  const start = (async () => {
    const receipt = await rpc("START", `${site}:${key}`);
    assert.equal(receipt.state, "RUNNING");
    assert.equal(receipt.site, site);
    assert.equal(receipt.revision, hashes[key]);
    assert.equal(receipt.starts, receipt.stops + 1);
    assert.ok(!observedIds.has(receipt.id), "Wake reused an old container identity");
    observedIds.add(receipt.id);
    await ready(site, receipt.revision);
    cold.push(Math.round(performance.now() - from));
    worker = receipt;
    console.error("Cold wake " + key + " to strict TLS ready: " + cold.at(-1) + " ms; " + routes[site].site + "/" + routes[site].owner);
    return receipt;
  })();
  starting = start;
  try {
    return await start;
  } finally {
    starting = null;
  }
}

function stopWhenIdle() {
  if (inFlight !== 0 || starting || stopping || !worker) return;
  const operation = (async () => {
    const receipt = await rpc("STOP");
    assert.equal(receipt.state, "STOPPED");
    assert.equal(receipt.starts, receipt.stops);
    worker = null;
    activeSite = null;
  })();
  stopping = operation;
  operation.catch((error) => { failure = error; }).finally(() => { stopping = null; });
}

function begin(site) {
  assert.ok(!stopping && (!activeSite || activeSite === site));
  activeSite = site;
  clearTimeout(timer);
  timer = null;
  inFlight++;
}
function end() {
  assert.ok(inFlight > 0);
  inFlight--;
  if (inFlight === 0 && worker && !failure) {
    timer = setTimeout(stopWhenIdle, idleMs);
  }
}

const gateway = createServer({ requestTimeout: 8000, headersTimeout: 3000, maxHeaderSize: 4096 }, async (req, res) => {
  const finish = (code, body = Buffer.alloc(0), headers = {}) => {
    if (!res.writableEnded) {
      res.writeHead(code, { "Content-Length": body.length, Connection: "close", ...headers });
      res.end(body);
    }
  };
  // Each fixed synthetic host maps to its own private owner/site. No caller-provided
  // selectors or credentials can reach the supervisor. Static and denied
  // routes do not touch the lifecycle state or extend its idle interval.
  const site = Object.keys(routes).find((key) => routes[key].host === req.headers.host);
  if (req.method !== "GET" || !site ||
      req.headers["x-bapx-fixture-owner"] || req.headers["x-bapx-fixture-revision"] ||
      req.headers["x-bapx-fixture-site"]) {
    finish(404);
    return;
  }
  if (req.url === "/healthz") {
    finish(204); // Edge readiness is independent of application demand.
    return;
  }
  if (req.url === "/static") {
    finish(200, staticBody);
    return;
  }
  if (req.url !== "/dynamic" && req.url !== holdPath) {
    finish(404);
    return;
  }
  if (failure || stopping || (activeSite && activeSite !== site)) {
    finish(503, Buffer.alloc(0), { "Retry-After": "1" });
    return;
  }
  begin(site);
  try {
    const active = await ensure(site);
    const actual = await backend(site, req.url === "/dynamic" ? "/healthz" : req.url);
    assert.equal(actual.code, 204);
    assert.equal(actual.headers["x-bapx-fixture-revision"], active.revision);
    finish(actual.code, actual.body, { "X-BapX-Fixture-Revision": active.revision });
  } catch (error) {
    failure = error;
    finish(503);
  } finally {
    end();
  }
});
gateway.maxConnections = 32;

async function call(path, host = origin.hostname, headers = {}) {
  const address = gateway.address();
  assert.ok(address && typeof address !== "string" && address.address === "127.0.0.1");
  return requestBounded(requestHttp, {
    hostname: "127.0.0.1", port: address.port, path, method: "GET", agent: false,
    headers: { Host: host, ...headers },
  }, 20000);
}

async function verifyStatus(state, starts, stops, site = "-", revision = "-") {
  if (failure) throw failure;
  const actual = await rpc("STATUS");
  assert.deepEqual(
    { state: actual.state, starts: actual.starts, stops: actual.stops, site: actual.site, revision: actual.revision },
    { state, starts, stops, site, revision },
  );
  return actual;
}

async function waitIdle(starts) {
  const deadline = performance.now() + 20000;
  while (worker || starting || stopping || activeSite) {
    if (failure) throw failure;
    assert.ok(performance.now() < deadline, "Idle worker did not stop");
    await delay(40);
  }
  await verifyStatus("STOPPED", starts, starts);
}

async function noSpawn(starts) {
  for (const { host } of Object.values(routes)) {
    assert.equal((await call("/healthz", host)).code, 204);
    const s = await call("/static", host);
    assert.equal(s.code, 200);
    assert.deepEqual(s.body, staticBody);
  }
  assert.equal((await call("/dynamic", "foreign.example.test")).code, 404);
  assert.equal((await call("/unregistered")).code, 404);
  assert.equal((await call("/dynamic", origin.hostname, { "X-BapX-Fixture-Owner": "account-b" })).code, 404);
  assert.equal((await call("/dynamic", origin.hostname, { "X-BapX-Fixture-Revision": "f".repeat(40) })).code, 404);
  assert.equal((await call("/dynamic", routes.b.host, { "X-BapX-Fixture-Site": "site-a" })).code, 404);
  await verifyStatus("STOPPED", starts, starts);
}

async function actualRequest(key, site = "a") {
  const r = await call("/dynamic", routes[site].host);
  assert.equal(r.code, 204);
  assert.equal(r.headers["x-bapx-fixture-revision"], hashes[key]);
}
async function observeResources(site = null) {
  if (site) begin(site);
  try {
    console.error(site ? "Observed edge + active application after wake:" : "Observed edge only at scale zero:");
    const receipt = await rpc("STATS");
    assert.equal(receipt.state, site ? "RUNNING" : "STOPPED");
    assert.equal(receipt.site, site ?? "-");
  } finally {
    if (site) end();
  }
}
async function checkInactive(site) {
  assert.ok(activeSite && activeSite !== site);
  const current = activeSite;
  begin(current);
  try {
    const result = await backend(site, "/healthz");
    assert.equal(result.code, 502, "An inactive site reached a different app");
    assert.equal(result.headers["x-bapx-fixture-revision"], undefined);
  } finally {
    end();
  }
}
async function checkPrivate(phase) {
  // Only called after a request woke the correct worker. Reuse the existing
  // exact app-admin TLS login/enquiry probe; it is protected from idle stop
  // while the real requests are running.
  assert.ok(worker && !starting && !stopping);
  begin(activeSite);
  try {
    const result = await rpc("PROBE", phase);
    assert.equal(result.state, "RUNNING");
    assert.equal(result.site, worker.site);
    assert.equal(result.revision, worker.revision);
    assert.equal(result.id, worker.id);
  } finally {
    end();
  }
}
function select(key, site = "a") {
  assert.ok(key in hashes && !worker && !starting && !stopping && !activeSite && inFlight === 0);
  selected[site] = key;
}

let resultError = null;
try {
  await new Promise((resolve, reject) => {
    gateway.once("error", reject);
    gateway.listen(0, "127.0.0.1", resolve);
  });
  await verifyStatus("STOPPED", 0, 0);
  await noSpawn(0);
  await observeResources();
  console.error("PASS edge readiness, static and denied selectors for both hosts before first request kept actual worker count zero");
  await Promise.all(Array.from({ length: 10 }, () => actualRequest("A")));
  const first = await verifyStatus("RUNNING", 1, 0, "a", baseline);
  console.error("PASS 10 concurrent first requests received same real TLS revision, exactly one worker start");
  assert.throws(() => select("B"));
  await checkPrivate("seed");
  await checkInactive("b");
  await observeResources("a");

  const pending = call(holdPath);
  const waitForRequest = performance.now() + 4000;
  while (inFlight !== 1) {
    assert.ok(performance.now() < waitForRequest, "Actual delayed request did not start");
    await delay(20);
  }
  await delay(idleMs * 2);
  assert.equal(inFlight, 1, "Held real client request finished too soon");
  const whileBusy = await verifyStatus("RUNNING", 1, 0, "a", baseline);
  assert.equal(whileBusy.id, first.id);
  const pressure = performance.now();
  const rejected = await Promise.all(Array.from({ length: 4 }, () => call("/dynamic", routes.b.host)));
  for (const response of rejected) {
    assert.equal(response.code, 503);
    assert.equal(response.headers["retry-after"], "1");
    assert.equal(response.headers["x-bapx-fixture-revision"], undefined);
  }
  const refusedAt = performance.now();
  console.error("Peer admission blocked safely; retry response observation (ms): " + Math.round(refusedAt - pressure));
  assert.equal(inFlight, 1);
  assert.equal((await verifyStatus("RUNNING", 1, 0, "a", baseline)).id, first.id);
  await observeResources("a"); // Real application response remains in flight when sampled.
  const held = await pending;
  assert.equal(held.code, 204);
  assert.equal(held.headers["x-bapx-fixture-revision"], baseline);
  console.error("PASS actual delayed backend request kept worker alive after two idle intervals");
  await waitIdle(1);
  await noSpawn(1);
  const retryAt = performance.now();
  console.error("Explicit client retry wait after refusal (ms), no server queue: " + Math.round(retryAt - refusedAt));
  await Promise.all(Array.from({ length: 6 }, () => actualRequest("B", "b")));
  assert.equal((await verifyStatus("RUNNING", 2, 1, "b", candidate)).site, "b");
  console.error("Peer retry-to-response after actual reap (ms): " + Math.round(performance.now() - retryAt));
  await checkInactive("a");
  await checkPrivate("foreign");
  await checkPrivate("seed-peer");
  await observeResources("b");
  await waitIdle(2);
  await actualRequest("A");
  await verifyStatus("RUNNING", 3, 2, "a", baseline);
  await checkPrivate("foreign");
  await checkPrivate("wake");
  await waitIdle(3);
  select("B");
  await actualRequest("B");
  await verifyStatus("RUNNING", 4, 3, "a", candidate);
  await checkPrivate("upgrade");
  await waitIdle(4);
  await actualRequest("B");
  await verifyStatus("RUNNING", 5, 4, "a", candidate);
  await checkPrivate("restart");
  await waitIdle(5);
  await actualRequest("B", "b");
  await verifyStatus("RUNNING", 6, 5, "b", candidate);
  await checkPrivate("wake");
  await waitIdle(6);
  select("A");
  await actualRequest("A");
  await verifyStatus("RUNNING", 7, 6, "a", baseline);
  await checkPrivate("rollback");
  await waitIdle(7);
  await noSpawn(7);
  await observeResources();
  assert.equal(observedIds.size, 7);
  console.error("PASS two valid separately scoped sites shared ONE host-wide worker slot; peer retries only after confirmed reap, distinct private enquiries/sessions retained; A/B/A rollback and peer wake; 7 distinct workers reaped");
  console.error("Cold start observations (ms), fixture only, not SLA: " + JSON.stringify(cold));
} catch (error) {
  resultError = error;
  console.error(error);
} finally {
  clearTimeout(timer);
  gateway.closeAllConnections();
  await new Promise((resolve) => gateway.close(resolve));
  reader.close();
  process.stdin.pause();
  process.stdout.end();
  if (resultError) process.exitCode = 1;
}
