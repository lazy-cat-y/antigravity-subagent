import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ALLOWED_EFFORTS } from './backend/agy-adapter.js';
import { normalizeChatId } from './chat-registry.js';
import { normalizeCwdPath } from './path-resolver.js';
import type { EffortLevel, WorkerDetail, WorkerSummary } from './types.js';
import {
  MAX_TURN_TIMEOUT_SECONDS,
  type WorkerManager,
} from './worker-manager.js';

export const PANEL_RESOURCE_URI = 'ui://subagent-hub/panel.html';
export const SERVER_VERSION = '0.8.2';

function escapeHtmlText(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export const AUX_PANE_META = {
  ui: {
    resourceUri: PANEL_RESOURCE_URI,
    visibility: ['model', 'app'] as ('model' | 'app')[],
  },
  'com.google.antigravity/ui': {
    entrypoints: [
      {
        type: 'aux_pane',
        title: 'Subagent Hub',
      },
    ],
  },
};

export interface CreateServerOptions {
  manager: WorkerManager;
  appHtmlPath?: string;
}

function defaultAppHtmlPath(): string {
  if (process.env.SUBAGENT_HUB_APP_HTML) {
    return process.env.SUBAGENT_HUB_APP_HTML;
  }
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  return path.join(currentDir, 'app.html');
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return mins > 0 ? `${mins}m ${secs}s` : `${secs}s`;
}

function formatSummaryLine(w: WorkerSummary): string {
  const modelPart = w.model ? `${w.model}${w.effort ? `/${w.effort}` : ''}` : 'default';
  const exitPart = w.exit_code !== null ? ` exit=${w.exit_code}` : '';
  const turnPart = w.turn_count > 1 ? ` turn=${w.turn_count}` : '';
  const chatPart = w.chat_id
    ? ` chat=${w.chat_name ? `${w.chat_name} (${w.chat_id})` : w.chat_id}`
    : '';
  const convPart = w.conversation_id ? ` conv=${w.conversation_id}` : '';
  return `- ${w.worker_id} | ${w.name}${turnPart}${chatPart} | ${w.status}${exitPart} | ${modelPart} | ${w.permission_mode} | ${formatDuration(w.elapsed_ms)}${convPart} | ${w.current_action}`;
}

function formatWorkerDetailText(detail: WorkerDetail, includeRawLogs: boolean): string {
  const chatLabel = detail.chat_id
    ? detail.chat_name
      ? `${detail.chat_name} (${detail.chat_id})`
      : detail.chat_id
    : null;
  const lines: string[] = [
    `Worker: ${detail.worker_id} (${detail.name}) | Turn: ${detail.turn_count}${chatLabel ? ` | Chat: ${chatLabel}` : ''}`,
    `Status: ${detail.status} | Exit code: ${detail.exit_code ?? 'running'} | Signal: ${detail.signal ?? 'none'} | Elapsed: ${formatDuration(detail.elapsed_ms)}`,
    `Backend: ${detail.backend} | Model: ${detail.model ?? 'default'}${detail.effort ? ` (effort=${detail.effort})` : ''} | Permission: ${detail.permission_mode}`,
    `CWD: ${detail.cwd}`,
    `Current action: ${detail.current_action}`,
  ];

  if (detail.conversation_id) {
    lines.push(`Conversation ID: ${detail.conversation_id}`);
  }
  if (detail.report_path) {
    lines.push(`Report (.md): ${detail.report_path}`);
  }
  if (detail.error) {
    lines.push(`Error: ${detail.error}`);
  }
  if (detail.denied_actions.length > 0) {
    const denied = detail.denied_actions
      .map((d) => d.display_name || d.action)
      .join(', ');
    lines.push(`Denied actions (headless policy): ${denied}`);
  }

  lines.push('', '--- Final Response ---');
  lines.push(detail.final_response ? detail.final_response.trimEnd() : '(no response text)');

  if (!includeRawLogs && detail.error_tail_logs && detail.error_tail_logs.length > 0) {
    lines.push('', `--- Last ${detail.error_tail_logs.length} Log Lines (failure/denial tail) ---`);
    for (const entry of detail.error_tail_logs) {
      lines.push(`[${entry.stream}] ${entry.text}`);
    }
  }

  if (includeRawLogs && detail.raw_logs) {
    lines.push(
      '',
      `--- Raw Logs (${detail.raw_logs.length} returned / ${detail.total_log_lines} total, ${detail.dropped_log_lines} dropped) ---`,
    );
    for (const entry of detail.raw_logs) {
      lines.push(`${entry.seq} [${entry.stream}] ${entry.text}`);
    }
  }

  return lines.join('\n');
}

export function createSubagentHubServer(options: CreateServerOptions): McpServer {
  const { manager } = options;
  const appHtmlPath = options.appHtmlPath ?? defaultAppHtmlPath();
  let cachedHtml: string | null = null;

  const server = new McpServer(
    {
      name: 'subagent-hub',
      version: SERVER_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  registerAppResource(
    server,
    'Subagent Hub Monitor Panel',
    PANEL_RESOURCE_URI,
    {
      description: 'Live side-pane monitor for external agy subagents.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
          permissions: {
            clipboardWrite: {},
          },
        },
      },
    },
    async () => {
      let html: string;
      const bypassCache = Boolean(process.env.SUBAGENT_HUB_APP_HTML);
      if (!bypassCache && cachedHtml !== null) {
        html = cachedHtml;
      } else {
        try {
          html = await fs.readFile(appHtmlPath, 'utf8');
          if (!bypassCache) {
            cachedHtml = html;
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          html = `<!doctype html><html><body style="font-family:system-ui,sans-serif;padding:16px"><h3>Subagent Hub UI bundle missing</h3><p>Expected <code>${escapeHtmlText(appHtmlPath)}</code>. Run <code>npm run build</code> and reinstall the plugin.</p><pre>${escapeHtmlText(msg)}</pre></body></html>`;
        }
      }

      return {
        contents: [
          {
            uri: PANEL_RESOURCE_URI,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
                permissions: {
                  clipboardWrite: {},
                },
              },
            },
          },
        ],
      };
    },
  );

  // 1. list_available_models
  server.registerTool(
    'list_available_models',
    {
      title: 'List Available Models',
      description:
        'Dynamically runs `agy models` (with a 3-minute in-memory TTL cache; pass `refresh: true` to force refresh) and returns real available model IDs and display names.',
      inputSchema: {
        refresh: z
          .boolean()
          .optional()
          .describe('Set true to bypass the in-memory model list cache and re-run `agy models`.'),
      },
    },
    async (args) => {
      try {
        const models = await manager.listAvailableModels({ refresh: Boolean(args.refresh) });
        const text = models.map((m) => `${m.id} — ${m.display_name}`).join('\n');
        return {
          content: [{ type: 'text', text }],
          structuredContent: {
            kind: 'models',
            backend: manager.backendName,
            models,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to list available models: ${message}` }],
          structuredContent: {
            kind: 'models_error',
            backend: manager.backendName,
            error: message,
            models: [],
          },
        };
      }
    },
  );

  // 2. spawn_subagent (headless async dispatch; monitored in the right-hand aux_pane via open_subagent_panel)
  server.registerTool(
    'spawn_subagent',
    {
      title: 'Spawn Subagent',
      description:
        'Asynchronously spawns a local `agy` CLI subagent worker and returns immediately with worker_id and initial status. Defaults to `permission_mode: "read-only"`. Pass the conversation `chat_id` (injected by plugin hooks; falls back to the active chat automatically if omitted) so all workers in this conversation stay grouped cleanly in the right-hand Subagent Hub panel.',
      inputSchema: {
        name: z
          .string()
          .min(1)
          .describe('Role label for the subagent (e.g., "diff-auditor", "spec-tester", "coder").'),
        model: z
          .string()
          .optional()
          .describe('Exact `agy` model ID from list_available_models (optional; defaults to local agy default model).'),
        effort: z
          .enum(ALLOWED_EFFORTS as [string, ...string[]])
          .optional()
          .describe('Optional reasoning effort level supported by `agy --effort` (none|low|medium|high|xhigh|max).'),
        permission_mode: z
          .enum(['read-only', 'workspace-write'])
          .optional()
          .describe('Execution permission mode: "read-only" (default; `--mode plan --sandbox` + deny writes/commands/mcp) or "workspace-write" (`--mode accept-edits --sandbox`).'),
        cwd: z
          .string()
          .min(1)
          .describe('Existing absolute working directory path for the subagent.'),
        prompt: z
          .string()
          .min(1)
          .describe('Full task prompt delivered via UTF-8 stdin stream-json.'),
        conversation_id: z
          .string()
          .optional()
          .describe('Optional existing agy conversation_id to resume (`--conversation <id>`).'),
        chat_id: z
          .string()
          .optional()
          .describe('Optional Antigravity chat_id (injected by plugin hooks; falls back to the active chat automatically if omitted).'),
        chat_name: z
          .string()
          .optional()
          .describe('Optional human-readable display name for this chat (normally resolved automatically from Antigravity).'),
        timeout_seconds: z
          .number()
          .min(0)
          .max(MAX_TURN_TIMEOUT_SECONDS)
          .optional()
          .describe(`Optional per-turn timeout in seconds (0 = unlimited, default 900, max ${MAX_TURN_TIMEOUT_SECONDS}).`),
      },
    },
    async (args) => {
      try {
        const spawned = await manager.spawnSubagent({
          name: args.name,
          model: args.model,
          effort: args.effort as EffortLevel | undefined,
          permission_mode: args.permission_mode,
          cwd: args.cwd,
          prompt: args.prompt,
          conversation_id: args.conversation_id,
          chat_id: args.chat_id,
          chat_name: args.chat_name,
          timeout_seconds: args.timeout_seconds,
        });
        const snapshot = manager.listSubagents();

        return {
          content: [
            {
              type: 'text',
              text: [
                `Spawned subagent ${spawned.worker_id} (${spawned.name})${spawned.chat_id ? ` [chat=${spawned.chat_name ? `${spawned.chat_name} (${spawned.chat_id})` : spawned.chat_id}]` : ''}`,
                `Status: ${spawned.status} | Model: ${spawned.model ?? 'default'}${spawned.effort ? ` (${spawned.effort})` : ''} | Mode: ${spawned.permission_mode}`,
                `CWD: ${spawned.cwd}`,
                ...(spawned.conversation_id ? [`Conversation ID: ${spawned.conversation_id}`] : []),
                `Command: ${spawned.command_preview}`,
                'Call open_subagent_panel to monitor live progress in the right-hand pane, or use get_subagent_result(worker_id, wait_seconds) / wait_for_subagents(worker_ids) to wait for completion.',
              ].join('\n'),
            },
          ],
          structuredContent: {
            kind: 'snapshot',
            spawned,
            ...snapshot,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const snapshot = manager.listSubagents();
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to spawn subagent: ${message}` }],
          structuredContent: {
            kind: 'error',
            error: message,
            ...snapshot,
          },
        };
      }
    },
  );

  // 3. continue_subagent (resumes existing subagent conversation; callable by main agent and right-hand aux_pane composer)
  server.registerTool(
    'continue_subagent',
    {
      title: 'Continue Subagent',
      description:
        'Resumes an existing subagent conversation on demand using `agy --conversation <id>`, preserving prior context and turn history even across restarts. Pass `worker_id` or a raw `conversation_id`, plus the follow-up `prompt`.',
      inputSchema: {
        worker_id: z
          .string()
          .optional()
          .describe('Existing worker_id to continue in-place (inherits its conversation_id, cwd, model, effort, chat_id, and permission_mode unless overridden).'),
        conversation_id: z
          .string()
          .optional()
          .describe('Existing agy conversation_id to resume directly (requires cwd if not already tracked in list_subagents).'),
        prompt: z
          .string()
          .min(1)
          .describe('Follow-up prompt for the next turn.'),
        name: z.string().optional().describe('Optional updated role label.'),
        model: z.string().optional().describe('Optional model ID override for this turn.'),
        effort: z
          .enum(ALLOWED_EFFORTS as [string, ...string[]])
          .optional()
          .describe('Optional reasoning effort override for this turn.'),
        permission_mode: z
          .enum(['read-only', 'workspace-write'])
          .optional()
          .describe('Optional permission_mode override for this turn.'),
        cwd: z
          .string()
          .optional()
          .describe('Optional working directory override (required only when resuming an untracked conversation_id).'),
        chat_id: z.string().optional().describe('Optional chat_id override.'),
        timeout_seconds: z
          .number()
          .min(0)
          .max(MAX_TURN_TIMEOUT_SECONDS)
          .optional()
          .describe(`Optional per-turn timeout in seconds (0 = unlimited, default 900, max ${MAX_TURN_TIMEOUT_SECONDS}).`),
      },
    },
    async (args) => {
      try {
        const resumed = await manager.continueSubagent({
          worker_id: args.worker_id,
          conversation_id: args.conversation_id,
          prompt: args.prompt,
          name: args.name,
          model: args.model,
          effort: args.effort as EffortLevel | undefined,
          permission_mode: args.permission_mode,
          cwd: args.cwd,
          chat_id: args.chat_id,
          timeout_seconds: args.timeout_seconds,
        });
        const snapshot = manager.listSubagents();

        return {
          content: [
            {
              type: 'text',
              text: [
                `Resumed subagent ${resumed.worker_id} (${resumed.name}) — Turn #${resumed.turn_count}`,
                `Status: ${resumed.status} | Conversation ID: ${resumed.conversation_id ?? 'unknown'} | Model: ${resumed.model ?? 'default'} | Mode: ${resumed.permission_mode}`,
                `CWD: ${resumed.cwd}`,
                `Command: ${resumed.command_preview}`,
                'Use get_subagent_result(worker_id, wait_seconds) to wait for this turn to complete.',
              ].join('\n'),
            },
          ],
          structuredContent: {
            kind: 'snapshot',
            spawned: resumed,
            ...snapshot,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const snapshot = manager.listSubagents();
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to continue subagent: ${message}` }],
          structuredContent: {
            kind: 'error',
            error: message,
            ...snapshot,
          },
        };
      }
    },
  );

  // 4. list_subagents
  server.registerTool(
    'list_subagents',
    {
      title: 'List Subagents',
      description:
        'Lists running and persisted/recent subagents with live elapsed time, turn count, chat_id/chat_name, resumable conversation_id, report_path, deterministic current_action, and exit code. Supports optional `status_filter`, `chat_id`, `cwd`, and `if_changed_since` revision short-circuiting.',
      inputSchema: {
        status_filter: z
          .enum(['all', 'running', 'completed', 'failed', 'stopped'])
          .optional()
          .describe('Optional status filter (defaults to "all").'),
        chat_id: z
          .string()
          .optional()
          .describe('Optional chat_id filter to list only workers belonging to a specific conversation.'),
        cwd: z
          .string()
          .optional()
          .describe('Optional working directory filter.'),
        if_changed_since: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Optional monotonic snapshot revision; when unchanged, returns `{ unchanged: true, revision }` with minimal overhead.'),
      },
    },
    async (args) => {
      try {
        await manager.reconcileRemoteRunningWorkers();
        await manager.syncChatRegistry({ refreshApi: true });
        const filter = args.status_filter ?? 'all';
        const snapshot = manager.listSubagents({
          statusFilter: filter,
          chatId: args.chat_id,
          cwd: args.cwd,
          ifChangedSince: args.if_changed_since,
        });

        if (snapshot.unchanged) {
          return {
            content: [{ type: 'text', text: `Unchanged (revision=${snapshot.revision}).` }],
            structuredContent: {
              kind: 'snapshot',
              unchanged: true,
              revision: snapshot.revision,
              active_chat_id: snapshot.active_chat_id,
            },
          };
        }

        const header = `Subagents: ${snapshot.counts.running} running, ${snapshot.counts.completed} completed, ${snapshot.counts.failed} failed, ${snapshot.counts.stopped} stopped (total ${snapshot.counts.total})`;
        const body =
          snapshot.workers.length > 0
            ? snapshot.workers.map(formatSummaryLine).join('\n')
            : '(no subagents recorded)';

        return {
          content: [{ type: 'text', text: `${header}\n${body}` }],
          structuredContent: {
            kind: 'snapshot',
            status_filter: filter,
            filter_chat_id: normalizeChatId(args.chat_id),
            active_cwd: args.cwd?.trim() ? normalizeCwdPath(args.cwd) : null,
            ...snapshot,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to list subagents: ${message}` }],
          structuredContent: { kind: 'error', error: message },
        };
      }
    },
  );

  // 5. get_subagent_result
  server.registerTool(
    'get_subagent_result',
    {
      title: 'Get Subagent Result',
      description:
        'Retrieves status, final response, turns history, and report_path for a single subagent. Supports optional 0–25s long-polling (`wait_seconds`). By default (`include_raw_logs: false`, `include_activity: false`), returns only final response, metadata, and (on failure/denial) last 30 log lines to conserve tokens. Supports incremental cursors `after_seq` and `after_activity_seq` for live UI updates.',
      inputSchema: {
        worker_id: z.string().min(1).describe('Target subagent worker_id returned by spawn_subagent or continue_subagent.'),
        wait_seconds: z
          .number()
          .min(0)
          .max(25)
          .optional()
          .describe('Optional long-poll wait duration in seconds (0–25). Returns immediately if worker finishes early.'),
        include_raw_logs: z
          .boolean()
          .optional()
          .default(false)
          .describe('When false (default), omits the 500-line raw log buffer (only includes last 30 lines on failure).'),
        after_seq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Optional monotonic log sequence cursor when include_raw_logs is true; returns only log entries with seq > after_seq.'),
        include_activity: z
          .boolean()
          .optional()
          .default(false)
          .describe('When true, includes clean structured Activity timeline events (used by the side panel UI).'),
        after_activity_seq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Optional monotonic activity cursor when include_activity is true; returns only events with seq > after_activity_seq.'),
      },
    },
    async (args) => {
      try {
        const includeRaw = Boolean(args.include_raw_logs);
        const detail = await manager.getSubagentResult({
          worker_id: args.worker_id,
          wait_seconds: args.wait_seconds,
          include_raw_logs: includeRaw,
          after_seq: args.after_seq,
          include_activity: Boolean(args.include_activity),
          after_activity_seq: args.after_activity_seq,
        });

        return {
          content: [{ type: 'text', text: formatWorkerDetailText(detail, includeRaw) }],
          structuredContent: {
            kind: 'detail',
            ...(detail as unknown as Record<string, unknown>),
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to get subagent result: ${message}` }],
          structuredContent: { kind: 'detail_error', error: message },
        };
      }
    },
  );

  // 6. wait_for_subagents
  server.registerTool(
    'wait_for_subagents',
    {
      title: 'Wait For Subagents',
      description:
        'Waits concurrently for multiple subagents (mode "all" or "any", up to 25s long-poll) and returns immediately once the wait condition is satisfied.',
      inputSchema: {
        worker_ids: z
          .array(z.string().min(1))
          .min(1)
          .describe('List of worker_ids to wait on concurrently.'),
        mode: z
          .enum(['all', 'any'])
          .optional()
          .default('all')
          .describe('"all" waits until all target workers finish; "any" wakes as soon as the first one finishes.'),
        wait_seconds: z
          .number()
          .min(0)
          .max(25)
          .optional()
          .default(25)
          .describe('Maximum wait duration in seconds (0–25).'),
      },
    },
    async (args) => {
      try {
        const result = await manager.waitForSubagents({
          worker_ids: args.worker_ids,
          mode: args.mode,
          wait_seconds: args.wait_seconds,
        });
        const lines = [
          `Wait (${result.mode}) ${result.timed_out ? 'timed out' : 'settled'}: ${result.completed_ids.length} finished, ${result.running_ids.length} still running.`,
          ...result.workers.map(formatSummaryLine),
        ];
        return {
          content: [{ type: 'text', text: lines.join('\n') }],
          structuredContent: {
            kind: 'wait_result',
            ...result,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to wait for subagents: ${message}` }],
          structuredContent: { kind: 'error', error: message },
        };
      }
    },
  );

  // 7. stop_subagent
  server.registerTool(
    'stop_subagent',
    {
      title: 'Stop Subagent',
      description:
        'Terminates a running subagent and its entire process tree (System32\\taskkill.exe /T /F on Windows; process-group -pid SIGTERM -> SIGKILL on macOS).',
      inputSchema: {
        worker_id: z.string().min(1).describe('Target subagent worker_id to stop.'),
      },
    },
    async (args) => {
      try {
        const stopped = await manager.stopSubagent(args.worker_id);
        const snapshot = manager.listSubagents();
        return {
          content: [
            {
              type: 'text',
              text: `Stopped subagent ${stopped.worker_id} (${stopped.name}) — status=${stopped.status}, exit_code=${stopped.exit_code ?? 'null'}, signal=${stopped.signal ?? 'none'}.`,
            },
          ],
          structuredContent: {
            kind: 'snapshot',
            stopped,
            ...snapshot,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to stop subagent: ${message}` }],
          structuredContent: { kind: 'error', error: message },
        };
      }
    },
  );

  // 8. remove_subagent
  server.registerTool(
    'remove_subagent',
    {
      title: 'Remove Subagent',
      description:
        'Removes a single completed, failed, or stopped subagent record along with its persisted Markdown report file. Refuses to remove a running worker.',
      inputSchema: {
        worker_id: z.string().min(1).describe('Target non-running worker_id to delete.'),
      },
    },
    async (args) => {
      try {
        const removed = await manager.removeSubagent(args.worker_id);
        const snapshot = manager.listSubagents();
        return {
          content: [
            {
              type: 'text',
              text: `Removed subagent ${removed.removed_id} and deleted its report file; ${removed.remaining_count} worker(s) remaining.`,
            },
          ],
          structuredContent: {
            kind: 'snapshot',
            ...removed,
            ...snapshot,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to remove subagent: ${message}` }],
          structuredContent: { kind: 'error', error: message },
        };
      }
    },
  );

  // 9. clear_finished_subagents
  server.registerTool(
    'clear_finished_subagents',
    {
      title: 'Clear Finished Subagents',
      description:
        'Clears completed, failed, and stopped subagent records (optionally restricted to one `chat_id`, `cwd`, or explicit `worker_ids`) along with their persisted Markdown report files while keeping running workers intact.',
      inputSchema: {
        chat_id: z
          .string()
          .optional()
          .describe('Optional chat_id filter; when set, clears finished workers only within that conversation.'),
        cwd: z
          .string()
          .optional()
          .describe('Optional working directory filter; when set, clears finished workers only within that workspace.'),
        worker_ids: z
          .array(z.string().min(1))
          .optional()
          .describe('Optional explicit list of worker_ids to clear (still skips any running worker).'),
      },
    },
    async (args) => {
      try {
        const result = manager.clearFinishedSubagents({
          chatId: args.chat_id,
          cwd: args.cwd,
          workerIds: args.worker_ids,
        });
        const snapshot = manager.listSubagents();
        const filterNote = [
          args.chat_id ? `chat "${args.chat_id}"` : '',
          args.cwd ? `cwd "${args.cwd}"` : '',
        ]
          .filter(Boolean)
          .join(', ');
        return {
          content: [
            {
              type: 'text',
              text: `Cleared ${result.removed_count} finished subagent(s)${filterNote ? ` in ${filterNote}` : ''}; ${result.remaining_count} worker(s) remaining.`,
            },
          ],
          structuredContent: {
            kind: 'snapshot',
            ...result,
            ...snapshot,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to clear finished subagents: ${message}` }],
          structuredContent: { kind: 'error', error: message },
        };
      }
    },
  );

  // 10. open_subagent_panel (sole aux_pane entrypoint)
  registerAppTool(
    server,
    'open_subagent_panel',
    {
      title: 'Subagent Hub',
      description:
        'Opens or focuses the Subagent Hub right-hand aux_pane monitor panel without launching any new subagent. Defaults to the current active conversation (`chat_id`).',
      inputSchema: {
        chat_id: z
          .string()
          .optional()
          .describe('Optional Antigravity chat_id to focus in the right-hand panel (defaults to the current active chat).'),
        cwd: z
          .string()
          .optional()
          .describe('Optional working directory to pre-select in this panel instance.'),
      },
      _meta: AUX_PANE_META,
    },
    async (args) => {
      try {
        await manager.reconcileRemoteRunningWorkers();
        await manager.syncChatRegistry({ refreshApi: true });
        if (args.cwd !== undefined && !args.cwd.trim()) {
          throw new Error('Invalid cwd parameter: expected a non-empty directory path.');
        }
        const normalizedCwd = args.cwd?.trim() ? normalizeCwdPath(args.cwd) : null;
        const touchedChatId =
          args.chat_id !== undefined
            ? await manager.touchActiveChat(args.chat_id, normalizedCwd)
            : null;
        const snapshot = manager.listSubagents();
        // When the caller explicitly requests a `cwd` workspace view without `chat_id`,
        // leave `initial_chat_id` null so active_chat_id never overrides the requested workspace (P2-1).
        const initialChatId = touchedChatId ?? (normalizedCwd ? null : snapshot.active_chat_id);
        return {
          content: [
            {
              type: 'text',
              text: `Subagent Hub panel ready (${snapshot.counts.running} running, ${snapshot.counts.completed} completed, ${snapshot.counts.failed} failed, ${snapshot.counts.stopped} stopped)${initialChatId ? ` [chat=${initialChatId}]` : ''}${normalizedCwd ? ` [cwd=${normalizedCwd}]` : ''}.`,
            },
          ],
          structuredContent: {
            kind: 'snapshot',
            mode: 'panel',
            initial_chat_id: initialChatId,
            initial_cwd: normalizedCwd,
            ...snapshot,
          },
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: `Failed to open Subagent Hub panel: ${message}` }],
          structuredContent: { kind: 'error', error: message },
        };
      }
    },
  );

  return server;
}
