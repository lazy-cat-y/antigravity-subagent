import type { ChildProcess } from 'node:child_process';
import type { EffortLevel, ModelInfo, PermissionMode } from '../types.js';

export interface BackendSpawnRequest {
  workerId: string;
  name: string;
  model?: string;
  effort?: EffortLevel;
  permissionMode: PermissionMode;
  cwd: string;
  prompt: string;
  conversationId?: string;
}

export interface BackendProcessHandle {
  readonly backendName: string;
  readonly commandPreview: string;
  readonly child: ChildProcess;
  terminateTree: () => Promise<void>;
  cleanup: () => Promise<void>;
}

/**
 * Abstract adapter interface for external CLI subagent backends.
 * V1 implements only the official local `agy` CLI backend (`AgyBackendAdapter`);
 * additional CLI backends can implement this interface later without changing
 * the WorkerManager or MCP server layers.
 */
export interface ListModelsOptions {
  refresh?: boolean;
}

export interface BackendAdapter {
  readonly name: string;
  listModels(options?: ListModelsOptions): Promise<ModelInfo[]>;
  getCachedModels?(): ModelInfo[] | null;
  spawn(request: BackendSpawnRequest): Promise<BackendProcessHandle>;
}
