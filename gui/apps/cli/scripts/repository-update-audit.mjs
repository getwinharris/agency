import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const npm = (name) => ({ type: "npm", name, url: `https://registry.npmjs.org/${encodeURIComponent(name)}/latest` });
const held = (reason) => ({ type: "held", reason });

export const vendorCatalog = [
  ["codex", "Codex", "https://github.com/openai/codex", npm("@openai/codex")],
  ["claude", "Claude Code", "https://code.claude.com/docs/en/setup", npm("@anthropic-ai/claude-code")],
  ["cursor", "Cursor", "https://cursor.com/docs/cli/installation", held("Verify a stable machine-readable release feed for the actual Cursor CLI.")],
  ["grok", "Grok Build", "https://docs.x.ai/build/overview", held("The native Grok Build binary has a vendor updater; no stable metadata contract is wired.")],
  ["kimi", "Kimi Code", "https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started", npm("@moonshot-ai/kimi-code")],
  ["zcode", "ZCode", "https://zcode.z.ai/en/docs/install", held("The vendor documents a desktop app; a standalone compatible CLI release feed is unverified.")],
  ["pi", "Pi", "https://pi.dev/changelog/2026/5/7/pi-has-a-new-home", npm("@earendil-works/pi-coding-agent")],
  ["openclaw", "OpenClaw", "https://docs.openclaw.ai/install", npm("openclaw")],
  ["opencode", "OpenCode", "https://opencode.ai/docs/migrate-v1/", held("V1 and V2 share the opencode command but differ in ACP and migration compatibility; confirm the intended lineage before tracking it.")],
  ["hermes", "Hermes Agent", "https://hermes-agent.nousresearch.com/docs", {
    type: "github", url: "https://api.github.com/repos/NousResearch/hermes-agent/releases/latest",
  }],
  ["kilo", "Kilo Code", "https://kilo.ai/docs/code-with-ai/platforms/cli", npm("@kilocode/cli")],
  ["copilot", "GitHub Copilot", "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli", npm("@github/copilot")],
].map(([id, name, docs, source]) => Object.freeze({ id, name, docs, source: Object.freeze(source) }));
Object.freeze(vendorCatalog);

// Only stable triples, including calendar versions. These are untrusted strings,
// so never render install commands or pass versions to a shell.
const stableVersion = /^(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})\.(?:0|[1-9][0-9]{0,8})$/;
const MAX_METADATA_BYTES = 256 * 1024;

function compare(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

async function readMetadata(response) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Empty response");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_METADATA_BYTES) throw new Error("Oversized response");
      body += decoder.decode(value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function latest(get, source) {
  let response;
  try {
    response = await get(source.url, {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    return { status: "unavailable", upstream: null };
  }
  if (!response.ok) return { status: "unavailable", upstream: null };
  try {
    const release = await readMetadata(response);
    const version = source.type === "npm" && release?.name === source.name
      ? release.version
      : source.type === "github" && release?.draft === false && release?.prerelease === false
        ? release.tag_name?.replace(/^v/, "")
        : null;
    if (typeof version === "string" && stableVersion.test(version)) return { upstream: version };
  } catch {
    // Do not reflect metadata, URLs supplied by the vendor, or transport errors.
  }
  return { status: "invalid-metadata", upstream: null };
}

export async function buildUpdateReport({ pins = {}, fetch: get = globalThis.fetch } = {}) {
  if (pins === null || typeof pins !== "object" || Array.isArray(pins)) throw new Error("Invalid update pins");
  const allowed = new Set(vendorCatalog.filter(({ source }) => source.type !== "held").map(({ id }) => id));
  for (const [id, version] of Object.entries(pins)) {
    if (!allowed.has(id) || typeof version !== "string" || !stableVersion.test(version)) {
      throw new Error("Invalid update pin: expected a known metadata source and a stable version");
    }
  }
  const tools = await Promise.all(vendorCatalog.map(async ({ id, name, docs, source }) => {
    const pinned = Object.hasOwn(pins, id) ? pins[id] : null;
    const row = { id, name, docs, pinned, deployed: "unverified" };
    if (source.type === "held") return { ...row, upstream: null, status: "unverified-source", reason: source.reason };
    const result = await latest(get, source);
    if (result.status) return { ...row, ...result };
    const change = pinned === null ? 0 : compare(result.upstream, pinned);
    const status = pinned === null ? "unpinned" : change > 0 ? "candidate" : change < 0 ? "upstream-older" : "current";
    return { ...row, upstream: result.upstream, status };
  }));
  return { mode: "report-only", tools };
}

async function main(args) {
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--pins" || !args[1])) {
    throw new Error("Usage: node gui/apps/cli/scripts/repository-update-audit.mjs [--pins FILE]");
  }
  const pins = args.length ? JSON.parse(await readFile(args[1], "utf8")) : {};
  const report = await buildUpdateReport({ pins });
  console.log(JSON.stringify(report, null, 2));
  if (report.tools.some(({ status }) => ["unavailable", "invalid-metadata"].includes(status))) process.exitCode = 2;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main(process.argv.slice(2)).catch(() => {
    console.error("Update audit failed. Expected optional --pins FILE with known IDs and exact stable versions.");
    process.exitCode = 1;
  });
}
