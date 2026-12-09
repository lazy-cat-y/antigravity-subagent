import { getEnvCaseInsensitive } from './path-resolver.js';

export function isValidDataDir(candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  // Guard against unexpanded host template placeholders like "${PLUGIN_DATA}".
  if (/\$\{[^}]+\}/.test(trimmed)) return false;
  return true;
}

export function resolveDataDir(argv: string[], env: NodeJS.ProcessEnv): string | undefined {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (isValidDataDir(val)) return val;
    } else if (arg === '--data-dir') {
      const next = (argv[i + 1] ?? '').trim();
      if (isValidDataDir(next)) return next;
    }
  }
  const explicitEnv = getEnvCaseInsensitive(env, 'SUBAGENT_HUB_DATA_DIR')?.trim();
  if (explicitEnv && isValidDataDir(explicitEnv)) {
    return explicitEnv;
  }
  const pluginData = getEnvCaseInsensitive(env, 'PLUGIN_DATA')?.trim();
  if (pluginData && isValidDataDir(pluginData)) {
    return pluginData;
  }
  return undefined;
}
