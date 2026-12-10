import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../public/auth/index.js", import.meta.url), "utf8");

test("a late profile response cannot populate the previous member's form after a session switch", async () => {
  const nodes = new Map();
  function element(id) {
    if (!nodes.has(id)) nodes.set(id, {
      hidden: true, textContent: "", value: "",
      addEventListener() {}, classList: { toggle() {} }, querySelector: () => element("save"),
    });
    return nodes.get(id);
  }
  let resolveProfile;
  const delayed = new Promise(resolve => { resolveProfile = resolve; });
  let user = "A";
  let reloads = 0;
  const paths = [];
  const listeners = new Map();
  runInNewContext(source, {
    document: { getElementById: element, body: { dataset: { accountPage: "account" } } },
    location: { reload() { reloads++; } },
    addEventListener: (event, cb) => listeners.set(event, cb),
    fetch: async path => {
      paths.push(path);
      const payload = path.endsWith("/session") ? { id: user, role: "member", identifier: user } : await delayed;
      return { ok: true, status: 200, json: async () => payload };
    },
  });
  await new Promise(setImmediate);
  assert.deepEqual(paths, ["/api/auth/session", "/api/auth/business-profile"]);
  user = "B";
  resolveProfile({ accountId: "A", revision: 1, profile: { organizationName: "Private A", businessDetails: "Private details" } });
  await new Promise(setImmediate);
  assert.equal(paths.at(-1), "/api/auth/session");
  assert.equal(reloads, 1);
  assert.equal(element("business-profile-form").hidden, true);
  assert.equal(element("organization-name").value, "");
  listeners.get("storage")({ key: "bapx.session-change" });
  assert.equal(element("account-details").hidden, true);
  assert.equal(reloads, 2);
});
