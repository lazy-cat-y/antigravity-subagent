import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BoundedLogBuffer,
  DEFAULT_LOG_CAPACITY,
  MAX_SINGLE_LOG_LINE_CHARS,
} from '../src/ring-buffer.js';

test('BoundedLogBuffer defaults to 500 lines and evicts oldest FIFO', () => {
  assert.equal(DEFAULT_LOG_CAPACITY, 500);
  const buf = new BoundedLogBuffer();

  for (let i = 1; i <= 620; i += 1) {
    buf.push(i % 2 === 0 ? 'stderr' : 'stdout', `line-${i}`);
  }

  assert.equal(buf.size, 500);
  assert.equal(buf.totalCount, 620);
  assert.equal(buf.droppedCount, 120);

  const all = buf.getAll();
  assert.equal(all.length, 500);
  assert.equal(all[0]?.seq, 121);
  assert.equal(all[0]?.text, 'line-121');
  assert.equal(all[499]?.seq, 620);
  assert.equal(all[499]?.text, 'line-620');

  const tail30 = buf.getTail(30);
  assert.equal(tail30.length, 30);
  assert.equal(tail30[0]?.seq, 591);
  assert.equal(tail30[29]?.seq, 620);
});

test('BoundedLogBuffer truncates excessively long individual lines', () => {
  const buf = new BoundedLogBuffer(10);
  const huge = 'x'.repeat(MAX_SINGLE_LOG_LINE_CHARS + 500);
  const entry = buf.push('stdout', huge);

  assert.equal(entry.text.length, MAX_SINGLE_LOG_LINE_CHARS);
  assert.ok(entry.text.endsWith('…'));
});

test('BoundedLogBuffer redacts API keys, bearer tokens, AWS STS, GitLab, HF tokens, URL Basic Auth, and URL query secrets before buffering', () => {
  const buf = new BoundedLogBuffer(10);
  const entry = buf.push(
    'stderr',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abcdef123456 key=sk-proj-1234567890abcdef1234 aws=ASIAIOSFODNN7EXAMPLE gl=glpat-1234567890abcdefghij hf=hf_1234567890abcdefghij https://alice:superpass99@api.example.com?token=secret123&ok=1',
  );

  assert.ok(!entry.text.includes('eyJhbGciOiJIUzI1NiJ9'));
  assert.ok(!entry.text.includes('sk-proj-1234567890abcdef1234'));
  assert.ok(!entry.text.includes('ASIAIOSFODNN7EXAMPLE'));
  assert.ok(!entry.text.includes('glpat-1234567890abcdefghij'));
  assert.ok(!entry.text.includes('hf_1234567890abcdefghij'));
  assert.ok(!entry.text.includes('superpass99'));
  assert.ok(!entry.text.includes('secret123'));
  assert.ok(entry.text.includes('https://[REDACTED]@api.example.com'));
  assert.ok(entry.text.includes('[REDACTED_AWS_KEY]'));
  assert.ok(entry.text.includes('[REDACTED_GITLAB_TOKEN]'));
  assert.ok(entry.text.includes('[REDACTED_HF_TOKEN]'));
});

test('BoundedLogBuffer.getAfterSeqWithGap returns O(1) incremental slices and detects ring overflow gaps', () => {
  const buf = new BoundedLogBuffer(5);
  for (let i = 1; i <= 4; i += 1) {
    buf.push('stdout', `line-${i}`);
  }

  const inc1 = buf.getAfterSeqWithGap(2);
  assert.equal(inc1.gap, 0);
  assert.deepEqual(
    inc1.entries.map((e) => e.seq),
    [3, 4],
  );

  const caughtUp = buf.getAfterSeqWithGap(4);
  assert.equal(caughtUp.gap, 0);
  assert.deepEqual(caughtUp.entries, []);

  // Push 10 more lines so seq 1..9 are evicted and buffer holds 10..14
  for (let i = 5; i <= 14; i += 1) {
    buf.push('stdout', `line-${i}`);
  }
  const gapped = buf.getAfterSeqWithGap(4);
  assert.equal(gapped.gap, 5); // seq 5, 6, 7, 8, 9 dropped!
  assert.deepEqual(
    gapped.entries.map((e) => e.seq),
    [10, 11, 12, 13, 14],
  );
});
