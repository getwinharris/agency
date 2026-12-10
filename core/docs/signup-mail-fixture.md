# Signup SMTP fixture (#141)

Use this staging harness to exercise invitation-free Free account creation
with a disposable account store. Ordinary `serve-web` keeps account mail disabled unless the operator explicitly
configures the transactional sender for public accounts. Existing
invitations and the shared App sign-in use the same account service.

The fixture sender only accepts a literal loopback relay and the single
synthetic recipient `member@example.test`. It requires certificate-validating
STARTTLS before sending authentication and accepts only the final SMTP 250 for
the one-recipient message. This is relay acceptance, not inbox delivery. The
sender and the template for each account mail purpose are fixed, and transport details, secrets,
response strings, and message bodies are not returned to callers. Each attempt
has a total deadline and uses one connection without retrying.

The existing proof store is the single authority. A definite refusal
leaves the code unusable and allows the existing throttled retry path.
When a submission may have happened but the final acknowledgement was
not observed, the proof stays unusable and a replacement is held until
expiry. No uncertain transport result can authorize a login or account.

## Member account recovery

After verifying an email during signup, members can use **Forgot password?**
or **Forgot username?** on the shared sign-in page. Member sign-in identifiers
are email addresses. Identifier reminders return the address by email. A reset
code expires after ten minutes, works once in the requesting browser, and
requires a new sign-in. Resetting the password revokes existing member sessions.
The same recipient restriction and certificate checks apply to all three messages.

Operator accounts, invite-only accounts without evidence of email verification,
and unknown addresses receive the same public request response. They receive no
recovery mail. Account records created before email attestation was available
require an independently verified recovery process. When transactional mail
is disabled, both entry links explain that email recovery is unavailable.

## Local verification

Use the supported Rust toolchain, OpenSSL, and a private writable temp
directory (set `TMPDIR`). The fixture makes its own ephemeral CA and leaf
key without network access, listens on a literal 127.0.0.1 address, and
removes the generated certificates and private key afterwards. The integrated
HTTP tests request a code, capture it from the actual STARTTLS SMTP bytes, and
redeem it exactly once as an ordinary member after the relay's final 250.
Explicit rejection and a missing final reply cannot register or sign in,
even when the catcher saw a code.

```sh
cd core
cargo test --locked --offline --lib signup_service -- --test-threads=1
```

For manual staging, build the separate example with its explicit feature.
It takes an absolute, nonexistent data path it creates in private storage, a
web fixture root, literal loopback HTTP and SMTP socket addresses, and a
fixture CA PEM file. It reads no production account or relay settings.
The SMTP catcher must present a leaf certificate for the relay IP, use
`fixture-user` / `fixture-pass`, and never forward mail. The example refuses
existing data directories. Remove the staging scratch directory when done.

```sh
cargo check --locked --features signup-smtp-staging --example signup-smtp-staging
cargo run --locked --features signup-smtp-staging --example signup-smtp-staging -- \
  "$FIXTURE_WEB_ROOT" "$ABSOLUTE_UNUSED_DATA_PATH" 127.0.0.1:8080 \
  127.0.0.1:2525 "$FIXTURE_CA_PEM"
```

The ordinary build does not include the example or the optional SMTP adapter.
The first-party Host/Origin checks and secure cookie settings also apply to the
example. For browser QA, use an isolated HTTPS browser profile mapped to the
local staging proxy for `bapx.in`. Preserve the apex Host and Origin and trust
only the disposable staging certificate in that browser. Check the staging
gateway identity before submitting so the browser cannot fall through to the
public account.

## Verify delivery from the bapX VPS

Use this mode once the mail owner has provisioned the bapX VPS relay with
STARTTLS, `AUTH PLAIN` advertised after TLS, a certificate for `mail.bapx.in`,
and a dedicated transactional credential for `noreply@bapx.in`. Supply the
operator-approved issuing CA trust anchor in `VPS_SMTP_CA_PEM`. Use one approved,
controlled inbox and a fresh, private stage. Use a private file outside all source checkouts and the web
root with mode `0600`. Supply the exact normalized mailbox address as
`recipient` and the SMTP authentication values as `username` and `password`
in that JSON file. Keep the file out of source, command arguments, and evidence.

```sh
cargo run --locked --features signup-smtp-staging --example signup-smtp-staging -- \
  "$STAGING_WEB_ROOT" "$ABSOLUTE_UNUSED_DATA_PATH" 127.0.0.1:8080 \
  "$VPS_SMTP_ADDRESS" "$VPS_SMTP_CA_PEM" "$PRIVATE_RELAY_ACCOUNT_FILE"
```

The example uses the supplied literal SMTP socket address, checks the peer
certificate for `mail.bapx.in`, and sends only to the configured address.
Record the source SHA, runner, relay identity, recipient ownership, receipt
time, and Message-ID with the code and credentials omitted.

1. In a fresh desktop or mobile browser session, open the staging signup page
   without an invitation or an existing session. Request a code for the
   controlled address and observe it arrive from `noreply@bapx.in` in that inbox.
2. Redeem the code in that browser. Sign in and confirm the account is an
   ordinary Free member with no payment, Cloud access, or Admin permission.
   Repeat with a clean store for the other viewport.
3. In a clean rehearsal, verify a code older than ten minutes is denied.
   Confirm the already-redeemed code cannot be used again and repeated requests
   do not send outside the cooldown and hourly limits. The existing proof
   store tests cover the expiry, replay, and send limits without real mail.

Staging logs distinguish a definite relay failure, unconfirmed submission,
and a local store failure without including addresses, codes, or credentials.
After a confirmed SMTP acceptance the sender retries only the local ledger
acknowledgment. If the process crashes before saving that acknowledgment,
the existing flow cannot prove delivery. Start a fresh isolated stage and
request a new code for the controlled inbox. The staging command deliberately
creates a new signing key and store on each run.

Keep public email-code activation off until the mail owner has verified DNS,
TLS, queue behavior, and real inbox delivery and an independent verifier has
recorded browser redemption. The loopback catcher verifies SMTP submission
only.

## Qualify the ordinary web image

The public web image compiles the Rust `account-mail` feature. Without
`BAPX_ACCOUNT_MAIL_CONFIG_FILE`, the ordinary `bapx-core serve-web` process
serves invitation signup and keeps email signup and recovery disabled. A
present but unreadable or invalid configuration prevents startup. The image
and the standard first-party Compose file contain no mail credentials.

On an isolated instance, mount an operator-provisioned JSON file read-only
at an absolute path outside the web root and source checkout. Grant the
web process ownership or read access with owner-only file permissions (0400
or 0600). Set `BAPX_ACCOUNT_MAIL_CONFIG_FILE` to the path **inside the
container** and enable the existing account store. Keep the private data
volume and proof key stable when replacing the container. Save protected
backups of both. A key mismatch with an initialized ledger stops startup.

| Required field | Value |
| --- | --- |
| `relay` | Literal IP and submission port reachable from the web container. |
| `tls_name` | `mail.bapx.in`, matched against the relay's TLS certificate. |
| `sender` | `noreply@bapx.in`, the fixed transactional envelope and From address. |
| `recipient_policy` | `public_accounts`, explicitly authorizing the account service to contact eligible requested addresses. |
| `username`, `password` | Dedicated credentials authorized for account mail on that relay. |
| `ca_pem` | One PEM-encoded trusted relay CA certificate. |
| `proof_key_hex` | 64 hex digits representing a stable cryptographically random 32-byte key. |

The public recipient policy authorizes only templates and recipients selected
by the account service. It requires an approved transactional relay. It does
not select the isolated example's one-recipient policy. For qualification,
use a separate instance, store and relay that can deliver only to the
controlled inbox. Exercise signup through actual receipt, replace the web
container, finish registration in the same browser and check that replay
fails. Then exercise verified-member recovery, recovery after relay refusal,
and invitation sign-in with the option disabled.

Enabling this configuration on the public deployment would expose the public
account email routes. Keep that deployment invite-only until the mail owner
has verified the inbound and outbound domain, working TLS, external recipient
delivery and an independently observed browser redemption under issue #141.
