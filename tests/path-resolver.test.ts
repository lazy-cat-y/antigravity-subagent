import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BinaryResolutionError,
  buildAugmentedEnv,
  getCandidateSearchDirs,
  normalizeCwdCompareKey,
  normalizeCwdPath,
  resolveAgyBinary,
} from '../src/path-resolver.js';

test('macOS GUI fallback discovers agy in ~/.local/bin, process.execPath dir, and Antigravity.app even with minimal PATH', () => {
  const existing = new Set(['/Users/alice/.local/bin/agy']);
  const resolved = resolveAgyBinary({
    platform: 'darwin',
    homedir: '/Users/alice',
    execPath: '/Users/alice/.nvm/versions/node/v22.14.0/bin/node',
    env: { PATH: '/usr/bin:/bin' },
    isFile: (p) => existing.has(p),
  });

  assert.equal(resolved.binPath, '/Users/alice/.local/bin/agy');
  assert.equal(resolved.isWindowsCmdWrapper, false);
  assert.equal(resolved.source, 'PATH_SCAN');
  assert.ok(resolved.augmentedPath.includes('/Users/alice/.nvm/versions/node/v22.14.0/bin'));
  assert.ok(resolved.augmentedPath.includes('/opt/homebrew/bin'));
  assert.ok(resolved.augmentedPath.includes('/Applications/Antigravity.app/Contents/Resources/app/bin'));
  assert.ok(resolved.augmentedPath.includes('/Users/alice/.local/bin'));
  assert.ok(resolved.augmentedPath.includes('/Users/alice/.npm-global/bin'));
  assert.ok(resolved.augmentedPath.includes('/Users/alice/Library/pnpm'));
});

test('EXTRA_PATH takes precedence over inherited PATH and fallback dirs', () => {
  const existing = new Set(['/custom/bin/agy', '/opt/homebrew/bin/agy']);
  const resolved = resolveAgyBinary({
    platform: 'darwin',
    homedir: '/Users/alice',
    env: {
      PATH: '/opt/homebrew/bin:/usr/bin',
      EXTRA_PATH: '/custom/bin',
    },
    isFile: (p) => existing.has(p),
  });

  assert.equal(resolved.binPath, '/custom/bin/agy');
});

test('Relative PATH entries and relative AGY_BIN are rejected to prevent CWD hijacking', () => {
  const dirs = getCandidateSearchDirs(
    'darwin',
    { PATH: '.:./bin:../tools:/usr/local/bin', EXTRA_PATH: 'relative/bin' },
    '/Users/alice',
    '/opt/homebrew/bin/node',
  );
  assert.ok(!dirs.includes('.'));
  assert.ok(!dirs.includes('./bin'));
  assert.ok(!dirs.includes('relative/bin'));
  assert.ok(dirs.includes('/usr/local/bin'));

  assert.throws(
    () =>
      resolveAgyBinary({
        platform: 'darwin',
        homedir: '/Users/alice',
        env: { AGY_BIN: './agy' },
        isFile: () => true,
      }),
    /must be an absolute path/i,
  );
});

test('AGY_BIN override resolves explicit absolute binary and errors loudly when missing', () => {
  const resolved = resolveAgyBinary({
    platform: 'win32',
    homedir: 'C:\\Users\\Alice',
    env: { AGY_BIN: 'D:\\Tools\\agy' },
    isFile: (p) => p === 'D:\\Tools\\agy.exe',
  });

  assert.equal(resolved.binPath, 'D:\\Tools\\agy.exe');
  assert.equal(resolved.isWindowsCmdWrapper, false);
  assert.equal(resolved.source, 'AGY_BIN');

  assert.throws(
    () =>
      resolveAgyBinary({
        platform: 'darwin',
        homedir: '/Users/alice',
        env: { AGY_BIN: '/does/not/exist/agy' },
        isFile: () => false,
      }),
    BinaryResolutionError,
  );
});

test('Windows resolution discovers %APPDATA%\\npm\\agy.cmd and flags isWindowsCmdWrapper', () => {
  const existing = new Set(['C:\\Users\\Alice\\AppData\\Roaming\\npm\\agy.cmd']);
  const resolved = resolveAgyBinary({
    platform: 'win32',
    homedir: 'C:\\Users\\Alice',
    execPath: 'C:\\Program Files\\nodejs\\node.exe',
    env: {
      PATH: 'C:\\Windows\\System32',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
      LOCALAPPDATA: 'C:\\Users\\Alice\\AppData\\Local',
      ProgramFiles: 'C:\\Program Files',
      USERPROFILE: 'C:\\Users\\Alice',
    },
    isFile: (p) => existing.has(p),
  });

  assert.equal(resolved.binPath, 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\agy.cmd');
  assert.equal(resolved.isWindowsCmdWrapper, true);
  assert.equal(resolved.source, 'PATH_SCAN');
  assert.ok(resolved.augmentedPath.includes('C:\\Program Files\\nodejs'));
  assert.ok(resolved.augmentedPath.includes('C:\\Program Files\\Antigravity\\bin'));
  assert.ok(resolved.augmentedPath.includes('C:\\Users\\Alice\\AppData\\Local\\pnpm'));
});

test('Windows resolution prefers agy.exe over agy.cmd when both exist in the same directory', () => {
  const existing = new Set([
    'C:\\Users\\Alice\\AppData\\Roaming\\npm\\agy.cmd',
    'C:\\Users\\Alice\\AppData\\Roaming\\npm\\agy.exe',
  ]);
  const resolved = resolveAgyBinary({
    platform: 'win32',
    homedir: 'C:\\Users\\Alice',
    env: {
      PATH: '',
      APPDATA: 'C:\\Users\\Alice\\AppData\\Roaming',
    },
    isFile: (p) => existing.has(p),
  });

  assert.equal(resolved.binPath, 'C:\\Users\\Alice\\AppData\\Roaming\\npm\\agy.exe');
  assert.equal(resolved.isWindowsCmdWrapper, false);
});

test('Windows resolution falls back to System32\\where.exe with $PATH:agy (skipping CWD) and prefers .exe', () => {
  const existing = new Set([
    'C:\\Custom\\bin\\agy.cmd',
    'C:\\Custom\\bin\\agy.exe',
  ]);
  let capturedExe = '';
  let capturedArgs: string[] = [];

  const resolved = resolveAgyBinary({
    platform: 'win32',
    homedir: 'C:\\Users\\Alice',
    env: { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' },
    isFile: (p) => existing.has(p),
    runWhereExe: (whereExePath, args) => {
      capturedExe = whereExePath;
      capturedArgs = args;
      return {
        status: 0,
        stdout: 'C:\\Custom\\bin\\agy.cmd\r\nC:\\Custom\\bin\\agy.exe\r\n',
        stderr: '',
        error: undefined,
      };
    },
  });

  assert.equal(capturedExe, 'C:\\Windows\\System32\\where.exe');
  assert.deepEqual(capturedArgs, ['$PATH:agy']);
  assert.equal(resolved.binPath, 'C:\\Custom\\bin\\agy.exe');
  assert.equal(resolved.isWindowsCmdWrapper, false);
  assert.equal(resolved.source, 'WHERE_EXE');
});

test('buildAugmentedEnv scrubs third-party and GOOGLE_ secrets while preserving non-secret runtime and agy variables', () => {
  const env = buildAugmentedEnv(
    {
      HOME: '/Users/alice',
      AGY_BIN: '/opt/homebrew/bin/agy',
      GOOGLE_CLOUD_PROJECT: 'demo-proj',
      GOOGLE_CLIENT_SECRET: 'google-secret-should-be-scrubbed',
      GOOGLE_DB_PASSWORD: 'google-db-pass-should-be-scrubbed',
      ANTIGRAVITY_CSRF_TOKEN: 'csrf-secret',
      OPENAI_API_KEY: 'sk-1234567890abcdef1234',
      GITHUB_TOKEN: 'ghp_12345678901234567890123456',
      HF_TOKEN: 'hf_secret_12345',
      GITLAB_TOKEN: 'glpat-12345',
      VERCEL_TOKEN: 'vercel-12345',
      SUPABASE_SERVICE_ROLE_KEY: 'supabase-12345',
      CUSTOM_API_KEY: 'custom-api-key',
      CUSTOM_PAT: 'custom-pat',
      DB_PASSWORD: 'hunter2',
      APP_CLIENT_SECRET: 'topsecret',
      MY_SAFE_FLAG: '1',
    },
    '/opt/homebrew/bin:/usr/bin',
    'darwin',
    { SUBAGENT_HUB_DEPTH: '1' },
  );

  assert.equal(env.HOME, '/Users/alice');
  assert.equal(env.AGY_BIN, '/opt/homebrew/bin/agy');
  assert.equal(env.GOOGLE_CLOUD_PROJECT, 'demo-proj');
  assert.equal(env.MY_SAFE_FLAG, '1');
  assert.equal(env.SUBAGENT_HUB_DEPTH, '1');
  assert.equal(env.GOOGLE_CLIENT_SECRET, undefined);
  assert.equal(env.GOOGLE_DB_PASSWORD, undefined);
  assert.equal(env.ANTIGRAVITY_CSRF_TOKEN, undefined);
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.HF_TOKEN, undefined);
  assert.equal(env.GITLAB_TOKEN, undefined);
  assert.equal(env.VERCEL_TOKEN, undefined);
  assert.equal(env.SUPABASE_SERVICE_ROLE_KEY, undefined);
  assert.equal(env.CUSTOM_API_KEY, undefined);
  assert.equal(env.CUSTOM_PAT, undefined);
  assert.equal(env.DB_PASSWORD, undefined);
  assert.equal(env.APP_CLIENT_SECRET, undefined);
});

test('normalizeCwdPath and normalizeCwdCompareKey handle Windows drive case insensitivity and trailing slashes', () => {
  assert.equal(normalizeCwdPath('c:\\Users\\Alice\\Repo\\', 'win32'), 'C:\\Users\\Alice\\Repo');
  assert.equal(
    normalizeCwdCompareKey('c:\\Users\\Alice\\Repo\\', 'win32'),
    normalizeCwdCompareKey('C:\\Users\\alice\\repo', 'win32'),
  );
  assert.equal(normalizeCwdPath('/Users/alice/repo/', 'darwin'), '/Users/alice/repo');
});
