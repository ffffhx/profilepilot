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
ppilot browser profile sync "native:Default" "isolated:ID" [--all] [--include-extensions] [--only-extensions] [--include-google] [--launch] [--dry-run] --json
ppilot browser profile state export "isolated:ID" --out /tmp/state.enc [--domains "example.com"] [--include-google] --passphrase-env PPILOT_STATE_PASSPHRASE --json
ppilot browser profile state import "isolated:TARGET_ID" --in /tmp/state.enc [--replace] [--launch] [--shred-input] --passphrase-env PPILOT_STATE_PASSPHRASE --json
ppilot browser profile rename "isolated:ID" "Research 2" --json
ppilot browser profile configure "isolated:ID" --hide-automation on --json
ppilot browser profile start "isolated:ID" [--cdp [PORT]] --json
ppilot browser profile stop "isolated:ID" --json
```

## Choosing `create` vs `clone` vs `import` vs `sync`

- **`create`**: Creates a brand-new **empty** managed Profile. It copies no cookies, bookmarks, extensions, or login state.
- **`clone`**: Duplicates any existing Profile (`isolated:*` or `native:*`) into 1–20 new managed clone(s) with unique fixed CDP ports via the desktop Clone Pool pipeline. Pass `--dry-run` to preview `clone_mode`, planned names, and Windows source-restart behavior without modifying disk or registry.
- **`import`**: Imports one native system browser Profile (`source: "native"`, e.g. `native:Default`) or `--all` discovered native Profiles into new managed Profile(s) via the same safe desktop pipeline. Passing a non-native source returns `PROFILE_IMPORT_NATIVE_REQUIRED` (use `clone` for managed profiles or `sync` to update an existing managed profile).
- **`sync`** (alias **`account-sync`**): Runs the Account Sync flow (supported on both desktop and headless Linux) from a source Profile (`native:*` or `isolated:*`) into an existing **manageable** target Profile (`manageable: true`, `isolated:*`). Defaults to incremental diff-based sync (`onlyChanged: true`); pass `--all` for full overwrite, `--include-extensions` to also migrate extensions, `--only-extensions` to migrate only extensions, `--launch` to launch/relaunch target after sync, and `--dry-run` to run a non-destructive diff preview (`inspectAccountSyncDiff` / `inspectExtensionMigrationDiff`). From macOS native Chrome or Linux running CDP sources, Google sign-in is left out unless `--include-google` is passed (see below).
- **`state export` / `state import`**: Transfers cookies and per-origin `localStorage` across machines via an encrypted zero-plaintext bundle (`scrypt` + `AES-256-GCM` with AAD, written atomically at `0600`, decrypted strictly in memory). Uses official protocols only (connected extension `cookies.export` for `native:*`, or CDP `Storage.getCookies` + per-origin `localStorage` for running `isolated:*` / `--cdp`). Passphrases are accepted only via `--passphrase-stdin`, `--passphrase-env <VAR>`, or hidden TTY prompt (plaintext argv flags like `--passphrase` are refused). Prefer `--domains` to minimize exported scope; Google/YouTube cookies are excluded by default unless `--include-google` is passed. Import defaults to merge (`--replace` clears first); stopped targets store encrypted staged state (`0600`, AES-256-GCM on Linux / `safeStorage` on macOS & Windows) applied and deleted on next `profile start` (or pass `--launch`). `--shred-input` securely overwrites and unlinks the bundle after verified import.

### Local data sync vs live web authentication (DBSC / ABE transparency)

Every `clone`, `import`, and `sync` response includes `data.sync_status`, `data.dbscWarning`, `data.abeLimited`, and `data.oauthRoutingHint`:

- `sync_status.local_data_synced` / `sync_status.local_data_state` report whether local Profile/account files (or protocol cookies) were copied or already up to date (always `false` on `--dry-run` or `--only-extensions`).
- For macOS native Chrome → managed profiles, read `sync_status.summary` and `created[].login_notice`, `items[].login_notice` or `account_sync.login_notice`. `not_transferred` means sign-in did not carry over; `pending` means staged only; `unverified` is not proof of a live session. Ask the user to sign in on the target if needed. Never infer login from local copy success.
- Clones of macOS native Chrome (`profile clone` / `import`, clone refresh and reset) leave Google sign-in behind on purpose: a copy sharing that session can get the source signed out of Google. `login_notice.googleSkipped` is `true` when this happened; ask the user to sign in to Google inside the copy.
- `profile sync` from macOS native Chrome into a managed profile leaves Google sign-in behind by default too, for the same reason. The risk is inferred from Chromium source and a fake-data experiment and was never checked with a real account, so describe it as possible, not proven. Other sites sync as before. `google_login.policy` states what the run does: `skipped_by_default`, `included_on_request` (only with `--include-google`), or `not_filtered` (other platforms or a managed source, where Google is handled as before). `account_sync.login_notice.googleSkipped` / `googleIncluded` is `true` when Google cookies were actually left out / carried. Never add `--include-google` on your own: tell the user it may sign the source profile out of Google and pass it only after they explicitly agree; otherwise ask them to sign in to Google inside the target.
- Raw `cookies.import` follows the same rule: Google sign-in cookies are left out (reported as `googleSkipped` / `googleNotice`) unless params carry `includeGoogleLogin: true`, and input that is nothing but Google sign-in is refused with `NATIVE_GOOGLE_LOGIN_CONFIRMATION_REQUIRED` instead of reporting success. Ask the user before setting it.
- `sync_status.live_web_auth_verified` is **always `false`** (`verification_required: true`). Copying or syncing local browser data does not prove active third-party website authentication; open and verify login on target site(s) before claiming the user is authenticated.
- `dbscWarning` & `abeLimited`: Hardware-bound DBSC (Device Bound Session Credentials, e.g., Google / Secure Enclave / TPM) sessions cannot be ported across clones or machines on any OS. On Windows (`abeLimited: true`), native Chrome sources use `clone_mode: "windows-native-template"` (bookmarks + optional extensions + protocol cookies when connected) because Chrome App-Bound Encryption (ABE) binds cookie encryption keys to Chrome's elevation service and `user-data-dir`. ProfilePilot never attempts to bypass Chrome ABE/DBSC; for Google or high-risk OAuth flows, follow `oauthRoutingHint` and attach directly to live `native:Default` via the ProfilePilot extension (`ppilot browser --profile native:Default ...`).

## Defaults, selection, and mutability

The browser page and CLI share one default Profile. `browser default` reads the saved choice without starting the desktop app; `profile default` queries its live management record or sets/clears it. `profile list` includes `defaultProfile` and `is_agent_default`. Setting a default is available for system and managed Profiles and does not change Chrome's system default or grant Agent access. An explicit target or existing session wins; unavailable defaults never authorize switching to another Profile.

List before selecting and use exact IDs when names repeat. Mutate or sync into only records with `manageable: true` (`isolated:*`); system (`native:*`) and sub Profiles are query-only targets in this management API, though native Profiles can be used as read-only sources for `clone`, `import`, and `sync` (and for page control through their connected extension).

## Launch modes (`start`, `get`, `list`)

`profile get` and `profile list` report `effective_launch_mode` (`"stopped" | "standard" | "cdp"`), and `profile start` reports `requested_launch_mode`, `effective_launch_mode`, `launch_mode_reason`, `cdp_auto_enabled`, and `launch_mode_note`:

- `profile start "isolated:ID"` requests ordinary mode (`requested_launch_mode: "standard"`). However, if the Profile has migrated unpacked extensions that require runtime CDP loading on Chrome 137+ (`migrated_extensions_auto_cdp`), ProfilePilot automatically enables CDP (`effective_launch_mode: "cdp"`, `cdp_auto_enabled: true`) and reports the assigned port in `data.profile.cdp_port`.
- If the Profile is already running, `profile start "isolated:ID"` (without `--cdp`) keeps it running in its existing mode without restarting (`changed: false`, `launch_mode_reason: "already_running_preserved"`, `effective_launch_mode: "cdp" | "standard"`).
- Pass `--cdp` (optionally with a port `1024-65535`, e.g. `--cdp 9223`) to launch a managed Profile through ProfilePilot Gateway and read the assigned logical port from `data.profile.cdp_port` for subsequent `ppilot browser --session TASK --cdp PORT ...` calls. If the Profile is already running without CDP, `--cdp` returns `PROFILE_CDP_RESTART_REQUIRED` instead of forcefully restarting it; if it is already running on a different CDP port, it returns `PROFILE_CDP_PORT_MISMATCH`.

## Browser settings, clean Gateway flags, deletion, and common errors

Gateway pipe launches apply subtractive launch-flag hygiene (`sanitizeGatewayChromeLaunchArgs`): detectable anti-feature switches (`--disable-popup-blocking`, `--disable-ipc-flooding-protection`, `--disable-features=ThirdPartyStoragePartitioning`, `--enable-automation`) are stripped, and `--disable-blink-features=AutomationControlled` is applied by default on `--remote-debugging-pipe` launches so normal browsing does not needlessly trip `AutomationControlled` (set `PROFILEPILOT_GATEWAY_KEEP_AUTOMATION_CONTROLLED=1` only when testing raw Chromium behavior). `configure --hide-automation on|off` still persists per-Profile Chromium `AutomationControlled` preferences for standard/non-CDP launches. It affects `navigator.webdriver`, not Gateway ownership or Agent access, and does not guarantee CAPTCHA clearance. Inspect `hide_automation` with `profile get`; restart a running Profile only within the user's authorized task and after checking occupancy and unsaved work.

## Advanced Proxy, Bifrost, Policy, Ordering, Readiness, Takeover & Clone Fleet (`P08-26`)

Every advanced profile & fleet GUI operation is available via `ppilot browser profile ...` (compatible with `ppilot profile ...`) and supports `--json`:

### Per-profile Proxy & Bifrost

```sh
ppilot browser profile proxy get "isolated:ID" --json
ppilot browser profile proxy set "isolated:ID" --mode bifrost --port 19900 --rule local-ppe --group-rule team/boe [--disable-rule old-rule] [--dry-run] --json
ppilot browser profile proxy set "isolated:ID" --mode upstream --server "http://127.0.0.1:7897" [--bypass "localhost,127.0.0.1,*.local"] [--dry-run] --json
ppilot browser profile proxy set "isolated:ID" --mode direct [--dry-run] --json
ppilot browser profile proxy clear "isolated:ID" [--dry-run] --json
ppilot browser bifrost status --json                               # alias: ppilot browser profile bifrost status|snapshot
ppilot browser bifrost disable-rule "local-ppe" [--dry-run] --json # alias: ppilot browser profile bifrost disable-rule
```

- Upstream proxy credentials (`user:pass@`) are **always redacted** from CLI stdout, JSON responses, readiness checks, Bifrost health maps, and diagnostic logs (`has_credentials: true` is reported instead of secrets).
- Running profiles only allow hot-updating Bifrost rules when `listenerPort` is unchanged; `--dry-run` reports `hot_update_supported` and `restart_required` before mutating.

### Agent Access, Tag, Pinning, Ordering & Quick-Launch Shortcuts

```sh
ppilot browser profile agent-access "isolated:ID" [allow|block] --json          # alias: agent-settings
ppilot browser profile tag "isolated:ID" ["project-a"|--clear] --json
ppilot browser profile pin "isolated:ID" --json                                 # or pin <ID> --off / unpin <ID>
ppilot browser profile order [main|mini] --json
ppilot browser profile order set --scope main "isolated:A" "isolated:B" --json  # or order main|mini <IDs...>|--clear
ppilot browser profile shortcut "isolated:ID" ["CommandOrControl+Alt+1"|--clear] --json
```

### Readiness, Port Suggestion, Window Focus & Running System Chrome

```sh
ppilot browser profile readiness "isolated:ID" [--port 9223] [--proxy-kind bifrost] [--require-bifrost-rule local-ppe] [--require-agent-control] [--require-foreground] [--target-url "example.com"] --json
ppilot browser profile suggest-port [9223] --json
ppilot browser profile focus "isolated:ID" --json
ppilot browser profile frontmost "isolated:ID" --json
ppilot browser profile connect-system "native:Default" --json                   # alias: connect-running-system-chrome
```

### External Chrome Instances, CDP Clients & Agent Takeover

```sh
ppilot browser profile external list --json
ppilot browser profile external focus "/path/to/user-data-dir" --json
ppilot browser profile external close "/path/to/user-data-dir" --dry-run --json
ppilot browser profile external close "/path/to/user-data-dir" --yes --json
ppilot browser profile cdp clients "isolated:ID" --json
ppilot browser profile cdp disconnect "isolated:ID" 12345 --dry-run --json      # alias: disconnect-cdp
ppilot browser profile cdp disconnect "isolated:ID" 12345 --yes --json
ppilot browser profile takeover "isolated:ID" [--session TASK] [--pid 12345] [--reason user_takeover] [--dry-run] --json
ppilot browser profile resume "isolated:ID" [--session TASK] [--pid 12345] --json
ppilot browser profile takeover-history [--profile "isolated:ID"] [--limit 20] --json
```

### Clone Fleet & Sync Diff

```sh
ppilot browser profile sync-diff "native:Default" "isolated:ID" [--all] --json
ppilot browser profile clones list ["native:Default"] --json
ppilot browser profile clones refresh "native:Default" [--dry-run] --json       # alias: refresh-clones
ppilot browser profile clones reset "isolated:CLONE_ID" --dry-run --json        # alias: reset-clone
ppilot browser profile clones reset "isolated:CLONE_ID" --yes --json
ppilot browser profile clones recycle --days 14 --dry-run --json                # alias: recycle-clones
ppilot browser profile clones recycle --days 14 --yes --json
ppilot browser profile clones launch "native:Default" [--dry-run] --json        # alias: launch-clones
```

- Destructive operations (`external close`, `cdp disconnect`, `clones reset`, `clones recycle`, `delete`) require explicit `--yes` and support `--dry-run` preview.

Deletion needs authorization for the specific Profile and `ppilot browser profile delete "isolated:ID" --yes --json`. A request to stop or finish a browser task is not deletion authorization. Do not edit registry JSON or move Profile directories manually.

`PROFILEPILOT_APP_NOT_RUNNING` means restore the app and retry status. `PROFILE_NAME_AMBIGUOUS` means list and select an ID. `PROFILE_CLI_MANAGED_ONLY` means the target Profile is query-only. `PROFILE_IMPORT_NATIVE_REQUIRED` means `import` requires a native system Profile source (use `clone` for isolated Profiles). Preserve occupied Profiles; do not steal an Agent session. Ending a browser session and stopping its Profile are separate operations.
