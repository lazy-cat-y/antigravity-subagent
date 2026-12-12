import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import type { BackendAdapter, BackendProcessHandle, ListModelsOptions } from './backend/types.js';
import {
  type ChatRegistry,
  getChatEntry,
  normalizeChatId,
  normalizeChatName,
} from './chat-registry.js';
import {
  getEnvCaseInsensitive,
  normalizeCwdCompareKey,
  normalizeCwdPath,
} from './path-resolver.js';
import {
  isLikelyOwnerServerProcess,
  isLikelySubagentProcess,
  terminateProcessTree,
} from './process-tree.js';
import { redactSecrets } from './redact.js';
import { ReportWriter } from './report-writer.js';
import { BoundedLogBuffer, DEFAULT_LOG_CAPACITY } from './ring-buffer.js';
import {
  MAX_PERSISTED_ACTIVITY_PER_WORKER,
  MAX_PERSISTED_LOGS_PER_WORKER,
  MAX_PERSISTED_WORKERS,
  type PersistedWorkerRecord,
  type WorkerStore,
} from './store.js';
import { AgyStreamParser, LineSplitter, truncateAction } from './stream-parser.js';
import type {
  ChatInfo,
  ContinueSubagentParams,
  EffortLevel,
  ModelInfo,
  PanelCounts,
  PermissionMode,
  SpawnSubagentParams,
  TokenUsage,
  TurnRecord,
  WorkerDetail,
  WorkerPhase,
  WorkerStatus,
  WorkerSummary,
} from './types.js';

export const ERROR_TAIL_LINE_COUNT = 30;
export const MAX_WAIT_SECONDS = 25;
export const DEFAULT_EXIT_CLOSE_GRACE_MS = 500;
export const DEFAULT_MAX_SUBAGENT_DEPTH = 1;
export const HARD_CAP_SUBAGENT_DEPTH = 2;
export const DEFAULT_MAX_CONCURRENT_WORKERS = 6;
export const MAX_MEMORY_WORKERS = MAX_PERSISTED_WORKERS;
export const DEFAULT_TURN_TIMEOUT_SECONDS = 900;
export const MAX_TURN_TIMEOUT_SECONDS = 3600;
export const PHASE_PERSIST_THROTTLE_MS = 2500;

interface ManagedWorker {
  workerId: string;
  backend: string;
  name: string;
  chatId: string | null;
  chatName: string | null;
  requestedModel: string | null;
  effort: EffortLevel | null;
  permissionMode: PermissionMode;
  cwd: string;
  status: WorkerStatus;
  pid: number | null;
  ownerPid: number | null;
  startedAtMs: number;
  startedAtIso: string;
  updatedAtIso: string;
  finishedAtMs: number | null;
  finishedAtIso: string | null;
  persistedElapsedMs: number | null;
  exitCode: number | null;
  signal: string | null;
  turnCount: number;
  stepCount: number | null;
  persistedLiveStepCount: number;
  lastPhasePersistMs: number;
  currentPrompt: string;
  turns: TurnRecord[];
  reportPath: string | null;
  commandPreview: string;
  error: string | null;
  stopRequested: boolean;
  stoppingAtIso: string | null;
  timedOut: boolean;
  timeoutTimer: NodeJS.Timeout | null;
  lockedConversationId: string | null;
  handle: BackendProcessHandle | null;
  parser: AgyStreamParser;
  logs: BoundedLogBuffer;
  stdoutSplitter: LineSplitter;
  stderrSplitter: LineSplitter;
  stdoutDecoder: StringDecoder;
  stderrDecoder: StringDecoder;
  donePromise: Promise<void>;
  resolveDone: () => void;
}

export interface WorkerManagerOptions {
  logCapacity?: number;
  store?: WorkerStore;
  reportWriter?: ReportWriter;
  chatRegistry?: ChatRegistry;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  serverPid?: number;
  maxDepth?: number;
  maxConcurrent?: number;
  defaultTimeoutSeconds?: number;
  exitCloseGraceMs?: number;
  isOrphanSubagentProcess?: (pid: number) => boolean;
  isOwnerServerAlive?: (ownerPid: number) => boolean;
  terminateOrphanPid?: (pid: number) => Promise<unknown>;
}

export interface ListSubagentsOptions {
  statusFilter?: WorkerStatus | 'all';
  chatId?: string;
  cwd?: string;
  ifChangedSince?: number;
}

export interface ClearFinishedOptions {
  chatId?: string;
  cwd?: string;
  workerIds?: string[];
}

function buildPromptPreview(prompt: string): string {
  return truncateAction(prompt, 160);
}

function accumulateTokenUsage(turns: TurnRecord[], liveUsage: TokenUsage | null): TokenUsage | null {
  let hasAny = false;
  let input = 0;
  let output = 0;
  let thinking = 0;
  let cacheRead = 0;
  let total = 0;
  let hasThinking = false;
  let hasCacheRead = false;

  const add = (u: TokenUsage | null | undefined) => {
    if (!u) return;
    hasAny = true;
    if (typeof u.input_tokens === 'number') input += u.input_tokens;
    if (typeof u.output_tokens === 'number') output += u.output_tokens;
    if (typeof u.thinking_tokens === 'number') {
      thinking += u.thinking_tokens;
      hasThinking = true;
    }
    if (typeof u.cache_read_tokens === 'number') {
      cacheRead += u.cache_read_tokens;
      hasCacheRead = true;
    }
    if (typeof u.total_tokens === 'number') {
      total += u.total_tokens;
    } else {
      total += (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
    }
  };

  for (const t of turns) {
    if (t.status === 'running') {
      add(liveUsage);
    } else {
      add(t.usage);
    }
  }
  if (!hasAny && liveUsage) {
    add(liveUsage);
  }
  if (!hasAny) {
    return null;
  }
  return {
    input_tokens: input,
    output_tokens: output,
    ...(hasThinking ? { thinking_tokens: thinking } : {}),
    ...(hasCacheRead ? { cache_read_tokens: cacheRead } : {}),
    total_tokens: total,
  };
}

export class WorkerManager {
  private readonly adapter: BackendAdapter;
  private readonly logCapacity: number;
  private readonly store?: WorkerStore;
  private readonly reportWriter?: ReportWriter;
  private readonly chatRegistry?: ChatRegistry;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly serverPid: number;
  private readonly maxDepth: number;
  private readonly maxConcurrent: number;
  private readonly defaultTimeoutSeconds: number;
  private readonly exitCloseGraceMs: number;
  private readonly isOrphanSubagentProcess: (pid: number) => boolean;
  private readonly isOwnerServerAlive: (ownerPid: number) => boolean;
  private readonly terminateOrphanPid: (pid: number) => Promise<unknown>;
  private readonly workers = new Map<string, ManagedWorker>();

  // Synchronous locks acquired BEFORE any `await` to eliminate TOCTOU spawn/continue races.
  private readonly inFlightWorkers = new Set<string>();
  private readonly activeConversations = new Set<string>();
  private readonly pendingSpawns = new Set<Promise<void>>();
  private inFlightSpawns = 0;
  private shuttingDown = false;
  private stateRevision = 1;
  private lastSyncedChatRevision = -1;
  private lastRemoteReconcileMs = 0;

  constructor(adapter: BackendAdapter, options: WorkerManagerOptions = {}) {
    this.adapter = adapter;
    this.logCapacity = options.logCapacity ?? DEFAULT_LOG_CAPACITY;
    this.store = options.store;
    this.reportWriter = options.reportWriter;
    this.chatRegistry = options.chatRegistry;
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.serverPid = options.serverPid ?? process.pid;

    const envMaxDepth = Number.parseInt(
      getEnvCaseInsensitive(this.env, 'SUBAGENT_HUB_MAX_DEPTH') ?? '',
      10,
    );
    const configuredDepth =
      options.maxDepth ??
      (Number.isFinite(envMaxDepth) ? envMaxDepth : DEFAULT_MAX_SUBAGENT_DEPTH);
    this.maxDepth = Math.max(1, Math.min(HARD_CAP_SUBAGENT_DEPTH, configuredDepth));

    const envMaxConcurrent = Number.parseInt(
      getEnvCaseInsensitive(this.env, 'SUBAGENT_HUB_MAX_CONCURRENT') ?? '',
      10,
    );
    const configuredConcurrent =
      options.maxConcurrent ??
      (Number.isFinite(envMaxConcurrent) ? envMaxConcurrent : DEFAULT_MAX_CONCURRENT_WORKERS);
    this.maxConcurrent = Math.max(1, Math.min(20, configuredConcurrent));

    this.defaultTimeoutSeconds = options.defaultTimeoutSeconds ?? DEFAULT_TURN_TIMEOUT_SECONDS;
    this.exitCloseGraceMs = options.exitCloseGraceMs ?? DEFAULT_EXIT_CLOSE_GRACE_MS;
    this.isOrphanSubagentProcess =
      options.isOrphanSubagentProcess ??
      ((pid) => isLikelySubagentProcess(pid, { platform: this.platform, env: this.env }));
    this.isOwnerServerAlive =
      options.isOwnerServerAlive ??
      ((ownerPid) =>
        isLikelyOwnerServerProcess(ownerPid, {
          platform: this.platform,
          env: this.env,
          selfPid: this.serverPid,
        }));
    this.terminateOrphanPid =
      options.terminateOrphanPid ??
      ((pid) => terminateProcessTree(pid, { platform: this.platform, env: this.env }));
  }

  public get backendName(): string {
    return this.adapter.name;
  }

  public get revision(): number {
    return this.stateRevision;
  }

  public getActiveWorkerIds(): Set<string> {
    return new Set(this.workers.keys());
  }

  public async syncChatRegistry(options?: { refreshApi?: boolean }): Promise<void> {
    if (!this.chatRegistry) {
      return;
    }
    await this.chatRegistry.readFresh();
    if (options?.refreshApi) {
      await this.chatRegistry.refreshActiveTitleFromApi().catch(() => false);
    }
    if (this.chatRegistry.revision !== this.lastSyncedChatRevision) {
      this.lastSyncedChatRevision = this.chatRegistry.revision;
      this.bumpRevision();
    }
  }

  public async touchActiveChat(
    rawChatId: string,
    cwd?: string | null,
    chatName?: string | null,
  ): Promise<string | null> {
    const chatId = normalizeChatId(rawChatId);
    if (!chatId) {
      throw new Error(
        `Invalid chat_id "${rawChatId}". Expected a valid chat_id (e.g., "9ad71c88b3fd"), not a display title or blank string.`,
      );
    }
    if (this.chatRegistry) {
      await this.chatRegistry
        .upsert({
          chatId,
          cwd: cwd ?? null,
          chatName: chatName ?? null,
          nameSource: chatName ? 'custom' : null,
          markActive: true,
        })
        .catch(() => {});
      this.lastSyncedChatRevision = this.chatRegistry.revision;
      this.bumpRevision();
    }
    return chatId;
  }

  private resolveChatName(chatId: string | null, fallbackName: string | null): string | null {
    if (chatId && this.chatRegistry) {
      const entry = getChatEntry(this.chatRegistry.getCached().chats, chatId);
      if (entry?.chat_name) {
        return entry.chat_name;
      }
    }
    return fallbackName;
  }

  private async resolveFallbackActiveChatId(resolvedCwd: string): Promise<string | null> {
    if (!this.chatRegistry) {
      return null;
    }
    const { data } = await this.chatRegistry.readFresh();
    const resolvedKey = normalizeCwdCompareKey(resolvedCwd, this.platform);
    const activeId = data.active_chat_id;
    const activeEntry = getChatEntry(data.chats, activeId);
    const updatedMs = data.active_updated_at ? Date.parse(data.active_updated_at) : 0;
    const isFresh = Number.isFinite(updatedMs) && Date.now() - updatedMs <= 30 * 60_000;

    if (activeId && activeEntry) {
      if (activeEntry.cwd) {
        if (normalizeCwdCompareKey(activeEntry.cwd, this.platform) === resolvedKey) {
          return activeId;
        }
        // Active chat belongs to a different workspace: never cross-bind to it.
        // Fall through to find the most recently updated chat in `resolvedCwd`.
      } else if (isFresh) {
        return activeId;
      }
    } else if (activeId && isFresh) {
      return activeId;
    }

    let bestChatId: string | null = null;
    let bestUpdatedMs = -1;
    for (const entry of Object.values(data.chats)) {
      if (!entry.cwd) continue;
      if (normalizeCwdCompareKey(entry.cwd, this.platform) !== resolvedKey) continue;
      const entryMs = Date.parse(entry.updated_at);
      const ts = Number.isFinite(entryMs) ? entryMs : 0;
      if (ts > bestUpdatedMs) {
        bestUpdatedMs = ts;
        bestChatId = entry.chat_id;
      }
    }
    return bestChatId;
  }

  private bumpRevision(): void {
    this.stateRevision += 1;
  }

  private assertSecurityPolicy(permissionMode: PermissionMode): void {
    const rawDepth = getEnvCaseInsensitive(this.env, 'SUBAGENT_HUB_DEPTH') ?? '0';
    const currentDepth = Number.parseInt(rawDepth, 10);
    if (Number.isFinite(currentDepth) && currentDepth >= this.maxDepth) {
      throw new Error(
        `Recursive subagent spawning blocked (SUBAGENT_HUB_DEPTH=${currentDepth}, max=${this.maxDepth}) to prevent runaway process trees.`,
      );
    }

    const maxPermission = getEnvCaseInsensitive(this.env, 'SUBAGENT_HUB_MAX_PERMISSION');
    if (maxPermission === 'read-only' && permissionMode === 'workspace-write') {
      throw new Error(
        'Permission escalation blocked: a read-only subagent cannot spawn or resume a workspace-write subagent.',
      );
    }
  }

  private assertConcurrencyAvailable(): void {
    let runningCount = 0;
    const runningIds: string[] = [];
    for (const worker of this.workers.values()) {
      // Only count workers actively owned by THIS MCP server process so sibling windows'
      // running records never starve this window's concurrency quota (P1-1).
      if (
        worker.status === 'running' &&
        (worker.ownerPid === null || worker.ownerPid === this.serverPid)
      ) {
        runningCount += 1;
        runningIds.push(worker.workerId);
      }
    }
    if (runningCount + this.inFlightSpawns >= this.maxConcurrent) {
      throw new Error(
        `Maximum concurrent subagents reached (${this.maxConcurrent}). Wait for or stop an active worker (${runningIds.join(', ')}) before spawning another.`,
      );
    }
  }

  private assertModelKnownIfCached(model: string | undefined): void {
    if (!model || !this.adapter.getCachedModels) {
      return;
    }
    const cached = this.adapter.getCachedModels();
    if (!cached || cached.length === 0) {
      return;
    }
    const trimmed = model.trim();
    if (!cached.some((m) => m.id === trimmed)) {
      const suggestions = cached
        .slice(0, 6)
        .map((m) => m.id)
        .join(', ');
      throw new Error(
        `Unknown model "${trimmed}" (verified against cached agy models). Available models include: ${suggestions}. Call list_available_models(refresh=true) to refresh.`,
      );
    }
  }

  private resolveTimeoutSeconds(requested: number | undefined): number {
    if (requested === undefined) {
      return this.defaultTimeoutSeconds;
    }
    if (!Number.isFinite(requested) || requested < 0) {
      throw new Error(`Invalid timeout_seconds "${requested}". Expected 0 (no limit) or 1..${MAX_TURN_TIMEOUT_SECONDS}.`);
    }
    return Math.min(MAX_TURN_TIMEOUT_SECONDS, Math.floor(requested));
  }

  private enforceMemoryCap(): void {
    if (this.workers.size <= MAX_MEMORY_WORKERS) {
      return;
    }
    for (const [id, worker] of this.workers.entries()) {
      if (this.workers.size <= MAX_MEMORY_WORKERS) {
        break;
      }
      if (worker.status !== 'running' && !this.inFlightWorkers.has(id)) {
        this.workers.delete(id);
      }
    }
  }

  public async loadPersistedWorkers(): Promise<number> {
    if (!this.store) {
      return 0;
    }

    const records = await this.store.load();
    let reconciledRunning = false;

    for (const rec of records) {
      if (this.workers.has(rec.worker_id)) {
        continue;
      }

      const wasRunning = rec.status === 'running';
      const ownedByLiveSibling =
        wasRunning &&
        typeof rec.owner_pid === 'number' &&
        rec.owner_pid > 0 &&
        rec.owner_pid !== this.serverPid &&
        this.isOwnerServerAlive(rec.owner_pid);
      const markInterrupted = wasRunning && !ownedByLiveSibling;

      let cleanedOrphanPid: number | null = null;
      if (markInterrupted) {
        reconciledRunning = true;
        if (typeof rec.pid === 'number' && rec.pid > 0 && this.isOrphanSubagentProcess(rec.pid)) {
          await this.terminateOrphanPid(rec.pid).catch(() => {});
          cleanedOrphanPid = rec.pid;
        }
      }

      const startedAtMs = Number.isFinite(Date.parse(rec.started_at))
        ? Date.parse(rec.started_at)
        : Date.now();
      const nowIso = new Date().toISOString();
      const finishedAtIso = ownedByLiveSibling
        ? null
        : markInterrupted
          ? nowIso
          : rec.finished_at;
      const finishedAtMs = ownedByLiveSibling
        ? null
        : finishedAtIso && Number.isFinite(Date.parse(finishedAtIso))
          ? Date.parse(finishedAtIso)
          : startedAtMs + Math.max(0, rec.elapsed_ms || 0);

      const restoredTurnCount = Math.max(
        1,
        rec.turn_count || (Array.isArray(rec.turns) ? rec.turns.length : 0) || 1,
      );
      const parser = new AgyStreamParser(
        1,
        restoredTurnCount,
        rec.phase_started_at || rec.started_at,
      );
      if (Array.isArray(rec.recent_activity) && rec.recent_activity.length > 0) {
        parser.seedHistoricalActivity(rec.recent_activity);
      }
      if (rec.phase && rec.phase !== 'stopping' && rec.phase !== 'stopped') {
        parser.state.phase = rec.phase;
      } else if (rec.status === 'completed') {
        parser.state.phase = 'completed';
      } else if (rec.status === 'failed') {
        parser.state.phase = 'failed';
      } else if (ownedByLiveSibling) {
        parser.state.phase = 'thinking';
      }
      if (rec.last_tool_summary !== undefined) {
        parser.state.lastToolSummary = rec.last_tool_summary;
      }
      parser.state.conversationId = rec.conversation_id ?? null;
      parser.state.effectiveModel = rec.model ?? null;
      parser.state.finalResponse = rec.final_response ?? '';
      parser.state.usage = rec.usage ? { ...rec.usage } : null;
      parser.state.numTurns = rec.step_count ?? null;
      parser.state.deniedActions = Array.isArray(rec.denied_actions)
        ? rec.denied_actions.slice()
        : [];
      parser.state.currentAction = markInterrupted
        ? 'Interrupted by MCP server restart (conversation resumable)'
        : rec.current_action || (ownedByLiveSibling ? 'Running in another window…' : 'Completed');
      parser.state.resultStatus =
        rec.status === 'completed' ? 'SUCCESS' : rec.status === 'failed' ? 'ERROR' : null;
      parser.state.resultError = markInterrupted
        ? 'MCP server restarted while worker was running'
        : rec.error ?? null;

      const logs = new BoundedLogBuffer(this.logCapacity);
      if (Array.isArray(rec.recent_logs) && rec.recent_logs.length > 0) {
        logs.seedHistorical(rec.recent_logs);
      }
      if (markInterrupted) {
        const msg = cleanedOrphanPid
          ? `Cleaned up surviving orphan process tree (pid=${cleanedOrphanPid}) from prior MCP server run; marked stopped.`
          : 'Worker was running before MCP server restarted; marked stopped. Use continue_subagent to resume if conversation_id is present.';
        logs.push('system', msg, nowIso);
        parser.pushExternalActivity('system', 'error', 'Interrupted by restart', msg, nowIso);
      }

      const restoredTurns: TurnRecord[] = Array.isArray(rec.turns)
        ? rec.turns.map((t) => ({
            ...t,
            status: markInterrupted && t.status === 'running' ? 'stopped' : t.status,
            error:
              markInterrupted && t.status === 'running'
                ? 'MCP server restarted while worker was running'
                : t.error,
          }))
        : [];

      const latestPrompt =
        restoredTurns[restoredTurns.length - 1]?.prompt ?? rec.prompt_preview ?? '';

      const migratedChatId = normalizeChatId(rec.chat_id ?? rec.scope);
      const restoredChatName = normalizeChatName(rec.chat_name);

      const worker: ManagedWorker = {
        workerId: rec.worker_id,
        backend: rec.backend || this.adapter.name,
        name: rec.name || 'subagent',
        chatId: migratedChatId,
        chatName: restoredChatName,
        requestedModel: rec.model ?? null,
        effort: rec.effort ?? null,
        permissionMode: rec.permission_mode === 'workspace-write' ? 'workspace-write' : 'read-only',
        cwd: normalizeCwdPath(rec.cwd, this.platform) || rec.cwd,
        status: markInterrupted ? 'stopped' : rec.status,
        pid: ownedByLiveSibling ? rec.pid ?? null : null,
        ownerPid: ownedByLiveSibling ? rec.owner_pid ?? null : null,
        startedAtMs,
        startedAtIso: rec.started_at,
        updatedAtIso: markInterrupted
          ? nowIso
          : rec.updated_at || finishedAtIso || rec.started_at,
        finishedAtMs,
        finishedAtIso,
        persistedElapsedMs:
          ownedByLiveSibling || markInterrupted ? null : Math.max(0, rec.elapsed_ms || 0),
        exitCode: markInterrupted ? null : rec.exit_code ?? null,
        signal: markInterrupted ? 'SIGTERM' : rec.signal ?? null,
        turnCount: restoredTurnCount,
        stepCount: rec.step_count ?? null,
        persistedLiveStepCount:
          typeof rec.live_step_count === 'number' && Number.isFinite(rec.live_step_count)
            ? Math.max(0, Math.floor(rec.live_step_count))
            : 0,
        lastPhasePersistMs: 0,
        currentPrompt: latestPrompt,
        turns: restoredTurns,
        reportPath: rec.report_path ?? null,
        commandPreview: rec.command_preview || '',
        error: markInterrupted ? 'MCP server restarted while worker was running' : rec.error ?? null,
        stopRequested: markInterrupted,
        stoppingAtIso: null,
        timedOut: false,
        timeoutTimer: null,
        lockedConversationId: null,
        handle: null,
        parser,
        logs,
        stdoutSplitter: new LineSplitter(),
        stderrSplitter: new LineSplitter(),
        stdoutDecoder: new StringDecoder('utf8'),
        stderrDecoder: new StringDecoder('utf8'),
        donePromise: Promise.resolve(),
        resolveDone: () => {},
      };

      this.workers.set(worker.workerId, worker);
    }

    if (records.length > 0) {
      this.bumpRevision();
    }

    if (reconciledRunning) {
      this.schedulePersist();
      await this.flushPersistence();
    }

    return records.length;
  }

  /**
   * Reconciles cross-window running records (`ownerPid !== serverPid`) against on-disk `workers.json`
   * (throttled to 1.5s unless `force` is true) so finished sibling workers converge cleanly instead
   * of staying stuck as ghost `running` rows (P1-1).
   */
  public async reconcileRemoteRunningWorkers(force = false): Promise<void> {
    if (!this.store) {
      return;
    }
    const remoteRunning = Array.from(this.workers.values()).filter(
      (w) => w.status === 'running' && w.ownerPid !== null && w.ownerPid !== this.serverPid,
    );
    if (remoteRunning.length === 0) {
      return;
    }

    const now = Date.now();
    if (!force && now - this.lastRemoteReconcileMs < 1500) {
      return;
    }
    this.lastRemoteReconcileMs = now;

    const diskRecords = await this.store.load();
    const diskById = new Map(diskRecords.map((rec) => [rec.worker_id, rec]));
    let changed = false;
    let reconciledDeadOwner = false;

    for (const worker of remoteRunning) {
      const disk = diskById.get(worker.workerId);
      if (!disk) {
        this.workers.delete(worker.workerId);
        changed = true;
        continue;
      }

      if (disk.status !== 'running') {
        worker.status = disk.status;
        worker.pid = null;
        worker.ownerPid = null;
        worker.exitCode = disk.exit_code ?? null;
        worker.signal = disk.signal ?? null;
        worker.finishedAtIso = disk.finished_at;
        worker.finishedAtMs =
          disk.finished_at && Number.isFinite(Date.parse(disk.finished_at))
            ? Date.parse(disk.finished_at)
            : now;
        worker.persistedElapsedMs = Math.max(0, disk.elapsed_ms || 0);
        worker.updatedAtIso = disk.updated_at || disk.finished_at || new Date(now).toISOString();
        worker.error = disk.error ?? null;
        worker.reportPath = disk.report_path ?? worker.reportPath;
        worker.turnCount = Math.max(1, disk.turn_count || worker.turnCount);
        worker.stepCount = disk.step_count ?? worker.stepCount;
        if (typeof disk.live_step_count === 'number' && Number.isFinite(disk.live_step_count)) {
          worker.persistedLiveStepCount = Math.max(
            worker.persistedLiveStepCount,
            Math.floor(disk.live_step_count),
          );
        }
        if (Array.isArray(disk.turns) && disk.turns.length > 0) {
          worker.turns = disk.turns.map((t) => ({ ...t }));
        }

        // Sync full persisted Activity timeline & Raw Logs from the owning window (NEW-P2-3).
        if (Array.isArray(disk.recent_activity) && disk.recent_activity.length > 0) {
          const prevState = worker.parser.state;
          const syncedParser = new AgyStreamParser(1, worker.turnCount);
          syncedParser.seedHistoricalActivity(disk.recent_activity);
          syncedParser.state.effectiveModel = disk.model ?? prevState.effectiveModel;
          syncedParser.state.effectivePermissionMode = prevState.effectivePermissionMode;
          syncedParser.state.conversationId = disk.conversation_id ?? prevState.conversationId;
          worker.parser = syncedParser;
        }
        if (Array.isArray(disk.recent_logs) && disk.recent_logs.length > 0) {
          const syncedLogs = new BoundedLogBuffer(this.logCapacity);
          syncedLogs.seedHistorical(disk.recent_logs);
          worker.logs = syncedLogs;
        }

        worker.parser.state.conversationId = disk.conversation_id ?? worker.parser.state.conversationId;
        worker.parser.state.effectiveModel = disk.model ?? worker.parser.state.effectiveModel;
        worker.parser.state.numTurns = disk.step_count ?? worker.parser.state.numTurns;
        worker.parser.state.finalResponse = disk.final_response ?? '';
        worker.parser.state.usage = disk.usage ? { ...disk.usage } : null;
        worker.parser.state.currentAction = disk.current_action || 'Completed';
        if (disk.last_tool_summary !== undefined) {
          worker.parser.state.lastToolSummary = disk.last_tool_summary;
        }
        worker.parser.state.resultStatus =
          disk.status === 'completed' ? 'SUCCESS' : disk.status === 'failed' ? 'ERROR' : null;
        worker.parser.state.resultError = disk.error ?? null;
        worker.parser.state.deniedActions = Array.isArray(disk.denied_actions)
          ? disk.denied_actions.slice()
          : [];
        changed = true;
        continue;
      }

      // Still marked running on disk: check if the owning window server died unexpectedly.
      const ownerAlive =
        worker.ownerPid !== null && this.isOwnerServerAlive(worker.ownerPid);
      if (!ownerAlive) {
        if (typeof disk.pid === 'number' && disk.pid > 0 && this.isOrphanSubagentProcess(disk.pid)) {
          await this.terminateOrphanPid(disk.pid).catch(() => {});
        }
        if (Array.isArray(disk.recent_activity) && disk.recent_activity.length > 0) {
          const prevState = worker.parser.state;
          const syncedParser = new AgyStreamParser(1, worker.turnCount);
          syncedParser.seedHistoricalActivity(disk.recent_activity);
          syncedParser.state.conversationId = disk.conversation_id ?? prevState.conversationId;
          syncedParser.state.effectiveModel = disk.model ?? prevState.effectiveModel;
          worker.parser = syncedParser;
        }
        if (Array.isArray(disk.recent_logs) && disk.recent_logs.length > 0) {
          const syncedLogs = new BoundedLogBuffer(this.logCapacity);
          syncedLogs.seedHistorical(disk.recent_logs);
          worker.logs = syncedLogs;
        }
        const nowIso = new Date(now).toISOString();
        worker.status = 'stopped';
        worker.pid = null;
        worker.ownerPid = null;
        worker.finishedAtMs = now;
        worker.finishedAtIso = nowIso;
        worker.updatedAtIso = nowIso;
        worker.signal = 'SIGTERM';
        worker.error = 'Owning MCP server exited while worker was running';
        worker.parser.state.currentAction = 'Interrupted (owning window closed)';
        reconciledDeadOwner = true;
        changed = true;
        continue;
      }

      if (typeof disk.turn_count === 'number' && disk.turn_count > worker.turnCount) {
        worker.turnCount = disk.turn_count;
        worker.persistedLiveStepCount = 0;
        changed = true;
      }
      if (
        typeof disk.live_step_count === 'number' &&
        Number.isFinite(disk.live_step_count) &&
        Math.floor(disk.live_step_count) > worker.persistedLiveStepCount
      ) {
        worker.persistedLiveStepCount = Math.floor(disk.live_step_count);
        changed = true;
      }

      if (Array.isArray(disk.recent_activity) && disk.recent_activity.length > 0) {
        const diskMaxActSeq = disk.recent_activity.reduce(
          (max, evt) => (typeof evt?.seq === 'number' && evt.seq > max ? evt.seq : max),
          0,
        );
        if (diskMaxActSeq >= worker.parser.activityNextSeq) {
          const prevState = worker.parser.state;
          const syncedParser = new AgyStreamParser(1, worker.turnCount);
          syncedParser.seedHistoricalActivity(disk.recent_activity);
          Object.assign(syncedParser.state, prevState);
          worker.parser = syncedParser;
          changed = true;
        }
      }

      if (Array.isArray(disk.recent_logs) && disk.recent_logs.length > 0) {
        const diskMaxLogSeq = disk.recent_logs.reduce(
          (max, entry) => (typeof entry?.seq === 'number' && entry.seq > max ? entry.seq : max),
          0,
        );
        if (diskMaxLogSeq > worker.logs.latestSeq) {
          const syncedLogs = new BoundedLogBuffer(this.logCapacity);
          syncedLogs.seedHistorical(disk.recent_logs);
          worker.logs = syncedLogs;
          changed = true;
        }
      }

      if (disk.current_action && disk.current_action !== worker.parser.state.currentAction) {
        worker.parser.state.currentAction = disk.current_action;
        worker.updatedAtIso = disk.updated_at || worker.updatedAtIso;
        changed = true;
      }
      if (
        disk.phase &&
        disk.phase !== 'stopping' &&
        disk.phase !== 'stopped' &&
        disk.phase !== worker.parser.state.phase
      ) {
        worker.parser.state.phase = disk.phase;
        if (disk.phase_started_at) {
          worker.parser.state.phaseStartedAt = disk.phase_started_at;
        }
        changed = true;
      }
      if (
        disk.last_tool_summary !== undefined &&
        disk.last_tool_summary !== worker.parser.state.lastToolSummary
      ) {
        worker.parser.state.lastToolSummary = disk.last_tool_summary;
        changed = true;
      }
    }

    if (changed) {
      this.bumpRevision();
    }
    if (reconciledDeadOwner) {
      this.schedulePersist();
    }
  }

  public async flushPersistence(): Promise<void> {
    if (this.reportWriter) {
      await this.reportWriter.flushAll();
    }
    if (this.store) {
      await this.store.flush();
    }
  }

  public async listAvailableModels(options?: ListModelsOptions): Promise<ModelInfo[]> {
    return this.adapter.listModels(options);
  }

  private async validateCwd(rawCwd: string | undefined): Promise<string> {
    const trimmed = rawCwd?.trim();
    if (!trimmed) {
      throw new Error('Parameter "cwd" must be a non-empty directory path.');
    }

    // Reject relative paths (and Windows drive-relative paths like "\foo" or "C:foo") so cwd
    // can never silently resolve against the MCP server daemon's own process.cwd() (P1-4).
    const isAbs =
      this.platform === 'win32'
        ? /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\[^\\]+\\[^\\]+/.test(trimmed)
        : path.posix.isAbsolute(trimmed);
    if (!isAbs) {
      throw new Error(`Parameter "cwd" must be an absolute directory path, got "${trimmed}".`);
    }

    const resolvedCwd = normalizeCwdPath(trimmed, this.platform);
    let cwdStat;
    try {
      cwdStat = await fs.stat(resolvedCwd);
    } catch {
      throw new Error(`Working directory "cwd" does not exist: ${resolvedCwd}`);
    }
    if (!cwdStat.isDirectory()) {
      throw new Error(`Working directory "cwd" is not a directory: ${resolvedCwd}`);
    }
    return resolvedCwd;
  }

  private armTurnTimeout(worker: ManagedWorker, timeoutSeconds: number): void {
    if (worker.timeoutTimer) {
      clearTimeout(worker.timeoutTimer);
      worker.timeoutTimer = null;
    }
    if (timeoutSeconds <= 0) {
      return;
    }
    worker.timeoutTimer = setTimeout(() => {
      if (worker.status !== 'running') {
        return;
      }
      worker.timedOut = true;
      const msg = `Subagent timed out after ${timeoutSeconds}s; terminating process tree.`;
      worker.logs.push('system', msg);
      worker.parser.pushExternalActivity('system', 'error', 'Timed out', `${timeoutSeconds}s limit exceeded`);
      if (worker.handle) {
        void worker.handle.terminateTree().catch(() => {});
      }
    }, timeoutSeconds * 1000);
    worker.timeoutTimer.unref?.();
  }

  public async spawnSubagent(params: SpawnSubagentParams): Promise<WorkerSummary> {
    if (this.shuttingDown) {
      throw new Error('Subagent Hub is shutting down; refusing to spawn new workers.');
    }

    const name = params.name.trim();
    if (!name) {
      throw new Error('Parameter "name" must be a non-empty string.');
    }

    const prompt = params.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('Parameter "prompt" must be a non-empty string.');
    }

    const permissionMode: PermissionMode = params.permission_mode ?? 'read-only';
    if (permissionMode !== 'read-only' && permissionMode !== 'workspace-write') {
      throw new Error(
        `Invalid permission_mode "${String(permissionMode)}". Expected "read-only" or "workspace-write".`,
      );
    }

    const timeoutSeconds = this.resolveTimeoutSeconds(params.timeout_seconds);
    this.assertSecurityPolicy(permissionMode);
    this.assertModelKnownIfCached(params.model);
    this.assertConcurrencyAvailable();

    const conversationId = params.conversation_id?.trim() || undefined;
    if (conversationId) {
      if (this.activeConversations.has(conversationId)) {
        throw new Error(
          `Conversation "${conversationId}" is already active in another running subagent. Wait for it to finish before resuming.`,
        );
      }
      this.activeConversations.add(conversationId);
    }

    this.inFlightSpawns += 1;
    let releaseTrackedSpawn!: () => void;
    const trackedSpawn = new Promise<void>((resolve) => {
      releaseTrackedSpawn = resolve;
    });
    this.pendingSpawns.add(trackedSpawn);

    let handle: BackendProcessHandle | undefined;
    try {
      const resolvedCwd = await this.validateCwd(params.cwd);
      if (this.shuttingDown) {
        throw new Error('Subagent Hub is shutting down.');
      }

      const workerId = `wrk_${crypto.randomBytes(6).toString('hex')}`;
      const startedAtMs = Date.now();
      const startedAtIso = new Date(startedAtMs).toISOString();
      const hasExplicitChatArg =
        params.chat_id !== undefined && params.chat_id.trim().length > 0;
      const explicitChatId = hasExplicitChatArg ? normalizeChatId(params.chat_id) : null;
      if (hasExplicitChatArg && !explicitChatId) {
        throw new Error(
          `Invalid chat_id "${params.chat_id}". Expected a valid chat_id (e.g., "9ad71c88b3fd"), not a display title.`,
        );
      }
      const chatId = explicitChatId ?? (await this.resolveFallbackActiveChatId(resolvedCwd));
      const explicitChatName = normalizeChatName(params.chat_name);
      if (chatId && this.chatRegistry) {
        await this.chatRegistry
          .upsert({
            chatId,
            cwd: resolvedCwd,
            preserveExistingCwd: !explicitChatId,
            chatName: explicitChatName,
            nameSource: explicitChatName ? 'custom' : null,
            markActive: Boolean(explicitChatId),
          })
          .catch(() => {});
      }
      const chatName = this.resolveChatName(chatId, explicitChatName);

      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      handle = await this.adapter.spawn({
        workerId,
        name,
        model: params.model?.trim() || undefined,
        effort: params.effort,
        permissionMode,
        cwd: resolvedCwd,
        prompt,
        conversationId,
      });

      if (this.shuttingDown) {
        throw new Error('Subagent Hub is shutting down.');
      }

      const parser = new AgyStreamParser(1, 1, startedAtIso);
      if (conversationId) {
        parser.state.conversationId = conversationId;
        parser.state.currentAction = `Resuming conversation ${conversationId.slice(0, 12)}…`;
      }

      const initialTurn: TurnRecord = {
        turn: 1,
        prompt: redactSecrets(prompt),
        response: '',
        model: params.model?.trim() || null,
        effort: params.effort ?? null,
        permission_mode: permissionMode,
        status: 'running',
        exit_code: null,
        signal: null,
        started_at: startedAtIso,
        finished_at: null,
        elapsed_ms: 0,
        error: null,
        denied_actions: [],
        usage: null,
      };

      const worker: ManagedWorker = {
        workerId,
        backend: handle.backendName,
        name,
        chatId,
        chatName,
        requestedModel: params.model?.trim() || null,
        effort: params.effort ?? null,
        permissionMode,
        cwd: resolvedCwd,
        status: 'running',
        pid: handle.child.pid ?? null,
        ownerPid: this.serverPid,
        startedAtMs,
        startedAtIso,
        updatedAtIso: startedAtIso,
        finishedAtMs: null,
        finishedAtIso: null,
        persistedElapsedMs: null,
        exitCode: null,
        signal: null,
        turnCount: 1,
        stepCount: null,
        persistedLiveStepCount: 0,
        lastPhasePersistMs: 0,
        currentPrompt: redactSecrets(prompt),
        turns: [initialTurn],
        reportPath: null,
        commandPreview: handle.commandPreview,
        error: null,
        stopRequested: false,
        stoppingAtIso: null,
        timedOut: false,
        timeoutTimer: null,
        lockedConversationId: conversationId ?? null,
        handle,
        parser,
        logs: new BoundedLogBuffer(this.logCapacity),
        stdoutSplitter: new LineSplitter(),
        stderrSplitter: new LineSplitter(),
        stdoutDecoder: new StringDecoder('utf8'),
        stderrDecoder: new StringDecoder('utf8'),
        donePromise,
        resolveDone,
      };

      worker.logs.push(
        'system',
        `Spawned worker "${name}" (${workerId}) in ${resolvedCwd} [${permissionMode}]${chatId ? ` chat=${chatId}` : ''}${conversationId ? ` resuming ${conversationId}` : ''}`,
        startedAtIso,
      );
      worker.logs.push('system', `Command: ${handle.commandPreview}`, startedAtIso);

      this.workers.set(workerId, worker);
      this.enforceMemoryCap();
      this.attachProcessListeners(worker, handle);
      this.armTurnTimeout(worker, timeoutSeconds);
      this.bumpRevision();
      this.schedulePersist();

      return this.toSummary(worker);
    } catch (err) {
      if (conversationId) {
        this.activeConversations.delete(conversationId);
      }
      if (handle) {
        await handle.terminateTree().catch(() => {});
      }
      throw err;
    } finally {
      this.inFlightSpawns = Math.max(0, this.inFlightSpawns - 1);
      this.pendingSpawns.delete(trackedSpawn);
      releaseTrackedSpawn();
    }
  }

  public async continueSubagent(params: ContinueSubagentParams): Promise<WorkerSummary> {
    if (this.shuttingDown) {
      throw new Error('Subagent Hub is shutting down; refusing to continue workers.');
    }

    const prompt = params.prompt;
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw new Error('Parameter "prompt" must be a non-empty string.');
    }

    const workerIdArg = params.worker_id?.trim() || undefined;
    const convIdArg = params.conversation_id?.trim() || undefined;

    if (!workerIdArg && !convIdArg) {
      throw new Error(
        'Provide either "worker_id" or "conversation_id" to continue an existing subagent conversation.',
      );
    }

    let existing: ManagedWorker | undefined;
    if (workerIdArg) {
      existing = this.workers.get(workerIdArg);
      if (!existing) {
        throw new Error(
          `Unknown worker_id "${workerIdArg}". Call list_subagents to see available workers, or pass conversation_id directly.`,
        );
      }
    } else if (convIdArg) {
      for (const candidate of Array.from(this.workers.values()).reverse()) {
        if (candidate.parser.state.conversationId === convIdArg) {
          existing = candidate;
          break;
        }
      }
    }

    if (!existing) {
      if (!params.cwd?.trim()) {
        throw new Error(
          `No local worker record found for conversation_id "${convIdArg}". Provide "cwd" to resume this conversation directly.`,
        );
      }
      return this.spawnSubagent({
        name: params.name?.trim() || 'resumed-subagent',
        model: params.model,
        effort: params.effort,
        permission_mode: params.permission_mode ?? 'read-only',
        cwd: params.cwd,
        prompt,
        conversation_id: convIdArg,
        chat_id: params.chat_id,
        timeout_seconds: params.timeout_seconds,
      });
    }

    const permissionMode: PermissionMode = params.permission_mode ?? existing.permissionMode;
    if (permissionMode !== 'read-only' && permissionMode !== 'workspace-write') {
      throw new Error(
        `Invalid permission_mode "${String(permissionMode)}". Expected "read-only" or "workspace-write".`,
      );
    }

    const timeoutSeconds = this.resolveTimeoutSeconds(params.timeout_seconds);
    this.assertSecurityPolicy(permissionMode);
    if (params.model !== undefined) {
      this.assertModelKnownIfCached(params.model);
    }
    this.assertConcurrencyAvailable();

    // Synchronously verify & acquire locks BEFORE any await to eliminate TOCTOU races.
    if (this.inFlightWorkers.has(existing.workerId) || existing.status === 'running') {
      throw new Error(
        `Worker "${existing.workerId}" (${existing.name}) is currently running or starting. Wait for it to finish or stop it before sending another turn.`,
      );
    }

    const targetConversationId = convIdArg || existing.parser.state.conversationId;
    if (!targetConversationId) {
      throw new Error(
        `Worker "${existing.workerId}" (${existing.name}) has no recorded conversation_id (it may have failed before agy initialized a session). Spawn a new worker instead.`,
      );
    }

    if (this.activeConversations.has(targetConversationId)) {
      throw new Error(
        `Conversation "${targetConversationId}" is already active in another running subagent. Wait for it to finish before resuming.`,
      );
    }

    this.inFlightWorkers.add(existing.workerId);
    this.activeConversations.add(targetConversationId);
    this.inFlightSpawns += 1;

    let releaseTrackedSpawn!: () => void;
    const trackedSpawn = new Promise<void>((resolve) => {
      releaseTrackedSpawn = resolve;
    });
    this.pendingSpawns.add(trackedSpawn);

    let handle: BackendProcessHandle | undefined;
    try {
      const resolvedCwd = await this.validateCwd(params.cwd ?? existing.cwd);
      if (this.shuttingDown) {
        throw new Error('Subagent Hub is shutting down.');
      }

      const nextName = params.name?.trim() || existing.name;
      const hasExplicitNextChat =
        params.chat_id !== undefined && params.chat_id.trim().length > 0;
      const explicitNextChatId = hasExplicitNextChat ? normalizeChatId(params.chat_id) : null;
      if (hasExplicitNextChat && !explicitNextChatId) {
        throw new Error(
          `Invalid chat_id "${params.chat_id}". Expected a valid chat_id (e.g., "9ad71c88b3fd"), not a display title.`,
        );
      }
      const nextChatId =
        params.chat_id !== undefined ? explicitNextChatId : existing.chatId;
      if (nextChatId && this.chatRegistry) {
        await this.chatRegistry
          .upsert({
            chatId: nextChatId,
            cwd: resolvedCwd,
            preserveExistingCwd: !hasExplicitNextChat,
            markActive: hasExplicitNextChat,
          })
          .catch(() => {});
      }
      const nextChatName = this.resolveChatName(
        nextChatId,
        nextChatId === existing.chatId ? existing.chatName : null,
      );
      const nextModel =
        params.model !== undefined
          ? params.model.trim() || undefined
          : existing.requestedModel ?? existing.parser.state.effectiveModel ?? undefined;
      const nextEffort = params.effort ?? existing.effort ?? undefined;
      const nextTurn = existing.turnCount + 1;

      handle = await this.adapter.spawn({
        workerId: existing.workerId,
        name: nextName,
        model: nextModel,
        effort: nextEffort,
        permissionMode,
        cwd: resolvedCwd,
        prompt,
        conversationId: targetConversationId,
      });

      if (this.shuttingDown) {
        throw new Error('Subagent Hub is shutting down.');
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();

      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      const prevActivity = existing.parser.getActivity();
      const nextParser = new AgyStreamParser(existing.parser.activityNextSeq, nextTurn, nowIso);
      // Preserve historical activity events with their original seq/turn/step_index/duration_seconds!
      nextParser.seedHistoricalActivity(prevActivity);
      nextParser.state.conversationId = targetConversationId;
      nextParser.state.effectiveModel = nextModel ?? null;
      nextParser.state.currentAction = `Resuming turn #${nextTurn}…`;
      nextParser.pushExternalActivity(
        'system',
        'done',
        `Resumed Turn #${nextTurn}`,
        `${nextModel ?? 'default'} · ${permissionMode}`,
        nowIso,
      );

      const newTurnRecord: TurnRecord = {
        turn: nextTurn,
        prompt: redactSecrets(prompt),
        response: '',
        model: nextModel ?? null,
        effort: nextEffort ?? null,
        permission_mode: permissionMode,
        status: 'running',
        exit_code: null,
        signal: null,
        started_at: nowIso,
        finished_at: null,
        elapsed_ms: 0,
        error: null,
        denied_actions: [],
        usage: null,
      };

      existing.name = nextName;
      existing.chatId = nextChatId;
      existing.chatName = nextChatName;
      existing.requestedModel = nextModel ?? null;
      existing.effort = nextEffort ?? null;
      existing.permissionMode = permissionMode;
      existing.cwd = resolvedCwd;
      existing.status = 'running';
      existing.pid = handle.child.pid ?? null;
      existing.ownerPid = this.serverPid;
      existing.startedAtMs = nowMs;
      existing.startedAtIso = nowIso;
      existing.updatedAtIso = nowIso;
      existing.finishedAtMs = null;
      existing.finishedAtIso = null;
      existing.persistedElapsedMs = null;
      existing.exitCode = null;
      existing.signal = null;
      existing.turnCount = nextTurn;
      existing.stepCount = null;
      existing.persistedLiveStepCount = 0;
      existing.lastPhasePersistMs = 0;
      existing.currentPrompt = redactSecrets(prompt);
      existing.turns.push(newTurnRecord);
      existing.commandPreview = handle.commandPreview;
      existing.error = null;
      existing.stopRequested = false;
      existing.stoppingAtIso = null;
      existing.timedOut = false;
      existing.lockedConversationId = targetConversationId;
      existing.handle = handle;
      existing.parser = nextParser;
      existing.stdoutSplitter = new LineSplitter();
      existing.stderrSplitter = new LineSplitter();
      existing.stdoutDecoder = new StringDecoder('utf8');
      existing.stderrDecoder = new StringDecoder('utf8');
      existing.donePromise = donePromise;
      existing.resolveDone = resolveDone;

      existing.logs.push(
        'system',
        `--- Resumed turn #${nextTurn} (conversation ${targetConversationId}) [${permissionMode}] ---`,
        nowIso,
      );
      existing.logs.push('system', `Command: ${handle.commandPreview}`, nowIso);

      // Move resumed worker to the top of newest-first list ordering.
      this.workers.delete(existing.workerId);
      this.workers.set(existing.workerId, existing);

      this.attachProcessListeners(existing, handle);
      this.armTurnTimeout(existing, timeoutSeconds);
      this.bumpRevision();
      this.schedulePersist();

      return this.toSummary(existing);
    } catch (err) {
      this.activeConversations.delete(targetConversationId);
      if (handle) {
        await handle.terminateTree().catch(() => {});
      }
      throw err;
    } finally {
      this.inFlightWorkers.delete(existing.workerId);
      this.inFlightSpawns = Math.max(0, this.inFlightSpawns - 1);
      this.pendingSpawns.delete(trackedSpawn);
      releaseTrackedSpawn();
    }
  }

  public listSubagents(options: WorkerStatus | 'all' | ListSubagentsOptions = 'all'): {
    workers: WorkerSummary[];
    counts: PanelCounts;
    active_chat_id: string | null;
    available_chats: ChatInfo[];
    available_cwds: string[];
    revision: number;
    unchanged?: boolean;
  } {
    const normalizedOpts: ListSubagentsOptions =
      typeof options === 'string' ? { statusFilter: options } : options;

    let chatIdFilter: string | null = null;
    if (normalizedOpts.chatId !== undefined) {
      chatIdFilter = normalizeChatId(normalizedOpts.chatId);
      if (!chatIdFilter) {
        throw new Error(
          `Invalid chat_id filter "${normalizedOpts.chatId}". Expected a valid chat_id (e.g., "9ad71c88b3fd"), not a display title or blank string.`,
        );
      }
    }
    if (normalizedOpts.cwd !== undefined && !normalizedOpts.cwd.trim()) {
      throw new Error('Invalid cwd filter: expected a non-empty directory path.');
    }

    const hasActiveFilter = Boolean(
      chatIdFilter ||
        normalizedOpts.cwd?.trim() ||
        (normalizedOpts.statusFilter && normalizedOpts.statusFilter !== 'all'),
    );

    if (
      !hasActiveFilter &&
      typeof normalizedOpts.ifChangedSince === 'number' &&
      Number.isFinite(normalizedOpts.ifChangedSince) &&
      normalizedOpts.ifChangedSince === this.stateRevision
    ) {
      return {
        workers: [],
        counts: { total: 0, running: 0, completed: 0, failed: 0, stopped: 0 },
        active_chat_id: this.chatRegistry?.getCached().active_chat_id ?? null,
        available_chats: [],
        available_cwds: [],
        revision: this.stateRevision,
        unchanged: true,
      };
    }

    const allWorkers = Array.from(this.workers.values()).reverse();
    const cwdByKey = new Map<string, string>();
    const registryData = this.chatRegistry?.getCached();
    const activeChatId = registryData?.active_chat_id ?? null;

    const chatAgg = new Map<
      string,
      {
        worker_count: number;
        running_count: number;
        cwd: string | null;
        chat_name: string | null;
        updated_at: string | null;
      }
    >();

    for (const worker of allWorkers) {
      if (worker.cwd) {
        const key = normalizeCwdCompareKey(worker.cwd, this.platform);
        if (!cwdByKey.has(key)) {
          cwdByKey.set(key, worker.cwd);
        }
      }
      if (worker.chatId) {
        let agg = chatAgg.get(worker.chatId);
        if (!agg) {
          agg = {
            worker_count: 0,
            running_count: 0,
            cwd: worker.cwd || null,
            chat_name: worker.chatName ?? null,
            updated_at: worker.updatedAtIso || worker.startedAtIso || null,
          };
          chatAgg.set(worker.chatId, agg);
        }
        agg.worker_count += 1;
        if (worker.status === 'running') {
          agg.running_count += 1;
        }
        if (!agg.chat_name && worker.chatName) {
          agg.chat_name = worker.chatName;
        }
        const candidateTs = worker.updatedAtIso || worker.startedAtIso || '';
        if (candidateTs && (!agg.updated_at || candidateTs > agg.updated_at)) {
          agg.updated_at = candidateTs;
        }
      }
    }

    // Ensure the currently active chat is always listed (even with 0 workers yet).
    if (activeChatId && !chatAgg.has(activeChatId)) {
      const regEntry = getChatEntry(registryData?.chats, activeChatId);
      chatAgg.set(activeChatId, {
        worker_count: 0,
        running_count: 0,
        cwd: regEntry?.cwd ?? null,
        chat_name: regEntry?.chat_name ?? null,
        updated_at: regEntry?.updated_at ?? registryData?.active_updated_at ?? null,
      });
    }

    const availableChats: ChatInfo[] = Array.from(chatAgg.entries())
      .map(([chatId, agg]) => {
        const regEntry = getChatEntry(registryData?.chats, chatId);
        const regUpdated = regEntry?.updated_at ?? null;
        const latestUpdated =
          regUpdated && (!agg.updated_at || regUpdated > agg.updated_at)
            ? regUpdated
            : agg.updated_at;
        return {
          chat_id: chatId,
          chat_name: regEntry?.chat_name ?? agg.chat_name ?? null,
          cwd: regEntry?.cwd ?? agg.cwd ?? null,
          worker_count: agg.worker_count,
          running_count: agg.running_count,
          is_active: activeChatId !== null && chatId === activeChatId,
          updated_at: latestUpdated,
        };
      })
      .sort((a, b) => {
        if (a.is_active !== b.is_active) return a.is_active ? -1 : 1;
        const tsA = a.updated_at ? Date.parse(a.updated_at) : 0;
        const tsB = b.updated_at ? Date.parse(b.updated_at) : 0;
        if (tsA !== tsB) return tsB - tsA;
        return a.chat_id.localeCompare(b.chat_id);
      });

    const cwdFilterKey = normalizedOpts.cwd?.trim()
      ? normalizeCwdCompareKey(normalizedOpts.cwd.trim(), this.platform)
      : null;

    const scopedWorkers = allWorkers.filter((w) => {
      if (chatIdFilter && w.chatId !== chatIdFilter) return false;
      if (cwdFilterKey && normalizeCwdCompareKey(w.cwd, this.platform) !== cwdFilterKey) {
        return false;
      }
      return true;
    });

    const counts: PanelCounts = {
      total: scopedWorkers.length,
      running: 0,
      completed: 0,
      failed: 0,
      stopped: 0,
    };
    for (const worker of scopedWorkers) {
      counts[worker.status] += 1;
    }

    const statusFilter = normalizedOpts.statusFilter;
    const filtered =
      statusFilter && statusFilter !== 'all'
        ? scopedWorkers.filter((w) => w.status === statusFilter)
        : scopedWorkers;

    return {
      workers: filtered.map((w) => this.toSummary(w)),
      counts,
      active_chat_id: activeChatId,
      available_chats: availableChats,
      available_cwds: Array.from(cwdByKey.values()).sort(),
      revision: this.stateRevision,
    };
  }

  public async getSubagentResult(options: {
    worker_id: string;
    wait_seconds?: number;
    include_raw_logs?: boolean;
    after_seq?: number;
    include_activity?: boolean;
    after_activity_seq?: number;
  }): Promise<WorkerDetail> {
    const worker = this.workers.get(options.worker_id);
    if (!worker) {
      throw new Error(
        `Unknown worker_id "${options.worker_id}". Call list_subagents to see active workers.`,
      );
    }

    const waitSeconds =
      typeof options.wait_seconds === 'number' && Number.isFinite(options.wait_seconds)
        ? Math.max(0, Math.min(MAX_WAIT_SECONDS, options.wait_seconds))
        : 0;

    const isRemoteRunning =
      worker.status === 'running' &&
      worker.ownerPid !== null &&
      worker.ownerPid !== this.serverPid;

    if (isRemoteRunning) {
      await this.reconcileRemoteRunningWorkers(true);
      const deadline = Date.now() + Math.round(waitSeconds * 1000);
      while (
        waitSeconds > 0 &&
        this.workers.has(options.worker_id) &&
        worker.status === 'running' &&
        Date.now() < deadline
      ) {
        const sleepMs = Math.min(500, Math.max(50, deadline - Date.now()));
        await new Promise((resolve) => setTimeout(resolve, sleepMs));
        await this.reconcileRemoteRunningWorkers(true);
      }
      if (!this.workers.has(options.worker_id)) {
        throw new Error(
          `Worker "${options.worker_id}" was removed in its owning window.`,
        );
      }
    } else if (waitSeconds > 0 && worker.status === 'running') {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          worker.donePromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.round(waitSeconds * 1000));
          }),
        ]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }
    }

    return this.toDetail(worker, {
      includeRawLogs: Boolean(options.include_raw_logs),
      afterSeq: options.after_seq,
      includeActivity: Boolean(options.include_activity),
      afterActivitySeq: options.after_activity_seq,
    });
  }

  public async waitForSubagents(options: {
    worker_ids: string[];
    mode?: 'all' | 'any';
    wait_seconds?: number;
  }): Promise<{
    mode: 'all' | 'any';
    timed_out: boolean;
    completed_ids: string[];
    running_ids: string[];
    workers: WorkerSummary[];
  }> {
    const uniqueIds = Array.from(new Set(options.worker_ids.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) {
      throw new Error('Parameter "worker_ids" must contain at least one worker_id.');
    }

    const targets: ManagedWorker[] = [];
    for (const id of uniqueIds) {
      const worker = this.workers.get(id);
      if (!worker) {
        throw new Error(`Unknown worker_id "${id}" in wait_for_subagents.`);
      }
      targets.push(worker);
    }

    const mode = options.mode ?? 'all';
    const waitSeconds =
      typeof options.wait_seconds === 'number' && Number.isFinite(options.wait_seconds)
        ? Math.max(0, Math.min(MAX_WAIT_SECONDS, options.wait_seconds))
        : MAX_WAIT_SECONDS;

    // Reconcile any cross-window sibling workers before checking completion so we never wake up
    // immediately on stale `donePromise = Promise.resolve()` stubs (P1-5).
    if (
      targets.some(
        (w) => w.status === 'running' && w.ownerPid !== null && w.ownerPid !== this.serverPid,
      )
    ) {
      await this.reconcileRemoteRunningWorkers(true);
    }

    const isSettled = (w: ManagedWorker): boolean =>
      !this.workers.has(w.workerId) || w.status !== 'running';

    const alreadySatisfied =
      mode === 'any' ? targets.some(isSettled) : targets.every(isSettled);

    let timedOut = false;

    if (!alreadySatisfied && waitSeconds > 0) {
      const deadlineMs = Date.now() + Math.round(waitSeconds * 1000);
      let cancelled = false;
      const waitRemoteWorker = async (worker: ManagedWorker): Promise<void> => {
        while (!cancelled && !isSettled(worker) && Date.now() < deadlineMs) {
          const remaining = deadlineMs - Date.now();
          if (remaining <= 0) {
            break;
          }
          const sleepMs = Math.min(500, Math.max(50, remaining));
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, sleepMs);
            t.unref?.();
          });
          if (cancelled) {
            break;
          }
          await this.reconcileRemoteRunningWorkers(true);
        }
      };

      const runningPromises = targets
        .filter((w) => !isSettled(w))
        .map((w) => {
          const isRemote = w.ownerPid !== null && w.ownerPid !== this.serverPid;
          return isRemote ? waitRemoteWorker(w) : w.donePromise;
        });

      const waitTarget =
        mode === 'any' ? Promise.race(runningPromises) : Promise.all(runningPromises).then(() => {});

      let timer: NodeJS.Timeout | undefined;
      try {
        const outcome = await Promise.race([
          waitTarget.then(() => 'done' as const),
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), Math.max(1, deadlineMs - Date.now()));
          }),
        ]);
        const satisfiedNow = mode === 'any' ? targets.some(isSettled) : targets.every(isSettled);
        timedOut = outcome === 'timeout' || !satisfiedNow;
      } finally {
        cancelled = true;
        if (timer) {
          clearTimeout(timer);
        }
      }
    }

    const completedIds = targets.filter(isSettled).map((w) => w.workerId);
    const runningIds = targets.filter((w) => !isSettled(w)).map((w) => w.workerId);

    return {
      mode,
      timed_out: timedOut,
      completed_ids: completedIds,
      running_ids: runningIds,
      workers: targets.map((w) => this.toSummary(w)),
    };
  }

  public async stopSubagent(workerId: string): Promise<WorkerSummary> {
    const worker = this.workers.get(workerId);
    if (!worker) {
      throw new Error(
        `Unknown worker_id "${workerId}". Call list_subagents to see active workers.`,
      );
    }

    if (worker.status !== 'running') {
      return this.toSummary(worker);
    }

    if (
      !worker.handle &&
      worker.ownerPid &&
      worker.ownerPid !== this.serverPid &&
      this.isOwnerServerAlive(worker.ownerPid)
    ) {
      throw new Error(
        `Worker "${workerId}" (${worker.name}) is actively managed by another Antigravity window (server pid=${worker.ownerPid}). Stop it from that window.`,
      );
    }

    worker.stopRequested = true;
    worker.stoppingAtIso = new Date().toISOString();
    worker.parser.state.currentAction = 'Stopping process tree…';
    worker.logs.push('system', 'Stop requested; terminating worker process tree.');
    worker.parser.pushExternalActivity('system', 'active', 'Stopping process tree…');
    this.bumpRevision();

    if (worker.handle) {
      await worker.handle.terminateTree();
    }

    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        worker.donePromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 4500);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }

    if (worker.status === 'running') {
      this.finalizeWorker(worker, {
        status: 'stopped',
        exitCode: worker.exitCode,
        signal: worker.signal ?? 'SIGKILL',
        error: null,
        action: 'Stopped by user',
      });
      await worker.donePromise;
    }

    return this.toSummary(worker);
  }

  public async removeSubagent(workerId: string): Promise<{ removed_id: string; remaining_count: number }> {
    const worker = this.workers.get(workerId);
    if (!worker) {
      throw new Error(`Unknown worker_id "${workerId}".`);
    }
    if (worker.status === 'running' || this.inFlightWorkers.has(workerId)) {
      throw new Error(
        `Cannot remove running worker "${workerId}". Call stop_subagent first or wait for it to finish.`,
      );
    }

    this.workers.delete(workerId);
    if (this.reportWriter) {
      await this.reportWriter.deleteReport(workerId);
    }
    this.bumpRevision();
    this.schedulePersist([workerId]);
    return {
      removed_id: workerId,
      remaining_count: this.workers.size,
    };
  }

  public clearFinishedSubagents(
    options?: string | ClearFinishedOptions,
  ): { removed_count: number; remaining_count: number } {
    const normalized: ClearFinishedOptions =
      typeof options === 'string' ? { chatId: options } : (options ?? {});
    let chatIdFilter: string | null = null;
    if (normalized.chatId !== undefined) {
      chatIdFilter = normalizeChatId(normalized.chatId);
      if (!chatIdFilter) {
        throw new Error(
          `Invalid chat_id filter "${normalized.chatId}". Refusing to clear subagents globally; pass a valid chat_id (e.g., "9ad71c88b3fd") or omit chat_id to clear all.`,
        );
      }
    }
    if (normalized.cwd !== undefined && !normalized.cwd.trim()) {
      throw new Error(
        'Invalid cwd filter: expected a non-empty directory path (refusing to clear subagents globally).',
      );
    }
    const cwdFilterKey = normalized.cwd?.trim()
      ? normalizeCwdCompareKey(normalized.cwd.trim(), this.platform)
      : null;
    const hasWorkerIdsFilter = Array.isArray(normalized.workerIds);
    const allowedIds = hasWorkerIdsFilter
      ? new Set(normalized.workerIds!.map((id) => id.trim()).filter(Boolean))
      : null;

    // Explicit `worker_ids: []` means "clear none", NEVER fall back to clearing all history (P1-5).
    if (allowedIds && allowedIds.size === 0) {
      return {
        removed_count: 0,
        remaining_count: this.workers.size,
      };
    }

    const deletedIds: string[] = [];
    for (const [id, worker] of this.workers.entries()) {
      if (allowedIds && !allowedIds.has(id)) {
        continue;
      }
      if (chatIdFilter && worker.chatId !== chatIdFilter) {
        continue;
      }
      if (cwdFilterKey && normalizeCwdCompareKey(worker.cwd, this.platform) !== cwdFilterKey) {
        continue;
      }
      if (worker.status !== 'running' && !this.inFlightWorkers.has(id)) {
        this.workers.delete(id);
        deletedIds.push(id);
        if (this.reportWriter) {
          void this.reportWriter.deleteReport(id);
        }
      }
    }
    if (deletedIds.length > 0) {
      this.bumpRevision();
      this.schedulePersist(deletedIds);
    }
    return {
      removed_count: deletedIds.length,
      remaining_count: this.workers.size,
    };
  }

  public async shutdownAll(): Promise<void> {
    this.shuttingDown = true;

    // Wait for any in-flight adapter.spawn() calls to settle and self-terminate before shutting down.
    if (this.pendingSpawns.size > 0) {
      await Promise.allSettled(Array.from(this.pendingSpawns));
    }

    // Only terminate running workers owned by THIS server process (never sibling Antigravity windows!).
    const running = Array.from(this.workers.values()).filter(
      (w) => w.status === 'running' && (w.ownerPid === null || w.ownerPid === this.serverPid),
    );
    await Promise.allSettled(
      running.map(async (worker) => {
        worker.stopRequested = true;
        if (worker.timeoutTimer) {
          clearTimeout(worker.timeoutTimer);
          worker.timeoutTimer = null;
        }
        if (worker.handle) {
          await worker.handle.terminateTree();
        }
        if (worker.status === 'running') {
          this.finalizeWorker(worker, {
            status: 'stopped',
            exitCode: worker.exitCode,
            signal: worker.signal ?? 'SIGTERM',
            error: 'Stopped on MCP server shutdown',
            action: 'Stopped on MCP server shutdown',
          });
        }
      }),
    );
    this.schedulePersist();
    await this.flushPersistence();
  }

  private attachProcessListeners(worker: ManagedWorker, handle: BackendProcessHandle): void {
    const { child } = handle;
    const activeHandle = handle;
    let settled = false;
    let exitGraceTimer: NodeJS.Timeout | null = null;

    const processStdoutLine = (line: string): void => {
      const update = worker.parser.handleStdoutLine(line);
      if (update.rawLogText !== null) {
        worker.logs.push('stdout', update.rawLogText ?? line);
      }
      if (update.conversationId) {
        if (worker.lockedConversationId !== update.conversationId) {
          if (worker.lockedConversationId) {
            this.activeConversations.delete(worker.lockedConversationId);
          }
          worker.lockedConversationId = update.conversationId;
          this.activeConversations.add(update.conversationId);
        }
        worker.lastPhasePersistMs = Date.now();
        this.schedulePersist();
      } else if (update.phaseChanged) {
        const now = Date.now();
        worker.updatedAtIso = new Date(now).toISOString();
        if (now - worker.lastPhasePersistMs >= PHASE_PERSIST_THROTTLE_MS) {
          worker.lastPhasePersistMs = now;
          this.schedulePersist();
        }
      }
      if (
        update.currentAction ||
        update.phaseChanged ||
        update.conversationId ||
        update.hasResult ||
        update.activityEvent
      ) {
        this.bumpRevision();
      }
    };

    const processStderrLine = (line: string): void => {
      const update = worker.parser.handleStderrLine(line);
      if (update.rawLogText !== null) {
        worker.logs.push('stderr', update.rawLogText ?? line);
      }
      if (update.currentAction || update.activityEvent) {
        this.bumpRevision();
      }
    };

    const completeExit = (
      code: number | null,
      signal: NodeJS.Signals | null,
      forcedPipeCleanup: boolean,
    ): void => {
      if (settled || worker.handle !== activeHandle) {
        return;
      }
      settled = true;

      if (exitGraceTimer) {
        clearTimeout(exitGraceTimer);
        exitGraceTimer = null;
      }

      const trailingStdout = worker.stdoutDecoder.end();
      if (trailingStdout) {
        for (const line of worker.stdoutSplitter.push(trailingStdout)) {
          processStdoutLine(line);
        }
      }
      for (const line of worker.stdoutSplitter.flush()) {
        processStdoutLine(line);
      }

      const trailingStderr = worker.stderrDecoder.end();
      if (trailingStderr) {
        for (const line of worker.stderrSplitter.push(trailingStderr)) {
          processStderrLine(line);
        }
      }
      for (const line of worker.stderrSplitter.flush()) {
        processStderrLine(line);
      }

      if (forcedPipeCleanup) {
        worker.logs.push(
          'system',
          'Leader process exited while a descendant held stdout/stderr open; destroyed pipes and terminated remaining process tree.',
        );
        child.stdout?.destroy();
        child.stderr?.destroy();
        void handle.terminateTree().catch(() => {});
      } else {
        void handle.cleanup();
      }

      const state = worker.parser.state;
      if (typeof state.numTurns === 'number') {
        worker.stepCount = state.numTurns;
      }

      if (worker.timedOut) {
        const msg = 'Subagent exceeded configured timeout_seconds and was terminated.';
        this.finalizeWorker(worker, {
          status: 'failed',
          exitCode: code,
          signal: signal ?? 'SIGKILL',
          error: msg,
          action: truncateAction(`Timed out: ${msg}`),
        });
        return;
      }

      if (worker.stopRequested) {
        worker.logs.push(
          'system',
          `Process stopped (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`,
        );
        this.finalizeWorker(worker, {
          status: 'stopped',
          exitCode: code,
          signal,
          error: null,
          action: 'Stopped by user',
        });
        return;
      }

      const nonZeroExit = code !== 0 || signal !== null;
      const missingResultEvent = !nonZeroExit && state.resultStatus === null;
      const badResultStatus =
        state.resultStatus !== null && state.resultStatus !== 'SUCCESS';

      if (nonZeroExit || badResultStatus || missingResultEvent) {
        const errorMessage = redactSecrets(
          state.resultError ||
            state.lastStderrLine ||
            (missingResultEvent
              ? `${worker.backend} exited with code 0 without emitting a stream-json result event`
              : badResultStatus
                ? `${worker.backend} reported terminal status ${state.resultStatus}`
                : `Process exited with code ${code ?? 'null'}${signal ? ` (signal ${signal})` : ''}`),
        );

        worker.logs.push(
          'system',
          `Worker failed (code=${code ?? 'null'}, signal=${signal ?? 'none'}): ${errorMessage}`,
        );
        worker.parser.pushExternalActivity('result', 'error', `Failed (exit ${code ?? 'null'})`, errorMessage);
        this.finalizeWorker(worker, {
          status: 'failed',
          exitCode: code,
          signal,
          error: errorMessage,
          action: truncateAction(`Failed (code ${code ?? 'null'}): ${errorMessage}`),
        });
        return;
      }

      worker.logs.push('system', 'Worker completed with exit code 0.');
      this.finalizeWorker(worker, {
        status: 'completed',
        exitCode: 0,
        signal: null,
        error: null,
        action: state.currentAction || 'Completed',
      });
    };

    child.stdout?.on('data', (chunk: string | Buffer) => {
      if (worker.handle !== activeHandle) return;
      const text = typeof chunk === 'string' ? chunk : worker.stdoutDecoder.write(chunk);
      for (const line of worker.stdoutSplitter.push(text)) {
        processStdoutLine(line);
      }
    });

    child.stderr?.on('data', (chunk: string | Buffer) => {
      if (worker.handle !== activeHandle) return;
      const text = typeof chunk === 'string' ? chunk : worker.stderrDecoder.write(chunk);
      for (const line of worker.stderrSplitter.push(text)) {
        processStderrLine(line);
      }
    });

    child.once('error', (err) => {
      if (settled || worker.handle !== activeHandle) return;
      settled = true;
      if (exitGraceTimer) {
        clearTimeout(exitGraceTimer);
        exitGraceTimer = null;
      }
      const message = redactSecrets(`Failed to launch ${worker.backend} process: ${err.message}`);
      worker.logs.push('system', message);
      worker.parser.pushExternalActivity('system', 'error', 'Launch failed', message);
      void handle.cleanup();
      this.finalizeWorker(worker, {
        status: worker.stopRequested ? 'stopped' : 'failed',
        exitCode: -1,
        signal: null,
        error: message,
        action: truncateAction(`Launch failed: ${err.message}`),
      });
    });

    child.once('exit', (code, signal) => {
      if (settled || worker.handle !== activeHandle) return;
      exitGraceTimer = setTimeout(() => {
        completeExit(code, signal, true);
      }, this.exitCloseGraceMs);
      exitGraceTimer.unref?.();
    });

    child.once('close', (code, signal) => {
      completeExit(code, signal, false);
    });
  }

  private finalizeWorker(
    worker: ManagedWorker,
    outcome: {
      status: WorkerStatus;
      exitCode: number | null;
      signal: string | null;
      error: string | null;
      action: string;
    },
  ): void {
    if (worker.status !== 'running') {
      return;
    }

    if (worker.timeoutTimer) {
      clearTimeout(worker.timeoutTimer);
      worker.timeoutTimer = null;
    }

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const elapsedMs = Math.max(0, now - worker.startedAtMs);
    const finalResponse = this.getEffectiveFinalResponse(worker);

    worker.status = outcome.status;
    worker.pid = null;
    worker.ownerPid = null;
    worker.updatedAtIso = nowIso;
    worker.finishedAtMs = now;
    worker.finishedAtIso = nowIso;
    worker.persistedElapsedMs = elapsedMs;
    worker.exitCode = outcome.exitCode;
    worker.signal = outcome.signal;
    worker.error = outcome.error;
    worker.stoppingAtIso = null;
    worker.parser.state.currentAction = outcome.action;
    worker.handle = null;

    // Update the active TurnRecord in-place while preserving all prior turns intact!
    const currentTurn = worker.turns[worker.turns.length - 1];
    if (currentTurn && currentTurn.turn === worker.turnCount) {
      currentTurn.model = worker.requestedModel ?? worker.parser.state.effectiveModel;
      currentTurn.status = outcome.status;
      currentTurn.exit_code = outcome.exitCode;
      currentTurn.signal = outcome.signal;
      currentTurn.finished_at = nowIso;
      currentTurn.elapsed_ms = elapsedMs;
      currentTurn.error = outcome.error;
      currentTurn.response = finalResponse;
      currentTurn.denied_actions = worker.parser.state.deniedActions.slice();
      currentTurn.usage = worker.parser.state.usage ? { ...worker.parser.state.usage } : null;
    }

    if (worker.lockedConversationId) {
      this.activeConversations.delete(worker.lockedConversationId);
      worker.lockedConversationId = null;
    }

    this.bumpRevision();

    // Capture the turn-specific resolver synchronously so a rapid continueSubagent() replacing
    // `worker.resolveDone` for Turn N+1 can never be prematurely resolved by Turn N's report write (P1-2).
    const resolveTurnDone = worker.resolveDone;

    if (this.reportWriter) {
      const targetPath = this.reportWriter.getReportPath(worker.workerId);
      worker.reportPath = targetPath;
      const reportSnapshot = {
        worker_id: worker.workerId,
        name: worker.name,
        chat_id: worker.chatId,
        chat_name: this.resolveChatName(worker.chatId, worker.chatName),
        backend: worker.backend,
        model: worker.requestedModel ?? worker.parser.state.effectiveModel,
        effort: worker.effort,
        permission_mode: worker.permissionMode,
        cwd: worker.cwd,
        status: worker.status,
        exit_code: worker.exitCode,
        signal: worker.signal,
        conversation_id: worker.parser.state.conversationId,
        turn_count: worker.turnCount,
        elapsed_ms: elapsedMs,
        error: worker.error,
        turns: worker.turns.map((t) => ({ ...t })),
        final_response: finalResponse,
      };

      // Resolve donePromise ONLY after the atomic report write settles so callers waking from
      // get_subagent_result(wait_seconds) can read report_path immediately without ENOENT races.
      void this.reportWriter
        .writeReport(reportSnapshot)
        .catch((err) => {
          process.stderr.write(
            `[subagent-hub] Warning: failed to write report ${targetPath}: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        })
        .finally(() => {
          resolveTurnDone();
        });
    } else {
      resolveTurnDone();
    }

    this.schedulePersist();
  }

  private schedulePersist(deletedIds: string[] = []): void {
    if (!this.store) {
      return;
    }
    // Never overwrite another live window's active running record from our local snapshot.
    const records: PersistedWorkerRecord[] = Array.from(this.workers.values())
      .filter(
        (w) => !(w.status === 'running' && w.ownerPid !== null && w.ownerPid !== this.serverPid),
      )
      .map((w) => this.toPersistedRecord(w));
    void this.store.save(records, deletedIds).catch((err) => {
      process.stderr.write(
        `[subagent-hub] Warning: failed to persist worker records: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    });
  }

  private toPersistedRecord(worker: ManagedWorker): PersistedWorkerRecord {
    const summary = this.toSummary(worker);
    const state = worker.parser.state;
    return {
      worker_id: summary.worker_id,
      backend: summary.backend,
      name: summary.name,
      chat_id: summary.chat_id,
      chat_name: summary.chat_name,
      model: summary.model,
      effort: summary.effort,
      permission_mode: summary.permission_mode,
      cwd: summary.cwd,
      status: summary.status,
      phase: summary.phase,
      phase_started_at: summary.phase_started_at,
      last_tool_summary: summary.last_tool_summary,
      pid: worker.pid,
      owner_pid: worker.ownerPid,
      started_at: summary.started_at,
      updated_at: worker.updatedAtIso,
      finished_at: summary.finished_at,
      elapsed_ms: summary.elapsed_ms,
      current_action: summary.current_action,
      exit_code: summary.exit_code,
      signal: summary.signal,
      conversation_id: summary.conversation_id,
      turn_count: summary.turn_count,
      step_count: summary.step_count,
      live_step_count: summary.live_step_count,
      prompt_preview: summary.prompt_preview,
      report_path: summary.report_path,
      command_preview: summary.command_preview,
      denied_actions: summary.denied_actions,
      error: summary.error,
      final_response: this.getEffectiveFinalResponse(worker),
      turns: worker.turns.slice(),
      usage: state.usage ? { ...state.usage } : null,
      total_log_lines: worker.logs.totalCount,
      dropped_log_lines: worker.logs.droppedCount,
      recent_logs: worker.logs.getTail(MAX_PERSISTED_LOGS_PER_WORKER),
      recent_activity: worker.parser.getActivity().slice(-MAX_PERSISTED_ACTIVITY_PER_WORKER),
    };
  }

  private getEffectiveFinalResponse(worker: ManagedWorker): string {
    const state = worker.parser.state;
    let raw = '';
    if (state.finalResponse !== null) {
      if (state.finalResponse.length > 0) {
        raw = state.finalResponse;
      } else if (state.resultStatus === 'SUCCESS' && state.streamedResponse.length > 0) {
        raw = state.streamedResponse;
      } else {
        raw = state.finalResponse;
      }
    } else if (state.streamedResponse.length > 0) {
      raw = state.streamedResponse;
    }
    return raw ? redactSecrets(raw) : '';
  }

  private resolveWorkerPhase(worker: ManagedWorker): WorkerPhase {
    if (worker.status === 'completed') return 'completed';
    if (worker.status === 'failed') return 'failed';
    if (worker.status === 'stopped') return 'stopped';
    if (worker.stopRequested) return 'stopping';
    const raw = worker.parser.state.phase;
    if (raw === 'starting' || raw === 'thinking' || raw === 'tool' || raw === 'responding') {
      return raw;
    }
    return 'thinking';
  }

  private toSummary(worker: ManagedWorker): WorkerSummary {
    const elapsedMs =
      worker.status === 'running'
        ? Math.max(0, Date.now() - worker.startedAtMs)
        : worker.persistedElapsedMs ??
          Math.max(0, (worker.finishedAtMs ?? Date.now()) - worker.startedAtMs);
    const state = worker.parser.state;
    const phase = this.resolveWorkerPhase(worker);
    const phaseStartedAt =
      phase === 'stopping'
        ? worker.stoppingAtIso ?? worker.updatedAtIso
        : worker.status === 'running'
          ? state.phaseStartedAt || worker.startedAtIso
          : worker.finishedAtIso ?? worker.updatedAtIso;
    const liveStepCount = Math.max(
      worker.parser.liveStepCount,
      worker.persistedLiveStepCount,
      worker.stepCount ?? 0,
    );
    const responseChars = (state.finalResponse ?? state.streamedResponse ?? '').length;

    const tailSummary = worker.logs
      .getTail(3)
      .map((entry) => truncateAction(`[${entry.stream}] ${entry.text}`, 140));

    let reportUri: string | null = null;
    if (worker.reportPath) {
      try {
        reportUri = pathToFileURL(worker.reportPath).href;
      } catch {
        reportUri = null;
      }
    }

    return {
      worker_id: worker.workerId,
      backend: worker.backend,
      name: worker.name,
      chat_id: worker.chatId,
      chat_name: this.resolveChatName(worker.chatId, worker.chatName),
      model: worker.requestedModel ?? state.effectiveModel,
      effort: worker.effort,
      permission_mode: worker.permissionMode,
      cwd: worker.cwd,
      status: worker.status,
      phase,
      phase_started_at: phaseStartedAt,
      live_step_count: liveStepCount,
      response_chars: responseChars,
      last_tool_summary: state.lastToolSummary,
      started_at: worker.startedAtIso,
      finished_at: worker.finishedAtIso,
      elapsed_ms: elapsedMs,
      current_action: state.currentAction,
      exit_code: worker.exitCode,
      signal: worker.signal,
      conversation_id: state.conversationId,
      turn_count: worker.turnCount,
      step_count: worker.stepCount,
      prompt_preview: buildPromptPreview(worker.currentPrompt),
      report_path: worker.reportPath,
      report_uri: reportUri,
      command_preview: worker.commandPreview,
      denied_actions: state.deniedActions.slice(),
      tail_summary: tailSummary,
      error: worker.error,
    };
  }

  private toDetail(
    worker: ManagedWorker,
    opts: {
      includeRawLogs: boolean;
      afterSeq?: number;
      includeActivity: boolean;
      afterActivitySeq?: number;
    },
  ): WorkerDetail {
    const summary = this.toSummary(worker);
    const state = worker.parser.state;
    const finalResponse = this.getEffectiveFinalResponse(worker);
    const afterSeq =
      typeof opts.afterSeq === 'number' && Number.isFinite(opts.afterSeq) && opts.afterSeq > 0
        ? Math.floor(opts.afterSeq)
        : 0;
    const afterActivitySeq =
      typeof opts.afterActivitySeq === 'number' &&
      Number.isFinite(opts.afterActivitySeq) &&
      opts.afterActivitySeq > 0
        ? Math.floor(opts.afterActivitySeq)
        : 0;

    const totalUsage = accumulateTokenUsage(worker.turns, state.usage);

    const detail: WorkerDetail = {
      ...summary,
      final_response: finalResponse,
      turns: worker.turns.slice(),
      usage: state.usage ? { ...state.usage } : null,
      total_usage: totalUsage,
      total_log_lines: worker.logs.totalCount,
      dropped_log_lines: worker.logs.droppedCount,
      activity_next_seq: worker.parser.activityNextSeq - 1,
      raw_logs_next_seq: worker.logs.latestSeq,
    };

    if (opts.includeActivity) {
      detail.activity = worker.parser.getActivity(afterActivitySeq);
      detail.activity_incremental = afterActivitySeq > 0;
    }

    const hasFailureOrDenial =
      worker.status === 'failed' ||
      (worker.exitCode !== null && worker.exitCode !== 0) ||
      Boolean(worker.error) ||
      state.deniedActions.length > 0;

    if (opts.includeRawLogs) {
      if (afterSeq > 0) {
        const { entries, gap } = worker.logs.getAfterSeqWithGap(afterSeq);
        detail.raw_logs = entries;
        detail.raw_logs_incremental = true;
        if (gap > 0) {
          detail.raw_logs_gap = gap;
        }
      } else {
        detail.raw_logs = worker.logs.getAll();
        detail.raw_logs_incremental = false;
      }
    } else if (hasFailureOrDenial) {
      detail.error_tail_logs = worker.logs.getTail(ERROR_TAIL_LINE_COUNT);
    }

    return detail;
  }
}
