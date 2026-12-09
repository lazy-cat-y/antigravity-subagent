import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import type {
  ActivityEvent,
  ChatInfo,
  LogEntry,
  PanelCounts,
  TurnRecord,
  WorkerDetail,
  WorkerStatus,
  WorkerSummary,
} from '../src/types.js';
import { escapeHtml, renderSafeMarkdown } from './markdown.js';
import {
  computeNextChatSelection,
  didCursorReset,
  formatChatDisplayLabel,
  groupActivityEvents,
  isFileUriAllowedForWorker,
  isStaleDetailResponse,
  mergeIncrementalRawLogs,
  normalizeUiCwdKey,
  parseChatSelection,
  shouldRefreshRawOnTabSwitch,
  toFileUri,
} from './state.js';

type FilterMode = 'all' | WorkerStatus;
type ResponseViewMode = 'preview' | 'raw';
type LogViewMode = 'activity' | 'raw';

interface SnapshotPayload {
  kind?: string;
  mode?: string;
  unchanged?: boolean;
  revision?: number;
  workers?: WorkerSummary[];
  counts?: PanelCounts;
  active_chat_id?: string | null;
  available_chats?: ChatInfo[];
  available_cwds?: string[];
  initial_chat_id?: string | null;
  initial_cwd?: string | null;
  spawned?: WorkerSummary;
  error?: string;
}

interface WorkerUiCache {
  detail: WorkerDetail | null;
  activity: ActivityEvent[];
  activityCursor: number;
  rawLogs: LogEntry[];
  rawLogsCursor: number;
  requestSeq: number;
  responseMode: ResponseViewMode;
  logMode: LogViewMode;
  logsAutoOpened: boolean;
  responsePinnedBottom: boolean;
  logsPinnedBottom: boolean;
  loading: boolean;
  sendingFollowup: boolean;
  followupError: string | null;
  detailError: string | null;
  reportHint: string | null;
  lastResponseSig: string;
  lastTurnsSig: string;
  lastMetaSig: string;
  lastAlertsSig: string;
  lastActivitySig: string;
  openActivityGroups: Set<string>;
  renderedRawLogCount: number;
}

interface CardDom {
  root: HTMLElement;
  summary: HTMLElement;
  expandBtn: HTMLButtonElement;
  dot: HTMLElement;
  name: HTMLElement;
  timer: HTMLElement;
  stopBtn: HTMLButtonElement;
  deleteBtn: HTMLButtonElement;
  badges: HTMLElement;
  actionStrip: HTMLElement;
  actionText: HTMLElement;
  detailPanel: HTMLElement;
  alertsBox: HTMLElement;
  responseDetails: HTMLDetailsElement;
  openReportBtn: HTMLButtonElement;
  reportHint: HTMLElement;
  respPreviewBtn: HTMLButtonElement;
  respRawBtn: HTMLButtonElement;
  copyRespBtn: HTMLButtonElement;
  responseBox: HTMLElement;
  responseJumpBtn: HTMLButtonElement;
  followupBox: HTMLElement;
  followupInput: HTMLTextAreaElement;
  followupSendBtn: HTMLButtonElement;
  followupStatus: HTMLElement;
  turnsDetails: HTMLDetailsElement;
  turnsSummary: HTMLElement;
  turnsBody: HTMLElement;
  logsDetails: HTMLDetailsElement;
  logsSummaryTitle: HTMLElement;
  actTabBtn: HTMLButtonElement;
  rawTabBtn: HTMLButtonElement;
  copyLogsBtn: HTMLButtonElement;
  activityBox: HTMLElement;
  rawLogBox: HTMLElement;
  logsJumpBtn: HTMLButtonElement;
  metaDetails: HTMLDetailsElement;
  metaGrid: HTMLElement;
}

const POLL_ACTIVE_MS = 1500;
const POLL_IDLE_MS = 5000;
const TIMER_TICK_MS = 1000;
const MAX_RENDERED_RAW_LOGS = 500;
const TOGGLE_AUX_PANE_RESULT_SCHEMA = z
  .object({ isError: z.boolean().optional() })
  .passthrough();

const state = {
  workers: [] as WorkerSummary[],
  prevStatuses: new Map<string, WorkerStatus>(),
  counts: { total: 0, running: 0, completed: 0, failed: 0, stopped: 0 } as PanelCounts,
  activeChatId: null as string | null,
  availableChats: [] as ChatInfo[],
  availableCwds: [] as string[],
  filter: 'all' as FilterMode,
  chatSelectValue: '' as string, // "" (All chats) | "chat:<id>" | "cwd:<path>"
  followActiveChat: true,
  initializedSelection: false,
  receivedInitialSnapshot: false,
  searchQuery: '',
  expandedId: null as string | null,
  caches: new Map<string, WorkerUiCache>(),
  stoppingIds: new Set<string>(),
  deletingIds: new Set<string>(),
  lastSnapshotAtMs: Date.now(),
  lastRevision: 0,
  bannerError: null as string | null,
  connected: false,
  pollInFlight: false,
  pollTimer: null as number | null,
  pollIntervalMs: null as number | null,
};

const cardDomById = new Map<string, CardDom>();

const app = new App({ name: 'subagent-hub', version: '0.6.1' }, {});

const elCountRunning = document.getElementById('count-running')!;
const elCountCompleted = document.getElementById('count-completed')!;
const elCountFailed = document.getElementById('count-failed')!;
const elCountStopped = document.getElementById('count-stopped')!;
const elPollBadge = document.getElementById('poll-badge')!;
const elBtnRefresh = document.getElementById('btn-refresh') as HTMLButtonElement;
const elBtnClear = document.getElementById('btn-clear') as HTMLButtonElement;
const elChatSelect = document.getElementById('chat-select') as HTMLSelectElement;
const elSearchInput = document.getElementById('search-input') as HTMLInputElement;
const elFilterBar = document.getElementById('filter-bar')!;
const elFilterStopped = document.getElementById('filter-stopped') as HTMLButtonElement;
const elErrorBanner = document.getElementById('error-banner')!;
const elSrStatus = document.getElementById('sr-status')!;
const elWorkerList = document.getElementById('worker-list')!;

function getOrCreateCache(workerId: string): WorkerUiCache {
  let cache = state.caches.get(workerId);
  if (!cache) {
    cache = {
      detail: null,
      activity: [],
      activityCursor: 0,
      rawLogs: [],
      rawLogsCursor: 0,
      requestSeq: 0,
      responseMode: 'preview',
      logMode: 'activity',
      logsAutoOpened: false,
      responsePinnedBottom: false,
      logsPinnedBottom: true,
      loading: false,
      sendingFollowup: false,
      followupError: null,
      detailError: null,
      reportHint: null,
      lastResponseSig: '',
      lastTurnsSig: '',
      lastMetaSig: '',
      lastAlertsSig: '',
      lastActivitySig: '',
      openActivityGroups: new Set<string>(),
      renderedRawLogCount: 0,
    };
    state.caches.set(workerId, cache);
  }
  return cache;
}

function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

function liveElapsedMs(worker: WorkerSummary): number {
  if (worker.status !== 'running') {
    return worker.elapsed_ms;
  }
  const delta = Math.max(0, Date.now() - state.lastSnapshotAtMs);
  return worker.elapsed_ms + delta;
}

function isNearBottom(el: HTMLElement, threshold = 28): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

function pathBasename(filePath: string): string {
  const parts = filePath.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts[parts.length - 1] || filePath;
}

async function copyText(text: string, button?: HTMLButtonElement): Promise<boolean> {
  const originalLabel = button?.textContent ?? '';
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    if (button) {
      button.textContent = 'Copied';
      window.setTimeout(() => {
        if (button.textContent === 'Copied') {
          button.textContent = originalLabel;
        }
      }, 1200);
    }
    return true;
  } catch {
    if (button) {
      button.textContent = 'Copy failed';
      window.setTimeout(() => {
        if (button.textContent === 'Copy failed') {
          button.textContent = originalLabel;
        }
      }, 1500);
    }
    return false;
  }
}

async function openFileUriInAntigravity(uri: string): Promise<boolean> {
  try {
    const req = {
      method: 'com.google.antigravity/toggle-aux-pane',
      params: { tabType: 'fileView', uri },
    } as unknown as Parameters<App['request']>[0];
    const res = await app.request(req, TOGGLE_AUX_PANE_RESULT_SCHEMA);
    return !res?.isError;
  } catch {
    return false;
  }
}

async function handleLinkClick(href: string, workerId: string): Promise<void> {
  if (href.trim().toLowerCase().startsWith('file:')) {
    const worker = state.workers.find((w) => w.worker_id === workerId);
    const cache = getOrCreateCache(workerId);
    if (!worker || !isFileUriAllowedForWorker(href, worker.cwd, cache.detail?.report_path)) {
      cache.reportHint =
        'Blocked file:// link outside the worker workspace (or pointing to a remote host) for security.';
      patchExpandedCardIfVisible(workerId);
      return;
    }
    const opened = await openFileUriInAntigravity(href);
    if (!opened) {
      await copyText(href);
      cache.reportHint = `Could not open in fileView; copied URI: ${href}`;
      patchExpandedCardIfVisible(workerId);
    }
    return;
  }
  if (/^https?:\/\//i.test(href)) {
    const caps = app.getHostCapabilities();
    if (caps?.openLinks) {
      try {
        await app.openLink({ url: href });
        return;
      } catch {
        // Fallback below
      }
    }
    await copyText(href);
  }
}

function applyThemeContext(ctx: ReturnType<App['getHostContext']>): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function matchesActiveChatSelection(w: WorkerSummary): boolean {
  const { chat_id, cwd } = parseChatSelection(state.chatSelectValue);
  if (chat_id && w.chat_id !== chat_id) return false;
  if (cwd && normalizeUiCwdKey(w.cwd) !== normalizeUiCwdKey(cwd)) return false;
  return true;
}

function getFilteredWorkers(): WorkerSummary[] {
  const query = state.searchQuery.trim().toLowerCase();

  return state.workers.filter((w) => {
    if (!matchesActiveChatSelection(w)) return false;
    if (state.filter !== 'all' && w.status !== state.filter) return false;
    if (query) {
      const hay = `${w.name} ${w.worker_id} ${w.model ?? ''} ${w.chat_name ?? ''} ${w.chat_id ?? ''} ${w.cwd} ${w.prompt_preview} ${w.current_action}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });
}

function computeScopedCounts(): PanelCounts {
  const counts: PanelCounts = { total: 0, running: 0, completed: 0, failed: 0, stopped: 0 };
  for (const w of state.workers) {
    if (!matchesActiveChatSelection(w)) continue;
    counts.total += 1;
    counts[w.status] += 1;
  }
  return counts;
}

function ingestSnapshot(payload: SnapshotPayload | undefined): void {
  if (!payload || typeof payload !== 'object') {
    return;
  }

  // Ignore unrelated tool results so cross-tool errors never contaminate global state.
  if (payload.kind && payload.kind !== 'snapshot' && payload.kind !== 'error') {
    return;
  }
  if (payload.unchanged) {
    if (typeof payload.revision === 'number') {
      state.lastRevision = payload.revision;
    }
    if (state.bannerError !== null) {
      state.bannerError = null;
      syncHeaderControls();
    }
    if (payload.active_chat_id !== undefined && payload.active_chat_id !== state.activeChatId) {
      // Pull a full snapshot so `available_chats` and `is_active` stay synchronized (never render duplicate Current options).
      void fetchWorkerList(true);
    }
    return;
  }

  if (!Array.isArray(payload.workers)) {
    return;
  }

  state.receivedInitialSnapshot = true;

  if (typeof payload.revision === 'number') {
    state.lastRevision = payload.revision;
  }

  // Announce terminal status transitions via dedicated sr-only live region (no 1s timer spam).
  const announcements: string[] = [];
  for (const w of payload.workers) {
    const prev = state.prevStatuses.get(w.worker_id);
    if (prev === 'running' && w.status !== 'running') {
      announcements.push(`Subagent ${w.name} ${w.status}.`);
    }
  }
  state.prevStatuses.clear();
  for (const w of payload.workers) {
    state.prevStatuses.set(w.worker_id, w.status);
  }
  if (announcements.length > 0) {
    elSrStatus.textContent = announcements.join(' ');
  }

  state.bannerError = typeof payload.error === 'string' && payload.error ? payload.error : null;
  state.workers = payload.workers;
  state.lastSnapshotAtMs = Date.now();

  if (payload.active_chat_id !== undefined) {
    state.activeChatId = payload.active_chat_id ?? null;
  }
  if (Array.isArray(payload.available_chats)) {
    state.availableChats = payload.available_chats;
  }
  if (Array.isArray(payload.available_cwds)) {
    state.availableCwds = payload.available_cwds;
  }

  const isExplicitPanelOpen = payload.mode === 'panel';
  const selectionUpdate = computeNextChatSelection({
    currentValue: state.chatSelectValue,
    followActiveChat: state.followActiveChat,
    activeChatId: state.activeChatId,
    explicitInitialChatId: isExplicitPanelOpen ? payload.initial_chat_id ?? null : null,
    explicitInitialCwd: isExplicitPanelOpen ? payload.initial_cwd ?? null : null,
    isInitialLoad: !state.initializedSelection || isExplicitPanelOpen,
  });
  state.chatSelectValue = selectionUpdate.nextValue;
  state.followActiveChat = selectionUpdate.nextFollowActiveChat;
  state.initializedSelection = true;

  const activeIds = new Set(payload.workers.map((w) => w.worker_id));
  if (state.expandedId && !activeIds.has(state.expandedId)) {
    state.expandedId = null;
  }
  for (const id of Array.from(state.caches.keys())) {
    if (!activeIds.has(id)) {
      state.caches.delete(id);
    }
  }
  for (const id of Array.from(state.stoppingIds)) {
    const w = payload.workers.find((item) => item.worker_id === id);
    if (!w || w.status !== 'running') {
      state.stoppingIds.delete(id);
    }
  }
  for (const id of Array.from(state.deletingIds)) {
    if (!activeIds.has(id)) {
      state.deletingIds.delete(id);
    }
  }

  state.counts = payload.counts ?? {
    total: payload.workers.length,
    running: payload.workers.filter((w) => w.status === 'running').length,
    completed: payload.workers.filter((w) => w.status === 'completed').length,
    failed: payload.workers.filter((w) => w.status === 'failed').length,
    stopped: payload.workers.filter((w) => w.status === 'stopped').length,
  };

  syncPollingState();
  syncHeaderAndCards();
}

function syncPollingState(): void {
  const hasRunning = state.counts.running > 0;
  const hidden = document.hidden;
  const desiredMs = hidden ? null : hasRunning ? POLL_ACTIVE_MS : POLL_IDLE_MS;

  if (state.pollIntervalMs !== desiredMs) {
    if (state.pollTimer !== null) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
    state.pollIntervalMs = desiredMs;
    if (desiredMs !== null) {
      state.pollTimer = window.setInterval(() => {
        void pollTick();
      }, desiredMs);
    }
  }

  if (hidden) {
    elPollBadge.textContent = 'Paused';
    elPollBadge.className = 'poll-badge poll-idle';
  } else if (hasRunning) {
    elPollBadge.textContent = 'Live · 1.5s';
    elPollBadge.className = 'poll-badge poll-live';
  } else {
    elPollBadge.textContent = 'Idle · 5s';
    elPollBadge.className = 'poll-badge poll-idle';
  }
}

async function fetchWorkerList(forceFull = false): Promise<void> {
  if (!state.connected) return;
  const result = await app.callServerTool({
    name: 'list_subagents',
    arguments:
      !forceFull && state.lastRevision > 0 ? { if_changed_since: state.lastRevision } : {},
  });
  const payload = result.structuredContent as SnapshotPayload | undefined;
  if (result.isError) {
    state.bannerError = payload?.error || 'list_subagents returned an error.';
    syncHeaderControls();
    return;
  }
  ingestSnapshot(payload);
}

async function fetchWorkerDetail(
  workerId: string,
  forceFull = false,
  allowResetResync = true,
): Promise<void> {
  if (!state.connected) return;
  const cache = getOrCreateCache(workerId);
  const reqSeq = ++cache.requestSeq;
  cache.loading = !cache.detail;
  cache.detailError = null;
  patchExpandedCardIfVisible(workerId);

  const wantRaw = cache.logMode === 'raw';
  const afterActivitySeq = forceFull ? 0 : cache.activityCursor;
  const afterSeq = forceFull ? 0 : cache.rawLogsCursor;

  try {
    const result = await app.callServerTool({
      name: 'get_subagent_result',
      arguments: {
        worker_id: workerId,
        include_activity: true,
        after_activity_seq: afterActivitySeq,
        include_raw_logs: wantRaw,
        ...(wantRaw && afterSeq > 0 ? { after_seq: afterSeq } : {}),
      },
    });

    // Drop stale response unconditionally if a newer detail fetch superseded this one.
    if (isStaleDetailResponse(reqSeq, cache.requestSeq)) {
      return;
    }

    if (result.isError) {
      const errObj = result.structuredContent as { error?: string } | undefined;
      cache.detailError = errObj?.error || 'Failed to load worker details.';
      return;
    }

    const detail = result.structuredContent as unknown as WorkerDetail | undefined;
    if (!detail) {
      return;
    }

    // If the MCP server restarted and sequence numbers reset below our cursor, resync once cleanly (P2-2).
    const actReset = didCursorReset(afterActivitySeq, detail.activity_next_seq);
    const rawReset = wantRaw && didCursorReset(afterSeq, detail.raw_logs_next_seq);
    if (allowResetResync && (actReset || rawReset)) {
      if (actReset) {
        cache.activityCursor = 0;
        cache.activity = [];
        cache.lastActivitySig = '';
      }
      if (rawReset) {
        cache.rawLogsCursor = 0;
        cache.rawLogs = [];
        cache.renderedRawLogCount = 0;
      }
      await fetchWorkerDetail(workerId, true, false);
      return;
    }

    cache.detail = detail;
    cache.detailError = null;

    if (Array.isArray(detail.activity)) {
      if (detail.activity_incremental && afterActivitySeq > 0) {
        for (const evt of detail.activity) {
          cache.activity.push(evt);
        }
      } else {
        cache.activity = detail.activity.slice();
        cache.lastActivitySig = '';
      }
      if (typeof detail.activity_next_seq === 'number') {
        cache.activityCursor = detail.activity_next_seq;
      }
    }

    if (wantRaw && Array.isArray(detail.raw_logs)) {
      if (detail.raw_logs_incremental && afterSeq > 0) {
        const merged = mergeIncrementalRawLogs(
          cache.rawLogs,
          detail.raw_logs,
          cache.renderedRawLogCount,
          MAX_RENDERED_RAW_LOGS,
          detail.raw_logs_gap,
        );
        cache.rawLogs = merged.rawLogs;
        cache.renderedRawLogCount = merged.renderedRawLogCount;
      } else {
        cache.rawLogs = detail.raw_logs.slice(-MAX_RENDERED_RAW_LOGS);
        cache.renderedRawLogCount = 0;
      }
      if (typeof detail.raw_logs_next_seq === 'number') {
        cache.rawLogsCursor = detail.raw_logs_next_seq;
      }
    }
  } catch (err) {
    if (!isStaleDetailResponse(reqSeq, cache.requestSeq)) {
      cache.detailError = err instanceof Error ? err.message : String(err);
    }
  } finally {
    if (!isStaleDetailResponse(reqSeq, cache.requestSeq)) {
      cache.loading = false;
      patchExpandedCardIfVisible(workerId);
    }
  }
}

async function pollTick(forceFull = false): Promise<void> {
  if (!state.connected || state.pollInFlight) {
    return;
  }
  state.pollInFlight = true;
  try {
    await fetchWorkerList(forceFull);
    if (state.expandedId) {
      const expanded = state.workers.find((w) => w.worker_id === state.expandedId);
      if (expanded) {
        const cache = getOrCreateCache(expanded.worker_id);
        const needsRefresh =
          forceFull ||
          expanded.status === 'running' ||
          !cache.detail ||
          cache.detail.status !== expanded.status ||
          cache.detail.turn_count !== expanded.turn_count;
        if (needsRefresh) {
          await fetchWorkerDetail(expanded.worker_id);
        }
      }
    }
  } catch (err) {
    state.bannerError = err instanceof Error ? err.message : String(err);
    syncHeaderControls();
  } finally {
    state.pollInFlight = false;
  }
}

async function handleStopWorker(workerId: string): Promise<void> {
  if (!state.connected || state.stoppingIds.has(workerId)) return;
  state.stoppingIds.add(workerId);
  syncHeaderAndCards();
  try {
    const result = await app.callServerTool({
      name: 'stop_subagent',
      arguments: { worker_id: workerId },
    });
    const payload = result.structuredContent as SnapshotPayload | undefined;
    if (result.isError) {
      state.bannerError = payload?.error ?? `Failed to stop worker ${workerId}`;
    } else {
      ingestSnapshot(payload);
      if (state.expandedId === workerId) {
        await fetchWorkerDetail(workerId);
      }
    }
  } catch (err) {
    state.bannerError = err instanceof Error ? err.message : String(err);
  } finally {
    state.stoppingIds.delete(workerId);
    syncHeaderAndCards();
  }
}

async function handleDeleteWorker(workerId: string): Promise<void> {
  if (!state.connected || state.deletingIds.has(workerId)) return;
  state.deletingIds.add(workerId);
  syncHeaderAndCards();
  try {
    const result = await app.callServerTool({
      name: 'remove_subagent',
      arguments: { worker_id: workerId },
    });
    const payload = result.structuredContent as SnapshotPayload | undefined;
    if (result.isError) {
      state.bannerError = payload?.error ?? `Failed to remove worker ${workerId}`;
    } else {
      ingestSnapshot(payload);
    }
  } catch (err) {
    state.bannerError = err instanceof Error ? err.message : String(err);
  } finally {
    state.deletingIds.delete(workerId);
    syncHeaderAndCards();
  }
}

async function handleClearFinished(): Promise<void> {
  if (!state.connected) return;
  elBtnClear.disabled = true;
  const { chat_id, cwd } = parseChatSelection(state.chatSelectValue);
  try {
    const result = await app.callServerTool({
      name: 'clear_finished_subagents',
      arguments: {
        ...(chat_id ? { chat_id } : {}),
        ...(cwd ? { cwd } : {}),
      },
    });
    const payload = result.structuredContent as SnapshotPayload | undefined;
    if (result.isError) {
      state.bannerError = payload?.error || 'Failed to clear finished subagents.';
      syncHeaderControls();
    } else {
      ingestSnapshot(payload);
    }
  } catch (err) {
    state.bannerError = err instanceof Error ? err.message : String(err);
    syncHeaderControls();
  } finally {
    syncHeaderControls();
  }
}

async function handleSendFollowup(workerId: string, card: CardDom): Promise<void> {
  const cache = getOrCreateCache(workerId);
  const prompt = card.followupInput.value.trim();
  if (!state.connected || !prompt || cache.sendingFollowup) return;

  cache.sendingFollowup = true;
  cache.followupError = null;
  patchExpandedCardIfVisible(workerId);

  try {
    const result = await app.callServerTool({
      name: 'continue_subagent',
      arguments: {
        worker_id: workerId,
        prompt,
      },
    });
    const payload = result.structuredContent as SnapshotPayload | undefined;
    if (result.isError) {
      cache.followupError = payload?.error || 'Failed to send follow-up turn.';
    } else {
      card.followupInput.value = '';
      cache.followupError = null;
      cache.logsAutoOpened = false;
      ingestSnapshot(payload);
      await fetchWorkerDetail(workerId);
    }
  } catch (err) {
    cache.followupError = err instanceof Error ? err.message : String(err);
  } finally {
    cache.sendingFollowup = false;
    patchExpandedCardIfVisible(workerId);
  }
}

function syncChatSelectOptions(): void {
  const prevValue = state.chatSelectValue;
  const chats = state.availableChats;
  const cwds = state.availableCwds;
  const totalCount = state.workers.length;

  const chatSig = chats
    .map((c) => `${c.chat_id}:${c.chat_name ?? ''}:${c.worker_count}:${c.is_active ? 1 : 0}`)
    .join('|');
  const signature = `${totalCount}::${state.activeChatId ?? ''}::${chatSig}::${cwds.join('|')}`;
  if (elChatSelect.dataset.sig !== signature) {
    elChatSelect.dataset.sig = signature;
    elChatSelect.innerHTML = '';

    const activeChat = chats.find((c) => c.is_active);
    const otherChats = chats.filter((c) => !c.is_active);

    if (activeChat) {
      const curOpt = document.createElement('option');
      curOpt.value = `chat:${activeChat.chat_id}`;
      const label = formatChatDisplayLabel(activeChat, 24);
      curOpt.textContent = `Current · ${label} (${activeChat.worker_count})`;
      curOpt.title = `${activeChat.chat_name || label} [${activeChat.chat_id}]`;
      elChatSelect.appendChild(curOpt);
    }

    const allOpt = document.createElement('option');
    allOpt.value = '';
    allOpt.textContent = totalCount > 0 ? `All chats (${totalCount})` : 'All chats';
    elChatSelect.appendChild(allOpt);

    if (otherChats.length > 0) {
      const grp = document.createElement('optgroup');
      grp.label = 'Other Conversations';
      for (const c of otherChats) {
        const opt = document.createElement('option');
        opt.value = `chat:${c.chat_id}`;
        const label = formatChatDisplayLabel(c, 28);
        opt.textContent = `${label} (${c.worker_count})`;
        opt.title = `${c.chat_name || label} [${c.chat_id}]`;
        grp.appendChild(opt);
      }
      elChatSelect.appendChild(grp);
    }

    if (cwds.length > 0) {
      const grp = document.createElement('optgroup');
      grp.label = 'Workspaces';
      for (const dir of cwds) {
        const opt = document.createElement('option');
        opt.value = `cwd:${dir}`;
        opt.textContent = `dir: ${pathBasename(dir)}`;
        opt.title = dir;
        grp.appendChild(opt);
      }
      elChatSelect.appendChild(grp);
    }
  }

  // Remove any previously injected temporary option so stale entries never linger when signature is unchanged.
  for (const staleTemp of elChatSelect.querySelectorAll('option[data-temp="1"]')) {
    staleTemp.remove();
  }

  // Match existing options (normalizing Windows cwd casing) or add a clean temporary option before first spawn.
  let effectiveValue = prevValue;
  let hasOption = Array.from(elChatSelect.options).some((o) => o.value === effectiveValue);
  if (!hasOption && prevValue.startsWith('cwd:')) {
    const targetKey = normalizeUiCwdKey(prevValue.slice(4));
    const matched = Array.from(elChatSelect.options).find(
      (o) => o.value.startsWith('cwd:') && normalizeUiCwdKey(o.value.slice(4)) === targetKey,
    );
    if (matched) {
      effectiveValue = matched.value;
      state.chatSelectValue = effectiveValue;
      hasOption = true;
    }
  }
  if (effectiveValue && !hasOption) {
    const tempOpt = document.createElement('option');
    tempOpt.value = effectiveValue;
    tempOpt.dataset.temp = '1';
    if (effectiveValue.startsWith('chat:')) {
      const rawId = effectiveValue.slice(5);
      tempOpt.textContent =
        rawId === state.activeChatId
          ? `Current · Chat ${rawId.slice(0, 8)} (0)`
          : `Chat ${rawId.slice(0, 8)} (0)`;
    } else {
      tempOpt.textContent = `dir: ${pathBasename(effectiveValue.slice(4))}`;
    }
    elChatSelect.appendChild(tempOpt);
  }
  elChatSelect.value = effectiveValue;
}

function syncHeaderControls(): void {
  const scopedCounts = computeScopedCounts();
  elCountRunning.textContent = String(scopedCounts.running);
  elCountCompleted.textContent = String(scopedCounts.completed);
  elCountFailed.textContent = String(scopedCounts.failed);
  elCountStopped.textContent = String(scopedCounts.stopped);

  const hasFinished =
    scopedCounts.completed + scopedCounts.failed + scopedCounts.stopped > 0;
  elBtnClear.disabled = !hasFinished;

  elFilterStopped.hidden = scopedCounts.stopped === 0 && state.filter !== 'stopped';
  for (const btn of elFilterBar.querySelectorAll<HTMLButtonElement>('.filter-chip')) {
    const active = btn.dataset.filter === state.filter;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
    btn.tabIndex = active ? 0 : -1;
  }

  syncChatSelectOptions();

  if (state.bannerError) {
    elErrorBanner.hidden = false;
    elErrorBanner.textContent = state.bannerError;
  } else {
    elErrorBanner.hidden = true;
    elErrorBanner.textContent = '';
  }
}

function createCardDom(workerId: string): CardDom {
  const root = document.createElement('article');
  root.className = 'worker-card';
  root.dataset.cardId = workerId;
  const detailDomId = `detail-${workerId.replace(/[^A-Za-z0-9_-]/g, '')}`;

  root.innerHTML = `
    <div class="card-summary">
      <div class="card-row-top">
        <button type="button" class="card-expand-btn" aria-expanded="false" aria-controls="${escapeHtml(detailDomId)}">
          <span class="dot"></span>
          <span class="worker-name"></span>
        </button>
        <div class="card-top-right">
          <span class="elapsed-timer">00:00</span>
          <button type="button" class="mini-btn stop-btn" aria-label="Stop running subagent" hidden>Stop</button>
          <button type="button" class="mini-btn delete-btn" title="Remove worker and report" aria-label="Remove worker and report" hidden>×</button>
          <span class="chevron" aria-hidden="true">▸</span>
        </div>
      </div>
      <div class="badges-row"></div>
      <div class="action-strip"><span class="action-text"></span></div>
    </div>

    <div id="${escapeHtml(detailDomId)}" class="detail-panel" hidden>
      <div class="alerts-box"></div>

      <details class="collapsible-box" data-role="response-details" open>
        <summary>
          <span>Final Response</span>
          <div class="section-controls">
            <button type="button" class="mini-btn primary-btn" data-role="open-report" hidden>Open (.md)</button>
            <div class="segmented" role="group" aria-label="Response view mode">
              <button type="button" class="mini-btn active" aria-pressed="true" data-role="resp-preview">Preview</button>
              <button type="button" class="mini-btn" aria-pressed="false" data-role="resp-raw">Raw</button>
            </div>
            <button type="button" class="mini-btn" data-role="copy-resp">Copy</button>
          </div>
        </summary>
        <div class="collapsible-body">
          <div class="detail-hint" data-role="report-hint" hidden></div>
          <div class="response-container">
            <div class="response-box md-body"></div>
            <button type="button" class="jump-btn" data-role="resp-jump" hidden>↓ Latest</button>
          </div>
        </div>
      </details>

      <div class="followup-box" data-role="followup-box" hidden>
        <textarea
          class="followup-input"
          data-role="followup-input"
          rows="2"
          placeholder="Send follow-up to this conversation… (⌘/Ctrl+Enter)"
          aria-label="Follow-up prompt for this subagent conversation"
        ></textarea>
        <div class="followup-footer">
          <span class="followup-status" data-role="followup-status"></span>
          <button type="button" class="mini-btn primary-btn" data-role="followup-send">Send Follow-up</button>
        </div>
      </div>

      <details class="collapsible-box" data-role="turns-details" hidden>
        <summary><span data-role="turns-summary">Task Prompt</span><span aria-hidden="true">▾</span></summary>
        <div class="collapsible-body" data-role="turns-body"></div>
      </details>

      <details class="collapsible-box" data-role="logs-details">
        <summary>
          <span data-role="logs-summary">Activity</span>
          <div class="section-controls">
            <div class="segmented" role="group" aria-label="Log view mode">
              <button type="button" class="mini-btn active" aria-pressed="true" data-role="tab-activity">Activity</button>
              <button type="button" class="mini-btn" aria-pressed="false" data-role="tab-raw">Raw</button>
            </div>
            <button type="button" class="mini-btn" data-role="copy-logs">Copy</button>
          </div>
        </summary>
        <div class="collapsible-body">
          <div class="activity-box"></div>
          <div class="log-box" hidden></div>
          <button type="button" class="jump-btn" data-role="logs-jump" hidden>↓ Latest</button>
        </div>
      </details>

      <details class="collapsible-box" data-role="meta-details">
        <summary><span>Execution Info</span><span aria-hidden="true">▾</span></summary>
        <div class="collapsible-body">
          <div class="meta-grid"></div>
        </div>
      </details>
    </div>
  `;

  const summary = root.querySelector<HTMLElement>('.card-summary')!;
  const expandBtn = root.querySelector<HTMLButtonElement>('.card-expand-btn')!;
  const dot = root.querySelector<HTMLElement>('.dot')!;
  const name = root.querySelector<HTMLElement>('.worker-name')!;
  const timer = root.querySelector<HTMLElement>('.elapsed-timer')!;
  const stopBtn = root.querySelector<HTMLButtonElement>('.stop-btn')!;
  const deleteBtn = root.querySelector<HTMLButtonElement>('.delete-btn')!;
  const badges = root.querySelector<HTMLElement>('.badges-row')!;
  const actionStrip = root.querySelector<HTMLElement>('.action-strip')!;
  const actionText = root.querySelector<HTMLElement>('.action-text')!;
  const detailPanel = root.querySelector<HTMLElement>('.detail-panel')!;
  const alertsBox = root.querySelector<HTMLElement>('.alerts-box')!;
  const responseDetails = root.querySelector<HTMLDetailsElement>('[data-role="response-details"]')!;
  const openReportBtn = root.querySelector<HTMLButtonElement>('[data-role="open-report"]')!;
  const reportHint = root.querySelector<HTMLElement>('[data-role="report-hint"]')!;
  const respPreviewBtn = root.querySelector<HTMLButtonElement>('[data-role="resp-preview"]')!;
  const respRawBtn = root.querySelector<HTMLButtonElement>('[data-role="resp-raw"]')!;
  const copyRespBtn = root.querySelector<HTMLButtonElement>('[data-role="copy-resp"]')!;
  const responseBox = root.querySelector<HTMLElement>('.response-box')!;
  const responseJumpBtn = root.querySelector<HTMLButtonElement>('[data-role="resp-jump"]')!;
  const followupBox = root.querySelector<HTMLElement>('[data-role="followup-box"]')!;
  const followupInput = root.querySelector<HTMLTextAreaElement>('[data-role="followup-input"]')!;
  const followupSendBtn = root.querySelector<HTMLButtonElement>('[data-role="followup-send"]')!;
  const followupStatus = root.querySelector<HTMLElement>('[data-role="followup-status"]')!;
  const turnsDetails = root.querySelector<HTMLDetailsElement>('[data-role="turns-details"]')!;
  const turnsSummary = root.querySelector<HTMLElement>('[data-role="turns-summary"]')!;
  const turnsBody = root.querySelector<HTMLElement>('[data-role="turns-body"]')!;
  const logsDetails = root.querySelector<HTMLDetailsElement>('[data-role="logs-details"]')!;
  const logsSummaryTitle = root.querySelector<HTMLElement>('[data-role="logs-summary"]')!;
  const actTabBtn = root.querySelector<HTMLButtonElement>('[data-role="tab-activity"]')!;
  const rawTabBtn = root.querySelector<HTMLButtonElement>('[data-role="tab-raw"]')!;
  const copyLogsBtn = root.querySelector<HTMLButtonElement>('[data-role="copy-logs"]')!;
  const activityBox = root.querySelector<HTMLElement>('.activity-box')!;
  const rawLogBox = root.querySelector<HTMLElement>('.log-box')!;
  const logsJumpBtn = root.querySelector<HTMLButtonElement>('[data-role="logs-jump"]')!;
  const metaDetails = root.querySelector<HTMLDetailsElement>('[data-role="meta-details"]')!;
  const metaGrid = root.querySelector<HTMLElement>('.meta-grid')!;

  const toggleExpand = () => {
    if (state.expandedId === workerId) {
      state.expandedId = null;
      syncHeaderAndCards();
    } else {
      state.expandedId = workerId;
      syncHeaderAndCards();
      void fetchWorkerDetail(workerId);
    }
  };

  // Dedicated semantic button for keyboard accessibility + click anywhere on summary outside buttons.
  expandBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleExpand();
  });

  summary.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('button, a, input, select, textarea')) {
      return;
    }
    toggleExpand();
  });

  stopBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void handleStopWorker(workerId);
  });

  deleteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void handleDeleteWorker(workerId);
  });

  openReportBtn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const cache = getOrCreateCache(workerId);
    const reportPath = cache.detail?.report_path;
    if (!reportPath) return;

    const uri = cache.detail?.report_uri || toFileUri(reportPath);
    const opened = await openFileUriInAntigravity(uri);
    if (opened) {
      cache.reportHint = null;
      const prev = openReportBtn.textContent;
      openReportBtn.textContent = 'Opened';
      window.setTimeout(() => {
        if (openReportBtn.textContent === 'Opened') {
          openReportBtn.textContent = prev || 'Open (.md)';
        }
      }, 1400);
    } else {
      await copyText(reportPath);
      cache.reportHint = `Host declined opening external fileView; report path copied: ${reportPath}`;
    }
    patchExpandedCardIfVisible(workerId);
  });

  respPreviewBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    responseDetails.open = true;
    const cache = getOrCreateCache(workerId);
    if (cache.responseMode !== 'preview') {
      cache.responseMode = 'preview';
      cache.lastResponseSig = '';
      patchExpandedCardIfVisible(workerId);
    }
  });

  respRawBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    responseDetails.open = true;
    const cache = getOrCreateCache(workerId);
    if (cache.responseMode !== 'raw') {
      cache.responseMode = 'raw';
      cache.lastResponseSig = '';
      patchExpandedCardIfVisible(workerId);
    }
  });

  copyRespBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const cache = getOrCreateCache(workerId);
    void copyText(cache.detail?.final_response ?? '', copyRespBtn);
  });

  // Track sticky bottom on Final Response so scrolling up pauses auto-follow cleanly.
  responseBox.addEventListener('scroll', () => {
    const cache = getOrCreateCache(workerId);
    const near = isNearBottom(responseBox);
    cache.responsePinnedBottom = near;
    if (near) {
      responseJumpBtn.hidden = true;
    }
  });

  const onMarkdownLinkClick = (e: MouseEvent) => {
    const link = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[data-href]');
    if (link?.dataset.href) {
      e.preventDefault();
      void handleLinkClick(link.dataset.href, workerId);
    }
  };
  responseBox.addEventListener('click', onMarkdownLinkClick);
  turnsBody.addEventListener('click', onMarkdownLinkClick);

  responseJumpBtn.addEventListener('click', () => {
    const cache = getOrCreateCache(workerId);
    cache.responsePinnedBottom = true;
    responseBox.scrollTop = responseBox.scrollHeight;
    responseJumpBtn.hidden = true;
  });

  const cardDom: CardDom = {
    root,
    summary,
    expandBtn,
    dot,
    name,
    timer,
    stopBtn,
    deleteBtn,
    badges,
    actionStrip,
    actionText,
    detailPanel,
    alertsBox,
    responseDetails,
    openReportBtn,
    reportHint,
    respPreviewBtn,
    respRawBtn,
    copyRespBtn,
    responseBox,
    responseJumpBtn,
    followupBox,
    followupInput,
    followupSendBtn,
    followupStatus,
    turnsDetails,
    turnsSummary,
    turnsBody,
    logsDetails,
    logsSummaryTitle,
    actTabBtn,
    rawTabBtn,
    copyLogsBtn,
    activityBox,
    rawLogBox,
    logsJumpBtn,
    metaDetails,
    metaGrid,
  };

  followupSendBtn.addEventListener('click', () => {
    void handleSendFollowup(workerId, cardDom);
  });

  followupInput.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSendFollowup(workerId, cardDom);
    }
  });

  // Prevent Chromium <details><summary> from toggling when Space/Enter activates nested toolbar buttons (P2-4).
  for (const controls of root.querySelectorAll<HTMLElement>('summary .section-controls')) {
    const stopSummaryKey = (e: KeyboardEvent) => {
      if ((e.key === ' ' || e.key === 'Enter') && (e.target as HTMLElement).closest('button')) {
        e.stopPropagation();
      }
    };
    controls.addEventListener('keydown', stopSummaryKey);
    controls.addEventListener('keyup', stopSummaryKey);
  }

  // Activity vs Raw tab switching inside collapsible summary (prevent toggling <details> when clicking buttons).
  const switchLogTab = (mode: LogViewMode, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const cache = getOrCreateCache(workerId);
    logsDetails.open = true;
    if (cache.logMode !== mode) {
      cache.logMode = mode;
      patchExpandedCardIfVisible(workerId);
      if (
        mode === 'raw' &&
        shouldRefreshRawOnTabSwitch(
          cache.rawLogs.length,
          cache.rawLogsCursor,
          cache.detail?.raw_logs_next_seq,
        )
      ) {
        void fetchWorkerDetail(workerId, cache.rawLogs.length === 0);
      }
    }
  };

  actTabBtn.addEventListener('click', (e) => switchLogTab('activity', e));
  rawTabBtn.addEventListener('click', (e) => switchLogTab('raw', e));

  copyLogsBtn.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const cache = getOrCreateCache(workerId);
    const text =
      cache.logMode === 'activity'
        ? cache.activity
            .map(
              (ev) =>
                `${ev.ts} [${ev.kind}:${ev.state}] ${ev.label}${ev.detail ? ` — ${ev.detail}` : ''}`,
            )
            .join('\n')
        : cache.rawLogs.map((l) => `${l.ts} [${l.stream}] ${l.text}`).join('\n');
    void copyText(text, copyLogsBtn);
  });

  const onLogScroll = (box: HTMLElement) => {
    const cache = getOrCreateCache(workerId);
    const near = isNearBottom(box);
    cache.logsPinnedBottom = near;
    if (near) {
      logsJumpBtn.hidden = true;
    }
  };
  activityBox.addEventListener('scroll', () => onLogScroll(activityBox));
  rawLogBox.addEventListener('scroll', () => onLogScroll(rawLogBox));

  logsJumpBtn.addEventListener('click', () => {
    const cache = getOrCreateCache(workerId);
    cache.logsPinnedBottom = true;
    const activeBox = cache.logMode === 'activity' ? activityBox : rawLogBox;
    activeBox.scrollTop = activeBox.scrollHeight;
    logsJumpBtn.hidden = true;
  });

  metaGrid.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-copy-text]');
    if (btn?.dataset.copyText) {
      void copyText(btn.dataset.copyText, btn);
    }
  });

  return cardDom;
}

function activityIcon(evt: ActivityEvent): string {
  if (evt.state === 'error') return '✗';
  if (evt.kind === 'init') return '●';
  if (evt.kind === 'tool') return evt.state === 'active' ? '⚙' : '✓';
  if (evt.kind === 'subagent') return '↳';
  if (evt.kind === 'response') return evt.state === 'active' ? '✎' : '✓';
  if (evt.kind === 'result') return '✓';
  return '•';
}

function patchCardSummary(card: CardDom, worker: WorkerSummary, isExpanded: boolean): void {
  card.root.classList.toggle('expanded', isExpanded);
  card.expandBtn.setAttribute('aria-expanded', String(isExpanded));

  const nextDotClass = `dot dot-${worker.status}`;
  if (card.dot.className !== nextDotClass) {
    card.dot.className = nextDotClass;
  }

  if (card.name.textContent !== worker.name) {
    card.name.textContent = worker.name;
  }
  card.name.title = `${worker.name} (${worker.worker_id})`;

  const clockText = formatClock(liveElapsedMs(worker));
  if (card.timer.textContent !== clockText) {
    card.timer.textContent = clockText;
  }

  const isRunning = worker.status === 'running';
  const isStopping = state.stoppingIds.has(worker.worker_id);
  const isDeleting = state.deletingIds.has(worker.worker_id);

  card.stopBtn.hidden = !isRunning;
  card.stopBtn.disabled = isStopping;
  card.stopBtn.textContent = isStopping ? 'Stopping…' : 'Stop';

  card.deleteBtn.hidden = isRunning;
  card.deleteBtn.disabled = isDeleting;

  const isSingleChatFiltered = state.chatSelectValue.startsWith('chat:');
  const chatBadgeLabel =
    !isSingleChatFiltered && worker.chat_id
      ? formatChatDisplayLabel(
          { chat_id: worker.chat_id, chat_name: worker.chat_name, cwd: worker.cwd },
          22,
        )
      : '';

  const badgeSig = `${worker.model ?? 'default'}|${worker.effort ?? ''}|${worker.permission_mode}|${chatBadgeLabel}|${worker.turn_count}|${worker.exit_code ?? ''}`;
  if (card.badges.dataset.sig !== badgeSig) {
    card.badges.dataset.sig = badgeSig;
    const permClass = worker.permission_mode === 'workspace-write' ? 'badge-rw' : 'badge-ro';
    const parts: string[] = [
      `<span class="badge badge-model" title="Model">${escapeHtml(worker.model ?? 'default')}</span>`,
    ];
    if (worker.effort) {
      parts.push(`<span class="badge badge-effort">effort:${escapeHtml(worker.effort)}</span>`);
    }
    parts.push(`<span class="badge ${permClass}">${escapeHtml(worker.permission_mode)}</span>`);
    if (chatBadgeLabel && worker.chat_id) {
      const fullTitle = worker.chat_name
        ? `${worker.chat_name} (${worker.chat_id})`
        : worker.chat_id;
      parts.push(
        `<span class="badge badge-chat" title="${escapeHtml(fullTitle)}">${escapeHtml(chatBadgeLabel)}</span>`,
      );
    }
    if (worker.turn_count > 1) {
      parts.push(`<span class="badge badge-turn">turn ${worker.turn_count}</span>`);
    }
    if (worker.exit_code !== null) {
      const cls = worker.exit_code === 0 ? 'badge-exit-ok' : 'badge-exit-err';
      parts.push(`<span class="badge ${cls}">exit ${worker.exit_code}</span>`);
    }
    card.badges.innerHTML = parts.join('');
  }

  const nextActionStripClass = `action-strip status-${worker.status}`;
  if (card.actionStrip.className !== nextActionStripClass) {
    card.actionStrip.className = nextActionStripClass;
  }
  if (card.actionText.textContent !== worker.current_action) {
    card.actionText.textContent = worker.current_action;
    card.actionStrip.title = worker.current_action;
  }
}

function patchCardDetail(card: CardDom, worker: WorkerSummary): void {
  const cache = getOrCreateCache(worker.worker_id);
  const detail = cache.detail;

  // Smart default collapse state for Activity drawer:
  // open automatically for running/failed cards; stay collapsed for completed cards so Markdown gets space.
  if (!cache.logsAutoOpened && detail) {
    cache.logsAutoOpened = true;
    card.logsDetails.open = worker.status === 'running' || worker.status === 'failed';
  }

  // 1. Alerts (errors / denied permissions / detail fetch error)
  const alertsSig = `${cache.detailError ?? ''}|${detail?.error ?? ''}|${(detail?.denied_actions ?? []).map((d) => d.action).join(',')}`;
  if (cache.lastAlertsSig !== alertsSig) {
    cache.lastAlertsSig = alertsSig;
    const alerts: string[] = [];
    if (cache.detailError) {
      alerts.push(
        `<div class="detail-alert detail-alert-error"><strong>Load error:</strong> ${escapeHtml(cache.detailError)}</div>`,
      );
    }
    if (detail?.error) {
      alerts.push(
        `<div class="detail-alert detail-alert-error"><strong>Error:</strong> ${escapeHtml(detail.error)}</div>`,
      );
    }
    if (detail && detail.denied_actions.length > 0) {
      const names = detail.denied_actions.map((d) => d.display_name || d.action).join(', ');
      alerts.push(
        `<div class="detail-alert detail-alert-warn"><strong>Headless permissions denied:</strong> ${escapeHtml(names)}</div>`,
      );
    }
    card.alertsBox.innerHTML = alerts.join('');
    card.alertsBox.hidden = alerts.length === 0;
  }

  // 2. Open (.md) button & hint
  const hasReport = Boolean(detail?.report_path);
  card.openReportBtn.hidden = !hasReport;
  if (cache.reportHint) {
    card.reportHint.hidden = false;
    card.reportHint.textContent = cache.reportHint;
  } else {
    card.reportHint.hidden = true;
  }

  // 3. Final Response — ONLY touch DOM when text or view mode actually changed!
  const isRespPreview = cache.responseMode === 'preview';
  card.respPreviewBtn.classList.toggle('active', isRespPreview);
  card.respPreviewBtn.setAttribute('aria-pressed', String(isRespPreview));
  card.respRawBtn.classList.toggle('active', !isRespPreview);
  card.respRawBtn.setAttribute('aria-pressed', String(!isRespPreview));

  const responseText = detail
    ? detail.final_response
    : cache.loading
      ? 'Loading worker details…'
      : '';
  const responseSig = `${cache.loading ? 'L' : 'R'}|${cache.responseMode}|${detail?.turn_count ?? 0}|${responseText.length}|${responseText.slice(-40)}`;

  if (cache.lastResponseSig !== responseSig) {
    const wasAtBottom = isNearBottom(card.responseBox);
    const savedScrollTop = card.responseBox.scrollTop;
    const hadContentBefore = cache.lastResponseSig !== '';
    cache.lastResponseSig = responseSig;

    if (cache.responseMode === 'raw') {
      card.responseBox.className = 'response-box response-raw';
      card.responseBox.textContent = responseText || '(no response text yet)';
    } else {
      card.responseBox.className = 'response-box md-body';
      card.responseBox.innerHTML = renderSafeMarkdown(responseText);
    }

    if (hadContentBefore && worker.status === 'running') {
      if (wasAtBottom || cache.responsePinnedBottom) {
        card.responseBox.scrollTop = card.responseBox.scrollHeight;
        card.responseJumpBtn.hidden = true;
      } else {
        card.responseBox.scrollTop = savedScrollTop;
        card.responseJumpBtn.hidden = false;
      }
    } else if (hadContentBefore) {
      card.responseBox.scrollTop = savedScrollTop;
    }
  }

  // 3.5 Follow-up Composer (shown for non-running workers with a resumable conversation_id)
  const canFollowup = worker.status !== 'running' && Boolean(detail?.conversation_id);
  card.followupBox.hidden = !canFollowup;
  if (canFollowup) {
    card.followupInput.disabled = cache.sendingFollowup;
    card.followupSendBtn.disabled = cache.sendingFollowup;
    card.followupSendBtn.textContent = cache.sendingFollowup ? 'Sending…' : 'Send Follow-up';
    card.followupStatus.textContent = cache.followupError ? `Error: ${cache.followupError}` : '';
  }

  // 4. Task Prompt & Multi-Turn Timeline (includes collapsible historical turn responses!)
  const turns: TurnRecord[] = detail?.turns ?? [];
  const turnsSig = turns
    .map((t) => `${t.turn}:${t.status}:${t.prompt.length}:${t.response.length}`)
    .join('|');
  if (turns.length > 0) {
    card.turnsDetails.hidden = false;
    card.turnsSummary.textContent =
      turns.length > 1 ? `Prompt & Turn History (${turns.length} turns)` : 'Task Prompt';
    if (cache.lastTurnsSig !== turnsSig) {
      cache.lastTurnsSig = turnsSig;
      card.turnsBody.innerHTML = turns
        .map((t) => {
          const respBlock = t.response.trim()
            ? `<details class="turn-resp-details">
                 <summary>Response (${t.response.length} chars)</summary>
                 <div class="turn-response md-body">${renderSafeMarkdown(t.response)}</div>
               </details>`
            : '';
          return `
            <div class="turn-card">
              <div class="turn-header">
                <span>Turn #${t.turn} · ${escapeHtml(t.status)}</span>
                <span class="elapsed-timer">${formatClock(t.elapsed_ms)}</span>
              </div>
              <div class="turn-prompt md-body">${renderSafeMarkdown(t.prompt, { disableLinks: true })}</div>
              ${respBlock}
            </div>
          `;
        })
        .join('');
    }
  } else {
    card.turnsDetails.hidden = true;
  }

  // 5. Activity / Raw Logs (incremental DOM append!)
  const isAct = cache.logMode === 'activity';
  card.actTabBtn.classList.toggle('active', isAct);
  card.actTabBtn.setAttribute('aria-pressed', String(isAct));
  card.rawTabBtn.classList.toggle('active', !isAct);
  card.rawTabBtn.setAttribute('aria-pressed', String(!isAct));
  card.activityBox.hidden = !isAct;
  card.rawLogBox.hidden = isAct;

  const logicalActSteps = isAct
    ? groupActivityEvents(cache.activity).reduce(
        (sum, item) => sum + (item.type === 'read_file_group' ? item.items.length : 1),
        0,
      )
    : 0;
  const logTitle = isAct
    ? `Activity (${logicalActSteps})`
    : `Raw Logs (${cache.rawLogs.length}${detail && detail.dropped_log_lines > 0 ? ` · ${detail.dropped_log_lines} dropped` : ''})`;
  if (card.logsSummaryTitle.textContent !== logTitle) {
    card.logsSummaryTitle.textContent = logTitle;
  }

  if (isAct) {
    patchActivityList(card, cache);
  } else {
    patchRawLogList(card, cache);
  }

  // 6. Execution Info metadata
  if (detail) {
    const usageStr = detail.usage
      ? `in=${detail.usage.input_tokens ?? 0} · out=${detail.usage.output_tokens ?? 0} · total=${detail.usage.total_tokens ?? 0}`
      : '';
    const totalUsageStr =
      detail.turns.length > 1 && detail.total_usage
        ? `in=${detail.total_usage.input_tokens ?? 0} · out=${detail.total_usage.output_tokens ?? 0} · total=${detail.total_usage.total_tokens ?? 0}`
        : '';
    const chatMetaValue = detail.chat_id
      ? detail.chat_name
        ? `${detail.chat_name} (${detail.chat_id})`
        : detail.chat_id
      : '';
    const metaSig = `${detail.command_preview}|${detail.cwd}|${chatMetaValue}|${detail.exit_code ?? ''}|${detail.signal ?? ''}|${detail.conversation_id ?? ''}|${detail.report_path ?? ''}|${usageStr}|${totalUsageStr}`;
    if (cache.lastMetaSig !== metaSig) {
      cache.lastMetaSig = metaSig;
      card.metaGrid.innerHTML = `
        <div class="meta-row">
          <span class="meta-label">Command (redacted)</span>
          <span class="meta-value">${escapeHtml(detail.command_preview)}</span>
        </div>
        <div class="meta-row">
          <span class="meta-label">Working Directory</span>
          <span class="meta-value">${escapeHtml(detail.cwd)}</span>
        </div>
        ${
          chatMetaValue
            ? `<div class="meta-row"><span class="meta-label">Chat</span><span class="meta-value">${escapeHtml(chatMetaValue)}</span></div>`
            : ''
        }
        <div class="meta-row">
          <span class="meta-label">Exit Code / Signal</span>
          <span class="meta-value">code=${escapeHtml(String(detail.exit_code ?? 'running'))} · signal=${escapeHtml(detail.signal ?? 'none')}</span>
        </div>
        ${
          detail.conversation_id
            ? `<div class="meta-row">
                <div class="meta-row-inline">
                  <span class="meta-label">Conversation ID (Resumable)</span>
                  <button type="button" class="mini-btn" data-copy-text="${escapeHtml(detail.conversation_id)}">Copy ID</button>
                </div>
                <span class="meta-value">${escapeHtml(detail.conversation_id)}</span>
              </div>`
            : ''
        }
        ${
          detail.report_path
            ? `<div class="meta-row">
                <div class="meta-row-inline">
                  <span class="meta-label">Markdown Report Path</span>
                  <button type="button" class="mini-btn" data-copy-text="${escapeHtml(detail.report_path)}">Copy Path</button>
                </div>
                <span class="meta-value">${escapeHtml(detail.report_path)}</span>
              </div>`
            : ''
        }
        ${
          usageStr
            ? `<div class="meta-row"><span class="meta-label">${detail.turns.length > 1 ? 'Last Turn Token Usage' : 'Token Usage'}</span><span class="meta-value">${escapeHtml(usageStr)}</span></div>`
            : ''
        }
        ${
          totalUsageStr
            ? `<div class="meta-row"><span class="meta-label">Total Token Usage (${detail.turns.length} turns)</span><span class="meta-value">${escapeHtml(totalUsageStr)}</span></div>`
            : ''
        }
      `;
    }
  }
}

function patchActivityList(card: CardDom, cache: WorkerUiCache): void {
  if (cache.activity.length === 0) {
    if (cache.lastActivitySig !== 'empty' || card.activityBox.childElementCount === 0) {
      cache.lastActivitySig = 'empty';
      card.activityBox.innerHTML =
        '<div class="detail-hint">No activity events captured yet.</div>';
    }
    return;
  }

  const lastEvt = cache.activity[cache.activity.length - 1];
  const actSig = `${cache.activity.length}:${lastEvt?.seq ?? 0}:${lastEvt?.state ?? ''}`;
  if (cache.lastActivitySig === actSig) {
    return;
  }
  cache.lastActivitySig = actSig;

  const wasAtBottom = cache.logsPinnedBottom || isNearBottom(card.activityBox);
  const savedScrollTop = card.activityBox.scrollTop;
  const displayItems = groupActivityEvents(cache.activity);

  const frag = document.createDocumentFragment();
  for (const item of displayItems) {
    if (item.type === 'read_file_group') {
      const details = document.createElement('details');
      details.className = `activity-group act-${item.state}`;
      details.dataset.groupKey = item.key;
      if (cache.openActivityGroups.has(item.key)) {
        details.open = true;
      }
      details.addEventListener('toggle', () => {
        if (details.open) {
          cache.openActivityGroups.add(item.key);
        } else {
          cache.openActivityGroups.delete(item.key);
        }
      });

      const groupIcon =
        item.state === 'error' ? '✗' : item.state === 'active' ? '⚙' : '✓';
      const errPart = item.errorCount > 0 ? ` (${item.errorCount} err)` : '';
      const previewHtml = item.previewText
        ? `<span class="act-detail">${escapeHtml(item.previewText)}</span>`
        : '';
      const durHtml =
        item.totalDurationSeconds !== null
          ? `<span class="act-dur">${item.totalDurationSeconds.toFixed(1)}s</span>`
          : '';

      const summaryEl = document.createElement('summary');
      summaryEl.innerHTML = `<span class="act-icon">${groupIcon}</span><span class="act-body"><span class="act-label">read_file × ${item.items.length}${escapeHtml(errPart)}</span>${previewHtml}${durHtml}</span><span class="act-group-caret" aria-hidden="true">▸</span>`;
      details.appendChild(summaryEl);

      const listEl = document.createElement('div');
      listEl.className = 'act-group-items';
      for (const sub of item.items) {
        const subRow = document.createElement('div');
        subRow.className = `activity-item act-${sub.state}`;
        const subDur =
          sub.duration_seconds !== undefined
            ? `<span class="act-dur">${sub.duration_seconds.toFixed(1)}s</span>`
            : '';
        const subDetail = sub.detail ? escapeHtml(sub.detail) : '(path)';
        subRow.innerHTML = `<span class="act-icon">${activityIcon(sub)}</span><span class="act-body"><span class="act-detail" style="margin-left:0">${subDetail}</span>${subDur}</span>`;
        listEl.appendChild(subRow);
      }
      details.appendChild(listEl);
      frag.appendChild(details);
    } else {
      const evt = item.event;
      const durHtml =
        evt.duration_seconds !== undefined
          ? `<span class="act-dur">${evt.duration_seconds.toFixed(1)}s</span>`
          : '';
      const detailHtml = evt.detail
        ? `<span class="act-detail">${escapeHtml(evt.detail)}</span>`
        : '';
      const row = document.createElement('div');
      row.className = `activity-item act-${evt.state}`;
      row.innerHTML = `<span class="act-icon">${activityIcon(evt)}</span><span class="act-body"><span class="act-label">${escapeHtml(evt.label)}</span>${detailHtml}${durHtml}</span>`;
      frag.appendChild(row);
    }
  }

  card.activityBox.innerHTML = '';
  card.activityBox.appendChild(frag);

  if (wasAtBottom) {
    card.activityBox.scrollTop = card.activityBox.scrollHeight;
    card.logsJumpBtn.hidden = true;
  } else {
    card.activityBox.scrollTop = savedScrollTop;
    card.logsJumpBtn.hidden = false;
  }
}

function patchRawLogList(card: CardDom, cache: WorkerUiCache): void {
  if (cache.rawLogs.length === 0) {
    if (card.rawLogBox.childElementCount === 0) {
      card.rawLogBox.innerHTML =
        '<div class="detail-hint">No raw diagnostic logs captured yet.</div>';
    }
    return;
  }

  if (cache.renderedRawLogCount === 0) {
    card.rawLogBox.innerHTML = '';
  }

  if (cache.renderedRawLogCount >= cache.rawLogs.length) {
    return;
  }

  const wasAtBottom = cache.logsPinnedBottom || isNearBottom(card.rawLogBox);

  for (let i = cache.renderedRawLogCount; i < cache.rawLogs.length; i += 1) {
    const entry = cache.rawLogs[i]!;
    const cls =
      entry.stream === 'stderr'
        ? 'log-stderr'
        : entry.stream === 'stdout'
          ? 'log-stdout'
          : 'log-system';
    const row = document.createElement('div');
    row.className = `log-line ${cls}`;
    row.innerHTML = `<span class="log-tag">[${escapeHtml(entry.stream)}]</span>${escapeHtml(entry.text)}`;
    card.rawLogBox.appendChild(row);
  }

  while (card.rawLogBox.childElementCount > MAX_RENDERED_RAW_LOGS) {
    card.rawLogBox.firstElementChild?.remove();
  }

  cache.renderedRawLogCount = cache.rawLogs.length;

  if (wasAtBottom) {
    card.rawLogBox.scrollTop = card.rawLogBox.scrollHeight;
    card.logsJumpBtn.hidden = true;
  } else {
    card.logsJumpBtn.hidden = false;
  }
}

function patchExpandedCardIfVisible(workerId: string): void {
  if (state.expandedId !== workerId) return;
  const worker = state.workers.find((w) => w.worker_id === workerId);
  const card = cardDomById.get(workerId);
  if (worker && card) {
    patchCardDetail(card, worker);
  }
}

function syncHeaderAndCards(): void {
  syncHeaderControls();

  const visibleWorkers = getFilteredWorkers();

  if (visibleWorkers.length === 0) {
    for (const card of cardDomById.values()) {
      card.root.remove();
    }
    cardDomById.clear();

    let emptyEl = elWorkerList.querySelector<HTMLElement>('.empty-state');
    if (!emptyEl) {
      emptyEl = document.createElement('div');
      emptyEl.className = 'empty-state';
      elWorkerList.appendChild(emptyEl);
    }
    const viewingSingleChat = state.chatSelectValue.startsWith('chat:');
    const hasFilterOrSearch = state.filter !== 'all' || state.searchQuery.trim().length > 0;
    if (state.workers.length === 0) {
      emptyEl.innerHTML = `<strong>No subagents yet</strong>Dispatch a worker with <code>spawn_subagent</code> to monitor live progress, Markdown reports, and activity here.`;
    } else if (viewingSingleChat && !hasFilterOrSearch) {
      emptyEl.innerHTML = `
        <strong>No subagents in this chat yet</strong>
        Dispatch a worker with <code>spawn_subagent</code>, or inspect historical subagents from other chats.
        <div class="empty-actions">
          <button type="button" class="mini-btn primary-btn" data-action="view-all-chats">View All Chats (${state.workers.length})</button>
        </div>
      `;
    } else {
      emptyEl.innerHTML = `
        <strong>No matching subagents</strong>
        Adjust the conversation selector, search query, or status filter above.
        <div class="empty-actions">
          <button type="button" class="mini-btn" data-action="reset-filters">Show All Chats (${state.workers.length})</button>
        </div>
      `;
    }
    return;
  }

  // Remove empty state if present
  elWorkerList.querySelector('.empty-state')?.remove();

  const visibleIds = new Set(visibleWorkers.map((w) => w.worker_id));
  for (const [id, card] of Array.from(cardDomById.entries())) {
    if (!visibleIds.has(id)) {
      card.root.remove();
      cardDomById.delete(id);
    }
  }

  // Keyed in-place reconciliation: preserve existing DOM elements and scroll/selection state!
  let cursorNode = elWorkerList.firstElementChild;
  for (const worker of visibleWorkers) {
    let card = cardDomById.get(worker.worker_id);
    if (!card) {
      card = createCardDom(worker.worker_id);
      cardDomById.set(worker.worker_id, card);
    }

    const isExpanded = state.expandedId === worker.worker_id;
    patchCardSummary(card, worker, isExpanded);
    card.detailPanel.hidden = !isExpanded;
    if (isExpanded) {
      patchCardDetail(card, worker);
    }

    if (card.root !== cursorNode) {
      elWorkerList.insertBefore(card.root, cursorNode);
    } else {
      cursorNode = cursorNode.nextElementSibling;
    }
  }
}

// Smooth 1-second live elapsed clock tick for running cards.
window.setInterval(() => {
  if (state.counts.running === 0) return;
  for (const worker of state.workers) {
    if (worker.status !== 'running') continue;
    const card = cardDomById.get(worker.worker_id);
    if (card) {
      card.timer.textContent = formatClock(liveElapsedMs(worker));
    }
  }
}, TIMER_TICK_MS);

// Header controls listeners
elFilterBar.addEventListener('click', (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('.filter-chip');
  if (!btn || !btn.dataset.filter) return;
  state.filter = btn.dataset.filter as FilterMode;
  syncHeaderAndCards();
});

// WAI-ARIA tablist keyboard navigation (ArrowLeft / ArrowRight / Home / End) (P2-4).
elFilterBar.addEventListener('keydown', (event) => {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  const visibleTabs = Array.from(
    elFilterBar.querySelectorAll<HTMLButtonElement>('.filter-chip'),
  ).filter((b) => !b.hidden);
  if (visibleTabs.length === 0) return;
  const currentIdx = visibleTabs.indexOf(document.activeElement as HTMLButtonElement);
  if (currentIdx < 0) return;

  event.preventDefault();
  let nextIdx = currentIdx;
  if (event.key === 'ArrowRight') nextIdx = (currentIdx + 1) % visibleTabs.length;
  else if (event.key === 'ArrowLeft') nextIdx = (currentIdx - 1 + visibleTabs.length) % visibleTabs.length;
  else if (event.key === 'Home') nextIdx = 0;
  else if (event.key === 'End') nextIdx = visibleTabs.length - 1;

  const targetTab = visibleTabs[nextIdx]!;
  targetTab.focus();
  if (targetTab.dataset.filter) {
    state.filter = targetTab.dataset.filter as FilterMode;
    syncHeaderAndCards();
  }
});

elWorkerList.addEventListener('click', (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-action]');
  if (!btn) return;
  if (btn.dataset.action === 'view-all-chats') {
    state.chatSelectValue = '';
    state.followActiveChat = false;
    syncHeaderAndCards();
  } else if (btn.dataset.action === 'reset-filters') {
    state.chatSelectValue = '';
    state.followActiveChat = false;
    state.filter = 'all';
    state.searchQuery = '';
    elSearchInput.value = '';
    syncHeaderAndCards();
  }
});

elChatSelect.addEventListener('change', () => {
  state.chatSelectValue = elChatSelect.value;
  state.followActiveChat =
    state.activeChatId !== null && state.chatSelectValue === `chat:${state.activeChatId}`;
  syncHeaderAndCards();
});

elSearchInput.addEventListener('input', () => {
  state.searchQuery = elSearchInput.value;
  syncHeaderAndCards();
});

elBtnRefresh.addEventListener('click', () => {
  void pollTick(true);
});

elBtnClear.addEventListener('click', () => {
  void handleClearFinished();
});

document.addEventListener('visibilitychange', () => {
  syncPollingState();
  if (!document.hidden && state.connected) {
    void pollTick();
  }
});

window.addEventListener('focus', () => {
  if (state.connected) {
    void pollTick();
  }
});

// Register MCP Apps SDK handlers BEFORE connect() so no initial notification is missed.
app.ontoolresult = (result) => {
  const payload = result.structuredContent as SnapshotPayload | undefined;
  ingestSnapshot(payload);
  if (state.expandedId) {
    void fetchWorkerDetail(state.expandedId);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

async function init(): Promise<void> {
  syncHeaderAndCards();
  try {
    await app.connect();
    state.connected = true;
    applyThemeContext(app.getHostContext());
    // Start polling schedule immediately so a transient initial poll failure still auto-recovers.
    syncPollingState();
    if (!state.receivedInitialSnapshot) {
      await pollTick();
    }
  } catch (err) {
    state.bannerError = `MCP App connection error: ${err instanceof Error ? err.message : String(err)}`;
    syncHeaderControls();
  }
}

void init();
