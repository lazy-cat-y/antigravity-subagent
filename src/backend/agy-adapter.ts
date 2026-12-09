import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import {
  buildAugmentedEnv,
  getEnvCaseInsensitive,
  getWindowsSystem32Exe,
  resolveAgyBinary,
  type PathResolverDeps,
  type ResolvedBinary,
} from '../path-resolver.js';
import { isChildProcessAlive, terminateProcessTree } from '../process-tree.js';
import type { EffortLevel, ModelInfo, PermissionMode } from '../types.js';
import type {
  BackendAdapter,
  BackendProcessHandle,
  BackendSpawnRequest,
  ListModelsOptions,
} from './types.js';

export const DEFAULT_MODELS_CACHE_TTL_MS = 180_000; // 3 minutes

export const ALLOWED_EFFORTS: readonly EffortLevel[] = [
  'none',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const SAFE_CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CMD_UNSAFE_ARG_RE = /[&|<>^%!"\r\n\0]/;
const CMD_UNSAFE_PATH_RE = /["\r\n\0]/;

// Strips ANSI CSI & OSC escape sequences cleanly before parsing `agy models`.
const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\x1B(?:\][^\x07\x1B]*(?:\x07|\x1B\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g;

export interface ProcessInvocation {
  command: string;
  args: string[];
  shell: boolean;
  windowsVerbatimArguments: boolean;
  extraEnv?: Record<string, string>;
  preview: string;
}

export interface AgyAdapterOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  runtimeDir?: string;
  pathResolverDeps?: PathResolverDeps;
  spawnFn?: typeof spawn;
  modelsTimeoutMs?: number;
  modelsCacheTtlMs?: number;
}

export function validateModelId(model: string): string {
  const trimmed = model.trim();
  if (!trimmed || !SAFE_MODEL_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid model identifier "${model}". Call list_available_models to obtain a valid agy model ID.`,
    );
  }
  return trimmed;
}

export function validateEffort(effort: string): EffortLevel {
  if (!ALLOWED_EFFORTS.includes(effort as EffortLevel)) {
    throw new Error(
      `Invalid effort "${effort}". Supported values: ${ALLOWED_EFFORTS.join(', ')}.`,
    );
  }
  return effort as EffortLevel;
}

export function validateConversationId(conversationId: string): string {
  const trimmed = conversationId.trim();
  if (!trimmed || !SAFE_CONVERSATION_ID_RE.test(trimmed)) {
    throw new Error(
      `Invalid conversation_id "${conversationId}". Expected an agy conversation ID containing only letters, digits, ".", "_", or "-".`,
    );
  }
  return trimmed;
}

export function buildSessionSettingsPayload(permissionMode: PermissionMode): Record<string, unknown> {
  if (permissionMode === 'read-only') {
    return {
      toolPermission: 'request-review',
      permissions: {
        deny: [
          'write_file(*)',
          'command(*)',
          'unsandboxed(*)',
          'mcp(*)',
        ],
      },
    };
  }

  // Even in workspace-write mode, enforce OS sandbox and block recursive self-calls to subagent-hub.
  return {
    permissions: {
      deny: [
        'unsandboxed(*)',
        'mcp(subagent-hub_subagent-hub/*)',
        'mcp(subagent-hub/*)',
      ],
    },
  };
}

export function buildAgyArgs(params: {
  model?: string;
  effort?: EffortLevel;
  permissionMode: PermissionMode;
  settingsPath?: string;
  /** @deprecated Alias kept for backward compatibility in callers/tests */
  readOnlySettingsPath?: string;
  conversationId?: string;
}): string[] {
  const args: string[] = [
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
  ];

  if (params.conversationId) {
    args.push('--conversation', validateConversationId(params.conversationId));
  }

  const effectiveSettingsPath = params.settingsPath ?? params.readOnlySettingsPath;

  if (params.permissionMode === 'workspace-write') {
    args.push('--mode', 'accept-edits', '--sandbox');
  } else {
    args.push('--mode', 'plan', '--sandbox');
  }

  if (effectiveSettingsPath) {
    args.push('--settings', effectiveSettingsPath);
  }

  if (params.model) {
    args.push('--model', validateModelId(params.model));
  }

  if (params.effort) {
    args.push('--effort', validateEffort(params.effort));
  }

  return args;
}

function assertSafeWindowsPath(filePath: string): void {
  if (CMD_UNSAFE_PATH_RE.test(filePath)) {
    throw new Error(`Refusing to pass unsafe Windows cmd file path: ${JSON.stringify(filePath)}`);
  }
}

function resolveWindowsComSpec(env: NodeJS.ProcessEnv): string {
  const raw = getEnvCaseInsensitive(env, 'ComSpec')?.trim();
  if (raw && path.win32.isAbsolute(raw)) {
    return raw;
  }
  return getWindowsSystem32Exe('cmd.exe', env);
}

function quoteFlagOrValueForCmdExe(token: string): string {
  if (CMD_UNSAFE_ARG_RE.test(token)) {
    throw new Error(`Refusing to pass unsafe Windows cmd argument: ${JSON.stringify(token)}`);
  }
  if (/[\s()]/.test(token)) {
    return `"${token}"`;
  }
  return token;
}

export function buildProcessInvocation(
  resolved: Pick<ResolvedBinary, 'binPath' | 'isWindowsCmdWrapper'>,
  args: string[],
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ProcessInvocation {
  const safePreviewArgs = args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
  const preview = `${path.basename(resolved.binPath)} ${safePreviewArgs} < [utf8 stdin stream-json]`.trim();

  if (platform === 'win32' && resolved.isWindowsCmdWrapper) {
    // Node >= 20.12.2 blocks spawning .cmd/.bat with shell: false (CVE-2024-27980).
    // Invoke System32\cmd.exe directly with /d /s /c and pass verified local paths via
    // private environment variables (%__SUBAGENT_HUB_BIN% / %__SUBAGENT_HUB_SETTINGS%):
    // - Without /v:on, cmd.exe performs a single non-recursive %VAR% expansion inside quotes,
    //   preserving literal `%`, `!`, `&`, spaces, and parentheses verbatim (unlike `%%` which
    //   only folds inside batch files and breaks paths containing `%` on `cmd.exe /c`).
    // - All CLI flag/value tokens are strictly validated against CMD_UNSAFE_ARG_RE.
    // - User prompts are NEVER placed on the command line (always sent via UTF-8 stdin).
    assertSafeWindowsPath(resolved.binPath);
    const comspec = resolveWindowsComSpec(env);
    const extraEnv: Record<string, string> = {
      __SUBAGENT_HUB_BIN: resolved.binPath,
    };
    const quotedArgs: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const token = args[i]!;
      const prev = i > 0 ? args[i - 1] : undefined;
      if (prev === '--settings') {
        assertSafeWindowsPath(token);
        extraEnv.__SUBAGENT_HUB_SETTINGS = token;
        quotedArgs.push('"%__SUBAGENT_HUB_SETTINGS%"');
      } else {
        quotedArgs.push(quoteFlagOrValueForCmdExe(token));
      }
    }
    const cmdLine = ['"%__SUBAGENT_HUB_BIN%"', ...quotedArgs].join(' ');
    return {
      command: comspec,
      args: ['/d', '/s', '/c', `"${cmdLine}"`],
      shell: false,
      windowsVerbatimArguments: true,
      extraEnv,
      preview,
    };
  }

  return {
    command: resolved.binPath,
    args,
    shell: false,
    windowsVerbatimArguments: false,
    preview,
  };
}

export function formatStreamJsonPrompt(prompt: string): Buffer {
  const payload = `${JSON.stringify({
    event: 'user',
    message: {
      content: prompt,
    },
  })}\n`;
  return Buffer.from(payload, 'utf8');
}

export function parseAgyModelsOutput(rawOutput: string): ModelInfo[] {
  const stripped = rawOutput.replace(ANSI_ESCAPE_RE, '');
  const lines = stripped.split('\n');
  const seen = new Set<string>();
  const models: ModelInfo[] = [];

  for (const rawLine of lines) {
    // Handle carriage-return spinner overwrites like "\r⠋ Fetching...\rgemini-4-neon-high   Gemini 4 Neon (High)".
    const segments = rawLine
      .split('\r')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    const effectiveLine = segments[segments.length - 1] ?? '';

    if (!effectiveLine || /^Fetching available models/i.test(effectiveLine)) {
      continue;
    }

    // `agy models` emits `<slug>\t<Display Name>` on non-TTY pipes and `<slug>   <Display Name>` on TTYs.
    const match = /^([A-Za-z0-9][A-Za-z0-9._:/-]*)(?:\t+|\s{2,})(.+)$/.exec(effectiveLine);
    if (!match) {
      continue;
    }
    const id = match[1]?.trim();
    const displayName = match[2]?.trim();
    if (!id || !displayName || seen.has(id)) {
      continue;
    }
    seen.add(id);
    models.push({ id, display_name: displayName });
  }

  return models;
}

export class AgyBackendAdapter implements BackendAdapter {
  public readonly name = 'agy';
  private readonly platform: NodeJS.Platform;
  private readonly env: NodeJS.ProcessEnv;
  private readonly homedir: string;
  private readonly runtimeDir?: string;
  private readonly pathResolverDeps?: PathResolverDeps;
  private readonly spawnFn: typeof spawn;
  private readonly modelsTimeoutMs: number;
  private readonly modelsCacheTtlMs: number;
  private cachedModels: { models: ModelInfo[]; expiresAtMs: number } | null = null;
  private fallbackSessionDirPromise: Promise<string> | null = null;

  constructor(options: AgyAdapterOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.env = options.env ?? process.env;
    this.homedir = options.homedir ?? os.homedir();
    this.runtimeDir = options.runtimeDir;
    this.pathResolverDeps = options.pathResolverDeps;
    this.spawnFn = options.spawnFn ?? spawn;
    this.modelsTimeoutMs = options.modelsTimeoutMs ?? 30_000;
    this.modelsCacheTtlMs = options.modelsCacheTtlMs ?? DEFAULT_MODELS_CACHE_TTL_MS;
  }

  public getCachedModels(): ModelInfo[] | null {
    if (this.cachedModels && Date.now() < this.cachedModels.expiresAtMs) {
      return this.cachedModels.models.slice();
    }
    return null;
  }

  private resolveBinary(): ResolvedBinary {
    return resolveAgyBinary({
      platform: this.platform,
      env: this.env,
      homedir: this.homedir,
      ...this.pathResolverDeps,
    });
  }

  private async ensurePrivateSettingsDir(): Promise<string> {
    if (this.runtimeDir) {
      const dir = path.join(path.resolve(this.runtimeDir), 'sessions');
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      return dir;
    }
    if (!this.fallbackSessionDirPromise) {
      this.fallbackSessionDirPromise = fs.mkdtemp(
        path.join(os.tmpdir(), 'subagent-hub-sessions-'),
      );
    }
    const dir = await this.fallbackSessionDirPromise;
    await fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
    return dir;
  }

  /**
   * Prunes stale `subagent-hub-*.json` session files left behind after an unclean SIGKILL crash.
   */
  public async cleanupStaleSessionFiles(maxAgeMs = 12 * 3600_000): Promise<number> {
    if (!this.runtimeDir) {
      return 0;
    }
    const dir = path.join(path.resolve(this.runtimeDir), 'sessions');
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      return 0;
    }
    const cutoff = Date.now() - Math.max(0, maxAgeMs);
    let removed = 0;
    for (const fileName of entries) {
      if (!/^subagent-hub-(?:ro|rw)-.+\.json$/.test(fileName)) {
        continue;
      }
      const fullPath = path.join(dir, fileName);
      try {
        const stat = await fs.stat(fullPath);
        if (stat.isFile() && stat.mtimeMs <= cutoff) {
          await fs.rm(fullPath, { force: true });
          removed += 1;
        }
      } catch {
        // Ignore racing deletes.
      }
    }
    return removed;
  }

  public async listModels(options: ListModelsOptions = {}): Promise<ModelInfo[]> {
    if (!options.refresh && this.modelsCacheTtlMs > 0) {
      const cached = this.getCachedModels();
      if (cached) {
        return cached;
      }
    }

    const resolved = this.resolveBinary();
    const baseChildEnv = buildAugmentedEnv(this.env, resolved.augmentedPath, this.platform, {
      SUBAGENT_HUB_CHILD: '1',
    });
    const invocation = buildProcessInvocation(resolved, ['models'], this.platform, baseChildEnv);
    const childEnv = invocation.extraEnv
      ? { ...baseChildEnv, ...invocation.extraEnv }
      : baseChildEnv;

    return new Promise<ModelInfo[]>((resolve, reject) => {
      const child = this.spawnFn(invocation.command, invocation.args, {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: invocation.shell,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      const MAX_MODELS_OUTPUT_CHARS = 512 * 1024;

      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < MAX_MODELS_OUTPUT_CHARS) {
          stdout += chunk.slice(0, MAX_MODELS_OUTPUT_CHARS - stdout.length);
        }
      });
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < MAX_MODELS_OUTPUT_CHARS) {
          stderr += chunk.slice(0, MAX_MODELS_OUTPUT_CHARS - stderr.length);
        }
      });

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          void terminateProcessTree(child.pid, {
            platform: this.platform,
            env: childEnv,
            isAlive: () => isChildProcessAlive(child),
          });
          reject(new Error(`agy models timed out after ${this.modelsTimeoutMs}ms.`));
        }
      }, this.modelsTimeoutMs);

      child.once('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Failed to run agy models (${resolved.binPath}): ${err.message}`));
        }
      });

      child.once('close', (code) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);

        if (code !== 0) {
          const detail = (stderr || stdout).trim();
          reject(
            new Error(
              `agy models exited with code ${code ?? 'null'}${detail ? `: ${detail}` : ''}`,
            ),
          );
          return;
        }

        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length === 0) {
          reject(
            new Error(
              `agy models returned exit code 0 but no models could be parsed. Raw output: ${stdout.trim().slice(0, 500)}`,
            ),
          );
          return;
        }
        if (this.modelsCacheTtlMs > 0) {
          this.cachedModels = {
            models: parsed.slice(),
            expiresAtMs: Date.now() + this.modelsCacheTtlMs,
          };
        }
        resolve(parsed);
      });
    });
  }

  public async spawn(request: BackendSpawnRequest): Promise<BackendProcessHandle> {
    const resolved = this.resolveBinary();
    const currentDepth = Number.parseInt(
      getEnvCaseInsensitive(this.env, 'SUBAGENT_HUB_DEPTH') ?? '0',
      10,
    );
    const parentMaxPerm = getEnvCaseInsensitive(this.env, 'SUBAGENT_HUB_MAX_PERMISSION');
    const nextMaxPerm: PermissionMode =
      request.permissionMode === 'read-only' || parentMaxPerm === 'read-only'
        ? 'read-only'
        : 'workspace-write';

    const childEnv = buildAugmentedEnv(this.env, resolved.augmentedPath, this.platform, {
      SUBAGENT_HUB_CHILD: '1',
      SUBAGENT_HUB_DEPTH: String((Number.isFinite(currentDepth) ? currentDepth : 0) + 1),
      SUBAGENT_HUB_MAX_PERMISSION: nextMaxPerm,
    });

    const settingsDir = await this.ensurePrivateSettingsDir();

    const safeId = request.workerId.replace(/[^A-Za-z0-9_-]/g, '');
    const uniqueSuffix = crypto.randomBytes(6).toString('hex');
    const modeTag = request.permissionMode === 'read-only' ? 'ro' : 'rw';
    const settingsPath = path.join(
      settingsDir,
      `subagent-hub-${modeTag}-${safeId}-${uniqueSuffix}.json`,
    );
    const settingsPayload = JSON.stringify(buildSessionSettingsPayload(request.permissionMode));
    await fs.writeFile(settingsPath, settingsPayload, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });

    let args: string[];
    let invocation: ProcessInvocation;
    try {
      args = buildAgyArgs({
        model: request.model,
        effort: request.effort,
        permissionMode: request.permissionMode,
        settingsPath,
        conversationId: request.conversationId,
      });
      invocation = buildProcessInvocation(resolved, args, this.platform, childEnv);
    } catch (err) {
      await fs.rm(settingsPath, { force: true }).catch(() => {});
      throw err;
    }

    const spawnEnv = invocation.extraEnv ? { ...childEnv, ...invocation.extraEnv } : childEnv;

    const spawnOpts: SpawnOptions = {
      cwd: request.cwd,
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: invocation.shell,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
      detached: this.platform !== 'win32',
    };

    let child: ChildProcess;
    try {
      child = this.spawnFn(invocation.command, invocation.args, spawnOpts);
    } catch (err) {
      await fs.rm(settingsPath, { force: true }).catch(() => {});
      throw err;
    }

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    // Deliver the prompt strictly via UTF-8 stdin NDJSON and immediately close stdin (EOF)
    // so agy never hangs waiting for additional turns in non-TTY pipes.
    if (child.stdin) {
      child.stdin.on('error', () => {
        // Ignore EPIPE when child exits immediately (e.g., bad model ID or startup failure);
        // the real error is captured from stderr / exit code.
      });
      child.stdin.end(formatStreamJsonPrompt(request.prompt));
    }

    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      await fs.rm(settingsPath, { force: true }).catch(() => {});
    };

    const terminateTree = async (): Promise<void> => {
      await terminateProcessTree(child.pid, {
        platform: this.platform,
        env: childEnv,
        isAlive: () => isChildProcessAlive(child),
      });
      await cleanup();
    };

    return {
      backendName: this.name,
      commandPreview: invocation.preview,
      child,
      terminateTree,
      cleanup,
    };
  }
}
