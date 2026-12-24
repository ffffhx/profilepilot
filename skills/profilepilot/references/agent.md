# ProfilePilot CLI: Built-in Agent Tasks & Non-Interactive Management (`ppilot agent`)

Use `ppilot agent` (or top-level shortcuts like `ppilot run`, `ppilot list`, `ppilot show`, `ppilot watch`, `ppilot reply`, `ppilot send`) to create, inspect, organize, control, configure, and clean up built-in ProfilePilot Agent tasks non-interactively over the running desktop App's local management socket.

> Note: Built-in Agent tasks run inside the ProfilePilot desktop App. Closing windows does not stop tasks, but quitting the App stops active runs. Scheduled tasks and automated review workflows are documented separately.

## Quick Command Reference

### 1. Create, Run, List, Search & Inspect Tasks

| Goal | Command |
| --- | --- |
| Run a browser task | `ppilot agent run --profile <NAME\|ID> <PROMPT> [--mode manual\|plan\|acceptEdits] [--model M] [--authorization TEXT] [--item TEXT]... [--material ID]... [--attachment ID]... [--skill ID [--skill-param k=v]...] [--grant-origin URL --grant-effects submit,send,delete --grant-max-actions N] [--minutes N] [--actions N] [--budget USD] [--follow] [--json]` |
| Run a device-only task (no browser) | `ppilot agent run --device-only <PROMPT> [--prompt-file PATH\|-] [--follow] [--json]` |
| List & filter tasks | `ppilot agent list [--limit 1..100] [--offset N] [--status STATUS] [--profile NAME\|ID] [--pinned\|--unpinned] [--archived\|--active] [--json]` |
| Search tasks by keyword | `ppilot agent search <QUERY> [--limit 1..100] [--json]` |
| Show task details & paged events | `ppilot agent show <TASK_ID> [--after CURSOR] [--limit 1..200] [--json]` |
| Stream task events (NDJSON in `--json`) | `ppilot agent watch <TASK_ID> [--after CURSOR] [--json]` |
| Inspect task status, processes, subagents, forks & context | `ppilot agent status <TASK_ID> [--json]` |
| Focus task browser window | `ppilot agent focus <TASK_ID> [--json]` |

### 2. Interact, Control, Queue & Approvals

| Goal | Command |
| --- | --- |
| Reply to question / confirmation / handoff | `ppilot agent reply <TASK_ID> --decision <DECISION_ID> [--message TEXT] [--approve\|--reject] [--scope once\|session] [--attachment ID]... [--follow] [--json]` |
| Queue or steer a follow-up message | `ppilot agent send <TASK_ID> <TEXT> [--queue\|--now] [--attachment ID]... [--follow] [--json]` |
| Inspect or remove queued messages | `ppilot agent queue <TASK_ID> [--remove <MSG_ID>] [--json]` |
| Resume / pause / cancel / takeover | `ppilot agent <resume\|pause\|cancel\|takeover> <TASK_ID> [--message TEXT] [--attachment ID]... [--follow] [--json]` |
| Inspect or revoke session permissions | `ppilot agent permissions <TASK_ID> [--revoke <RULE_ID\|all>] [--dry-run\|--yes] [--json]` |

### 3. Organize, Branch, Rewind, Compact, Retry & Delete

| Goal | Command |
| --- | --- |
| Rename task | `ppilot agent rename <TASK_ID> <TITLE> [--json]` |
| Pin / unpin task | `ppilot agent pin <TASK_ID> [--off] [--json]` / `ppilot agent unpin <TASK_ID> [--json]` |
| Archive / unarchive task | `ppilot agent archive <TASK_ID> [--off] [--json]` / `ppilot agent unarchive <TASK_ID> [--json]` |
| Delete task (guarded) | `ppilot agent delete <TASK_ID> --dry-run [--json]` then `ppilot agent delete <TASK_ID> --yes [--json]` |
| Fork conversation (optional user event checkpoint) | `ppilot agent fork <TASK_ID> [--title TITLE] [--event <EVENT_ID>] [--json]` |
| Rewind to user checkpoint (guarded) | `ppilot agent rewind <TASK_ID> --event <EVENT_ID> [--dry-run\|--yes] [--json]` |
| Compact conversation context | `ppilot agent compact <TASK_ID> [--instructions TEXT] [--json]` |
| Retry unfinished batch items | `ppilot agent retry-items <TASK_ID> (--item <ITEM_ID>...\|--all-unfinished) [--dry-run] [--follow] [--json]` |
| Update mode, model, or limits | `ppilot agent mode <TASK_ID> <manual\|plan\|acceptEdits> [--model M] [--json]` · `ppilot agent model <TASK_ID> <M> [--json]` · `ppilot agent limits <TASK_ID> [--minutes N] [--actions N] [--budget USD] [--json]` |

### 4. Global Settings, Models, Jev, Usage & Export

| Goal | Command |
| --- | --- |
| Read / update model settings | `ppilot agent settings get [--json]` · `ppilot agent settings update [--model M] [--base-url URL] [--auth-mode apiKey\|bearer] [--max-concurrent 1..6] [--retention-days 1..3650] [--save-screenshots on\|off] [--notifications on\|off] [--input-price USD] [--output-price USD] [--api-key-env VAR\|--api-key-stdin\|--clear-api-key --yes] [--json]` |
| List available models / test connection | `ppilot agent models [--json]` · `ppilot agent test-connection [--json]` |
| Manage Jev accelerator settings | `ppilot agent jev status [--json]` · `ppilot agent jev update --enabled on\|off [--provider typesafe\|vercel] [--mode driver\|advisory] [--api-key-env VAR\|--api-key-stdin\|--clear-api-key --yes] [--json]` · `ppilot agent jev test [--json]` |
| Inspect token usage & cost ledger | `ppilot agent usage [--source all\|model\|jev\|helper\|review] [--task <TASK_ID>] [--json]` |
| Export task JSON, Markdown, or scrubbed diagnostics | `ppilot agent export <task\|task-markdown\|diagnostics> [TASK_ID] [--out <PATH>] [--json]` |

### 5. Profile Memory, Materials, Templates, Skills, Attachments & Artifacts

| Goal | Command |
| --- | --- |
| Profile memory CRUD & toggle | `ppilot agent memory <list\|get\|enable\|disable> (--profile <NAME\|ID>\|--device-only) [--json]` · `memory write (--profile <NAME\|ID>\|--device-only) <NAME.md> (--content TEXT\|--file PATH\|-) [--revision SHA256\|new] [--json]` · `memory delete (--profile <NAME\|ID>\|--device-only) <NAME.md> [--revision SHA256] [--dry-run\|--yes] [--json]` |
| Personal materials CRUD | `ppilot agent material list [--json]` · `material save --name NAME [--id ID] [--scope SCOPE] (--content TEXT\|--file PATH\|-) [--json]` · `material delete <ID> [--dry-run\|--yes] [--json]` |
| Task templates & skills | `ppilot agent template list [--json]` · `template save --from-task <TASK_ID> [--name NAME] [--json]` · `template save --name NAME [--profile NAME\|ID\|--device-only] (--prompt TEXT\|--prompt-file PATH\|-) [...] [--json]` · `template delete <ID> [--dry-run\|--yes] [--json]` · `ppilot agent skills [--json]` |
| Attachments & artifact preview | `ppilot agent attachment list [--task <TASK_ID>] [--json]` · `attachment import <PATH>... [--task <TASK_ID>] [--json]` · `attachment delete <ID> [--dry-run\|--yes] [--json]` · `ppilot agent artifact preview <ID> [--task <TASK_ID>] [--json]` |

## Safety, Secret Handling & Exit Codes

- **Destructive guards**: `delete`, `rewind`, `permissions --revoke all`, `memory delete`, `material delete`, `template delete`, and `attachment delete` refuse execution unless either `--dry-run` (read-only preview) or `--yes` (explicit confirmation) is passed.
- **No plaintext secrets in argv**: Pass API keys via `--api-key-env <ENV_VAR>` or `--api-key-stdin`; clear saved keys with `--clear-api-key --yes`. `material list` never returns raw material content.
- **Exit codes**: `0` success/submitted, `1` backend failure/cancelled, `2` invalid arguments/input, `3` waiting for user input/paused/partial, `69` App not running or sandbox IPC blocked, `130` interrupted (`Ctrl+C`).
