# Web release metadata verification

On 10 December 2026 at 17:19:30 UTC, the retry job reached the VPS for main
commit `44b76ac078d553bbf93ba876562536a2c1069f19`. The installed driver's
journal recorded a generic build-verification refusal before it downloaded a
release or changed the live service. The [attempt record](https://github.com/getwinharris/agency/actions/runs/48599672321/attempts/1)
later showed successful App, Core and web jobs. The driver and source matched.
The original REST payload was not logged, so the exact field that caused the
refusal remains unknown.

The candidate verifies the same identities and success conditions on each
read. A missing current job can appear after its run status is visible.
A failed job from a prior attempt can precede its replacement. Neither
observation permits activation. A current failed job, a newer attempt or a
different identity refuses the release immediately.

## Historical GitHub samples

A read-only sweep checked the 15 most recent Public web pushes to main at
17:25 UTC using the same run and paginated job endpoints as the driver.
All 13 successful runs verified. Both failed runs were refused on their first
read. Timings ranged from 526 to 2,265 ms with a median of 1,558 ms.

| Run / attempt | GitHub conclusion | Driver result |
| --- | --- | --- |
| [48599672321/2](https://github.com/getwinharris/agency/actions/runs/48599672321/attempts/2) | success | verified |
| [48596386510/1](https://github.com/getwinharris/agency/actions/runs/48596386510/attempts/1) | success | verified |
| [48586987428/1](https://github.com/getwinharris/agency/actions/runs/48586987428/attempts/1) | success | verified |
| [48579763781/1](https://github.com/getwinharris/agency/actions/runs/48579763781/attempts/1) | success | verified |
| [48570080046/1](https://github.com/getwinharris/agency/actions/runs/48570080046/attempts/1) | success | verified |
| [48569042088/1](https://github.com/getwinharris/agency/actions/runs/48569042088/attempts/1) | success | verified |
| [48568338233/2](https://github.com/getwinharris/agency/actions/runs/48568338233/attempts/2) | failure | refused: unsuccessful workflow |
| [48567614676/2](https://github.com/getwinharris/agency/actions/runs/48567614676/attempts/2) | failure | refused: unsuccessful workflow |
| [48564041971/2](https://github.com/getwinharris/agency/actions/runs/48564041971/attempts/2) | success | verified |
| [46842745862/1](https://github.com/getwinharris/agency/actions/runs/46842745862/attempts/1) | success | verified |
| [46604396489/1](https://github.com/getwinharris/agency/actions/runs/46604396489/attempts/1) | success | verified |
| [46601689413/1](https://github.com/getwinharris/agency/actions/runs/46601689413/attempts/1) | success | verified |
| [46589106409/1](https://github.com/getwinharris/agency/actions/runs/46589106409/attempts/1) | success | verified |
| [46588003620/1](https://github.com/getwinharris/agency/actions/runs/46588003620/attempts/1) | success | verified |
| [46587731618/1](https://github.com/getwinharris/agency/actions/runs/46587731618/attempts/1) | success | verified |

## Reproduction

Run `bash deploy/qa/test-release-metadata.sh`. The original 26 deterministic
metadata cases check observation order, pagination, failed-job reruns,
terminal denials, identity mismatches, invalid responses and bounded
exhaustion. Three additional time-budget cases are deterministic: a pending
retry cannot consume the preparation reserve; both gates share the clock
after a simulated lock and slow pull; and exhausted activation does not
consume the recovery budget. Two real local subprocess cases verify that a
slow command times out and a TERM-ignoring command is killed within the
termination grace. A local inherited-descriptor test also verifies that the
deployment lock remains held by the driver after the bounded flock child
exits. The fixtures do not contact the VPS or mutate its services.
The two normal verification calls still precede release preparation and
activation. Preserve the independent ancestry, manifest, digest, Compose
checksum and rollback checks. The internal absolute deadlines are 240 seconds
for preparation, 410 seconds for activation and 560 seconds for rollback,
leaving 40 seconds of service margin under the unchanged 10-minute wrapper.
A budget refusal before activation leaves the current release unchanged.
A failed or timed-out activation enters the independent recovery window;
if recovery cannot be completed and verified, the driver retains its durable
pending receipt. A real slow release and rollback must be verified in the
approved environment after installing the reviewed driver.

The historical sweep sampled settled snapshots. A real main push with the
reviewed driver installed is needed for live release acceptance. A successful
first read on that push establishes a normal release. A retry is observed
live only if the journal records a pending read followed by verification.

See the GitHub API documentation for [workflow runs](https://docs.github.com/en/rest/actions/workflow-runs)
and [workflow jobs](https://docs.github.com/en/rest/actions/workflow-jobs).
