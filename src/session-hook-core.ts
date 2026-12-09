import {
  ChatRegistry,
  deriveChatNameFromPrompt,
  fetchConversationTitleFromApi,
  normalizeChatId,
  normalizeFullConversationId,
} from './chat-registry.js';
import { resolveDataDir } from './config.js';
import { getEnvCaseInsensitive } from './path-resolver.js';

export interface LifecycleHookOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  dataDir?: string;
  fetchFn?: typeof fetch;
  apiTimeoutMs?: number;
}

export function isChildSubagentEnv(env: NodeJS.ProcessEnv): boolean {
  const childMarker = getEnvCaseInsensitive(env, 'SUBAGENT_HUB_CHILD')?.trim();
  if (childMarker === '1' || childMarker?.toLowerCase() === 'true') {
    return true;
  }
  const depthRaw = getEnvCaseInsensitive(env, 'SUBAGENT_HUB_DEPTH')?.trim();
  if (depthRaw) {
    const depth = Number.parseInt(depthRaw, 10);
    if (Number.isFinite(depth) && depth > 0) {
      return true;
    }
  }
  return false;
}

export function deriveConversationChatId(conversationId: unknown): string | null {
  const full = normalizeFullConversationId(conversationId);
  if (!full) {
    return null;
  }
  return normalizeChatId(full);
}

function buildInjectedNotice(chatId: string): string {
  return `[subagent-hub] Current chat_id: "${chatId}". Pass chat_id: "${chatId}" when calling spawn_subagent, list_subagents, or open_subagent_panel so subagents created in this conversation stay grouped cleanly.`;
}

/**
 * Pure synchronous builder for `SessionStart` output (kept exported for unit tests).
 */
export function buildSessionStartHookOutput(rawInput: string): Record<string, unknown> {
  if (!rawInput || !rawInput.trim()) {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object') {
    return {};
  }
  const obj = parsed as Record<string, unknown>;
  const chatId = deriveConversationChatId(obj.conversationId);
  if (!chatId) {
    return {};
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: buildInjectedNotice(chatId),
        },
      },
    ],
  };
}

/**
 * Unified handler for `SessionStart` and `PreInvocation` plugin hooks:
 * - Immediately exits `{}` for child `agy` subagents (`SUBAGENT_HUB_CHILD=1` / `SUBAGENT_HUB_DEPTH > 0`)
 *   so child workers never overwrite the user's active conversation in `chats.json`.
 * - Immediately exits `{}` on inner `PreInvocation` tool turns (`invocationNum > 0`) with zero disk I/O.
 * - Updates `${PLUGIN_DATA}/chats.json` with `active_chat_id` and resolves `chat_name`
 *   (Tier 1: Antigravity ConversationService API if loopback address + CSRF env vars are present;
 *   Tier 2: redacted first meaningful user prompt snippet).
 * - Idempotently injects `[subagent-hub] Current chat_id: "..."` ONCE per conversation (covering
 *   both brand-new conversations via `SessionStart` and existing/old conversations via `PreInvocation`).
 */
export async function handleLifecycleHook(
  rawInput: string,
  options: LifecycleHookOptions = {},
): Promise<Record<string, unknown>> {
  const env = options.env ?? process.env;
  if (isChildSubagentEnv(env)) {
    return {};
  }

  if (!rawInput || !rawInput.trim()) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object') {
    return {};
  }

  const obj = parsed as Record<string, unknown>;
  const eventName = typeof obj.hookEventName === 'string' ? obj.hookEventName : 'SessionStart';

  // Debounce PreInvocation strictly to invocationNum === 0 (once per user message; skip tool loops).
  // Accept both JSON number and protojson decimal string integers (e.g. 2 or "2").
  if (eventName === 'PreInvocation') {
    const rawInv = obj.invocationNum;
    const parsedInv =
      typeof rawInv === 'number' && Number.isFinite(rawInv)
        ? rawInv
        : typeof rawInv === 'string' && /^\d+$/.test(rawInv.trim())
          ? Number.parseInt(rawInv.trim(), 10)
          : 0;
    if (parsedInv > 0) {
      return {};
    }
  }

  const fullConversationId = normalizeFullConversationId(obj.conversationId);
  const chatId = fullConversationId ? normalizeChatId(fullConversationId) : null;
  if (!chatId || !fullConversationId) {
    return {};
  }

  const cwd =
    typeof obj.cwd === 'string' && obj.cwd.trim()
      ? obj.cwd.trim()
      : Array.isArray(obj.workspacePaths) && typeof obj.workspacePaths[0] === 'string'
        ? obj.workspacePaths[0].trim()
        : null;

  const dataDir = options.dataDir ?? resolveDataDir([], env);
  if (!dataDir) {
    // Without persistent storage we cannot deduplicate PreInvocation injections safely,
    // so only emit on one-shot SessionStart.
    if (eventName === 'SessionStart') {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: buildInjectedNotice(chatId),
            },
          },
        ],
      };
    }
    return {};
  }

  // Tier 1: Query official local ConversationService for the exact sidebar title (fast 350ms cap).
  let resolvedName: string | null = await fetchConversationTitleFromApi(fullConversationId, {
    env,
    timeoutMs: options.apiTimeoutMs ?? 350,
    fetchFn: options.fetchFn,
  });
  let nameSource: 'api' | 'prompt' | null = resolvedName ? 'api' : null;

  // Tier 2: Fall back to redacted first user message snippet when API title is unavailable.
  if (!resolvedName && typeof obj.lastUserInput === 'string') {
    const promptTitle = deriveChatNameFromPrompt(obj.lastUserInput);
    if (promptTitle) {
      resolvedName = promptTitle;
      nameSource = 'prompt';
    }
  }

  const registry = new ChatRegistry(dataDir, {
    platform: options.platform ?? process.platform,
    env,
  });

  let wasAlreadyInjected = false;
  try {
    const res = await registry.upsert({
      chatId,
      conversationId: fullConversationId,
      chatName: resolvedName,
      nameSource,
      cwd,
      markActive: true,
      markInjected: true,
    });
    wasAlreadyInjected = res.wasAlreadyInjected;
  } catch {
    // Fail open: never break the host agent loop if disk write fails.
    return eventName === 'SessionStart'
      ? {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: buildInjectedNotice(chatId),
              },
            },
          ],
        }
      : {};
  }

  if (wasAlreadyInjected) {
    return {};
  }

  if (eventName === 'PreInvocation') {
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: buildInjectedNotice(chatId),
          },
        },
      ],
      terminationBehavior: '',
    };
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: buildInjectedNotice(chatId),
        },
      },
    ],
  };
}
