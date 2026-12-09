import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import {
  AgyBackendAdapter,
  buildAgyArgs,
  buildProcessInvocation,
  buildSessionSettingsPayload,
  formatStreamJsonPrompt,
  parseAgyModelsOutput,
} from '../src/backend/agy-adapter.js';

test('buildAgyArgs maps read-only and workspace-write to verified agy flags with --sandbox on both', () => {
  const roArgs = buildAgyArgs({
    permissionMode: 'read-only',
    settingsPath: '/tmp/ro.json',
    model: 'gemini-4-neon-high',
    effort: 'high',
  });
  assert.deepEqual(roArgs, [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--mode',
    'plan',
    '--sandbox',
    '--settings',
    '/tmp/ro.json',
    '--model',
    'gemini-4-neon-high',
    '--effort',
    'high',
  ]);

  const rwArgs = buildAgyArgs({
    permissionMode: 'workspace-write',
    settingsPath: '/tmp/rw.json',
    model: 'claude-sonnet-5-5-medium',
    conversationId: '62a3b8e6-515e-4d72-bd7b-681c2f0717b1',
  });
  assert.deepEqual(rwArgs, [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--conversation',
    '62a3b8e6-515e-4d72-bd7b-681c2f0717b1',
    '--mode',
    'accept-edits',
    '--sandbox',
    '--settings',
    '/tmp/rw.json',
    '--model',
    'claude-sonnet-5-5-medium',
  ]);
});

test('buildSessionSettingsPayload enforces official agy deny actions for read-only and anti-recursion for workspace-write', () => {
  const ro = buildSessionSettingsPayload('read-only') as {
    toolPermission: string;
    permissions: { deny: string[] };
  };
  assert.equal(ro.toolPermission, 'request-review');
  assert.deepEqual(ro.permissions.deny, [
    'write_file(*)',
    'command(*)',
    'unsandboxed(*)',
    'mcp(*)',
  ]);

  const rw = buildSessionSettingsPayload('workspace-write') as {
    permissions: { deny: string[] };
  };
  assert.ok(rw.permissions.deny.includes('unsandboxed(*)'));
  assert.ok(rw.permissions.deny.includes('mcp(subagent-hub_subagent-hub/*)'));
  assert.ok(rw.permissions.deny.includes('mcp(subagent-hub/*)'));
});

test('buildProcessInvocation handles macOS direct binary, Windows .exe, and Windows .cmd via safe env vars without %% corruption', () => {
  const args = buildAgyArgs({
    permissionMode: 'read-only',
    settingsPath: 'C:\\Users\\R&D!100%\\AppData\\Local\\Temp\\ro.json',
    model: 'gemini-4-carbon-low',
  });

  // macOS direct binary: shell: false
  const macInv = buildProcessInvocation(
    { binPath: '/Users/alice/.local/bin/agy', isWindowsCmdWrapper: false },
    args,
    'darwin',
    {},
  );
  assert.equal(macInv.command, '/Users/alice/.local/bin/agy');
  assert.deepEqual(macInv.args, args);
  assert.equal(macInv.shell, false);
  assert.equal(macInv.windowsVerbatimArguments, false);

  // Windows .exe binary: shell: false
  const winExeInv = buildProcessInvocation(
    { binPath: 'C:\\Program Files\\Agy\\agy.exe', isWindowsCmdWrapper: false },
    args,
    'win32',
    { ComSpec: 'C:\\Windows\\System32\\cmd.exe' },
  );
  assert.equal(winExeInv.command, 'C:\\Program Files\\Agy\\agy.exe');
  assert.equal(winExeInv.shell, false);
  assert.equal(winExeInv.windowsVerbatimArguments, false);

  // Windows .cmd wrapper with &, !, %, %USERNAME%, and spaces passes paths via env vars (no `%%` bug!)
  const winCmdInv = buildProcessInvocation(
    {
      binPath: 'C:\\Users\\R&D!100%\\%USERNAME%\\AppData\\Roaming\\npm\\agy.cmd',
      isWindowsCmdWrapper: true,
    },
    args,
    'win32',
    { ComSpec: 'cmd.exe', SystemRoot: 'C:\\Windows' }, // relative ComSpec must fall back to System32\cmd.exe!
  );
  assert.equal(winCmdInv.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(winCmdInv.shell, false);
  assert.equal(winCmdInv.windowsVerbatimArguments, true);
  assert.equal(winCmdInv.args[0], '/d');
  assert.equal(winCmdInv.args[1], '/s');
  assert.equal(winCmdInv.args[2], '/c');
  assert.ok(winCmdInv.args[3]?.includes('"%__SUBAGENT_HUB_BIN%"'));
  assert.ok(winCmdInv.args[3]?.includes('"%__SUBAGENT_HUB_SETTINGS%"'));
  assert.ok(!winCmdInv.args[3]?.includes('%%'));
  assert.equal(
    winCmdInv.extraEnv?.__SUBAGENT_HUB_BIN,
    'C:\\Users\\R&D!100%\\%USERNAME%\\AppData\\Roaming\\npm\\agy.cmd',
  );
  assert.equal(
    winCmdInv.extraEnv?.__SUBAGENT_HUB_SETTINGS,
    'C:\\Users\\R&D!100%\\AppData\\Local\\Temp\\ro.json',
  );
});

test('Windows .cmd invocation still rejects command injection metacharacters in CLI args and embedded quotes in paths', () => {
  assert.throws(() =>
    buildAgyArgs({
      permissionMode: 'read-only',
      model: 'gemini-4 & calc.exe',
    }),
  );

  assert.throws(() =>
    buildAgyArgs({
      permissionMode: 'read-only',
      conversationId: 'conv-1 | whoami',
    }),
  );

  assert.throws(() =>
    buildProcessInvocation(
      { binPath: 'C:\\npm\\agy.cmd', isWindowsCmdWrapper: true },
      ['--model', 'bad&arg'],
      'win32',
      {},
    ),
  );

  assert.throws(() =>
    buildProcessInvocation(
      { binPath: 'C:\\npm\\agy.cmd', isWindowsCmdWrapper: true },
      ['--settings', 'C:\\tmp\\"injected".json'],
      'win32',
      {},
    ),
  );
});

test('formatStreamJsonPrompt encodes multiline Chinese and shell chars safely as UTF-8 NDJSON', () => {
  const prompt = '请审计 diff：\n包含 "引号"、\'单引号\'、&& | > %PATH% $(whoami)';
  const buf = formatStreamJsonPrompt(prompt);
  const str = buf.toString('utf8');
  assert.ok(str.endsWith('\n'));
  const parsed = JSON.parse(str.trim()) as {
    event: string;
    message: { content: string };
  };
  assert.equal(parsed.event, 'user');
  assert.equal(parsed.message.content, prompt);
});

test('parseAgyModelsOutput handles both TTY spinner/space rows and non-TTY tab-separated rows', () => {
  const ttyRaw = [
    '\r\x1b[36m⠋ Fetching available models...\x1b[0m\r\x1b[36m⠦ Fetching available models...\x1b[0m\rgemini-4-neon-high             Gemini 4 Neon (High)',
    'gemini-4-carbon-low            Gemini 4 Carbon (Low)',
    'claude-opus-5-5-high           Claude Opus 5.5 (High)',
    'gemini-4-neon-high             Gemini 4 Neon (High)',
    '',
  ].join('\n');

  assert.deepEqual(parseAgyModelsOutput(ttyRaw), [
    { id: 'gemini-4-neon-high', display_name: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-carbon-low', display_name: 'Gemini 4 Carbon (Low)' },
    { id: 'claude-opus-5-5-high', display_name: 'Claude Opus 5.5 (High)' },
  ]);

  const pipeRaw = [
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
    'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
  ].join('\n');

  assert.deepEqual(parseAgyModelsOutput(pipeRaw), [
    { id: 'gemini-4-neon-high', display_name: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-carbon-low', display_name: 'Gemini 4 Carbon (Low)' },
    { id: 'claude-sonnet-5-5-high', display_name: 'Claude Sonnet 5.5 (High)' },
  ]);
});

test('AgyBackendAdapter delivers UTF-8 prompt via stdin, closes stdin with EOF, injects anti-recursion env, uses private 0600 settings file, and cleans up', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-adapter-test-'));
  const runtimeDir = path.join(tmpDir, 'runtime');
  const fakeScript = path.join(tmpDir, 'fake-agy.mjs');

  await fs.writeFile(
    fakeScript,
    [
      "import fs from 'node:fs';",
      "const settingsIdx = process.argv.indexOf('--settings');",
      'const settingsPath = settingsIdx >= 0 ? process.argv[settingsIdx + 1] : null;',
      'const settingsJson = settingsPath ? JSON.parse(fs.readFileSync(settingsPath, "utf8")) : null;',
      'const settingsMode = settingsPath ? (fs.statSync(settingsPath).mode & 0o777) : null;',
      'let input = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (c) => { input += c; });',
      'process.stdin.on("end", () => {',
      '  const msg = JSON.parse(input.trim());',
      '  process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: JSON.stringify({ prompt: msg.message.content, settingsPath, settingsJson, settingsMode, childFlag: process.env.SUBAGENT_HUB_CHILD, depth: process.env.SUBAGENT_HUB_DEPTH, maxPerm: process.env.SUBAGENT_HUB_MAX_PERMISSION }) } }) + "\\n");',
      '  process.exit(0);',
      '});',
    ].join('\n'),
    'utf8',
  );

  try {
    const adapter = new AgyBackendAdapter({
      runtimeDir,
      pathResolverDeps: {
        env: { AGY_BIN: process.execPath },
        isFile: (p) => p === process.execPath,
      },
      spawnFn: ((command: string, args: readonly string[], options: Parameters<typeof spawn>[2]) =>
        spawn(command, [fakeScript, ...args], options)) as typeof spawn,
    });

    const chinesePrompt = '中文测试 Prompt "quotes" && echo hi';
    const handle = await adapter.spawn({
      workerId: 'wrk_test_eof',
      name: 'eof-checker',
      permissionMode: 'read-only',
      cwd: tmpDir,
      prompt: chinesePrompt,
    });

    let stdout = '';
    handle.child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      handle.child.once('error', reject);
      handle.child.once('close', (code) => resolve(code));
    });

    assert.equal(exitCode, 0);
    const event = JSON.parse(stdout.trim()) as {
      event: string;
      result: { response: string };
    };
    const echoed = JSON.parse(event.result.response) as {
      prompt: string;
      settingsPath: string;
      settingsJson: { toolPermission: string; permissions: { deny: string[] } };
      settingsMode: number;
      childFlag: string;
      depth: string;
      maxPerm: string;
    };

    assert.equal(echoed.prompt, chinesePrompt);
    assert.equal(echoed.childFlag, '1');
    assert.equal(echoed.depth, '1');
    assert.equal(echoed.maxPerm, 'read-only');
    assert.ok(echoed.settingsPath.startsWith(path.join(runtimeDir, 'sessions')));
    assert.equal(echoed.settingsJson.toolPermission, 'request-review');
    assert.deepEqual(echoed.settingsJson.permissions.deny, [
      'write_file(*)',
      'command(*)',
      'unsandboxed(*)',
      'mcp(*)',
    ]);
    if (process.platform !== 'win32') {
      assert.equal(echoed.settingsMode, 0o600);
    }

    await handle.cleanup();
    await assert.rejects(() => fs.access(echoed.settingsPath));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('AgyBackendAdapter.cleanupStaleSessionFiles prunes stale crashed session files while preserving recent ones', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-stale-sess-'));
  const sessionsDir = path.join(tmpDir, 'sessions');
  await fs.mkdir(sessionsDir, { recursive: true });

  const oldFile = path.join(sessionsDir, 'subagent-hub-ro-wrk_old-abcdef123456.json');
  const freshFile = path.join(sessionsDir, 'subagent-hub-rw-wrk_new-abcdef123456.json');
  const unrelatedFile = path.join(sessionsDir, 'other.json');
  await fs.writeFile(oldFile, '{}', 'utf8');
  await fs.writeFile(freshFile, '{}', 'utf8');
  await fs.writeFile(unrelatedFile, '{}', 'utf8');

  const past = new Date(Date.now() - 24 * 3600_000);
  await fs.utimes(oldFile, past, past);

  try {
    const adapter = new AgyBackendAdapter({ runtimeDir: tmpDir });
    const removed = await adapter.cleanupStaleSessionFiles(3600_000);
    assert.equal(removed, 1);
    await assert.rejects(() => fs.access(oldFile));
    await fs.access(freshFile);
    await fs.access(unrelatedFile);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('AgyBackendAdapter.listModels caches within TTL, refreshes on refresh=true, and terminates on timeout (P2-5)', async () => {
  let spawnCalls = 0;
  let shouldHang = false;

  const adapter = new AgyBackendAdapter({
    modelsCacheTtlMs: 60_000,
    modelsTimeoutMs: 120,
    pathResolverDeps: {
      env: { AGY_BIN: process.execPath },
      isFile: (p) => p === process.execPath,
    },
    spawnFn: ((command: string, _args: readonly string[], options: Parameters<typeof spawn>[2]) => {
      spawnCalls += 1;
      const code = shouldHang
        ? 'setInterval(() => {}, 1000);'
        : `console.log("model-v${spawnCalls}\\tModel Version ${spawnCalls}");`;
      return spawn(command, ['-e', code], options);
    }) as typeof spawn,
  });

  const m1 = await adapter.listModels();
  assert.equal(spawnCalls, 1);
  assert.equal(m1[0]?.id, 'model-v1');

  // Cached hit does NOT spawn agy again
  const m2 = await adapter.listModels();
  assert.equal(spawnCalls, 1);
  assert.equal(m2[0]?.id, 'model-v1');

  // refresh=true bypasses cache
  const m3 = await adapter.listModels({ refresh: true });
  assert.equal(spawnCalls, 2);
  assert.equal(m3[0]?.id, 'model-v2');

  // Timeout rejects cleanly and kills hung process
  shouldHang = true;
  await assert.rejects(() => adapter.listModels({ refresh: true }), /timed out/i);
});

test(
  'Windows real cmd.exe /d /s /c executes .cmd wrapper inside path with spaces, &, !, and % via env vars',
  { skip: process.platform !== 'win32' },
  async () => {
    const baseTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-win-cmd-'));
    const specialDir = path.join(baseTmp, 'R&D !100% dir');
    await fs.mkdir(specialDir, { recursive: true });
    const cmdFile = path.join(specialDir, 'fake-agy.cmd');
    const settingsFile = path.join(specialDir, 'subagent-hub-ro-test.json');
    await fs.writeFile(settingsFile, '{"ok":true}', 'utf8');
    await fs.writeFile(cmdFile, '@echo off\r\necho ARGS:%*\r\nexit /b 0\r\n', 'utf8');

    try {
      const inv = buildProcessInvocation(
        { binPath: cmdFile, isWindowsCmdWrapper: true },
        ['--settings', settingsFile, '--model', 'gemini-4-carbon-low'],
        'win32',
        process.env,
      );
      const child = spawn(inv.command, inv.args, {
        env: { ...process.env, ...inv.extraEnv },
        shell: inv.shell,
        windowsVerbatimArguments: inv.windowsVerbatimArguments,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (c: string) => {
        out += c;
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      assert.equal(code, 0);
      assert.ok(out.includes('subagent-hub-ro-test.json'));
      assert.ok(out.includes('gemini-4-carbon-low'));
    } finally {
      await fs.rm(baseTmp, { recursive: true, force: true });
    }
  },
);
