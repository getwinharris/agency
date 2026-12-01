# Signup SMTP fixture (#141)

This is a disposable test and staging harness for transactional signup-code
submission. Ordinary `serve-web` still does not mount the signup-code routes,
even if the staging feature is compiled. Legacy invite onboarding and the
shared App sign-in are unchanged.

The fixture sender only accepts a literal loopback relay and the single
synthetic recipient `member@example.test`. It requires certificate-validating
STARTTLS before sending authentication and accepts only the final SMTP 250 for
the one-recipient message. This is relay acceptance, not inbox delivery. The
sender, subject, and signup purpose are fixed, and transport details, secrets,
response strings, and message bodies are not returned to callers. Each attempt
has a total deadline and uses one connection without retrying.

The existing proof store is the single authority. A definite refusal
leaves the code unusable and allows the existing throttled retry path.
When a submission may have happened but the final acknowledgement was
not observed, the proof stays unusable and a replacement is held until
expiry. No uncertain transport result can authorize a login or account.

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
The first-party Host/Origin checks and secure cookie settings are intact:
the automated HTTP rehearsal sets the apex Host and Origin on loopback, and
does not alter production DNS, origins, or browser settings.

Do not use this test to infer a functioning public mail service. Before
enabling any real sender, the owner must separately verify the authorized
mail server and DNS/TLS configuration, queue behavior, controlled inbox
delivery and independent actual signup and browser acceptance. No DNS,
shared web deploy credential, hosted-site mailbox or customer contact
address is changed by this patch.
