import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { BackendAdapter, BackendProcessHandle, BackendSpawnRequest } from '../src/backend/types.js';
import { createSubagentHubServer, PANEL_RESOURCE_URI } from '../src/mcp-server.js';
import { isChildProcessAlive, terminateProcessTree } from '../src/process-tree.js';
import { ChatRegistry } from '../src/chat-registry.js';
import { ReportWriter } from '../src/report-writer.js';
import { FileWorkerStore } from '../src/store.js';
import { WorkerManager } from '../src/worker-manager.js';

/**
 * Local Node-based test BackendAdapter (zero external network) that executes
 * scripted NDJSON stdout/stderr behaviors using real child processes.
 */
class ScriptedNodeAdapter implements BackendAdapter {
  public readonly name = 'scripted-test';
  public spawnCount = 0;
  private readonly spawnDelayMs: number;

  constructor(options: { spawnDelayMs?: number } = {}) {
    this.spawnDelayMs = options.spawnDelayMs ?? 0;
  }

  public async listModels() {
    return [{ id: 'test-model-1', display_name: 'Test Model 1' }];
  }

  public async spawn(request: BackendSpawnRequest): Promise<BackendProcessHandle> {
    if (this.spawnDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.spawnDelayMs));
    }
    this.spawnCount += 1;
    const mode = request.prompt;
    let code = '';

    if (mode === 'SUCCESS_550_LINES') {
      code = [
        'console.log(JSON.stringify({ event: "init", conversation_id: "c-ok", init: { model: "test-model-1", permission_mode: "request-review" } }));',
        'for (let i = 1; i <= 540; i++) { console.log("verbose-log-" + i); }',
        'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "README.md" } } } }));',
        'console.log(JSON.stringify({ event: "result", result: { conversation_id: "c-ok", status: "SUCCESS", response: "FINAL_OK_ANSWER", duration_seconds: 0.2 } }));',
      ].join('\n');
    } else if (mode === 'FAIL_60_LINES') {
      code = [
        'for (let i = 1; i <= 60; i++) { console.error("err-line-" + i); }',
        'process.exit(2);',
      ].join('\n');
    } else if (mode === 'EXIT_ZERO_NO_RESULT') {
      code = [
        'console.log(JSON.stringify({ event: "init", conversation_id: "c-empty", init: { model: "test-model-1" } }));',
        'process.exit(0);',
      ].join('\n');
    } else if (mode === 'GRANDCHILD_HOLDS_PIPE') {
      code = [
        'const { spawn } = require("node:child_process");',
        'console.log(JSON.stringify({ event: "init", conversation_id: "c-pipe", init: { model: "test-model-1" } }));',
        'spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", 1, 2] });',
        'console.log(JSON.stringify({ event: "result", result: { conversation_id: "c-pipe", status: "SUCCESS", response: "LEADER_DONE_DESCENDANT_HELD_PIPE" } }));',
        'process.exit(0);',
      ].join('\n');
    } else if (mode === 'SLEEP_FOREVER') {
      code = [
        'console.log(JSON.stringify({ event: "init", conversation_id: "c-sleep", init: { model: "test-model-1", permission_mode: "request-review" } }));',
        'setInterval(() => {}, 1000);',
      ].join('\n');
    } else if (mode === 'TURN1_PERSIST') {
      code = [
        'console.log(JSON.stringify({ event: "init", conversation_id: "conv-persist-001", init: { model: "test-model-1", permission_mode: "request-review" } }));',
        'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "read_file", duration_seconds: 0.4, tool_info: { name: "read_file", parameters: { Path: "a.ts" } } } }));',
        'console.log(JSON.stringify({ event: "result", result: { conversation_id: "conv-persist-001", status: "SUCCESS", response: "TURN1_DONE", num_turns: 5, usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 } } }));',
      ].join('\n');
    } else if (mode === 'TURN2_RESUME') {
      const conv = request.conversationId ?? 'MISSING';
      code = [
        `console.log(JSON.stringify({ event: "init", conversation_id: ${JSON.stringify(conv)}, init: { model: "test-model-1", permission_mode: "request-review" } }));`,
        'console.log(JSON.stringify({ event: "step_update", step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "read_file", duration_seconds: 0.2, tool_info: { name: "read_file", parameters: { Path: "b.ts" } } } }));',
        `console.log(JSON.stringify({ event: "result", result: { conversation_id: ${JSON.stringify(conv)}, status: "SUCCESS", response: "RESUMED:" + ${JSON.stringify(conv)}, num_turns: 8, usage: { input_tokens: 200, output_tokens: 50, total_tokens: 250 } } }));`,
      ].join('\n');
    } else if (mode === 'SECRET_AND_HUGE_RESPONSE') {
      code = [
        'const huge = "SECRET_LEAK sk-proj-1234567890abcdefghij " + "X".repeat(45000);',
        'console.log(JSON.stringify({ event: "result", result: { conversation_id: "c-secret", status: "SUCCESS", response: huge } }));',
      ].join('\n');
    } else {
      code = `console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: ${JSON.stringify(mode)} } }));`;
    }

    const child = spawn(process.execPath, ['-e', code], {
      cwd: request.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      detached: process.platform !== 'win32',
    });
    child.stdin?.end();

    return {
      backendName: this.name,
      commandPreview: `node -e <scripted> [${request.permissionMode}]`,
      child,
      terminateTree: async () => {
        await terminateProcessTree(child.pid, {
          escalationMs: 200,
          isAlive: () => isChildProcessAlive(child),
        });
      },
      cleanup: async () => {},
    };
  }
}

test('WorkerManager handles async spawn, wait_seconds early wakeup, compact vs include_raw_logs, failure tail-30, stop, and clear', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-wm-test-'));
  const manager = new WorkerManager(new ScriptedNodeAdapter());

  try {
    await assert.rejects(
      () =>
        manager.spawnSubagent({
          name: 'bad-cwd',
          cwd: path.join(tmpDir, 'does-not-exist'),
          prompt: 'hello',
        }),
      /does not exist/,
    );

    const spawnedOk = await manager.spawnSubagent({
      name: 'diff-auditor',
      model: 'test-model-1',
      cwd: tmpDir,
      prompt: 'SUCCESS_550_LINES',
    });
    assert.equal(spawnedOk.status, 'running');
    assert.equal(spawnedOk.permission_mode, 'read-only');

    const startWait = Date.now();
    const compactOk = await manager.getSubagentResult({
      worker_id: spawnedOk.worker_id,
      wait_seconds: 15,
      include_raw_logs: false,
    });
    const waitElapsed = Date.now() - startWait;

    assert.ok(waitElapsed < 5000, `Expected early wakeup, took ${waitElapsed}ms`);
    assert.equal(compactOk.status, 'completed');
    assert.equal(compactOk.exit_code, 0);
    assert.equal(compactOk.final_response, 'FINAL_OK_ANSWER');
    assert.equal(compactOk.raw_logs, undefined);
    assert.equal(compactOk.error_tail_logs, undefined);
    assert.ok(compactOk.total_log_lines > 500);
    assert.ok(compactOk.dropped_log_lines > 0);

    const fullOk = await manager.getSubagentResult({
      worker_id: spawnedOk.worker_id,
      include_raw_logs: true,
    });
    assert.equal(fullOk.raw_logs?.length, 500);

    const spawnedFail = await manager.spawnSubagent({
      name: 'failing-checker',
      cwd: tmpDir,
      prompt: 'FAIL_60_LINES',
    });
    const failCompact = await manager.getSubagentResult({
      worker_id: spawnedFail.worker_id,
      wait_seconds: 10,
    });
    assert.equal(failCompact.status, 'failed');
    assert.equal(failCompact.exit_code, 2);
    assert.equal(failCompact.raw_logs, undefined);
    assert.equal(failCompact.error_tail_logs?.length, 30);
    assert.ok(failCompact.error_tail_logs?.some((l) => l.text.includes('err-line-60')));

    const spawnedSleep = await manager.spawnSubagent({
      name: 'sleeper',
      cwd: tmpDir,
      prompt: 'SLEEP_FOREVER',
    });
    assert.equal(spawnedSleep.status, 'running');
    const stopped = await manager.stopSubagent(spawnedSleep.worker_id);
    assert.equal(stopped.status, 'stopped');

    const cleared = manager.clearFinishedSubagents();
    assert.equal(cleared.removed_count, 3);
    assert.equal(cleared.remaining_count, 0);
  } finally {
    await manager.shutdownAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('WorkerManager enforces recursion depth and read-only anti-escalation policy (P0-1)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-sec-test-'));

  try {
    const nestedManager = new WorkerManager(new ScriptedNodeAdapter(), {
      env: { SUBAGENT_HUB_DEPTH: '1' },
    });
    await assert.rejects(
      () =>
        nestedManager.spawnSubagent({
          name: 'nested',
          cwd: tmpDir,
          prompt: 'hello',
        }),
      /Recursive subagent spawning blocked/i,
    );

    const readOnlyCappedManager = new WorkerManager(new ScriptedNodeAdapter(), {
      env: { SUBAGENT_HUB_DEPTH: '0', SUBAGENT_HUB_MAX_PERMISSION: 'read-only' },
    });
    await assert.rejects(
      () =>
        readOnlyCappedManager.spawnSubagent({
          name: 'escalator',
          cwd: tmpDir,
          permission_mode: 'workspace-write',
          prompt: 'hello',
        }),
      /Permission escalation blocked/i,
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('WorkerManager blocks concurrent continueSubagent TOCTOU race and duplicate active conversation_id (P0-2)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-race-test-'));
  const adapter = new ScriptedNodeAdapter({ spawnDelayMs: 60 });
  const manager = new WorkerManager(adapter);

  try {
    const w1 = await manager.spawnSubagent({
      name: 'race-worker',
      cwd: tmpDir,
      prompt: 'TURN1_PERSIST',
    });
    await manager.getSubagentResult({ worker_id: w1.worker_id, wait_seconds: 10 });
    assert.equal(adapter.spawnCount, 1);

    // Fire two concurrent continueSubagent calls simultaneously against the same worker.
    const [r1, r2] = await Promise.allSettled([
      manager.continueSubagent({ worker_id: w1.worker_id, prompt: 'SLEEP_FOREVER' }),
      manager.continueSubagent({ worker_id: w1.worker_id, prompt: 'TURN2_RESUME' }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(adapter.spawnCount, 2);

    // Concurrent spawnSubagent using the same active conversation_id must also be rejected.
    await assert.rejects(
      () =>
        manager.spawnSubagent({
          name: 'dup-conv',
          cwd: tmpDir,
          conversation_id: 'conv-persist-001',
          prompt: 'TURN2_RESUME',
        }),
      /already active/i,
    );
  } finally {
    await manager.shutdownAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('WorkerManager fails cleanly on exit code 0 without result event and recovers when grandchild holds stdio pipes open (P1-4)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-exit-test-'));
  const manager = new WorkerManager(new ScriptedNodeAdapter(), { exitCloseGraceMs: 150 });

  try {
    // 1. Exit 0 with NO result event -> must be marked failed, never completed.
    const wNoRes = await manager.spawnSubagent({
      name: 'silent-exit',
      cwd: tmpDir,
      prompt: 'EXIT_ZERO_NO_RESULT',
    });
    const noResDetail = await manager.getSubagentResult({
      worker_id: wNoRes.worker_id,
      wait_seconds: 10,
    });
    assert.equal(noResDetail.status, 'failed');
    assert.equal(noResDetail.exit_code, 0);
    assert.match(noResDetail.error ?? '', /without emitting a stream-json result event/i);

    // 2. Leader emits result and exits while a descendant keeps stdout/stderr pipes open -> grace timer resolves cleanly!
    const wPipe = await manager.spawnSubagent({
      name: 'pipe-holder',
      cwd: tmpDir,
      prompt: 'GRANDCHILD_HOLDS_PIPE',
    });
    const pipeDetail = await manager.getSubagentResult({
      worker_id: wPipe.worker_id,
      wait_seconds: 10,
    });
    assert.equal(pipeDetail.status, 'completed');
    assert.equal(pipeDetail.exit_code, 0);
    assert.equal(pipeDetail.final_response, 'LEADER_DONE_DESCENDANT_HELD_PIPE');
  } finally {
    await manager.shutdownAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('MCP Server registers all 10 tools, single aux_pane entrypoint, and panel UI resource', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-mcp-test-'));
  const htmlPath = path.join(tmpDir, 'app.html');
  await fs.writeFile(htmlPath, '<!doctype html><html><body>Subagent Hub Test UI</body></html>', 'utf8');

  const manager = new WorkerManager(new ScriptedNodeAdapter());
  const server = createSubagentHubServer({ manager, appHtmlPath: htmlPath });
  const client = new Client({ name: 'test-client', version: '1.2.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      'clear_finished_subagents',
      'continue_subagent',
      'get_subagent_result',
      'list_available_models',
      'list_subagents',
      'open_subagent_panel',
      'remove_subagent',
      'spawn_subagent',
      'stop_subagent',
      'wait_for_subagents',
    ]);

    const auxPaneTools = tools.filter((t) => {
      const meta = t._meta as Record<string, unknown> | undefined;
      const agyUi = meta?.['com.google.antigravity/ui'] as
        | { entrypoints?: Array<{ type: string; title: string }> }
        | undefined;
      return Boolean(agyUi?.entrypoints?.some((e) => e.type === 'aux_pane'));
    });
    assert.deepEqual(
      auxPaneTools.map((t) => t.name),
      ['open_subagent_panel'],
    );
    const panelMeta = auxPaneTools[0]?._meta as Record<string, unknown> | undefined;
    assert.equal((panelMeta?.ui as Record<string, unknown>)?.resourceUri, PANEL_RESOURCE_URI);

    // Only open_subagent_panel exposes the right-hand aux_pane UI (no inline cards in the chat stream).
    const uiResourceTools = tools
      .filter((t) => {
        const meta = t._meta as Record<string, unknown> | undefined;
        return (meta?.ui as Record<string, unknown> | undefined)?.resourceUri === PANEL_RESOURCE_URI;
      })
      .map((t) => t.name)
      .sort();
    assert.deepEqual(uiResourceTools, ['open_subagent_panel']);

    // Verify unified chat_id schema replaced legacy scope parameter
    const spawnTool = tools.find((t) => t.name === 'spawn_subagent');
    const spawnProps = (spawnTool?.inputSchema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
    assert.ok('chat_id' in spawnProps);
    assert.ok(!('scope' in spawnProps));

    const openPanel = await client.callTool({ name: 'open_subagent_panel', arguments: {} });
    assert.equal(openPanel.isError, undefined);

    const badSpawn = await client.callTool({
      name: 'spawn_subagent',
      arguments: { name: 'incomplete-worker' },
    });
    assert.equal(badSpawn.isError, true);

    const res = await client.readResource({ uri: PANEL_RESOURCE_URI });
    const firstContent = res.contents[0];
    assert.ok(firstContent && 'text' in firstContent);
    assert.equal(firstContent.mimeType, 'text/html;profile=mcp-app');
    assert.match(firstContent.text, /Subagent Hub Test UI/);
  } finally {
    await manager.shutdownAll();
    await client.close();
    await server.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('FileWorkerStore handles coalescing, Windows rename retry backoff, multi-window merge, corrupt backup, orphan PID cleanup, and continueSubagent', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-persist-test-'));
  const dataDir = path.join(tmpDir, 'plugin-data');

  try {
    // 1. Test Windows EPERM/EBUSY rename backoff recovery
    let renameAttempts = 0;
    const flakyStore = new FileWorkerStore(dataDir, 'workers.json', {
      coalesceMs: 10,
      renameRetryDelaysMs: [5, 10],
      renameFn: async (src, dst) => {
        renameAttempts += 1;
        if (renameAttempts <= 2) {
          const err = new Error('EBUSY') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        }
        await fs.rename(src, dst);
      },
    });

    const manager1 = new WorkerManager(new ScriptedNodeAdapter(), { store: flakyStore });
    const w1 = await manager1.spawnSubagent({
      name: 'persistent-auditor',
      model: 'test-model-1',
      cwd: tmpDir,
      prompt: 'TURN1_PERSIST',
    });
    const res1 = await manager1.getSubagentResult({
      worker_id: w1.worker_id,
      wait_seconds: 10,
    });
    assert.equal(res1.status, 'completed');
    assert.equal(res1.conversation_id, 'conv-persist-001');
    // turn_count stays 1 (not overwritten by internal step count num_turns=5!)
    assert.equal(res1.turn_count, 1);
    await manager1.flushPersistence();
    assert.ok(renameAttempts >= 3);

    // 2. Simulate a second Antigravity window adding its own worker to the same PLUGIN_DATA directory.
    const windowBStore = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });
    const managerB = new WorkerManager(new ScriptedNodeAdapter(), { store: windowBStore });
    const wB = await managerB.spawnSubagent({
      name: 'window-b-worker',
      cwd: tmpDir,
      prompt: 'TURN1_PERSIST',
    });
    await managerB.getSubagentResult({ worker_id: wB.worker_id, wait_seconds: 10 });
    await managerB.flushPersistence();

    // Both Window A's worker and Window B's worker must coexist on disk!
    const mergedDisk = await windowBStore.load();
    const idsOnDisk = new Set(mergedDisk.map((r) => r.worker_id));
    assert.ok(idsOnDisk.has(w1.worker_id));
    assert.ok(idsOnDisk.has(wB.worker_id));

    // 3. Inject a crashed running record with a live orphan PID and verify restart cleanup.
    await windowBStore.save([
      ...mergedDisk,
      {
        ...mergedDisk[0]!,
        worker_id: 'wrk_crashed_midflight',
        name: 'crashed-worker',
        status: 'running',
        pid: 424242,
        finished_at: null,
        exit_code: null,
        conversation_id: 'conv-crashed-999',
      },
    ]);
    await windowBStore.flush();

    const terminatedOrphans: number[] = [];
    const store2 = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });
    const manager2 = new WorkerManager(new ScriptedNodeAdapter(), {
      store: store2,
      isOrphanSubagentProcess: (pid) => pid === 424242,
      terminateOrphanPid: async (pid) => {
        terminatedOrphans.push(pid);
      },
    });
    const loadedCount = await manager2.loadPersistedWorkers();
    assert.equal(loadedCount, 3);
    assert.deepEqual(terminatedOrphans, [424242]);

    const crashedRestored = await manager2.getSubagentResult({
      worker_id: 'wrk_crashed_midflight',
    });
    assert.equal(crashedRestored.status, 'stopped');
    assert.equal(crashedRestored.conversation_id, 'conv-crashed-999');

    // Resume Turn 2 cleanly
    const resumed = await manager2.continueSubagent({
      worker_id: w1.worker_id,
      prompt: 'TURN2_RESUME',
    });
    assert.equal(resumed.worker_id, w1.worker_id);
    assert.equal(resumed.turn_count, 2);

    const res2 = await manager2.getSubagentResult({
      worker_id: w1.worker_id,
      wait_seconds: 10,
    });
    assert.equal(res2.status, 'completed');
    assert.equal(res2.final_response, 'RESUMED:conv-persist-001');
    assert.equal(res2.turn_count, 2);

    // Clear finished deletes records from disk cleanly even with merge logic.
    const cleared = manager2.clearFinishedSubagents();
    assert.equal(cleared.removed_count, 3);
    await manager2.flushPersistence();

    const store3 = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });
    assert.equal((await store3.load()).length, 0);

    // 4. Corrupt workers.json is backed up to workers.corrupt.*.json instead of silently lost.
    await fs.writeFile(store3.filePath, '{corrupt json!!!', 'utf8');
    const recovered = await store3.load();
    assert.deepEqual(recovered, []);
    const filesInDataDir = await fs.readdir(dataDir);
    assert.ok(filesInDataDir.some((f) => f.startsWith('workers.corrupt.')));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('WorkerManager supports chat_id filtering, chat_name registry, multi-turn history, report auto-cleanup, removeSubagent, waitForSubagents, incremental cursors, concurrency cap, and turn timeout', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-v13-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const reportWriter = new ReportWriter(dataDir);
  const chatRegistry = new ChatRegistry(dataDir);
  const store = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });
  const manager = new WorkerManager(new ScriptedNodeAdapter(), {
    store,
    reportWriter,
    chatRegistry,
    maxConcurrent: 2,
  });

  try {
    // 1. Chat-scoped spawn + multi-turn history + auto-written Markdown report
    const wA = await manager.spawnSubagent({
      name: 'alpha-reviewer',
      chat_id: 'chat-alpha-1',
      chat_name: 'Alpha Review Chat',
      cwd: tmpDir,
      prompt: 'TURN1_PERSIST',
    });
    const wB = await manager.spawnSubagent({
      name: 'beta-reviewer',
      chat_id: 'chat-beta-2',
      chat_name: 'Beta Review Chat',
      cwd: tmpDir,
      prompt: 'TURN1_PERSIST',
    });

    const waitAll = await manager.waitForSubagents({
      worker_ids: [wA.worker_id, wB.worker_id],
      mode: 'all',
      wait_seconds: 10,
    });
    assert.equal(waitAll.timed_out, false);
    assert.equal(waitAll.completed_ids.length, 2);
    assert.equal(waitAll.running_ids.length, 0);

    // Chat filtering + available_chats metadata
    const alphaList = manager.listSubagents({ chatId: 'chat-alpha-1' });
    assert.equal(alphaList.workers.length, 1);
    assert.equal(alphaList.workers[0]?.worker_id, wA.worker_id);
    assert.equal(alphaList.workers[0]?.chat_name, 'Alpha Review Chat');
    assert.equal(alphaList.active_chat_id, 'chat-beta-2');
    assert.deepEqual(
      alphaList.available_chats.map((c) => c.chat_id).sort(),
      ['chat-alpha-1', 'chat-beta-2'],
    );

    // Multi-turn continue preserves Turn 1 prompt & response inside `turns[]` and updates report file
    await manager.continueSubagent({
      worker_id: wA.worker_id,
      prompt: 'TURN2_RESUME',
    });
    const d2 = await manager.getSubagentResult({
      worker_id: wA.worker_id,
      wait_seconds: 10,
      include_activity: true,
      include_raw_logs: true,
    });
    assert.equal(d2.turns.length, 2);
    assert.equal(d2.turns[0]?.prompt, 'TURN1_PERSIST');
    assert.equal(d2.turns[0]?.response, 'TURN1_DONE');
    assert.equal(d2.turns[1]?.prompt, 'TURN2_RESUME');
    assert.equal(d2.turns[1]?.response, 'RESUMED:conv-persist-001');
    assert.ok(d2.report_path);
    await fs.access(d2.report_path!);

    // Incremental cursors return only new entries (0 new when caught up)
    const inc = await manager.getSubagentResult({
      worker_id: wA.worker_id,
      include_activity: true,
      after_activity_seq: d2.activity_next_seq,
      include_raw_logs: true,
      after_seq: d2.raw_logs_next_seq,
    });
    assert.equal(inc.activity?.length, 0);
    assert.equal(inc.raw_logs?.length, 0);
    assert.equal(inc.activity_incremental, true);
    assert.equal(inc.raw_logs_incremental, true);

    // removeSubagent deletes worker AND its .md report file
    const reportPathA = d2.report_path!;
    const removed = await manager.removeSubagent(wA.worker_id);
    assert.equal(removed.removed_id, wA.worker_id);
    await assert.rejects(() => fs.access(reportPathA));

    // Concurrency cap (maxConcurrent=2) rejects 3rd running worker
    const s1 = await manager.spawnSubagent({ name: 's1', cwd: tmpDir, prompt: 'SLEEP_FOREVER' });
    const s2 = await manager.spawnSubagent({
      name: 's2',
      cwd: tmpDir,
      prompt: 'SLEEP_FOREVER',
      timeout_seconds: 1,
    });
    await assert.rejects(
      () => manager.spawnSubagent({ name: 's3', cwd: tmpDir, prompt: 'SLEEP_FOREVER' }),
      /Maximum concurrent subagents reached/i,
    );

    // wait_for_subagents(mode='any') wakes as soon as s2 times out after 1s!
    const waitAny = await manager.waitForSubagents({
      worker_ids: [s1.worker_id, s2.worker_id],
      mode: 'any',
      wait_seconds: 10,
    });
    assert.equal(waitAny.timed_out, false);
    assert.ok(waitAny.completed_ids.includes(s2.worker_id));
    const s2Detail = await manager.getSubagentResult({ worker_id: s2.worker_id });
    assert.equal(s2Detail.status, 'failed');
    assert.match(s2Detail.error ?? '', /timeout_seconds/i);

    await manager.stopSubagent(s1.worker_id);
  } finally {
    await manager.shutdownAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-window startup preserves active sibling workers without killing them (P0-1) and cross-turn cursors never duplicate Turn 1 activity (P1-2)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-v14-regress-'));
  const dataDir = path.join(tmpDir, 'data');
  const workspaceA = path.join(tmpDir, 'ws-a');
  const workspaceB = path.join(tmpDir, 'ws-b');
  await fs.mkdir(workspaceA, { recursive: true });
  await fs.mkdir(workspaceB, { recursive: true });

  const reportWriterA = new ReportWriter(dataDir);
  const storeA = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });
  const managerA = new WorkerManager(new ScriptedNodeAdapter(), {
    store: storeA,
    reportWriter: reportWriterA,
    serverPid: 11111,
  });

  const terminatedByB: number[] = [];
  const storeB = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });
  const managerB = new WorkerManager(new ScriptedNodeAdapter(), {
    store: storeB,
    serverPid: 22222,
    isOwnerServerAlive: (ownerPid) => ownerPid === 11111,
    isOrphanSubagentProcess: () => true,
    terminateOrphanPid: async (pid) => {
      terminatedByB.push(pid);
    },
  });

  try {
    // 1. P0-1: Window A runs a live worker; Window B starts up and loads persisted workers.
    const liveA = await managerA.spawnSubagent({
      name: 'window-a-sleeper',
      cwd: workspaceA,
      prompt: 'SLEEP_FOREVER',
    });
    await managerA.flushPersistence();

    const loadedByB = await managerB.loadPersistedWorkers();
    assert.equal(loadedByB, 1);
    assert.deepEqual(terminatedByB, []); // Window B MUST NOT kill Window A's worker!
    const seenByB = await managerB.getSubagentResult({ worker_id: liveA.worker_id });
    assert.equal(seenByB.status, 'running');

    // Window B refusing to stop another window's worker & shutting down cleanly without killing Window A's worker!
    await assert.rejects(() => managerB.stopSubagent(liveA.worker_id), /another Antigravity window/i);
    await managerB.shutdownAll();

    // Window A's worker is STILL alive and running!
    const stillRunningA = await managerA.getSubagentResult({ worker_id: liveA.worker_id });
    assert.equal(stillRunningA.status, 'running');
    await managerA.stopSubagent(liveA.worker_id);

    // 2. P1-2 & P2-4: Cross-turn incremental cursor returns ONLY Turn 2 events + total_usage accumulates across turns
    const multi = await managerA.spawnSubagent({
      name: 'multi-turn-auditor',
      cwd: workspaceA,
      prompt: 'TURN1_PERSIST',
    });
    const d1 = await managerA.getSubagentResult({
      worker_id: multi.worker_id,
      wait_seconds: 10,
      include_activity: true,
    });
    assert.equal(d1.status, 'completed');
    assert.ok(d1.report_path);
    assert.ok(d1.report_uri?.startsWith('file://'));
    // Report must already exist on disk immediately upon getSubagentResult(wait_seconds) wakeup (P1-5)!
    await fs.access(d1.report_path!);

    const turn1Cursor = d1.activity_next_seq;
    const turn1Events = d1.activity ?? [];
    assert.ok(turn1Events.length >= 3);
    assert.ok(turn1Events.every((e) => e.turn === 1));
    assert.equal(d1.step_count, 5);

    await managerA.continueSubagent({
      worker_id: multi.worker_id,
      prompt: 'TURN2_RESUME',
    });
    const d2Inc = await managerA.getSubagentResult({
      worker_id: multi.worker_id,
      wait_seconds: 10,
      include_activity: true,
      after_activity_seq: turn1Cursor,
    });
    assert.equal(d2Inc.status, 'completed');
    assert.equal(d2Inc.activity_incremental, true);
    const turn2Only = d2Inc.activity ?? [];
    assert.ok(turn2Only.length > 0);
    // Zero Turn 1 historical events duplicated! Every incremental event has seq > turn1Cursor and turn === 2.
    assert.ok(turn2Only.every((e) => e.seq > turn1Cursor && e.turn === 2));
    // Cumulative total_usage across Turn 1 (125) + Turn 2 (250) = 375!
    assert.equal(d2Inc.total_usage?.input_tokens, 300);
    assert.equal(d2Inc.total_usage?.output_tokens, 75);
    assert.equal(d2Inc.total_usage?.total_tokens, 375);

    // 3. P1-1: final_response redacted & capped in workers.json, redacted in full .md report
    const secW = await managerA.spawnSubagent({
      name: 'secret-check',
      cwd: workspaceB,
      prompt: 'SECRET_AND_HUGE_RESPONSE',
    });
    const secDetail = await managerA.getSubagentResult({
      worker_id: secW.worker_id,
      wait_seconds: 10,
    });
    assert.ok(!secDetail.final_response.includes('sk-proj-1234567890abcdefghij'));
    assert.ok(secDetail.final_response.includes('[REDACTED_API_KEY]'));
    await managerA.flushPersistence();

    const persistedDisk = await storeA.load();
    const persistedSec = persistedDisk.find((r) => r.worker_id === secW.worker_id);
    assert.ok(persistedSec);
    assert.ok(!persistedSec.final_response.includes('sk-proj-1234567890abcdefghij'));
    assert.ok(persistedSec.final_response.length < 35_000);
    assert.ok(persistedSec.final_response.includes('[truncated in workers.json'));

    // 4. P1-6 & P1-5: clearFinishedSubagents({ cwd }) only clears matching workspace, { workerIds: [] } clears 0, and explicit IDs clear only those IDs!
    const clearedEmpty = managerA.clearFinishedSubagents({ workerIds: [] });
    assert.equal(clearedEmpty.removed_count, 0);
    assert.equal(managerA.listSubagents().workers.length, 3);

    const clearedB = managerA.clearFinishedSubagents({ cwd: workspaceB });
    assert.equal(clearedB.removed_count, 1);
    assert.equal(managerA.listSubagents({ cwd: workspaceB }).workers.length, 0);
    assert.equal(managerA.listSubagents({ cwd: workspaceA }).workers.length, 2);

    const clearedSingle = managerA.clearFinishedSubagents({ workerIds: [liveA.worker_id] });
    assert.equal(clearedSingle.removed_count, 1);
    assert.equal(managerA.listSubagents({ cwd: workspaceA }).workers.length, 1);

    // 5. P2-4 & P2-3: listSubagents({ ifChangedSince }) short-circuits when unfiltered, but NEVER false-short-circuits when filter params are provided
    const fullSnap = managerA.listSubagents();
    const unchangedSnap = managerA.listSubagents({ ifChangedSince: fullSnap.revision });
    assert.equal(unchangedSnap.unchanged, true);
    assert.equal(unchangedSnap.revision, fullSnap.revision);
    assert.equal(unchangedSnap.workers.length, 0);

    const filteredWithSameRev = managerA.listSubagents({
      cwd: workspaceA,
      ifChangedSince: fullSnap.revision,
    });
    assert.equal(filteredWithSameRev.unchanged, undefined);
    assert.equal(filteredWithSameRev.workers.length, 1);
  } finally {
    await managerA.shutdownAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v0.5 regressions: P1-1 remote quota & disk reconciliation, P1-2 slow ReportWriter + rapid continue, P1-4 relative cwd rejection', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-v05-regress-'));
  const dataDir = path.join(tmpDir, 'data');

  const storeA = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });
  const managerA = new WorkerManager(new ScriptedNodeAdapter(), {
    store: storeA,
    serverPid: 31111,
  });

  // Window B has maxConcurrent=1 — a sibling running worker in Window A must NOT starve Window B's local quota!
  const storeB = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });
  const managerB = new WorkerManager(new ScriptedNodeAdapter(), {
    store: storeB,
    serverPid: 32222,
    maxConcurrent: 1,
    isOwnerServerAlive: (ownerPid) => ownerPid === 31111,
  });

  try {
    // P1-4: Relative cwd must be rejected immediately
    await assert.rejects(
      () =>
        managerA.spawnSubagent({
          name: 'rel-cwd',
          cwd: '.',
          prompt: 'hello',
        }),
      /must be an absolute directory path/i,
    );

    const winManager = new WorkerManager(new ScriptedNodeAdapter(), { platform: 'win32' });
    await assert.rejects(
      () =>
        winManager.spawnSubagent({
          name: 'win-rel-cwd',
          cwd: '\\relative\\without\\drive',
          prompt: 'hello',
        }),
      /must be an absolute directory path/i,
    );

    // P1-1: Window A runs a live worker; Window B loads it, still spawns its own worker (maxConcurrent=1),
    // and converges Window A's worker to 'stopped' via reconcileRemoteRunningWorkers once Window A finishes it.
    const wA = await managerA.spawnSubagent({
      name: 'win-a-task',
      cwd: tmpDir,
      prompt: 'SLEEP_FOREVER',
    });
    await managerA.flushPersistence();

    await managerB.loadPersistedWorkers();
    assert.equal((await managerB.getSubagentResult({ worker_id: wA.worker_id })).status, 'running');

    // Window B can still spawn its own worker despite maxConcurrent=1 because wA is owned by Window A!
    const wB = await managerB.spawnSubagent({
      name: 'win-b-local',
      cwd: tmpDir,
      prompt: 'TURN1_PERSIST',
    });
    const resB = await managerB.getSubagentResult({ worker_id: wB.worker_id, wait_seconds: 10 });
    assert.equal(resB.status, 'completed');

    // Stop wA in Window A and flush to disk -> Window B reconciles it to terminal 'stopped'!
    await managerA.stopSubagent(wA.worker_id);
    await managerA.flushPersistence();
    await managerB.reconcileRemoteRunningWorkers(true);
    const syncedA = await managerB.getSubagentResult({ worker_id: wA.worker_id });
    assert.equal(syncedA.status, 'stopped');

    // P1-2: Slow ReportWriter on Turn 1 must NOT resolve Turn 2's donePromise when continueSubagent fires rapidly!
    let releaseTurn1Report!: () => void;
    const turn1ReportGate = new Promise<void>((resolve) => {
      releaseTurn1Report = resolve;
    });
    class SlowOnceReportWriter extends ReportWriter {
      private slowed = false;
      public override async writeReport(data: Parameters<ReportWriter['writeReport']>[0]): Promise<string> {
        if (!this.slowed) {
          this.slowed = true;
          await turn1ReportGate;
        }
        return super.writeReport(data);
      }
    }

    const slowWriter = new SlowOnceReportWriter(path.join(tmpDir, 'slow-reports'));
    const managerSlow = new WorkerManager(new ScriptedNodeAdapter(), { reportWriter: slowWriter });
    try {
      const wSlow = await managerSlow.spawnSubagent({
        name: 'slow-report-worker',
        cwd: tmpDir,
        prompt: 'TURN1_PERSIST',
      });
      // Wait briefly until Turn 1 process exits and enters finalizeWorker (status becomes 'completed', writeReport blocked on gate)
      for (let i = 0; i < 40; i += 1) {
        const snap = managerSlow.listSubagents().workers.find((w) => w.worker_id === wSlow.worker_id);
        if (snap && snap.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 25));
      }

      // Immediately start Turn 2 (SLEEP_FOREVER) BEFORE Turn 1's writeReport finishes!
      await managerSlow.continueSubagent({
        worker_id: wSlow.worker_id,
        prompt: 'SLEEP_FOREVER',
      });

      // Now release Turn 1's slow report write: it must resolve Turn 1's old promise, NOT Turn 2's active promise!
      releaseTurn1Report();
      await new Promise((r) => setTimeout(r, 50));

      // Waiting 0.25s on Turn 2 MUST NOT wake early (Turn 2 is still SLEEP_FOREVER!)
      const t0 = Date.now();
      const d2Check = await managerSlow.getSubagentResult({
        worker_id: wSlow.worker_id,
        wait_seconds: 0.25,
      });
      const waitedMs = Date.now() - t0;
      assert.equal(d2Check.status, 'running');
      assert.ok(waitedMs >= 180, `Expected Turn 2 wait not to be prematurely resolved by Turn 1 report write, woke in ${waitedMs}ms`);
    } finally {
      await managerSlow.shutdownAll();
    }
  } finally {
    await managerA.shutdownAll();
    await managerB.shutdownAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('shutdownAll waits for and terminates in-flight adapter.spawn() calls (P1-5)', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-shutdown-race-'));
  const slowAdapter = new ScriptedNodeAdapter({ spawnDelayMs: 80 });
  const manager = new WorkerManager(slowAdapter);

  try {
    const spawnPromise = manager.spawnSubagent({
      name: 'in-flight-sleeper',
      cwd: tmpDir,
      prompt: 'SLEEP_FOREVER',
    });

    // Trigger shutdown while adapter.spawn is still in-flight!
    await new Promise((resolve) => setTimeout(resolve, 20));
    const shutdownPromise = manager.shutdownAll();

    await assert.rejects(() => spawnPromise, /shutting down/i);
    await shutdownPromise;
    assert.equal(manager.listSubagents().workers.length, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('WorkerManager migrates legacy scope records to chat_id, falls back to active_chat_id when chat_id is omitted, and bumps revision when chats.json updates externally', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-chat-mig-'));
  const dataDir = path.join(tmpDir, 'data');
  await fs.mkdir(dataDir, { recursive: true });

  // Seed legacy v3 workers.json with `scope: "chat:9ad71c88b3fd"`
  await fs.writeFile(
    path.join(dataDir, 'workers.json'),
    JSON.stringify({
      version: 3,
      saved_at: new Date().toISOString(),
      workers: [
        {
          worker_id: 'wrk_legacy_1',
          backend: 'agy',
          name: 'legacy-auditor',
          scope: 'chat:9ad71c88b3fd',
          model: 'gemini-4-carbon-high',
          effort: null,
          permission_mode: 'read-only',
          cwd: tmpDir,
          status: 'completed',
          started_at: new Date(Date.now() - 5000).toISOString(),
          finished_at: new Date(Date.now() - 1000).toISOString(),
          elapsed_ms: 4000,
          current_action: 'Completed',
          exit_code: 0,
          signal: null,
          conversation_id: 'conv-leg-1',
          turn_count: 1,
          command_preview: 'agy ...',
          denied_actions: [],
          error: null,
          final_response: 'ok',
          usage: null,
          total_log_lines: 0,
          dropped_log_lines: 0,
          recent_logs: [],
        },
      ],
    }),
    'utf8',
  );

  const store = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });
  const chatRegistry = new ChatRegistry(dataDir);
  const manager = new WorkerManager(new ScriptedNodeAdapter(), { store, chatRegistry });

  try {
    // External hook writes chats.json for active conversation `9ad71c88b3fd`
    await chatRegistry.upsert({
      chatId: '9ad71c88-b3fd-4ed3-b337-69bc4837f086',
      conversationId: '9ad71c88-b3fd-4ed3-b337-69bc4837f086',
      chatName: '老对话标题',
      nameSource: 'prompt',
      cwd: tmpDir,
      markActive: true,
      markInjected: true,
    });

    await manager.loadPersistedWorkers();
    await manager.syncChatRegistry();

    const snap1 = manager.listSubagents();
    assert.equal(snap1.workers.length, 1);
    assert.equal(snap1.workers[0]?.chat_id, '9ad71c88b3fd');
    assert.equal(snap1.workers[0]?.chat_name, '老对话标题');
    assert.equal(snap1.active_chat_id, '9ad71c88b3fd');

    // Spawning without explicit chat_id automatically binds to fresh active_chat_id!
    const spawned = await manager.spawnSubagent({
      name: 'auto-bound',
      cwd: tmpDir,
      prompt: 'TURN1_PERSIST',
    });
    await manager.getSubagentResult({ worker_id: spawned.worker_id, wait_seconds: 10 });
    assert.equal(spawned.chat_id, '9ad71c88b3fd');
    assert.equal(spawned.chat_name, '老对话标题');

    // External hook switches active chat to a brand-new chat with 0 workers yet
    const revBefore = manager.revision;
    const externalRegistry = new ChatRegistry(dataDir);
    await new Promise((r) => setTimeout(r, 20));
    await externalRegistry.upsert({
      chatId: 'dddddddd-1234-4567-89ab-cdef01234567',
      conversationId: 'dddddddd-1234-4567-89ab-cdef01234567',
      chatName: '新切换的对话',
      nameSource: 'api',
      cwd: tmpDir,
      markActive: true,
      markInjected: true,
    });

    await manager.syncChatRegistry();
    assert.ok(manager.revision > revBefore, 'Expected revision to bump after external chats.json switch');

    const snap2 = manager.listSubagents({ ifChangedSince: revBefore });
    assert.equal(snap2.unchanged, undefined);
    assert.equal(snap2.active_chat_id, 'dddddddd1234');
    // Active chat appears first in available_chats even with 0 workers
    assert.equal(snap2.available_chats[0]?.chat_id, 'dddddddd1234');
    assert.equal(snap2.available_chats[0]?.chat_name, '新切换的对话');
    assert.equal(snap2.available_chats[0]?.worker_count, 0);
    assert.equal(snap2.available_chats[0]?.is_active, true);
  } finally {
    await manager.shutdownAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v0.6.1 regressions: P1-1 invalid filter rejection, P1-2 multi-workspace isolation & continueSubagent, P1-3 non-swallowed revision, P1-4 EBUSY fail-closed, P1-5 remote waitForSubagents, P2-1 panel cwd', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-v061-reg-'));
  const repoAlpha = path.join(tmpDir, 'repo-alpha');
  const repoBeta = path.join(tmpDir, 'repo-beta');
  const dataDir = path.join(tmpDir, 'data');
  await fs.mkdir(repoAlpha, { recursive: true });
  await fs.mkdir(repoBeta, { recursive: true });

  const store = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });
  const reportWriter = new ReportWriter(dataDir);
  const chatRegistry = new ChatRegistry(dataDir);
  const manager = new WorkerManager(new ScriptedNodeAdapter(), {
    store,
    reportWriter,
    chatRegistry,
  });

  const htmlPath = path.join(tmpDir, 'app.html');
  await fs.writeFile(htmlPath, '<!doctype html><html><body>OK</body></html>', 'utf8');
  const server = createSubagentHubServer({ manager, appHtmlPath: htmlPath });
  const client = new Client({ name: 'v061-test-client', version: '0.6.1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    // Seed two workspaces in chats.json: chatAlpha (/repo-alpha) and active chatBeta (/repo-beta)
    await chatRegistry.upsert({
      chatId: 'aaaa11111111',
      chatName: 'Alpha Workspace Chat',
      nameSource: 'api',
      cwd: repoAlpha,
      markActive: true,
    });
    await chatRegistry.upsert({
      chatId: 'bbbb22222222',
      chatName: 'Beta Workspace Chat',
      nameSource: 'api',
      cwd: repoBeta,
      markActive: true,
    });

    // P1-2: Spawning in repoAlpha with omitted chat_id must bind to chatAlpha (matching cwd),
    // NOT active chatBeta (/repo-beta), and must NEVER overwrite chatBeta's cwd!
    const wAlpha = await manager.spawnSubagent({
      name: 'alpha-worker',
      cwd: repoAlpha,
      prompt: 'TURN1_PERSIST',
    });
    await manager.getSubagentResult({ worker_id: wAlpha.worker_id, wait_seconds: 10 });
    assert.equal(wAlpha.chat_id, 'aaaa11111111');
    assert.equal(wAlpha.chat_name, 'Alpha Workspace Chat');

    const regAfterAlpha = (await chatRegistry.readFresh()).data;
    assert.equal(regAfterAlpha.active_chat_id, 'bbbb22222222', 'Fallback spawn must not hijack active_chat_id');
    assert.equal(regAfterAlpha.chats['bbbb22222222']?.cwd, repoBeta, 'Fallback spawn must not overwrite Beta cwd');

    // P1-2: Continuing historical worker wAlpha without explicit chat_id must NOT hijack active_chat_id
    await manager.continueSubagent({
      worker_id: wAlpha.worker_id,
      prompt: 'TURN2_RESUME',
    });
    await manager.getSubagentResult({ worker_id: wAlpha.worker_id, wait_seconds: 10 });
    assert.equal((await chatRegistry.readFresh()).data.active_chat_id, 'bbbb22222222');

    // P1-2: Explicit chat_id override on continueSubagent must not carry stale chatName from old chat
    await manager.continueSubagent({
      worker_id: wAlpha.worker_id,
      chat_id: 'cccc33333333',
      prompt: 'TURN2_RESUME',
    });
    const dOverride = await manager.getSubagentResult({ worker_id: wAlpha.worker_id, wait_seconds: 10 });
    assert.equal(dOverride.chat_id, 'cccc33333333');
    assert.equal(dOverride.chat_name, null);

    // P1-1: Passing invalid/Chinese/blank chat_id to clear_finished_subagents or list_subagents MUST fail loudly
    // and NEVER wipe finished workers or reports!
    const badClear1 = await client.callTool({
      name: 'clear_finished_subagents',
      arguments: { chat_id: '老对话标题' },
    });
    assert.equal(badClear1.isError, true);
    const badClear2 = await client.callTool({
      name: 'clear_finished_subagents',
      arguments: { chat_id: '   ' },
    });
    assert.equal(badClear2.isError, true);
    const badList = await client.callTool({
      name: 'list_subagents',
      arguments: { chat_id: 'Alpha Workspace Chat' },
    });
    assert.equal(badList.isError, true);
    assert.equal(manager.listSubagents().workers.length, 1);
    assert.ok(dOverride.report_path);
    await fs.access(dOverride.report_path!);

    // P2-1: open_subagent_panel({ cwd }) without chat_id must leave initial_chat_id=null even when active_chat_id exists
    const panelCwdRes = await client.callTool({
      name: 'open_subagent_panel',
      arguments: { cwd: repoAlpha },
    });
    assert.equal(panelCwdRes.isError, undefined);
    const panelCwdPayload = panelCwdRes.structuredContent as {
      initial_chat_id?: string | null;
      initial_cwd?: string | null;
      active_chat_id?: string | null;
    };
    assert.equal(panelCwdPayload.initial_chat_id, null);
    assert.equal(panelCwdPayload.initial_cwd, repoAlpha);
    assert.equal(panelCwdPayload.active_chat_id, 'cccc33333333');

    // P1-3: External chats.json update consumed internally by resolveFallbackActiveChatId
    // must STILL bump manager.revision when syncChatRegistry() runs!
    await manager.syncChatRegistry();
    const revBeforeExternal = manager.revision;
    const extReg = new ChatRegistry(dataDir);
    await extReg.upsert({
      chatId: 'eeee55555555',
      chatName: 'External Hook Chat',
      nameSource: 'api',
      cwd: repoBeta,
      markActive: true,
    });
    // Trigger internal readFresh() inside spawnSubagent fallback before syncChatRegistry()
    const wBeta = await manager.spawnSubagent({
      name: 'beta-worker',
      cwd: repoBeta,
      prompt: 'TURN1_PERSIST',
    });
    await manager.getSubagentResult({ worker_id: wBeta.worker_id, wait_seconds: 10 });
    const revAfterSpawn = manager.revision;
    await manager.syncChatRegistry();
    assert.ok(manager.revision > revAfterSpawn, 'syncChatRegistry must bump revision for unseen ChatRegistry updates');
    assert.ok(manager.revision > revBeforeExternal);

    // P1-4: FileWorkerStore fails closed on persistent EBUSY read inside write lock without wiping workers.json
    await manager.flushPersistence();
    const beforeDisk = await fs.readFile(store.filePath, 'utf8');
    const failingStore = new FileWorkerStore(dataDir, 'workers.json', {
      coalesceMs: 0,
      readFn: async () => {
        throw Object.assign(new Error('EBUSY simulated'), { code: 'EBUSY' });
      },
    });
    await assert.rejects(() => failingStore.save([]), /EBUSY/);
    const afterDisk = await fs.readFile(store.filePath, 'utf8');
    assert.equal(afterDisk, beforeDisk, 'Failed locked read must not wipe workers.json');

    // P1-5: wait_for_subagents waiting on remote ownedByLiveSibling worker polls disk instead of 0ms fake wakeup
    const siblingDir = path.join(tmpDir, 'sibling-data');
    const storeOwner = new FileWorkerStore(siblingDir, 'workers.json', { coalesceMs: 0 });
    const storeWatcher = new FileWorkerStore(siblingDir, 'workers.json', { coalesceMs: 0 });
    const ownerMgr = new WorkerManager(new ScriptedNodeAdapter(), {
      store: storeOwner,
      serverPid: 80001,
    });
    const watcherMgr = new WorkerManager(new ScriptedNodeAdapter(), {
      store: storeWatcher,
      serverPid: 80002,
      isOwnerServerAlive: (pid) => pid === 80001,
    });
    try {
      const remoteW = await ownerMgr.spawnSubagent({
        name: 'remote-sleeper',
        cwd: repoAlpha,
        prompt: 'SLEEP_FOREVER',
      });
      await ownerMgr.flushPersistence();
      await watcherMgr.loadPersistedWorkers();

      // Stop owner worker after 180ms while watcher waits up to 2s via waitForSubagents
      const stopTimer = setTimeout(() => {
        void ownerMgr.stopSubagent(remoteW.worker_id).then(() => ownerMgr.flushPersistence());
      }, 180);
      try {
        const t0 = Date.now();
        const waitRes = await watcherMgr.waitForSubagents({
          worker_ids: [remoteW.worker_id],
          mode: 'all',
          wait_seconds: 3,
        });
        const elapsed = Date.now() - t0;
        assert.equal(waitRes.timed_out, false);
        assert.deepEqual(waitRes.completed_ids, [remoteW.worker_id]);
        assert.deepEqual(waitRes.running_ids, []);
        assert.ok(elapsed >= 120, `Expected real wait until sibling finished, woke early in ${elapsed}ms`);

        // NEW-P2-3: reconciled remote worker also synced terminal recent_activity & recent_logs from disk
        const reconciledDetail = await watcherMgr.getSubagentResult({
          worker_id: remoteW.worker_id,
          include_activity: true,
          include_raw_logs: true,
        });
        assert.equal(reconciledDetail.status, 'stopped');
        assert.ok(
          (reconciledDetail.activity?.length ?? 0) > 0,
          'Expected watcher window to sync recent_activity when sibling worker terminates',
        );
        assert.ok(
          reconciledDetail.activity?.some((e) => e.label.includes('Stopping process tree')),
          'Expected terminal Stopping activity event to be synced from sibling window',
        );
        assert.ok(
          reconciledDetail.raw_logs?.some((l) =>
            l.text.includes('Stop requested; terminating worker process tree'),
          ),
          'Expected terminal raw log line to be synced from sibling window',
        );
      } finally {
        clearTimeout(stopTimer);
      }
    } finally {
      await ownerMgr.shutdownAll();
      await watcherMgr.shutdownAll();
    }
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await manager.shutdownAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v0.8.2 NEW-P2-2: FileWorkerStore redacts last_tool_summary and name, and persisted live_step_count survives restart', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-v082-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const store = new FileWorkerStore(dataDir, 'workers.json', { coalesceMs: 0 });

  try {
    await store.save([
      {
        worker_id: 'wrk_v082_1',
        backend: 'agy',
        name: 'auditor sk-proj-secret1234567890abcd',
        chat_id: '9ad71c88b3fd',
        chat_name: 'Audit',
        model: 'gemini-4-carbon-high',
        effort: null,
        permission_mode: 'read-only',
        cwd: tmpDir,
        status: 'completed',
        phase: 'completed',
        phase_started_at: '2026-12-12T10:00:00.000Z',
        last_tool_summary: 'run_command: curl -H "Authorization: Bearer super_secret_token_999" https://x.test',
        started_at: '2026-12-12T09:50:00.000Z',
        updated_at: '2026-12-12T10:00:00.000Z',
        finished_at: '2026-12-12T10:00:00.000Z',
        elapsed_ms: 600000,
        current_action: 'Completed',
        exit_code: 0,
        signal: null,
        conversation_id: 'conv-v082',
        turn_count: 1,
        step_count: null,
        live_step_count: 52,
        command_preview: 'agy',
        denied_actions: [],
        error: null,
        final_response: 'Done',
        turns: [],
        usage: null,
        total_log_lines: 10,
        dropped_log_lines: 0,
        recent_logs: [],
        recent_activity: [
          { seq: 99, ts: '2026-12-12T10:00:00.000Z', kind: 'result', state: 'done', label: 'Completed', turn: 1 },
        ],
      },
    ]);

    const rawDisk = await fs.readFile(store.filePath, 'utf8');
    assert.ok(!rawDisk.includes('sk-proj-secret1234567890abcd'), 'name secret must be redacted on disk');
    assert.ok(!rawDisk.includes('super_secret_token_999'), 'last_tool_summary secret must be redacted on disk');
    assert.ok(rawDisk.includes('[REDACTED_API_KEY]'));
    assert.ok(rawDisk.includes('[REDACTED]'));

    const mgr = new WorkerManager(new ScriptedNodeAdapter(), { store });
    try {
      await mgr.loadPersistedWorkers();
      const list = mgr.listSubagents();
      assert.equal(list.workers.length, 1);
      assert.equal(list.workers[0]?.live_step_count, 52, 'Persisted live_step_count (52) must survive restart without shrinking to recent_activity tail');
    } finally {
      await mgr.shutdownAll();
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
