# Subagent Hub Orchestration Rules

Follow these rules whenever orchestrating external `agy` subagents through the `subagent-hub` MCP server:

1. **Verify model IDs before spawning**
   - Never guess or invent model slugs. If you are unsure which exact model ID is available on this machine, call `list_available_models` first and pick an exact ID from its output.

2. **Default to `read-only` for auditing and research**
   - For code reviews, diff auditing, falsification/verification checks, and read-only codebase exploration, always use `permission_mode: "read-only"` (the default).
   - Never grant `permission_mode: "workspace-write"` to an audit or review subagent, so it cannot silently modify application code or tests.

3. **Group workers by `chat_id`, track in `update_steps`, and reuse for follow-ups**
   - Pass the `[subagent-hub]` `chat_id` injected by plugin hooks (e.g., `"9ad71c88b3fd"`) consistently to `spawn_subagent`, `list_subagents`, and `open_subagent_panel({ chat_id })` so every conversation stays isolated and labeled cleanly in the right-hand panel.
   - Call `open_subagent_panel({ chat_id })` when starting subagent work so the user can monitor live progress in the right-hand `aux_pane`.
   - When carrying out a multi-step task with the live step checklist (`update_steps`), include each `subagent-hub` delegation as an explicit step (e.g., `"Review changes with carbon-high"`): mark it `in_progress` when calling `spawn_subagent` / `continue_subagent`, and mark it `done` (or `failed`) once the worker finishes.
   - Workers and their `conversation_id`s are persisted across restarts. When following up with an existing subagent, call `continue_subagent(worker_id, prompt)` instead of spawning a cold duplicate worker.

4. **Keep polling, waiting, and context lean**
   - `spawn_subagent` and `continue_subagent` are asynchronous and return immediately with `worker_id`.
   - When waiting for multiple parallel workers, prefer `wait_for_subagents(worker_ids, mode: "all" | "any", wait_seconds: 25)` over serial loops; for a single worker, use `get_subagent_result(worker_id, wait_seconds: 25)`.
   - Keep `include_raw_logs: false` and `include_activity: false` (defaults) during normal orchestration to conserve context tokens; only set `include_raw_logs: true` when diagnosing a specific failure.

5. **Report failures, findings, and report links verbatim**
   - When summarizing subagent outcomes to the user, faithfully pass through failure statuses (`failed`, `stopped`), non-zero exit codes, signals, headless `denied_actions`, and raw error/audit findings.
   - Never hide errors, downgrade failures to successes, or smooth over issues reported by a subagent. When `report_path` is returned, include a clickable `[report.md](file://...)` link if helpful for long reports.
