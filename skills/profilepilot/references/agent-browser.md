# ppilot browser CLI: Gateway connection

Use `ppilot browser` for managed Chrome or registered Electron apps. ProfilePilot includes its own TypeScript browser engine and guarded Wrapper; users install only the CLI from the app. Read `ppilot browser --connection gateway --help` for the bundled engine's supported commands. Familiar snapshot/click/fill syntax remains available after the unified prefix.

```text
Agent → ppilot browser CLI → internal driver + control protection → Gateway → Chrome/Electron
```

Connection options must precede the command. `--cdp` selects Gateway and takes the target's actual **logical port**. Without it, the default connection is the extension; select `--connection gateway` explicitly for Gateway lifecycle/catalog commands without a port. Never infer the route from a coincidentally matching session name.

The port below is an example; discover running Gateway Profiles with `ppilot browser --connection gateway profiles`, or start a stopped managed Profile with CDP via `ppilot browser profile start "isolated:ID" --cdp --json` and use its returned `cdp_port`. Use a task-specific session consistently, or preserve the session supplied by the Agent host:

```sh
ppilot browser --session research --cdp 9223 open https://example.com
ppilot browser --session research --cdp 9223 snapshot -i
ppilot browser --session research --cdp 9223 click @e3
ppilot browser --session research --cdp 9223 status
```

The CLI acquires the session and may start the bound Profile. It translates the logical port to Gateway's authenticated transport using subtractive launch-flag hygiene (stripping detectable anti-feature switches such as `--disable-popup-blocking`, `--disable-ipc-flooding-protection`, `--disable-features=ThirdPartyStoragePartitioning`, and suppressing `AutomationControlled` by default on `--remote-debugging-pipe` launches). For Google or high-risk OAuth flows protected by hardware-bound DBSC/ABE sessions, prefer attaching directly to live `native:Default` via the ProfilePilot extension (`ppilot browser --profile native:Default ...`) instead of cloned Gateway Profiles. Do not probe `/json/*`, copy a WebSocket URL, add Chrome debugging flags, replace the session, or launch a separate browser after a stop. Conflicts do not automatically select another Profile or connection. If the bundled driver is missing, update/reinstall the CLI through ProfilePilot's tool setup.

## Handoff and finish

When a visible CAPTCHA interrupts the task, first let the current Agent inspect the same session's snapshot and screenshot using [the current-conversation workflow](captcha.md). Continue with ordinary guarded browser actions when it can solve the puzzle; do not spawn a separate model just to read the image. Use handoff when user participation is actually needed.

`ppilot browser --session research --cdp PORT handoff --reason "Complete sign-in"` gives the user control while preserving the session. Stop commands and explain the required action. After explicit return, run the same prefix with `resume`, then `snapshot -i`. `wait-control` can wait for the control UI; `AGENT_CONTROL_RETURNED` requires a new snapshot and `AGENT_TASK_STOPPED` ends the task.

On success use the same prefix with `complete` before the final response. On cancellation use `release`. Do not reconnect a completed session or complete while waiting for a required user action. `PROFILEPILOT_PENDING_USER_ACTION` means the task is still waiting.

`AGENT_USER_IN_CONTROL`, `PROFILE_LEASE_CONFLICT`, `SESSION_ALREADY_BOUND` and exit 75 are stops. A recommended free Profile may be selected only when the user authorized that switch. `GATEWAY_PROFILE_NOT_CONFIGURED` needs the intended Profile configured, not an unmanaged browser.

## Registered Electron apps

Use `ppilot electron list --all` to inspect all registrations (including `launch`, `attach`, and `service` modes) and `ppilot electron inspect ACTUAL_ID --session TASK` (or `doctor`) for ownership-aware routing and an exact next command. Full lifecycle and registration management is available directly through `ppilot electron` without opening the desktop UI:

- **Register**: `ppilot electron schema register` shows the supported input for `launch`, `attach` (optional `cwd`/`command`, optional auto-allocated `agentPort`), and `service` (`servicePort`, `serviceProcess`, optional `logPath`). `ppilot electron register --params-file ./electron.json [--dry-run]` validates/saves without starting or connecting.
- **Edit / Repair**: `ppilot electron update ACTUAL_ID --params-file ./patch.json [--dry-run]` updates any registration field (`name`, `mode`, `cwd`, `command`, `environment`, `cdpPort`, `inspectPort`, `agentPort`, `servicePort`, `serviceProcess`, `logPath`) when the app is stopped and has no active Agent session; `ppilot electron configure ACTUAL_ID --params-file ./path.json` performs narrow `command`/`cwd` launch-path repair while preserving ports and credentials.
- **Lifecycle & Logs**: `ppilot electron start|stop|restart ACTUAL_ID [--json]` manages supervised `launch` and `service` apps (refusing `stop`/`restart` when an Agent session is active), and `ppilot electron logs ACTUAL_ID [--tail 100] [--grep KEYWORD]` reads managed process logs.
- **Remove**: `ppilot electron remove ACTUAL_ID --dry-run` previews blockers and confirms project files will be preserved; `ppilot electron remove ACTUAL_ID --yes` (or `delete`) removes the registration from Local Apps when stopped and idle.
- **Connect, Preview & Reveal**: `ppilot electron connect ACTUAL_ID [--confirmation-token TOKEN]` prepares the Gateway connection (preserving `restart-required` exit `75` consent); `ppilot electron preview ACTUAL_ID [--out ./preview.jpg]` captures a non-activating Gateway preview screenshot; `ppilot electron show ACTUAL_ID` reveals a connected window through Gateway without taking over ownership. `ppilot doctor --electron ACTUAL_ID --session TASK` provides the same preparation guidance without taking control.

Prefer the dedicated `ppilot electron` entry. Run `ppilot electron list` to discover registered Gateway applications and their logical Agent ports, then use `ppilot electron --session TASK --cdp PORT snapshot -i` (or `click`, `fill`, `screenshot`, `status`, `handoff`, `complete`). It shares the guarded page engine and session lifecycle, but rejects browser Profiles and extension connections. Native menus, tray icons and system dialogs are outside this page interface. The older `ppilot browser --cdp PORT` spelling remains compatible; keep the route explicitly selected by the user or personal preferences.

Application paths, launch arguments and connection settings belong to the app's registration in Local Apps. Read them with `ppilot electron inspect`; background operation and handoff follow the shared Skill rules.

Verify the app is registered in ProfilePilot Local Apps with its own Agent logical port and renderer debugging ready. Use that logical port, not its native debug port or a Chrome Profile's port. Normal snapshots/reads/clicks/screenshots can stay in the background: Gateway suppresses Agent activation calls. Do not relaunch, show, focus or open DevTools just to inspect the app. Windows `windowsHide` only hides a console; macOS and Windows applications may still focus themselves on startup. Without the required debugging connection, report the limitation rather than claiming Gateway verification.

## Additional managed operations

For preview fixtures and restart tests, apply the [foreground-preservation rules](../SKILL.md). Start Electron fixtures with `show: false` when visibility is unnecessary; if a visible window is required, prefer a supported nonactivating path such as `showInactive()` and verify that it leaves the user's focus alone. Application handlers can still activate a window after launch or reload. Prefer background lifecycle commands and keep UI-opening flags out of automatic restarts. If background capture is unavailable, report that gap rather than repeatedly showing or focusing the window. Selecting an Agent page must not implicitly activate the user's browser tab.

Use the same `ppilot browser --session TASK --cdp PORT` prefix for:

- `extension load-unpacked ABSOLUTE_DIRECTORY` for a user-authorized unpacked extension. Use the controlled command before a native file picker; a capability failure may require user installation.
- `device emulate iphone-16-pro`, `device status`, `device clear`. Ordinary handoff/end clears emulation. `handoff --keep-device-emulation` is for explicit manual device verification.
- `cdp capabilities`, then `cdp call METHOD --params-stdin` if supported. The controlled bridge keeps Gateway ownership and method restrictions. Extension-route `ppilot browser cdp METHOD` has different arguments; do not mix the two connections.

Compatibility: the former `agent-browser --cdp PORT COMMAND` maps to `ppilot browser --cdp PORT COMMAND`; `agent-browser profilepilot ACTION` maps to `ppilot browser --connection gateway ACTION`. Do not require the legacy launcher for new tasks.

## Verification media (Redline screenshots & annotated recordings)

Gateway (`ppilot browser --cdp PORT`) and Electron (`ppilot electron --cdp PORT`) share the TypeScript browser engine's first-class verification media commands:

```sh
# Wide-context element crop
ppilot browser --session verify --cdp 9225 screenshot --out card.png --container ".hero-card" --context-padding 48 --json

# Figma Dev Mode DOM redline measurement screenshot (CSS selectors or @eN refs; auto-cleans overlay)
ppilot browser --session verify --cdp 9225 screenshot --out redline.png \
  --redline ".hero-title, .primary-cta, .status-badge" \
  --container ".hero-card" --context-padding 56 --redline-title "Hero Card Audit" --json

# Crisp unredacted H.264 yuv420p MP4 + compact Feishu/Meego GIF with smooth cursor & click ripple
ppilot browser --session verify --cdp 9225 record start --out demo.mp4 --cursor --ripple --gif --fps 12 --json
ppilot browser --session verify --cdp 9225 click "@e3"
ppilot browser --session verify --cdp 9225 record stop --json

# One-shot orchestrated HD recording with perceptible click-feedback & guaranteed cleanup
ppilot browser --session verify --cdp 9225 record run --out demo-hd.mp4 --quality hd --steps '[["click","@e3"],["wait","300"]]' --json
```

- **Screenshots**: supports `--full` (full scrollable page), `--annotate` (Shadow DOM `@eN` ref boxes), `--selector`/`--container` + `--context-padding <PX>` (wide context crop), and `--redline <SPEC>` / `--redline-spec-file FILE` / `--redline-title TEXT` (reads live `getBoundingClientRect()` & `getComputedStyle()`, renders non-overlapping Figma-style redline boxes, gap arrows, and callout pills via CSP-safe Shadow DOM + SVG, removes the overlay in `finally`, and returns structured `redline.measurements` and `redline.gaps`).
- **Recording (`record start|stop|status|run`)**: captures unredacted frames strictly from the active tab via CDP `Page.startScreencast` on an isolated CDP session. `record run` orchestrates `start -> steps -> encode -> guaranteed cleanup` with perceptible visual click-feedback enabled by default (`--click-feedback` / `--no-click-feedback`) and structured receipts (`sourceFrameCount`, `outputDurationMs`, `outputPath`, `cleanup`) across success, step failure, cancellation, and encode failure. `--quality standard|hd|N` selects the compact `standard` default, crisp 1080p `hd` preset (PNG + lanczos + CRF 15), or legacy numeric quality `10–100`. `--cursor` and `--ripple` smoothly glide a high-contrast cursor across clicks/hovers/fills/pointer moves and spawn concentric click ripples (persisting across page navigations and auto-cleaning on stop, cancel, tab switch, disconnect, or error). `--crisp` switches screencast capture to lossless PNG at 15fps / 1920×1080; `--gif [GIF_PATH]` generates a compact companion GIF alongside the H.264 `yuv420p` MP4. Honors `PROFILEPILOT_FFMPEG_BIN` and falls back gracefully to `frames` + `manifest.json` on `record stop` when `ffmpeg` is absent.

## Engine behavior

See [Network, Console and performance inspection](browser-debug.md) for the
shared debug commands. `profiler` produces Chrome performance JSON; the existing
Gateway `trace` command continues to produce Playwright Trace ZIP.

The common contract also supports `observe [--delta|--diff] [--root CSS|@ref] [--output PATH]`, `action [--delta|--diff] --params-file ACTION.json`, and `act [--delta|--diff] --params-file ACT.json` (or `--params-stdin`). Use `ppilot browser schema` for supported actions and fields. Observe returns an `ok/result` envelope with version, DOM, refs, disambiguation `hint`s for unnamed or duplicate-name controls (nearest row/list item text, `data-testid`, `id`/`name`, `aria-describedby`, or icon filename), and separate screenshot/coordinate availability; an action must carry that version and consumes it. Passing `--delta` (alias `--diff`) on `observe`, `action`, or `act` returns `{ delta: true, unchanged: true, observationVersion, previousObservationVersion }` when unchanged or bounded `{ added, changed, removed, counts }` hunks while preserving the full ref mapping on the engine side so subsequent `act`/`action` calls resolve any valid ref (and gracefully falling back to full observation with `deltaFallbackReason` on navigation, expiry, root change, or control change). Passing `--root <CSS|@ref>` on `observe` (or `snapshot`) scopes observation to a modal, dialog, form, or container subtree, returning `BROWSER_ELEMENT_NOT_FOUND` or `BROWSER_INVALID_ARGUMENTS` if unresolvable. Use UTF-8 JSON files for Chinese text and literal quotes on both Windows and macOS. Legacy snapshot/click commands keep their existing format; quote legacy PowerShell refs such as `'@e3'`. `doctor` aliases the guarded Gateway readiness check. Read `recovery.actionOutcome` after a common-command failure and never replay unknown input.

Successful page actions, navigation and frame/tab selection use a bounded event-driven `settled` wait (default `120 ms` quiet window, `2000 ms` max bound — watching DOM mutations, action-triggered `fetch`/`XHR` completion, and scroll settle while explicitly ignoring `setInterval`/heartbeat timers, SSE, and WebSockets) and return `actionOutcome: completed`, `observationStatus`, `settle` metrics, and a fresh `observation` containing version/refs. Use `wait --settled [--quiet-ms MS] [--max-ms MS]` directly when waiting for dynamic UI settling. Newly occurring uncaught page/console errors and failed HTTP responses (`status >= 400`) during the action window are attached directly as a compact, secret-redacted `inlineErrors` summary (`pageErrorCount`, `httpErrorCount`, top entries; zero raw auth tokens). Occluded clicks scroll to center and re-check before failing with `BROWSER_CLICK_INTERCEPTED` and structured `details.interceptingElement` metadata (`tag`, `id`, `className`, `role`, `text`, `box`, `point`). Pre-action form validation fails closed before dispatching blind input with stable `details.validationCode` values (`not_editable`, `read_only`, `disabled`, `option_not_found`, `ambiguous`). Use those returned refs for the next step; the previous refs are consumed. An unavailable observation does not mean input failed: check control or observe again without replaying input. Read-only commands, raw eval/CDP, keydown/keyup, mouse down, close and control handoff do not add a snapshot. This bounded settling heuristic does not guarantee asynchronous business completion or retain transient message history. After control return or later page changes, obtain a new observation. Closing the selected tab requires an explicit `tab ID` before further page actions. `tab list` remains available for recovery. Electron targets retain Gateway restrictions on creating or closing application windows.

Gateway/Electron support the prefix `--no-observe` for a caller that already observes after a composite operation. The built-in Agent uses this internally so intermediate scroll/paint preparation does not replace the pending click's refs; it returns one observation after the complete action. Keep automatic feedback enabled for ordinary Agent CLI use.

`batch --stdin` accepts a JSON array of command argument arrays. `--bail` stops at the first failure; any failed row makes the overall command fail. A batch cannot change session or connection, connect, disconnect, or nest another batch. Use the regular guarded lifecycle commands separately.

Commands run serially in a session. A transport timeout never causes action replay. After an uncertain timeout, inspect session/page state before deciding what to do next. Use the installed command help; this engine does not include upstream cloud-provider integrations.
# Website adapters

Supported search, detail and comment operations are also available through the
same Gateway session. See [structured website reads](site-adapters.md).

## Zero-plaintext secret injection (`fill-secret`)

Inject credentials or fresh RFC6238 TOTP codes from `ppilot vault` inside the local Browser Engine service without exposing plaintext values to the CLI or model:

```sh
ppilot browser --session research --cdp 9223 fill-secret '@e4' --secret github-pwd --clear
ppilot browser --session research --cdp 9223 fill-secret '@e5' --secret github-2fa --totp --submit
```

- Validates that the target element is visible, enabled, editable, and focusable before resolving the alias.
- Dispatches real CDP keyboard events (`Input.dispatchKeyEvent` `keyDown`/`char`/`keyUp`) so React/Vue controlled inputs and keystroke listeners react authentically, then returns `{ok: true, ref, secretAlias, redacted: true, lengthClass}` with zero plaintext or unredacted observation echoes.
