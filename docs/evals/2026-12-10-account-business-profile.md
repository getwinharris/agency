# Member business profile

An invited member can enter an organization name and a short business description in the first account window after registration. An email-code signup reaches that window after the member signs in. Saving a profile leaves membership and paid Cloud entitlements unchanged.

## Invitation and profile checks

On December 10, the isolated candidate at `10659739da62d11f45e2e441318df41bdddaf243` passed the following checks using two disposable members and an operator. Each member used a fresh Ego browser profile, one at 1440×1000 and the other at 390×844. The second member shared the fixture server and account store with the first.

| Action | Observed result |
| --- | --- |
| GET the profile as a guest | 401 |
| GET the profile with the operator identity | 403 |
| Accept a new invitation | Account window shows “Set up your business profile” |
| Read the new member’s profile | 200 with a null profile on both accounts |
| Save the organization name and business description | Confirmation appears and the API returns both values |
| Submit a different account ID from the same session | 409 |
| Submit a whitespace-only organization name or empty description | 400 in each case |
| Submit a 101-character name or 241-character description | 400 in each case |
| Submit a newline in the name or a NUL character in the description | 400 in each case |
| Include a role field in the body | 422 |
| Read the saved record after the rejected updates | Original name and description remain intact |
| Try to use Admin as a member | 403 |
| Sign out and sign back in | The saved values appear under “Your business profile” |
| Edit the description and save | API returns the new description |

Build the private candidate using `deploy/web.Dockerfile`, supply its commit to both `BAPX_WEB_REVISION` and the OCI revision label, and run `node deploy/qa/admin-staging.mjs IMAGE FULL_SHA`. The harness binds its own private TLS gateway and verifies the candidate before it creates disposable test accounts. The full HTTP status checks are in `deploy/qa/admin-browser.js`.

The review regression suite also exercises a session switch during profile loading, an old edit submitted after another update, and an identical retried save. Rust tests cover the isolated write budget, the response timeout with a stalled disk job, and the distinction between a pre-rename failure and an unconfirmed directory sync after replacement.

For the separate email-code path, use the [signup SMTP fixture](../../core/docs/signup-mail-fixture.md) with a fresh store and controlled catcher. Request a code, finish registration, sign in, save the profile, reopen the account and edit the description. Production rollout and exact live evidence belong on [issue #61](https://github.com/getwinharris/agency/issues/61).
