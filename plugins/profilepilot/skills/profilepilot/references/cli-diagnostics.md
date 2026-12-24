# Command discovery, recovery and usage traces

Read only the schema for the selected route and command. Examples:

```sh
ppilot phone schema action
ppilot desktop action --help
ppilot electron schema register
ppilot browser --connection extension schema newTab
ppilot browser --connection gateway schema action
ppilot gpui schema call
```

Schemas describe inputs; they do not establish a connection or authorize a session. Discover actual target IDs first. Use the corresponding `doctor`/`inspect` result's recommended route, available operations and next command. Electron `register` saves a registration only; `connect` is a separate step and any required restart confirmation still applies. A route error does not authorize desktop fallback or replacing the user's Profile.

For a native Chrome extension connection failure, run `ppilot browser --profile ACTUAL_ID doctor` before reloading. Its `connectionDiagnostics` includes persistent service/extension history and the `extension-connections.json` path. Extension 0.2.18+ keeps up to 200 metadata events for at most seven days in the Profile; the service retains up to 500, and doctor returns the latest 100 matching events. Reconnection uploads retained events, including prior worker instances. The popup and side panel offer **导出连接诊断** even when their worker is unreachable; ask for that JSON plus the exact `chrome://extensions` error before a recovery reload. Log retention and storage failures can leave gaps.

Use startup/initialization steps, source line/column, authentication, socket-close codes, pending connection duration and service heartbeat timeouts as evidence. A socket error alone cannot distinguish connection refusal from other network failures. A missing worker, a new worker instance or absent logs does not prove a crash: Chrome may suspend a worker, exit, or fail before JavaScript starts. Preserve that uncertainty. Diagnostics do not reload, re-pair, resume control or replay input. Other routes retain their backend-specific doctor/receipt/trace diagnostics; Chrome worker events do not apply to Electron, desktop, phone (Android/iPhone), GPUI or remote transports.

For JSON commands, use a UTF-8 `--params-file` (BOM accepted) or supported `--params-stdin`; do not supply both. On Windows use the installed `ppilot.ps1` entry and quote refs such as `'@e123'`. If calling Node or `.cmd` directly from PowerShell 5.1, use a UTF-8 file or explicitly set UTF-8 pipe encoding. Keep stdout and stderr separate when parsing JSON; merging a PowerShell NativeCommandError into JSON destroys the response.

Recovery fields distinguish validation, prerequisites, ownership and execution. An input rejected before dispatch is `not-executed`; fix the reported input or readiness condition within the existing task authorization. For `unknown`, inspect the result/receipt before deciding whether another action is needed. `requiresUser` describes a necessary user action, not an instruction to ask for permission again on every step. A user-controlled session cannot be resumed by technical recovery.

`NATIVE_FRAME_SESSION_STALE` identifies a lost child-frame debugger session. Observe/read may rebuild the same authorized target's cache once. If that bounded recovery fails, inspect the connection; do not loop on observe, release/reclaim another task's session, or replay a write. With `NATIVE_RENDER_UNAVAILABLE`, inspect partial DOM and availability: successful text observation does not make an old screenshot safe for coordinates.

When measuring a task, explicitly label it and keep the same task ID across steps:

```sh
ppilot --task-kind real --task-id phone-task phone list
ppilot --task-kind verification --task-id ui-check --operation-id initial-observe desktop observe --session acceptance
ppilot trace report --since 14d --task-kind verification --json
```

Metadata flags must precede the route (`browser`, `phone`, etc.); command text and script arguments after the route are never reinterpreted as trace options. For a repeated logical step, keep its `--operation-id`. A distinct recovery step can reference the failed step with `--recovery-of STEP`. These labels only correlate metadata; they never authorize retries, connection changes or user-control resumption. Use opaque IDs rather than personal information. IDs are hashed on disk; input text, URLs, credentials, images and arbitrary errors are omitted. Omitted task kind remains `unspecified` rather than being guessed from the command.

The report separates real/verification/unspecified samples. First-attempt success needs explicit operation IDs. Commands before the first effective operation include discovery and failed calls; a successful observe/read/screenshot or productive action is effective. Recovery duration uses explicitly linked operations. User-intervention reasons count responses requiring user action, not how many times a person actually intervened. Bounded, best-effort logs and the chosen time window may omit earlier steps; do not present these samples as complete task success rates. Service traces are excluded from CLI totals to prevent double counting.

A `BUILD_ID_MISMATCH` warning on stderr shows the CLI and serving process build IDs. Inspect `ppilot doctor` and the CLI installation path. After current tasks finish, reload the development desktop from its checkout with `npm run dev -- --restart`, or use `ppilot app restart --json` for the installed app. The independent browser service has its own `ppilot browser service stop` and `ppilot browser service start` commands.

## Scheduled tasks & automated review CLI (`ppilot schedule` / `ppilot review`)

- **Schedules**: `ppilot schedule list|get|save|create|update|enable|disable|run|delete [--dry-run] [--json]`. Local wall-clock `--at YYYY-MM-DDTHH:MM` is resolved against `--timezone <IANA>` (rejecting DST nonexistent wall-clock times). Re-enabling a paused schedule whose `at` has passed automatically advances it to the next valid occurrence. Catch-up policy defaults to `skip` (5-minute grace window) or `run_within_window` (6-hour catch-up window). `delete` requires `--yes` unless `--dry-run` is set.
- **Automated usage reviews**: `ppilot review status|configure|enable|disable|reset|run|reports|report|feedback|save-template|export-workflow|export [--dry-run] [--json]`. `review run <daily|weekly>` triggers asynchronously by default (avoiding socket timeouts) and supports `--wait [--timeout <sec>]` to poll until completion. `review reset` resets schedule settings to defaults (preserving reports and feedback) and requires `--yes` unless `--dry-run` is set. `review export` and `review export-workflow --redacted` always scrub credentials, JWTs, API keys, service URIs, emails, phone numbers, and local filesystem user home paths, and write `--out` files with mode `0600` (refusing symlinks).

## App settings, Agent integrations, global instructions & update status (`ppilot settings`)

- **Combined status & read-only updates**: `ppilot settings status [--json]` reports startup, overlay, shell integration, Agent integrations, instruction metadata (never raw content), and app update state. `ppilot settings update-status [--json]` and `ppilot app update-status [--json]` return read-only `AppUpdateState` (triggering update downloads, opening installers/external release URLs, and confirming restart installs remain GUI-only via `appUpdate.open`).
- **Startup, overlay & shell integration**: `ppilot settings startup|overlay|shell-integration [get|enable|disable] [--dry-run] [--json]`. Disabling an unmanaged `~/.zshenv` integration fails with `SHELL_INTEGRATION_NOT_MANAGED` (and `--dry-run` surfaces `canApply: false`, `blockerCode: "SHELL_INTEGRATION_NOT_MANAGED"` without modifying disk).
- **Agent integrations & Input Guard**: `ppilot settings integrations [status|inspect] [--json]`, `ppilot settings wrapper <agent-browser> <enable|disable> [--dry-run] [--json]`, `ppilot settings skill <profilepilot|agent-browser|profilepilot-cli> <enable|disable> [--dry-run] [--json]`, `ppilot settings cli <enable|disable> [--dry-run] [--json]`, `ppilot settings cli-skill <enable|disable> [--dry-run] [--json]`, and `ppilot settings input-guard [status|request-permission] [--json]`. Opening the macOS System Settings Accessibility pane (`openInputGuardSettings`) remains GUI-only; CLI returns the guidance URL in metadata.
- **Global AI instructions (redacted in diagnostic logs)**: `ppilot settings instructions [list|read] [TARGET] [--json]`, `ppilot settings instructions write <TARGET> (--content <TEXT> | --file <PATH|->) [--expected-revision <SHA256>] [--dry-run] [--json]`, `ppilot settings instructions undo <TARGET> [--expected-revision <SHA256>] [--dry-run] [--json]`, and `ppilot settings instructions ensure-claude-shell [--dry-run] [--json]`. Targets accept `codex-agents` (`agents`/`AGENTS.md`, editable primary source) and `claude-memory` (`claude`/`CLAUDE.md`, read-only reference shell). Writes enforce the 1 MiB limit, optional `--expected-revision` optimistic concurrency (`GLOBAL_INSTRUCTION_CONFLICT`), and automatic pre-write backups (`undo`). Diagnostic logs record only target, action, byte count, and redaction metadata — never raw instruction text.
