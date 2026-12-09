import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isLikelyOwnerServerProcess,
  isLikelySubagentProcess,
  terminateProcessTree,
} from '../src/process-tree.js';

test('Windows process tree termination calls System32\\taskkill.exe /PID <pid> /T /F', async () => {
  const taskkillCalls: Array<{ pid: number; exe: string }> = [];
  const killCalls: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  const result = await terminateProcessTree(4321, {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    runTaskkill: async (pid, exe) => {
      taskkillCalls.push({ pid, exe });
      return 0;
    },
    killProcess: (pid, signal) => {
      killCalls.push({ pid, signal });
    },
  });

  assert.deepEqual(taskkillCalls, [{ pid: 4321, exe: 'C:\\Windows\\System32\\taskkill.exe' }]);
  assert.deepEqual(killCalls, []);
  assert.equal(result.method, 'windows-taskkill');
});

test('Windows process tree termination falls back to SIGKILL if taskkill fails', async () => {
  const killCalls: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  const result = await terminateProcessTree(9876, {
    platform: 'win32',
    runTaskkill: async () => 1,
    killProcess: (pid, signal) => {
      killCalls.push({ pid, signal });
    },
  });

  assert.equal(result.method, 'windows-fallback-kill');
  assert.deepEqual(killCalls, [{ pid: 9876, signal: 'SIGKILL' }]);
});

test('macOS/POSIX process tree sends SIGTERM to -pid and avoids SIGKILL when entire process group exits promptly', async () => {
  const signals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];
  let groupAlive = true;

  const result = await terminateProcessTree(5555, {
    platform: 'darwin',
    escalationMs: 120,
    killProcess: (pid, signal) => {
      signals.push({ pid, signal });
      if (pid === -5555 && signal === 'SIGTERM') {
        groupAlive = false;
      }
      if (signal === 0 && !groupAlive) {
        const err = new Error('ESRCH') as NodeJS.ErrnoException;
        err.code = 'ESRCH';
        throw err;
      }
    },
  });

  assert.equal(result.method, 'posix-pgid');
  assert.equal(result.escalatedToSigkill, false);
  assert.equal(signals[0]?.pid, -5555);
  assert.equal(signals[0]?.signal, 'SIGTERM');
  assert.ok(signals.some((s) => s.pid === -5555 && s.signal === 0));
  assert.ok(!signals.some((s) => s.signal === 'SIGKILL'));
});

test('macOS/POSIX process tree still escalates to SIGKILL on -pid when leader exited but grandchildren keep process group alive', async () => {
  const signals: Array<{ pid: number; signal?: NodeJS.Signals | number }> = [];

  // Even when leader isAlive() === false, kill(-7777, 0) still succeeds because grandchildren live in PGID 7777!
  const result = await terminateProcessTree(7777, {
    platform: 'darwin',
    escalationMs: 40,
    isAlive: () => false,
    killProcess: (pid, signal) => {
      signals.push({ pid, signal });
    },
  });

  assert.equal(result.method, 'posix-pgid');
  assert.equal(result.escalatedToSigkill, true);
  assert.equal(signals[0]?.pid, -7777);
  assert.equal(signals[0]?.signal, 'SIGTERM');
  const sigkillCall = signals.find((s) => s.signal === 'SIGKILL');
  assert.ok(sigkillCall);
  assert.equal(sigkillCall.pid, -7777);
});

test('isLikelySubagentProcess requires subagent-hub command markers and rejects bare cmd.exe / interactive agy (P0-1)', () => {
  const aliveKill = () => true;

  // Unrelated Windows cmd.exe (PID reuse!) must be rejected
  assert.equal(
    isLikelySubagentProcess(9991, {
      platform: 'win32',
      killProcess: aliveKill,
      inspectCommandLine: () => 'cmd.exe C:\\Windows\\System32\\cmd.exe /k npm run dev',
    }),
    false,
  );

  // Unrelated interactive agy terminal must be rejected
  assert.equal(
    isLikelySubagentProcess(9992, {
      platform: 'darwin',
      killProcess: aliveKill,
      inspectCommandLine: () => '/Users/alice/.local/bin/agy',
    }),
    false,
  );

  // Subagent-hub Windows .cmd wrapper carrying %__SUBAGENT_HUB_BIN% must match
  assert.equal(
    isLikelySubagentProcess(9993, {
      platform: 'win32',
      killProcess: aliveKill,
      inspectCommandLine: () =>
        'cmd.exe /d /s /c ""%__SUBAGENT_HUB_BIN%" --input-format stream-json --output-format stream-json --settings "%__SUBAGENT_HUB_SETTINGS%""',
    }),
    true,
  );

  // Subagent-hub POSIX worker with subagent-hub-ro- settings must match
  assert.equal(
    isLikelySubagentProcess(9994, {
      platform: 'darwin',
      killProcess: aliveKill,
      inspectCommandLine: () =>
        '/Users/alice/.local/bin/agy --settings /data/sessions/subagent-hub-ro-wrk_123-abcdef.json',
    }),
    true,
  );
});

test('isLikelyOwnerServerProcess distinguishes live sibling MCP servers from dead/self PIDs', () => {
  const aliveKill = () => true;
  const deadKill = () => {
    const err = new Error('ESRCH') as NodeJS.ErrnoException;
    err.code = 'ESRCH';
    throw err;
  };

  assert.equal(isLikelyOwnerServerProcess(100, { selfPid: 100, killProcess: aliveKill }), false);
  assert.equal(isLikelyOwnerServerProcess(200, { selfPid: 100, killProcess: deadKill }), false);
  assert.equal(
    isLikelyOwnerServerProcess(200, {
      selfPid: 100,
      killProcess: aliveKill,
      inspectCommandLine: () => 'node /plugins/subagent-hub/dist/server.mjs --data-dir=/data',
    }),
    true,
  );
  assert.equal(
    isLikelyOwnerServerProcess(201, {
      selfPid: 100,
      killProcess: aliveKill,
      inspectCommandLine: () => '/usr/bin/python3 unrelated.py',
    }),
    false,
  );
  // Unrelated Node.js process reusing an old PID must NOT be mistaken for a sibling subagent-hub server (P1-1)
  assert.equal(
    isLikelyOwnerServerProcess(202, {
      selfPid: 100,
      killProcess: aliveKill,
      inspectCommandLine: () => 'node /project/node_modules/.bin/vite --port 5173',
    }),
    false,
  );
});
