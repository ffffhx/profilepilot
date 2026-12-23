# ProfilePilot CLI: Profile management

Use the installed ProfilePilot CLI (`ppilot`) against the running ProfilePilot app. `profilepilot` remains a compatibility alias. The older `ppilot profile` spelling (and `account-sync` alias for `sync`) remain compatible. This route manages Profiles; it does not read or click their pages.

```sh
ppilot status --json
ppilot browser default --json
ppilot browser profile --help
ppilot browser profile default --json
ppilot browser profile default "EXACT_PROFILE_ID" --json
ppilot browser profile default --clear --json
ppilot browser profile list --json
ppilot browser profile get "EXACT_PROFILE_ID" --json
ppilot browser profile create --name "Research" [--browser chrome|edge|brave|chromium] --json
ppilot browser profile clone "native:Default" [--name "Work"] [--count 1] [--base-port 9223] [--include-extensions] [--launch] [--dry-run] --json
ppilot browser profile import "native:Default" [--name "Imported"] [--base-port 9223] [--include-extensions] [--launch] [--dry-run] --json
ppilot browser profile import --all [--name-prefix "Imported"] [--base-port 9223] [--include-extensions] [--launch] [--dry-run] --json
ppilot browser profile sync "native:Default" "isolated:ID" [--all] [--include-extensions] [--only-extensions] [--launch] [--dry-run] --json
ppilot browser profile rename "isolated:ID" "Research 2" --json
ppilot browser profile configure "isolated:ID" --hide-automation on --json
ppilot browser profile start "isolated:ID" [--cdp [PORT]] --json
ppilot browser profile stop "isolated:ID" --json
```

## Choosing `create` vs `clone` vs `import` vs `sync`

- **`create`**: Creates a brand-new **empty** managed Profile. It copies no cookies, bookmarks, extensions, or login state.
- **`clone`**: Duplicates any existing Profile (`isolated:*` or `native:*`) into 1–20 new managed clone(s) with unique fixed CDP ports via the desktop Clone Pool pipeline. Pass `--dry-run` to preview `clone_mode`, planned names, and Windows source-restart behavior without modifying disk or registry.
- **`import`**: Imports one native system browser Profile (`source: "native"`, e.g. `native:Default`) or `--all` discovered native Profiles into new managed Profile(s) via the same safe desktop pipeline. Passing a non-native source returns `PROFILE_IMPORT_NATIVE_REQUIRED` (use `clone` for managed profiles or `sync` to update an existing managed profile).
- **`sync`** (alias **`account-sync`**): Runs the desktop Account Sync flow from a source Profile (`native:*` or `isolated:*`) into an existing **manageable** target Profile (`manageable: true`, `isolated:*`). Defaults to incremental diff-based sync (`onlyChanged: true`); pass `--all` for full overwrite, `--include-extensions` to also migrate extensions, `--only-extensions` to migrate only extensions, `--launch` to launch/relaunch target after sync, and `--dry-run` to run a non-destructive diff preview (`inspectAccountSyncDiff` / `inspectExtensionMigrationDiff`).

### Local data sync vs live web authentication

Every `clone`, `import`, and `sync` response includes `data.sync_status`:

- `sync_status.local_data_synced` / `sync_status.local_data_state` report whether local Profile/account files (or protocol cookies) were copied or already up to date (always `false` on `--dry-run` or `--only-extensions`).
- `sync_status.live_web_auth_verified` is **always `false`** (`verification_required: true`). Copying or syncing local browser data does not prove active third-party website authentication; open and verify login on target site(s) before claiming the user is authenticated.
- On Windows, native Chrome sources use `clone_mode: "windows-native-template"` (bookmarks + optional extensions + protocol cookies when connected) because Chrome App-Bound encrypted cookies cannot be decrypted across `user-data-dir` boundaries.

## Defaults, selection, and mutability

The browser page and CLI share one default Profile. `browser default` reads the saved choice without starting the desktop app; `profile default` queries its live management record or sets/clears it. `profile list` includes `defaultProfile` and `is_agent_default`. Setting a default is available for system and managed Profiles and does not change Chrome's system default or grant Agent access. An explicit target or existing session wins; unavailable defaults never authorize switching to another Profile.

List before selecting and use exact IDs when names repeat. Mutate or sync into only records with `manageable: true` (`isolated:*`); system (`native:*`) and sub Profiles are query-only targets in this management API, though native Profiles can be used as read-only sources for `clone`, `import`, and `sync` (and for page control through their connected extension).

## Launch modes (`start`, `get`, `list`)

`profile get` and `profile list` report `effective_launch_mode` (`"stopped" | "standard" | "cdp"`), and `profile start` reports `requested_launch_mode`, `effective_launch_mode`, `launch_mode_reason`, `cdp_auto_enabled`, and `launch_mode_note`:

- `profile start "isolated:ID"` requests ordinary mode (`requested_launch_mode: "standard"`). However, if the Profile has migrated unpacked extensions that require runtime CDP loading on Chrome 137+ (`migrated_extensions_auto_cdp`), ProfilePilot automatically enables CDP (`effective_launch_mode: "cdp"`, `cdp_auto_enabled: true`) and reports the assigned port in `data.profile.cdp_port`.
- If the Profile is already running, `profile start "isolated:ID"` (without `--cdp`) keeps it running in its existing mode without restarting (`changed: false`, `launch_mode_reason: "already_running_preserved"`, `effective_launch_mode: "cdp" | "standard"`).
- Pass `--cdp` (optionally with a port `1024-65535`, e.g. `--cdp 9223`) to launch a managed Profile through ProfilePilot Gateway and read the assigned logical port from `data.profile.cdp_port` for subsequent `ppilot browser --session TASK --cdp PORT ...` calls. If the Profile is already running without CDP, `--cdp` returns `PROFILE_CDP_RESTART_REQUIRED` instead of forcefully restarting it; if it is already running on a different CDP port, it returns `PROFILE_CDP_PORT_MISMATCH`.

## Browser settings, deletion, and common errors

`configure --hide-automation on|off` saves a per-Profile Chromium `AutomationControlled` override for the next launch. It affects `navigator.webdriver`, not Gateway ownership or Agent access, and does not guarantee CAPTCHA clearance. Inspect `hide_automation` with `profile get`; restart a running Profile only within the user's authorized task and after checking occupancy and unsaved work.

Deletion needs authorization for the specific Profile and `ppilot browser profile delete "isolated:ID" --yes --json`. A request to stop or finish a browser task is not deletion authorization. Do not edit registry JSON or move Profile directories manually.

`PROFILEPILOT_APP_NOT_RUNNING` means restore the app and retry status. `PROFILE_NAME_AMBIGUOUS` means list and select an ID. `PROFILE_CLI_MANAGED_ONLY` means the target Profile is query-only. `PROFILE_IMPORT_NATIVE_REQUIRED` means `import` requires a native system Profile source (use `clone` for isolated Profiles). Preserve occupied Profiles; do not steal an Agent session. Ending a browser session and stopping its Profile are separate operations.
