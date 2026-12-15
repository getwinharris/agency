# Isolated Stripe Test subscription rehearsal

Run `cargo test --locked --test stripe_events` in `core/`. The integration test
starts a loopback Axum endpoint, generates a signing key in memory and stores
the disposable ledger in a private temporary directory. It uses no merchant
access and exposes no route in the public web process.

The fixture follows Stripe's [raw payload signature guidance](https://docs.stripe.com/webhooks/signature)
and [event delivery guidance](https://docs.stripe.com/webhooks#event-ordering).
It treats an event as a reason to retrieve the current subscription. Arrival order
and Checkout returns do not establish payment. The retrieval function is a
synthetic snapshot source. A real adapter must fetch the matching Test
subscription with its latest invoice expanded under the dedicated seller's
credentials. Validate monthly INR prices and bind owner, customer and subscription
from trusted server records before granting any access.

## Acceptance matrix

The loopback test starts with Max on the shop workspace. Every row must leave
that entitlement unchanged. A subscription event carries misleading workspace
metadata to exercise the server-owned binding.

| Delivery | HTTP | Studio after reconciliation |
| --- | --- | --- |
| Paid event while subscription lookup fails | 503 | None |
| Same delivery once the lookup recovers | 200 | Smart |
| Change to Pro | 200 | Pro |
| Payment failure, now past due | 200 | None |
| Late paid event while still past due | 200 | None |
| Payment recovery | 200 | Pro |
| Unrecognized price | 200 | None |
| Active with an open invoice | 200 | None |
| Paid period ended | 200 | None |
| Renewal | 200 | Pro |
| Cancellation | 200 | None |
| Late creation after cancellation | 200 | None |
| Replay of the original paid delivery | 204 | None |
| Checkout completion alone | 204 | None |

The ledger commits the entitlement and event ID in the same file replacement
under an exclusive lock. Five concurrent copies must produce one commit. A new
reader must recognize a duplicate without a second lookup. Other tests reject
tampered bodies, unsupported or stale signatures, future timestamps, foreign
signing keys, live events, other accounts and crossed customer or subscription IDs.

These checks exercise a conservative test policy at delivery time. They do not
provide a production service, ongoing expiration enforcement, durable customer
bindings, live eligibility or real Stripe Test delivery. Production still needs
an authenticated owner workflow, secret rotation, a bounded durable event store,
periodic reconciliation, an agreed grace policy and verified provider events.
