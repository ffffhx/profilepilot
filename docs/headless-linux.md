# ProfilePilot on Headless Linux

ProfilePilot supports running on headless Linux servers and DevBoxes **without Electron**. It uses pure Node.js (`>= 22.13.0`), the standalone `browser-gateway-daemon`, persistent Chrome/Chromium profiles (`--user-data-dir`), and the bundled TypeScript CDP browser engine (`playwright-core`).

## Requirements

- **Node.js `>= 22.13.0`** (uses built-in `node:sqlite` for gateway daemon lock ownership)
- **Google Chrome or Chromium** (`google-chrome`, `google-chrome-stable`, `chromium`, or `chromium-browser` on `PATH` or standard Linux install paths, or `CHROME_BINARY=/path/to/chrome`)
- **Optional: `xvfb`** (only needed if you want `--headed` / `--xvfb` interactive login on a server with no `$DISPLAY` / `$WAYLAND_DISPLAY`)

## Build & Package (macOS or Linux)

Build the standalone, relocatable bundle (works on both Linux `x64` and `arm64`, zero native binaries):

```bash
npm run build:linux-headless
# Output: dist/linux-headless/
```

Create a distributable tarball:

```bash
npm run dist:linux-headless
# Output: release/profilepilot-headless-linux-<version>.tar.gz
```

Bundle layout:

```text
linux-headless/
  bin/ppilot                             # POSIX launcher shim
  lib/profilepilot-cli.cjs               # Standalone CLI bundle
  lib/browser-gateway-daemon.cjs         # Standalone Browser Gateway daemon
  browser-runtime/
    profilepilot-browser-engine.cjs      # Bundled CDP automation engine
    node_modules/playwright-core/        # Pure-JS CDP client
  manifest.json
```

Deploy on any Linux host:

```bash
tar -xzf profilepilot-headless-linux-*.tar.gz -C ~/.local/
export PATH="$HOME/.local/linux-headless/bin:$PATH"
ppilot --version
```

## Quickstart on a Headless Linux DevBox

### 1. Start and check the Gateway Daemon

```bash
ppilot gateway start --json
ppilot gateway ping --json
ppilot gateway status --json
ppilot doctor --json
```

### 2. Create and launch a persistent Chrome Profile

By default on Linux, profiles launch with `--headless=new`, `--disable-gpu`, `--disable-dev-shm-usage`, and `--window-size=1280,800`:

```bash
# Create an isolated persistent profile (stored under ~/.config/profilepilot/profiles/)
ppilot browser profile create --name work --json

# Launch via browser-gateway-daemon on CDP port 9223 (headless by default)
ppilot browser profile start work --cdp 9223 --json

# Verify active profiles
ppilot browser profile list --json
```

### 3. Automate pages over CDP

```bash
ppilot browser --session devbox-task --cdp 9223 open https://example.com
ppilot browser --session devbox-task --cdp 9223 snapshot -i
ppilot browser --session devbox-task --cdp 9223 screenshot --output /tmp/page.png
ppilot browser --session devbox-task --cdp 9223 complete
```

### 3.1 Domain-Scoped Request Header Injection (PPE / Swimlane Routing)

Use `route --match <GLOB> --req-headers <JSON>` (or `set headers --match <GLOB> <JSON>`) to inject custom request headers **strictly** on matching origins/URL globs via CDP `Fetch.enable` + `Fetch.continueRequest`. Existing request headers are preserved, and non-matching third-party origins are never intercepted or sent injected headers (avoiding CORS preflight pollution):

```bash
# Inject swimlane/PPE headers strictly on matching internal domains
ppilot browser --session devbox-task --cdp 9223 --json route \
  --match "*://*.example.internal/*" \
  --req-headers '{"x-use-ppe":"1","x-tt-env":"test-lane"}'

# Equivalent shorthand via set headers --match (or repeatable --req-header "Name: Value")
ppilot browser --session devbox-task --cdp 9223 --json set headers \
  --match "*://*.example.internal/*" \
  '{"x-use-ppe":"1","x-tt-env":"test-lane"}'

# Inspect active rules and clear by pattern, ID, or all
ppilot browser --session devbox-task --cdp 9223 --json route list
ppilot browser --session devbox-task --cdp 9223 --json route clear "*://*.example.internal/*"
ppilot browser --session devbox-task --cdp 9223 --json route clear
```

> Global `set headers '{"x-global":"1"}'` (without `--match`) remains unchanged for backward compatibility.

### 4. Local Profile Clone & Sync (`clone` / `sync` / `sync-diff` / `import`)

Headless Linux supports local profile cloning and incremental sync without Electron:

```bash
# Preview diff before syncing
ppilot browser profile sync-diff work staging --json

# Clone an isolated profile (or import a Linux native Chrome profile)
ppilot browser profile clone work --name worker --count 1 --base-port 9224 --json
ppilot browser profile import "native:Default" --name imported --json

# Sync from source to target (stopped source uses atomic whitelisted file copy;
# running CDP source exports cookies + localStorage over official CDP)
ppilot browser profile sync work staging --json
ppilot browser profile sync work staging --include-google --launch --json
```

- **Stopped source**: atomic whitelisted staging copy of `user-data-dir` (excluding `LOCK`, `-shm`, and `Service Worker/CacheStorage`, preserving target extension settings, and merging `Local State`).
- **Running source (CDP)**: exports cookies via official CDP `Storage.getCookies` + per-origin `localStorage`. If the target is running, state is hot-injected via CDP without restarting; if the target is stopped, state is encrypted on disk (`0o600`, AES-256-GCM using an auto-generated 32-byte key at `$PROFILEPILOT_HOME/.profilepilot/staged-cookie.key`, never plaintext) and automatically injected + deleted on the next `ppilot browser profile start`.
- **Google/YouTube guardrail**: Google/YouTube login cookies are excluded by default during CDP sync/clone unless `--include-google` is explicitly passed on `profile sync`.
- **Linux `native:*` note**: Desktop Linux Chrome cookies encrypted with GNOME Keyring / KWallet (`v11`) may not decrypt across keyrings in headless mode. If sites are not signed in after copying `native:*`, export from a running session with `profile state export` instead.

### 4.1 Cross-Machine Encrypted Login-State Bundles (`profile state export` / `import`)

Transfer cookies and per-origin `localStorage` between machines (e.g., macOS/Windows desktop → Linux DevBox) using an encrypted zero-plaintext bundle (`scrypt` + `AES-256-GCM` with AAD, written atomically at `0o600`, decrypted strictly in memory on import):

```bash
# Export from a running isolated profile (or --cdp PORT, or connected native:* extension)
export PPILOT_STATE_PASSPHRASE='your-strong-passphrase'
ppilot browser profile state export work \
  --out /tmp/work-state.enc \
  --domains "example.internal,app.example.com" \
  --passphrase-env PPILOT_STATE_PASSPHRASE --json

# Or supply passphrase via stdin (never via CLI argv; --passphrase/--password are rejected)
printf '%s\n' "$PPILOT_STATE_PASSPHRASE" | \
  ppilot browser profile state import target-profile \
    --in /tmp/work-state.enc \
    --passphrase-stdin --shred-input --json
```

- Passphrases are accepted **only** via `--passphrase-stdin`, `--passphrase-env <VAR>`, or an interactive hidden TTY prompt. Plaintext argv flags (`--passphrase`, `--password`, `--secret`) are strictly refused.
- `--domains` restricts export to matching domain suffixes (recommended least-privilege scope); Google/YouTube login cookies are excluded by default unless `--include-google` is passed.
- Import defaults to **merge** (`Storage.setCookies` + per-origin `localStorage` merge without wiping other sites); pass `--replace` to clear cookies/origin storage first. When the target is stopped, state is encrypted-staged (`0o600`) and applied + deleted on next `profile start` (or pass `--launch` to start immediately).
- Bundles contain cookies and per-origin `localStorage` only (no SessionStorage/IndexedDB, and no hardware-bound DBSC/ABE/TPM sessions). `live_web_auth_verified` is always `false`.

### 5. One-Time Interactive Login (`--headed` / `$DISPLAY` / `Xvfb`)

If you need a one-time interactive SSO login (e.g., ByteDance SSO) into a persistent profile:

```bash
# Option A: Use an existing X11/VNC display
DISPLAY=:1 ppilot browser profile start work --cdp 9223 --headed --json

# Option B: Let ProfilePilot start a managed Xvfb display automatically
ppilot browser profile start work --cdp 9223 --xvfb --json
```

Once signed in, stop the profile and restart it in default headless mode — cookies and session storage persist inside the profile's `--user-data-dir`:

```bash
ppilot browser profile stop work --json
ppilot browser profile start work --cdp 9223 --json
```

### 5. Stop everything cleanly

```bash
ppilot browser profile stop work --json
ppilot gateway stop --json
```

## Headless Focus & Handoff Behavior

On headless Linux where OS window activation (`AppKit` / Win32 `SetForegroundWindow`) is unavailable:

- `ppilot browser --session TASK --cdp PORT handoff` still pauses the agent session, activates the target tab over CDP (`Target.activateTarget`), and returns a clean structured result with `profile_focused: false` and `focus_skipped: "linux_window_focus_unavailable"` instead of failing.

## Environment Variables

| Variable | Purpose |
| --- | --- |
| `CHROME_BINARY` | Explicit path to Chrome/Chromium binary |
| `EDGE_BINARY` / `BRAVE_BINARY` / `CHROMIUM_BINARY` | Explicit binary override per browser kind |
| `PROFILEPILOT_HOME` | Override `~/.profilepilot` home directory (gateway socket, leases, sessions) |
| `CPM_DATA_DIR` | Override profile registry & persistent `--user-data-dir` storage directory |
| `PROFILEPILOT_HEADED=1` / `PROFILEPILOT_HEADLESS=0` | Default to headed launch on Linux |
| `PROFILEPILOT_HEADLESS=1` | Force `--headless=new` |
| `PROFILEPILOT_CHROME_NO_SANDBOX=1` | Append `--no-sandbox` (also auto-enabled when running as root `uid=0`) |
| `XVFB_BINARY` | Explicit path to `Xvfb` binary |
