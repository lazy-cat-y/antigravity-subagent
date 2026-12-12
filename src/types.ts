export type PermissionMode = 'read-only' | 'workspace-write';

export type EffortLevel = 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export type WorkerStatus = 'running' | 'completed' | 'failed' | 'stopped';

export type WorkerPhase =
  | 'starting'
  | 'thinking'
  | 'tool'
  | 'responding'
  | 'stopping'
  | 'completed'
  | 'failed'
  | 'stopped';

export type LogStream = 'stdout' | 'stderr' | 'system';

export interface LogEntry {
  seq: number;
  ts: string;
  stream: LogStream;
  text: string;
}

export type ActivityKind =
  | 'init'
  | 'tool'
  | 'subagent'
  | 'response'
  | 'result'
  | 'stderr'
  | 'system';

export type ActivityState = 'active' | 'done' | 'error';

export interface ActivityEvent {
  seq: number;
  ts: string;
  kind: ActivityKind;
  state: ActivityState;
  label: string;
  detail?: string;
  turn?: number;
  step_index?: number;
  duration_seconds?: number;
}

export interface ModelInfo {
  id: string;
  display_name: string;
}

export interface ChatInfo {
  chat_id: string;
  chat_name: string | null;
  cwd: string | null;
  worker_count: number;
  running_count: number;
  is_active: boolean;
  updated_at: string | null;
}

export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface DeniedAction {
  action: string;
  display_name?: string;
}

export interface TurnRecord {
  turn: number;
  prompt: string;
  response: string;
  model: string | null;
  effort: EffortLevel | null;
  permission_mode: PermissionMode;
  status: WorkerStatus;
  exit_code: number | null;
  signal: string | null;
  started_at: string;
  finished_at: string | null;
  elapsed_ms: number;
  error: string | null;
  denied_actions: DeniedAction[];
  usage: TokenUsage | null;
}

export interface SpawnSubagentParams {
  name: string;
  model?: string;
  effort?: EffortLevel;
  permission_mode?: PermissionMode;
  cwd: string;
  prompt: string;
  conversation_id?: string;
  chat_id?: string;
  chat_name?: string;
  timeout_seconds?: number;
}

export interface ContinueSubagentParams {
  worker_id?: string;
  conversation_id?: string;
  name?: string;
  model?: string;
  effort?: EffortLevel;
  permission_mode?: PermissionMode;
  cwd?: string;
  prompt: string;
  chat_id?: string;
  timeout_seconds?: number;
}

export interface WorkerSummary {
  worker_id: string;
  backend: string;
  name: string;
  chat_id: string | null;
  chat_name: string | null;
  model: string | null;
  effort: EffortLevel | null;
  permission_mode: PermissionMode;
  cwd: string;
  status: WorkerStatus;
  phase: WorkerPhase;
  phase_started_at: string;
  live_step_count: number;
  response_chars: number;
  last_tool_summary: string | null;
  started_at: string;
  finished_at: string | null;
  elapsed_ms: number;
  current_action: string;
  exit_code: number | null;
  signal: string | null;
  conversation_id: string | null;
  turn_count: number;
  step_count: number | null;
  prompt_preview: string;
  report_path: string | null;
  report_uri?: string | null;
  command_preview: string;
  denied_actions: DeniedAction[];
  tail_summary: string[];
  error: string | null;
}

export interface WorkerDetail extends WorkerSummary {
  final_response: string;
  turns: TurnRecord[];
  usage: TokenUsage | null;
  total_usage?: TokenUsage | null;
  total_log_lines: number;
  dropped_log_lines: number;
  activity?: ActivityEvent[];
  activity_next_seq: number;
  activity_incremental?: boolean;
  error_tail_logs?: LogEntry[];
  raw_logs?: LogEntry[];
  raw_logs_next_seq: number;
  raw_logs_incremental?: boolean;
  raw_logs_gap?: number;
}

export interface PanelCounts {
  total: number;
  running: number;
  completed: number;
  failed: number;
  stopped: number;
}
