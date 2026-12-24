# ppilot phone: iPhone real devices

Use the requested device or the available saved default from `ppilot phone default`. Use ProfilePilot's desktop app and `ppilot phone` throughout. Select the real USB UDID from `iphone devices`, preserve signing and connection settings on that device, then use the returned `iphone-?` device ID for ordinary phone commands. Do not substitute an Android serial or a Chrome emulated iPhone.

## First connection

Windows and macOS support automatic USB preparation for iOS 15–18+ (`17.4+`/`18+` userspace tunnel, `17.0–17.3` CoreDevice tunnel, `15–16` developer image + `runwda`). Windows requires Apple's device driver (Apple Devices). The user unlocks the phone, trusts the computer and enables Developer Mode (iOS 16+), and enables Settings → Developer → Enable UI Automation. Never request the user's passcode or Apple password in chat.

```text
ppilot phone iphone setup
ppilot phone iphone doctor
ppilot phone iphone devices
ppilot phone iphone devmode-reveal --udid <discovered-UDID>
ppilot phone iphone prepare-wda
```

`setup` downloads and checks a pinned go-ios build. `prepare-wda` returns an **unsigned** Appium WebDriverAgent IPA. Neither grants phone control. The desktop “添加设备 → iPhone 真机” page exposes the same preparation steps.

On macOS the user can sign/install WebDriverAgent with Xcode. A complete signed IPA can be installed with `iphone install-signed --udid <UDID> --ipa <path>`.

On Windows without a Mac, the user installs the prepared IPA once using Sideloadly and their own Apple ID. Apple authentication stays in Sideloadly. A free-account signature expires and must be renewed. Sideloadly may omit the nested XCTest signature; after its initial install:

```text
ppilot phone iphone signing-setup
ppilot phone iphone sign-sideloadly --udid <UDID>
```

This explicit repair uses `%APPDATA%/Sideloadly/key.pem` and matching `cert-*.pem` on Windows (or local `codesign` identities + provisioning profile on macOS), reads the WDA provisioning profile from that USB phone, checks device/bundle/certificate/expiry, then re-signs the full IPA and installs it. It never reads Apple login/session files. Temporary signing materials are deleted afterward. On Windows `signing-setup` needs Python 3.11+ and creates an isolated environment; on macOS native `security` + `codesign` are used directly. If multiple WDA bundles match, select the user's intended `--bundle-id`; do not choose arbitrarily.

```text
ppilot phone iphone usb-start --udid <UDID>
ppilot phone iphone usb-status
```

On macOS, `usb-start` attaches to an idle, ready WDA first, then prefers Xcode to launch the installed runner for the selected UDID. It honors DEVELOPER_DIR and xcode-select; if only Command Line Tools are selected, one Xcode in /Applications can be discovered automatically. Use `--launcher go-ios` for the portable launcher or `--launcher xcode` to require Xcode for a cold start. Windows uses go-ios. The `launcher` field in usb-status reports existing, xcode, or go-ios.

The background job reports USB checks, tunnel, developer image, runner and readiness. It owns its processes and a loopback-only USB forward. It does not stop another go-ios agent or replace another WDA session. `usb-status` returns `deviceId` once ready. `iphone usb-stop --udid <UDID>` cancels preparation or closes the connection. No input is sent by connection setup.

An already-running WDA can instead be added with `iphone add --endpoint http://127.0.0.1:8100 --name iPhone`. Only explicit loopback or private-LAN IP roots are accepted. WDA itself has no authentication; use USB by default. Saved USB records require explicit reconnection after restarting ProfilePilot.

## Observe and operate

```text
ppilot phone list
ppilot phone doctor --device <iphone-ID>
ppilot phone start --device <iphone-ID> --mode view --controller <name> --task <task>
ppilot phone action --params-file <UTF-8-JSON-file>
ppilot phone pause --device <iphone-ID>
ppilot phone resume --device <iphone-ID>
ppilot phone stop --device <iphone-ID>
```

Use `--mode control` only within the user's authorized scope. Actions use the returned session ID and generation plus a new UUID request ID:

```json
{"id":"iphone-…","sessionId":"…","generation":1,"requestId":"UUID","action":{"kind":"screenshot"}}
```

Supported: `screenshot`, `snapshot` (pruned compact `@e1`/`@e2` elements + tree summary), `find`, `tap`, `swipe`, `text`, `click`, `fill`, `scroll`, and `key` (`home`, `enter`, `search`, `backspace`, `delete`, `tab`, `escape`). Screenshot coordinates are physical pixels; ProfilePilot converts to iOS logical points. Refresh the screenshot before coordinate input and after each input. A rotated/stale frame is rejected. References belong to the latest snapshot or post-action observation. Read a fresh snapshot after input without observation, or if the referenced control changed. Ref-based input requires a uniquely resolved native WDA element. Selector fields: `ref` (e.g. `"@e1"`), `resourceId` (maps to accessibility `name`), `description` / `text` (maps to `label` / `value`), `className` (maps to `type`), and `enabled`; input requires one exact visible match.

Ordinary CLI input waits 500 ms and returns a fresh WDA JSON tree in `data.observation.tree`, with `actionOutcome: "completed"` and `observationStatus: "available"`. This tree supports selector reasoning; it does not refresh the screenshot needed for pixel coordinates. Use `--no-observe` or JSON `observeAfter: false` to skip. If observation fails, `observationStatus: "unavailable"` preserves confirmed input: check control/read again without repeating the action. The wait is a current sample, not a guarantee of asynchronous completion or transient-event capture.

Pause/stop are host-side. iPhone has no ProfilePilot Android overlay, hardware-input takeover detection, Android back/recents keys, ADB/APK access or Android companion permissions. A user who wants to operate the phone should pause from the computer first. Do not use Android-only wrapper/flow/follow/camera commands for iPhone. Current preview uses consecutive PNG frames, not a video stream.

Never resume after user takeover without explicit return of control. A disconnect, generation mismatch, identity change or uncertain input is final for that action; observe state and do not retry or switch routes. A restarted desktop does not restore authority. Finish with `phone stop`; use `phone disconnect`/`iphone usb-stop` to stop the USB connection too.

Implementation references: [Appium non-macOS hosts](https://appium.github.io/appium-xcuitest-driver/latest/guides/non-macos-hosts/), [go-ios](https://github.com/danielpaulus/go-ios), [Appium WebDriverAgent](https://github.com/appium/WebDriverAgent), [Sideloadly](https://sideloadly.io/), [SideTap Windows signing explanation](https://github.com/ucsandman/SideTap/blob/main/src/phone_harness/signing.py).

Validation boundary: protocol fixtures and Windows desktop preparation are testable without a phone. Actual iPhone signing, USB startup and input require the user's connected device; macOS hardware behavior requires a Mac. Do not describe fixture results as hardware verification.

On macOS, `signing-setup` and `usb-status` report the WDA provisioning profile expiry in UTC and flag less than 48 hours remaining. The source is the last ProfilePilot signing/install receipt or a matching local Xcode profile. For a Personal Team renewal, finish active sessions and the USB job, then run `ppilot phone iphone renew-wda --udid <UDID> [--bundle-id <originalBundleID>]`. Xcode automatic signing requires an authenticated team, network access and the selected device. The command rebuilds a temporary app, validates its embedded profile, and signs and installs WDA. Windows uses Sideloadly for renewal.

To remove a saved iPhone entry, use `ppilot phone iphone remove --device <iphone-ID>` (alias `forget`). On macOS, inspect or toggle Mac Messages iPhone SMS forwarding with `ppilot phone sms iphone-status [--json]` and `ppilot phone sms iphone-sync --enabled on|off [--dry-run] [--json]`, then read or wait for codes via `ppilot phone sms list|wait`.
