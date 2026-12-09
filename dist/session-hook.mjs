#!/usr/bin/env node

// src/chat-registry.ts
import fs2 from "node:fs/promises";
import path3 from "node:path";

// src/file-lock.ts
import fs from "node:fs/promises";
import path from "node:path";
var DEFAULT_READ_RETRY_DELAYS_MS = [20, 50, 120];
var PID_LIVENESS_GRACE_MS = 250;
function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err?.code;
    return code === "EPERM";
  }
}
function isTransientFsLockError(err) {
  const code = err?.code;
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}
async function withExclusiveFileLock(lockPath, options, task) {
  await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 448 });
  const deadline = Date.now() + Math.max(10, options.timeoutMs);
  const checkAlive = options.isPidAlive ?? isProcessAlive;
  let lockHandle = null;
  while (Date.now() < deadline) {
    try {
      lockHandle = await fs.open(lockPath, "wx", 384);
      await lockHandle.writeFile(`${process.pid}
`, "utf8").catch(() => {
      });
      break;
    } catch (err) {
      const code = err?.code;
      if (code !== "EEXIST" && !isTransientFsLockError(err)) {
        throw err;
      }
      if (code === "EEXIST") {
        try {
          const stat = await fs.stat(lockPath);
          const ageMs = Date.now() - stat.mtimeMs;
          let shouldReclaim = ageMs > options.staleMs;
          if (!shouldReclaim && ageMs >= PID_LIVENESS_GRACE_MS) {
            try {
              const rawPid = (await fs.readFile(lockPath, "utf8")).trim();
              const holderPid = Number.parseInt(rawPid, 10);
              if (Number.isInteger(holderPid) && holderPid > 0 && holderPid !== process.pid && !checkAlive(holderPid)) {
                shouldReclaim = true;
              }
            } catch {
            }
          }
          if (shouldReclaim) {
            const stolenPath = `${lockPath}.stale.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}`;
            try {
              await fs.rename(lockPath, stolenPath);
              await fs.rm(stolenPath, { force: true }).catch(() => {
              });
              continue;
            } catch {
            }
          }
        } catch {
          continue;
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        break;
      }
      const jitter = Math.min(remaining, 12 + Math.floor(Math.random() * 20));
      await new Promise((resolve) => setTimeout(resolve, jitter));
    }
  }
  if (!lockHandle) {
    throw new Error(`Timed out waiting for exclusive file lock (${options.timeoutMs}ms): ${lockPath}`);
  }
  try {
    return await task();
  } finally {
    await lockHandle.close().catch(() => {
    });
    await fs.rm(lockPath, { force: true }).catch(() => {
    });
  }
}
async function readTextFileWithRetry(filePath, retryDelaysMs = DEFAULT_READ_RETRY_DELAYS_MS, readFn = (p) => fs.readFile(p, "utf8")) {
  let lastError;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    try {
      const raw = await readFn(filePath);
      return { exists: true, raw };
    } catch (err) {
      const code = err?.code;
      if (code === "ENOENT") {
        return { exists: false, raw: null };
      }
      lastError = err;
      if (!isTransientFsLockError(err) || attempt >= retryDelaysMs.length) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]));
    }
  }
  throw lastError;
}

// src/path-resolver.ts
import path2 from "node:path";
function getEnvCaseInsensitive(env, key) {
  if (env[key] !== void 0) {
    return env[key];
  }
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper) {
      return v;
    }
  }
  return void 0;
}
function normalizeCwdPath(rawPath, platform = process.platform) {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (platform === "win32") {
    let resolved2 = path2.win32.resolve(trimmed);
    if (/^[a-z]:\\/.test(resolved2)) {
      resolved2 = `${resolved2[0].toUpperCase()}${resolved2.slice(1)}`;
    }
    if (resolved2.length > 3 && resolved2.endsWith("\\") && !resolved2.startsWith("\\\\")) {
      resolved2 = resolved2.replace(/\\+$/, "");
    }
    return resolved2;
  }
  const resolved = path2.posix.resolve(trimmed);
  return resolved.length > 1 ? resolved.replace(/\/+$/, "") : resolved;
}

// src/redact.ts
var SECRET_PATTERNS = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]"
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi,
    replacement: "$1[REDACTED]"
  },
  {
    pattern: /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replacement: "[REDACTED_API_KEY]"
  },
  {
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: "[REDACTED_GITHUB_TOKEN]"
  },
  {
    pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
    replacement: "[REDACTED_GITLAB_TOKEN]"
  },
  {
    pattern: /\bhf_[A-Za-z0-9]{20,}\b/g,
    replacement: "[REDACTED_HF_TOKEN]"
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{25,}\b/g,
    replacement: "[REDACTED_GOOGLE_KEY]"
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: "[REDACTED_AWS_KEY]"
  },
  {
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replacement: "[REDACTED_SLACK_TOKEN]"
  },
  {
    pattern: /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi,
    replacement: "$1[REDACTED]@"
  },
  {
    pattern: /([?&](?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret|token|key)=)[^&\s"'<>]+/gi,
    replacement: "$1[REDACTED]"
  },
  {
    pattern: /(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|secret[_-]?key|private[_-]?key)\s*[:=]\s*["']?)[^\s"',;}{]+/gi,
    replacement: "$1[REDACTED]"
  }
];
function redactSecrets(input) {
  if (!input) {
    return input;
  }
  let output = input;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    output = output.replace(pattern, replacement);
  }
  return output;
}

// src/chat-registry.ts
var CHAT_REGISTRY_VERSION = 1;
var MAX_REGISTERED_CHATS = 200;
var CHAT_LOCK_STALE_MS = 1e4;
var CHAT_LOCK_TIMEOUT_MS = 2e3;
var COARSE_MTIME_WINDOW_MS = 50;
var RENAME_RETRY_DELAYS_MS = [20, 50, 120];
var LOOPBACK_ADDR_RE = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i;
var UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var SAFE_CHAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
var SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{3,127}$/;
var TRIVIAL_PROMPT_RE = /^(?:[A-Za-z0-9]|ok|yes|no|sure|go|done|continue|好的|可以|行|嗯|继续|好)$/i;
function normalizeChatId(raw) {
  if (typeof raw !== "string") {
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
    return trimmed.replace(/-/g, "").slice(0, 12).toLowerCase();
  }
  if (!SAFE_CHAT_ID_RE.test(trimmed)) {
    return null;
  }
  if (trimmed in Object.prototype) {
    return null;
  }
  if (/^[0-9A-Fa-f]{8,32}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  return trimmed.slice(0, 80);
}
function normalizeFullConversationId(raw) {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_CONVERSATION_ID_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}
function normalizeChatName(raw, maxLen = 64) {
  if (typeof raw !== "string") {
    return null;
  }
  const redacted = redactSecrets(raw).replace(/\s+/g, " ").trim();
  if (!redacted) {
    return null;
  }
  if (redacted.length <= maxLen) {
    return redacted;
  }
  return `${redacted.slice(0, Math.max(1, maxLen - 1)).trimEnd()}\u2026`;
}
function deriveChatNameFromPrompt(rawInput, maxLen = 36) {
  if (typeof rawInput !== "string") {
    return null;
  }
  let text = redactSecrets(rawInput).replace(/\r\n?/g, "\n").trim();
  if (!text) {
    return null;
  }
  const slashStripped = text.replace(/^\/[A-Za-z0-9._-]+(?:\s+|$)/, "").trim();
  if (slashStripped) {
    text = slashStripped;
  }
  const firstLine = text.split("\n").map((line) => line.replace(/^[\s#>*`-]+/, "").trim()).find((line) => line.length > 0) ?? "";
  const collapsed = firstLine.replace(/\s+/g, " ").trim();
  if (!collapsed || TRIVIAL_PROMPT_RE.test(collapsed)) {
    return null;
  }
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}\u2026`;
}
function isLoopbackLsAddress(address) {
  if (!address) {
    return false;
  }
  const match = LOOPBACK_ADDR_RE.exec(address.trim());
  if (!match) {
    return false;
  }
  const port = Number.parseInt(match[1] ?? "", 10);
  return Number.isFinite(port) && port >= 1 && port <= 65535;
}
async function fetchConversationTitleFromApi(conversationId, options = {}) {
  const env = options.env ?? process.env;
  const addr = getEnvCaseInsensitive(env, "ANTIGRAVITY_LS_ADDRESS")?.trim();
  const csrf = getEnvCaseInsensitive(env, "ANTIGRAVITY_CSRF_TOKEN")?.trim();
  if (!addr || !csrf || !isLoopbackLsAddress(addr)) {
    return null;
  }
  const safeConvId = normalizeFullConversationId(conversationId);
  if (!safeConvId) {
    return null;
  }
  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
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
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrf
        },
        body: JSON.stringify({ conversationId: safeConvId }),
        signal: controller.signal
      }
    );
    if (!response.ok) {
      return null;
    }
    const data = await response.json();
    const conv = data.conversation ?? data;
    const rawTitle = typeof conv?.annotations?.title === "string" && conv.annotations.title.trim() || typeof conv?.state?.summary === "string" && conv.state.summary.trim() || "";
    return normalizeChatName(rawTitle);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
function getChatEntry(chats, chatId) {
  if (!chats || !chatId || !Object.hasOwn(chats, chatId)) {
    return void 0;
  }
  return chats[chatId];
}
function emptyRegistry() {
  return {
    version: CHAT_REGISTRY_VERSION,
    active_chat_id: null,
    active_updated_at: null,
    chats: {}
  };
}
function parseTimestamp(value) {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}
function shouldReplaceChatName(existingName, existingSource, incomingName, incomingSource) {
  if (!incomingName) {
    return false;
  }
  if (!existingName) {
    return true;
  }
  if (incomingSource === "custom") {
    return true;
  }
  if (incomingSource === "api") {
    return existingSource !== "custom";
  }
  return existingSource === null;
}
function pruneChatsMap(chats, activeChatId) {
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
  const next = {};
  for (const entry of kept) {
    next[entry.chat_id] = entry;
  }
  return next;
}
var ChatRegistry = class {
  filePath;
  dataDir;
  platform;
  env;
  lockTimeoutMs;
  lockStaleMs;
  isPidAlive;
  readFn;
  cachedStatSig = "";
  cachedData = emptyRegistry();
  cachedJson = JSON.stringify(emptyRegistry());
  registryRevision = 0;
  lastApiRefreshAtMs = 0;
  constructor(dataDir, options = {}) {
    this.dataDir = path3.resolve(dataDir);
    this.filePath = path3.join(this.dataDir, options.fileName ?? "chats.json");
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.lockTimeoutMs = options.lockTimeoutMs ?? CHAT_LOCK_TIMEOUT_MS;
    this.lockStaleMs = options.lockStaleMs ?? CHAT_LOCK_STALE_MS;
    this.isPidAlive = options.isPidAlive;
    this.readFn = options.readFn;
  }
  get revision() {
    return this.registryRevision;
  }
  getCached() {
    return this.cachedData;
  }
  commitCache(next, statSig) {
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
  async readFresh() {
    let statSig = "";
    let withinCoarseWindow = false;
    try {
      const stat = await fs2.stat(this.filePath);
      statSig = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
      withinCoarseWindow = Math.abs(Date.now() - stat.mtimeMs) < COARSE_MTIME_WINDOW_MS;
    } catch (err) {
      const code = err?.code;
      if (code === "ENOENT") {
        const changed = this.commitCache(emptyRegistry(), "ENOENT");
        return { data: this.cachedData, changed, revision: this.registryRevision };
      }
      return { data: this.cachedData, changed: false, revision: this.registryRevision };
    }
    if (!withinCoarseWindow && statSig === this.cachedStatSig) {
      return { data: this.cachedData, changed: false, revision: this.registryRevision };
    }
    try {
      const parsed = await this.readDisk(false, false);
      const changed = this.commitCache(parsed, withinCoarseWindow ? "" : statSig);
      return { data: this.cachedData, changed, revision: this.registryRevision };
    } catch {
      return { data: this.cachedData, changed: false, revision: this.registryRevision };
    }
  }
  async upsert(input) {
    const normalizedId = normalizeChatId(input.chatId);
    if (!normalizedId) {
      throw new Error(`Invalid chatId: ${String(input.chatId)}`);
    }
    const nowIso = input.nowIso ?? (/* @__PURE__ */ new Date()).toISOString();
    const fullConvId = normalizeFullConversationId(input.conversationId);
    const normalizedName = normalizeChatName(input.chatName);
    const normalizedCwd = input.cwd?.trim() ? normalizeCwdPath(input.cwd.trim(), this.platform) : null;
    let resultEntry;
    let wasAlreadyInjected = false;
    let resultData;
    await withExclusiveFileLock(
      path3.join(this.dataDir, ".chats.lock"),
      {
        staleMs: this.lockStaleMs,
        timeoutMs: this.lockTimeoutMs,
        isPidAlive: this.isPidAlive
      },
      async () => {
        const current = await this.readDisk(true, true);
        const existing = getChatEntry(current.chats, normalizedId);
        wasAlreadyInjected = Boolean(existing?.injected_at);
        const nextName = shouldReplaceChatName(
          existing?.chat_name ?? null,
          existing?.name_source ?? null,
          normalizedName,
          input.nameSource ?? null
        ) ? normalizedName : existing?.chat_name ?? null;
        const nextSource = nextName === normalizedName && normalizedName !== null ? input.nameSource ?? existing?.name_source ?? null : existing?.name_source ?? null;
        const nextCwd = input.preserveExistingCwd ? existing?.cwd ?? normalizedCwd ?? null : normalizedCwd ?? existing?.cwd ?? null;
        const entry = {
          chat_id: normalizedId,
          conversation_id: fullConvId ?? existing?.conversation_id ?? null,
          chat_name: nextName,
          name_source: nextSource,
          cwd: nextCwd,
          injected_at: existing?.injected_at ?? (input.markInjected ? nowIso : null),
          updated_at: nowIso
        };
        const nextActiveId = input.markActive ? normalizedId : current.active_chat_id;
        const nextActiveAt = input.markActive ? nowIso : current.active_updated_at;
        const nextChats = pruneChatsMap(
          {
            ...current.chats,
            [normalizedId]: entry
          },
          nextActiveId
        );
        const payload = {
          version: CHAT_REGISTRY_VERSION,
          active_chat_id: nextActiveId,
          active_updated_at: nextActiveAt,
          chats: nextChats
        };
        await this.writeDiskAtomic(payload);
        this.commitCache(payload, "");
        resultEntry = entry;
        resultData = payload;
      }
    );
    return {
      data: resultData,
      entry: resultEntry,
      wasAlreadyInjected
    };
  }
  /**
   * Lazily refreshes missing or stale conversation titles via Antigravity's local ConversationService
   * (throttled to 15s and completely no-op when ANTIGRAVITY_LS_ADDRESS / CSRF env vars are absent).
   */
  async refreshActiveTitleFromApi(options = {}) {
    const addr = getEnvCaseInsensitive(this.env, "ANTIGRAVITY_LS_ADDRESS")?.trim();
    const csrf = getEnvCaseInsensitive(this.env, "ANTIGRAVITY_CSRF_TOKEN")?.trim();
    if (!addr || !csrf || !isLoopbackLsAddress(addr)) {
      return false;
    }
    const now = Date.now();
    if (!options.force && now - this.lastApiRefreshAtMs < 15e3) {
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
      fetchFn: options.fetchFn
    });
    if (!apiTitle || apiTitle === entry.chat_name) {
      return false;
    }
    await this.upsert({
      chatId: activeId,
      conversationId: entry.conversation_id,
      chatName: apiTitle,
      nameSource: "api",
      markActive: false
    });
    return true;
  }
  async readDisk(throwOnIoError, backupOnCorrupt) {
    let raw;
    try {
      const res = await readTextFileWithRetry(this.filePath, void 0, this.readFn);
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
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") {
        return emptyRegistry();
      }
      const chats = {};
      if (parsed.chats && typeof parsed.chats === "object") {
        for (const [key, val] of Object.entries(parsed.chats)) {
          const normId = normalizeChatId(val?.chat_id ?? key);
          if (!normId || !val || typeof val !== "object") continue;
          chats[normId] = {
            chat_id: normId,
            conversation_id: normalizeFullConversationId(val.conversation_id),
            chat_name: normalizeChatName(val.chat_name),
            name_source: val.name_source === "api" || val.name_source === "prompt" || val.name_source === "custom" ? val.name_source : null,
            cwd: typeof val.cwd === "string" && val.cwd.trim() ? val.cwd.trim() : null,
            injected_at: typeof val.injected_at === "string" && val.injected_at.trim() ? val.injected_at : null,
            updated_at: typeof val.updated_at === "string" && val.updated_at.trim() ? val.updated_at : (/* @__PURE__ */ new Date(0)).toISOString()
          };
        }
      }
      return {
        version: CHAT_REGISTRY_VERSION,
        active_chat_id: normalizeChatId(parsed.active_chat_id),
        active_updated_at: typeof parsed.active_updated_at === "string" ? parsed.active_updated_at : null,
        chats
      };
    } catch (err) {
      if (backupOnCorrupt) {
        const backupPath = path3.join(this.dataDir, `chats.corrupt.${Date.now()}.json`);
        await fs2.copyFile(this.filePath, backupPath).catch(() => {
        });
        process.stderr.write(
          `[subagent-hub] Warning: chat registry ${this.filePath} is corrupt (${err instanceof Error ? err.message : String(err)}); backed up to ${backupPath}.
`
        );
      }
      return emptyRegistry();
    }
  }
  async writeDiskAtomic(payload) {
    await fs2.mkdir(this.dataDir, { recursive: true, mode: 448 });
    const json = JSON.stringify(payload, null, 2);
    const tmpPath = path3.join(
      this.dataDir,
      `.chats.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
    );
    await fs2.writeFile(tmpPath, json, { encoding: "utf8", mode: 384 });
    try {
      for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt += 1) {
        try {
          await fs2.rename(tmpPath, this.filePath);
          return;
        } catch (err) {
          if (!isTransientFsLockError(err) || attempt >= RENAME_RETRY_DELAYS_MS.length) {
            throw err;
          }
          await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
        }
      }
    } catch (err) {
      if (isTransientFsLockError(err)) {
        await fs2.writeFile(this.filePath, json, { encoding: "utf8", mode: 384 });
        await fs2.rm(tmpPath, { force: true }).catch(() => {
        });
      } else {
        await fs2.rm(tmpPath, { force: true }).catch(() => {
        });
        throw err;
      }
    }
  }
};

// src/config.ts
function isValidDataDir(candidate) {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (/\$\{[^}]+\}/.test(trimmed)) return false;
  return true;
}
function resolveDataDir(argv, env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--data-dir=")) {
      const val = arg.slice("--data-dir=".length).trim();
      if (isValidDataDir(val)) return val;
    } else if (arg === "--data-dir") {
      const next = (argv[i + 1] ?? "").trim();
      if (isValidDataDir(next)) return next;
    }
  }
  const explicitEnv = getEnvCaseInsensitive(env, "SUBAGENT_HUB_DATA_DIR")?.trim();
  if (explicitEnv && isValidDataDir(explicitEnv)) {
    return explicitEnv;
  }
  const pluginData = getEnvCaseInsensitive(env, "PLUGIN_DATA")?.trim();
  if (pluginData && isValidDataDir(pluginData)) {
    return pluginData;
  }
  return void 0;
}

// src/session-hook-core.ts
function isChildSubagentEnv(env) {
  const childMarker = getEnvCaseInsensitive(env, "SUBAGENT_HUB_CHILD")?.trim();
  if (childMarker === "1" || childMarker?.toLowerCase() === "true") {
    return true;
  }
  const depthRaw = getEnvCaseInsensitive(env, "SUBAGENT_HUB_DEPTH")?.trim();
  if (depthRaw) {
    const depth = Number.parseInt(depthRaw, 10);
    if (Number.isFinite(depth) && depth > 0) {
      return true;
    }
  }
  return false;
}
function buildInjectedNotice(chatId) {
  return `[subagent-hub] Current chat_id: "${chatId}". Pass chat_id: "${chatId}" when calling spawn_subagent, list_subagents, or open_subagent_panel so subagents created in this conversation stay grouped cleanly.`;
}
async function handleLifecycleHook(rawInput, options = {}) {
  const env = options.env ?? process.env;
  if (isChildSubagentEnv(env)) {
    return {};
  }
  if (!rawInput || !rawInput.trim()) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object") {
    return {};
  }
  const obj = parsed;
  const eventName = typeof obj.hookEventName === "string" ? obj.hookEventName : "SessionStart";
  if (eventName === "PreInvocation") {
    const rawInv = obj.invocationNum;
    const parsedInv = typeof rawInv === "number" && Number.isFinite(rawInv) ? rawInv : typeof rawInv === "string" && /^\d+$/.test(rawInv.trim()) ? Number.parseInt(rawInv.trim(), 10) : 0;
    if (parsedInv > 0) {
      return {};
    }
  }
  const fullConversationId = normalizeFullConversationId(obj.conversationId);
  const chatId = fullConversationId ? normalizeChatId(fullConversationId) : null;
  if (!chatId || !fullConversationId) {
    return {};
  }
  const cwd = typeof obj.cwd === "string" && obj.cwd.trim() ? obj.cwd.trim() : Array.isArray(obj.workspacePaths) && typeof obj.workspacePaths[0] === "string" ? obj.workspacePaths[0].trim() : null;
  const dataDir = options.dataDir ?? resolveDataDir([], env);
  if (!dataDir) {
    if (eventName === "SessionStart") {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: buildInjectedNotice(chatId)
            }
          }
        ]
      };
    }
    return {};
  }
  let resolvedName = await fetchConversationTitleFromApi(fullConversationId, {
    env,
    timeoutMs: options.apiTimeoutMs ?? 350,
    fetchFn: options.fetchFn
  });
  let nameSource = resolvedName ? "api" : null;
  if (!resolvedName && typeof obj.lastUserInput === "string") {
    const promptTitle = deriveChatNameFromPrompt(obj.lastUserInput);
    if (promptTitle) {
      resolvedName = promptTitle;
      nameSource = "prompt";
    }
  }
  const registry = new ChatRegistry(dataDir, {
    platform: options.platform ?? process.platform,
    env
  });
  let wasAlreadyInjected = false;
  try {
    const res = await registry.upsert({
      chatId,
      conversationId: fullConversationId,
      chatName: resolvedName,
      nameSource,
      cwd,
      markActive: true,
      markInjected: true
    });
    wasAlreadyInjected = res.wasAlreadyInjected;
  } catch {
    return eventName === "SessionStart" ? {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: buildInjectedNotice(chatId)
          }
        }
      ]
    } : {};
  }
  if (wasAlreadyInjected) {
    return {};
  }
  if (eventName === "PreInvocation") {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: buildInjectedNotice(chatId)
          }
        }
      ],
      terminationBehavior: ""
    };
  }
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: buildInjectedNotice(chatId)
        }
      }
    ]
  };
}

// src/session-hook.ts
async function main() {
  let raw = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  const out = await handleLifecycleHook(raw, { env: process.env });
  process.stdout.write(`${JSON.stringify(out)}
`);
}
main().catch(() => {
  process.stdout.write("{}\n");
  process.exit(0);
});
