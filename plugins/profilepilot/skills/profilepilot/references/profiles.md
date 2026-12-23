# ProfilePilot CLI: Profile management

Use the installed ProfilePilot CLI (`ppilot`) against the running ProfilePilot app. `profilepilot` remains a compatibility alias. The older ppilot profile spelling remains compatible. This route manages Profiles; it does not read or click their pages.

```sh
ppilot status --json
ppilot browser default --json
ppilot browser profile default --json
ppilot browser profile default "EXACT_PROFILE_ID" --json
ppilot browser profile default --clear --json
ppilot browser profile list --json
ppilot browser profile get "EXACT_PROFILE_ID" --json
ppilot browser profile create --name "Research" [--browser chrome|edge|brave|chromium] --json
ppilot browser profile rename "isolated:ID" "Research 2" --json
ppilot browser profile configure "isolated:ID" --hide-automation on --json
ppilot browser profile start "isolated:ID" [--cdp [PORT]] --json
ppilot browser profile stop "isolated:ID" --json
ppilot browser profile sync --from "SOURCE_ID" --to "isolated:ID" --json
```

The browser page and CLI share one default Profile. `browser default` reads the saved choice without starting the desktop app; `profile default` queries its live management record or sets/clears it. `profile list` includes `defaultProfile` and `is_agent_default`. Setting a default is available for system and managed Profiles and does not change Chrome's system default or grant Agent access. An explicit target or existing session wins; unavailable defaults never authorize switching to another Profile.

List before selecting and use exact IDs when names repeat. Mutate only records with `manageable: true`; system and sub Profiles are query-only in this management API. This restriction does not prevent page control through their connected extension.

`profile start "isolated:ID"` launches the Profile in ordinary mode without CDP. Pass `--cdp` (optionally with a port `1024-65535`, e.g. `--cdp 9223`) to launch a managed Profile through ProfilePilot Gateway and read the assigned logical port from `data.profile.cdp_port` for subsequent `ppilot browser --session TASK --cdp PORT ...` calls. If the Profile is already running without CDP, `--cdp` returns `PROFILE_CDP_RESTART_REQUIRED` instead of forcefully restarting it; if it is already running on a different CDP port, it returns `PROFILE_CDP_PORT_MISMATCH`.

`configure --hide-automation on|off` saves a per-Profile Chromium `AutomationControlled` override for the next launch. It affects `navigator.webdriver`, not Gateway ownership or Agent access, and does not guarantee CAPTCHA clearance. Inspect `hide_automation` with `profile get`; restart a running Profile only within the user's authorized task and after checking occupancy and unsaved work.

`profile sync --from SOURCE --to TARGET` copies sign-in data (cookies and site storage) the way the app's account sync does. The source may be a system Profile; the target must be a stopped isolated Profile, and its account data is overwritten (`PROFILE_SYNC_TARGET_NOT_ISOLATED`, `PROFILE_SYNC_TARGET_RUNNING`). A system Profile is never a target. Start the target with `--cdp` afterwards and read a page to confirm sign-in; device-bound sessions such as Google's do not transfer.

Deletion needs authorization for the specific Profile and `ppilot browser profile delete "isolated:ID" --yes --json`. A request to stop or finish a browser task is not deletion authorization. Do not edit registry JSON or move Profile directories manually.

`PROFILEPILOT_APP_NOT_RUNNING` means restore the app and retry status. `PROFILE_NAME_AMBIGUOUS` means list and select an ID. `PROFILE_CLI_MANAGED_ONLY` means the Profile is query-only. Preserve occupied Profiles; do not steal an Agent session. Ending a browser session and stopping its Profile are separate operations.
