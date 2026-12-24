# `ppilot flow` — Cross-Platform Deterministic Flow Engine (v1.0)

Use `ppilot flow` to record, compile, validate, inspect, export/import, and deterministically replay multi-step workflows across all 6 ProfilePilot routes (`browser`, `electron`, `desktop`, `phone`, `gpui`, `remote`) with strict security invariants and bounded 4-tier self-healing.

## Commands

```bash
# Discover schema & help locally without starting control
ppilot flow --help
ppilot flow schema [record|list|inspect|validate|compile|run|delete|export|import|patches] [--json]

# Record a new workflow session (persisted privately in ~/.profilepilot/flows/_active_recording.json)
ppilot flow record start [--name <name>] [--route browser|electron|desktop|phone|gpui|remote] [--goal <goal>] [--json]
ppilot flow record status [--json]
ppilot flow record append (--event '<json>' | --params-file <file> | --params-stdin | --kind <op> [--url <url>] [--value <val>]) [--json]
ppilot flow record stop [--name <name>] [--from-trace <trace.json|jsonl>] [--param KEY=VALUE]... [--no-compile] [--no-save] [--json]
ppilot flow record cancel [--json]

# Compile an existing control-trace JSON / JSONL directly into Flow IR v1.0
ppilot flow compile <trace-file> --name <name> [--goal <goal>] [--param KEY=VALUE | --var KEY=VALUE]... [--allowed-origin ORIGIN]... [--strict-secrets] [--output <file>] [--no-save] [--json]

# List, inspect (alias: show), validate, delete, export, import
ppilot flow list [--json]
ppilot flow inspect <name> [--version <N>] [--json]
ppilot flow validate <name|path/to/flow.json> [--json]
ppilot flow delete <name> --yes [--json]
ppilot flow export <name> [--version <N>] [--output <file>] [--json]
ppilot flow import <path/to/flow.json|-> [--name <new-name>] [--overwrite] [--json]

# Dry-run & deterministic replay
ppilot flow run <name|file> [--param KEY=VALUE | --var KEY=VALUE]... [--params-file <file> | --params-stdin]
  [--profile ID | --cdp PORT] [--session TASK] [--device ID] [--window ID]
  [--electron-target NAME] [--gpui-target ID] [--remote-session ID] [--remote-browser ID]
  [--heal off|read-only] [--auto-heal-writeback] [--dry-run] [--approve-writes] [--json]

# Canary patch & version rollback governance
ppilot flow patches list <name> [--json]
ppilot flow patches approve <name> --patch <PATCH_ID> [--json]
ppilot flow patches rollback <name> --to-version <N> [--json]
```

## Flow IR v1.0 Highlights

- **All 6 routes**: `browser`, `electron`, `desktop`, `phone`, `gpui`, `remote` — every locator uses multi-anchor semantic fields and strictly forbids blind coordinate fields (`x`, `y`, `clientX`, `pageX`, `screenX`, `coordinates`, etc.).
- **Templates & variables**:
  - `{{paramName}}` / `{{inputs.paramName}}` — validated runtime input parameters
  - `{{vars.varName}}` / `{{vars.order.items.0.id}}` — extracted runtime values (dotted JSON paths supported)
  - `{{secret:slotName}}` — ephemeral in-memory secret slots (never written to receipts or disk; `sms.wait_code` binds OTPs strictly into `secretSlots`)
  - `{{secret:vault/<alias>}}` / `{{totp:vault/<alias>}}` — local zero-plaintext credential vault references (`ppilot vault`). On browser routes, pure vault `fill`/`type` steps delegate directly to local Browser Service `fill-secret` real-keystroke injection; mixed templates or other routes resolve ephemerally in memory and scrub immediately in `finally`. Never exposed in dry-run plans, stream events, or saved receipts.
- **Control flow & reliability**:
  - `branch` (`condition` + `thenSteps` + `elseSteps`, max nesting depth 6)
  - `wait_for` (bounded polling on `textAppears`, `textMatches`, `urlMatches`, `elementExists`, or `varName`)
  - `extract` (op or step-level, modes: `text`, `value`, `attribute`, `url`, `json` with `jsonPath`, `regex`)
  - `retry` (`maxAttempts` 1..5 with exponential backoff; never retries `unknown` outcome, user takeover, or approval gates)
  - `onError` (`abort` | `skip` | `heal`; snake_case `on_error` normalized automatically)

## Safety Invariants & Exit Codes

1. **Side-Effect Hard Gate**: Any step with `effect: "irreversible_critical"` or `sideEffectGate.enabled: true` (`side_effect_gate`) pauses before execution with exit code `75` (`paused_for_approval`) unless `--approve-writes` is explicitly passed.
2. **4-Tier Bounded Self-Healing**: Local fallback tries `role_name` → `aria_text` → `testid_css` → `relative_anchor` only on eligible non-irreversible steps within `healBudget`. Never heals on business error banners (`FLOW_BUSINESS_ERROR_NO_HEAL`) or destructive targets (`FLOW_HEAL_UNSAFE_TARGET`). Default mode creates Canary Patches; `--auto-heal-writeback` promotes high-confidence (`>= 0.85`) heals atomically with version snapshots.
3. **Control Recovery (`automaticReplay: false`)**: Unknown outcomes (`reconcile_required`) and user takeover (`paused_user_takeover`) halt immediately with exit code `75`. Never auto-replay.
4. **Private Storage**: Flows, recordings, patches, history snapshots, and scrubbed receipts are stored under `~/.profilepilot/flows/` using atomic `0o600` writes (with Windows rename fallback).
5. **Exit Codes**: `0` success / dry-run ok, `2` invalid arguments / schema validation failure, `75` approval required / reconciliation required / user takeover / timeout, `1` execution error.
