# First-party account mail baseline

On 10 December 2026 at 18:34 UTC the Cloud release owner checked the
authoritative production DNS, the Hostinger VPS listeners and the public
account availability endpoint. The two advertised authoritative nameservers
gave identical, authoritative NOERROR answers to six questions each.

| DNS question | Records on each authority |
| --- | ---: |
| mail.bapx.in A | 1 |
| mail.bapx.in AAAA | 0 |
| bapx.in MX | 0 |
| bapx.in TXT matching SPF | 0 |
| _dmarc.bapx.in TXT matching DMARC | 0 |
| bapx.in NS | 2 |

The mail A record's reverse name differed from mail.bapx.in. Public HTTPS
on that hostname presented a self-signed certificate. The VPS had zero
local listeners on ports 25, 465, 587 or 993. The public apex returned
`{"emailCodeSignup":false}` from `/api/auth/signup/availability`.
External email delivery and receipt remain unverified.

Repeat with `dig +norecurse +noall +comments +answer @AUTHORITY NAME TYPE`,
a validating TLS client, `ss -lnt` and the apex availability endpoint.
An isolated controlled Exim receipt covers the test relay only. Hostinger's
[SMTP policy](https://www.hostinger.com/support/7854530-is-smtp-port-25-blocked-on-hostinger-vps/)
does not establish delivery on this VPS. The [platform mail issue](https://github.com/getwinharris/agency/issues/141)
holds the domain and external acceptance gates.
