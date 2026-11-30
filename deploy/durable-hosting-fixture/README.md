# Durable hosting protocol fixture

This proof for [#162](https://github.com/getwinharris/agency/issues/162) is not a
hosting or Loops service. It complements the existing containerized
`deploy/dynamic-pilot` smoke test. That smoke exercises actual deployment
plumbing; this fixture exercises restart boundaries against a deterministic
HTML artifact and a separate local SQLite-backed provider simulator.

Run on Linux using the Node version in `gui/.nvmrc` (Node 22 in CI). The current Node 24 also works:

```sh
node --test deploy/durable-hosting-fixture/recovery.test.mjs
BAPX_FIXTURE_CHROME="$(command -v google-chrome)" \
  node --test deploy/durable-hosting-fixture/recovery.test.mjs
```

The test supervisor uses SIGKILL after the committed build and after the provider
effect but before the worker saves its receipt. A later worker reads persisted
state. Approval is tied to the exact scope and preview. The provider reuses a
stable key for the account, business, project and source revision, and a
replaced ledger or a missing receipt after a publish claim fails closed.
A claim that crashes before writing a provider receipt needs reconciliation,
not an automatic retry. Browser QA exercises both loopback
preview and published fixture URLs on ephemeral ports.

IDs entered into this local test CLI are fixture inputs, not credentials.
Nothing provisions a customer app, binds a public port, or grants permission.
A real integration must derive identity and entitlements on the server,
authenticate approvals, keep independent deploy lookup and idempotency, and feed
the same run history to Loops, the CLI and the dashboard.
