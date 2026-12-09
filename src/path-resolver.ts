import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';

export interface PathResolverDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  execPath?: string;
  isFile?: (candidatePath: string) => boolean;
  runWhereExe?: (
    whereExePath: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ) => Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error'>;
}

export interface ResolvedBinary {
  binPath: string;
  isWindowsCmdWrapper: boolean;
  augmentedPath: string;
  searchedDirs: string[];
  source: 'AGY_BIN' | 'PATH_SCAN' | 'WHERE_EXE';
}

export class BinaryResolutionError extends Error {
  public readonly searchedDirs: string[];

  constructor(message: string, searchedDirs: string[] = []) {
    super(message);
    this.name = 'BinaryResolutionError';
    this.searchedDirs = searchedDirs;
  }
}

const SCRUBBED_ENV_EXACT = new Set([
  'ANTIGRAVITY_CSRF_TOKEN',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'HF_TOKEN',
  'HUGGINGFACE_TOKEN',
  'VERCEL_TOKEN',
  'CLOUDFLARE_API_TOKEN',
  'SUPABASE_SERVICE_ROLE_KEY',
  'NPM_TOKEN',
  'NODE_AUTH_TOKEN',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'SLACK_TOKEN',
  'SLACK_BOT_TOKEN',
  'DATABASE_URL',
  'REDIS_URL',
]);

const SCRUBBED_ENV_PATTERNS: RegExp[] = [
  /(?:^|_)(?:PASSWORD|PASSWD|PRIVATE_KEY|SECRET_KEY|CLIENT_SECRET|API_SECRET|ACCESS_SECRET|SECRET)$/i,
  /(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|BOT_TOKEN|API_TOKEN|SERVICE_ROLE_KEY|PAT)$/i,
  /^STRIPE_.*(?:KEY|SECRET)$/i,
  /^TWILIO_.*(?:TOKEN|SECRET)$/i,
];

// Only subagent-hub / agy internal prefixes bypass secret scrubbing; non-secret GCP/Gemini vars
// (e.g. GOOGLE_CLOUD_PROJECT) are preserved naturally while GOOGLE_CLIENT_SECRET is scrubbed.
const PRESERVED_ENV_PREFIXES = ['AGY_', 'SUBAGENT_HUB_'];

function createDefaultIsFile(platform: NodeJS.Platform): (candidatePath: string) => boolean {
  return (candidatePath: string): boolean => {
    try {
      const stat = fs.statSync(candidatePath);
      if (!stat.isFile()) {
        return false;
      }
      if (platform !== 'win32') {
        fs.accessSync(candidatePath, fs.constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  };
}

function defaultRunWhereExe(
  whereExePath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error'> {
  return spawnSync(whereExePath, args, {
    encoding: 'utf8',
    env,
    windowsHide: true,
    shell: false,
    timeout: 5000,
  });
}

function getPathModule(platform: NodeJS.Platform): typeof path.posix | typeof path.win32 {
  return platform === 'win32' ? path.win32 : path.posix;
}

export function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  if (env[key] !== undefined) {
    return env[key];
  }
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper) {
      return v;
    }
  }
  return undefined;
}

export function getWindowsSystem32Exe(exeName: string, env: NodeJS.ProcessEnv): string {
  const systemRoot =
    getEnvCaseInsensitive(env, 'SystemRoot') ||
    getEnvCaseInsensitive(env, 'WINDIR') ||
    'C:\\Windows';
  return path.win32.join(systemRoot, 'System32', exeName);
}

export function normalizeCwdPath(rawPath: string, platform: NodeJS.Platform = process.platform): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (platform === 'win32') {
    let resolved = path.win32.resolve(trimmed);
    if (/^[a-z]:\\/.test(resolved)) {
      resolved = `${resolved[0]!.toUpperCase()}${resolved.slice(1)}`;
    }
    // Strip trailing backslash except for drive roots like C:\ or UNC roots.
    if (resolved.length > 3 && resolved.endsWith('\\') && !resolved.startsWith('\\\\')) {
      resolved = resolved.replace(/\\+$/, '');
    }
    return resolved;
  }
  const resolved = path.posix.resolve(trimmed);
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') : resolved;
}

export function normalizeCwdCompareKey(
  rawPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = normalizeCwdPath(rawPath, platform);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function splitPathList(raw: string | undefined, platform: NodeJS.Platform): string[] {
  if (!raw) {
    return [];
  }
  const delimiter = platform === 'win32' ? ';' : ':';
  return raw
    .split(delimiter)
    .map((segment) => segment.trim().replace(/^"(.*)"$/, '$1'))
    .filter((segment) => segment.length > 0);
}

export function isWindowsCmdFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith('.cmd') || lower.endsWith('.bat');
}

export function getCandidateSearchDirs(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  homedir: string,
  execPath = process.execPath,
): string[] {
  const p = getPathModule(platform);
  const extraDirs = splitPathList(getEnvCaseInsensitive(env, 'EXTRA_PATH'), platform);
  const envPathDirs = splitPathList(getEnvCaseInsensitive(env, 'PATH'), platform);

  const fallbackDirs: string[] = [];

  // Include current Node runtime directory so nvm/fnm/volta/mise Node & global CLIs
  // are always reachable even under minimal macOS/Windows GUI PATH environments.
  if (execPath && p.isAbsolute(execPath)) {
    fallbackDirs.push(p.dirname(execPath));
  }

  if (platform === 'win32') {
    const appData = getEnvCaseInsensitive(env, 'APPDATA');
    const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA');
    const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles');
    const nvmSymlink = getEnvCaseInsensitive(env, 'NVM_SYMLINK');
    const userProfile = getEnvCaseInsensitive(env, 'USERPROFILE') || homedir;

    if (appData) {
      fallbackDirs.push(p.join(appData, 'npm'));
    }
    if (localAppData) {
      fallbackDirs.push(
        p.join(localAppData, 'Programs', 'antigravity', 'bin'),
        p.join(localAppData, 'Programs', 'agy'),
        p.join(localAppData, 'antigravity', 'bin'),
        p.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
        p.join(localAppData, 'pnpm'),
        p.join(localAppData, 'Volta', 'bin'),
      );
    }
    if (programFiles) {
      fallbackDirs.push(p.join(programFiles, 'Antigravity', 'bin'));
    }
    if (nvmSymlink) {
      fallbackDirs.push(nvmSymlink);
    }
    if (userProfile) {
      fallbackDirs.push(
        p.join(userProfile, '.local', 'bin'),
        p.join(userProfile, '.npm-global'),
        p.join(userProfile, 'scoop', 'shims'),
        p.join(userProfile, '.bun', 'bin'),
      );
    }
  } else {
    fallbackDirs.push(
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/Applications/Antigravity.app/Contents/Resources/app/bin',
      p.join(homedir, 'Applications', 'Antigravity.app', 'Contents', 'Resources', 'app', 'bin'),
      p.join(homedir, '.antigravity', 'bin'),
      p.join(homedir, '.local', 'bin'),
      p.join(homedir, '.npm-global', 'bin'),
      p.join(homedir, 'Library', 'pnpm'),
      p.join(homedir, '.volta', 'bin'),
      p.join(homedir, '.local', 'share', 'mise', 'shims'),
      p.join(homedir, '.asdf', 'shims'),
      p.join(homedir, '.bun', 'bin'),
      '/usr/bin',
      '/bin',
    );
  }

  const seen = new Set<string>();
  const deduped: string[] = [];
  for (const dir of [...extraDirs, ...envPathDirs, ...fallbackDirs]) {
    // Reject relative PATH entries (such as "." or "bin") to prevent CWD binary hijacking.
    if (!dir || !p.isAbsolute(dir)) {
      continue;
    }
    const normalized = p.normalize(dir);
    const key = platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(normalized);
    }
  }
  return deduped;
}

export function shouldScrubEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (PRESERVED_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
    return false;
  }
  if (SCRUBBED_ENV_EXACT.has(upper)) {
    return true;
  }
  return SCRUBBED_ENV_PATTERNS.some((re) => re.test(upper));
}

export function buildAugmentedEnv(
  baseEnv: NodeJS.ProcessEnv,
  augmentedPath: string,
  platform: NodeJS.Platform,
  extraOverrides: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (shouldScrubEnvKey(key)) continue;
    // On Windows, PATH may be stored as Path or PATH; normalize without duplicates.
    if (platform === 'win32' && key.toUpperCase() === 'PATH' && key !== 'PATH') {
      continue;
    }
    nextEnv[key] = value;
  }
  nextEnv.PATH = augmentedPath;
  if (!nextEnv.PYTHONIOENCODING) {
    nextEnv.PYTHONIOENCODING = 'utf-8';
  }
  for (const [key, value] of Object.entries(extraOverrides)) {
    nextEnv[key] = value;
  }
  return nextEnv;
}

export function resolveAgyBinary(deps: PathResolverDeps = {}): ResolvedBinary {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const homedir = deps.homedir ?? os.homedir();
  const execPath = deps.execPath ?? process.execPath;
  const isFile = deps.isFile ?? createDefaultIsFile(platform);
  const runWhereExe = deps.runWhereExe ?? defaultRunWhereExe;
  const p = getPathModule(platform);
  const delimiter = platform === 'win32' ? ';' : ':';

  const searchDirs = getCandidateSearchDirs(platform, env, homedir, execPath);
  const augmentedPath = searchDirs.join(delimiter);

  const explicitBin = getEnvCaseInsensitive(env, 'AGY_BIN')?.trim();
  if (explicitBin) {
    if (!p.isAbsolute(explicitBin)) {
      throw new BinaryResolutionError(
        `AGY_BIN must be an absolute path to prevent CWD hijacking, got "${explicitBin}".`,
        [explicitBin],
      );
    }

    const candidates =
      platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(explicitBin)
        ? [`${explicitBin}.exe`, `${explicitBin}.cmd`, `${explicitBin}.bat`, explicitBin]
        : [explicitBin];

    for (const candidate of candidates) {
      if (isFile(candidate)) {
        return {
          binPath: candidate,
          isWindowsCmdWrapper: platform === 'win32' && isWindowsCmdFile(candidate),
          augmentedPath,
          searchedDirs: [candidate],
          source: 'AGY_BIN',
        };
      }
    }
    throw new BinaryResolutionError(
      `AGY_BIN is set to "${explicitBin}", but no executable file was found there.`,
      candidates,
    );
  }

  // Prefer .exe over .cmd/.bat on Windows so native binaries skip cmd.exe altogether.
  const candidateNames =
    platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat', 'agy'] : ['agy'];

  for (const dir of searchDirs) {
    for (const name of candidateNames) {
      const fullPath = p.join(dir, name);
      if (isFile(fullPath)) {
        return {
          binPath: fullPath,
          isWindowsCmdWrapper: platform === 'win32' && isWindowsCmdFile(fullPath),
          augmentedPath,
          searchedDirs: searchDirs,
          source: 'PATH_SCAN',
        };
      }
    }
  }

  if (platform === 'win32') {
    const augmentedEnv = buildAugmentedEnv(env, augmentedPath, platform);
    const whereExePath = getWindowsSystem32Exe('where.exe', env);
    // `$PATH:agy` instructs where.exe to search ONLY %PATH% and NEVER the current working directory.
    const whereResult = runWhereExe(whereExePath, ['$PATH:agy'], augmentedEnv);
    if (whereResult.status === 0 && whereResult.stdout) {
      const matches = whereResult.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && p.isAbsolute(line) && isFile(line));

      const preferred =
        matches.find((m) => m.toLowerCase().endsWith('.exe')) ??
        matches.find((m) => isWindowsCmdFile(m)) ??
        matches[0];

      if (preferred) {
        return {
          binPath: preferred,
          isWindowsCmdWrapper: isWindowsCmdFile(preferred),
          augmentedPath,
          searchedDirs: searchDirs,
          source: 'WHERE_EXE',
        };
      }
    }
  }

  throw new BinaryResolutionError(
    `Could not locate the "agy" CLI binary on ${platform}. Checked ${searchDirs.length} directories (${searchDirs.slice(0, 6).join(', ')}${searchDirs.length > 6 ? ', ...' : ''}). Set AGY_BIN (absolute path) or EXTRA_PATH in mcp_config.json env if installed in a custom location.`,
    searchDirs,
  );
}
