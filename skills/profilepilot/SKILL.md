---
name: profilepilot
description: "Operate real signed-in browsers (Chrome/Edge/Brave/Chromium), Electron apps, macOS/Windows native UI, iPhone/Android phones, GPUI apps, or remote computers via `ppilot`. USE FIRST whenever a task needs existing Chrome login/SSO/cookies (intranet consoles, cloud consoles, Apple/Google portals, or Feishu/Lark web only when lark-cli is unavailable/403/hits non-native blocks), visual/drag verification handling, or native desktop/phone UI control—instead of Playwright, curl, osascript, or asking the user to click manually. DO NOT USE when a dedicated CLI/API/MCP (e.g., lark-cli, bytedcli, gh, op, mail_search, larkx_*, curl on public endpoints) can complete the task, for local localhost E2E tests (use Playwright), or inside restricted sandboxes that return SANDBOX_SOCKET_EPERM / EPERM on local sockets."
---

# ProfilePilot CLI — Agent 使用指引

Guide the Agent to the user's intended browser, Electron app, local Windows/macOS window, or Android/iPhone device and preserve its identity and control ownership. Browser control uses `ppilot browser`, Profile management uses `ppilot browser profile`, Electron control uses `ppilot electron`, native desktop control uses `ppilot desktop`, Skydive Blossom launcher, click-through Ink overlay & quick controls (`config --profile`, `task-control`, `desktop-control`, `voice-state`, `open-main`) use `ppilot skydive`, GPUI debugging uses `ppilot gpui`, remote control uses `ppilot remote`, Mobile Companion Server management uses `ppilot mobile`, and phone control uses `ppilot phone`. The older `ppilot profile` and Electron `ppilot browser --cdp` spellings remain compatible. This skill supplies target selection, connection, concurrency, and lifecycle rules.

Naming: **ProfilePilot CLI** is the user-facing installation, including the `ppilot` executable and these bundled **Agent instructions** (skill ID `profilepilot`). Its browser command group is `ppilot browser`; phone commands use `ppilot phone`. Install and update the CLI and instructions together from the app's single CLI entry. The TypeScript browser engine and its guarded Wrapper ship inside ProfilePilot; no agent-browser Rust executable is needed. Existing `agent-browser` command names remain compatibility entrypoints when their legacy launcher is installed.

The extension route uses an independent browser service, automatically started by `ppilot browser`; the desktop App is optional for external Agent browser control. Profile management, built-in AI tasks and other desktop features still use the App. Each route needs only its selected CLI, extension or host integration.

## Before calling ppilot: 3-step routing exclusion (When NOT to use)

Check these three gates **before** starting `ppilot`:

1. **Dedicated CLI / API / MCP available**: When a task can be completed directly with `lark-cli`, `bytedcli`, `op`, `gh`, `mail_*`, `larkx_*`, or `curl` on public endpoints, **do NOT use `ppilot`**. Only fall back to signed-in web pages when the CLI/API is unavailable, unauthenticated, or lacks the needed capability.
   - **Feishu / Lark (`lark-cli` first)**: 凡读写飞书云文档（复杂表格用 `lark-cli docs +fetch --doc-format xml`，大表加 `--scope range`）、独立电子表格/多维表格（`lark-cli sheets` / `lark-cli base`）、飞书画板（`lark-cli whiteboard +export --output-type preview`，单 Mermaid/PlantUML 块用 `source`）、日历/妙记/审批，一律**优先用 `lark-cli`，不启动 `ppilot`**。仅当遇到 OAuth 权限 403 且 `media-preview` 不可读、超高密度画板导图过糊需缩放查看、或妙搭/iframe 等非原生前端块时，才回退使用 `ppilot`。
2. **Local `localhost` E2E / automated frontend tests**: Use Playwright or the project's test runner instead of occupying the user's everyday signed-in Chrome.
3. **Restricted sandbox local IPC (`SANDBOX_SOCKET_EPERM` / `EPERM` / `EACCES`)**: If the first `ppilot` invocation returns code `SANDBOX_SOCKET_EPERM` (exit code `69`, `retryable: false`, `actionOutcome: "not-executed"`) or `EPERM`/`EACCES` on `control.sock` / `127.0.0.1:*`, **stop retrying `ppilot` immediately**. Report that the current process is sandboxed from local IPC and must be run outside the sandbox.

## Default Profile discovery first

When a browser task requires existing Chrome login, SSO, or cookies:

1. **Always probe first with `ppilot browser status --json`** (read-only and lock-free). You can also inspect tabs at any time with `ppilot browser --profile native:Default tabs --json` or readiness with `ppilot browser --profile native:Default doctor` — read-only `status`, `tabs`, and `doctor` are never blocked by other active sessions.
2. **Use `native:Default` directly when connected (required preference for Google / high-risk OAuth)**: If `status` shows `native:Default` has `connected: true`, claim an isolated tab (`ppilot browser --profile native:Default --session TASK claim --new-tab --ttl 10m`) or an isolated background window for parallel E2E runs (`claim --new-window --ttl 10m`, created with `focused: false` without stealing focus), unless the user explicitly specified another target or a saved non-default target applies. For **Google / high-risk OAuth** flows, prefer live `native:Default` attachment rather than cloned Profiles (hardware-bound DBSC/ABE sessions cannot be ported across clones/machines). **Never ask the user to switch Profiles or perform manual browser actions before checking `ppilot browser status --json`.**
3. **Concurrent tab & window isolation + server-side `--strict-background`**: `native:Default` supports multi-session concurrency (`multiSession`) isolated by tab/tab-group or `--new-window` dedicated background windows, plus a lightweight per-profile focus mutex for any explicit brief activation. Background agent sessions default to server-side `--strict-background` enforcement, which actively rejects unapproved focus/activation requests (`NATIVE_STRICT_BACKGROUND_BLOCKED`) unless explicitly overridden with `--allow-activate`. Still respect same-tab conflicts (`NATIVE_SESSION_CONFLICT`) and user takeover (`NATIVE_USER_IN_CONTROL`) without bypassing locks.

## Choose the route first

Use the installed command contract when a capability or parameter is unclear: `ppilot <route> schema <command>` or `ppilot <route> <command> --help` gives a narrow answer without starting control. For connection preparation, use `ppilot doctor --route electron|desktop|gpui --session TASK` (or select the actual target with `--electron`, `--window`, `--gpui`, `--profile` or `--device`). Read the returned route, available operations, ownership state and exact next command. A missing registration is a preparation step, not evidence that the target cannot be controlled. A task with a sufficient dedicated Skill/API, such as proxy-rule configuration, should use that semantic interface before a UI route.

For instrumented GPUI native applications, read [ppilot gpui: GPUI debugging](references/gpui.md). Use `ppilot gpui` and the app's **GPUI 应用** page; GPUI does not expose CDP. Discover the actual target instance, preserve its session, and respect user takeover. Uninstrumented GPUI apps require an application-side bridge before semantic debugging works.

Desktop interaction is a fallback: use it only when the user explicitly requests desktop control, or after verifying that the other applicable CLI, API, browser, and Electron routes cannot complete the required operation. Before switching, state which routes were checked and the specific limitation; a failed attempt alone is not sufficient.

For this computer's native Windows or macOS desktop or system dialogs, read [ppilot desktop: local Windows & macOS control](references/desktop.md) and use `ppilot desktop`. ProfilePilot supplies its own native driver (`ProfilePilot.Desktop.exe` on Windows, `profilepilot-desktop-mac` on macOS) and control UI; ClipRelay is not required. Browser pages and Electron page content keep their dedicated routes.

For another computer, read [ppilot remote: computer control](references/remote.md) and use `ppilot remote`. Select the exact discovered device before reading its Profiles or windows. The local `ppilot browser` and `ppilot profile` commands target this computer; they are not substitutes for a remote target. ClipRelay's installed application supplies the connection background service; MCP setup is optional.

Before a new task, honor the user's explicit target first and preserve any existing task session. Otherwise read the default saved in the target's own app page (`ppilot browser default --json` for the Profile, or `ppilot phone default` for the phone) and verify live connectivity via `ppilot browser status --json` / `doctor`. Pass the actual Profile ID or logical port to subsequent commands. Phone defaults include `saved`, `deviceId` and `available`; use the returned current device ID, or `--device default` for ordinary phone commands. If a configured default is offline, absent, blocked or occupied, explain the condition and stop target actions; do not silently choose another target. Without a default, prefer a connected `native:Default` when unambiguous, or clarify an ambiguous choice. Only change a default when the user asks; task-specific selections do not update it.

The app keeps connection paths and launch settings on the relevant application/device page. General background-operation and lifecycle rules live in this skill. There is no separate preference editor. Existing `local/browser-routing.md`, `local/electron-control.md` and `local/phone-control.md` are retained for compatibility with prior personal instructions and applicable AGENTS.md; do not overwrite or automatically translate free-form text into device permissions. Current user instructions and structured defaults take precedence over older target-selection text. No personal file is required for a new installation.

For Android work, read [ppilot phone: Android control](references/phone.md) and use the actual device ID from `ppilot phone list`. Select the requested/default device as above. Android device registration (`ppilot phone device discover|add-nearby|add-code|forget|recheck`), cross-network cloud status sync (`ppilot phone cloud pair|forget`), emulator SDK/image/AVD preparation & connection (`ppilot phone emulator status|catalog|setup-env|download-image|create|cancel|list|connect`), one-shot preview/screen capture (`ppilot phone preview|screen`), basic-mode switching (`ppilot phone basic-mode`), SMS inbox & macOS iPhone SMS sync (`ppilot phone sms list|wait|iphone-status|iphone-sync`), and device settings shortcuts (`ppilot phone settings`) are all available directly through the CLI. To manage the PC's ProfilePilot Mobile Companion Server (mobile PWA / companion task access), use `ppilot mobile status|configure|pair --output <NEW_FILE>|devices|device update|device revoke --yes|--dry-run` (pairing tokens/URIs are written exclusively to `0600` files and never printed to stdout). Continue with the browser routing below only for browser work.

For iPhone real devices, read [ppilot phone: iPhone control](references/iphone.md). Use `ppilot phone iphone` for Windows/macOS preparation, signing guidance and USB connection, then the same phone session/action commands. iPhone requires a signed WebDriverAgent and Developer Mode; Android ADB, companion and takeover features do not apply.

Wi-Fi discovery, pairing and connection are available through `ppilot phone wireless-discover`, `wireless-pair` and `wireless-connect`. Check `ppilot phone --help` for the installed commands; the desktop wireless wizard is optional. A disconnected USB record does not rule out an online Wi-Fi route for the same phone. Use the phone reference to discover and identify that route before requesting USB reconnection or opening a desktop-control tool.

Prefer the ProfilePilot extension and `ppilot browser` for the everyday default Chrome Profile. Use ChatGPT `@Chrome` only when the user explicitly selects that integration; it is not a prerequisite or automatic fallback.

Confirm the target from actual Profile IDs, extension connections or Gateway bindings. A managed Profile named “系统默认 Profile-1”, or a directory named `Default`, does not establish that it is the user's everyday Chrome Profile. Select one route and load only its reference:

| Task / selected route | Read |
| --- | --- |
| List, inspect, create, clone, import, sync (`account-sync` / `sync-diff`), manage proxy/Bifrost, readiness, takeover, tags/order/shortcuts, external instances, clone fleet (`clones refresh|reset|recycle|launch`), rename, start, stop or delete Profiles | [ProfilePilot CLI: Profile management](references/profiles.md) |
| Control the actual default Profile or another connected Profile using the ProfilePilot extension, manage Profile Chrome extensions (`ppilot browser extension`), native Chrome extension bridge (`ppilot browser native`), or live-view snapshots (`ppilot browser live-view`) | [ProfilePilot Browser CLI](references/browser-extension.md) |
| Control a managed Profile with ppilot browser or manage & control registered Electron apps/services (`register`, `update`, `start`/`stop`/`restart`, `remove`, `connect`, `logs`, `preview`, `show`, `--cdp`) with ppilot electron | [Gateway connection and Electron apps](references/agent-browser.md) |
| Record, compile, validate, dry-run or deterministically replay cross-platform Flows (`ppilot flow`) | [ppilot flow: Cross-platform AI Flows v1.0](references/flow.md) |
| Manage built-in ProfilePilot Agent tasks, memory, materials, templates, attachments, settings & usage non-interactively (`ppilot agent`) | [Built-in Agent tasks & management](references/agent.md) |
| User explicitly selects ChatGPT `@Chrome` | [ChatGPT Chrome integration](references/chatgpt-chrome.md) |

For the default Profile, the ProfilePilot extension controls its existing pages without copying the Profile. When a task explicitly needs a managed copy or local data sync (rather than using `native:Default` directly), use `ppilot browser profile clone`, `import`, or `sync` (`account-sync`, with `--dry-run` preview) instead of `create` (which only creates an empty Profile) or manual directory copies; treat `sync_status.local_data_synced` as local data transfer only, check `dbscWarning` / `abeLimited` / `oauthRoutingHint` (hardware-bound DBSC/ABE sessions such as Google cannot be ported across clones/machines — attach live `native:Default` instead), and verify live third-party site login separately (`live_web_auth_verified: false`). This route is independent of the Agent's model or host: Codex, Claude Code and other local Agents with CLI access can use the same `ppilot browser` commands. For other managed browser work, use the user's configured driver. If the selected route is unavailable, report the missing prerequisite; do not silently switch accounts or transport or require the user to move to ChatGPT.

## Preserve the user's foreground

Default to background operation for normal work, debugging and acceptance testing (enforced at the Browser Service layer via `--strict-background` by default on claimed agent sessions, which rejects unapproved `Page.bringToFront` / `Target.activateTarget` / foreground activation with `NATIVE_STRICT_BACKGROUND_BLOCKED` unless explicitly authorized with `--allow-activate`). Preserve the user's foreground application, keyboard focus and active browser tab. Select an Agent target by its ID without activating the user's tab; do not bring windows forward, switch visible tabs or open DevTools merely to observe, interact or take a screenshot. Taking focus and then restoring it still interrupts the user.

Prefer CLI/API checks and supported background semantic interaction or capture. Reuse an existing suitable instance. When a new process or restart is necessary, use the application's background or nonactivating startup path; keep test windows hidden unless visibility is needed. Detached processes and hidden consoles do not guarantee that an application will not activate itself on Windows or macOS. Providing a running preview means making it available, not automatically focusing it. Documentation-only changes need no application launch.

If a specific check requires foreground input, an active tab or a native dialog, explain that requirement and its impact. Proceed within existing explicit authorization for that foreground interaction; otherwise wait for agreement. Do not activate a window merely to work around a failed background screenshot. Report what could not be verified. If an application unexpectedly takes focus, stop repeated launches or actions and correct the cause before continuing. Background operation never bypasses ownership or user takeover.

## Shared control rules & tiered verification policy

Apply a **tiered verification policy** during authorized browser tasks instead of immediately handing off every verification prompt:

1. **SMS / Email verification codes**: Retrieve automatically via `sms_latest_code` / `mail_search` when available; do not ask the user to read out codes you can fetch.
2. **Visible image / slider / click / Turnstile verification**: Prefer handling in the **current conversation** via `ppilot browser observe --output` + `action`/`pointer` or `ppilot browser captcha solve/recognize` (read [CAPTCHA in the current conversation](references/captcha.md)). Do not start another Codex process or buy a solver task merely because a puzzle appeared; those are explicit alternatives when the current Agent cannot solve it or the user selects them.
3. **Human-only gates (require `handoff`)**: Only pause and hand the session to the user (`ppilot browser --session TASK handoff`) for **face recognition, real-name/ID verification, biometrics/Passkey, or payment/billing confirmation** (or after supported `ppilot` attempts cannot complete verification).

Additional shared control rules:

- Use one task session per target and one active controlling route. Never use another tool, Profile, session or direct CDP connection to bypass user takeover, an occupied tab/Profile or a Gateway stop.
- A user handoff preserves the session while the user acts. Explicit consent in the current conversation to return control authorizes resuming the same target and session through its supported command. Do not ask for the same permission again or require an app click solely as a skill rule.
- Authorization does not prove that the controller has resumed. Check the command result; if it still requires a hand-back action, explain that concrete prerequisite and keep target actions paused. Do not change sessions, routes, persisted control state or controller checks to bypass the requirement. After a successful resume, observe again; old element references are invalid.
- **Lifecycle cleanup & preventing tab-group buildup**:
  - Pass `--ttl <duration>` on `claim` (e.g., `ppilot browser --profile native:Default --session TASK claim --new-tab --ttl 10m`) when appropriate so abandoned sessions auto-release instead of holding zombie locks.
  - Close unneeded temporary tabs during a session with `ppilot browser --session TASK closeTab --tab ID`.
  - Always finish a session with `ppilot browser --session TASK complete --close-created-tabs` (or `--ungroup` if the user should keep the opened tabs outside the task group), and cancel with `ppilot browser --session TASK release --close-created-tabs`. Empty task groups are cleaned immediately; sessions whose TTL expires while disconnected are auto-released on reconnect. Do not complete while waiting for a required user action.
  - Clean up leftover orphan "ProfilePilot · 已完成 / 已取消 / 执行异常 / 已暂停" groups with `ppilot browser --profile native:Default tabs cleanup [--close-created-tabs] [--ungroup]`.
- **Overridden `$HOME` / `PROFILEPILOT_HOME` compatibility**: In managed multi-profile Agent environments (e.g., Herdr / AGY) that override `$HOME`, `ppilot` checks `PROFILEPILOT_HOME` first and automatically falls back from `$HOME` to the real UID home directory (`os.userInfo().homedir` / `/etc/passwd`) when `$HOME/.profilepilot` lacks active runtime artifacts. If `status` still cannot locate the running service, verify `PROFILEPILOT_HOME` or the real user home directory before assuming ProfilePilot is down.
- After a timeout/disconnect, inspect state before proceeding. Do not replay an action whose outcome is unknown. Exit code `75` requires reconciliation, not automatic retry; exit code `69` with `SANDBOX_SOCKET_EPERM` means local IPC is blocked by sandbox (stop retrying).
- Read structured recovery before deciding whether to ask the user: validation/precondition failures and `SANDBOX_SOCKET_EPERM` are `not-executed`, while a sent operation with no conclusive response remains `unknown`. Technical frame recovery preserves the existing owner; user takeover still requires explicit return. For usage diagnosis, see [CLI diagnostics and task traces](references/cli-diagnostics.md).
- Complete operations within the current task authorization without repeatedly asking for the same permission. A saved target or mode never grants new permissions or resumes a paused session.
- Check the actual OS and installed tools. Use discovered IDs/ports and portable `--params-file` JSON input; do not copy fixed macOS paths, shell syntax or personal port tables to Windows.

## Batch & Wait Templates (Extension vs Gateway — incompatible formats)

Do **not** write ad-hoc sleep/`eval` polling loops when waiting for UI readiness or chaining steps. Use native `batch` + `wait`, and match the exact wire format of the active connection — Extension and Gateway use **incompatible** input and result schemas:

- **Extension (`ppilot browser --session TASK batch --file plan.json`)**:
  - Input: JSON or YAML (`--file`, `--steps`, `--stdin`; `bail` defaults to `true`, pass `--continue-on-error` to keep running after a step failure). Empty `steps` and nested `batch` ops are rejected (`NATIVE_INVALID_REQUEST`, exit `64`). There is **no** standalone Extension `wait` command — use `op: "wait"` inside `batch`.
  - Verified template (`plan.json`):
    ```json
    {"bail":true,"steps":[{"op":"wait","selector":"[data-testid=report]","timeoutMs":8000},{"op":"wait","text":"打分详情","timeoutMs":8000},{"op":"observe"}]}
    ```
  - Semantics & error propagation: `wait.selector` checks **DOM existence** (`document.querySelector`), **not** visibility — pair with `wait.text` or `assert --selector ... --visible` when visibility matters. Check top-level `ok`, **numeric** `result.failed` (`> 0` exits `1`), and per-step `result.steps[].ok` (plus `code`/`error`).
- **Gateway (`ppilot browser --session TASK --cdp PORT` / `ppilot electron --session TASK --cdp PORT`)**:
  - Input: JSON array of string command arrays via `--json batch --stdin --bail` (or quoted command strings). Passing Extension-style object rows (`{"op":...}`) or nested `batch` is rejected (`BROWSER_INVALID_ARGUMENTS`, exit `64`). `--bail` is opt-in; without it, remaining rows run and any failure still exits `1`.
  - Verified template:
    ```sh
    ppilot browser --session TASK --cdp PORT --json batch --stdin --bail <<'EOF'
    [["wait","[data-testid=report]","--state","visible"],["wait","--text","打分详情"],["observe"]]
    EOF
    ```
  - Standalone `wait`: `ppilot browser --session TASK --cdp PORT --timeout 8000 wait "[data-testid=report]" --state visible` (supports `--state attached|detached|visible|hidden`, `MS`, `--text`, `--url`, `--load`, `--fn`). Check `ppilot browser --connection gateway batch --help` and `ppilot browser --connection gateway wait --help` anytime.
  - Semantics & error propagation: check **boolean** `data.failed` (`true` exits `1`) and per-step `data.results[].success` (plus `error` and optional failure `observation`).

| Dimension | Extension (`ppilot browser`) | Gateway (`--cdp PORT` / `ppilot electron`) |
| --- | --- | --- |
| Input format | JSON/YAML `{bail, steps:[{op,...}]}` via `batch --file plan.json` | JSON `string[][]` via `--json batch --stdin --bail` |
| Selector wait | Existence only (`document.querySelector`) | Visibility/state (`--state visible\|attached\|detached\|hidden`, default `visible`) |
| Standalone `wait` | No (use `batch` step `op: "wait"`) | Yes (`wait SELECTOR\|MS\|--text\|--url\|--load\|--fn`) |
| Failure check | Numeric `result.failed` (`> 0`) & `steps[].ok` | Boolean `data.failed` & `results[].success` |

## Verification media (Redline screenshots & annotated recordings)

Both browser routes (`ppilot browser` extension and `ppilot browser --cdp PORT` / `ppilot electron --cdp PORT` Gateway) support built-in UI verification media without touching the OS screen or leaving stray DOM behind:

- **Redline DOM measurement & wide-context screenshots**: Pass `--redline "<CSS selectors or JSON spec>"` (or `--redline-spec-file spec.json`, optional `--redline-title`) with `--container <CSS|@ref>` / `--selector <CSS|@ref>` and `--context-padding <PX>` on `screenshot`. ProfilePilot reads live `getBoundingClientRect()` & `getComputedStyle()` (dimensions, typography, colors, radius, borders, padding, pairwise gaps), renders a CSP-safe Figma Dev Mode style Shadow DOM + SVG redline overlay with non-overlapping callout pills, captures a crisp PNG, removes the overlay in `finally`, and returns structured `redline.measurements` and `redline.gaps`.
- **Annotated unredacted video, one-shot `record run`, HD preset & compact GIF recording**: Use `record run --out demo.mp4 --quality hd --file flow.yaml` (or `--steps JSON`) for one-shot orchestrated recording (`start -> steps -> encode -> guaranteed cleanup`) with perceptible visual click-feedback enabled by default (`--click-feedback` / `--no-click-feedback`) and structured receipts (`sourceFrameCount`, `outputDurationMs`, `outputPath`, `cleanup`) across success, step failure, cancellation, and encoding failure. Or use `record start --cursor --ripple --quality standard|hd --gif --fps 12 --out demo.mp4` followed by actions and `record stop`. Captures strictly from the owned tab via CDP `Page.startScreencast` (never other desktop windows), encodes crisp unredacted H.264 `yuv420p` MP4 plus optional compact Feishu/Meego-friendly GIF (`--gif [GIF_PATH]`), and cleans up overlays automatically on stop, suspend, cancel, or error. See [ProfilePilot Browser CLI](references/browser-extension.md) and [Gateway connection and Electron apps](references/agent-browser.md) for exact recipes.

## Installation and saved settings

The app's “Install ProfilePilot CLI” entry installs the executable and these instructions for shared Agents, Codex and Claude. Updates refresh bundled instructions and preserve existing `local/` files; removal archives managed instructions and retains those files. External skills and links remain externally maintained. Profile and phone defaults are application settings shared with the CLI, outside the Skill, so updating instructions does not reset them. Backups reside under `~/.profilepilot/skill-backups/`.

## Scheduled tasks & automated usage review (`ppilot schedule` / `ppilot review`)

Manage desktop-backed scheduled tasks and automated usage reviews without opening the GUI (all commands support `--json`; destructive mutations require `--yes` or can be previewed with `--dry-run`):

- **Scheduled tasks (`ppilot schedule --help`)**: `list [--enabled|--disabled] [--missed]`, `get <ID>`, `save|create|update` (supports `--name`, `--prompt`/`--prompt-file`, `--profile`, `--at` ISO or wall-clock `YYYY-MM-DDTHH:MM`, `--timezone <IANA>`, `--repeat once|daily|weekdays|weekly`, `--catch-up skip|run_within_window`, `--enabled|--disabled`, `--minutes/--actions/--budget`, `--dry-run`), `enable <ID>`, `disable|pause <ID>`, `run|trigger <ID> [--dry-run]`, and `delete|remove <ID> [--dry-run] --yes`. Responses include timezone-resolved `localAt`, 5-minute grace / 6-hour catch-up window hints, missed-run status, and next occurrence preview.
- **Automated usage review (`ppilot review --help`)**: `status`, `configure` (`--enable|--disable`, `--time HH:MM`, `--timezone <IANA>`, `--weekly-day 0-6|sun..sat`, `--source <trace|profilepilot|codex|claude>=<on|off>`, `--sources <list>`, `--dry-run`), `enable`, `disable`, `reset [--dry-run] --yes`, `run <daily|weekly> [--wait] [--timeout <sec>] [--dry-run]`, `reports|list [--kind ...] [--status ...] [--limit N]`, `report|show <ID>`, `feedback <REPORT_ID> <FINDING_ID> <accepted|dismissed|existing|pending> [--note ...]`, `feedback list`, `save-template|to-template <REPORT_ID> <FINDING_ID> [--dry-run]`, `export-workflow <REPORT_ID> <FINDING_ID> [--redacted] [--out <PATH>] [--dry-run]`, and redacted `export [<REPORT_ID>|--latest|--snapshot] [--format json|markdown] [--no-evidence] [--out <PATH>] [--dry-run]`. External Codex/Claude session sources remain opt-in (`off` by default), and `review export` always scrubs API keys, tokens, credentials, URIs, emails, phone numbers, and local user home paths.

## App settings, Agent integrations, global instructions & update status (`ppilot settings`)

Manage desktop app settings, integrations, global AI instructions, and read-only update status via CLI (all commands support `--json`; state-changing operations support `--dry-run` preview):

- **Combined status & updates**: `ppilot settings status [--json]` aggregates startup, overlay, shell integration, Agent integrations, instruction metadata (content omitted), and update status. `ppilot settings update-status [--json]` and `ppilot app update-status [--json]` provide read-only update checks (downloading, opening installers/external release links, and confirming restart installs remain GUI-only).
- **Startup, overlay & shell**: `ppilot settings startup [get|enable|disable] [--dry-run] [--json]`, `ppilot settings overlay [get|enable|disable] [--dry-run] [--json]`, `ppilot settings shell-integration [get|enable|disable] [--dry-run] [--json]`.
- **Agent integrations & Input Guard**: `ppilot settings integrations [status|inspect] [--json]`, `ppilot settings wrapper <agent-browser> <enable|disable> [--dry-run] [--json]`, `ppilot settings skill <profilepilot|agent-browser|profilepilot-cli> <enable|disable> [--dry-run] [--json]`, `ppilot settings cli <enable|disable> [--dry-run] [--json]`, `ppilot settings cli-skill <enable|disable> [--dry-run] [--json]`, and `ppilot settings input-guard [status|request-permission] [--json]` (opening macOS System Settings Accessibility pane remains GUI-only).
- **Global AI instructions**: `ppilot settings instructions [list|read] [TARGET] [--json]`, `ppilot settings instructions write <TARGET> (--content <TEXT> | --file <PATH|->) [--expected-revision <SHA256>] [--dry-run] [--json]`, `ppilot settings instructions undo <TARGET> [--expected-revision <SHA256>] [--dry-run] [--json]`, and `ppilot settings instructions ensure-claude-shell [--dry-run] [--json]`. Targets are `codex-agents` (editable primary source `AGENTS.md`) and `claude-memory` (read-only reference shell `CLAUDE.md`); writes preserve revision conflict checks and automatic backups, and diagnostic logs redact raw instruction content.

## Local zero-plaintext credential vault & secret injection (`ppilot vault` / `browser fill-secret`)

Never paste or pass plaintext passwords, tokens, or TOTP seeds in CLI arguments or conversation context. Store credentials in the local OS-native vault (macOS Keychain via stdin-only helper, Windows DPAPI `CurrentUser` via stdin-only PowerShell, or on-demand 1Password CLI `op://` bindings) and inject them directly inside the local Browser Service:

- **Manage vault aliases (`ppilot vault --help`, all commands support `--json`, zero plaintext output)**:
  - `ppilot vault set <alias> [--kind password|token|totp] (--stdin | --value-file <0600-path>) [--totp-algo sha1|sha256|sha512] [--totp-digits 6|8] [--totp-period 30]` (strictly refuses raw CLI `--value` so secrets never enter `argv`).
  - `ppilot vault list` (aliases + metadata only), `ppilot vault check <alias>` (verifies existence & resolvability returning `{ok: true, alias, provider, kind, resolvable: true}`), `ppilot vault providers` (checks Keychain / DPAPI / `op --version` without querying private vaults), `ppilot vault bind-1password <alias> --ref op://vault/item/field`, and `ppilot vault delete <alias> [--dry-run] --yes`.
- **Real-keystroke secret injection (`ppilot browser fill-secret`)**:
  - Works on both Extension (`ppilot browser --session TASK fill-secret e4 --secret <alias> [--totp] [--clear] [--submit]`) and Gateway (`ppilot browser --session TASK --cdp PORT fill-secret '@e4' --secret <alias> [--totp] [--clear] [--submit]`).
  - Validates target editability/focusability, resolves the secret (or fresh RFC6238 TOTP code) strictly inside the local Browser Service, dispatches real CDP keyboard events (`Input.dispatchKeyEvent` `keyDown`/`char`/`keyUp`), wipes buffers immediately, and returns a redacted receipt (`{ok: true, ref, secretAlias, redacted: true, lengthClass}`).
- **Flow integration**: Reference vault entries directly inside `ppilot flow` steps with `{{secret:vault/<alias>}}` or `{{totp:vault/<alias>}}` alongside existing memory slots `{{secret:slotName}}`.
