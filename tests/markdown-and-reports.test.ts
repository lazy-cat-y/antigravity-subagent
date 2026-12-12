import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ReportWriter } from '../src/report-writer.js';
import { isSafeHref, renderSafeMarkdown } from '../ui/markdown.js';

test('renderSafeMarkdown renders headings, tables, code blocks, lists, links, and neutralizes XSS', () => {
  const md = [
    '# Audit Report',
    '',
    'Found **2 issues** in `src/index.ts` ([open](file:///repo/src/index.ts) and [docs](https://example.com)).',
    '',
    '| Severity | Type | File |',
    '| --- | --- | --- |',
    '| P0 | `string \\| undefined` | `agy-adapter.ts` \\| core |',
    '',
    '```ts',
    'const x = "<script>alert(1)</script>";',
    '```',
    '',
    '- item one with `` `double` `` ticks',
    '- [evil](javascript:alert(1)) <img src=x onerror=alert(1)>',
    '- [smb1](file://evil.attacker.com/share/diff.md) [smb2](file:////evil.attacker.com/share/diff.md)',
  ].join('\n');

  const html = renderSafeMarkdown(md);
  assert.match(html, /<h1 class="md-h md-h1">Audit Report<\/h1>/);
  assert.match(html, /<strong>2 issues<\/strong>/);
  assert.match(html, /<table class="md-table">/);
  assert.match(html, /<td><code>string \| undefined<\/code><\/td>/);
  assert.match(html, /<td><code>agy-adapter\.ts<\/code> \| core<\/td>/);
  assert.match(html, /<code>`double`<\/code>/);
  assert.match(html, /<div class="md-code-lang">ts<\/div>/);
  assert.match(html, /data-href="file:\/\/\/repo\/src\/index\.ts"/);
  assert.match(html, /data-href="https:\/\/example\.com"/);

  // Strict XSS & remote SMB neutralization (P0-3)
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img '));
  assert.ok(!html.includes('javascript:alert(1)"'));
  assert.ok(!html.includes('data-href="file://evil.attacker.com'));
  assert.ok(!html.includes('data-href="file:////evil.attacker.com'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
});

test('renderSafeMarkdown protects __tests__, __init__.py, single __snap, and parenthesized file paths from inline formatting corruption (P1-4)', () => {
  const md = [
    'See [foo.test.ts](file:///repo/src/__tests__/foo.test.ts),',
    '[__init__.py](file:///repo/pkg/__init__.py),',
    '[snap.ts](file:///repo/__snap/a.ts),',
    '[x86](file:///C:/Program%20Files%20(x86)/app/main.ts),',
    '[dash](file:///repo/app/(dashboard)/page.tsx),',
    'and [`code.ts`](file:///repo/__tests__/code.ts).',
  ].join(' ');

  const html = renderSafeMarkdown(md);
  assert.ok(html.includes('data-href="file:///repo/src/__tests__/foo.test.ts"'));
  assert.ok(html.includes('data-href="file:///repo/pkg/__init__.py"'));
  assert.ok(html.includes('data-href="file:///repo/__snap/a.ts"'));
  assert.ok(html.includes('data-href="file:///C:/Program%20Files%20(x86)/app/main.ts"'));
  assert.ok(html.includes('data-href="file:///repo/app/(dashboard)/page.tsx"'));
  assert.ok(html.includes('data-href="file:///repo/__tests__/code.ts"'));
  assert.ok(html.includes('><code>code.ts</code></a>'));
  assert.ok(!html.includes('<strong>tests</strong>'));
  assert.ok(!html.includes('<strong>snap'));

  // isSafeHref explicitly rejects remote UNC/SMB hosts and data/javascript URIs
  assert.equal(isSafeHref('file:///Users/alice/repo/a.ts'), true);
  assert.equal(isSafeHref('file:///C:/repo/a.ts'), true);
  assert.equal(isSafeHref('https://example.com/path'), true);
  assert.equal(isSafeHref('file://evil.attacker.com/share/a.ts'), false);
  assert.equal(isSafeHref('file:////evil.attacker.com/share/a.ts'), false);
  assert.equal(isSafeHref('file:///%5c%5cevil.attacker.com/share/a.ts'), false);
  assert.equal(isSafeHref('javascript:alert(1)'), false);
  assert.equal(isSafeHref('data:text/html,<script>alert(1)</script>'), false);
});

test('renderSafeMarkdown with disableLinks renders formatted Markdown for Task Prompt without clickable <a> links', () => {
  const promptMd = [
    '## Review Scope',
    '- Check **auth** in [index.ts](file:///repo/src/index.ts) and [spec](https://example.com/spec)',
    '> Note: see [other.ts](file:///repo/src/other.ts)',
  ].join('\n');

  const html = renderSafeMarkdown(promptMd, { disableLinks: true });
  assert.match(html, /<h2 class="md-h md-h2">Review Scope<\/h2>/);
  assert.match(html, /<strong>auth<\/strong>/);
  assert.match(html, /<span class="md-link-disabled">index\.ts<\/span>/);
  assert.match(html, /<span class="md-link-disabled">spec<\/span>/);
  assert.match(html, /<span class="md-link-disabled">other\.ts<\/span>/);
  assert.ok(!html.includes('<a '));
  assert.ok(!html.includes('data-href='));
});

test('ReportWriter writes redacted 0600 markdown reports, deletes single reports, and prunes evicted reports', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'subagent-hub-report-test-'));
  const writer = new ReportWriter(tmpDir);

  try {
    const p1 = await writer.writeReport({
      worker_id: 'wrk_rpt_1',
      name: 'auditor',
      chat_id: '9ad71c88b3fd',
      chat_name: 'Audit Chat',
      backend: 'agy',
      model: 'gemini-4-carbon-high',
      effort: null,
      permission_mode: 'read-only',
      cwd: tmpDir,
      status: 'completed',
      exit_code: 0,
      signal: null,
      conversation_id: 'conv-rpt-1',
      turn_count: 1,
      elapsed_ms: 4500,
      error: null,
      turns: [
        {
          turn: 1,
          prompt: 'Check API key sk-proj-1234567890abcdefghij',
          response: '## Result\nFound leaked token ghp_12345678901234567890123456 in config.',
          model: 'gemini-4-carbon-high',
          effort: null,
          permission_mode: 'read-only',
          status: 'completed',
          exit_code: 0,
          signal: null,
          started_at: new Date().toISOString(),
          finished_at: new Date().toISOString(),
          elapsed_ms: 4500,
          error: null,
          denied_actions: [],
          usage: null,
        },
      ],
      final_response: '## Result\nFound leaked token ghp_12345678901234567890123456 in config.',
    });

    const content = await fs.readFile(p1, 'utf8');
    assert.match(content, /# Subagent Report: auditor/);
    assert.match(content, /- \*\*Chat\*\*: Audit Chat \(`9ad71c88b3fd`\)/);
    assert.match(content, /## Turn 1/);
    assert.match(content, /## Result/);
    assert.ok(!content.includes('sk-proj-1234567890abcdefghij'));
    assert.ok(!content.includes('ghp_12345678901234567890123456'));
    assert.ok(content.includes('[REDACTED_API_KEY]'));
    assert.ok(content.includes('[REDACTED_GITHUB_TOKEN]'));

    if (process.platform !== 'win32') {
      const stat = await fs.stat(p1);
      assert.equal(stat.mode & 0o777, 0o600);
    }

    const p2 = await writer.writeReport({
      worker_id: 'wrk_rpt_2',
      name: 'other',
      chat_id: null,
      chat_name: null,
      backend: 'agy',
      model: null,
      effort: null,
      permission_mode: 'read-only',
      cwd: tmpDir,
      status: 'completed',
      exit_code: 0,
      signal: null,
      conversation_id: null,
      turn_count: 1,
      elapsed_ms: 1000,
      error: null,
      turns: [],
      final_response: 'Done',
    });

    const pruned = await writer.pruneReportsNotIn(new Set(['wrk_rpt_1']));
    assert.equal(pruned, 1);
    await assert.rejects(() => fs.access(p2));
    await fs.access(p1);

    await writer.deleteReport('wrk_rpt_1');
    await assert.rejects(() => fs.access(p1));

    // Concurrent writeReport followed immediately by deleteReport must serialize FIFO and NEVER resurrect file (P1-5)
    const writePromise = writer.writeReport({
      worker_id: 'wrk_race_del',
      name: 'race',
      chat_id: null,
      chat_name: null,
      backend: 'agy',
      model: null,
      effort: null,
      permission_mode: 'read-only',
      cwd: tmpDir,
      status: 'completed',
      exit_code: 0,
      signal: null,
      conversation_id: null,
      turn_count: 1,
      elapsed_ms: 100,
      error: null,
      turns: [],
      final_response: 'hello',
    });
    const deletePromise = writer.deleteReport('wrk_race_del');
    await Promise.all([writePromise, deletePromise]);
    await assert.rejects(() => fs.access(writer.getReportPath('wrk_race_del')));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('UI stylesheet preserves [hidden] display:none precedence and .jump-btn flex alignment', async () => {
  const css = await fs.readFile(
    path.resolve(process.cwd(), 'ui', 'styles.css'),
    'utf8',
  );
  assert.match(css, /\[hidden\]\s*\{[^}]*display:\s*none\s*!important;/);
  assert.match(css, /\.jump-btn\s*\{[^}]*align-self:\s*flex-end;/);
});
