import assert from 'node:assert/strict';
import test from 'node:test';
import { escapeHtml, isSafeHref, renderSafeMarkdown } from '../ui/markdown.js';

test('escapeHtml neutralizes all HTML special characters', () => {
  assert.equal(
    escapeHtml(`<script attr="x" data='y'>a & b</script>`),
    '&lt;script attr=&quot;x&quot; data=&#39;y&#39;&gt;a &amp; b&lt;/script&gt;',
  );
});

test('isSafeHref allows only http(s) and safe local file:// URIs while rejecting dangerous schemes and remote SMB/UNC', () => {
  assert.equal(isSafeHref('https://example.com/docs?q=1&b=2'), true);
  assert.equal(isSafeHref('http://localhost:8080/health'), true);
  assert.equal(isSafeHref('file:///Users/alice/repo/src/index.ts'), true);
  assert.equal(isSafeHref('file:///C:/Users/Alice/repo/src/index.ts'), true);

  // Dangerous / non-allowlisted protocols
  assert.equal(isSafeHref(''), false);
  assert.equal(isSafeHref('   '), false);
  assert.equal(isSafeHref('javascript:alert(1)'), false);
  assert.equal(isSafeHref('JaVaScRiPt:alert(1)'), false);
  assert.equal(isSafeHref('vbscript:msgbox(1)'), false);
  assert.equal(isSafeHref('data:text/html,<script>alert(1)</script>'), false);
  assert.equal(isSafeHref('blob:https://example.com/1234'), false);

  // Remote host / UNC / SMB file:// leak vectors
  assert.equal(isSafeHref('file://evil.attacker.com/share/a.md'), false);
  assert.equal(isSafeHref('file:////evil.attacker.com/share/a.md'), false);
  assert.equal(isSafeHref('file:///%5c%5cevil.attacker.com/share/a.md'), false);
  assert.equal(isSafeHref('file://192.168.1.50/c$/secret.txt'), false);
});

test('renderSafeMarkdown neutralizes XSS, preserves __init__.py/parenthesized paths, renders GFM blocks, and honors disableLinks', () => {
  assert.equal(renderSafeMarkdown('   '), '<p class="md-empty">(no response text yet)</p>');

  const md = [
    '## Summary',
    '',
    'Removed ~~legacy~~ `code` with *emphasis* and **bold**.',
    '',
    '> Quote with [__init__.py](file:///repo/pkg/__init__.py) and [page](file:///repo/app/(auth)/login.tsx)',
    '',
    '---',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| `a \\| b` | escaped \\| pipe |',
    '',
    '1. First item',
    '2. Second item with [bad](JaVaScRiPt:alert(1)) and [data](data:text/html,hi) and <svg onload=alert(1)>',
  ].join('\n');

  const html = renderSafeMarkdown(md);
  assert.match(html, /<h2 class="md-h md-h2">Summary<\/h2>/);
  assert.match(html, /<(?:s|del)>legacy<\/(?:s|del)>/);
  assert.match(html, /<em>emphasis<\/em>/);
  assert.match(html, /<strong>bold<\/strong>/);
  assert.match(html, /<blockquote class="md-quote">/);
  assert.match(html, /<hr class="md-hr" \/>/);
  assert.match(html, /<ol class="md-list md-olist">/);
  assert.match(html, /<td><code>a \| b<\/code><\/td>/);
  assert.match(html, /<td>escaped \| pipe<\/td>/);
  assert.ok(html.includes('data-href="file:///repo/pkg/__init__.py"'));
  assert.ok(html.includes('data-href="file:///repo/app/(auth)/login.tsx"'));
  assert.ok(!html.includes('<strong>init</strong>'));
  assert.ok(html.includes('>__init__.py</a>'));
  assert.match(renderSafeMarkdown('Check __bold phrase__.'), /<strong>bold phrase<\/strong>\./);

  // XSS & unsafe protocol neutralization
  assert.ok(!html.includes('<svg'));
  assert.ok(html.includes('&lt;svg onload=alert(1)&gt;'));
  assert.ok(!html.includes('data-href="JaVaScRiPt:'));
  assert.ok(!html.includes('data-href="data:'));

  // disableLinks mode (Task Prompt render-only Markdown)
  const promptHtml = renderSafeMarkdown(md, { disableLinks: true });
  assert.ok(!promptHtml.includes('<a '));
  assert.ok(!promptHtml.includes('data-href='));
  assert.match(promptHtml, /<span class="md-link-disabled">__init__\.py<\/span>/);

  // Markdown images must NOT emit <img> tags (blocks external tracking pixels / SSRF)
  const imgHtml = renderSafeMarkdown('![tracker](https://evil.example/pixel.png)');
  assert.ok(!imgHtml.includes('<img'));
  assert.match(imgHtml, /<span class="md-link-disabled">\[tracker\]<\/span>/);
});

test('renderSafeMarkdown handles unclosed streaming Markdown links in linear time without ReDoS freeze (v0.8.0)', () => {
  const longPath =
    'file:///Users/haoxinyang/Documents/project/mcps/subagent-hub/src/' + 'nested/'.repeat(30) + 'worker-manager.ts';
  const streamingSample = [
    '# Streaming Audit Report',
    '',
    `- Verified [file-lock.ts](${longPath})`,
    `- Currently streaming [worker-manager.ts](${longPath}`,
  ].join('\n');

  const t0 = performance.now();
  // Simulate 40 incremental mid-link poll frames while streaming a long path without closing `)`.
  for (let cut = 20; cut < longPath.length; cut += Math.max(1, Math.floor(longPath.length / 40))) {
    const partial = `Checking [worker-manager.ts](${longPath.slice(0, cut)}`;
    const rendered = renderSafeMarkdown(partial);
    assert.ok(!rendered.includes('<a '));
  }
  const fullPartial = renderSafeMarkdown(streamingSample);
  const elapsedMs = performance.now() - t0;

  assert.ok(fullPartial.includes('data-href="file:///Users/haoxinyang/'));
  assert.ok(
    elapsedMs < 150,
    `Expected linear-time rendering across 40 mid-link streaming frames, took ${elapsedMs.toFixed(1)}ms`,
  );
});
