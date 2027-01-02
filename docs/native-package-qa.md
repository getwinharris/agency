# Native package qualification

This maintainer record covers bapX Agents `0.1.0` candidate testing on
10 December 2026 (IST). Keep the evidence for each platform with its build
revision, package, checksum when available, runner, install and launch result,
and any remaining acceptance steps. Review public availability separately.
[Desktop packaging guide](../gui/apps/desktop/README.md#releasing) ·
[Release tracker #60](https://github.com/getwinharris/agency/issues/60)

| Platform | Candidate and runner | Observed result |
| --- | --- | --- |
| Linux x64 | `bapx-agents-v0.1.0-x86_64.AppImage`, source `54326cba33eec27c4635f6f577eef924429cb110`, Desktop packages run `46842745878` attempt 1. SHA-256 `b28a143218ee4068f251a0f811f825c42030aa859d6eb803f08729c85e7ffee2`. Isolated Ubuntu 24.04 x86_64 container on the VPS with Xvfb, a clean profile, and networking disabled. | Launched the downloaded AppImage in its documented extract mode. Observed the `bapX Agents` window, packaged renderer, healthy local backend, and registered host daemon. The app installed the `bapx-cli` 0.1.0 command in the test profile. The CLI created and found the test Git project and completed a Local Codex turn against the repository App Server fixture. The Loops engine recorded a successful local script with exit code `0`. Its output matched the fixture Git revision in both Electron and CLI history. |
| Windows x64 | `bapx-agents-v0.1.0-x64.exe`, source `5ed642162cee86a8cacf390e43aed6ec00343d73` (`refs/pull/169/merge`, PR head `81db35d9e0a9bf306bd4331d609a12b1d260d9ce`), Desktop packages run `46855280542` attempt 1 on Windows Server 2025. SHA-256 `af2bb8aedd5062d3b012dd8da8ecde4fd8a4aac34eb916790bd717f13af753b2`. | The clean runner installed through NSIS, matched the installed executable to the packaged executable, verified the `.cmd` and `.ps1` CLI aliases, and launched the installed app to verify report drafting and fixture cleanup. The executable and installer were unsigned. The exact-main job built and installed but failed when the reporting fixture could not remove a locked directory. The PR still needs review and a qualifying Windows desktop installation on the approved revision. |
| macOS arm64 | Approved `0.1.0` Developer ID signed and notarized DMG pending. Both relevant GitHub macOS arm64 jobs were cancelled because a hosted runner could not be allocated. | Ordinary Gatekeeper and drag-to-Applications acceptance are outstanding. The existing Actions workflow uses an ad-hoc test signature. The release owner needs an approved signing Mac or private runner and an isolated Apple Silicon Mac for the install. |
| Android | `bapx-agents-v0.1.0-android.apk` built from `54326cba33eec27c4635f6f577eef924429cb110` in Android emulator QA run `48510641777` attempt 1 on GitHub-hosted Ubuntu 24.04 with an API 33 x86_64 emulator. | Passed alignment and test-key signature checks, installed the APK, and opened its home-screen entry. The app signed into a loopback HTTPS fixture and retained its cookie across force-stop and relaunch. The actual report panel blocked an exact duplicate and invalidated an edited draft, using simulated GitHub reads. A release-signed APK and supported-device check remain pending. |

[Linux artifact job](https://github.com/getwinharris/agency/actions/runs/46842745878/job/143327210550) ·
[Windows exact-main job](https://github.com/getwinharris/agency/actions/runs/46842745878/job/143327209936) ·
[Windows fix candidate job](https://github.com/getwinharris/agency/actions/runs/46855280542/job/143405957080) ·
[macOS runner result](https://github.com/getwinharris/agency/actions/runs/46842745878/job/143327210456) ·
[Android emulator job](https://github.com/getwinharris/agency/actions/runs/48510641777/job/149027713254)

## Download and verify desktop candidates

Use the successful platform job from the existing Desktop packages workflow.
Keep Actions artifacts private. The checksum validates the installer bytes.
`CANDIDATE.json` identifies the checkout that built them, including a synthetic
merge revision for PR jobs. Record that revision separately from the PR head.

```sh
gh run download "$run_id" -R getwinharris/agency \
  --name "bapx-agents-$platform" --dir "$candidate_dir"
cd "$candidate_dir"
cat CANDIDATE.json
sha256sum --check SHA256SUMS.txt
```

On macOS, use `shasum -a 256 -c SHA256SUMS.txt`. On Windows, use
`Get-FileHash -Algorithm SHA256` and compare each listed file with the manifest.
[Desktop packages workflow](../.github/workflows/desktop-packages.yml)

## Linux launch, Local CLI task, and Automation history

Use a clean Linux desktop or a disposable Linux QA container on the VPS.
Give it a writable test profile and a synthetic Git repository. An offline
container can exercise the local UI and the script Automation without signup,
paid access, or any external service. Launch the executable AppImage directly.
When FUSE is unavailable, use its supported extract mode.

```sh
chmod u+x ./bapx-agents-v0.1.0-x86_64.AppImage
APPIMAGE_EXTRACT_AND_RUN=1 ./bapx-agents-v0.1.0-x86_64.AppImage
```

Confirm the actual app window opens. In the fresh profile, use the app-installed
`$HOME/.local/bin/bapx-cli` to create a project from the synthetic repository.
For offline regression QA, start the app with a test-only `codex` executable
on `PATH` that runs the repository App Server fixture for `codex app-server`.
Use `bapx-cli thread spawn --machine local` with provider `codex` and the test
project, then `bapx-cli thread wait` for `turn/completed`. This covers the bundled
CLI, local daemon and Codex bridge with a deterministic response. It leaves
vendor authentication and model acceptance pending.
[Codex App Server fixture](../gui/plugins/provider-codex/src/bridge/fake-codex-app-server.mjs)

For a vendor-backed Local task, sign in to an approved provider in that isolated
profile, select **Local** in the app, and ask the agent to report the test
repository's Git revision. Confirm the selected CLI ran and its reply matches
`git rev-parse --short HEAD` in that project. Record the provider and model.

Create a one-shot script Automation against the returned project ID and run
it manually. In Automation details, find the output in **Runs** and match the
revision against the repository. Retrieve the same output from the CLI history.
The built-in Automations plugin is named Loops in CLI help.

```sh
cd "$project_dir"
cli="$HOME/.local/bin/bapx-cli"
"$cli" --version
"$cli" project create --name 'Native package QA' --root "$PWD" --json
# Copy the returned project ID, then create the loop and copy its returned ID.
"$cli" loop create --project "$project_id" --name 'Local package QA' --in 1d \
  --script "git -C '$PWD' rev-parse --short HEAD" --json
"$cli" loop run "$loop_id" --project "$project_id" --json
"$cli" loop runs "$loop_id" --project "$project_id" --json
```

This test covers the manual local run. Wait for a scheduled one-shot run and
verify recovery after the desktop goes offline for the separate scheduling acceptance in
[#143](https://github.com/getwinharris/agency/issues/143).
[AppImage launch instructions](../gui/apps/desktop/README.md#linux-appimage-x64) ·
[Automations commands](../gui/plugins/automations/skills/automations/SKILL.md)

## Windows and macOS install

Exercise Windows via the clean Windows Server 2025 job for regression coverage
or an isolated Windows desktop VM for interactive acceptance. For the latter,
invoke the verified installer normally, keep Windows trust checks enabled, and
launch from the Start menu. Check Authenticode and record its status. Verify
sign-in and a Local task on the approved candidate in the VM before publication.
[Windows setup](../gui/apps/desktop/README.md#windows-nsis-x64) ·
[Reporting fixture fix #169](https://github.com/getwinharris/agency/pull/169)

Use the approved signing Mac or private runner to build the exact version and
revision with `dist:mac:release`. Download that DMG to an isolated Apple Silicon
Mac through its intended delivery path, preserve quarantine, and open it using
ordinary Gatekeeper. Drag bapX Agents to Applications, launch it from there, and
record the signing, notarization, first launch and Local task results. Follow
the existing release guide for updates and signed artifacts.
[Apple Silicon release candidate procedure](../gui/apps/desktop/README.md#build-an-apple-silicon-release-candidate) ·
[Gatekeeper issue #88](https://github.com/getwinharris/agency/issues/88)

## Android emulator

Dispatch the existing fixture workflow on an approved ref and confirm the
run's `headSha` matches the intended commit. It builds and installs its own
fixture APK in the hosted emulator. Use the job log for install, home-screen
launch, HTTPS session, relaunch, and report checks.

```sh
gh workflow run android-emulator-qa.yml -R getwinharris/agency --ref "$ref"
gh run list -R getwinharris/agency --workflow android-emulator-qa.yml \
  --event workflow_dispatch --commit "$expected_sha"
gh run watch "$run_id" -R getwinharris/agency --exit-status
```

Use an isolated runner for the emulator. Keep release device and public
publication evidence separate from the fixture-key test.
[Android emulator workflow](../.github/workflows/android-emulator-qa.yml)
