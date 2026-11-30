import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildUpdateReport, vendorCatalog } from "./repository-update-audit.mjs";

const root = new URL("../../../../", import.meta.url);

function feed(fetch) {
  return buildUpdateReport({ fetch });
}

test("tracks every right-lane CLI once and never treats a key icon as a CLI", () => {
  const html = readFileSync(new URL("gui/apps/www/src/recovered-homepage.html", root), "utf8");
  const lane = /<ul class="credential-right">([\s\S]*?)<\/ul>/.exec(html)[1];
  const routes = [...lane.matchAll(/<li data-route="([^"]+)"/g)].map((row) => row[1]);
  assert.deepEqual(
    vendorCatalog.map(({ id }) => id).sort(),
    routes.filter((id) => id !== "api-keys").sort(),
  );
});

test("reports changes against explicitly supplied pins, never guessing deployed versions", async () => {
  const result = await buildUpdateReport({
    pins: { codex: "0.9.9", claude: "2.1.2", pi: "1.80.0" },
    fetch: async (url) => {
      const pkg = decodeURIComponent(new URL(url).pathname.split("/")[1]);
      if (pkg === "@openai/codex") return Response.json({ name: pkg, version: "0.10.0" });
      if (pkg === "@anthropic-ai/claude-code") return Response.json({ name: pkg, version: "2.1.2" });
      if (pkg === "@earendil-works/pi-coding-agent") return Response.json({ name: pkg, version: "1.2.0" });
      return new Response("", { status: 503 });
    },
  });
  const rows = Object.fromEntries(result.tools.map((tool) => [tool.id, tool]));
  assert.equal(result.mode, "report-only");
  assert.equal(rows.codex.status, "candidate");
  assert.equal(rows.claude.status, "current");
  assert.equal(rows.pi.status, "upstream-older");
  assert.equal(rows.codex.deployed, "unverified");
});

test("fetches only exact known metadata; no auth, redirects, installers, or unsupported replacements", async () => {
  const requested = [];
  const result = await feed(async (url, options) => {
    requested.push(url);
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(new Headers(options.headers).has("authorization"), false);
    assert.ok(options.signal instanceof AbortSignal);
    assert.ok(["registry.npmjs.org", "api.github.com"].includes(new URL(url).hostname));
    const path = new URL(url).pathname;
    return path.startsWith("/repos/")
      ? Response.json({ tag_name: "v2026.11.22", draft: false, prerelease: false })
      : Response.json({ name: decodeURIComponent(path.split("/")[1]), version: "1.2.3" });
  });
  const rows = Object.fromEntries(result.tools.map((tool) => [tool.id, tool]));
  assert.equal(requested.length, 8);
  assert.equal(rows.codex.status, "unpinned");
  assert.equal(rows.codex.upstream, "1.2.3");
  assert.equal(rows.hermes.upstream, "2026.11.22");
  for (const id of ["cursor", "grok", "zcode", "opencode"]) {
    assert.equal(rows[id].status, "unverified-source");
    assert.equal(rows[id].upstream, null);
  }
});

test("isolates unavailable and malformed feeds; rejects text, prerelease or package mismatches", async () => {
  const result = await feed(async (url) => {
    const pkg = decodeURIComponent(new URL(url).pathname.split("/")[1]);
    switch (pkg) {
      case "@openai/codex": throw new Error("private diagnostic must not appear in report");
      case "@anthropic-ai/claude-code": return new Response("not JSON");
      case "@earendil-works/pi-coding-agent": return Response.json({ name: pkg, version: "1.2.3-rc.1" });
      case "@github/copilot": return Response.json({ name: "unexpected-name", version: "1.2.3" });
      case "openclaw": return Response.json({ name: pkg, version: "1.2.3", padding: "a".repeat(300000) });
      default: return new Response("", { status: 503 });
    }
  });
  const rows = Object.fromEntries(result.tools.map((tool) => [tool.id, tool]));
  assert.equal(rows.codex.status, "unavailable");
  for (const id of ["claude", "pi", "copilot", "openclaw"]) assert.equal(rows[id].status, "invalid-metadata");
  assert.equal(rows.kimi.status, "unavailable");
  assert.doesNotMatch(JSON.stringify(result), /private diagnostic|unexpected-name/);
});

test("invalid input pins cannot trigger a network request", async () => {
  const fetch = () => assert.fail("must not fetch");
  await assert.rejects(buildUpdateReport({ pins: { codex: "latest" }, fetch }), /Invalid update pin/);
  await assert.rejects(buildUpdateReport({ pins: { zcode: "1.2.3" }, fetch }), /Invalid update pin/);
  await assert.rejects(buildUpdateReport({ pins: { "api-keys": "1.2.3" }, fetch }), /Invalid update pin/);
});
