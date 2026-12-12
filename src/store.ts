import fs from 'node:fs/promises';
import path from 'node:path';
import {
  isTransientFsLockError,
  readTextFileWithRetry,
  withExclusiveFileLock,
} from './file-lock.js';
import { redactSecrets } from './redact.js';
import type {
  ActivityEvent,
  DeniedAction,
  EffortLevel,
  LogEntry,
  PermissionMode,
  TokenUsage,
  TurnRecord,
  WorkerPhase,
  WorkerStatus,
} from './types.js';

export const STORE_SCHEMA_VERSION = 4;
export const MAX_PERSISTED_WORKERS = 100;
export const MAX_PERSISTED_LOGS_PER_WORKER = 50;
export const MAX_PERSISTED_ACTIVITY_PER_WORKER = 60;
export const MAX_PERSISTED_PROMPT_CHARS = 8000;
export const MAX_PERSISTED_RESPONSE_CHARS = 32_768;
export const DEFAULT_COALESCE_MS = 100;
export const DEFAULT_RENAME_RETRY_DELAYS_MS = [25, 60, 140, 250];
const FILE_LOCK_STALE_MS = 15_000;
const FILE_LOCK_TIMEOUT_MS = 3_000;

export interface PersistedWorkerRecord {
  worker_id: string;
  backend: string;
  name: string;
  chat_id?: string | null;
  chat_name?: string | null;
  /** @deprecated Legacy pre-v0.6 field retained solely for transparent disk migration. */
  scope?: string | null;
  model: string | null;
  effort: EffortLevel | null;
  permission_mode: PermissionMode;
  cwd: string;
  status: WorkerStatus;
  phase?: WorkerPhase;
  phase_started_at?: string;
  last_tool_summary?: string | null;
  pid?: number | null;
  owner_pid?: number | null;
  started_at: string;
  updated_at?: string;
  finished_at: string | null;
  elapsed_ms: number;
  current_action: string;
  exit_code: number | null;
  signal: string | null;
  conversation_id: string | null;
  turn_count: number;
  step_count?: number | null;
  live_step_count?: number;
  prompt_preview?: string;
  report_path?: string | null;
  command_preview: string;
  denied_actions: DeniedAction[];
  error: string | null;
  final_response: string;
  turns?: TurnRecord[];
  usage: TokenUsage | null;
  total_log_lines: number;
  dropped_log_lines: number;
  recent_logs: LogEntry[];
  recent_activity?: ActivityEvent[];
}

interface StoreFilePayload {
  version: number;
  saved_at: string;
  workers: PersistedWorkerRecord[];
}

export interface WorkerStore {
  load(): Promise<PersistedWorkerRecord[]>;
  save(records: PersistedWorkerRecord[], deletedIds?: string[]): Promise<void>;
  flush(): Promise<void>;
}

export interface FileWorkerStoreOptions {
  coalesceMs?: number;
  renameRetryDelaysMs?: number[];
  renameFn?: (oldPath: string, newPath: string) => Promise<void>;
  readFn?: (filePath: string) => Promise<string>;
  lockTimeoutMs?: number;
  lockStaleMs?: number;
  isPidAlive?: (pid: number) => boolean;
  onEvictedWorkers?: (evictedWorkerIds: string[], keptWorkerIds: Set<string>) => void | Promise<void>;
}

function parseTimestamp(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function truncateResponseForDisk(raw: string | undefined | null): string {
  const redacted = redactSecrets(raw ?? '');
  if (redacted.length <= MAX_PERSISTED_RESPONSE_CHARS) {
    return redacted;
  }
  return `${redacted.slice(0, MAX_PERSISTED_RESPONSE_CHARS)}\n…[truncated in workers.json; see full report .md]`;
}

function sanitizeRecordForDisk(rec: PersistedWorkerRecord): PersistedWorkerRecord {
  const { scope: _legacyScope, ...rest } = rec;
  return {
    ...rest,
    name: redactSecrets(rec.name),
    chat_name: rec.chat_name ? redactSecrets(rec.chat_name) : null,
    last_tool_summary: rec.last_tool_summary ? redactSecrets(rec.last_tool_summary) : null,
    updated_at: rec.updated_at || new Date().toISOString(),
    current_action: redactSecrets(rec.current_action),
    prompt_preview: rec.prompt_preview ? redactSecrets(rec.prompt_preview) : undefined,
    error: rec.error ? redactSecrets(rec.error) : null,
    final_response: truncateResponseForDisk(rec.final_response),
    turns: rec.turns?.map((t) => ({
      ...t,
      prompt: redactSecrets(t.prompt).slice(0, MAX_PERSISTED_PROMPT_CHARS),
      response: truncateResponseForDisk(t.response),
      error: t.error ? redactSecrets(t.error) : null,
    })),
    recent_logs: rec.recent_logs.slice(-MAX_PERSISTED_LOGS_PER_WORKER).map((entry) => ({
      ...entry,
      text: redactSecrets(entry.text),
    })),
    recent_activity: rec.recent_activity?.slice(-MAX_PERSISTED_ACTIVITY_PER_WORKER).map((evt) => ({
      ...evt,
      label: redactSecrets(evt.label),
      detail: evt.detail !== undefined ? redactSecrets(evt.detail) : undefined,
    })),
  };
}

export class FileWorkerStore implements WorkerStore {
  public readonly filePath: string;
  private readonly dataDir: string;
  private readonly coalesceMs: number;
  private readonly renameRetryDelaysMs: number[];
  private readonly renameFn: (oldPath: string, newPath: string) => Promise<void>;
  private readonly readFn?: (filePath: string) => Promise<string>;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;
  private readonly isPidAlive?: (pid: number) => boolean;
  private readonly onEvictedWorkers?: (
    evictedWorkerIds: string[],
    keptWorkerIds: Set<string>,
  ) => void | Promise<void>;

  private queuedRecords: PersistedWorkerRecord[] | null = null;
  private pendingDeletedIds = new Set<string>();
  private coalesceTimer: NodeJS.Timeout | null = null;
  private inFlightFlush: Promise<void> | null = null;
  private waiters: Array<{ resolve: () => void; reject: (err: unknown) => void }> = [];

  constructor(
    dataDir: string,
    fileName = 'workers.json',
    options: FileWorkerStoreOptions = {},
  ) {
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, fileName);
    this.coalesceMs = options.coalesceMs ?? DEFAULT_COALESCE_MS;
    this.renameRetryDelaysMs = options.renameRetryDelaysMs ?? DEFAULT_RENAME_RETRY_DELAYS_MS;
    this.renameFn = options.renameFn ?? ((src, dst) => fs.rename(src, dst));
    this.readFn = options.readFn;
    this.lockTimeoutMs = options.lockTimeoutMs ?? FILE_LOCK_TIMEOUT_MS;
    this.lockStaleMs = options.lockStaleMs ?? FILE_LOCK_STALE_MS;
    this.isPidAlive = options.isPidAlive;
    this.onEvictedWorkers = options.onEvictedWorkers;
  }

  public async load(): Promise<PersistedWorkerRecord[]> {
    return this.readExistingFile(true, false);
  }

  private async readExistingFile(
    backupOnCorrupt: boolean,
    throwOnIoError: boolean,
  ): Promise<PersistedWorkerRecord[]> {
    let raw: string | null;
    try {
      const res = await readTextFileWithRetry(this.filePath, undefined, this.readFn);
      if (!res.exists || res.raw === null) {
        return [];
      }
      raw = res.raw;
    } catch (err) {
      if (throwOnIoError) {
        throw err;
      }
      process.stderr.write(
        `[subagent-hub] Warning: failed to read store ${this.filePath}: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      return [];
    }

    try {
      const parsed = JSON.parse(raw) as Partial<StoreFilePayload>;
      if (!parsed || !Array.isArray(parsed.workers)) {
        return [];
      }
      return parsed.workers.filter(
        (rec): rec is PersistedWorkerRecord =>
          Boolean(rec && typeof rec === 'object' && typeof rec.worker_id === 'string'),
      );
    } catch (err) {
      if (backupOnCorrupt) {
        const backupPath = path.join(
          this.dataDir,
          `workers.corrupt.${Date.now()}.json`,
        );
        await fs.copyFile(this.filePath, backupPath).catch(() => {});
        process.stderr.write(
          `[subagent-hub] Warning: store ${this.filePath} is corrupt (${err instanceof Error ? err.message : String(err)}); backed up to ${backupPath} and starting fresh.\n`,
        );
      }
      return [];
    }
  }

  public save(records: PersistedWorkerRecord[], deletedIds: string[] = []): Promise<void> {
    this.queuedRecords = records;
    for (const id of deletedIds) {
      this.pendingDeletedIds.add(id);
    }

    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.scheduleDrain(false);
    });
  }

  public async flush(): Promise<void> {
    if (this.coalesceTimer) {
      clearTimeout(this.coalesceTimer);
      this.coalesceTimer = null;
    }
    if (this.queuedRecords !== null && !this.inFlightFlush) {
      this.startDrain();
    }
    while (this.inFlightFlush) {
      await this.inFlightFlush.catch(() => {});
    }
  }

  private scheduleDrain(immediate: boolean): void {
    if (this.inFlightFlush) {
      return;
    }
    if (immediate || this.coalesceMs <= 0) {
      if (this.coalesceTimer) {
        clearTimeout(this.coalesceTimer);
        this.coalesceTimer = null;
      }
      this.startDrain();
      return;
    }
    if (!this.coalesceTimer) {
      this.coalesceTimer = setTimeout(() => {
        this.coalesceTimer = null;
        this.startDrain();
      }, this.coalesceMs);
      this.coalesceTimer.unref?.();
    }
  }

  private startDrain(): void {
    if (this.inFlightFlush || this.queuedRecords === null) {
      return;
    }

    this.inFlightFlush = (async () => {
      while (this.queuedRecords !== null) {
        const snapshot = this.queuedRecords;
        this.queuedRecords = null;
        const deleted = new Set(this.pendingDeletedIds);
        this.pendingDeletedIds.clear();
        const batchWaiters = this.waiters;
        this.waiters = [];

        try {
          await this.writeMergedSnapshot(snapshot, deleted);
          for (const w of batchWaiters) {
            w.resolve();
          }
        } catch (err) {
          for (const w of batchWaiters) {
            w.reject(err);
          }
        }
      }
    })().finally(() => {
      this.inFlightFlush = null;
      if (this.queuedRecords !== null) {
        this.scheduleDrain(false);
      }
    });
  }

  private withFileLock<T>(task: () => Promise<T>): Promise<T> {
    return withExclusiveFileLock(
      path.join(this.dataDir, '.workers.lock'),
      {
        staleMs: this.lockStaleMs,
        timeoutMs: this.lockTimeoutMs,
        isPidAlive: this.isPidAlive,
      },
      task,
    );
  }

  private async writeMergedSnapshot(
    localRecords: PersistedWorkerRecord[],
    deletedIds: Set<string>,
  ): Promise<void> {
    await this.withFileLock(async () => {
      // Merge with existing on-disk records so concurrent Antigravity windows do not overwrite each other.
      // Fail closed on persistent non-ENOENT I/O errors so transient Windows locks never wipe sibling windows' state.
      const diskRecords = await this.readExistingFile(true, true);
      const mergedById = new Map<string, PersistedWorkerRecord>();

      for (const diskRec of diskRecords) {
        if (deletedIds.has(diskRec.worker_id)) {
          continue;
        }
        mergedById.set(diskRec.worker_id, diskRec);
      }

      for (const rawLocal of localRecords) {
        const localRec = sanitizeRecordForDisk(rawLocal);
        const existing = mergedById.get(localRec.worker_id);
        if (!existing) {
          mergedById.set(localRec.worker_id, localRec);
          continue;
        }
        const localUpdated = parseTimestamp(localRec.updated_at ?? localRec.finished_at ?? localRec.started_at);
        const diskUpdated = parseTimestamp(existing.updated_at ?? existing.finished_at ?? existing.started_at);
        if (localUpdated >= diskUpdated) {
          mergedById.set(localRec.worker_id, localRec);
        }
      }

      const sorted = Array.from(mergedById.values()).sort(
        (a, b) => parseTimestamp(a.started_at) - parseTimestamp(b.started_at),
      );
      const evicted = sorted.length > MAX_PERSISTED_WORKERS
        ? sorted.slice(0, sorted.length - MAX_PERSISTED_WORKERS).map((r) => r.worker_id)
        : [];
      const mergedList = sorted.slice(-MAX_PERSISTED_WORKERS);

      const payload: StoreFilePayload = {
        version: STORE_SCHEMA_VERSION,
        saved_at: new Date().toISOString(),
        workers: mergedList,
      };

      const json = JSON.stringify(payload, null, 2);
      const tmpPath = path.join(
        this.dataDir,
        `.workers.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`,
      );

      await fs.writeFile(tmpPath, json, { encoding: 'utf8', mode: 0o600 });

      try {
        await this.renameWithBackoff(tmpPath, this.filePath);
      } catch (err) {
        if (isTransientFsLockError(err)) {
          // Last-resort fallback after backoff retries if Windows AV permanently blocks rename.
          await fs.writeFile(this.filePath, json, { encoding: 'utf8', mode: 0o600 });
          await fs.rm(tmpPath, { force: true }).catch(() => {});
        } else {
          await fs.rm(tmpPath, { force: true }).catch(() => {});
          throw err;
        }
      }

      if (this.onEvictedWorkers && (evicted.length > 0 || deletedIds.size > 0)) {
        const keptIds = new Set(mergedList.map((r) => r.worker_id));
        await Promise.resolve(
          this.onEvictedWorkers([...evicted, ...deletedIds], keptIds),
        ).catch(() => {});
      }
    });
  }

  private async renameWithBackoff(src: string, dst: string): Promise<void> {
    let lastError: unknown;
    const totalAttempts = this.renameRetryDelaysMs.length + 1;

    for (let attempt = 0; attempt < totalAttempts; attempt += 1) {
      try {
        await this.renameFn(src, dst);
        return;
      } catch (err) {
        lastError = err;
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        const isTransientLock = code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
        if (!isTransientLock || attempt >= this.renameRetryDelaysMs.length) {
          throw err;
        }
        const delayMs = this.renameRetryDelaysMs[attempt]!;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    throw lastError;
  }
}
