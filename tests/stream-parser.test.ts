import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AgyStreamParser,
  LineSplitter,
  MAX_CURRENT_ACTION_LENGTH,
  truncateAction,
} from '../src/stream-parser.js';

test('LineSplitter handles partial chunks, CRLF, and trailing flush', () => {
  const splitter = new LineSplitter();
  assert.deepEqual(splitter.push('{"a":1}\r\n{"b":'), ['{"a":1}']);
  assert.deepEqual(splitter.push('2}\n{"c":3}'), ['{"b":2}']);
  assert.deepEqual(splitter.flush(), ['{"c":3}']);
  assert.deepEqual(splitter.flush(), []);
});

test('AgyStreamParser deterministically extracts init, tool, subagent, agent_response, and result actions', () => {
  const parser = new AgyStreamParser();

  parser.handleStdoutLine(
    JSON.stringify({
      event: 'init',
      conversation_id: 'conv-123',
      init: {
        model: 'gemini-4-carbon-low',
        cwd: '/repo',
        permission_mode: 'request-review',
      },
    }),
  );
  assert.equal(parser.state.conversationId, 'conv-123');
  assert.equal(parser.state.effectiveModel, 'gemini-4-carbon-low');
  assert.match(parser.state.currentAction, /Initialized \(gemini-4-carbon-low · request-review\)/);

  parser.handleStdoutLine(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: {
          name: 'read_file',
          parameters: { Path: '/repo/src/index.ts' },
        },
      },
    }),
  );
  assert.equal(parser.state.currentAction, 'Running read_file: /repo/src/index.ts');

  parser.handleStdoutLine(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: {
          name: 'run_command',
          error: { type: 'TOOL_ERROR', message: 'permission check failed\nsecond line' },
        },
      },
    }),
  );
  assert.equal(
    parser.state.currentAction,
    'Tool error (run_command): permission check failed',
  );

  parser.handleStdoutLine(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'ACTIVE',
        step_type: 'subagent',
        tool_name: 'invoke_subagent',
        subagent_info: {
          subagents: [{ type_name: 'research', role: 'Diff Auditor' }],
        },
      },
    }),
  );
  assert.equal(parser.state.currentAction, 'Running subagent: Diff Auditor');

  parser.handleStdoutLine(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 4,
        state: 'ACTIVE',
        step_type: 'agent_response',
        text_delta: 'Audit passed with ',
      },
    }),
  );
  parser.handleStdoutLine(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 4,
        state: 'DONE',
        step_type: 'agent_response',
        text_delta: 'zero issues.',
      },
    }),
  );
  assert.equal(parser.state.streamedResponse, 'Audit passed with zero issues.');
  assert.equal(parser.state.currentAction, 'Responding: Audit passed with zero issues.');

  parser.handleStdoutLine(
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'conv-123',
        status: 'SUCCESS',
        response: 'Audit passed with zero issues.\n',
        duration_seconds: 2.34,
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      },
    }),
  );
  assert.equal(parser.state.resultStatus, 'SUCCESS');
  assert.equal(parser.state.finalResponse, 'Audit passed with zero issues.\n');
  assert.equal(parser.state.usage?.total_tokens, 120);
  assert.equal(parser.state.currentAction, 'Completed (2.3s)');
});

test('AgyStreamParser truncates long current_action cleanly and captures denied_actions', () => {
  const longText = `line1\n   line2   ${'A'.repeat(250)}`;
  const truncated = truncateAction(longText);
  assert.equal(truncated.length, MAX_CURRENT_ACTION_LENGTH);
  assert.ok(!truncated.includes('\n'));
  assert.ok(truncated.endsWith('…'));

  const parser = new AgyStreamParser();
  parser.handleStdoutLine(
    JSON.stringify({
      event: 'result',
      result: {
        status: 'SUCCESS',
        response: '',
        denied_actions: [{ action: 'command', display_name: 'Bash' }],
      },
    }),
  );
  assert.equal(parser.state.deniedActions.length, 1);
  assert.equal(parser.state.deniedActions[0]?.display_name, 'Bash');
  assert.match(parser.state.currentAction, /denied permission: Bash/);

  // Tool URL / command target hints must redact embedded credentials.
  parser.handleStdoutLine(
    JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 5,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: {
          name: 'run_command',
          parameters: {
            CommandLine: 'curl -H "Authorization: Bearer super_secret_token_999" https://x.test?api_key=abc12345',
          },
        },
      },
    }),
  );
  assert.ok(!parser.state.currentAction.includes('super_secret_token_999'));
  assert.ok(!parser.state.currentAction.includes('abc12345'));
  assert.ok(parser.state.currentAction.includes('[REDACTED]'));
});

test('AgyStreamParser suppresses per-token text_delta and omits result.response from rawLogText while emitting clean Activity events', () => {
  const parser = new AgyStreamParser();

  const initUpd = parser.handleStdoutLine(
    JSON.stringify({
      event: 'init',
      conversation_id: 'c-act',
      init: { model: 'gemini-4-carbon-low', permission_mode: 'request-review', tools: ['a', 'b'] },
    }),
  );
  assert.ok(initUpd.rawLogText && !initUpd.rawLogText.includes('"tools":['));
  assert.equal(initUpd.activityEvent?.kind, 'init');

  const delta1 = parser.handleStdoutLine(
    JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hello ' },
    }),
  );
  assert.equal(delta1.rawLogText, null);
  assert.equal(delta1.activityEvent?.kind, 'response');

  const delta2 = parser.handleStdoutLine(
    JSON.stringify({
      event: 'step_update',
      step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'world' },
    }),
  );
  assert.equal(delta2.rawLogText, null);
  assert.equal(delta2.activityEvent, undefined);

  const resUpd = parser.handleStdoutLine(
    JSON.stringify({
      event: 'result',
      result: {
        conversation_id: 'c-act',
        status: 'SUCCESS',
        response: 'SUPER_LONG_FINAL_RESPONSE_BODY_SHOULD_NOT_BE_IN_RAW_LOGS',
        duration_seconds: 1.5,
      },
    }),
  );
  assert.ok(resUpd.rawLogText && !resUpd.rawLogText.includes('SUPER_LONG_FINAL_RESPONSE_BODY'));
  assert.equal(parser.state.finalResponse, 'SUPER_LONG_FINAL_RESPONSE_BODY_SHOULD_NOT_BE_IN_RAW_LOGS');
  assert.equal(parser.getActivity().length, 3);
});

test('AgyStreamParser redacts secrets inside result.error before emitting ActivityEvent (P2-1)', () => {
  const parser = new AgyStreamParser();
  const upd = parser.handleStdoutLine(
    JSON.stringify({
      event: 'result',
      result: {
        status: 'ERROR',
        error: 'Auth failed for glpat-1234567890abcdefghij and Bearer super_secret_token_999',
      },
    }),
  );
  assert.ok(!parser.state.resultError?.includes('glpat-1234567890abcdefghij'));
  assert.ok(!parser.state.resultError?.includes('super_secret_token_999'));
  assert.ok(!upd.activityEvent?.detail?.includes('glpat-1234567890abcdefghij'));
  assert.ok(!upd.activityEvent?.detail?.includes('super_secret_token_999'));
  assert.ok(upd.activityEvent?.detail?.includes('[REDACTED_GITLAB_TOKEN]'));
});

test('LineSplitter enforces maximum line buffer size to prevent OOM on unterminated huge output', () => {
  const splitter = new LineSplitter(64);
  const out = splitter.push('A'.repeat(200));
  assert.equal(out.length, 1);
  assert.ok(out[0]!.endsWith('…[truncated]'));
  assert.deepEqual(splitter.flush(), []);
});
