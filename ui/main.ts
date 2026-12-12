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
  buildChatMenuOptions,
  type ChatMenuOption,
  computeNextChatSelection,
  computePhaseCardPresentation,
  computeStepsAutoOpen,
  computeStepsSummaryLabel,
  copyTextWithFallback,
  didCursorReset,
  filterActivityForTurn,
  formatChatDisplayLabel,
  groupActivityEvents,
  isFileUriAllowedForWorker,
  isStaleDetailResponse,
  mergeIncrementalRawLogs,
  normalizeUiCwdKey,
  parseChatSelection,
  resolveDetailTurnView,
  resolveEffectiveWorkerPhase,
  shouldRefreshRawOnTabSwitch,
  shouldResetTurnDisclosure,
  summarizeTurnPrompt,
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
  infoOpen: boolean;
  promptOpen: boolean;
  stepsOpen: boolean;
  stepsInitialized: boolean;
  lastStepsStatus: WorkerStatus | null;
  lastSeenTurnCount: number;
  openHistoryTurns: Set<number>;
  openActivityGroups: Set<string>;
  threadPinnedBottom: boolean;
  logsPinnedBottom: boolean;
  loading: boolean;
  sendingFollowup: boolean;
  followupDraft: string;
  followupError: string | null;
  detailError: string | null;
  reportHint: string | null;
  lastResponseSig: string;
  lastPromptSig: string;
  lastHistorySig: string;
  lastMetaSig: string;
  lastAlertsSig: string;
  lastActivitySig: string;
  renderedRawLogCount: number;
}

interface ListCardDom {
  root: HTMLElement;
  summary: HTMLElement;
  openBtn: HTMLButtonElement;
  dot: HTMLElement;
  name: HTMLElement;
  timer: HTMLElement;
  stopBtn: HTMLButtonElement;
  deleteBtn: HTMLButtonElement;
  badges: HTMLElement;
  actionStrip: HTMLElement;
  actionPill: HTMLElement;
  actionText: HTMLElement;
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
  chatMenuOpen: false,
  chatMenuOptions: [] as ChatMenuOption[],
  chatMenuFocusIndex: -1,
  followActiveChat: true,
  initializedSelection: false,
  receivedInitialSnapshot: false,
  searchQuery: '',
  selectedWorkerId: null as string | null,
  renderedDetailWorkerId: null as string | null,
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

const cardDomById = new Map<string, ListCardDom>();
const buttonFeedbackTimers = new WeakMap<HTMLButtonElement, number>();
let pendingPromptSync: { workerId: string; open: boolean } | null = null;
let pendingStepsSync: { workerId: string; open: boolean } | null = null;

const app = new App({ name: 'subagent-hub', version: '0.8.2' }, {});

// Global & Master List View elements
const elSrStatus = document.getElementById('sr-status')!;
const elListView = document.getElementById('list-view')!;
const elCountRunning = document.getElementById('count-running')!;
const elCountCompleted = document.getElementById('count-completed')!;
const elCountFailed = document.getElementById('count-failed')!;
const elCountStopped = document.getElementById('count-stopped')!;
const elPollBadge = document.getElementById('poll-badge')!;
const elBtnRefresh = document.getElementById('btn-refresh') as HTMLButtonElement;
const elBtnClear = document.getElementById('btn-clear') as HTMLButtonElement;
const elChatDropdown = document.getElementById('chat-dropdown')!;
const elChatTrigger = document.getElementById('chat-select-trigger') as HTMLButtonElement;
const elChatTriggerDot = document.getElementById('chat-select-dot')!;
const elChatTriggerLabel = document.getElementById('chat-select-label')!;
const elChatTriggerCount = document.getElementById('chat-select-count')!;
const elChatMenu = document.getElementById('chat-select-menu')!;
const elSearchInput = document.getElementById('search-input') as HTMLInputElement;
const elFilterBar = document.getElementById('filter-bar')!;
const elFilterStopped = document.getElementById('filter-stopped') as HTMLButtonElement;
const elErrorBanner = document.getElementById('error-banner')!;
const elWorkerList = document.getElementById('worker-list')!;

// Full-Height Master-Detail View elements
const elDetailView = document.getElementById('detail-view')!;
const elBtnBack = document.getElementById('btn-back') as HTMLButtonElement;
const elDetailDot = document.getElementById('detail-dot')!;
const elDetailName = document.getElementById('detail-name')!;
const elDetailTimer = document.getElementById('detail-timer')!;
const elDetailRefreshBtn = document.getElementById('detail-refresh-btn') as HTMLButtonElement;
const elDetailInfoBtn = document.getElementById('detail-info-btn') as HTMLButtonElement;
const elDetailOpenReportBtn = document.getElementById('detail-open-report-btn') as HTMLButtonElement;
const elDetailStopBtn = document.getElementById('detail-stop-btn') as HTMLButtonElement;
const elDetailDeleteBtn = document.getElementById('detail-delete-btn') as HTMLButtonElement;
const elDetailBadges = document.getElementById('detail-badges')!;
const elDetailInfoDrawer = document.getElementById('detail-info-drawer')!;
const elDetailMetaGrid = document.getElementById('detail-meta-grid')!;
const elDetailThread = document.getElementById('detail-thread')!;
const elDetailAlerts = document.getElementById('detail-alerts')!;
const elDetailReportHint = document.getElementById('detail-report-hint')!;
const elDetailHistoryTurns = document.getElementById('detail-history-turns')!;
const elDetailTurnDivider = document.getElementById('detail-turn-divider')!;
const elDetailTurnLabel = document.getElementById('detail-turn-label')!;
const elDetailPromptStrip = document.getElementById('detail-prompt-strip') as HTMLDetailsElement;
const elDetailPromptPreview = document.getElementById('detail-prompt-preview')!;
const elDetailPromptBody = document.getElementById('detail-prompt-body')!;
const elDetailStepsStrip = document.getElementById('detail-steps-strip') as HTMLDetailsElement;
const elDetailStepsIcon = document.getElementById('detail-steps-icon')!;
const elDetailStepsPrimary = document.getElementById('detail-steps-primary')!;
const elDetailStepsSecondary = document.getElementById('detail-steps-secondary')!;
const elDetailTabActivity = document.getElementById('detail-tab-activity') as HTMLButtonElement;
const elDetailTabRaw = document.getElementById('detail-tab-raw') as HTMLButtonElement;
const elDetailCopyLogs = document.getElementById('detail-copy-logs') as HTMLButtonElement;
const elDetailActivityBox = document.getElementById('detail-activity-box')!;
const elDetailRawBox = document.getElementById('detail-raw-box')!;
const elDetailLogsJump = document.getElementById('detail-logs-jump') as HTMLButtonElement;
const elDetailStreamingPill = document.getElementById('detail-streaming-pill')!;
const elDetailRespPreview = document.getElementById('detail-resp-preview') as HTMLButtonElement;
const elDetailRespRaw = document.getElementById('detail-resp-raw') as HTMLButtonElement;
const elDetailCopyResp = document.getElementById('detail-copy-resp') as HTMLButtonElement;
const elDetailResponseBox = document.getElementById('detail-response-box')!;
const elDetailThreadJump = document.getElementById('detail-thread-jump') as HTMLButtonElement;
const elDetailFollowupBar = document.getElementById('detail-followup-bar')!;
const elDetailFollowupStatus = document.getElementById('detail-followup-status')!;
const elDetailFollowupInput = document.getElementById('detail-followup-input') as HTMLTextAreaElement;
const elDetailFollowupSend = document.getElementById('detail-followup-send') as HTMLButtonElement;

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
      infoOpen: false,
      promptOpen: false,
      stepsOpen: false,
      stepsInitialized: false,
      lastStepsStatus: null,
      lastSeenTurnCount: 0,
      openHistoryTurns: new Set<number>(),
      openActivityGroups: new Set<string>(),
      threadPinnedBottom: false,
      logsPinnedBottom: true,
      loading: false,
      sendingFollowup: false,
      followupDraft: '',
      followupError: null,
      detailError: null,
      reportHint: null,
      lastResponseSig: '',
      lastPromptSig: '',
      lastHistorySig: '',
      lastMetaSig: '',
      lastAlertsSig: '',
      lastActivitySig: '',
      renderedRawLogCount: 0,
    };
    state.caches.set(workerId, cache);
  }
  return cache;
}

function resetDetailRenderSignatures(cache: WorkerUiCache): void {
  cache.lastResponseSig = '';
  cache.lastPromptSig = '';
  cache.lastHistorySig = '';
  cache.lastMetaSig = '';
  cache.lastAlertsSig = '';
  cache.lastActivitySig = '';
  cache.renderedRawLogCount = 0;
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

function isNearBottom(el: HTMLElement, threshold = 32): boolean {
  if (el.clientHeight <= 0) {
    return false;
  }
  return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
}

function autoResizeFollowupInput(): void {
  elDetailFollowupInput.style.height = 'auto';
  const nextHeight = Math.max(30, Math.min(110, elDetailFollowupInput.scrollHeight));
  elDetailFollowupInput.style.height = `${nextHeight}px`;
}

function execCommandCopyFallback(text: string): boolean {
  const prevActive = document.activeElement as HTMLElement | null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.readOnly = true;
  textarea.setAttribute('aria-hidden', 'true');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  textarea.style.opacity = '0';
  textarea.style.pointerEvents = 'none';
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } finally {
    document.body.removeChild(textarea);
    try {
      prevActive?.focus?.({ preventScroll: true });
    } catch {
      // Ignore focus restore errors if previous element was detached.
    }
  }
}

function setButtonTransientLabel(
  button: HTMLButtonElement | undefined,
  feedback: string,
  durationMs: number,
  fallbackDefault = 'Copy',
): void {
  if (!button) return;
  if (!button.dataset.origLabel) {
    button.dataset.origLabel = button.textContent?.trim() || fallbackDefault;
  }
  const origLabel = button.dataset.origLabel;
  const prevTimer = buttonFeedbackTimers.get(button);
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer);
  }
  button.textContent = feedback;
  const timerId = window.setTimeout(() => {
    buttonFeedbackTimers.delete(button);
    if (button.textContent === feedback) {
      button.textContent = origLabel;
    }
  }, durationMs);
  buttonFeedbackTimers.set(button, timerId);
}

async function copyText(text: string, button?: HTMLButtonElement): Promise<boolean> {
  if (!text) {
    setButtonTransientLabel(button, 'Empty', 1200);
    return false;
  }

  const ok = await copyTextWithFallback(text, {
    writeClipboard:
      navigator.clipboard && typeof navigator.clipboard.writeText === 'function'
        ? (value) => navigator.clipboard.writeText(value)
        : undefined,
    execCommandCopy: execCommandCopyFallback,
  });

  setButtonTransientLabel(button, ok ? 'Copied' : 'Copy failed', ok ? 1200 : 1500);
  return ok;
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
      syncDetailViewIfActive(workerId);
      return;
    }
    const opened = await openFileUriInAntigravity(href);
    if (!opened) {
      const copied = await copyText(href);
      cache.reportHint = copied
        ? `Could not open in fileView; copied URI: ${href}`
        : `Could not open in fileView (URI): ${href}`;
      syncDetailViewIfActive(workerId);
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

function openDetailView(workerId: string): void {
  if (state.selectedWorkerId && state.selectedWorkerId !== workerId) {
    const prevCache = state.caches.get(state.selectedWorkerId);
    if (prevCache) {
      prevCache.followupDraft = elDetailFollowupInput.value;
    }
  }
  setChatMenuOpen(false);
  state.selectedWorkerId = workerId;
  elListView.hidden = true;
  elDetailView.hidden = false;
  syncDetailView();
  elDetailThread.scrollTop = 0;
  elBtnBack.focus();
  void fetchWorkerDetail(workerId);
}

function closeDetailView(restoreFocus = false): void {
  const closingId = state.selectedWorkerId;
  if (closingId) {
    const prevCache = state.caches.get(closingId);
    if (prevCache) {
      prevCache.followupDraft = elDetailFollowupInput.value;
    }
  }
  state.selectedWorkerId = null;
  state.renderedDetailWorkerId = null;
  elDetailView.hidden = true;
  elListView.hidden = false;
  syncListView();
  if (restoreFocus) {
    const target = closingId ? cardDomById.get(closingId)?.openBtn : null;
    (target ?? elBtnRefresh).focus();
  }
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
  if (state.selectedWorkerId && !activeIds.has(state.selectedWorkerId)) {
    closeDetailView(elDetailView.contains(document.activeElement));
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
  syncActiveView();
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
  syncDetailViewIfActive(workerId);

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

    // If the MCP server restarted and sequence numbers reset below our cursor, resync once cleanly.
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
      syncDetailViewIfActive(workerId);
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
    if (state.selectedWorkerId) {
      const selected = state.workers.find((w) => w.worker_id === state.selectedWorkerId);
      if (selected) {
        const cache = getOrCreateCache(selected.worker_id);
        const needsRefresh =
          forceFull ||
          selected.status === 'running' ||
          !cache.detail ||
          cache.detail.status !== selected.status ||
          cache.detail.turn_count !== selected.turn_count;
        if (needsRefresh) {
          await fetchWorkerDetail(selected.worker_id);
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
  syncActiveView();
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
      if (state.selectedWorkerId === workerId) {
        await fetchWorkerDetail(workerId);
      }
    }
  } catch (err) {
    state.bannerError = err instanceof Error ? err.message : String(err);
  } finally {
    state.stoppingIds.delete(workerId);
    syncActiveView();
  }
}

async function handleDeleteWorker(workerId: string): Promise<void> {
  if (!state.connected || state.deletingIds.has(workerId)) return;
  state.deletingIds.add(workerId);
  syncActiveView();
  try {
    const result = await app.callServerTool({
      name: 'remove_subagent',
      arguments: { worker_id: workerId },
    });
    const payload = result.structuredContent as SnapshotPayload | undefined;
    if (result.isError) {
      state.bannerError = payload?.error ?? `Failed to remove worker ${workerId}`;
    } else {
      const wasSelected = state.selectedWorkerId === workerId;
      ingestSnapshot(payload);
      if (wasSelected) {
        if (state.selectedWorkerId === workerId) {
          closeDetailView(true);
        } else {
          // ingestSnapshot already removed the deleted card & closed detail view;
          // restore keyboard focus explicitly since disabling #detail-delete-btn blurred focus.
          elBtnRefresh.focus();
        }
      }
    }
  } catch (err) {
    state.bannerError = err instanceof Error ? err.message : String(err);
  } finally {
    state.deletingIds.delete(workerId);
    syncActiveView();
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

async function handleSendFollowup(): Promise<void> {
  const workerId = state.selectedWorkerId;
  if (!workerId || !state.connected) return;
  const cache = getOrCreateCache(workerId);
  const prompt = elDetailFollowupInput.value.trim();
  if (!prompt || cache.sendingFollowup) return;

  cache.sendingFollowup = true;
  cache.followupError = null;
  syncDetailViewIfActive(workerId);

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
      elDetailFollowupInput.value = '';
      autoResizeFollowupInput();
      cache.followupDraft = '';
      cache.followupError = null;
      // Fresh turn starts cleanly with collapsed live shimmering Steps bar & collapsed Prompt strip.
      cache.promptOpen = false;
      cache.stepsOpen = false;
      cache.stepsInitialized = false;
      cache.lastStepsStatus = null;
      cache.threadPinnedBottom = true;
      ingestSnapshot(payload);
      await fetchWorkerDetail(workerId);
      elDetailThread.scrollTop = elDetailThread.scrollHeight;
    }
  } catch (err) {
    cache.followupError = err instanceof Error ? err.message : String(err);
  } finally {
    cache.sendingFollowup = false;
    syncDetailViewIfActive(workerId);
  }
}

/* ============================
   Custom Themed Chat Dropdown
   ============================ */

function syncChatMenuFocusVisuals(): void {
  const optEls = elChatMenu.querySelectorAll<HTMLButtonElement>('.chat-option');
  let activeId = '';
  optEls.forEach((btn, idx) => {
    const focused = idx === state.chatMenuFocusIndex;
    btn.classList.toggle('focused', focused);
    if (focused) {
      activeId = btn.id;
      btn.scrollIntoView({ block: 'nearest' });
    }
  });
  if (activeId) {
    elChatTrigger.setAttribute('aria-activedescendant', activeId);
  } else {
    elChatTrigger.removeAttribute('aria-activedescendant');
  }
}

function setChatMenuOpen(open: boolean, returnFocusToTrigger = false): void {
  state.chatMenuOpen = open;
  elChatDropdown.classList.toggle('open', open);
  elChatTrigger.setAttribute('aria-expanded', String(open));
  elChatMenu.hidden = !open;
  if (open) {
    const selectedIdx = state.chatMenuOptions.findIndex((o) => o.value === state.chatSelectValue);
    state.chatMenuFocusIndex = selectedIdx >= 0 ? selectedIdx : 0;
    syncChatMenuFocusVisuals();
  } else {
    state.chatMenuFocusIndex = -1;
    elChatTrigger.removeAttribute('aria-activedescendant');
    if (returnFocusToTrigger) {
      elChatTrigger.focus();
    }
  }
}

function selectChatOption(value: string, returnFocusToTrigger = false): void {
  state.chatSelectValue = value;
  state.followActiveChat =
    state.activeChatId !== null && state.chatSelectValue === `chat:${state.activeChatId}`;
  setChatMenuOpen(false, returnFocusToTrigger);
  syncListView();
}

function syncChatSelectOptions(): void {
  const cwdCounts = new Map<string, number>();
  for (const w of state.workers) {
    const key = normalizeUiCwdKey(w.cwd);
    if (key) {
      cwdCounts.set(key, (cwdCounts.get(key) ?? 0) + 1);
    }
  }

  const { options, resolvedValue } = buildChatMenuOptions({
    chats: state.availableChats,
    cwds: state.availableCwds,
    totalWorkers: state.workers.length,
    cwdWorkerCounts: cwdCounts,
    activeChatId: state.activeChatId,
    selectedValue: state.chatSelectValue,
  });

  state.chatSelectValue = resolvedValue;
  state.chatMenuOptions = options;

  const selectedOpt =
    options.find((o) => o.value === resolvedValue) ??
    options.find((o) => o.value === '') ??
    options[0];
  if (selectedOpt) {
    const displayLabel =
      selectedOpt.group === 'workspaces' ? `dir: ${selectedOpt.label}` : selectedOpt.label;
    elChatTriggerDot.hidden = !selectedOpt.isActiveChat;
    elChatTriggerLabel.textContent = displayLabel;
    elChatTrigger.title = selectedOpt.fullTitle;
    const countSuffix =
      selectedOpt.count !== null ? ` (${selectedOpt.count})` : '';
    elChatTrigger.setAttribute(
      'aria-label',
      `Filter by conversation or workspace: ${displayLabel}${countSuffix}`,
    );
    if (selectedOpt.count !== null) {
      elChatTriggerCount.hidden = false;
      elChatTriggerCount.textContent = String(selectedOpt.count);
    } else {
      elChatTriggerCount.hidden = true;
    }
  }

  const menuSig =
    `${resolvedValue}::` +
    options
      .map(
        (o) =>
          `${o.group}|${o.value}|${o.label}|${o.fullTitle}|${o.count ?? ''}|${o.isActiveChat ? 1 : 0}`,
      )
      .join(';;');

  if (elChatMenu.dataset.sig !== menuSig) {
    elChatMenu.dataset.sig = menuSig;
    const frag = document.createDocumentFragment();
    let prevGroup: ChatMenuOption['group'] | null = null;

    options.forEach((opt, idx) => {
      if (opt.group !== prevGroup) {
        if (prevGroup !== null) {
          const divider = document.createElement('div');
          divider.className = 'chat-group-divider';
          divider.setAttribute('role', 'separator');
          frag.appendChild(divider);
        }
        if (opt.group === 'chats') {
          const hdr = document.createElement('div');
          hdr.className = 'chat-group-label';
          hdr.textContent = 'Other Conversations';
          frag.appendChild(hdr);
        } else if (opt.group === 'workspaces') {
          const hdr = document.createElement('div');
          hdr.className = 'chat-group-label';
          hdr.textContent = 'Workspaces';
          frag.appendChild(hdr);
        }
        prevGroup = opt.group;
      }

      const isSelected = opt.value === resolvedValue;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.tabIndex = -1;
      btn.id = `chat-opt-${idx}`;
      btn.className = `chat-option${isSelected ? ' selected' : ''}`;
      btn.setAttribute('role', 'option');
      btn.setAttribute('aria-selected', String(isSelected));
      btn.dataset.value = opt.value;
      btn.dataset.index = String(idx);
      btn.title = opt.fullTitle;

      const leadingHtml = opt.isActiveChat
        ? '<span class="chat-opt-leading"><span class="chat-opt-dot"></span></span>'
        : opt.group === 'workspaces'
          ? '<span class="chat-opt-leading" aria-hidden="true">▸</span>'
          : opt.value === ''
            ? '<span class="chat-opt-leading" aria-hidden="true">◎</span>'
            : '<span class="chat-opt-leading" aria-hidden="true">•</span>';

      const badgeHtml = opt.isActiveChat ? '<span class="chat-opt-badge">Current</span>' : '';
      const countHtml =
        opt.count !== null ? `<span class="chat-opt-count">${opt.count}</span>` : '';
      const checkHtml = `<span class="chat-opt-check" aria-hidden="true">${isSelected ? '✓' : ''}</span>`;

      btn.innerHTML = `${leadingHtml}<span class="chat-opt-text">${escapeHtml(opt.label)}</span>${badgeHtml}${countHtml}${checkHtml}`;
      frag.appendChild(btn);
    });

    elChatMenu.innerHTML = '';
    elChatMenu.appendChild(frag);
    if (state.chatMenuOpen) {
      if (state.chatMenuFocusIndex >= options.length) {
        state.chatMenuFocusIndex = Math.max(0, options.length - 1);
      }
      syncChatMenuFocusVisuals();
    }
  }
}

/* ============================
   Master List View Rendering
   ============================ */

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

function renderBadgesHtml(worker: WorkerSummary, includeChatBadge: boolean): string {
  const permClass = worker.permission_mode === 'workspace-write' ? 'badge-rw' : 'badge-ro';
  const parts: string[] = [
    `<span class="badge badge-model" title="Model">${escapeHtml(worker.model ?? 'default')}</span>`,
  ];
  if (worker.effort) {
    parts.push(`<span class="badge badge-effort">effort:${escapeHtml(worker.effort)}</span>`);
  }
  parts.push(`<span class="badge ${permClass}">${escapeHtml(worker.permission_mode)}</span>`);
  if (includeChatBadge && worker.chat_id) {
    const chatBadgeLabel = formatChatDisplayLabel(
      { chat_id: worker.chat_id, chat_name: worker.chat_name, cwd: worker.cwd },
      22,
    );
    const fullTitle = worker.chat_name
      ? `${worker.chat_name} (${worker.chat_id})`
      : worker.chat_id;
    parts.push(
      `<span class="badge badge-chat" title="${escapeHtml(fullTitle)}">${escapeHtml(chatBadgeLabel)}</span>`,
    );
  }
  if (worker.turn_count > 1) {
    parts.push(`<span class="badge badge-turn">${worker.turn_count} turns</span>`);
  }
  const steps = worker.live_step_count ?? 0;
  if (worker.status === 'running' && steps > 0) {
    parts.push(`<span class="badge badge-turn">${steps === 1 ? '1 step' : `${steps} steps`}</span>`);
  }
  if (worker.status === 'stopped' && worker.conversation_id) {
    parts.push('<span class="badge badge-resumable">Resumable</span>');
  }
  if (worker.exit_code !== null) {
    const cls = worker.exit_code === 0 ? 'badge-exit-ok' : 'badge-exit-err';
    parts.push(`<span class="badge ${cls}">exit ${worker.exit_code}</span>`);
  }
  return parts.join('');
}

function createListCardDom(workerId: string): ListCardDom {
  const root = document.createElement('article');
  root.className = 'worker-card';
  root.dataset.cardId = workerId;

  root.innerHTML = `
    <div class="card-topbar" aria-hidden="true"><div class="card-topbar-fill"></div></div>
    <div class="card-summary">
      <div class="card-row-top">
        <button type="button" class="card-expand-btn" aria-label="Open subagent details">
          <span class="dot"></span>
          <span class="worker-name"></span>
        </button>
        <div class="card-top-right">
          <span class="elapsed-timer">00:00</span>
          <button type="button" class="mini-btn stop-btn" aria-label="Stop running subagent" hidden>Stop</button>
          <button type="button" class="mini-btn delete-btn" title="Remove worker and report" aria-label="Remove worker and report" hidden>×</button>
          <span class="chevron" aria-hidden="true">›</span>
        </div>
      </div>
      <div class="badges-row"></div>
      <div class="action-strip"><span class="phase-pill"></span><span class="action-text"></span></div>
    </div>
  `;

  const summary = root.querySelector<HTMLElement>('.card-summary')!;
  const openBtn = root.querySelector<HTMLButtonElement>('.card-expand-btn')!;
  const dot = root.querySelector<HTMLElement>('.dot')!;
  const name = root.querySelector<HTMLElement>('.worker-name')!;
  const timer = root.querySelector<HTMLElement>('.elapsed-timer')!;
  const stopBtn = root.querySelector<HTMLButtonElement>('.stop-btn')!;
  const deleteBtn = root.querySelector<HTMLButtonElement>('.delete-btn')!;
  const badges = root.querySelector<HTMLElement>('.badges-row')!;
  const actionStrip = root.querySelector<HTMLElement>('.action-strip')!;
  const actionPill = root.querySelector<HTMLElement>('.phase-pill')!;
  const actionText = root.querySelector<HTMLElement>('.action-text')!;

  openBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openDetailView(workerId);
  });

  summary.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).closest('button, a, input, select, textarea')) {
      return;
    }
    openDetailView(workerId);
  });

  stopBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void handleStopWorker(workerId);
  });

  deleteBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void handleDeleteWorker(workerId);
  });

  return {
    root,
    summary,
    openBtn,
    dot,
    name,
    timer,
    stopBtn,
    deleteBtn,
    badges,
    actionStrip,
    actionPill,
    actionText,
  };
}

function patchListCard(card: ListCardDom, worker: WorkerSummary): void {
  const isRunning = worker.status === 'running';
  const isStopping = state.stoppingIds.has(worker.worker_id);
  const isDeleting = state.deletingIds.has(worker.worker_id);
  const pres = computePhaseCardPresentation({
    worker,
    isStoppingUi: isStopping,
    nowMs: Date.now(),
  });

  const nextCardClass = `worker-card phase-${pres.phase}${pres.isActive ? ' is-active' : ''}`;
  if (card.root.className !== nextCardClass) {
    card.root.className = nextCardClass;
  }

  const nextDotClass = `dot dot-${pres.phase}`;
  if (card.dot.className !== nextDotClass) {
    card.dot.className = nextDotClass;
  }
  if (card.name.textContent !== worker.name) {
    card.name.textContent = worker.name;
  }
  card.name.title = `${worker.name} (${worker.worker_id})`;
  card.openBtn.setAttribute('aria-label', `Open ${worker.name} details`);

  const clockText = formatClock(liveElapsedMs(worker));
  if (card.timer.textContent !== clockText) {
    card.timer.textContent = clockText;
  }

  card.stopBtn.hidden = !isRunning;
  card.stopBtn.disabled = isStopping;
  card.stopBtn.textContent = isStopping ? 'Stopping…' : 'Stop';

  card.deleteBtn.hidden = isRunning;
  card.deleteBtn.disabled = isDeleting;

  const includeChatBadge = !state.chatSelectValue.startsWith('chat:');
  const badgeSig = `${worker.model ?? 'default'}|${worker.effort ?? ''}|${worker.permission_mode}|${includeChatBadge ? `${worker.chat_id ?? ''}:${worker.chat_name ?? ''}` : ''}|${worker.turn_count}|${worker.status}|${worker.live_step_count ?? 0}|${worker.conversation_id ? 1 : 0}|${worker.exit_code ?? ''}`;
  if (card.badges.dataset.sig !== badgeSig) {
    card.badges.dataset.sig = badgeSig;
    card.badges.innerHTML = renderBadgesHtml(worker, includeChatBadge);
  }

  const nextActionStripClass = `action-strip status-${worker.status}`;
  if (card.actionStrip.className !== nextActionStripClass) {
    card.actionStrip.className = nextActionStripClass;
  }
  let actionTitleChanged = false;
  if (card.actionPill.textContent !== pres.pillLabel) {
    card.actionPill.textContent = pres.pillLabel;
    actionTitleChanged = true;
  }
  const nextTextClass = `action-text${pres.phase === 'tool' ? ' is-mono' : ''}`;
  if (card.actionText.className !== nextTextClass) {
    card.actionText.className = nextTextClass;
  }
  if (card.actionText.textContent !== pres.detailText) {
    card.actionText.textContent = pres.detailText;
    actionTitleChanged = true;
  }
  if (actionTitleChanged) {
    card.actionStrip.title = `${pres.pillLabel} — ${pres.detailText}`;
  }
}

function syncListView(): void {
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

  elWorkerList.querySelector('.empty-state')?.remove();

  const visibleIds = new Set(visibleWorkers.map((w) => w.worker_id));
  for (const [id, card] of Array.from(cardDomById.entries())) {
    if (!visibleIds.has(id)) {
      card.root.remove();
      cardDomById.delete(id);
    }
  }

  let cursorNode = elWorkerList.firstElementChild;
  for (const worker of visibleWorkers) {
    let card = cardDomById.get(worker.worker_id);
    if (!card) {
      card = createListCardDom(worker.worker_id);
      cardDomById.set(worker.worker_id, card);
    }
    patchListCard(card, worker);
    if (card.root !== cursorNode) {
      elWorkerList.insertBefore(card.root, cursorNode);
    } else {
      cursorNode = cursorNode.nextElementSibling;
    }
  }
}

/* ============================
   Full-Height Detail View Rendering
   ============================ */

function activityIcon(evt: ActivityEvent): string {
  if (evt.state === 'error') return '✗';
  if (evt.kind === 'init') return '●';
  if (evt.kind === 'tool') return evt.state === 'active' ? '⚙' : '✓';
  if (evt.kind === 'subagent') return '↳';
  if (evt.kind === 'response') return evt.state === 'active' ? '✎' : '✓';
  if (evt.kind === 'result') return '✓';
  return '•';
}

function buildActivityFragment(
  events: ActivityEvent[],
  openGroups: Set<string>,
): DocumentFragment {
  const displayItems = groupActivityEvents(events);
  const frag = document.createDocumentFragment();

  for (const item of displayItems) {
    if (item.type === 'read_file_group') {
      const details = document.createElement('details');
      details.className = `activity-group act-${item.state}`;
      details.dataset.groupKey = item.key;
      if (openGroups.has(item.key)) {
        details.open = true;
      }
      details.addEventListener('toggle', () => {
        if (details.open) {
          openGroups.add(item.key);
        } else {
          openGroups.delete(item.key);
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

  return frag;
}

function countLogicalSteps(events: ActivityEvent[]): number {
  return groupActivityEvents(events).reduce(
    (sum, item) => sum + (item.type === 'read_file_group' ? item.items.length : 1),
    0,
  );
}

function patchDetailActivityList(
  events: ActivityEvent[],
  cache: WorkerUiCache,
): void {
  if (events.length === 0) {
    if (cache.lastActivitySig !== 'empty' || elDetailActivityBox.childElementCount === 0) {
      cache.lastActivitySig = 'empty';
      elDetailActivityBox.innerHTML =
        '<div class="detail-hint">No activity events captured yet.</div>';
    }
    return;
  }

  const lastEvt = events[events.length - 1];
  const actSig = `${events.length}:${lastEvt?.seq ?? 0}:${lastEvt?.state ?? ''}`;
  if (cache.lastActivitySig === actSig) {
    return;
  }
  cache.lastActivitySig = actSig;

  const wasAtBottom = cache.logsPinnedBottom || isNearBottom(elDetailActivityBox);
  const savedScrollTop = elDetailActivityBox.scrollTop;
  const frag = buildActivityFragment(events, cache.openActivityGroups);

  elDetailActivityBox.innerHTML = '';
  elDetailActivityBox.appendChild(frag);

  if (wasAtBottom) {
    elDetailActivityBox.scrollTop = elDetailActivityBox.scrollHeight;
    elDetailLogsJump.hidden = true;
  } else {
    elDetailActivityBox.scrollTop = savedScrollTop;
    elDetailLogsJump.hidden = false;
  }
}

function patchDetailRawLogList(cache: WorkerUiCache): void {
  if (cache.rawLogs.length === 0) {
    if (cache.renderedRawLogCount !== 0 || elDetailRawBox.childElementCount === 0) {
      cache.renderedRawLogCount = 0;
      elDetailRawBox.innerHTML =
        '<div class="detail-hint">No raw diagnostic logs captured yet.</div>';
    }
    return;
  }

  if (cache.renderedRawLogCount === 0) {
    elDetailRawBox.innerHTML = '';
  }

  if (cache.renderedRawLogCount >= cache.rawLogs.length) {
    return;
  }

  const wasAtBottom = cache.logsPinnedBottom || isNearBottom(elDetailRawBox);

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
    elDetailRawBox.appendChild(row);
  }

  while (elDetailRawBox.childElementCount > MAX_RENDERED_RAW_LOGS) {
    elDetailRawBox.firstElementChild?.remove();
  }

  cache.renderedRawLogCount = cache.rawLogs.length;

  if (wasAtBottom) {
    elDetailRawBox.scrollTop = elDetailRawBox.scrollHeight;
    elDetailLogsJump.hidden = true;
  } else {
    elDetailLogsJump.hidden = false;
  }
}

function patchHistoryTurns(
  priorTurns: TurnRecord[],
  totalTurns: number,
  cache: WorkerUiCache,
): void {
  if (priorTurns.length === 0) {
    elDetailHistoryTurns.hidden = true;
    if (cache.lastHistorySig !== '') {
      cache.lastHistorySig = '';
      elDetailHistoryTurns.innerHTML = '';
    }
    return;
  }

  elDetailHistoryTurns.hidden = false;
  const sig = priorTurns
    .map((t) => {
      const turnActs = filterActivityForTurn(cache.activity, t.turn, totalTurns);
      return `${t.turn}:${t.status}:${t.prompt.length}:${t.response.length}:${turnActs.length}`;
    })
    .join('|');

  if (cache.lastHistorySig === sig) {
    return;
  }
  cache.lastHistorySig = sig;

  const frag = document.createDocumentFragment();
  for (const t of priorTurns) {
    const details = document.createElement('details');
    details.className = 'history-turn';
    details.dataset.turn = String(t.turn);
    if (cache.openHistoryTurns.has(t.turn)) {
      details.open = true;
    }
    details.addEventListener('toggle', () => {
      if (details.open) {
        cache.openHistoryTurns.add(t.turn);
      } else {
        cache.openHistoryTurns.delete(t.turn);
      }
    });

    const preview = summarizeTurnPrompt(t.prompt, 64);
    const summaryEl = document.createElement('summary');
    summaryEl.className = 'history-turn-summary';
    summaryEl.innerHTML = `
      <span class="dot dot-${escapeHtml(t.status)}"></span>
      <span class="history-turn-tag">Turn #${t.turn}</span>
      <span class="history-turn-preview" title="${escapeHtml(preview)}">${escapeHtml(preview)}</span>
      <span class="elapsed-timer">${formatClock(t.elapsed_ms)}</span>
      <span class="strip-caret" aria-hidden="true">▸</span>
    `;
    details.appendChild(summaryEl);

    const bodyEl = document.createElement('div');
    bodyEl.className = 'history-turn-body';

    const promptDiv = document.createElement('div');
    promptDiv.className = 'history-turn-prompt md-body';
    promptDiv.innerHTML = renderSafeMarkdown(t.prompt, { disableLinks: true });
    bodyEl.appendChild(promptDiv);

    if (t.error) {
      const errDiv = document.createElement('div');
      errDiv.className = 'detail-alert detail-alert-error';
      errDiv.innerHTML = `<strong>Error:</strong> ${escapeHtml(t.error)}`;
      bodyEl.appendChild(errDiv);
    }

    if (t.denied_actions.length > 0) {
      const names = t.denied_actions.map((d) => d.display_name || d.action).join(', ');
      const warnDiv = document.createElement('div');
      warnDiv.className = 'detail-alert detail-alert-warn';
      warnDiv.innerHTML = `<strong>Denied:</strong> ${escapeHtml(names)}`;
      bodyEl.appendChild(warnDiv);
    }

    const turnActs = filterActivityForTurn(cache.activity, t.turn, totalTurns);
    if (turnActs.length > 0) {
      const stepCount = countLogicalSteps(turnActs);
      const stepsDetails = document.createElement('details');
      stepsDetails.className = 'history-turn-steps';
      const stepsSum = document.createElement('summary');
      stepsSum.innerHTML = `<span>Steps (${stepCount})</span><span class="strip-caret" aria-hidden="true">▸</span>`;
      stepsDetails.appendChild(stepsSum);

      const stepsBody = document.createElement('div');
      stepsBody.className = 'history-turn-steps-body';
      stepsBody.appendChild(buildActivityFragment(turnActs, cache.openActivityGroups));
      stepsDetails.appendChild(stepsBody);
      bodyEl.appendChild(stepsDetails);
    }

    const respHead = document.createElement('div');
    respHead.className = 'history-turn-response-head';
    respHead.innerHTML = `
      <span class="section-title">Response</span>
      <button type="button" class="mini-btn" data-copy-turn="${t.turn}">Copy</button>
    `;
    bodyEl.appendChild(respHead);

    const respDiv = document.createElement('div');
    respDiv.className = 'history-turn-response md-body';
    respDiv.innerHTML = t.response.trim()
      ? renderSafeMarkdown(t.response)
      : '<div class="response-waiting">(no response text)</div>';
    bodyEl.appendChild(respDiv);

    details.appendChild(bodyEl);
    frag.appendChild(details);
  }

  elDetailHistoryTurns.innerHTML = '';
  elDetailHistoryTurns.appendChild(frag);
}

function syncDetailView(): void {
  const workerId = state.selectedWorkerId;
  if (!workerId) {
    return;
  }
  const worker = state.workers.find((w) => w.worker_id === workerId);
  if (!worker) {
    closeDetailView();
    return;
  }

  const cache = getOrCreateCache(workerId);
  const switchingWorker = state.renderedDetailWorkerId !== workerId;
  if (switchingWorker) {
    state.renderedDetailWorkerId = workerId;
    resetDetailRenderSignatures(cache);
    elDetailRawBox.innerHTML = '';
    elDetailActivityBox.innerHTML = '';
    elDetailHistoryTurns.innerHTML = '';
    elDetailLogsJump.hidden = true;
    elDetailThreadJump.hidden = true;
    elDetailFollowupInput.value = cache.followupDraft;
    autoResizeFollowupInput();
  }

  const detail = cache.detail;

  // 1. Header identity, controls & badges
  const isRunning = worker.status === 'running';
  const isStopping = state.stoppingIds.has(workerId);
  const isDeleting = state.deletingIds.has(workerId);
  const activePhase = resolveEffectiveWorkerPhase(worker, isStopping);

  elDetailDot.className = `dot dot-${activePhase}`;
  if (elDetailName.textContent !== worker.name) {
    elDetailName.textContent = worker.name;
    elDetailName.title = `${worker.name} (${worker.worker_id})`;
  }
  elDetailTimer.textContent = formatClock(liveElapsedMs(worker));

  elDetailStopBtn.hidden = !isRunning;
  elDetailStopBtn.disabled = isStopping;
  elDetailStopBtn.textContent = isStopping ? 'Stopping…' : 'Stop';

  elDetailDeleteBtn.hidden = isRunning;
  elDetailDeleteBtn.disabled = isDeleting;

  elDetailOpenReportBtn.hidden = !detail?.report_path;

  elDetailInfoBtn.classList.toggle('active', cache.infoOpen);
  elDetailInfoBtn.setAttribute('aria-expanded', String(cache.infoOpen));
  elDetailInfoDrawer.hidden = !cache.infoOpen;

  const badgeSig = `${worker.model ?? 'default'}|${worker.effort ?? ''}|${worker.permission_mode}|${worker.chat_id ?? ''}:${worker.chat_name ?? ''}|${worker.turn_count}|${worker.status}|${worker.live_step_count ?? 0}|${worker.conversation_id ? 1 : 0}|${worker.exit_code ?? ''}`;
  if (elDetailBadges.dataset.sig !== badgeSig || switchingWorker) {
    elDetailBadges.dataset.sig = badgeSig;
    elDetailBadges.innerHTML = renderBadgesHtml(worker, true);
  }

  // 2. Collapsible Info Drawer metadata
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
      elDetailMetaGrid.innerHTML = `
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
  } else if (switchingWorker) {
    elDetailMetaGrid.innerHTML = '<div class="detail-hint">Loading execution info…</div>';
  }

  // 3. Alerts & Report Hint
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
    elDetailAlerts.innerHTML = alerts.join('');
    elDetailAlerts.hidden = alerts.length === 0;
  }

  if (cache.reportHint) {
    elDetailReportHint.hidden = false;
    elDetailReportHint.textContent = cache.reportHint;
  } else {
    elDetailReportHint.hidden = true;
    elDetailReportHint.textContent = '';
  }

  // 4. Turn progression & Prior Turns (Gmail-style collapsed Turn 1..N-1)
  if (shouldResetTurnDisclosure(cache.lastSeenTurnCount, worker.turn_count)) {
    cache.promptOpen = false;
    cache.stepsOpen = false;
    cache.stepsInitialized = false;
    cache.lastStepsStatus = null;
    cache.threadPinnedBottom = true;
  }
  cache.lastSeenTurnCount = Math.max(cache.lastSeenTurnCount, worker.turn_count);

  const turnView = resolveDetailTurnView({
    workerTurnCount: worker.turn_count,
    workerPromptPreview: worker.prompt_preview ?? '',
    detail,
  });
  const { totalTurns, priorTurns, latestTurnNum, latestPrompt, responseText, detailBehindTurn } =
    turnView;

  patchHistoryTurns(priorTurns, totalTurns, cache);

  if (totalTurns > 1) {
    elDetailTurnDivider.hidden = false;
    elDetailTurnLabel.textContent = `Turn #${latestTurnNum} · Latest`;
  } else {
    elDetailTurnDivider.hidden = true;
  }

  // 5. Latest Turn: Pure Task Prompt Strip (NO duplicate response inside!)
  elDetailPromptStrip.dataset.workerId = workerId;
  if (latestPrompt.trim()) {
    elDetailPromptStrip.hidden = false;
    const promptSig = `${latestTurnNum}:${latestPrompt.length}:${latestPrompt.slice(0, 48)}`;
    if (cache.lastPromptSig !== promptSig) {
      cache.lastPromptSig = promptSig;
      elDetailPromptPreview.textContent = summarizeTurnPrompt(latestPrompt, 76);
      elDetailPromptBody.innerHTML = renderSafeMarkdown(latestPrompt, { disableLinks: true });
    }
    if (elDetailPromptStrip.open !== cache.promptOpen) {
      pendingPromptSync = { workerId, open: cache.promptOpen };
      elDetailPromptStrip.open = cache.promptOpen;
    }
  } else {
    elDetailPromptStrip.hidden = true;
  }

  // 6. Latest Turn: Antigravity-Style Shimmering Collapsible Steps Strip
  elDetailStepsStrip.dataset.workerId = workerId;
  const latestEvents = filterActivityForTurn(cache.activity, latestTurnNum, totalTurns);
  const logicalSteps = countLogicalSteps(latestEvents);
  const stepsSummary = computeStepsSummaryLabel({
    status: worker.status,
    phase: activePhase,
    phaseStartedAt: worker.phase_started_at,
    lastToolSummary: worker.last_tool_summary,
    responseChars: Math.max(worker.response_chars ?? 0, responseText.length),
    nowMs: Date.now(),
    logicalStepCount: logicalSteps,
    currentAction: worker.current_action,
    elapsedLabel: formatClock(liveElapsedMs(worker)),
  });

  elDetailStepsStrip.className = `steps-strip is-${worker.status} phase-${activePhase}`;
  elDetailStepsIcon.textContent =
    worker.status === 'running'
      ? '●'
      : worker.status === 'completed'
        ? '✓'
        : worker.status === 'failed'
          ? '✗'
          : '■';
  elDetailStepsPrimary.textContent = stepsSummary.primary;
  elDetailStepsSecondary.textContent = stepsSummary.secondary;
  elDetailStepsSecondary.title = stepsSummary.secondary;

  const nextStepsOpen = computeStepsAutoOpen({
    status: worker.status,
    prevStatus: cache.lastStepsStatus,
    currentlyOpen: cache.stepsOpen,
    initialized: cache.stepsInitialized,
  });
  cache.stepsOpen = nextStepsOpen;
  cache.stepsInitialized = true;
  cache.lastStepsStatus = worker.status;

  const wasStepsOpen = elDetailStepsStrip.open;
  if (wasStepsOpen !== cache.stepsOpen) {
    pendingStepsSync = { workerId, open: cache.stepsOpen };
    elDetailStepsStrip.open = cache.stepsOpen;
  }
  const stepsJustOpened = !wasStepsOpen && cache.stepsOpen;

  const isAct = cache.logMode === 'activity';
  elDetailTabActivity.classList.toggle('active', isAct);
  elDetailTabActivity.setAttribute('aria-pressed', String(isAct));
  elDetailTabRaw.classList.toggle('active', !isAct);
  elDetailTabRaw.setAttribute('aria-pressed', String(!isAct));
  elDetailActivityBox.hidden = !isAct;
  elDetailRawBox.hidden = isAct;

  if (isAct) {
    patchDetailActivityList(latestEvents, cache);
  } else {
    patchDetailRawLogList(cache);
  }

  if (
    (stepsJustOpened || (switchingWorker && cache.stepsOpen)) &&
    (worker.status === 'running' || worker.status === 'failed') &&
    cache.logsPinnedBottom
  ) {
    const activeBox = isAct ? elDetailActivityBox : elDetailRawBox;
    activeBox.scrollTop = activeBox.scrollHeight;
    elDetailLogsJump.hidden = true;
  }

  // 7. Latest Turn: Full-Width Response Prose
  const isRespPreview = cache.responseMode === 'preview';
  elDetailRespPreview.classList.toggle('active', isRespPreview);
  elDetailRespPreview.setAttribute('aria-pressed', String(isRespPreview));
  elDetailRespRaw.classList.toggle('active', !isRespPreview);
  elDetailRespRaw.setAttribute('aria-pressed', String(!isRespPreview));

  elDetailStreamingPill.hidden = !(isRunning && !detailBehindTurn && responseText.length > 0);

  const responseSig = `${cache.loading ? 'L' : 'R'}|${detailBehindTurn ? 'B' : 'S'}|${worker.status}|${cache.responseMode}|${latestTurnNum}|${responseText.length}|${responseText.slice(-40)}`;
  if (cache.lastResponseSig !== responseSig) {
    const wasAtBottom = isNearBottom(elDetailThread);
    const savedScrollTop = elDetailThread.scrollTop;
    const hadContentBefore = cache.lastResponseSig !== '' && !switchingWorker;
    cache.lastResponseSig = responseSig;

    if (!detail && cache.loading) {
      elDetailResponseBox.className = 'response-prose';
      elDetailResponseBox.innerHTML = '<div class="response-waiting">Loading details…</div>';
    } else if (!responseText.trim()) {
      elDetailResponseBox.className = 'response-prose';
      elDetailResponseBox.innerHTML = isRunning
        ? '<div class="response-waiting">Waiting for response…</div>'
        : '<div class="response-waiting">(no response text)</div>';
    } else if (cache.responseMode === 'raw') {
      elDetailResponseBox.className = 'response-prose response-raw';
      elDetailResponseBox.textContent = responseText;
    } else {
      elDetailResponseBox.className = 'response-prose md-body';
      elDetailResponseBox.innerHTML = renderSafeMarkdown(responseText);
    }

    if (hadContentBefore && isRunning && responseText.length > 0) {
      if (wasAtBottom || cache.threadPinnedBottom) {
        elDetailThread.scrollTop = elDetailThread.scrollHeight;
        elDetailThreadJump.hidden = true;
      } else {
        elDetailThread.scrollTop = savedScrollTop;
        elDetailThreadJump.hidden = false;
      }
    } else if (hadContentBefore) {
      elDetailThread.scrollTop = savedScrollTop;
    }
  }

  // 8. Sticky Bottom Single-Line Follow-up Bar
  const canFollowup = !isRunning && Boolean(detail?.conversation_id);
  elDetailFollowupBar.hidden = !canFollowup;
  if (canFollowup) {
    elDetailFollowupInput.disabled = cache.sendingFollowup;
    elDetailFollowupSend.disabled = cache.sendingFollowup;
    elDetailFollowupSend.textContent = cache.sendingFollowup ? '…' : 'Send';
    if (cache.followupError) {
      elDetailFollowupStatus.hidden = false;
      elDetailFollowupStatus.textContent = `Error: ${cache.followupError}`;
    } else {
      elDetailFollowupStatus.hidden = true;
      elDetailFollowupStatus.textContent = '';
    }
  }
}

function syncDetailViewIfActive(workerId: string): void {
  if (state.selectedWorkerId === workerId) {
    syncDetailView();
  }
}

function syncActiveView(): void {
  if (state.selectedWorkerId) {
    syncHeaderControls();
    syncDetailView();
  } else {
    syncListView();
  }
}

/* ============================
   Event Listeners & Timers
   ============================ */

// Smooth 1-second live elapsed clock + Thinking phase timer tick in both Master and Detail views.
window.setInterval(() => {
  if (state.counts.running === 0) return;
  const nowMs = Date.now();
  if (state.selectedWorkerId) {
    const active = state.workers.find((w) => w.worker_id === state.selectedWorkerId);
    if (active && active.status === 'running') {
      elDetailTimer.textContent = formatClock(liveElapsedMs(active));
      const phase = resolveEffectiveWorkerPhase(active, state.stoppingIds.has(active.worker_id));
      if (phase === 'thinking') {
        const cache = state.caches.get(active.worker_id);
        if (cache) {
          const turnView = resolveDetailTurnView({
            workerTurnCount: active.turn_count,
            workerPromptPreview: active.prompt_preview ?? '',
            detail: cache.detail,
          });
          const latestEvents = filterActivityForTurn(
            cache.activity,
            turnView.latestTurnNum,
            turnView.totalTurns,
          );
          const stepsSummary = computeStepsSummaryLabel({
            status: active.status,
            phase,
            phaseStartedAt: active.phase_started_at,
            lastToolSummary: active.last_tool_summary,
            responseChars: Math.max(active.response_chars ?? 0, turnView.responseText.length),
            nowMs,
            logicalStepCount: countLogicalSteps(latestEvents),
            currentAction: active.current_action,
            elapsedLabel: formatClock(liveElapsedMs(active)),
          });
          if (elDetailStepsPrimary.textContent !== stepsSummary.primary) {
            elDetailStepsPrimary.textContent = stepsSummary.primary;
          }
        }
      }
    }
  } else {
    for (const worker of state.workers) {
      if (worker.status !== 'running') continue;
      const card = cardDomById.get(worker.worker_id);
      if (card) {
        card.timer.textContent = formatClock(liveElapsedMs(worker));
        const pres = computePhaseCardPresentation({
          worker,
          isStoppingUi: state.stoppingIds.has(worker.worker_id),
          nowMs,
        });
        if (pres.phase === 'thinking' && card.actionPill.textContent !== pres.pillLabel) {
          card.actionPill.textContent = pres.pillLabel;
        }
      }
    }
  }
}, TIMER_TICK_MS);

// Master List header controls
elFilterBar.addEventListener('click', (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('.filter-chip');
  if (!btn || !btn.dataset.filter) return;
  state.filter = btn.dataset.filter as FilterMode;
  syncListView();
});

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
    syncListView();
  }
});

elWorkerList.addEventListener('click', (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-action]');
  if (!btn) return;
  if (btn.dataset.action === 'view-all-chats') {
    state.chatSelectValue = '';
    state.followActiveChat = false;
    syncListView();
  } else if (btn.dataset.action === 'reset-filters') {
    state.chatSelectValue = '';
    state.followActiveChat = false;
    state.filter = 'all';
    state.searchQuery = '';
    elSearchInput.value = '';
    syncListView();
  }
});

// Custom Chat Dropdown listeners
elChatTrigger.addEventListener('click', (event) => {
  event.stopPropagation();
  setChatMenuOpen(!state.chatMenuOpen);
});

elChatTrigger.addEventListener('keydown', (event) => {
  const count = state.chatMenuOptions.length;
  if (count === 0) return;

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    if (!state.chatMenuOpen) {
      setChatMenuOpen(true);
      return;
    }
    const delta = event.key === 'ArrowDown' ? 1 : -1;
    state.chatMenuFocusIndex =
      (state.chatMenuFocusIndex < 0 ? 0 : state.chatMenuFocusIndex + delta + count) % count;
    syncChatMenuFocusVisuals();
  } else if (event.key === 'Home' && state.chatMenuOpen) {
    event.preventDefault();
    state.chatMenuFocusIndex = 0;
    syncChatMenuFocusVisuals();
  } else if (event.key === 'End' && state.chatMenuOpen) {
    event.preventDefault();
    state.chatMenuFocusIndex = count - 1;
    syncChatMenuFocusVisuals();
  } else if ((event.key === 'Enter' || event.key === ' ') && state.chatMenuOpen) {
    event.preventDefault();
    const target = state.chatMenuOptions[state.chatMenuFocusIndex];
    if (target) {
      selectChatOption(target.value, true);
    } else {
      setChatMenuOpen(false, true);
    }
  } else if (event.key === 'Escape' && state.chatMenuOpen) {
    event.preventDefault();
    setChatMenuOpen(false, true);
  } else if (event.key === 'Tab' && state.chatMenuOpen) {
    setChatMenuOpen(false);
  }
});

elChatMenu.addEventListener('mousedown', (event) => {
  // Keep keyboard focus on #chat-select-trigger when clicking group labels, dividers, or padding.
  event.preventDefault();
});

elChatMenu.addEventListener('click', (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('.chat-option');
  if (!btn || btn.dataset.value === undefined) return;
  event.stopPropagation();
  selectChatOption(btn.dataset.value, true);
});

elChatMenu.addEventListener('mousemove', (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('.chat-option');
  if (!btn || btn.dataset.index === undefined) return;
  const idx = Number.parseInt(btn.dataset.index, 10);
  if (Number.isInteger(idx) && idx !== state.chatMenuFocusIndex) {
    state.chatMenuFocusIndex = idx;
    syncChatMenuFocusVisuals();
  }
});

elSearchInput.addEventListener('input', () => {
  state.searchQuery = elSearchInput.value;
  syncListView();
});

elBtnRefresh.addEventListener('click', () => {
  void pollTick(true);
});

elBtnClear.addEventListener('click', () => {
  void handleClearFinished();
});

// Master-Detail View listeners
elBtnBack.addEventListener('click', () => {
  closeDetailView(true);
});

elDetailRefreshBtn.addEventListener('click', () => {
  if (!state.selectedWorkerId) return;
  void pollTick(true);
});

elDetailInfoBtn.addEventListener('click', () => {
  if (!state.selectedWorkerId) return;
  const cache = getOrCreateCache(state.selectedWorkerId);
  cache.infoOpen = !cache.infoOpen;
  syncDetailView();
});

elDetailOpenReportBtn.addEventListener('click', async () => {
  const workerId = state.selectedWorkerId;
  if (!workerId) return;
  const cache = getOrCreateCache(workerId);
  const reportPath = cache.detail?.report_path;
  if (!reportPath) return;

  const uri = cache.detail?.report_uri || toFileUri(reportPath);
  const opened = await openFileUriInAntigravity(uri);
  if (opened) {
    cache.reportHint = null;
    setButtonTransientLabel(elDetailOpenReportBtn, 'Opened', 1400, '.md');
  } else {
    const copied = await copyText(reportPath);
    cache.reportHint = copied
      ? `Host declined opening external fileView; report path copied: ${reportPath}`
      : `Host declined opening external fileView; report path: ${reportPath}`;
  }
  syncDetailViewIfActive(workerId);
});

elDetailStopBtn.addEventListener('click', () => {
  if (!state.selectedWorkerId) return;
  void handleStopWorker(state.selectedWorkerId);
});

elDetailDeleteBtn.addEventListener('click', () => {
  if (!state.selectedWorkerId) return;
  void handleDeleteWorker(state.selectedWorkerId);
});

elDetailMetaGrid.addEventListener('click', (event) => {
  const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-copy-text]');
  if (btn?.dataset.copyText) {
    void copyText(btn.dataset.copyText, btn);
  }
});

elDetailPromptStrip.addEventListener('toggle', () => {
  const stripWorkerId = elDetailPromptStrip.dataset.workerId;
  if (pendingPromptSync && pendingPromptSync.open === elDetailPromptStrip.open) {
    pendingPromptSync = null;
    return;
  }
  pendingPromptSync = null;
  if (!state.selectedWorkerId || stripWorkerId !== state.selectedWorkerId) return;
  const cache = getOrCreateCache(state.selectedWorkerId);
  cache.promptOpen = elDetailPromptStrip.open;
});

elDetailStepsStrip.addEventListener('toggle', () => {
  const stripWorkerId = elDetailStepsStrip.dataset.workerId;
  if (pendingStepsSync && pendingStepsSync.open === elDetailStepsStrip.open) {
    pendingStepsSync = null;
    return;
  }
  pendingStepsSync = null;
  const workerId = state.selectedWorkerId;
  if (!workerId || stripWorkerId !== workerId) return;
  const cache = getOrCreateCache(workerId);
  cache.stepsOpen = elDetailStepsStrip.open;
  if (cache.stepsOpen) {
    if (cache.logMode === 'raw') {
      if (
        shouldRefreshRawOnTabSwitch(
          cache.rawLogs.length,
          cache.rawLogsCursor,
          cache.detail?.raw_logs_next_seq,
        )
      ) {
        void fetchWorkerDetail(workerId, cache.rawLogs.length === 0);
      }
    }
    const activeWorker = state.workers.find((w) => w.worker_id === workerId);
    if (
      (activeWorker?.status === 'running' || activeWorker?.status === 'failed') &&
      cache.logsPinnedBottom
    ) {
      const activeBox = cache.logMode === 'activity' ? elDetailActivityBox : elDetailRawBox;
      activeBox.scrollTop = activeBox.scrollHeight;
      elDetailLogsJump.hidden = true;
    }
  }
});

const switchDetailLogTab = (mode: LogViewMode) => {
  const workerId = state.selectedWorkerId;
  if (!workerId) return;
  const cache = getOrCreateCache(workerId);
  if (cache.logMode !== mode) {
    cache.logMode = mode;
    syncDetailView();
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

elDetailTabActivity.addEventListener('click', () => switchDetailLogTab('activity'));
elDetailTabRaw.addEventListener('click', () => switchDetailLogTab('raw'));

elDetailCopyLogs.addEventListener('click', () => {
  const workerId = state.selectedWorkerId;
  if (!workerId) return;
  const cache = getOrCreateCache(workerId);
  const worker = state.workers.find((w) => w.worker_id === workerId);
  const turnView = resolveDetailTurnView({
    workerTurnCount: worker?.turn_count ?? 1,
    workerPromptPreview: worker?.prompt_preview ?? '',
    detail: cache.detail,
  });
  const latestEvents = filterActivityForTurn(
    cache.activity,
    turnView.latestTurnNum,
    turnView.totalTurns,
  );
  const text =
    cache.logMode === 'activity'
      ? latestEvents
          .map(
            (ev) =>
              `${ev.ts} [${ev.kind}:${ev.state}] ${ev.label}${ev.detail ? ` — ${ev.detail}` : ''}`,
          )
          .join('\n')
      : cache.rawLogs.map((l) => `${l.ts} [${l.stream}] ${l.text}`).join('\n');
  void copyText(text, elDetailCopyLogs);
});

const onDetailLogsScroll = (box: HTMLElement) => {
  if (!state.selectedWorkerId) return;
  const cache = getOrCreateCache(state.selectedWorkerId);
  const near = isNearBottom(box);
  cache.logsPinnedBottom = near;
  if (near) {
    elDetailLogsJump.hidden = true;
  }
};
elDetailActivityBox.addEventListener('scroll', () => onDetailLogsScroll(elDetailActivityBox));
elDetailRawBox.addEventListener('scroll', () => onDetailLogsScroll(elDetailRawBox));

elDetailLogsJump.addEventListener('click', () => {
  if (!state.selectedWorkerId) return;
  const cache = getOrCreateCache(state.selectedWorkerId);
  cache.logsPinnedBottom = true;
  const activeBox = cache.logMode === 'activity' ? elDetailActivityBox : elDetailRawBox;
  activeBox.scrollTop = activeBox.scrollHeight;
  elDetailLogsJump.hidden = true;
});

elDetailRespPreview.addEventListener('click', () => {
  if (!state.selectedWorkerId) return;
  const cache = getOrCreateCache(state.selectedWorkerId);
  if (cache.responseMode !== 'preview') {
    cache.responseMode = 'preview';
    cache.lastResponseSig = '';
    syncDetailView();
  }
});

elDetailRespRaw.addEventListener('click', () => {
  if (!state.selectedWorkerId) return;
  const cache = getOrCreateCache(state.selectedWorkerId);
  if (cache.responseMode !== 'raw') {
    cache.responseMode = 'raw';
    cache.lastResponseSig = '';
    syncDetailView();
  }
});

elDetailCopyResp.addEventListener('click', () => {
  if (!state.selectedWorkerId) return;
  const worker = state.workers.find((w) => w.worker_id === state.selectedWorkerId);
  const cache = getOrCreateCache(state.selectedWorkerId);
  const turnView = resolveDetailTurnView({
    workerTurnCount: worker?.turn_count ?? 1,
    workerPromptPreview: worker?.prompt_preview ?? '',
    detail: cache.detail,
  });
  void copyText(turnView.responseText, elDetailCopyResp);
});

// Handle Markdown link clicks & per-turn Copy buttons inside Detail thread
elDetailThread.addEventListener('click', (event) => {
  const workerId = state.selectedWorkerId;
  if (!workerId) return;

  const copyTurnBtn = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-copy-turn]');
  if (copyTurnBtn?.dataset.copyTurn) {
    const turnNum = Number.parseInt(copyTurnBtn.dataset.copyTurn, 10);
    const cache = getOrCreateCache(workerId);
    const targetTurn = cache.detail?.turns.find((t) => t.turn === turnNum);
    if (targetTurn) {
      void copyText(targetTurn.response, copyTurnBtn);
    }
    return;
  }

  const link = (event.target as HTMLElement).closest<HTMLAnchorElement>('a[data-href]');
  if (link?.dataset.href) {
    event.preventDefault();
    void handleLinkClick(link.dataset.href, workerId);
  }
});

elDetailThread.addEventListener('scroll', () => {
  if (!state.selectedWorkerId) return;
  const cache = getOrCreateCache(state.selectedWorkerId);
  const near = isNearBottom(elDetailThread);
  cache.threadPinnedBottom = near;
  if (near) {
    elDetailThreadJump.hidden = true;
  }
});

elDetailThreadJump.addEventListener('click', () => {
  if (!state.selectedWorkerId) return;
  const cache = getOrCreateCache(state.selectedWorkerId);
  cache.threadPinnedBottom = true;
  elDetailThread.scrollTop = elDetailThread.scrollHeight;
  elDetailThreadJump.hidden = true;
});

elDetailFollowupInput.addEventListener('input', () => {
  autoResizeFollowupInput();
  if (state.selectedWorkerId) {
    getOrCreateCache(state.selectedWorkerId).followupDraft = elDetailFollowupInput.value;
  }
});

elDetailFollowupInput.addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
    event.preventDefault();
    void handleSendFollowup();
  }
});

elDetailFollowupSend.addEventListener('click', () => {
  void handleSendFollowup();
});

// Global dismiss & keyboard shortcuts
document.addEventListener('pointerdown', (event) => {
  if (state.chatMenuOpen && !elChatDropdown.contains(event.target as Node)) {
    setChatMenuOpen(false);
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (state.chatMenuOpen) {
    event.preventDefault();
    setChatMenuOpen(false, true);
    return;
  }
  if (state.selectedWorkerId) {
    const cache = getOrCreateCache(state.selectedWorkerId);
    if (cache.infoOpen) {
      event.preventDefault();
      cache.infoOpen = false;
      syncDetailView();
      elDetailInfoBtn.focus();
      return;
    }
    if (document.activeElement !== elDetailFollowupInput) {
      event.preventDefault();
      closeDetailView(true);
    }
  }
});

window.addEventListener('blur', () => {
  if (state.chatMenuOpen) {
    setChatMenuOpen(false);
  }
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
  if (state.selectedWorkerId) {
    void fetchWorkerDetail(state.selectedWorkerId);
  }
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

async function init(): Promise<void> {
  syncListView();
  try {
    await app.connect();
    state.connected = true;
    applyThemeContext(app.getHostContext());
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
