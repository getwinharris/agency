import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
const view = readFileSync(new URL("./ThreadDetailView.tsx", import.meta.url), "utf8");
const prompt = view.match(/const REPORT_BUG_PROMPT = \[([\s\S]*?)\]\.join/)?.[1] ??
  view.match(/const REPORT_BUG_PROMPT =\s*"([^"]+)"/)?.[1];
test("both paths start a first-party, review-first report without auto-sending", () => {
  assert.ok(prompt);
  assert.match(prompt, /getwinharris\/agency/);
  assert.match(prompt, /open and closed issues/);
  assert.match(prompt, /actual and expected/);
  assert.match(prompt, /explicit approval/);
  assert.match(prompt, /normal harness command approval/);
  assert.match(prompt, /only an enabled github plugin from builtin:github/);
  assert.match(view, /plugin.id === "github" && plugin.enabled && plugin.source === "builtin:github"/);
  assert.match(prompt, /Verify and return the resulting GitHub link/);
  assert.match(prompt, /create no duplicate/);
  assert.match(prompt, /client data/);
  assert.doesNotMatch(prompt, /David|Cloudroom|feedback tool/);
  assert.match(view, /setDraft\(\{ text: REPORT_BUG_PROMPT, mentions: \[\], attachments: \[\] \}\)/);
  assert.match(view, /initialPrompt: REPORT_BUG_PROMPT/);
  assert.doesNotMatch(view, /\/api\/v1\/cloudroom\/bug-report-clicked/);
});
