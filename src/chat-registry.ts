import fs from 'node:fs/promises';
import path from 'node:path';
import {
  isTransientFsLockError,
  readTextFileWithRetry,
  withExclusiveFileLock,
} from './file-lock.js';
import { getEnvCaseInsensitive, normalizeCwdPath } from './path-resolver.js';
import { redactSecrets } from './redact.js';

export const CHAT_REGISTRY_VERSION = 1;
export const MAX_REGISTERED_CHATS = 200;
const CHAT_LOCK_STALE_MS = 10_000;
const CHAT_LOCK_TIMEOUT_MS = 2_000;
const COARSE_MTIME_WINDOW_MS = 50;
const RENAME_RETRY_DELAYS_MS = [20, 50, 120];
const LOOPBACK_ADDR_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_CHAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;
const TRIVIAL_PROMPT_RE = /^(?:[A-Za-z0-9]|ok|yes|no|sure|go|done|continue|好的|可以|行|嗯|继续|好)$/i;

export type ChatNameSource = 'api' | 'prompt' | 'custom';

export interface ChatRegistryEntry {
  chat_id: string;
  conversation_id: string | null;
  chat_name: string | null;
  name_source: ChatNameSource | null;
  cwd: string | null;
  injected_at: string | null;
  updated_at: string;
}

export interface ChatRegistryFile {
  version: number;
  active_chat_id: string | null;
  active_updated_at: string | null;
  chats: Record<string, ChatRegistryEntry>;
}

export interface UpsertChatInput {
  chatId: string;
  conversationId?: string | null;
  chatName?: string | null;
  nameSource?: ChatNameSource | null;
  cwd?: string | null;
  preserveExistingCwd?: boolean;
  markActive?: boolean;
  markInjected?: boolean;
  nowIso?: string;
}

export interface ChatRegistryOptions {
  fileName?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  lockTimeoutMs?: number;
  lockStaleMs?: number;
  isPidAlive?: (pid: number) => boolean;
  readFn?: (filePath: string) => Promise<string>;
}

export function normalizeChatId(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  let trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (/^chat:/i.test(trimmed)) {
    trimmed = trimmed.slice(5).trim();
  }
  if (!trimmed) {
    return null;
  }
  if (UUID_RE.test(trimmed)) {
    return trimmed.replace(/-/g, '').slice(0, 12).toLowerCase();
  }
  if (!SAFE_CHAT_ID_RE.test(trimmed)) {
    return null;
  }
  // Guard against Object.prototype property names (e.g., "constructor", "toString", "valueOf").
  if (trimmed in Object.prototype) {
    return null;
  }
  // Keep compact hex-only chat IDs lowercase for consistent matching with UUID prefixes.
  if (/^[0-9A-Fa-f]{8,32}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed.slice(0, 80);
}

export function normalizeFullConversationId(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_CONVERSATION_ID_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function normalizeChatName(raw: unknown, maxLen = 64): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const redacted = redactSecrets(raw).replace(/\s+/g, ' ').trim();
  if (!redacted) {
    return null;
  }
  if (redacted.length <= maxLen) {
    return redacted;
  }
  return `${redacted.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function deriveChatNameFromPrompt(rawInput: unknown, maxLen = 36): string | null {
  if (typeof rawInput !== 'string') {
    return null;
  }
  let text = redactSecrets(rawInput).replace(/\r\n?/g, '\n').trim();
  if (!text) {
    return null;
  }
  // Strip a leading slash command token (e.g. "/mcp-app-development 请帮我...") when followed by real text.
  const slashStripped = text.replace(/^\/[A-Za-z0-9._-]+(?:\s+|$)/, '').trim();
  if (slashStripped) {
    text = slashStripped;
  }
  // Prefer the first non-empty line, stripped of markdown heading/quote markers.
  const firstLine =
    text
      .split('\n')
      .map((line) => line.replace(/^[\s#>*`-]+/, '').trim())
      .find((line) => line.length > 0) ?? '';
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (!collapsed || TRIVIAL_PROMPT_RE.test(collapsed)) {
    return null;
  }
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function isLoopbackLsAddress(address: string | undefined): boolean {
  if (!address) {
    return false;
  }
  const match = LOOPBACK_ADDR_RE.exec(address.trim());
  if (!match) {
    return false;
  }
  const port = Number.parseInt(match[1] ?? '', 10);
  return Number.isFinite(port) && port >= 1 && port <= 65535;
}

/**
 * Fetches the authoritative conversation title (`annotations.title || state.summary`) from
 * Antigravity's documented local Connect RPC `product.v1.ConversationService/GetConversation`
 * when `ANTIGRAVITY_LS_ADDRESS` (loopback only) and `ANTIGRAVITY_CSRF_TOKEN` are provided.
 */
export async function fetchConversationTitleFromApi(
  conversationId: string,
  options: {
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    fetchFn?: typeof fetch;
  } = {},
): Promise<string | null> {
  const env = options.env ?? process.env;
  const addr = getEnvCaseInsensitive(env, 'ANTIGRAVITY_LS_ADDRESS')?.trim();
  const csrf = getEnvCaseInsensitive(env, 'ANTIGRAVITY_CSRF_TOKEN')?.trim();
  if (!addr || !csrf || !isLoopbackLsAddress(addr)) {
    return null;
  }
  const safeConvId = normalizeFullConversationId(conversationId);
  if (!safeConvId) {
    return null;
  }

  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return null;
  }

  const timeoutMs = options.timeoutMs ?? 350;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const response = await fetchImpl(
      `http://${addr}/product.v1.ConversationService/GetConversation`,
      {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body: JSON.stringify({ conversationId: safeConvId }),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      return null;
    }
    const data = (await response.json()) as {
      annotations?: { title?: unknown };
      state?: { summary?: unknown };
      conversation?: {
        annotations?: { title?: unknown };
        state?: { summary?: unknown };
      };
    };
    const conv = data.conversation ?? data;
    const rawTitle =
      (typeof conv?.annotations?.title === 'string' && conv.annotations.title.trim()) ||
      (typeof conv?.state?.summary === 'string' && conv.state.summary.trim()) ||
      '';
    return normalizeChatName(rawTitle);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function getChatEntry(
  chats: Record<string, ChatRegistryEntry> | undefined | null,
  chatId: string | null | undefined,
): ChatRegistryEntry | undefined {
  if (!chats || !chatId || !Object.hasOwn(chats, chatId)) {
    return undefined;
  }
  return chats[chatId];
}

function emptyRegistry(): ChatRegistryFile {
  return {
    version: CHAT_REGISTRY_VERSION,
    active_chat_id: null,
    active_updated_at: null,
    chats: {},
  };
}

function parseTimestamp(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function shouldReplaceChatName(
  existingName: string | null,
  existingSource: ChatNameSource | null,
  incomingName: string | null,
  incomingSource: ChatNameSource | null,
): boolean {
  if (!incomingName) {
    return false;
  }
  if (!existingName) {
    return true;
  }
  if (incomingSource === 'custom') {
    return true;
  }
  if (incomingSource === 'api') {
    return existingSource !== 'custom';
  }
  // Never overwrite a real API/custom title or an already-captured first prompt title with a later turn snippet.
  return existingSource === null;
}

function pruneChatsMap(
  chats: Record<string, ChatRegistryEntry>,
  activeChatId: string | null,
): Record<string, ChatRegistryEntry> {
  const entries = Object.values(chats);
  if (entries.length <= MAX_REGISTERED_CHATS) {
    return chats;
  }
  entries.sort((a, b) => parseTimestamp(b.updated_at) - parseTimestamp(a.updated_at));
  const kept = entries.slice(0, MAX_REGISTERED_CHATS);
  const activeEntry = getChatEntry(chats, activeChatId);
  if (activeEntry && !kept.some((e) => e.chat_id === activeEntry.chat_id)) {
    kept[kept.length - 1] = activeEntry;
  }
  const next: Record<string, ChatRegistryEntry> = {};
  for (const entry of kept) {
    next[entry.chat_id] = entry;
  }
  return next;
}

export class ChatRegistry {
  public readonly filePath: string;
  private readonly dataDir: string;
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly lockTimeoutMs: number;
  private readonly lockStaleMs: number;
  private readonly isPidAlive?: (pid: number) => boolean;
  private readonly readFn?: (filePath: string) => Promise<string>;
  private cachedStatSig = '';
  private cachedData: ChatRegistryFile = emptyRegistry();
  private cachedJson = JSON.stringify(emptyRegistry());
  private registryRevision = 0;
  private lastApiRefreshAtMs = 0;

  constructor(dataDir: string, options: ChatRegistryOptions = {}) {
    this.dataDir = path.resolve(dataDir);
    this.filePath = path.join(this.dataDir, options.fileName ?? 'chats.json');
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.lockTimeoutMs = options.lockTimeoutMs ?? CHAT_LOCK_TIMEOUT_MS;
    this.lockStaleMs = options.lockStaleMs ?? CHAT_LOCK_STALE_MS;
    this.isPidAlive = options.isPidAlive;
    this.readFn = options.readFn;
  }

  public get revision(): number {
    return this.registryRevision;
  }

  public getCached(): ChatRegistryFile {
    return this.cachedData;
  }

  private commitCache(next: ChatRegistryFile, statSig: string): boolean {
    const nextJson = JSON.stringify(next);
    const changed = nextJson !== this.cachedJson;
    this.cachedStatSig = statSig;
    this.cachedData = next;
    this.cachedJson = nextJson;
    if (changed) {
      this.registryRevision += 1;
    }
    return changed;
  }

  public async readFresh(): Promise<{ data: ChatRegistryFile; changed: boolean; revision: number }> {
    let statSig = '';
    let withinCoarseWindow = false;
    try {
      const stat = await fs.stat(this.filePath);
      statSig = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      withinCoarseWindow = Math.abs(Date.now() - stat.mtimeMs) < COARSE_MTIME_WINDOW_MS;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT') {
        const changed = this.commitCache(emptyRegistry(), 'ENOENT');
        return { data: this.cachedData, changed, revision: this.registryRevision };
      }
      return { data: this.cachedData, changed: false, revision: this.registryRevision };
    }

    // Never short-circuit inside the coarse filesystem mtime window (eliminates same-tick blind spots on Windows/macOS).
    if (!withinCoarseWindow && statSig === this.cachedStatSig) {
      return { data: this.cachedData, changed: false, revision: this.registryRevision };
    }

    try {
      const parsed = await this.readDisk(false, false);
      const changed = this.commitCache(parsed, withinCoarseWindow ? '' : statSig);
      return { data: this.cachedData, changed, revision: this.registryRevision };
    } catch {
      return { data: this.cachedData, changed: false, revision: this.registryRevision };
    }
  }

  public async upsert(input: UpsertChatInput): Promise<{
    data: ChatRegistryFile;
    entry: ChatRegistryEntry;
    wasAlreadyInjected: boolean;
  }> {
    const normalizedId = normalizeChatId(input.chatId);
    if (!normalizedId) {
      throw new Error(`Invalid chatId: ${String(input.chatId)}`);
    }
    const nowIso = input.nowIso ?? new Date().toISOString();
    const fullConvId = normalizeFullConversationId(input.conversationId);
    const normalizedName = normalizeChatName(input.chatName);
    const normalizedCwd = input.cwd?.trim()
      ? normalizeCwdPath(input.cwd.trim(), this.platform)
      : null;

    let resultEntry!: ChatRegistryEntry;
    let wasAlreadyInjected = false;
    let resultData!: ChatRegistryFile;

    await withExclusiveFileLock(
      path.join(this.dataDir, '.chats.lock'),
      {
        staleMs: this.lockStaleMs,
        timeoutMs: this.lockTimeoutMs,
        isPidAlive: this.isPidAlive,
      },
      async () => {
        // Fail closed on persistent non-ENOENT I/O errors so transient Windows locks never wipe chats.json.
        const current = await this.readDisk(true, true);
        const existing = getChatEntry(current.chats, normalizedId);
        wasAlreadyInjected = Boolean(existing?.injected_at);

        const nextName = shouldReplaceChatName(
          existing?.chat_name ?? null,
          existing?.name_source ?? null,
          normalizedName,
          input.nameSource ?? null,
        )
          ? normalizedName
          : existing?.chat_name ?? null;

        const nextSource =
          nextName === normalizedName && normalizedName !== null
            ? input.nameSource ?? existing?.name_source ?? null
            : existing?.name_source ?? null;

        const nextCwd = input.preserveExistingCwd
          ? existing?.cwd ?? normalizedCwd ?? null
          : normalizedCwd ?? existing?.cwd ?? null;

        const entry: ChatRegistryEntry = {
          chat_id: normalizedId,
          conversation_id: fullConvId ?? existing?.conversation_id ?? null,
          chat_name: nextName,
          name_source: nextSource,
          cwd: nextCwd,
          injected_at: existing?.injected_at ?? (input.markInjected ? nowIso : null),
          updated_at: nowIso,
        };

        const nextActiveId = input.markActive ? normalizedId : current.active_chat_id;
        const nextActiveAt = input.markActive ? nowIso : current.active_updated_at;
        const nextChats = pruneChatsMap(
          {
            ...current.chats,
            [normalizedId]: entry,
          },
          nextActiveId,
        );

        const payload: ChatRegistryFile = {
          version: CHAT_REGISTRY_VERSION,
          active_chat_id: nextActiveId,
          active_updated_at: nextActiveAt,
          chats: nextChats,
        };

        await this.writeDiskAtomic(payload);
        // Leave cachedStatSig empty so any immediate same-tick external write is never skipped.
        this.commitCache(payload, '');
        resultEntry = entry;
        resultData = payload;
      },
    );

    return {
      data: resultData,
      entry: resultEntry,
      wasAlreadyInjected,
    };
  }

  /**
   * Lazily refreshes missing or stale conversation titles via Antigravity's local ConversationService
   * (throttled to 15s and completely no-op when ANTIGRAVITY_LS_ADDRESS / CSRF env vars are absent).
   */
  public async refreshActiveTitleFromApi(
    options: {
      force?: boolean;
      timeoutMs?: number;
      fetchFn?: typeof fetch;
    } = {},
  ): Promise<boolean> {
    const addr = getEnvCaseInsensitive(this.env, 'ANTIGRAVITY_LS_ADDRESS')?.trim();
    const csrf = getEnvCaseInsensitive(this.env, 'ANTIGRAVITY_CSRF_TOKEN')?.trim();
    if (!addr || !csrf || !isLoopbackLsAddress(addr)) {
      return false;
    }

    const now = Date.now();
    if (!options.force && now - this.lastApiRefreshAtMs < 15_000) {
      return false;
    }
    this.lastApiRefreshAtMs = now;

    const { data } = await this.readFresh();
    const activeId = data.active_chat_id;
    const entry = getChatEntry(data.chats, activeId);
    if (!activeId || !entry?.conversation_id) {
      return false;
    }

    const apiTitle = await fetchConversationTitleFromApi(entry.conversation_id, {
      env: this.env,
      timeoutMs: options.timeoutMs ?? 350,
      fetchFn: options.fetchFn,
    });
    if (!apiTitle || apiTitle === entry.chat_name) {
      return false;
    }

    await this.upsert({
      chatId: activeId,
      conversationId: entry.conversation_id,
      chatName: apiTitle,
      nameSource: 'api',
      markActive: false,
    });
    return true;
  }

  private async readDisk(
    throwOnIoError: boolean,
    backupOnCorrupt: boolean,
  ): Promise<ChatRegistryFile> {
    let raw: string | null;
    try {
      const res = await readTextFileWithRetry(this.filePath, undefined, this.readFn);
      if (!res.exists || res.raw === null) {
        return emptyRegistry();
      }
      raw = res.raw;
    } catch (err) {
      if (throwOnIoError) {
        throw err;
      }
      return this.cachedData;
    }

    try {
      const parsed = JSON.parse(raw) as Partial<ChatRegistryFile>;
      if (!parsed || typeof parsed !== 'object') {
        return emptyRegistry();
      }
      const chats: Record<string, ChatRegistryEntry> = {};
      if (parsed.chats && typeof parsed.chats === 'object') {
        for (const [key, val] of Object.entries(parsed.chats)) {
          const normId = normalizeChatId(val?.chat_id ?? key);
          if (!normId || !val || typeof val !== 'object') continue;
          chats[normId] = {
            chat_id: normId,
            conversation_id: normalizeFullConversationId(val.conversation_id),
            chat_name: normalizeChatName(val.chat_name),
            name_source:
              val.name_source === 'api' ||
              val.name_source === 'prompt' ||
              val.name_source === 'custom'
                ? val.name_source
                : null,
            cwd: typeof val.cwd === 'string' && val.cwd.trim() ? val.cwd.trim() : null,
            injected_at:
              typeof val.injected_at === 'string' && val.injected_at.trim()
                ? val.injected_at
                : null,
            updated_at:
              typeof val.updated_at === 'string' && val.updated_at.trim()
                ? val.updated_at
                : new Date(0).toISOString(),
          };
        }
      }
      return {
        version: CHAT_REGISTRY_VERSION,
        active_chat_id: normalizeChatId(parsed.active_chat_id),
        active_updated_at:
          typeof parsed.active_updated_at === 'string' ? parsed.active_updated_at : null,
        chats,
      };
    } catch (err) {
      if (backupOnCorrupt) {
        const backupPath = path.join(this.dataDir, `chats.corrupt.${Date.now()}.json`);
        await fs.copyFile(this.filePath, backupPath).catch(() => {});
        process.stderr.write(
          `[subagent-hub] Warning: chat registry ${this.filePath} is corrupt (${err instanceof Error ? err.message : String(err)}); backed up to ${backupPath}.\n`,
        );
      }
      return emptyRegistry();
    }
  }

  private async writeDiskAtomic(payload: ChatRegistryFile): Promise<void> {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const json = JSON.stringify(payload, null, 2);
    const tmpPath = path.join(
      this.dataDir,
      `.chats.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`,
    );
    await fs.writeFile(tmpPath, json, { encoding: 'utf8', mode: 0o600 });

    try {
      for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
        try {
          await fs.rename(tmpPath, this.filePath);
          return;
        } catch (err) {
          if (!isTransientFsLockError(err) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]!));
        }
      }
    } catch (err) {
      if (isTransientFsLockError(err)) {
        await fs.writeFile(this.filePath, json, { encoding: 'utf8', mode: 0o600 });
        await fs.rm(tmpPath, { force: true }).catch(() => {});
      } else {
        await fs.rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
    }
  }
}
