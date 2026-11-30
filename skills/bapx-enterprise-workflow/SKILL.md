---
name: bapx-enterprise-workflow
description: Prepare or resume a scoped bapX team handoff for a Git project, using the local inventory, approved project context, and existing GitHub, Browser Use, and Automations tools when authorized.
---

# bapX team handoff

This skill is a playbook, not an account, credential, or access grant.
Start in the user's approved checkout and confirm the intended project,
revision, and recipient before reading or sending team context.

## Establish the local source of truth

From within the Git checkout, inspect `git status --short` and
`git rev-parse HEAD`. Use the local project inventory:

```sh
bapx-cli project inventory generate
bapx-cli project inventory check
room-cli project inventory map
room-cli project inventory index
```

Both CLI names use the same inventory implementation. The generated
`.agents/map.mmd` and `.agents/index.json` describe eligible tracked paths,
not file contents or an enterprise-wide catalog. Use `map` or `index` for
read-only output; use `generate` only in a stable, writable checkout.
Review the results before sharing any path; hidden, untracked, credential,
generated, and linked paths are deliberately excluded.

## Hand off only the approved context

Record the project and branch or commit, task outcome, relevant reviewed
paths, checks run with their results, and the next action or blocker. Give
the recipient the smallest useful summary, not a whole transcript or
workstation export. When the user has approved sending it to a known,
in-scope thread, check it with `bapx-cli thread show THREAD_ID --no-pr --json`;
then use `bapx-cli thread tell THREAD_ID --message-file PATH` if the client
allows that route. Treat a missing project, inaccessible thread, or scope
mismatch as a stop; do not search across tenants or change permissions.

Inspect existing GitHub connection status in an approved workspace with
`bapx-cli cloud github status`. Connection status does not grant repository
or deployment rights. Use the project owner's authorized GitHub connection,
and obtain approval for writes outside the authorized change. Never put
tokens, keys, session data, customer records, or `.env` contents in a
handoff or commit.

## Verify in the same scope

- **Browser Use:** Read the bundled `ego-browser` skill. Check
  `bapx-cli browser --help` for the native command surface, and use only an
  explicitly authorized page or browser space. Record viewport, concrete
  result, and relevant revision. A browser listed on a host is not a grant
  to use its signed-in profile.
- **Automations:** For the approved project, use the existing Automations
  panel. If using the CLI, first check `bapx-cli loop list --help` on the
  connected client. Only use `bapx-cli loop list --project PROJECT_ID --json`
  if that help shows both flags and you know the approved project ID.
  Otherwise, use the scoped Automations panel rather than an unscoped list.
  For a requested local recurrence, follow the `create-loop` skill; do not
  create a new job merely to test discovery. Keep verified local runs
  separate from runs on bapX-managed infrastructure.

Use the native client and local checkout for this workflow. Treat a paired
private Core as an authorized pilot only, and verify that specific workspace
before using it. Public Cloud, hosted automation, and Enterprise aggregation
are not implied by this skill; see the [bapX rollout status](https://docs.bapx.in/release-notes/#pending).
If a command or capability is unavailable, say what was not verified
and leave it pending.
