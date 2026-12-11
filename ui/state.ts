import type {
  ActivityEvent,
  ActivityState,
  ChatInfo,
  LogEntry,
  TurnRecord,
  WorkerDetail,
  WorkerStatus,
} from '../src/types.js';

export type ActivityDisplayItem =
  | {
      type: 'event';
      key: string;
      event: ActivityEvent;
    }
  | {
      type: 'read_file_group';
      key: string;
      items: ActivityEvent[];
      state: ActivityState;
      errorCount: number;
      totalDurationSeconds: number | null;
      previewText: string;
    };

export function normalizePathSlashes(rawPath: string): string {
  return rawPath.trim().replace(/\\/g, '/');
}

export function resolveNormalizedPath(rawPath: string): string {
  const slashed = normalizePathSlashes(rawPath);
  if (!slashed) return '';

  const isWinDrive = /^[A-Za-z]:\//.test(slashed) || /^[A-Za-z]:$/.test(slashed);
  const prefix = isWinDrive
    ? `${slashed[0]!.toUpperCase()}:/`
    : slashed.startsWith('//')
      ? '//'
      : slashed.startsWith('/')
        ? '/'
        : '';

  const rest = isWinDrive
    ? slashed.slice(2).replace(/^\/+/, '')
    : prefix
      ? slashed.slice(prefix.length)
      : slashed;

  const stack: string[] = [];
  for (const seg of rest.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') {
        stack.pop();
      } else if (!prefix) {
        stack.push('..');
      }
    } else {
      stack.push(seg);
    }
  }

  return `${prefix}${stack.join('/')}`;
}

export function normalizeUiCwdKey(rawPath: string): string {
  const normalized = resolveNormalizedPath(rawPath);
  if (!normalized) return '';
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith('//')) {
    return normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Converts a local POSIX, Windows drive, or Windows UNC path into a standards-compliant
 * `file://` URI, encoding `#`, `?`, `%`, and spaces segment-by-segment.
 */
export function toFileUri(localPath: string): string {
  const normalized = normalizePathSlashes(localPath);
  if (!normalized) return 'file:///';

  // Windows UNC path: \\server\share\dir\file -> file://server/share/dir/file
  if (normalized.startsWith('//')) {
    const rest = normalized.replace(/^\/+/, '');
    const parts = rest.split('/').filter((s) => s.length > 0);
    if (parts.length === 0) return 'file:///';
    const host = parts[0]!;
    const encodedTail = parts
      .slice(1)
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `file://${host}/${encodedTail}`;
  }

  // Windows drive path: C:/Users/R&D#1/file.md -> file:///C:/Users/R%26D%231/file.md
  if (/^[A-Za-z]:(?:\/|$)/.test(normalized)) {
    const drive = normalized.slice(0, 2);
    const tail = normalized.slice(2).replace(/^\/+/, '');
    const encodedTail = tail
      ? tail
          .split('/')
          .filter((s) => s.length > 0)
          .map((seg) => encodeURIComponent(seg))
          .join('/')
      : '';
    return encodedTail ? `file:///${drive}/${encodedTail}` : `file:///${drive}/`;
  }

  // POSIX path: /Users/a/b#c.md -> file:///Users/a/b%23c.md
  const trimmed = normalized.replace(/^\/+/, '');
  const encoded = trimmed
    ? trimmed
        .split('/')
        .filter((s) => s.length > 0)
        .map((seg) => encodeURIComponent(seg))
        .join('/')
    : '';
  return `file:///${encoded}`;
}

/**
 * Strict local-only `file://` URI validator: rejects remote hosts (`file://evil.com/share`)
 * and UNC-in-pathname bypasses (`file:////evil.com/share` or `%5c%5cevil.com`) to prevent
 * SMB / Net-NTLMv2 credential leaks on Windows 11.
 */
export function isSafeFileUri(rawUri: string): boolean {
  try {
    const url = new URL(rawUri.trim());
    if (url.protocol !== 'file:') {
      return false;
    }
    if (url.hostname !== '') {
      return false;
    }
    if (url.pathname.startsWith('//')) {
      return false;
    }
    const decodedPath = decodeURIComponent(url.pathname);
    if (
      !decodedPath ||
      decodedPath.includes('\0') ||
      decodedPath.startsWith('//') ||
      decodedPath.startsWith('\\\\') ||
      decodedPath.startsWith('/\\\\') ||
      decodedPath.startsWith('/\\')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function fileUriToLocalPath(rawUri: string): string | null {
  if (!isSafeFileUri(rawUri)) {
    return null;
  }
  try {
    const url = new URL(rawUri.trim());
    let decoded = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:\//.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return resolveNormalizedPath(decoded);
  } catch {
    return null;
  }
}

export function isPathWithinBase(targetPath: string, baseDir: string): boolean {
  const normTarget = resolveNormalizedPath(targetPath);
  const normBase = resolveNormalizedPath(baseDir);
  if (!normTarget || !normBase) {
    return false;
  }
  const caseInsensitive = /^[A-Za-z]:\//.test(normTarget) || /^[A-Za-z]:\//.test(normBase);
  const cmpTarget = caseInsensitive ? normTarget.toLowerCase() : normTarget;
  const cmpBase = caseInsensitive ? normBase.toLowerCase() : normBase;

  if (cmpTarget === cmpBase) {
    return true;
  }
  const prefix = cmpBase.endsWith('/') ? cmpBase : `${cmpBase}/`;
  return cmpTarget.startsWith(prefix);
}

export function isFileUriAllowedForWorker(
  rawUri: string,
  workerCwd: string,
  reportPath?: string | null,
): boolean {
  const localPath = fileUriToLocalPath(rawUri);
  if (!localPath) {
    return false;
  }
  if (isPathWithinBase(localPath, workerCwd)) {
    return true;
  }
  if (reportPath) {
    const normReport = normalizeUiCwdKey(reportPath);
    const normTarget = normalizeUiCwdKey(localPath);
    if (normReport && normTarget === normReport) {
      return true;
    }
  }
  return false;
}

export function parseChatSelection(value: string): {
  chat_id?: string;
  cwd?: string;
} {
  if (value.startsWith('chat:')) {
    return { chat_id: value.slice('chat:'.length) };
  }
  if (value.startsWith('cwd:')) {
    return { cwd: value.slice('cwd:'.length) };
  }
  return {};
}

export function formatChatDisplayLabel(
  chat: Pick<ChatInfo, 'chat_id' | 'chat_name' | 'cwd'>,
  maxLen = 28,
): string {
  const named = chat.chat_name?.trim();
  if (named) {
    if (named.length <= maxLen) {
      return named;
    }
    return `${named.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }
  const shortId = chat.chat_id.slice(0, 8);
  const cwdTrimmed = chat.cwd?.trim();
  if (cwdTrimmed) {
    const parts = cwdTrimmed.replace(/[\\/]+$/, '').split(/[\\/]/);
    const base = parts[parts.length - 1];
    if (base) {
      const combined = `${base} · ${shortId}`;
      return combined.length <= maxLen
        ? combined
        : `${combined.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
    }
  }
  return `Chat ${shortId}`;
}

export function computeNextChatSelection(params: {
  currentValue: string;
  followActiveChat: boolean;
  activeChatId: string | null;
  explicitInitialChatId?: string | null;
  explicitInitialCwd?: string | null;
  isInitialLoad: boolean;
}): { nextValue: string; nextFollowActiveChat: boolean } {
  const {
    currentValue,
    followActiveChat,
    activeChatId,
    explicitInitialChatId,
    explicitInitialCwd,
    isInitialLoad,
  } = params;

  if (isInitialLoad) {
    if (explicitInitialCwd && !explicitInitialChatId) {
      return {
        nextValue: `cwd:${explicitInitialCwd}`,
        nextFollowActiveChat: false,
      };
    }
    if (explicitInitialChatId) {
      return {
        nextValue: `chat:${explicitInitialChatId}`,
        nextFollowActiveChat: !activeChatId || explicitInitialChatId === activeChatId,
      };
    }
    if (activeChatId) {
      return {
        nextValue: `chat:${activeChatId}`,
        nextFollowActiveChat: true,
      };
    }
    return {
      nextValue: '',
      nextFollowActiveChat: true,
    };
  }

  if (followActiveChat && activeChatId) {
    return {
      nextValue: `chat:${activeChatId}`,
      nextFollowActiveChat: true,
    };
  }

  return {
    nextValue: currentValue,
    nextFollowActiveChat: followActiveChat,
  };
}

export interface ChatMenuOption {
  value: string;
  group: 'primary' | 'chats' | 'workspaces';
  label: string;
  fullTitle: string;
  count: number | null;
  isActiveChat: boolean;
  isTemp?: boolean;
}

export function buildChatMenuOptions(params: {
  chats: ChatInfo[];
  cwds: string[];
  totalWorkers: number;
  cwdWorkerCounts?: Map<string, number>;
  activeChatId: string | null;
  selectedValue: string;
}): { options: ChatMenuOption[]; resolvedValue: string } {
  const { chats, cwds, totalWorkers, cwdWorkerCounts, activeChatId, selectedValue } = params;
  const options: ChatMenuOption[] = [];

  const activeChat = chats.find((c) => c.is_active);
  const otherChats = chats.filter((c) => !c.is_active);

  if (activeChat) {
    const label = formatChatDisplayLabel(activeChat, 34);
    options.push({
      value: `chat:${activeChat.chat_id}`,
      group: 'primary',
      label,
      fullTitle: `${activeChat.chat_name || label} [${activeChat.chat_id}]`,
      count: activeChat.worker_count,
      isActiveChat: true,
    });
  }

  options.push({
    value: '',
    group: 'primary',
    label: 'All chats',
    fullTitle: `All chats (${totalWorkers})`,
    count: totalWorkers,
    isActiveChat: false,
  });

  for (const c of otherChats) {
    const label = formatChatDisplayLabel(c, 34);
    options.push({
      value: `chat:${c.chat_id}`,
      group: 'chats',
      label,
      fullTitle: `${c.chat_name || label} [${c.chat_id}]`,
      count: c.worker_count,
      isActiveChat: false,
    });
  }

  for (const dir of cwds) {
    const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/);
    const base = parts[parts.length - 1] || dir;
    const key = normalizeUiCwdKey(dir);
    options.push({
      value: `cwd:${dir}`,
      group: 'workspaces',
      label: base,
      fullTitle: dir,
      count: cwdWorkerCounts?.get(key) ?? null,
      isActiveChat: false,
    });
  }

  let resolvedValue = selectedValue;
  let hasOption = options.some((o) => o.value === resolvedValue);
  if (!hasOption && resolvedValue.startsWith('cwd:')) {
    const targetKey = normalizeUiCwdKey(resolvedValue.slice(4));
    const matched = options.find(
      (o) => o.value.startsWith('cwd:') && normalizeUiCwdKey(o.value.slice(4)) === targetKey,
    );
    if (matched) {
      resolvedValue = matched.value;
      hasOption = true;
    }
  }

  if (resolvedValue && !hasOption) {
    if (resolvedValue.startsWith('chat:')) {
      const rawId = resolvedValue.slice(5);
      const isCur = rawId === activeChatId;
      options.unshift({
        value: resolvedValue,
        group: 'primary',
        label: `Chat ${rawId.slice(0, 8)}`,
        fullTitle: `Chat ${rawId}`,
        count: 0,
        isActiveChat: isCur,
        isTemp: true,
      });
    } else if (resolvedValue.startsWith('cwd:')) {
      const rawDir = resolvedValue.slice(4);
      const parts = rawDir.replace(/[\\/]+$/, '').split(/[\\/]/);
      const base = parts[parts.length - 1] || rawDir;
      options.push({
        value: resolvedValue,
        group: 'workspaces',
        label: base,
        fullTitle: rawDir,
        count: 0,
        isActiveChat: false,
        isTemp: true,
      });
    }
  }

  return { options, resolvedValue };
}

export interface DetailTurnView {
  totalTurns: number;
  priorTurns: TurnRecord[];
  latestTurn: TurnRecord | null;
  latestTurnNum: number;
  latestPrompt: string;
  responseText: string;
  detailBehindTurn: boolean;
}

/**
 * Splits worker turn history cleanly between collapsed prior turns (Turn 1..N-1) and the latest
 * turn. When `detail` is temporarily behind `worker.turn_count` (e.g., an external
 * `continue_subagent` started Turn N before `get_subagent_result` returns), moves all loaded
 * turns into `priorTurns` and hides the stale Turn N-1 response so it is never mislabeled as
 * live streaming output for Turn N (NEW-P1-1).
 */
export function resolveDetailTurnView(params: {
  workerTurnCount: number;
  workerPromptPreview: string;
  detail: Pick<WorkerDetail, 'turn_count' | 'turns' | 'final_response'> | null;
}): DetailTurnView {
  const { workerTurnCount, workerPromptPreview, detail } = params;
  const safeWorkerTurns = Math.max(1, workerTurnCount || 1);

  if (!detail) {
    return {
      totalTurns: safeWorkerTurns,
      priorTurns: [],
      latestTurn: null,
      latestTurnNum: safeWorkerTurns,
      latestPrompt: workerPromptPreview,
      responseText: '',
      detailBehindTurn: false,
    };
  }

  const turns = Array.isArray(detail.turns) ? detail.turns : [];
  const detailTurnCount = Math.max(turns.length, detail.turn_count || 1);
  if (detailTurnCount < safeWorkerTurns) {
    return {
      totalTurns: safeWorkerTurns,
      priorTurns: turns,
      latestTurn: null,
      latestTurnNum: safeWorkerTurns,
      latestPrompt: workerPromptPreview,
      responseText: '',
      detailBehindTurn: true,
    };
  }

  const totalTurns = Math.max(detailTurnCount, safeWorkerTurns);
  const priorTurns = turns.length > 1 ? turns.slice(0, -1) : [];
  const latestTurn = turns.length > 0 ? turns[turns.length - 1]! : null;
  const latestTurnNum = latestTurn?.turn ?? totalTurns;

  return {
    totalTurns,
    priorTurns,
    latestTurn,
    latestTurnNum,
    latestPrompt: latestTurn?.prompt ?? workerPromptPreview,
    responseText: detail.final_response ?? '',
    detailBehindTurn: false,
  };
}

export function shouldResetTurnDisclosure(
  lastSeenTurnCount: number,
  currentTurnCount: number,
): boolean {
  return lastSeenTurnCount > 0 && currentTurnCount > lastSeenTurnCount;
}

export function filterActivityForTurn(
  events: ActivityEvent[],
  turnNumber: number,
  totalTurns: number,
): ActivityEvent[] {
  if (totalTurns <= 1) {
    return events;
  }
  return events.filter((evt) => (evt.turn ?? 1) === turnNumber);
}

export function summarizeTurnPrompt(prompt: string, maxLen = 76): string {
  const firstLine =
    prompt
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/^[\s#>*`-]+/, '').trim())
      .find((line) => line.length > 0) ?? '';
  const collapsed = firstLine.replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return '(empty prompt)';
  }
  if (collapsed.length <= maxLen) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export function computeStepsSummaryLabel(params: {
  status: WorkerStatus;
  logicalStepCount: number;
  currentAction: string;
  elapsedLabel: string;
}): { primary: string; secondary: string } {
  const { status, logicalStepCount, currentAction, elapsedLabel } = params;
  const stepText =
    logicalStepCount === 1 ? '1 step' : `${logicalStepCount} steps`;

  if (status === 'running') {
    return {
      primary: logicalStepCount > 0 ? stepText : 'Running',
      secondary: currentAction || 'Working…',
    };
  }
  if (status === 'failed') {
    return {
      primary: logicalStepCount > 0 ? `Failed · ${stepText}` : 'Failed',
      secondary: currentAction || elapsedLabel,
    };
  }
  if (status === 'stopped') {
    return {
      primary: logicalStepCount > 0 ? `Stopped · ${stepText}` : 'Stopped',
      secondary: elapsedLabel,
    };
  }
  return {
    primary: logicalStepCount > 0 ? stepText : 'Completed',
    secondary: elapsedLabel,
  };
}

/**
 * Determines whether the latest turn's Steps disclosure should be open:
 * - While running: starts collapsed as a live shimmering 1-line strip; user can expand/collapse freely.
 * - On `running -> completed`: auto-collapses so the Markdown response takes center stage.
 * - On `failed` (initial or transition): auto-opens so errors are immediately visible.
 * - Otherwise preserves `currentlyOpen` across background polls.
 */
export function computeStepsAutoOpen(params: {
  status: WorkerStatus;
  prevStatus: WorkerStatus | null;
  currentlyOpen: boolean;
  initialized: boolean;
}): boolean {
  const { status, prevStatus, currentlyOpen, initialized } = params;
  if (!initialized) {
    return status === 'failed';
  }
  if (prevStatus === 'running' && status === 'completed') {
    return false;
  }
  if (prevStatus !== 'failed' && status === 'failed') {
    return true;
  }
  return currentlyOpen;
}

export function didCursorReset(
  afterSeq: number,
  serverNextSeq: number | undefined,
): boolean {
  return afterSeq > 0 && typeof serverNextSeq === 'number' && serverNextSeq < afterSeq;
}

export function shouldRefreshRawOnTabSwitch(
  rawLogsCount: number,
  rawLogsCursor: number,
  serverRawLogsNextSeq: number | undefined,
): boolean {
  if (rawLogsCount === 0) {
    return true;
  }
  if (typeof serverRawLogsNextSeq === 'number' && serverRawLogsNextSeq !== rawLogsCursor) {
    return true;
  }
  return false;
}

function shortFileLabel(detail: string | undefined): string {
  if (!detail) return '';
  const cleaned = detail.trim().replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

/**
 * Deduplicates `(turn, kind, step_index)` updates in-place, then collapses ONLY consecutive
 * `read_file` tool calls (runs of >= 2) into a single collapsible summary group.
 */
export function groupActivityEvents(events: ActivityEvent[]): ActivityDisplayItem[] {
  const collapsed: Array<{ key: string; event: ActivityEvent }> = [];
  const stepToIndex = new Map<string, number>();

  for (const evt of events) {
    const canDedupe =
      evt.step_index !== undefined &&
      (evt.kind === 'tool' || evt.kind === 'subagent' || evt.kind === 'response');
    if (canDedupe) {
      const stepKey = `${evt.turn ?? 1}:${evt.kind}:${evt.step_index}`;
      const existingIdx = stepToIndex.get(stepKey);
      if (existingIdx !== undefined) {
        const firstSeq = collapsed[existingIdx]!.event.seq;
        collapsed[existingIdx] = {
          key: collapsed[existingIdx]!.key,
          event: { ...evt, seq: firstSeq },
        };
        continue;
      }
      stepToIndex.set(stepKey, collapsed.length);
      collapsed.push({ key: stepKey, event: evt });
    } else {
      collapsed.push({ key: `seq:${evt.seq}`, event: evt });
    }
  }

  const out: ActivityDisplayItem[] = [];
  let i = 0;
  while (i < collapsed.length) {
    const cur = collapsed[i]!;
    if (cur.event.kind === 'tool' && cur.event.label === 'read_file') {
      let j = i + 1;
      while (
        j < collapsed.length &&
        collapsed[j]!.event.kind === 'tool' &&
        collapsed[j]!.event.label === 'read_file'
      ) {
        j += 1;
      }
      const runLen = j - i;
      if (runLen >= 2) {
        const runItems = collapsed.slice(i, j).map((c) => c.event);
        let errorCount = 0;
        let hasActive = false;
        let durSum = 0;
        let hasDur = false;
        for (const item of runItems) {
          if (item.state === 'error') errorCount += 1;
          if (item.state === 'active') hasActive = true;
          if (typeof item.duration_seconds === 'number' && Number.isFinite(item.duration_seconds)) {
            durSum += item.duration_seconds;
            hasDur = true;
          }
        }
        const groupState: ActivityState =
          errorCount > 0 ? 'error' : hasActive ? 'active' : 'done';
        const firstFile = shortFileLabel(runItems[0]?.detail);
        const lastFile = shortFileLabel(runItems[runItems.length - 1]?.detail);
        const previewText =
          firstFile && lastFile && firstFile !== lastFile
            ? `${firstFile} … ${lastFile}`
            : firstFile || lastFile || '';
        out.push({
          type: 'read_file_group',
          key: `rfgrp:${runItems[0]!.turn ?? 1}:${runItems[0]!.seq}`,
          items: runItems,
          state: groupState,
          errorCount,
          totalDurationSeconds: hasDur ? durSum : null,
          previewText,
        });
        i = j;
        continue;
      }
    }

    out.push({
      type: 'event',
      key: cur.key,
      event: cur.event,
    });
    i += 1;
  }

  return out;
}

export function isStaleDetailResponse(requestSeq: number, latestWorkerRequestSeq: number): boolean {
  return requestSeq !== latestWorkerRequestSeq;
}

/**
 * Appends incremental raw log lines into a bounded ring array while keeping `renderedRawLogCount`
 * in sync when older head entries are evicted (prevents DOM freeze once buffer hits 500 lines).
 */
export function mergeIncrementalRawLogs(
  existing: LogEntry[],
  incoming: LogEntry[],
  renderedCount: number,
  maxLines: number,
  gap?: number,
): { rawLogs: LogEntry[]; renderedRawLogCount: number } {
  const next = existing.slice();
  if (typeof gap === 'number' && gap > 0) {
    const baseSeq = incoming[0]?.seq ?? (existing[existing.length - 1]?.seq ?? 0) + gap;
    next.push({
      seq: Math.max(0, baseSeq - 1),
      ts: new Date().toISOString(),
      stream: 'system',
      text: `… ${gap} raw log line(s) dropped between polls …`,
    });
  }
  for (const entry of incoming) {
    next.push(entry);
  }
  let nextRendered = Math.min(renderedCount, existing.length);
  if (next.length > maxLines) {
    const overflow = next.length - maxLines;
    next.splice(0, overflow);
    nextRendered = Math.max(0, nextRendered - overflow);
  }
  return {
    rawLogs: next,
    renderedRawLogCount: nextRendered,
  };
}
