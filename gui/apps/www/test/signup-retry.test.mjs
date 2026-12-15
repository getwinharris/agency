import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../public/auth/index.js", import.meta.url), "utf8");
const originalFlow = "a".repeat(32);
const newFlow = "b".repeat(32);
const email = "demo@example.test";
const password = "a disposable fixture password";

async function fixture(available = true, firstAvailability) {
  const nodes = new Map();
  const calls = [];
  const replies = [];
  const navigations = [];
  const timers = new Map();
  let now = 0;
  let timer = 0;
  const byId = (id) => {
    if (!nodes.has(id)) {
      const listeners = new Map();
      nodes.set(id, {
        hidden: true, disabled: true, textContent: "", value: "",
        classList: { toggle() {} }, focus() {}, reset() {},
        querySelector: () => byId(`${id}-submit`),
        addEventListener: (event, listener) => listeners.set(event, listener),
        fire: (event) => listeners.get(event)?.({ preventDefault() {} }),
      });
    }
    return nodes.get(id);
  };
  const fetch = async (path, options) => {
    const data = options.body ? JSON.parse(options.body) : undefined;
    calls.push({ path, data });
    if (firstAvailability && calls.length === 1) return firstAvailability(options.signal);
    const [status, payload] = path.endsWith("/availability")
      ? [200, { emailCodeSignup: typeof available === "function" ? available() : available }]
      : replies.shift();
    return { status, ok: status >= 200 && status < 300, json: async () => payload };
  };
  runInNewContext(source, {
    document: { getElementById: byId, body: { dataset: { accountPage: "signup" } } },
    location: { hash: "", replace: (path) => navigations.push(path) },
    AbortController, URLSearchParams, addEventListener() {}, fetch,
    performance: { now: () => now },
    setTimeout(fn, delay) { timers.set(++timer, { fn, at: now + delay }); return timer; },
    clearTimeout(id) { timers.delete(id); },
  });
  await new Promise(setImmediate);
  return {
    byId, calls, replies, navigations,
    tick(ms) {
      now += ms;
      for (const [id, { fn, at }] of Array.from(timers)) {
        if (at <= now) { timers.delete(id); fn(); }
      }
    },
  };
}

test("explicit retry respects cooldown and preserves prior proof on transport failure", async () => {
  const f = await fixture();
  const element = f.byId;
  const retry = element("signup-resend-code");
  const status = element("account-status");
  const request = () => element("open-signup-request").fire("submit");
  const finish = () => element("open-signup-finish").fire("submit");
  element("signup-email").value = email;
  f.replies.push([202, { flow: originalFlow }]);
  await request();
  assert.equal(retry.disabled, true);
  await retry.fire("click");
  assert.equal(f.calls.length, 2);
  element("signup-code").value = "123456";
  element("signup-password").value = password;
  element("signup-confirm").value = password;
  f.replies.push([400, {}]);
  await finish();
  assert.match(status.textContent, /invalid or expired.*Request a code again/);
  f.tick(59_999);
  assert.equal(retry.disabled, true);
  f.tick(1);
  assert.equal(retry.disabled, false);
  f.replies.push([503, {}]);
  await retry.fire("click");
  assert.match(status.textContent, /still try a code you already received/);
  assert.equal(retry.disabled, true);

  f.replies.push([400, {}]);
  await finish();
  assert.equal(f.calls.at(-1).data.flow, originalFlow);

  f.tick(60_000);
  f.replies.push([202, { flow: newFlow }]); // Browser may receive a new signed token after expiry.
  await retry.fire("click");
  assert.match(status.textContent, /If you already have a code/);
  assert.doesNotMatch(status.textContent, /sent a (new )?code/i);
  assert.equal(element("signup-code").value, "");
  element("signup-code").value = "654321";
  f.replies.push([201, { role: "member" }]);
  await finish();
  assert.equal(f.calls.at(-1).data.flow, newFlow);
  assert.deepEqual(f.navigations, ["/sign-in/"]);
  assert.ok(f.calls.every(({ path }) => !path.includes("?") && !path.includes("123456") && !path.includes("654321")));
});

for (const stage of ["headers", "body"]) {
  test(`stalled availability ${stage} times out closed and allows explicit retry`, async () => {
    const f = await fixture(false, (signal) => {
      const stall = () => new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason));
      });
      return stage === "headers" ? stall() : { status: 200, ok: true, json: stall };
    });
    const retry = f.byId("signup-retry");
    f.tick(9_999);
    await new Promise(setImmediate);
    assert.equal(retry.disabled, true);
    f.tick(1);
    await new Promise(setImmediate);
    assert.match(f.byId("account-status").textContent, /Could not check/);
    assert.equal(f.byId("signup-paused").hidden, false);
    assert.equal(f.byId("open-signup-request").hidden, true);
    assert.equal(retry.disabled, false);
    assert.equal(f.calls.length, 1);
    await retry.fire("click");
    assert.match(f.byId("account-status").textContent, /paused/);
    assert.equal(f.byId("open-signup-request").hidden, true);
    assert.deepEqual(f.calls.map(({ path }) => path), Array(2).fill("/api/auth/signup/availability"));
  });
}

test("disabled availability leaves resend and signup unreachable", async () => {
  const f = await fixture(false);
  assert.equal(f.byId("open-signup-request").hidden, true);
  assert.equal(f.byId("signup-resend-code").disabled, true);
  assert.match(f.byId("account-status").textContent, /invitation/);
  await f.byId("signup-resend-code").fire("click");
  assert.equal(f.calls.length, 1);
});

test("availability retries fail closed and only a true gate enables email verification", async () => {
  let enabled = "true";
  const f = await fixture(() => enabled);
  const retry = f.byId("signup-retry");
  assert.equal(f.byId("signup-paused").hidden, false);
  assert.equal(f.byId("open-signup-request").hidden, true);
  enabled = false;
  await retry.fire("click");
  assert.equal(f.byId("open-signup-request").hidden, true);
  enabled = true;
  await retry.fire("click");
  assert.equal(f.byId("signup-paused").hidden, true);
  assert.equal(f.byId("open-signup-request").hidden, false);
  assert.equal(f.byId("open-signup-finish").hidden, true);
  assert.ok(f.calls.every(({ path }) => path.endsWith("/availability")));
  f.byId("signup-email").value = email;
  f.replies.push([202, { flow: originalFlow }]);
  await f.byId("open-signup-request").fire("submit");
  assert.match(f.byId("signup-destination").textContent, /demo@example\.test/);
  assert.equal(f.byId("open-signup-finish").hidden, false);
});

test("a failed availability check can recover without starting signup", async () => {
  let offline = true;
  const f = await fixture(() => {
    if (offline) throw new Error("offline");
    return true;
  });
  assert.match(f.byId("account-status").textContent, /Could not check/);
  assert.equal(f.byId("open-signup-request").hidden, true);
  offline = false;
  await f.byId("signup-retry").fire("click");
  assert.equal(f.byId("open-signup-request").hidden, false);
  assert.equal(f.byId("signup-paused").hidden, true);
  assert.equal(f.calls.length, 2);
});
