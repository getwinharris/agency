# bapX Agents for Android

The Android app opens an existing bapX Agents workspace over HTTPS in the
phone’s browser session. The launcher selects a general HTTPS browser and pins
the package, even when it falls back to an ordinary tab. Sign-in cookies stay
with that browser. The hosted
workspace owns project access, thread creation and reconnection. Keep the
workspace service and its agent runtime available independently of a desktop.

## Build a signed APK

Install a JDK and Python 3. Set `ANDROID_HOME` to a local Android SDK
with API 36 and build-tools 36.0.0.

```bash
sdkmanager 'platforms;android-36' 'build-tools;36.0.0' platform-tools
```

Set `BAPX_ANDROID_WORKSPACE_URL` to the verified HTTPS address of the hosted
**bapX Agents workspace**. Confirm that it handles account sign-in and agent
threads without a desktop running. Marketing, documentation, MediaHub, and
Admin are separate services.

Supply `BAPX_ANDROID_KEYSTORE`, `BAPX_ANDROID_KEY_ALIAS`, and
`BAPX_ANDROID_KEYSTORE_PASSWORD` using the release signing environment. Set
`BAPX_ANDROID_KEY_PASSWORD` when the key uses a different password. Keep the
same owner-managed signing key across updates.

```bash
bash gui/apps/android/build.sh
```

The command verifies the signature and writes
`gui/apps/android/dist/bapx-agents-v0.1.0-android.apk`. The package ID is
`in.bapx.agents`. For a release, increase `versionCode` in `AndroidManifest.xml`
and set the corresponding `versionName`.

## Emulator checks in pull requests

Changes to the Android app, GitHub plugin, or Android QA workflow trigger a
disposable Android emulator test. It uses a temporary signing key and an isolated HTTPS
fixture to verify first launch, test sign-in, and session retention on
relaunch. In that same browser, it mounts the shipped GitHub plugin reporting panel
in a test host. With disposable fields and ADB taps, it checks an exact bug
duplicate blocks a new draft and a feature draft points to the intended repository.
The GitHub search response is simulated. It never submits an issue, publishes
an APK, or verifies a real hosted workspace.

## Verify on a device

Before publishing, use an owner-signed staging candidate and the real staging
account and workspace services. The emulator fixture is not a release gate
substitute. Record the APK source revision, signer fingerprint, staging backend
revision, device, browser, and outcome without including account credentials.

1. Install with `adb install -r` on a test device. Open bapX Agents and confirm
   the approved workspace opens in the intended HTTPS browser session.
2. With the desktop off, sign in as a staging member with an active bapX Cloud
   entitlement for the selected workspace. Reopen an existing thread and run
   a short hosted task to completion. Verify the same identity cannot switch
   to a Free or unauthorized workspace.
3. Downgrade or revoke that fixture's entitlement. Without signing out or
   clearing browser state, close and relaunch the app. Verify that both the
   workspace UI and its underlying authenticated operation API deny cloud
   execution, while sign-in, recovery, and upgrade remain reachable.

Access is enforced by the workspace service, not by the launcher or a retained
cookie. Free stays desktop-local; do not distribute an APK for Free. Keep the
release gate linked to [the entitlement acceptance in #50](https://github.com/getwinharris/agency/issues/50).
