import assert from 'node:assert/strict';
import test from 'node:test';
import type { ActivityEvent, LogEntry } from '../src/types.js';
import {
  buildChatMenuOptions,
  computeNextChatSelection,
  computePhaseCardPresentation,
  computeStepsAutoOpen,
  computeStepsSummaryLabel,
  copyTextWithFallback,
  didCursorReset,
  filterActivityForTurn,
  formatChatDisplayLabel,
  formatCompactCharCount,
  formatPhaseDuration,
  groupActivityEvents,
  isFileUriAllowedForWorker,
  isSafeFileUri,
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
} from '../ui/state.js';

test('toFileUri properly encodes #, ?, %, spaces, Windows drives, and Windows UNC paths (P1-6)', () => {
  assert.equal(
    toFileUri('/Users/alice/projects/c# app/report?v=1.md'),
    'file:///Users/alice/projects/c%23%20app/report%3Fv%3D1.md',
  );
  assert.equal(
    toFileUri('C:\\projects\\c#\\100%\\report.md'),
    'file:///C:/projects/c%23/100%25/report.md',
  );
  // UNC path must produce two slashes after file:, never four slashes
  assert.equal(
    toFileUri('\\\\wsl.localhost\\Ubuntu\\home\\alice\\r.md'),
    'file://wsl.localhost/Ubuntu/home/alice/r.md',
  );
});

test('isSafeFileUri and isFileUriAllowedForWorker block SMB/UNC and outside-workspace files while allowing workspace & report files (P0-3)', () => {
  assert.equal(isSafeFileUri('file:///Users/alice/repo/src/index.ts'), true);
  assert.equal(isSafeFileUri('file:///C:/Users/alice/repo/a.ts'), true);
  assert.equal(isSafeFileUri('file://evil.attacker.com/share/diff.md'), false);
  assert.equal(isSafeFileUri('file:////evil.attacker.com/share/diff.md'), false);
  assert.equal(isSafeFileUri('file:///%5c%5cevil.attacker.com/share/diff.md'), false);

  // Inside workspace -> allowed
  assert.equal(
    isFileUriAllowedForWorker('file:///Users/alice/repo/src/index.ts', '/Users/alice/repo', null),
    true,
  );
  // Exact report_path -> allowed even outside cwd
  assert.equal(
    isFileUriAllowedForWorker(
      'file:///Users/alice/.gemini/plugin_data/subagent-hub/reports/wrk_1.md',
      '/Users/alice/repo',
      '/Users/alice/.gemini/plugin_data/subagent-hub/reports/wrk_1.md',
    ),
    true,
  );
  // Prefix collision `/Users/alice/repo-evil` -> blocked
  assert.equal(
    isFileUriAllowedForWorker('file:///Users/alice/repo-evil/secret.ts', '/Users/alice/repo', null),
    false,
  );
  // Parent traversal escaping cwd -> blocked
  assert.equal(
    isFileUriAllowedForWorker('file:///Users/alice/repo/../../.ssh/id_rsa', '/Users/alice/repo', null),
    false,
  );
  // Remote SMB -> blocked
  assert.equal(
    isFileUriAllowedForWorker('file://evil.attacker.com/share/diff.md', '/Users/alice/repo', null),
    false,
  );
  // Windows drive case-insensitive workspace check -> allowed
  assert.equal(
    isFileUriAllowedForWorker('file:///c:/Users/Alice/Repo/src/a.ts', 'C:\\Users\\Alice\\Repo', null),
    true,
  );
});

test('mergeIncrementalRawLogs decrements renderedRawLogCount when trimming past 500 lines and injects gap notices (P1-3 / P2-2)', () => {
  const makeLogs = (start: number, count: number): LogEntry[] =>
    Array.from({ length: count }, (_, idx) => ({
      seq: start + idx,
      ts: '2026-01-01T00:00:00.000Z',
      stream: 'stdout' as const,
      text: `line-${start + idx}`,
    }));

  // Buffer is full at 500 lines and all 500 are already rendered.
  const initial = makeLogs(1, 500);
  const next10 = makeLogs(501, 10);
  const res1 = mergeIncrementalRawLogs(initial, next10, 500, 500);
  assert.equal(res1.rawLogs.length, 500);
  assert.equal(res1.rawLogs[0]?.seq, 11);
  assert.equal(res1.rawLogs[499]?.seq, 510);
  // renderedRawLogCount MUST drop to 490 so patchRawLogList renders lines 490..499!
  assert.equal(res1.renderedRawLogCount, 490);

  // Overflow with gap notice
  const resGap = mergeIncrementalRawLogs(res1.rawLogs, makeLogs(601, 5), 500, 500, 90);
  assert.equal(resGap.rawLogs.length, 500);
  assert.equal(resGap.renderedRawLogCount, 494); // 5 new + 1 gap notice = 6 trimmed from front
  assert.ok(resGap.rawLogs.some((e) => e.text.includes('90 raw log line(s) dropped')));

  // Huge single batch >= 500 resets renderedRawLogCount to 0 for clean full redraw
  const resHuge = mergeIncrementalRawLogs(res1.rawLogs, makeLogs(1000, 520), 500, 500);
  assert.equal(resHuge.rawLogs.length, 500);
  assert.equal(resHuge.renderedRawLogCount, 0);
});

test('isStaleDetailResponse, parseChatSelection, formatChatDisplayLabel, computeNextChatSelection, and normalizeUiCwdKey behave deterministically', () => {
  assert.equal(isStaleDetailResponse(1, 2), true);
  assert.equal(isStaleDetailResponse(2, 2), false);

  assert.deepEqual(parseChatSelection(''), {});
  assert.deepEqual(parseChatSelection('chat:9ad71c88b3fd'), { chat_id: '9ad71c88b3fd' });
  assert.deepEqual(parseChatSelection('cwd:/Users/alice/repo'), { cwd: '/Users/alice/repo' });

  // 3-tier chat display label fallback
  assert.equal(
    formatChatDisplayLabel({ chat_id: '9ad71c88b3fd', chat_name: '开发 subagent-hub', cwd: '/repo/mcps' }),
    '开发 subagent-hub',
  );
  assert.equal(
    formatChatDisplayLabel({ chat_id: '9ad71c88b3fd', chat_name: null, cwd: '/Users/alice/mcps' }),
    'mcps · 9ad71c88',
  );
  assert.equal(
    formatChatDisplayLabel({ chat_id: '9ad71c88b3fd', chat_name: null, cwd: null }),
    'Chat 9ad71c88',
  );

  // Auto-follow selection state machine (Option A)
  // 1. Panel opens -> defaults to activeChatId with followActiveChat=true
  assert.deepEqual(
    computeNextChatSelection({
      currentValue: '',
      followActiveChat: true,
      activeChatId: 'chatA1111111',
      isInitialLoad: true,
    }),
    { nextValue: 'chat:chatA1111111', nextFollowActiveChat: true },
  );
  // 2. While following active chat, user switches to Chat B -> panel auto-follows to Chat B
  assert.deepEqual(
    computeNextChatSelection({
      currentValue: 'chat:chatA1111111',
      followActiveChat: true,
      activeChatId: 'chatB2222222',
      isInitialLoad: false,
    }),
    { nextValue: 'chat:chatB2222222', nextFollowActiveChat: true },
  );
  // 3. When user manually selected All chats (followActiveChat=false), switching to Chat B does NOT hijack view
  assert.deepEqual(
    computeNextChatSelection({
      currentValue: '',
      followActiveChat: false,
      activeChatId: 'chatB2222222',
      isInitialLoad: false,
    }),
    { nextValue: '', nextFollowActiveChat: false },
  );
  // 4. Explicit cwd on open respects cwd without overriding
  assert.deepEqual(
    computeNextChatSelection({
      currentValue: '',
      followActiveChat: true,
      activeChatId: 'chatA1111111',
      explicitInitialCwd: '/Users/alice/mcps',
      isInitialLoad: true,
    }),
    { nextValue: 'cwd:/Users/alice/mcps', nextFollowActiveChat: false },
  );

  assert.equal(
    normalizeUiCwdKey('c:\\Users\\Alice\\Repo\\'),
    normalizeUiCwdKey('C:/Users/alice/repo'),
  );

  // P2-2: Cursor reset detection & Raw tab re-sync check
  assert.equal(didCursorReset(25, 4), true);
  assert.equal(didCursorReset(25, 25), false);
  assert.equal(didCursorReset(0, 4), false);

  assert.equal(shouldRefreshRawOnTabSwitch(0, 0, 0), true);
  assert.equal(shouldRefreshRawOnTabSwitch(10, 10, 10), false);
  assert.equal(shouldRefreshRawOnTabSwitch(10, 10, 28), true);
});

test('groupActivityEvents collapses ONLY consecutive read_file runs (>=2) while keeping single read_file and other tools separate', () => {
  const ts = '2026-01-01T00:00:00.000Z';
  const events: ActivityEvent[] = [
    { seq: 1, ts, kind: 'init', state: 'done', label: 'Session started', turn: 1 },
    // 3 consecutive read_file calls (first one has active->done pair on step_index 1)
    { seq: 2, ts, kind: 'tool', state: 'active', label: 'read_file', detail: '/repo/src/index.ts', turn: 1, step_index: 1 },
    { seq: 3, ts, kind: 'tool', state: 'done', label: 'read_file', detail: '/repo/src/index.ts', turn: 1, step_index: 1, duration_seconds: 0.2 },
    { seq: 4, ts, kind: 'tool', state: 'done', label: 'read_file', detail: '/repo/src/store.ts', turn: 1, step_index: 2, duration_seconds: 0.3 },
    { seq: 5, ts, kind: 'tool', state: 'done', label: 'read_file', detail: '/repo/ui/main.ts', turn: 1, step_index: 3, duration_seconds: 0.5 },
    // 2 consecutive grep_search calls MUST NOT be collapsed (only read_file collapses!)
    { seq: 6, ts, kind: 'tool', state: 'done', label: 'grep_search', detail: 'foo', turn: 1, step_index: 4, duration_seconds: 0.1 },
    { seq: 7, ts, kind: 'tool', state: 'done', label: 'grep_search', detail: 'bar', turn: 1, step_index: 5, duration_seconds: 0.1 },
    // 1 standalone read_file MUST stay a normal single row
    { seq: 8, ts, kind: 'tool', state: 'done', label: 'read_file', detail: '/repo/README.md', turn: 1, step_index: 6, duration_seconds: 0.1 },
    { seq: 9, ts, kind: 'result', state: 'done', label: 'Completed', turn: 1 },
  ];

  const grouped = groupActivityEvents(events);
  assert.equal(grouped.length, 6);
  assert.equal(grouped[0]?.type, 'event'); // init
  assert.equal(grouped[1]?.type, 'read_file_group');
  if (grouped[1]?.type === 'read_file_group') {
    assert.equal(grouped[1].items.length, 3);
    assert.equal(grouped[1].state, 'done');
    assert.equal(grouped[1].errorCount, 0);
    assert.equal(grouped[1].previewText, 'index.ts … main.ts');
    assert.ok(Math.abs((grouped[1].totalDurationSeconds ?? 0) - 1.0) < 0.001);
  }
  // Both grep_search calls remain separate individual event rows
  assert.equal(grouped[2]?.type, 'event');
  assert.equal(grouped[3]?.type, 'event');
  // Single read_file stays an individual event row
  assert.equal(grouped[4]?.type, 'event');
  assert.equal(grouped[5]?.type, 'event'); // result
});

test('buildChatMenuOptions orders Current chat and All chats first, groups other chats and workspaces, deduplicates Windows cwd casing, and creates temporary fallback only when needed', () => {
  const cwdCounts = new Map<string, number>([
    [normalizeUiCwdKey('C:\\Users\\Alice\\RepoA'), 3],
    [normalizeUiCwdKey('/Users/alice/mcps'), 2],
  ]);

  const res = buildChatMenuOptions({
    chats: [
      {
        chat_id: '9ad71c88b3fd',
        chat_name: 'Subagent Hub Plugin Development',
        cwd: '/Users/alice/mcps',
        worker_count: 2,
        running_count: 1,
        is_active: true,
        updated_at: '2026-12-11T10:00:00Z',
      },
      {
        chat_id: 'aaaa11112222',
        chat_name: 'Auth Refactor',
        cwd: 'C:\\Users\\Alice\\RepoA',
        worker_count: 3,
        running_count: 0,
        is_active: false,
        updated_at: '2026-12-10T10:00:00Z',
      },
    ],
    cwds: ['C:\\Users\\Alice\\RepoA', '/Users/alice/mcps'],
    totalWorkers: 5,
    cwdWorkerCounts: cwdCounts,
    activeChatId: '9ad71c88b3fd',
    // Windows different casing should resolve cleanly to canonical workspace entry without adding a temp option
    selectedValue: 'cwd:c:/users/alice/repoa/',
  });

  assert.equal(res.resolvedValue, 'cwd:C:\\Users\\Alice\\RepoA');
  assert.equal(res.options.some((o) => o.isTemp), false);
  assert.deepEqual(
    res.options.map((o) => ({ group: o.group, value: o.value, active: o.isActiveChat, count: o.count })),
    [
      { group: 'primary', value: 'chat:9ad71c88b3fd', active: true, count: 2 },
      { group: 'primary', value: '', active: false, count: 5 },
      { group: 'chats', value: 'chat:aaaa11112222', active: false, count: 3 },
      { group: 'workspaces', value: 'cwd:C:\\Users\\Alice\\RepoA', active: false, count: 3 },
      { group: 'workspaces', value: 'cwd:/Users/alice/mcps', active: false, count: 2 },
    ],
  );

  // Unknown preset chat gets a clean temporary option until workers or registry populate it
  const tempRes = buildChatMenuOptions({
    chats: [],
    cwds: [],
    totalWorkers: 0,
    activeChatId: 'deadbeef1234',
    selectedValue: 'chat:deadbeef1234',
  });
  assert.equal(tempRes.options[0]?.isTemp, true);
  assert.equal(tempRes.options[0]?.isActiveChat, true);
  assert.equal(tempRes.options[0]?.label, 'Chat deadbeef');
});

test('v0.7.0 Detail View helpers: filterActivityForTurn, summarizeTurnPrompt, computeStepsSummaryLabel, and computeStepsAutoOpen', () => {
  const ts = '2026-12-11T10:00:00Z';
  const events: ActivityEvent[] = [
    { seq: 1, ts, kind: 'tool', state: 'done', label: 'read_file', detail: '/repo/a.ts', turn: 1 },
    { seq: 2, ts, kind: 'tool', state: 'done', label: 'grep_search', detail: 'foo', turn: 2 },
    { seq: 3, ts, kind: 'tool', state: 'active', label: 'read_file', detail: '/repo/b.ts', turn: 2 },
  ];

  // Single-turn worker keeps all events; multi-turn filters strictly by turn number
  assert.equal(filterActivityForTurn(events, 1, 1).length, 3);
  assert.equal(filterActivityForTurn(events, 1, 2).length, 1);
  assert.equal(filterActivityForTurn(events, 2, 2).length, 2);

  // summarizeTurnPrompt strips markdown headings and collapses lines cleanly
  assert.equal(
    summarizeTurnPrompt('\n## Audit Request\nCheck auth flow carefully\n', 40),
    'Audit Request',
  );
  const longSummary = summarizeTurnPrompt('Review every single file under src/ and ui/ for XSS and race conditions', 24);
  assert.ok(longSummary.length <= 24 && longSummary.endsWith('…'));
  assert.equal(summarizeTurnPrompt('   '), '(empty prompt)');

  // computeStepsSummaryLabel produces concise live-flushing & terminal labels
  assert.deepEqual(
    computeStepsSummaryLabel({
      status: 'running',
      logicalStepCount: 8,
      currentAction: 'Running read_file: ui/main.ts',
      elapsedLabel: '00:42',
    }),
    { primary: '8 steps', secondary: 'Running read_file: ui/main.ts' },
  );
  assert.deepEqual(
    computeStepsSummaryLabel({
      status: 'completed',
      logicalStepCount: 14,
      currentAction: 'Completed (647.7s)',
      elapsedLabel: '10:56',
    }),
    { primary: '14 steps', secondary: '10:56' },
  );

  // computeStepsAutoOpen state machine:
  // 1. Running starts collapsed (live shimmering bar, user can expand anytime)
  assert.equal(
    computeStepsAutoOpen({ status: 'running', prevStatus: null, currentlyOpen: false, initialized: false }),
    false,
  );
  // 2. User manually expands while running -> stays expanded across live polls
  assert.equal(
    computeStepsAutoOpen({ status: 'running', prevStatus: 'running', currentlyOpen: true, initialized: true }),
    true,
  );
  // 3. Running -> Completed auto-collapses cleanly so Markdown response takes center stage
  assert.equal(
    computeStepsAutoOpen({ status: 'completed', prevStatus: 'running', currentlyOpen: true, initialized: true }),
    false,
  );
  // 4. User manually expands after completion -> stays expanded across idle polls
  assert.equal(
    computeStepsAutoOpen({ status: 'completed', prevStatus: 'completed', currentlyOpen: true, initialized: true }),
    true,
  );
  // 5. Failed (initial or transition) auto-opens immediately
  assert.equal(
    computeStepsAutoOpen({ status: 'failed', prevStatus: null, currentlyOpen: false, initialized: false }),
    true,
  );
  assert.equal(
    computeStepsAutoOpen({ status: 'failed', prevStatus: 'running', currentlyOpen: false, initialized: true }),
    true,
  );
});

test('v0.7.1 NEW-P1-1: resolveDetailTurnView & shouldResetTurnDisclosure prevent stale Turn 1 Streaming pill when external continue_subagent starts Turn 2', () => {
  assert.equal(shouldResetTurnDisclosure(0, 1), false);
  assert.equal(shouldResetTurnDisclosure(1, 1), false);
  assert.equal(shouldResetTurnDisclosure(1, 2), true);

  const turn1 = {
    turn: 1,
    prompt: 'Audit v0.6.0',
    response: 'Found 5 P1 issues in Turn 1.',
    model: 'gemini-4-carbon-high',
    effort: null,
    permission_mode: 'read-only' as const,
    status: 'failed' as const,
    exit_code: 1,
    signal: null,
    started_at: '2026-12-11T10:00:00Z',
    finished_at: '2026-12-11T10:01:00Z',
    elapsed_ms: 60000,
    error: 'boom',
    denied_actions: [],
    usage: null,
  };

  // External continue_subagent bumped worker.turn_count -> 2, while cached detail is still on turn_count 1
  const behind = resolveDetailTurnView({
    workerTurnCount: 2,
    workerPromptPreview: 'Re-audit v0.7.0 fixes',
    detail: {
      turn_count: 1,
      turns: [turn1],
      final_response: turn1.response,
    },
  });
  assert.equal(behind.detailBehindTurn, true);
  assert.equal(behind.totalTurns, 2);
  assert.equal(behind.priorTurns.length, 1);
  assert.equal(behind.priorTurns[0]?.turn, 1);
  assert.equal(behind.latestTurn, null);
  assert.equal(behind.latestTurnNum, 2);
  assert.equal(behind.latestPrompt, 'Re-audit v0.7.0 fixes');
  assert.equal(behind.responseText, '');

  // Once get_subagent_result returns Turn 2 detail, Turn 1 stays collapsed in priorTurns and Turn 2 is active
  const turn2 = {
    ...turn1,
    turn: 2,
    prompt: 'Re-audit v0.7.0 fixes (full prompt)',
    response: 'Turn 2 live stream...',
    status: 'running' as const,
    exit_code: null,
    finished_at: null,
    error: null,
  };
  const synced = resolveDetailTurnView({
    workerTurnCount: 2,
    workerPromptPreview: 'Re-audit v0.7.0 fixes',
    detail: {
      turn_count: 2,
      turns: [turn1, turn2],
      final_response: 'Turn 2 live stream...',
    },
  });
  assert.equal(synced.detailBehindTurn, false);
  assert.equal(synced.priorTurns.length, 1);
  assert.equal(synced.latestTurn?.turn, 2);
  assert.equal(synced.latestPrompt, 'Re-audit v0.7.0 fixes (full prompt)');
  assert.equal(synced.responseText, 'Turn 2 live stream...');
});

test('v0.8.0 Option A phase presentation: computePhaseCardPresentation, formatPhaseDuration, formatCompactCharCount, and Detail Steps phase labels', () => {
  const baseNow = Date.parse('2026-12-11T10:05:00.000Z');
  assert.equal(formatPhaseDuration('2026-12-11T10:03:36.000Z', baseNow), '1m 24s');
  assert.equal(formatPhaseDuration('2026-12-11T10:04:45.000Z', baseNow), '15s');
  assert.equal(formatCompactCharCount(2450), '2.5k chars');
  assert.equal(formatCompactCharCount(420), '420 chars');

  const baseWorker = {
    status: 'running' as const,
    phase: 'thinking' as const,
    phase_started_at: '2026-12-11T10:03:36.000Z',
    live_step_count: 12,
    step_count: null,
    response_chars: 0,
    last_tool_summary: 'read_file: src/mcp-server.ts',
    current_action: 'Finished read_file: src/mcp-server.ts',
    conversation_id: 'conv-1',
    report_path: null,
    exit_code: null,
    error: null,
  };

  // Thinking phase shows live duration + last finished tool instead of appearing frozen
  const thinking = computePhaseCardPresentation({ worker: baseWorker, nowMs: baseNow });
  assert.equal(thinking.phase, 'thinking');
  assert.equal(thinking.isActive, true);
  assert.equal(thinking.pillLabel, 'Thinking · 1m 24s');
  assert.equal(thinking.detailText, 'Last: read_file: src/mcp-server.ts');

  // Optimistic UI Stop switches phase immediately to stopping
  assert.equal(resolveEffectiveWorkerPhase(baseWorker, true), 'stopping');
  const stopping = computePhaseCardPresentation({
    worker: baseWorker,
    isStoppingUi: true,
    nowMs: baseNow,
  });
  assert.equal(stopping.phase, 'stopping');
  assert.equal(stopping.pillLabel, 'Stopping');

  // Tool phase strips redundant "Running " prefix cleanly
  const tool = computePhaseCardPresentation({
    worker: {
      ...baseWorker,
      phase: 'tool',
      current_action: 'Running read_file: ui/main.ts',
    },
    nowMs: baseNow,
  });
  assert.equal(tool.pillLabel, 'Tool');
  assert.equal(tool.detailText, 'read_file: ui/main.ts');

  // Writing phase surfaces live streamed char count
  const writing = computePhaseCardPresentation({
    worker: {
      ...baseWorker,
      phase: 'responding',
      response_chars: 2450,
    },
    nowMs: baseNow,
  });
  assert.equal(writing.pillLabel, 'Writing');
  assert.equal(writing.detailText, 'Streaming response · 2.5k chars…');

  // Stopped terminal state is inactive and shows step count
  const stopped = computePhaseCardPresentation({
    worker: {
      ...baseWorker,
      status: 'stopped',
      phase: 'stopped',
      current_action: 'Stopped by user',
    },
    nowMs: baseNow,
  });
  assert.equal(stopped.isActive, false);
  assert.equal(stopped.pillLabel, 'Stopped');
  assert.equal(stopped.detailText, 'Stopped by user · 12 steps');

  // Detail View Steps strip mirrors Thinking phase & duration live
  assert.deepEqual(
    computeStepsSummaryLabel({
      status: 'running',
      phase: 'thinking',
      phaseStartedAt: '2026-12-11T10:03:36.000Z',
      lastToolSummary: 'read_file: src/mcp-server.ts',
      nowMs: baseNow,
      logicalStepCount: 12,
      currentAction: 'Finished read_file: src/mcp-server.ts',
      elapsedLabel: '03:42',
    }),
    {
      primary: '12 steps · Thinking · 1m 24s',
      secondary: 'Last: read_file: src/mcp-server.ts',
    },
  );
});

test('v0.8.1 copyTextWithFallback falls back to execCommand when Clipboard API throws NotAllowedError in sandboxed iframe', async () => {
  let fallbackValue = '';
  const okAfterReject = await copyTextWithFallback('hello clipboard', {
    writeClipboard: async () => {
      throw new Error('NotAllowedError: blocked by permissions policy');
    },
    execCommandCopy: (v) => {
      fallbackValue = v;
      return true;
    },
  });
  assert.equal(okAfterReject, true);
  assert.equal(fallbackValue, 'hello clipboard');

  // If Clipboard API succeeds, fallback is not called
  let fallbackCalled = false;
  const okDirect = await copyTextWithFallback('direct', {
    writeClipboard: async () => {},
    execCommandCopy: () => {
      fallbackCalled = true;
      return true;
    },
  });
  assert.equal(okDirect, true);
  assert.equal(fallbackCalled, false);

  // If both fail, returns false cleanly
  const bothFailed = await copyTextWithFallback('nope', {
    writeClipboard: async () => {
      throw new Error('blocked');
    },
    execCommandCopy: () => false,
  });
  assert.equal(bothFailed, false);
});
