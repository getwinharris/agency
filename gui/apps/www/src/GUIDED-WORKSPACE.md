# Public guided workspace

The v23 static fixture restores the Agency workspace browser build reviewed on
2026-11-28. The assets in `public/brand/guided-workspace/` are the HTML's
transitive visual and script dependencies from the verified recovery manifest.
No cached API responses, application state, credentials, or live session data
are shipped. The sample conversation is embedded in the fixture code.

The public adaptation changes the parent's message target from a local review
port to the page origin. The homepage verifies the sender's frame and its
opaque origin before accepting Local/Cloud changes. The iframe allows scripts
without same-origin privileges. Core serves only the demo namespace with
non-credentialed CORS; its HTML adds a sandbox policy and blocks connections
and form submission. The bootstrap supplies memory-only storage; background
APIs and diff workers are inactive in this sample.

Acceptance: use the homepage CTA, Play, Send, observe the sample reply and
Goal, switch Local to Cloud and check the heading, choose Claude Code and a
model, and check compact width without page overflow. No production API
requests should be sent from the fixture.
