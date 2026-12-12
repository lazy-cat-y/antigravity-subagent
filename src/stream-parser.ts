import { redactSecrets } from './redact.js';
import type { ActivityEvent, ActivityKind, ActivityState, DeniedAction, TokenUsage } from './types.js';

export const MAX_CURRENT_ACTION_LENGTH = 120;
export const MAX_LINE_SPLITTER_BUFFER_CHARS = 4 * 1024 * 1024; // 4 MiB safety cap per line
export const MAX_STREAMED_RESPONSE_CHARS = 2 * 1024 * 1024; // 2 MiB safety cap
export const MAX_ACTIVITY_EVENTS = 300;

export function truncateAction(raw: string, maxLength = MAX_CURRENT_ACTION_LENGTH): string {
  const collapsed = redactSecrets(raw).replace(/\s+/g, ' ').trim();
  if (!collapsed) {
    return '';
  }
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(1, maxLength - 1))}…`;
}

function firstNonEmptyLine(text: string): string {
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return '';
}

function extractToolTargetHint(params: unknown): string {
  if (!params || typeof params !== 'object') {
    return '';
  }
  const record = params as Record<string, unknown>;
  const preferredKeys = [
    'CommandLine',
    'command',
    'Path',
    'TargetFile',
    'AbsolutePath',
    'DirectoryPath',
    'SearchPath',
    'path',
    'file_path',
    'Query',
    'query',
    'Pattern',
    'pattern',
    'Url',
    'url',
  ];

  for (const key of preferredKeys) {
    const value = record[key];
    if (typeof value === 'string' && value.trim()) {
      return truncateAction(value, 80);
    }
  }
  return '';
}

export class LineSplitter {
  private remainder = '';
  private readonly maxBufferChars: number;

  constructor(maxBufferChars = MAX_LINE_SPLITTER_BUFFER_CHARS) {
    this.maxBufferChars = maxBufferChars;
  }

  public push(chunk: string): string[] {
    if (!chunk) {
      return [];
    }
    const combined = this.remainder + chunk;
    const parts = combined.split(/\r?\n/);
    const tail = parts.pop() ?? '';
    if (tail.length > this.maxBufferChars) {
      // Flush oversized unterminated line safely instead of growing memory unboundedly.
      parts.push(`${tail.slice(0, this.maxBufferChars)}…[truncated]`);
      this.remainder = '';
    } else {
      this.remainder = tail;
    }
    return parts;
  }

  public flush(): string[] {
    if (!this.remainder) {
      return [];
    }
    const tail = this.remainder;
    this.remainder = '';
    return [tail];
  }
}

export type StreamPhase =
  | 'starting'
  | 'thinking'
  | 'tool'
  | 'responding'
  | 'completed'
  | 'failed';

export interface StreamParseState {
  conversationId: string | null;
  effectiveModel: string | null;
  effectivePermissionMode: string | null;
  phase: StreamPhase;
  phaseStartedAt: string;
  lastToolSummary: string | null;
  currentAction: string;
  streamedResponse: string;
  finalResponse: string | null;
  resultStatus: string | null;
  resultError: string | null;
  usage: TokenUsage | null;
  numTurns: number | null;
  deniedActions: DeniedAction[];
  lastStderrLine: string | null;
}

export interface StreamParseUpdate {
  currentAction?: string;
  phaseChanged?: boolean;
  conversationId?: string;
  effectiveModel?: string;
  hasResult?: boolean;
  /**
   * Compact diagnostic representation for the 500-line Raw Logs buffer.
   * When null, the line is a noisy per-token `text_delta` chunk and should be skipped
   * from Raw Logs so tool calls and errors aren't evicted and Final Response isn't duplicated.
   */
  rawLogText?: string | null;
  activityEvent?: ActivityEvent;
}

export class AgyStreamParser {
  public readonly state: StreamParseState;

  private readonly activityLog: ActivityEvent[] = [];
  private readonly activeToolSteps = new Set<string>();
  private readonly currentTurnStepKeys = new Set<string>();
  private nextActivitySeq = 1;
  private readonly turn: number;
  private activeResponseStepIndex: number | null = null;
  private responseCharsInCurrentStep = 0;

  constructor(initialActivitySeq = 1, turn = 1, startedAtIso = new Date().toISOString()) {
    this.nextActivitySeq = Math.max(1, initialActivitySeq);
    this.turn = Math.max(1, turn);
    this.state = {
      conversationId: null,
      effectiveModel: null,
      effectivePermissionMode: null,
      phase: 'starting',
      phaseStartedAt: startedAtIso,
      lastToolSummary: null,
      currentAction: 'Starting agy process…',
      streamedResponse: '',
      finalResponse: null,
      resultStatus: null,
      resultError: null,
      usage: null,
      numTurns: null,
      deniedActions: [],
      lastStderrLine: null,
    };
  }

  public get activityNextSeq(): number {
    return this.nextActivitySeq;
  }

  public get liveStepCount(): number {
    return this.currentTurnStepKeys.size;
  }

  private setPhase(nextPhase: StreamPhase, ts: string): boolean {
    if (this.state.phase === nextPhase) {
      return false;
    }
    this.state.phase = nextPhase;
    this.state.phaseStartedAt = ts;
    return true;
  }

  private trackCurrentTurnStep(evt: ActivityEvent): void {
    if ((evt.turn ?? 1) !== this.turn) {
      return;
    }
    const canDedupe =
      evt.step_index !== undefined &&
      (evt.kind === 'tool' || evt.kind === 'subagent' || evt.kind === 'response');
    const key = canDedupe ? `${evt.kind}:${evt.step_index}` : `seq:${evt.seq}`;
    this.currentTurnStepKeys.add(key);
  }

  /**
   * Restores historical activity events verbatim (preserving original `seq`, `turn`,
   * `step_index`, and `duration_seconds`) so incremental UI cursors never duplicate prior turns.
   */
  public seedHistoricalActivity(events: ActivityEvent[]): void {
    const trimmed = events.slice(-MAX_ACTIVITY_EVENTS);
    let maxSeq = this.nextActivitySeq - 1;
    for (const evt of trimmed) {
      if (!evt || typeof evt.label !== 'string') {
        continue;
      }
      const seq =
        typeof evt.seq === 'number' && Number.isFinite(evt.seq) && evt.seq > 0
          ? Math.floor(evt.seq)
          : ++maxSeq;
      if (seq > maxSeq) {
        maxSeq = seq;
      }
      this.appendActivity({
        seq,
        ts: typeof evt.ts === 'string' && evt.ts ? evt.ts : new Date().toISOString(),
        kind: evt.kind ?? 'system',
        state: evt.state ?? 'done',
        label: evt.label,
        detail: evt.detail,
        turn: evt.turn ?? 1,
        step_index: evt.step_index,
        duration_seconds: evt.duration_seconds,
      });
    }
    this.nextActivitySeq = Math.max(this.nextActivitySeq, maxSeq + 1);
  }

  public getActivity(afterSeq = 0): ActivityEvent[] {
    if (afterSeq <= 0) {
      return this.activityLog.slice();
    }
    return this.activityLog.filter((evt) => evt.seq > afterSeq);
  }

  public pushExternalActivity(
    kind: ActivityKind,
    state: ActivityState,
    label: string,
    detail?: string,
    ts = new Date().toISOString(),
  ): ActivityEvent {
    const evt: ActivityEvent = {
      seq: this.nextActivitySeq++,
      ts,
      kind,
      state,
      label: truncateAction(label, 80),
      detail: detail ? truncateAction(detail, 160) : undefined,
      turn: this.turn,
    };
    this.appendActivity(evt);
    return evt;
  }

  private appendActivity(evt: ActivityEvent): void {
    this.trackCurrentTurnStep(evt);
    if (this.activityLog.length >= MAX_ACTIVITY_EVENTS) {
      this.activityLog.shift();
    }
    this.activityLog.push(evt);
  }

  public handleStdoutLine(line: string, ts = new Date().toISOString()): StreamParseUpdate {
    const trimmed = line.trim();
    if (!trimmed) {
      return { rawLogText: null };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      if (!this.state.conversationId) {
        const snippet = truncateAction(trimmed);
        if (snippet) {
          this.state.currentAction = snippet;
          return { currentAction: snippet, rawLogText: trimmed };
        }
      }
      return { rawLogText: trimmed };
    }

    if (!parsed || typeof parsed !== 'object') {
      return { rawLogText: trimmed };
    }

    const obj = parsed as Record<string, unknown>;
    const event = obj.event;

    if (event === 'init') {
      return this.handleInitEvent(obj, ts);
    }
    if (event === 'step_update') {
      return this.handleStepUpdateEvent(obj, trimmed, ts);
    }
    if (event === 'result') {
      return this.handleResultEvent(obj, ts);
    }

    return { rawLogText: trimmed };
  }

  public handleStderrLine(line: string, ts = new Date().toISOString()): StreamParseUpdate {
    const trimmed = line.trim();
    if (!trimmed) {
      return { rawLogText: null };
    }
    const redacted = redactSecrets(trimmed);
    this.state.lastStderrLine = redacted;

    const activityEvent = this.pushExternalActivity('stderr', 'error', 'stderr', redacted, ts);

    if (
      !this.state.resultStatus &&
      (/^(error:|failed to start:|jetski:)/i.test(redacted) || !this.state.conversationId)
    ) {
      const action = truncateAction(`stderr: ${redacted}`);
      this.state.currentAction = action;
      return { currentAction: action, rawLogText: redacted, activityEvent };
    }
    return { rawLogText: redacted, activityEvent };
  }

  private handleInitEvent(obj: Record<string, unknown>, ts: string): StreamParseUpdate {
    const update: StreamParseUpdate = {};
    if (typeof obj.conversation_id === 'string' && obj.conversation_id) {
      this.state.conversationId = obj.conversation_id;
      update.conversationId = obj.conversation_id;
    }

    const init =
      obj.init && typeof obj.init === 'object' ? (obj.init as Record<string, unknown>) : null;

    if (init) {
      if (typeof init.model === 'string' && init.model) {
        this.state.effectiveModel = init.model;
        update.effectiveModel = init.model;
      }
      if (typeof init.permission_mode === 'string' && init.permission_mode) {
        this.state.effectivePermissionMode = init.permission_mode;
      }
    }

    const modelPart = this.state.effectiveModel ?? 'default model';
    const permPart = this.state.effectivePermissionMode ?? 'default';
    const action = truncateAction(`Initialized (${modelPart} · ${permPart})`);
    this.state.currentAction = action;
    update.currentAction = action;
    if (this.setPhase('thinking', ts)) {
      update.phaseChanged = true;
    }

    // Compact raw log for init (omit massive tools[] array so raw logs remain readable).
    update.rawLogText = JSON.stringify({
      event: 'init',
      conversation_id: this.state.conversationId,
      model: this.state.effectiveModel,
      permission_mode: this.state.effectivePermissionMode,
      tools_count: Array.isArray(init?.tools) ? init.tools.length : undefined,
    });

    update.activityEvent = this.pushExternalActivity(
      'init',
      'done',
      'Session started',
      `${modelPart} · ${permPart}`,
      ts,
    );
    return update;
  }

  private handleStepUpdateEvent(
    obj: Record<string, unknown>,
    rawLine: string,
    ts: string,
  ): StreamParseUpdate {
    const step =
      obj.step_update && typeof obj.step_update === 'object'
        ? (obj.step_update as Record<string, unknown>)
        : null;

    if (!step) {
      return { rawLogText: rawLine };
    }

    const update: StreamParseUpdate = { rawLogText: rawLine };
    if (
      typeof step.conversation_id === 'string' &&
      step.conversation_id &&
      !this.state.conversationId
    ) {
      this.state.conversationId = step.conversation_id;
      update.conversationId = step.conversation_id;
    }

    const stepType = typeof step.step_type === 'string' ? step.step_type : 'unknown';
    const state = typeof step.state === 'string' ? step.state : 'ACTIVE';
    const stepIndex = typeof step.step_index === 'number' ? step.step_index : undefined;
    const durationSeconds =
      typeof step.duration_seconds === 'number' ? step.duration_seconds : undefined;

    let action = '';

    if (stepType === 'user_input') {
      action = 'Prompt received; waiting for model…';
      if (this.setPhase('thinking', ts)) {
        update.phaseChanged = true;
      }
      update.activityEvent = this.pushExternalActivity(
        'system',
        'done',
        'Prompt delivered',
        undefined,
        ts,
      );
    } else if (stepType === 'tool') {
      const toolInfo =
        step.tool_info && typeof step.tool_info === 'object'
          ? (step.tool_info as Record<string, unknown>)
          : null;
      const toolName =
        (typeof step.tool_name === 'string' && step.tool_name) ||
        (typeof toolInfo?.name === 'string' && toolInfo.name) ||
        'tool';
      const hint = extractToolTargetHint(toolInfo?.parameters);
      const toolKey = `tool:${stepIndex ?? 'anon'}`;
      const toolBrief = truncateAction(hint ? `${toolName}: ${hint}` : toolName, 90);

      let actState: ActivityState = 'active';
      let actDetail = hint || undefined;

      if (state === 'ERROR') {
        actState = 'error';
        const errObj =
          toolInfo?.error && typeof toolInfo.error === 'object'
            ? (toolInfo.error as Record<string, unknown>)
            : null;
        const errMsg =
          typeof errObj?.message === 'string' ? firstNonEmptyLine(errObj.message) : 'tool error';
        action = `Tool error (${toolName}): ${errMsg}`;
        actDetail = truncateAction(errMsg, 160);
        this.activeToolSteps.delete(toolKey);
        this.state.lastToolSummary = truncateAction(`${toolName} (error)`, 90);
        if (this.activeToolSteps.size === 0 && this.setPhase('thinking', ts)) {
          update.phaseChanged = true;
        }
      } else if (state === 'DONE') {
        actState = 'done';
        action = hint ? `Finished ${toolName}: ${hint}` : `Finished ${toolName}`;
        this.activeToolSteps.delete(toolKey);
        this.state.lastToolSummary = toolBrief;
        if (this.activeToolSteps.size === 0 && this.setPhase('thinking', ts)) {
          update.phaseChanged = true;
        }
      } else {
        actState = 'active';
        action = hint ? `Running ${toolName}: ${hint}` : `Running ${toolName}`;
        this.activeToolSteps.add(toolKey);
        this.state.lastToolSummary = toolBrief;
        if (this.setPhase('tool', ts)) {
          update.phaseChanged = true;
        }
      }

      const evt: ActivityEvent = {
        seq: this.nextActivitySeq++,
        ts,
        kind: 'tool',
        state: actState,
        label: toolName,
        detail: actDetail,
        turn: this.turn,
        step_index: stepIndex,
        duration_seconds: durationSeconds,
      };
      this.appendActivity(evt);
      update.activityEvent = evt;
    } else if (stepType === 'subagent') {
      const subInfo =
        step.subagent_info && typeof step.subagent_info === 'object'
          ? (step.subagent_info as Record<string, unknown>)
          : null;
      const subList = Array.isArray(subInfo?.subagents) ? subInfo.subagents : [];
      const firstSub =
        subList[0] && typeof subList[0] === 'object'
          ? (subList[0] as Record<string, unknown>)
          : null;
      const label = truncateAction(
        (typeof firstSub?.role === 'string' && firstSub.role) ||
          (typeof firstSub?.type_name === 'string' && firstSub.type_name) ||
          (typeof step.tool_name === 'string' && step.tool_name) ||
          'subagent',
        80,
      );
      const subKey = `subagent:${stepIndex ?? 'anon'}`;
      const subBrief = truncateAction(`subagent: ${label}`, 90);
      const actState: ActivityState =
        state === 'ERROR' ? 'error' : state === 'DONE' ? 'done' : 'active';
      action =
        state === 'ERROR'
          ? `Subagent error: ${label}`
          : state === 'DONE'
            ? `Subagent done: ${label}`
            : `Running subagent: ${label}`;
      if (state === 'DONE' || state === 'ERROR') {
        this.activeToolSteps.delete(subKey);
        this.state.lastToolSummary =
          state === 'ERROR' ? truncateAction(`subagent: ${label} (error)`, 90) : subBrief;
        if (this.activeToolSteps.size === 0 && this.setPhase('thinking', ts)) {
          update.phaseChanged = true;
        }
      } else {
        this.activeToolSteps.add(subKey);
        this.state.lastToolSummary = subBrief;
        if (this.setPhase('tool', ts)) {
          update.phaseChanged = true;
        }
      }

      const evt: ActivityEvent = {
        seq: this.nextActivitySeq++,
        ts,
        kind: 'subagent',
        state: actState,
        label,
        turn: this.turn,
        step_index: stepIndex,
        duration_seconds: durationSeconds,
      };
      this.appendActivity(evt);
      update.activityEvent = evt;
    } else if (stepType === 'agent_response') {
      const isNewResponseStep =
        stepIndex !== undefined &&
        this.activeResponseStepIndex !== null &&
        stepIndex !== this.activeResponseStepIndex;

      if (isNewResponseStep) {
        if (this.state.streamedResponse.length > 0 && !this.state.streamedResponse.endsWith('\n\n')) {
          this.state.streamedResponse += '\n\n';
        }
        this.responseCharsInCurrentStep = 0;
      }

      const hadNotStartedThisStep =
        stepIndex !== undefined
          ? this.activeResponseStepIndex !== stepIndex
          : this.responseCharsInCurrentStep === 0;

      if (typeof step.text_delta === 'string' && step.text_delta.length > 0) {
        if (this.state.streamedResponse.length < MAX_STREAMED_RESPONSE_CHARS) {
          const remaining = MAX_STREAMED_RESPONSE_CHARS - this.state.streamedResponse.length;
          this.state.streamedResponse += step.text_delta.slice(0, remaining);
        }
        this.responseCharsInCurrentStep += step.text_delta.length;
        if (stepIndex !== undefined) {
          this.activeResponseStepIndex = stepIndex;
        }

        const tail = this.state.streamedResponse.slice(-140);
        const snippet = truncateAction(tail, MAX_CURRENT_ACTION_LENGTH - 12);
        action = snippet ? `Responding: ${snippet}` : 'Generating response…';

        if (state !== 'DONE') {
          if (this.setPhase('responding', ts)) {
            update.phaseChanged = true;
          }
          // Suppress noisy per-token text_delta lines from Raw Logs so Final Response isn't duplicated.
          update.rawLogText = null;
          if (hadNotStartedThisStep) {
            const evt: ActivityEvent = {
              seq: this.nextActivitySeq++,
              ts,
              kind: 'response',
              state: 'active',
              label: 'Writing response…',
              turn: this.turn,
              step_index: stepIndex,
            };
            this.appendActivity(evt);
            update.activityEvent = evt;
          }
        } else {
          const nextPhase: StreamPhase = this.activeToolSteps.size > 0 ? 'tool' : 'thinking';
          if (this.setPhase(nextPhase, ts)) {
            update.phaseChanged = true;
          }
          update.rawLogText = JSON.stringify({
            event: 'step_update',
            step_index: stepIndex,
            state: 'DONE',
            step_type: 'agent_response',
            response_chars: this.responseCharsInCurrentStep,
            duration_seconds: durationSeconds,
          });
          const evt: ActivityEvent = {
            seq: this.nextActivitySeq++,
            ts,
            kind: 'response',
            state: 'done',
            label: 'Response segment ready',
            detail: `${this.responseCharsInCurrentStep} chars`,
            turn: this.turn,
            step_index: stepIndex,
            duration_seconds: durationSeconds,
          };
          this.appendActivity(evt);
          update.activityEvent = evt;
        }
      } else if (state === 'DONE') {
        const nextPhase: StreamPhase = this.activeToolSteps.size > 0 ? 'tool' : 'thinking';
        if (this.setPhase(nextPhase, ts)) {
          update.phaseChanged = true;
        }
        action = this.state.streamedResponse.trim()
          ? 'Drafted response segment'
          : 'Evaluating next action…';
        update.rawLogText = JSON.stringify({
          event: 'step_update',
          step_index: stepIndex,
          state: 'DONE',
          step_type: 'agent_response',
          duration_seconds: durationSeconds,
        });
        if (this.responseCharsInCurrentStep > 0) {
          const evt: ActivityEvent = {
            seq: this.nextActivitySeq++,
            ts,
            kind: 'response',
            state: 'done',
            label: 'Response segment ready',
            detail: `${this.responseCharsInCurrentStep} chars`,
            turn: this.turn,
            step_index: stepIndex,
            duration_seconds: durationSeconds,
          };
          this.appendActivity(evt);
          update.activityEvent = evt;
        }
      } else {
        if (this.activeToolSteps.size === 0 && this.setPhase('thinking', ts)) {
          update.phaseChanged = true;
        }
        action = 'Thinking / generating response…';
        update.rawLogText = null;
      }
    } else if (stepType === 'system_message') {
      action = 'Loading conversation context…';
    } else if (stepType === 'checkpoint') {
      action = 'Checkpointing state';
    } else {
      action = `Step ${stepType} (${state})`;
    }

    const truncated = truncateAction(action);
    if (truncated) {
      this.state.currentAction = truncated;
      update.currentAction = truncated;
    }
    return update;
  }

  private handleResultEvent(obj: Record<string, unknown>, ts: string): StreamParseUpdate {
    const res =
      obj.result && typeof obj.result === 'object' ? (obj.result as Record<string, unknown>) : null;
    if (!res) {
      return {};
    }

    const update: StreamParseUpdate = { hasResult: true };

    if (typeof res.conversation_id === 'string' && res.conversation_id) {
      this.state.conversationId = res.conversation_id;
      update.conversationId = res.conversation_id;
    }

    const status = typeof res.status === 'string' ? res.status : 'UNKNOWN';
    this.state.resultStatus = status;
    this.activeToolSteps.clear();
    if (this.setPhase(status === 'SUCCESS' ? 'completed' : 'failed', ts)) {
      update.phaseChanged = true;
    }

    if (typeof res.response === 'string') {
      const capped =
        res.response.length > MAX_STREAMED_RESPONSE_CHARS
          ? `${res.response.slice(0, MAX_STREAMED_RESPONSE_CHARS)}\n…[truncated]`
          : res.response;
      this.state.finalResponse = redactSecrets(capped);
    }

    if (typeof res.error === 'string' && res.error.trim()) {
      this.state.resultError = redactSecrets(res.error.trim());
    }

    if (typeof res.num_turns === 'number' && Number.isFinite(res.num_turns)) {
      this.state.numTurns = res.num_turns;
    }

    if (res.usage && typeof res.usage === 'object') {
      const u = res.usage as Record<string, unknown>;
      this.state.usage = {
        input_tokens: typeof u.input_tokens === 'number' ? u.input_tokens : undefined,
        output_tokens: typeof u.output_tokens === 'number' ? u.output_tokens : undefined,
        thinking_tokens: typeof u.thinking_tokens === 'number' ? u.thinking_tokens : undefined,
        cache_read_tokens: typeof u.cache_read_tokens === 'number' ? u.cache_read_tokens : undefined,
        total_tokens: typeof u.total_tokens === 'number' ? u.total_tokens : undefined,
      };
    }

    if (Array.isArray(res.denied_actions)) {
      this.state.deniedActions = res.denied_actions
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          action: typeof item.action === 'string' ? item.action : 'unknown',
          display_name: typeof item.display_name === 'string' ? item.display_name : undefined,
        }));
    }

    const durationSeconds =
      typeof res.duration_seconds === 'number' ? res.duration_seconds : undefined;

    // Compact raw log entry for `result`: omit the full `response` body so Final Response is not duplicated in Raw Logs.
    update.rawLogText = JSON.stringify({
      event: 'result',
      status,
      conversation_id: this.state.conversationId,
      response_chars: (this.state.finalResponse ?? '').length,
      duration_seconds: durationSeconds,
      num_turns: this.state.numTurns,
      error: this.state.resultError ?? undefined,
      denied_actions: this.state.deniedActions.length > 0 ? this.state.deniedActions : undefined,
      usage: this.state.usage ?? undefined,
    });

    let action = '';
    let actState: ActivityState = 'done';
    let actLabel = 'Completed';
    let actDetail: string | undefined;

    if (status === 'SUCCESS') {
      if (this.state.deniedActions.length > 0 && !(this.state.finalResponse ?? '').trim()) {
        const deniedList = this.state.deniedActions
          .map((d) => d.display_name || d.action)
          .join(', ');
        action = `Completed with denied permission: ${deniedList}`;
        actState = 'error';
        actLabel = 'Denied permission';
        actDetail = deniedList;
      } else {
        const dur = durationSeconds !== undefined ? `${durationSeconds.toFixed(1)}s` : 'done';
        const tokPart =
          this.state.usage?.total_tokens !== undefined
            ? ` · ${this.state.usage.total_tokens.toLocaleString()} tok`
            : '';
        action = `Completed (${dur})`;
        actLabel = 'Completed';
        actDetail = `${dur}${tokPart}`;
      }
    } else {
      const errSnippet = this.state.resultError
        ? truncateAction(firstNonEmptyLine(this.state.resultError), 160)
        : '';
      action = errSnippet ? `Ended (${status}): ${errSnippet}` : `Ended (${status})`;
      actState = 'error';
      actLabel = `Ended (${status})`;
      actDetail = errSnippet || undefined;
    }

    const evt: ActivityEvent = {
      seq: this.nextActivitySeq++,
      ts,
      kind: 'result',
      state: actState,
      label: actLabel,
      detail: actDetail,
      turn: this.turn,
      duration_seconds: durationSeconds,
    };
    this.appendActivity(evt);
    update.activityEvent = evt;

    const truncated = truncateAction(action);
    this.state.currentAction = truncated;
    update.currentAction = truncated;
    return update;
  }
}
