import assert from 'node:assert/strict';
import test from 'node:test';
import type { ActivityEvent, LogEntry } from '../src/types.js';
import {
  computeNextChatSelection,
  didCursorReset,
  formatChatDisplayLabel,
  groupActivityEvents,
  isFileUriAllowedForWorker,
  isSafeFileUri,
  isStaleDetailResponse,
  mergeIncrementalRawLogs,
  normalizeUiCwdKey,
  parseChatSelection,
  shouldRefreshRawOnTabSwitch,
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
