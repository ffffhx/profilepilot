# ProfilePilot Browser CLI (`ppilot browser`)

For supported website search, details, comments and transcripts, see
[structured website reads](site-adapters.md). Use `ppilot browser sites` to
discover capabilities, then `site --params-file` in the same owned session.

Use ProfilePilot Browser CLI (`ppilot browser`) when this route was selected. Page reads and actions send commands through the independent local browser service to the target Profile's extension, without invoking an additional model. Browser commands automatically start that service; the desktop App can remain closed. Install/connect the extension in the exact target Profile. Do not substitute `ppilot chat` or `ppilot run`, which start model-backed tasks.

On macOS, run `ppilot browser install --json` when the user requests persistent installation into Google Chrome Default. It checks an existing installation, prepares the fixed directory and waits for Chrome installation and pairing. The user confirms the folder and pairing in Chrome.

`ppilot browser connect --profile native:PROFILE_DIRECTORY` returns an installation/connection URL; open it in that exact Chrome Profile. `pair --profile native:PROFILE_DIRECTORY` returns a manual pairing code to paste into the extension. Do not print pairing codes into task logs or model-visible summaries. `service status` checks the service without launching it; `service start` starts it explicitly. `service stop` refuses while browser sessions still own Profiles. Never stop the shared service merely because one Agent finishes.

```sh
ppilot browser --help
ppilot browser status
ppilot browser --profile native:Default tabs
ppilot browser --profile native:Default --session research claim --tab 123
ppilot browser --session research observe
```

Replace `native:Default` and `123` with actual status/tabs results. Choose a unique session name and reuse it. Claim an explicit existing tab when known; `--new-tab` requests a new background tab, and `--new-window [--window-width W --window-height H]` creates an isolated background window (`focused: false`) ideal for parallel multi-Agent E2E runs without competing for active tab focus. Claimed agent sessions enforce server-side `--strict-background` by default (pass `--no-strict-background` only when explicitly requested), rejecting unapproved foreground focus/window activation (`Page.bringToFront`, `Target.activateTarget`, `focus`, or raw `safeActivate`/`foreground` without `--allow-activate`) with `NATIVE_STRICT_BACKGROUND_BLOCKED` (exit `64`). Extensions with `multiSession` support allow multiple concurrent sessions/Agents to share one Profile on disjoint tabs or isolated windows; claiming a tab already owned by another session or claiming while the Profile is under user takeover returns `NATIVE_SESSION_CONFLICT`. Manually closing an agent-claimed tab (`chrome.tabs.onRemoved`) immediately releases its tab ownership locks and cleans up session state so subsequent claims are never wedged. Authorizing a secondary profile never silently overwrites a disconnected primary profile binding. `connected: true` alone does not guarantee compatibility: a claim requires extension 0.2.0+ with current capabilities. For `NATIVE_EXTENSION_UPDATE_REQUIRED`, update/reload the extension, preserving pairing.

## Observe and act

Keep the user's foreground window and active tab unchanged unless the requested interaction explicitly needs them. Select the Agent's target by tab ID through supported commands; do not assume that a command named switch/select only changes the Agent target. Check its contract before using it, and do not activate a visible tab merely to read, interact or capture it. If a capability requires foreground activation, follow the [foreground-preservation rules](../SKILL.md) and explain that specific requirement before proceeding.

`observe` returns DOM, element refs and a `version`. Internal guards remain in the independent browser service; the CLI returns public page data and usable refs with the same action/version contract. Successful page actions, pointer operations and open/newTab/switch wait 500 ms and return `actionOutcome: completed`, `observationStatus` and a fresh `observation`. Use its version/refs for the next action without another observe. The observation retains the selected frame/range and pagination; read further only as needed. If observation is unavailable, check control or observe again, without repeating the completed input. This is a current-page observation, not proof of business success or a history of transient messages. Save JSON to a UTF-8 file (with or without BOM) on either Windows or macOS:

Each `fast.candidates[].semantics` retains known effects, Enter effects, search/menu/toggle/download flags and command names so callers can distinguish controls with ambiguous labels. Exact links and pagination metadata remain available. Unnamed (icon-only) controls and controls whose accessible name appears multiple times on the page automatically attach a compact deterministic `fast.candidates[].hint` (nearest table row / list item text, `data-testid`, `id`/`name`, `aria-describedby`, or icon filename) so callers can disambiguate duplicate "Edit"/"Delete" or icon buttons.

**Delta observation (`--delta` / `--diff`) & subtree scope (`--root <CSS|@ref>`)**:
- Pass `--delta` (or `--diff`) on `observe`, `action`, `act`, `click`, or `fill` (or `"delta": true` / `"diff": true` in JSON params) to receive `{ delta: true, unchanged: true, observationVersion, previousObservationVersion, refCount }` when nothing semantically changed, or bounded `{ delta: true, unchanged: false, counts, added, changed, removed }` hunks when only part of the page changed. The browser service still retains the full ref map and increments `observationVersion` / `snapshotGeneration`, so subsequent `act`/`action` calls continue to resolve every valid ref (unchanged, changed, or added). On navigation, baseline expiry, root change, or control takeover/handoff, `--delta` gracefully falls back to a full observation with `deltaFallback: true` and `deltaFallbackReason`.
- Pass `--root <CSS|@ref>` after `observe` (e.g., `ppilot browser --session research observe --root "[role=dialog]"` or `observe --root "@e5"`; note leading `--root PATH` before `observe` still overrides the browser service data directory) to restrict DOM/text/candidate observation to that modal, dialog, form, or container subtree. Unresolvable selectors/refs fail cleanly with `NATIVE_ELEMENT_NOT_FOUND` (or `NATIVE_INVALID_REQUEST` for invalid CSS syntax).

```json
{"kind":"fill","ref":"e1","value":"hello","version":"VERSION_FROM_OBSERVE"}
```

```sh
ppilot browser --session research action --params-file action.json
ppilot browser --session research action --delta --params-file action.json
ppilot browser --session research act --delta --params-file act.json
ppilot browser --session research click e1
ppilot browser --session research fill e2 "hello"
ppilot browser --session research observe
ppilot browser --session research observe --delta
ppilot browser --session research observe --root "[role=dialog]" --delta
ppilot browser --session research screenshot page.png
ppilot browser --session research screenshot --out card.png --container ".hero-card" --context-padding 48
ppilot browser --session research screenshot --out redline.png --redline ".card-title, .card-cta" --container ".hero-card" --context-padding 56 --redline-title "Card Spec"
ppilot browser --session research assert --no-console-errors --no-page-errors --no-horizontal-overflow --text "Ready"
ppilot browser --session research batch --file flow.yaml
ppilot browser --session research record start --out demo.mp4 --cursor --ripple --gif --fps 12
ppilot browser --session research record stop
ppilot browser --session research record run --out demo.mp4 --quality hd --file flow.yaml
```

`click REF` and `fill REF TEXT` are intuitive shortcuts over `action` (automatically binding the latest `observe` version while preserving server-side DOM freshness checks; pass `--version` to pin explicitly).

**Verification-grade screenshots (`screenshot`)**: accepts a positional path (`screenshot page.png`), `--out PATH`, `--output PATH`, or omits the path to auto-save. Supports element/context crop (`--selector CSS`, `--container CSS`, `--context-padding PX`) and Figma Dev Mode style DOM redline overlays (`--redline "SEL1, SEL2"` / `--redline JSON` / `--redline-spec-file FILE`, optional `--redline-title TEXT`). `--redline` reads real live `getBoundingClientRect()` and `getComputedStyle()` (size, font-size/weight/line-height, color, background, border, border-radius, padding, and pairwise gaps), renders a CSP-safe Shadow DOM + SVG overlay with non-overlapping callout pills, removes the overlay immediately after capture so the page stays untouched, and returns structured `redline.measurements` & `redline.gaps` in JSON. Built-in crash protection blocks stacked/overlapping `Page.captureScreenshot` calls, zero-size/discarded/frozen tabs, and background full-page captures (`captureBeyondViewport`) before touching Chrome; opt-in `--allow-activate` serializes through the per-profile focus mutex and restores the user's previous active tab immediately without stealing OS window focus.

`wait` supports standalone event-driven bounded settle (`wait --settled [--quiet-ms 120] [--max-ms 2000]`, watching DOM mutations, action-triggered `fetch`/`XHR`, and scroll settle while explicitly ignoring `setInterval`/heartbeat timers, SSE, and WebSockets), visible/state selector waits (`wait SELECTOR [--visible|--state visible|attached|detached|hidden]`), `MS`, `--text`, `--url`, and `--fn`.

`batch` accepts JSON or YAML (`--file`, `--steps`, `--stdin`) with steps (`open`, `wait`, `observe`, `click`, `fill`, `press`, `scroll`, `screenshot`, `assert`, `route`, `network`, `eval`) in a single invocation and returns structured per-step outcomes plus a `console`/`pageErrors`/`network` summary (non-zero exit code on failure). Inside `batch`, `wait` steps support `visible: true` (and `state: "visible"|"attached"|"detached"|"hidden"`) on `selector`, as well as `settled: true` (`quietMs`, `maxWaitMs`).

**Post-action settle, inline errors & pre-action guards**: `action` and `act` use the bounded event-driven `settled` wait before observing (instead of a fixed 500 ms sleep) and attach a compact, secret-redacted `inlineErrors` summary (`pageErrorCount`, `httpErrorCount`, top entries; zero raw auth tokens) whenever uncaught page/console errors or HTTP `>= 400` responses occur during the action window. Occluded clicks scroll to center and re-check before failing with `BROWSER_CLICK_INTERCEPTED` and structured `details.interceptingElement` metadata; invalid form operations fail closed with `details.validationCode` (`not_editable`, `read_only`, `disabled`, `option_not_found`, `ambiguous`) before dispatching input.

`assert` runs one-click E2E hard checks (`--no-console-errors`, `--no-page-errors`, `--no-network-errors`, `--no-horizontal-overflow`, `--text`, `--not-text`, `--selector`, `--visible`, `--url`, `--title`), exiting non-zero with `NATIVE_ASSERTION_FAILED` and structured failure diagnostics when any check fails.

**Annotated verification video & GIF recording (`record`)**: `record start|stop|status|run` captures crisp, unredacted frames strictly from the owned tab via CDP `Page.startScreencast` (never capturing the desktop or other Chrome windows). Use one-shot `record run --out demo.mp4 --quality hd --file flow.yaml` (or `--steps JSON` / `--stdin`) to orchestrate `start -> steps -> encode -> guaranteed cleanup` with perceptible visual click-feedback (`--click-feedback`, default on for `record run`; disable with `--no-click-feedback`) and structured receipts (`sourceFrameCount`, `outputDurationMs`, `outputPath`, `cleanup`) even on step failure, cancellation, or encoding failure. `--quality standard|hd|N` supports named quality presets (`standard` compact default, `hd` crisp 1080p PNG/lanczos/CRF 15) alongside legacy numeric quality `10–100`. Pass `--cursor` for a smooth animated pointer trajectory with motion trail, `--ripple` for high-contrast concentric click ripples on pointer/click actions, `--crisp` for high-res PNG capture (15fps, 1920×1080), and `--gif [GIF_PATH]` to also export a compact Feishu/Meego-friendly GIF alongside the H.264 `yuv420p` MP4 (or `--format mp4|webm|gif|frames`). Overlays persist across navigations and are automatically cleaned up on `stop`, cancel, handoff, tab switch, or error. Encodes via `ffmpeg` (`PROFILEPILOT_FFMPEG_BIN` supported); if `ffmpeg` is not installed, `record stop` preserves the tab-only frames + `manifest.json` with a clear install hint.

On Windows PowerShell 5.1/7, use `ppilot` (the installed `ppilot.ps1` entry takes precedence) or `ppilot.ps1`. This preserves `&` in URLs and uses UTF-8 for piped text within that invocation. Check `(Get-Command ppilot).Source` if routing is unclear. Explicit `ppilot.cmd` calls still pass through cmd parsing: use `--params-file` for complex inputs. When bypassing `.ps1`, PowerShell 5.1's default native pipe encoding can turn Chinese text into `?`; prefer a UTF-8 file, or set `$OutputEncoding = [Text.UTF8Encoding]::new($false)` locally before `--params-stdin`.

`read --params-file read.json` supports `frameId`, `cursor`, `query`, `limit` and `textLimit` for frames, Shadow DOM and long pages. Use returned frames and pagination cursors. `pointer` needs a screenshot observation (`observe --params-file` with `{"screenshot":true}`), its version and viewport coordinates.

`observe --output page.png` requests a fresh screenshot and saves it locally while returning refreshed DOM/refs, `version`, `viewport`, absolute `screenshotPath` and `availability`, without base64 in stdout. Open that path with your host's image-viewing tool before reasoning about visual content. Check DOM, screenshot and coordinate availability separately: a dynamic image is usable for inspection but `pointer` requires `availability.coordinates.status === "available"`. A separate `screenshot` does not bind a pointer observation. If capture fails, the failure can carry `partialResult` with fresh DOM; no image path is returned and an existing output file must not be reused. For CAPTCHA puzzles, follow [the current-conversation workflow](captcha.md).

`capabilities` / `schema` describe the common observe/action input contract; they do not prove the target is connected. For explicit local file selection use `action` JSON with `{"kind":"upload","ref":"e2","files":["ABSOLUTE_PATH"],"version":"FROM_OBSERVE"}`. Reobserve to check the selected file before any separately authorized submission.

Run `ppilot browser --profile PROFILE_ID doctor` for live extension/service/CLI versions, capabilities, ownership, installation mode, `devToolsActivePort` diagnostics (clearly distinguishing `DEVTOOLS_ACTIVE_PORT_MISSING` when `chrome://inspect/#remote-debugging` is disabled vs `MACOS_TCC_PERMISSION_DENIED` on macOS `EPERM`/`EACCES` with Full Disk Access remediation), and `routingHints.highRiskOAuth` (recommending live `native:Default` for Google/OAuth flows). `status.sessions` includes controller, task title, `strictBackground`, activity and pending requests; idle time does not authorize stealing a session. `--controller NAME --task TEXT` labels a claim. `wait-control --timeout 30000` waits for release without claiming or resuming. Failure `recovery` reports cause, stage, actionOutcome and nextStep; `unknown` execution requires reconciliation. Bounded diagnostic logs record request correlation and hashed session/target identities, never input values or page text; doctor returns their directory.

The Chrome Extension Bridge includes a `#stuck` -> `#releasing` detach-and-reattach recovery state machine for `chrome.debugger` so third-party extension iframes (1Password, translators, ad blockers) that cause Chrome to silently reject debugger commands without firing `onDetach` recover automatically (surfacing `NATIVE_DEBUGGER_RECOVERED` without replaying uncertain input), plus a deferred lightweight `requestAnimationFrame` nudge keepalive during stalled background tab input waits.

Use `open URL`, `switch TAB_ID` and `newTab` with the same `--session`. Ordinary inputs do not focus the browser window. Chrome internal pages, discarded tabs and native dialogs have limitations; report failures rather than bringing windows forward to guess an outcome.

`open --params-file navigation.json` accepts `{"url":"https://example.com/?q=AI&sort=new"}`; `switch --params-file tab.json` accepts `{"tabId":123}`. An explicit positional URL or tab ID overrides the corresponding JSON field.

## Debugging and downloads

Connection diagnostics distinguish the local service, extension transport,
compatibility and task ownership. An offline extension or missing advertisement
means compatibility is unconfirmed, not an update requirement. Recheck after
connection; recommend an update only when the live version/capabilities show
incompatibility. A successful installation receipt does not prove it is online.

See [Network, Console and performance inspection](browser-debug.md) for request
filters, retained bodies/HAR, iframe capture, mocks and performance recording.

`debug` enables Runtime/Network/Log/Performance events; `events` takes `{ "since": 0, "limit": 100 }`. Continue from the returned cursor; honor `hasMore` and `dropped`. `cdp METHOD --params-file params.json` exposes the domains Chrome's extension debugger supports, not an unrestricted browser-level CDP server. Use `--cdp-session ID` for child frames; keep the task's `--session` separately.

`history` takes `{ "query": "example", "maxResults": 100 }` and searches the target Profile's history. Query only the scope the task needs.

`download --params-file download.json` accepts an explicit HTTP(S) URL, filename and timeout. Track the returned download ID. After timeout, query/wait for that ID instead of starting another download. Page-triggered blob/data downloads can be ambiguous; do not claim a file is captured unless the returned artifact is registered and verified.

## Extension UI companion (0.2.13+)

When the user authorizes interaction with a password-manager overlay, use the
current task's `extension-ui` mode. It connects the local browser service to the
same Chrome through browser-level CDP, with the paired extension retaining task
ownership and supplying the exact tab/target mapping. It uses no desktop input.
Do not activate this route silently for ordinary page tasks or after takeover.

```sh
ppilot browser --session TASK extension-ui connect --params-file extension.json
ppilot browser --session TASK extension-ui status
ppilot browser --session TASK extension-ui observe
ppilot browser --session TASK extension-ui click --params-file button.json
ppilot browser --session TASK extension-ui disconnect
ppilot browser --session TASK observe
```

`extension.json` contains `{"extensionId":"TARGET_EXTENSION_ID"}`; obtain the
actual ID from the installed target extension. Chrome remote debugging must be
enabled in `chrome://inspect/#remote-debugging`. If `connect` fails before
authorization, distinguish `NATIVE_TCC_PERMISSION_DENIED` (exit `69` — macOS TCC
`EPERM`/`EACCES` denied reading Chrome's `DevToolsActivePort`; grant Full Disk
Access and restart) from `NATIVE_EXTENSION_UI_NOT_READY` (`DevToolsActivePort`
missing because remote debugging is not enabled in Chrome). `connect` returns
`authorizing` immediately. Ask the user to accept Chrome's connection dialog while
this request is alive; poll `status` until `ready` or `failed`. The service keeps
the connection across commands, so authorization is not requested for every read
or click. After `failed`, inspect the cause and disconnect before an explicit new
attempt.

`observe` returns visible button/link labels within the selected extension's
frames embedded in the authorized tab. `button.json` contains the returned
`{"version":"...","ref":"x1"}`. Every click consumes that observation; inspect
the resulting UI or page before another click. Password fields are not exposed.
Choose the correct account from observed labels; a click acknowledgment does not
prove login succeeded. This mode does not unlock a vault, supply biometrics, or
approve an OS passkey dialog. Browser toolbar popups and extension workers are
outside its scope. Normal page commands remain blocked until `disconnect`.

Handoff, completion, release, loss of ownership, extension disconnection or
Chrome CDP disconnection stop the companion. Resume never silently reconnects
it. Do not open a second CDP connection to bypass these controls.

## Control lifecycle

```sh
ppilot browser --session research handoff
ppilot browser --session research resume
ppilot browser --session research observe
ppilot browser --session research complete
```

These illustrate separate stages: stop and wait after handoff; resume only after explicit return. Following the [Accessibility-First Execution rules](../SKILL.md), reserve `handoff` for strictly user-only steps (QR code scanning, unavailable SMS codes, face recognition, biometrics/Passkey, or human-only verification gates), finish every prerequisite step first so only that single step remains, and clearly state the exact action for the user. Use `release` for cancellation. Exit 69 means disconnected; exit 75 means takeover, conflict, stale observation or an uncertain timeout. Reconcile the returned `NATIVE_*` code. `NATIVE_COMMAND_TIMEOUT` retains the original task's ownership, cancels old queued operations and detaches the stalled debugger. Inspect status, then make a fresh observation if the same task still owns control; no `resume` is needed. The timed-out command may have taken effect, including navigation or JavaScript evaluation, so never replay it automatically. An actual user takeover still requires explicit return. A repeated `--request-id` retrieves the same request only; never reuse it for different parameters. App restart preserves external CLI sessions. Browser service restart loses direct sessions, so inspect state before a new claim.

## Profile extensions, native bridge management, and live view

Desktop-backed management parity for Profile Chrome extensions, the native Chrome extension bridge (`BROWSER_CONNECTION_CHANNEL`), and CDP/native live-view snapshots (all support `--json`; destructive operations require `--yes` or `--dry-run`):

```sh
# Profile Chrome extensions (scan, diff, migrate, delete)
ppilot browser extension scan <PROFILE> [--json]
ppilot browser extension list <PROFILE> [--json]
ppilot browser extension diff <SRC> <DST> [--id <EXT_ID>...] [--include-data] [--open-install-pages] [--json]
ppilot browser extension migrate <SRC> <DST> [--id <EXT_ID>...] [--include-data] [--open-install-pages] [--all] [--dry-run] [--json]
ppilot browser extension delete <PROFILE> <EXT_ID> (--yes | --dry-run) [--json]

# Native Chrome extension bridge management
ppilot browser native status [--json]
ppilot browser native snapshot [--json]
ppilot browser native pair <ID> [--output <NEW_FILE>] [--json]
ppilot browser native authorize <ID> [--no-launch] [--json]
ppilot browser native disconnect <ID> (--yes | --dry-run) [--json]
ppilot browser native live-view <ID> [--out <FILE>] [--json]

# CDP / browser live view snapshot
ppilot browser live-view <PROFILE|PORT> [--out <FILE>] [--target <TARGET_ID>] [--no-screenshot] [--json]
```

- **Secret-safe pairing (`browser native pair`)**: Never prints raw `PP1.*` pairing codes to stdout, stderr, or diagnostic logs. Writes `{profileId, profileName, code, expiresAt}` atomically (`wx`, mode `0600`) to `--output <NEW_FILE>` (refusing to overwrite existing files) or auto-saves under `~/.profilepilot/native-pairing/`, returning redacted metadata (`outputPath`, `expiresAt`, `redacted: true`).
- **Destructive guards**: `browser extension delete` and `browser native disconnect` require explicit `--yes` or `--dry-run` (never both). `browser extension migrate` defaults to syncing changed extensions only (`--all` forces all selected) and supports `--dry-run` preview.
- **Compact live-view metadata**: `browser native live-view` and `browser live-view` write decoded JPEG/PNG bytes to `--out <FILE>` when requested and always return compact tab/image metadata without dumping base64 to stdout.
- **Gateway compatibility**: `ppilot browser --cdp PORT --session TASK extension ...` and `ppilot browser --connection gateway --session TASK extension ...` remain routed to the Gateway driver unchanged.

## Zero-plaintext secret injection (`fill-secret`)

Inject credentials or fresh RFC6238 TOTP codes from the local credential vault (`ppilot vault`) without ever passing plaintext values through CLI arguments, stdout, or model context:

```sh
ppilot browser --session research fill-secret e4 --secret github-pwd --clear
ppilot browser --session research fill-secret e5 --secret github-2fa --totp --submit
```

- Resolves the alias (macOS Keychain, Windows DPAPI, or on-demand 1Password `op://` binding) strictly inside the local Browser Service, validates target editability/focusability, dispatches real CDP keyboard events (`Input.dispatchKeyEvent` `keyDown`/`char`/`keyUp`), wipes buffers immediately, and returns a redacted receipt (`{ok: true, ref, secretAlias, redacted: true, lengthClass}`).
- Refuses raw `--value` / `--password` flags (`VAULT_PLAINTEXT_ARGV_FORBIDDEN`, exit `64`). Password inputs observed in Extension mode expose `inputType="password"` without ever returning their DOM value.
