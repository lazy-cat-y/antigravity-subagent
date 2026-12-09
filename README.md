# Subagent Hub (`subagent-hub`)

Cross-platform (**Windows 11 + macOS**) Antigravity Plugin + MCP App for asynchronously dispatching, resuming, and live-monitoring external `agy` CLI subagents in Antigravity's right-hand `aux_pane`.

## Features

- **Pure Node.js (>=20) runtime**: `mcp_config.json` launches `node ${PLUGIN_ROOT}/dist/server.mjs --data-dir=${PLUGIN_DATA}` directly—no `.sh`, `.bat`, or `.ps1` wrapper scripts.
- **Official `agy` CLI backend (V1)** behind a clean `BackendAdapter` interface (`src/backend/types.ts`) ready for future CLI backends, with 3-minute model list TTL caching.
- **Hardened security & cross-platform reliability**:
  - `read-only` enforces `--mode plan --sandbox` with official `permissions.deny` (`write_file(*)`, `command(*)`, `unsandboxed(*)`, `mcp(*)`) inside a private `0o700`/`0o600` session file under `${PLUGIN_DATA}/sessions/`.
  - Anti-recursion (`SUBAGENT_HUB_DEPTH`) and anti-escalation (`SUBAGENT_HUB_MAX_PERMISSION`) guards prevent nested read-only workers from spawning write workers.
  - Rejects relative `PATH`/`AGY_BIN` entries, invokes `%SystemRoot%\System32\where.exe $PATH:agy` & `%SystemRoot%\System32\taskkill.exe` on Windows, and passes Windows `.cmd` paths via private env vars (`%__SUBAGENT_HUB_BIN%`) under `%SystemRoot%\System32\cmd.exe /d /s /c` so paths with `%`, `&`, `!`, or spaces never break.
  - Scrubs third-party & `GOOGLE_*` secrets from child `env`, logs, final responses, persisted records, and `.md` reports; enforces `unsandboxed(*)` denial on both `read-only` and `workspace-write`.
  - Synchronous TOCTOU locks, cross-process `.workers.lock` file locking, multi-window `owner_pid` protection (never kills another active window's running worker), POSIX `-pid` process-group liveness checks, command-line-verified orphan cleanup, and `'exit'` grace timeouts.
- **Cross-restart persistence & auto-cleaned Markdown reports (`${PLUGIN_DATA}`)**:
  - Persists worker metadata, multi-turn Prompt/Response history, and `worker_id ↔ conversation_id` mappings atomically to `${PLUGIN_DATA}/workers.json` with write coalescing, cross-process locking, multi-window merge, response capping, and Windows `rename` retry backoff.
  - Automatically writes per-worker redacted Markdown reports to `${PLUGIN_DATA}/reports/<worker_id>.md` (never touches your Git workspace) with per-worker serialized writes/deletes and automatic cleanup on `remove_subagent`, `clear_finished_subagents`, or 100-item eviction.
- **Right-Hand `aux_pane` Monitor with Automatic Chat Tracking (`chat_id` + `chat_name`)**:
  - Dedicated right-hand `aux_pane` entrypoint (`open_subagent_panel`) — keeps the chat stream completely clean (zero inline cards, single `+` menu entry).
  - Bundled cross-platform pure-Node `hooks.json` (`SessionStart` + debounced `PreInvocation` with `SUBAGENT_HUB_CHILD=1` child-process isolation) tracks both new and existing conversations in `${PLUGIN_DATA}/chats.json`, automatically resolving human-readable chat names (`ConversationService` sidebar title → redacted first prompt snippet → workspace + short ID fallback).
  - Opens directly to **Current chat** and auto-follows when you switch conversations and send messages (while respecting manual selections of `All chats`, historical chats, or workspaces), with Keyed incremental DOM patching, `if_changed_since` revision short-circuiting, incremental `after_seq` / `after_activity_seq` polling, and sticky-bottom auto-scroll.
  - Collapsible **Final Response** with zero-dependency XSS-safe Markdown preview (`Preview / Raw` toggle, blocking remote `file://host/share` SMB links and out-of-workspace file links) + **`Open (.md)`** button via `com.google.antigravity/toggle-aux-pane`, render-only Markdown **Task Prompt**, consecutive **`read_file × N`** Activity collapsing, in-panel **Follow-up Composer**, and WAI-ARIA keyboard accessibility.

## Prerequisites

- **Node.js 20+** (`node -v`)
- **Antigravity CLI (`agy`)** authenticated locally (`agy models` succeeds in your terminal)

---

## Build & Install

### macOS (zsh)

```zsh
# 1. Install dependencies & build self-contained dist/server.mjs and dist/app.html
cd /path/to/subagent-hub
npm install
npm run build

# 2. Validate plugin structure strictly
agy plugin validate . --strict

# 3. Install into Antigravity's global plugins directory (no node_modules needed at runtime)
PLUGIN_DIR="$HOME/.gemini/config/plugins/subagent-hub"
mkdir -p "$PLUGIN_DIR"
cp plugin.json mcp_config.json hooks.json README.md "$PLUGIN_DIR/"
cp -R dist rules assets "$PLUGIN_DIR/"
```

### Windows 11 (PowerShell 7)

```powershell
# 1. Install dependencies & build self-contained dist/server.mjs and dist/app.html
Set-Location C:\path\to\subagent-hub
npm install
npm run build

# 2. Validate plugin structure strictly
agy plugin validate . --strict

# 3. Install into Antigravity's global plugins directory (no node_modules needed at runtime)
$PluginDir = Join-Path $env:USERPROFILE ".gemini\config\plugins\subagent-hub"
New-Item -ItemType Directory -Force -Path $PluginDir | Out-Null
Copy-Item -Force plugin.json, mcp_config.json, hooks.json, README.md $PluginDir
Copy-Item -Recurse -Force dist, rules, assets $PluginDir
```

> Antigravity discovers new plugins under `~/.gemini/config/plugins/<name>/` automatically. After rebuilding an installed plugin, restart `subagent-hub_subagent-hub` from **MCP Servers** settings to load the updated bundle.

---

## Configuring `mcp_config.json` Timeouts & Environment Overrides

```json
{
  "mcpServers": {
    "subagent-hub": {
      "command": "node",
      "args": ["${PLUGIN_ROOT}/dist/server.mjs", "--data-dir=${PLUGIN_DATA}"],
      "timeoutSeconds": 120,
      "env": {
        "AGY_BIN": "",
        "EXTRA_PATH": "",
        "SUBAGENT_HUB_MAX_CONCURRENT": "6"
      }
    }
  }
}
```

- Remove empty `AGY_BIN` / `EXTRA_PATH` keys when not needed (`AGY_BIN` must be an absolute path).
- Keep `timeoutSeconds` **>= 60** (recommended `120`) so 25-second long-polls (`wait_seconds: 25`) have ample headroom.

---

## MCP Tools

| Tool | Entrypoint | Purpose |
| --- | --- | --- |
| `list_available_models` | — | Runs `agy models` (with 3-min TTL cache; `refresh: true` to force refresh) and returns real model IDs. |
| `spawn_subagent` | — | Asynchronously spawns an `agy` worker (`read-only` by default; supports `chat_id`, `chat_name`, `conversation_id`, `timeout_seconds`) and returns `worker_id` immediately (auto-binds to the active chat if `chat_id` is omitted). |
| `continue_subagent` | — | Resumes an existing `worker_id` or `conversation_id` via `agy --conversation <id>`, preserving prior turn history even across restarts. |
| `list_subagents` | — | Lists workers (supports `status_filter`, `chat_id`, `cwd`, and `if_changed_since` revision short-circuiting; returns `active_chat_id`, `available_chats`, and `available_cwds`). |
| `get_subagent_result` | — | Returns status, final response, `turns`, `total_usage`, `report_path`/`report_uri`, optional 0–25s `wait_seconds`, and optional incremental `after_seq` / `after_activity_seq`. |
| `wait_for_subagents` | — | Concurrently waits for multiple `worker_ids` (`mode: "all" | "any"`, up to 25s). |
| `stop_subagent` | — | Kills a running worker and its entire process tree. |
| `remove_subagent` | — | Deletes a single non-running worker record and its persisted `.md` report file. |
| `clear_finished_subagents` | — | Clears finished/failed/stopped workers (optionally within one `chat_id` and/or `cwd`) and deletes their `.md` reports. |
| `open_subagent_panel` | `aux_pane` | Opens or focuses the single right-hand Subagent Hub panel (defaults to the current active chat; optionally pre-selecting `chat_id` or `cwd`). |

## Development & Tests

```bash
npm run typecheck
npm test
npm run build
agy plugin validate . --strict
```
