import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { getWindowsSystem32Exe } from './path-resolver.js';

export interface ProcessTreeTerminationOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  escalationMs?: number;
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => boolean | void;
  runTaskkill?: (pid: number, taskkillPath: string) => Promise<number | null>;
  isAlive?: () => boolean;
}

export interface ProcessTreeTerminationResult {
  method: 'windows-taskkill' | 'windows-fallback-kill' | 'posix-pgid' | 'already-exited';
  escalatedToSigkill: boolean;
}

function defaultRunTaskkill(pid: number, taskkillPath: string): Promise<number | null> {
  return new Promise((resolve) => {
    const killer = spawn(taskkillPath, ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      shell: false,
    });
    killer.once('error', () => resolve(null));
    killer.once('close', (code) => resolve(code));
  });
}

function safeKill(
  killFn: (pid: number, signal?: NodeJS.Signals | number) => boolean | void,
  pid: number,
  signal: NodeJS.Signals | number,
): boolean {
  try {
    killFn(pid, signal);
    return true;
  } catch {
    return false;
  }
}

function probeTargetAlive(
  killFn: (pid: number, signal?: NodeJS.Signals | number) => boolean | void,
  targetPid: number,
): boolean {
  try {
    killFn(targetPid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === 'EPERM';
  }
}

export async function terminateProcessTree(
  pid: number | undefined,
  options: ProcessTreeTerminationOptions = {},
): Promise<ProcessTreeTerminationResult> {
  if (!pid || pid <= 0) {
    return { method: 'already-exited', escalatedToSigkill: false };
  }

  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const escalationMs = options.escalationMs ?? 3000;
  const killFn = options.killProcess ?? ((p, s) => process.kill(p, s));
  const runTaskkill = options.runTaskkill ?? defaultRunTaskkill;

  if (platform === 'win32') {
    if (options.isAlive && !options.isAlive()) {
      return { method: 'already-exited', escalatedToSigkill: false };
    }
    const taskkillPath = getWindowsSystem32Exe('taskkill.exe', env);
    const exitCode = await runTaskkill(pid, taskkillPath);
    if (exitCode === 0) {
      return { method: 'windows-taskkill', escalatedToSigkill: true };
    }
    // Fallback if taskkill was unavailable or failed while process is still alive.
    safeKill(killFn, pid, 'SIGKILL');
    return { method: 'windows-fallback-kill', escalatedToSigkill: true };
  }

  // POSIX (macOS / Linux): child was spawned with detached: true so -pid targets its entire process group.
  // Probe -pid rather than short-circuiting on leader exitCode so surviving grandchildren still receive SIGKILL.
  const signaledGroup = safeKill(killFn, -pid, 'SIGTERM');
  let probeTarget = -pid;
  if (!signaledGroup) {
    const signaledLeader = safeKill(killFn, pid, 'SIGTERM');
    if (!signaledLeader) {
      return { method: 'already-exited', escalatedToSigkill: false };
    }
    probeTarget = pid;
  }

  const deadline = Date.now() + escalationMs;
  const pollIntervalMs = Math.min(100, Math.max(10, Math.floor(escalationMs / 10)));

  while (Date.now() < deadline) {
    if (!probeTargetAlive(killFn, probeTarget)) {
      return { method: 'posix-pgid', escalatedToSigkill: false };
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  if (probeTargetAlive(killFn, probeTarget)) {
    const killed = safeKill(killFn, probeTarget, 'SIGKILL');
    if (!killed && probeTarget !== pid) {
      safeKill(killFn, pid, 'SIGKILL');
    }
    return { method: 'posix-pgid', escalatedToSigkill: true };
  }

  return { method: 'posix-pgid', escalatedToSigkill: false };
}

export interface ProcessInspectOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  killProcess?: (pid: number, signal?: NodeJS.Signals | number) => boolean | void;
  inspectCommandLine?: (pid: number, platform: NodeJS.Platform, env: NodeJS.ProcessEnv) => string | null;
}

export function isProcessAlive(
  pid: number,
  killProcess: (pid: number, signal?: NodeJS.Signals | number) => boolean | void = (p, s) =>
    process.kill(p, s),
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  return probeTargetAlive(killProcess, pid);
}

function defaultInspectCommandLine(
  pid: number,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): string | null {
  try {
    if (platform === 'win32') {
      const powershellPath = getWindowsSystem32Exe(
        'WindowsPowerShell\\v1.0\\powershell.exe',
        env,
      );
      const res = spawnSync(
        powershellPath,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p -and $p.CommandLine) { Write-Output $p.CommandLine }`,
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          shell: false,
          timeout: 3000,
        },
      );
      if (res.status === 0 && res.stdout && res.stdout.trim()) {
        return res.stdout.trim();
      }
      return null;
    }

    const res = spawnSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      windowsHide: true,
      shell: false,
      timeout: 3000,
    });
    if (res.status !== 0 || !res.stdout) {
      return null;
    }
    return res.stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Safely checks whether a persisted PID still appears to be a subagent-hub spawned `agy` worker
 * process before terminating it on MCP server restart. Requires subagent-hub command-line markers
 * so OS PID reuse (including unrelated cmd.exe shells or interactive agy terminals) is never killed.
 */
export function isLikelySubagentProcess(
  pid: number,
  options: ProcessInspectOptions = {},
): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const killFn = options.killProcess ?? ((p, s) => process.kill(p, s));
  if (!probeTargetAlive(killFn, pid)) {
    return false;
  }

  const inspect = options.inspectCommandLine ?? defaultInspectCommandLine;
  const cmdLine = inspect(pid, platform, env);
  if (!cmdLine) {
    return false;
  }

  // Match unique markers emitted by AgyBackendAdapter on both direct binaries and Windows .cmd wrappers.
  return /(?:subagent-hub-(?:ro|rw)-|__SUBAGENT_HUB_BIN|\b(?:agy|jetski)(?:\.exe|\.cmd)?\b[\s\S]*--output-format\s+stream-json)/i.test(
    cmdLine,
  );
}

/**
 * Checks whether a sibling Antigravity MCP server process (`owner_pid`) is still alive
 * so another window opening later does not kill or overwrite its running workers.
 */
export function isLikelyOwnerServerProcess(
  ownerPid: number,
  options: ProcessInspectOptions & { selfPid?: number } = {},
): boolean {
  const selfPid = options.selfPid ?? process.pid;
  if (!Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid === selfPid) {
    return false;
  }
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const killFn = options.killProcess ?? ((p, s) => process.kill(p, s));
  if (!probeTargetAlive(killFn, ownerPid)) {
    return false;
  }

  const inspect = options.inspectCommandLine ?? defaultInspectCommandLine;
  const cmdLine = inspect(ownerPid, platform, env);
  if (!cmdLine) {
    // If the OS reports the PID exists (process.kill(pid, 0) succeeded) but command-line
    // inspection failed transiently, err on the side of NOT killing a potentially active sibling.
    return true;
  }
  // Require subagent-hub / server.mjs marker so unrelated Node.js processes reusing an old PID
  // (e.g. Vite, TS Server, other MCP servers) are never mistaken for a live sibling server.
  return /(?:subagent-hub|server\.mjs)/i.test(cmdLine);
}

export function isChildProcessAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null && !child.killed;
}
