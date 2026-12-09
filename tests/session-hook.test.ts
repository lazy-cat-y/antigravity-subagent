import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ChatRegistry,
  deriveChatNameFromPrompt,
  fetchConversationTitleFromApi,
  isLoopbackLsAddress,
  normalizeChatId,
} from '../src/chat-registry.js';
import { isValidDataDir, resolveDataDir } from '../src/config.js';
import { withExclusiveFileLock } from '../src/file-lock.js';
import {
  buildSessionStartHookOutput,
  deriveConversationChatId,
  handleLifecycleHook,
  isChildSubagentEnv,
} from '../src/session-hook-core.js';

test('normalizeChatId, deriveConversationChatId, and buildSessionStartHookOutput normalize UUIDs and legacy chat: scopes cleanly', () => {
  assert.equal(
    normalizeChatId('9ad71c88-b3fd-4ed3-b337-69bc4837f086'),
    '9ad71c88b3fd',
  );
  assert.equal(normalizeChatId('chat:9ad71c88b3fd'), '9ad71c88b3fd');
  assert.equal(normalizeChatId('9AD71C88B3FD'), '9ad71c88b3fd');
  assert.equal(normalizeChatId('legacy-scope-1'), 'legacy-scope-1');
  assert.equal(normalizeChatId(''), null);
  assert.equal(normalizeChatId('../evil/path'), null);
  // Reject Object.prototype keys (P2-4)
  assert.equal(normalizeChatId('constructor'), null);
  assert.equal(normalizeChatId('toString'), null);
  assert.equal(normalizeChatId('valueOf'), null);
  assert.equal(normalizeChatId('hasOwnProperty'), null);

  assert.equal(
    deriveConversationChatId('9ad71c88-b3fd-4ed3-b337-69bc4837f086'),
    '9ad71c88b3fd',
  );
  assert.equal(deriveConversationChatId('../evil/path'), null);

  const out = buildSessionStartHookOutput(
    JSON.stringify({
      conversationId: '9ad71c88-b3fd-4ed3-b337-69bc4837f086',
      hookEventName: 'SessionStart',
      cwd: '/repo',
    }),
  ) as {
    injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>;
  };

  assert.equal(out.injectSteps?.length, 1);
  assert.match(out.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /chat_id: "9ad71c88b3fd"/);

  // Invalid / missing / corrupt stdin fails open with empty object {}
  assert.deepEqual(buildSessionStartHookOutput(''), {});
  assert.deepEqual(buildSessionStartHookOutput('{bad json'), {});
  assert.deepEqual(buildSessionStartHookOutput(JSON.stringify({ hookEventName: 'SessionStart' })), {});
});

test('deriveChatNameFromPrompt strips slash commands, redacts secrets, ignores trivial confirmations, and truncates cleanly', () => {
  assert.equal(
    deriveChatNameFromPrompt('/mcp-app-development 请帮我开发 subagent-hub 插件'),
    '请帮我开发 subagent-hub 插件',
  );
  assert.equal(
    deriveChatNameFromPrompt('Check key sk-proj-1234567890abcdefghij in repo'),
    'Check key [REDACTED_API_KEY] in repo',
  );
  assert.equal(deriveChatNameFromPrompt('A'), null);
  assert.equal(deriveChatNameFromPrompt('可以'), null);
  assert.equal(deriveChatNameFromPrompt('ok'), null);
  const longPrompt = 'Refactor the authentication middleware and add full unit tests for token rotation';
  const shortened = deriveChatNameFromPrompt(longPrompt, 24);
  assert.ok(shortened && shortened.length <= 24 && shortened.endsWith('…'));
});

test('isLoopbackLsAddress and fetchConversationTitleFromApi restrict calls to loopback and resolve annotations.title || state.summary', async () => {
  assert.equal(isLoopbackLsAddress('127.0.0.1:51234'), true);
  assert.equal(isLoopbackLsAddress('localhost:8080'), true);
  assert.equal(isLoopbackLsAddress('[::1]:8080'), true);
  assert.equal(isLoopbackLsAddress('evil.example.com:8080'), false);
  assert.equal(isLoopbackLsAddress('127.0.0.1:99999'), false);
  assert.equal(isLoopbackLsAddress('http://127.0.0.1:8080'), false);

  let fetchCalls = 0;
  const blocked = await fetchConversationTitleFromApi('9ad71c88-b3fd-4ed3-b337-69bc4837f086', {
    env: {
      ANTIGRAVITY_LS_ADDRESS: 'evil.attacker.com:443',
      ANTIGRAVITY_CSRF_TOKEN: 'tok',
    },
    fetchFn: (async () => {
      fetchCalls += 1;
      return new Response('{}');
    }) as typeof fetch,
  });
  assert.equal(blocked, null);
  assert.equal(fetchCalls, 0);

  // annotations.title wins over state.summary
  const title1 = await fetchConversationTitleFromApi('9ad71c88-b3fd-4ed3-b337-69bc4837f086', {
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-123',
    },
    fetchFn: (async (url, init) => {
      assert.equal(
        String(url),
        'http://127.0.0.1:54321/product.v1.ConversationService/GetConversation',
      );
      assert.equal(init?.redirect, 'error');
      const headers = init?.headers as Record<string, string>;
      assert.equal(headers['x-antigravity-csrf-token'], 'csrf-123');
      return new Response(
        JSON.stringify({
          annotations: { title: 'Subagent Hub v0.6' },
          state: { summary: 'Fallback Summary' },
        }),
        { status: 200 },
      );
    }) as typeof fetch,
  });
  assert.equal(title1, 'Subagent Hub v0.6');

  // Empty annotations.title falls back to state.summary
  const title2 = await fetchConversationTitleFromApi('9ad71c88-b3fd-4ed3-b337-69bc4837f086', {
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:54321',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-123',
    },
    fetchFn: (async () =>
      new Response(
        JSON.stringify({
          annotations: { title: '' },
          state: { summary: 'Auto Sidebar Summary' },
        }),
        { status: 200 },
      )) as typeof fetch,
  });
  assert.equal(title2, 'Auto Sidebar Summary');
});

test('handleLifecycleHook covers old conversations via PreInvocation, deduplicates injections, preserves first prompt title, and isolates child subagents', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-hook-test-'));
  try {
    const convOld = 'aaaaaaaa-1111-4222-8333-444444444444';
    const convNew = 'bbbbbbbb-2222-4333-8444-555555555555';

    // 1. Old conversation hits PreInvocation(invocationNum=0) without ever running SessionStart
    const out1 = (await handleLifecycleHook(
      JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: convOld,
        cwd: '/Users/alice/mcps',
        lastUserInput: '帮我重构认证中间件',
      }),
      { dataDir: tmpDir, env: {} },
    )) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }>; terminationBehavior?: string };

    assert.equal(out1.injectSteps?.length, 1);
    assert.equal(out1.terminationBehavior, '');
    assert.match(out1.injectSteps?.[0]?.systemMessage?.systemMessage ?? '', /chat_id: "aaaaaaaa1111"/);

    // Verify chats.json persisted active chat + prompt-derived chat_name
    const reg = new ChatRegistry(tmpDir);
    const snap1 = (await reg.readFresh()).data;
    assert.equal(snap1.active_chat_id, 'aaaaaaaa1111');
    assert.equal(snap1.chats['aaaaaaaa1111']?.chat_name, '帮我重构认证中间件');
    assert.equal(snap1.chats['aaaaaaaa1111']?.name_source, 'prompt');

    // 2. Inner tool turn PreInvocation(invocationNum=2 or string "2") exits {} with zero writes
    const outInner = await handleLifecycleHook(
      JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: 2,
        conversationId: convNew,
        cwd: '/Users/alice/other',
        lastUserInput: 'Should not touch disk',
      }),
      { dataDir: tmpDir, env: {} },
    );
    assert.deepEqual(outInner, {});
    const outInnerStr = await handleLifecycleHook(
      JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: '3',
        conversationId: convNew,
        cwd: '/Users/alice/other',
        lastUserInput: 'String invocationNum must also debounce',
      }),
      { dataDir: tmpDir, env: {} },
    );
    assert.deepEqual(outInnerStr, {});
    assert.equal((await reg.readFresh()).data.active_chat_id, 'aaaaaaaa1111');

    // 3. Turn 2 on same old conversation with short reply "A" does NOT re-inject and does NOT overwrite title
    const out2 = await handleLifecycleHook(
      JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: convOld,
        cwd: '/Users/alice/mcps',
        lastUserInput: 'A',
      }),
      { dataDir: tmpDir, env: {} },
    );
    assert.deepEqual(out2, {});
    const snap2 = (await reg.readFresh()).data;
    assert.equal(snap2.chats['aaaaaaaa1111']?.chat_name, '帮我重构认证中间件');

    // 4. Child subagent process (SUBAGENT_HUB_CHILD=1 or SUBAGENT_HUB_DEPTH=1) NEVER overwrites active_chat_id
    assert.equal(isChildSubagentEnv({ SUBAGENT_HUB_CHILD: '1' }), true);
    assert.equal(isChildSubagentEnv({ SUBAGENT_HUB_DEPTH: '1' }), true);
    assert.equal(isChildSubagentEnv({}), false);

    const outChild = await handleLifecycleHook(
      JSON.stringify({
        hookEventName: 'SessionStart',
        conversationId: 'cccccccc-9999-4000-8000-000000000000',
        cwd: '/Users/alice/mcps',
      }),
      { dataDir: tmpDir, env: { SUBAGENT_HUB_CHILD: '1' } },
    );
    assert.deepEqual(outChild, {});
    assert.equal((await reg.readFresh()).data.active_chat_id, 'aaaaaaaa1111');

    // 5. Switching to a new conversation updates active_chat_id and uses API sidebar title when available
    const outApi = (await handleLifecycleHook(
      JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: convNew,
        cwd: '/Users/alice/mcps',
        lastUserInput: '忽略这句',
      }),
      {
        dataDir: tmpDir,
        env: {
          ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:50001',
          ANTIGRAVITY_CSRF_TOKEN: 'secret-csrf',
        },
        fetchFn: (async () =>
          new Response(
            JSON.stringify({ annotations: { title: '真实左侧栏标题' } }),
            { status: 200 },
          )) as typeof fetch,
      },
    )) as { injectSteps?: unknown[] };
    assert.equal(outApi.injectSteps?.length, 1);
    const snap3 = (await reg.readFresh()).data;
    assert.equal(snap3.active_chat_id, 'bbbbbbbb2222');
    assert.equal(snap3.chats['bbbbbbbb2222']?.chat_name, '真实左侧栏标题');
    assert.equal(snap3.chats['bbbbbbbb2222']?.name_source, 'api');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('resolveDataDir rejects unexpanded ${PLUGIN_DATA} template placeholders and resolves CLI/env/PLUGIN_DATA paths cleanly', () => {
  assert.equal(isValidDataDir('${PLUGIN_DATA}'), false);
  assert.equal(isValidDataDir('/tmp/${PLUGIN_DATA}/sub'), false);
  assert.equal(isValidDataDir(''), false);
  assert.equal(isValidDataDir('/Users/alice/.gemini/antigravity/plugin_data/subagent-hub'), true);

  assert.equal(resolveDataDir(['--data-dir=${PLUGIN_DATA}'], {}), undefined);
  assert.equal(
    resolveDataDir(['--data-dir', '${PLUGIN_DATA}'], { SUBAGENT_HUB_DATA_DIR: '/valid/env/dir' }),
    '/valid/env/dir',
  );
  assert.equal(
    resolveDataDir(['--data-dir=${PLUGIN_DATA}'], { PLUGIN_DATA: '/valid/plugin/data' }),
    '/valid/plugin/data',
  );
  assert.equal(
    resolveDataDir(['--data-dir=/valid/cli/dir'], { SUBAGENT_HUB_DATA_DIR: '/valid/env/dir' }),
    '/valid/cli/dir',
  );
});

test('v0.6.1 hardening: same-tick ChatRegistry reads, dead-PID lock reclaim, lock timeout fail-closed, and EBUSY read fail-closed (P1-3 / P1-4)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-lock-hardening-'));
  try {
    // 1. Same-millisecond (zero delay!) external switch between equal-length 12-hex IDs is detected immediately
    const regA = new ChatRegistry(tmpDir);
    const regB = new ChatRegistry(tmpDir);
    await regA.upsert({
      chatId: 'aaaa11112222',
      chatName: 'Chat One',
      nameSource: 'api',
      markActive: true,
    });
    const rev1 = regA.revision;
    await regB.upsert({
      chatId: 'bbbb33334444',
      chatName: 'Chat Two',
      nameSource: 'api',
      markActive: true,
    });
    const res = await regA.readFresh();
    assert.equal(res.changed, true);
    assert.ok(res.revision > rev1);
    assert.equal(res.data.active_chat_id, 'bbbb33334444');

    // 2. Live lock timeout fails CLOSED (never runs task unlocked)
    const lockPath = path.join(tmpDir, '.test.lock');
    await fs.writeFile(lockPath, `${process.pid}\n`, 'utf8');
    let ranUnlocked = false;
    await assert.rejects(
      () =>
        withExclusiveFileLock(
          lockPath,
          { staleMs: 60_000, timeoutMs: 80, isPidAlive: () => true },
          async () => {
            ranUnlocked = true;
          },
        ),
      /Timed out waiting for exclusive file lock/i,
    );
    assert.equal(ranUnlocked, false);

    // 3. Dead holder PID lock (>250ms old) is reclaimed atomically even before staleMs expires
    await fs.writeFile(lockPath, '999999\n', 'utf8');
    const oldTime = new Date(Date.now() - 1000);
    await fs.utimes(lockPath, oldTime, oldTime);
    let ranAfterReclaim = false;
    await withExclusiveFileLock(
      lockPath,
      { staleMs: 60_000, timeoutMs: 500, isPidAlive: () => false },
      async () => {
        ranAfterReclaim = true;
      },
    );
    assert.equal(ranAfterReclaim, true);
    await assert.rejects(() => fs.access(lockPath));

    // 4. Persistent EBUSY read failure inside ChatRegistry.upsert fails closed without wiping chats.json
    const brokenReg = new ChatRegistry(tmpDir, {
      readFn: async () => {
        const err = Object.assign(new Error('EBUSY locked by AV'), { code: 'EBUSY' });
        throw err;
      },
    });
    await assert.rejects(
      () => brokenReg.upsert({ chatId: 'cccc55556666', chatName: 'New', markActive: true }),
      /EBUSY/,
    );
    // Original chats.json contents remain completely intact!
    const verify = await new ChatRegistry(tmpDir).readFresh();
    assert.equal(verify.data.active_chat_id, 'bbbb33334444');
    assert.equal(verify.data.chats['aaaa11112222']?.chat_name, 'Chat One');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
