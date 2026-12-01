# Signup SMTP fixture (#141)

This is a source-only test of transactional signup code submission. It does
not add a mail setting, live sender, runtime feature switch, mail route, or
connector. Ordinary `serve-web` still does not mount the signup-code routes.
Legacy invite onboarding and the shared App sign-in are unchanged.

The test-only `Sender` implementation accepts literal loopback addresses
only. It requires certificate-validating STARTTLS before sending
authentication and accepts only the final SMTP 250 for the one-recipient
message. This is relay acceptance, not inbox delivery. The sender, subject,
and signup purpose are fixed, and transport details, secrets, response
strings, and message bodies are not returned to callers. Each attempt has
a total deadline and uses one connection without retrying.

The existing proof store is the single authority. A definite refusal
leaves the code unusable and allows the existing throttled retry path.
When a submission may have happened but the final acknowledgement was
not observed, the proof stays unusable and a replacement is held until
expiry. No uncertain transport result can authorize a login or account.

## Local verification

Use the supported Rust toolchain, OpenSSL, and a private writable temp
directory (set `TMPDIR`). The fixture makes its own ephemeral CA and leaf
key without network access, listens on a literal 127.0.0.1 address, and
removes the generated certificates and private key afterwards. The Rust
adapter and Lettre/Rustls test dependencies are excluded from ordinary
non-test builds.

```sh
cd core
cargo test --locked --offline --lib signup_service -- --test-threads=1
```

Do not use this test to infer a functioning public mail service. Before
enabling any real sender, the owner must separately verify the authorized
mail server and DNS/TLS configuration, queue behavior, controlled inbox
delivery and independent actual signup and browser acceptance. No DNS,
shared web deploy credential, hosted-site mailbox or customer contact
address is changed by this patch.
