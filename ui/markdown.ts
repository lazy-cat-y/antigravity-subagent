/**
 * Lightweight, zero-dependency, XSS-safe Markdown-to-HTML renderer (~2 KB gzipped).
 * Escapes all raw HTML first so untrusted model output can never inject scripts or unsafe tags.
 */

import { isSafeFileUri } from './state.js';

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export function isSafeHref(rawHref: string): boolean {
  const trimmed = rawHref.trim();
  if (!trimmed) {
    return false;
  }
  try {
    const url = new URL(trimmed);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      return true;
    }
    if (url.protocol === 'file:') {
      return isSafeFileUri(trimmed);
    }
    return false;
  } catch {
    return false;
  }
}

export interface RenderMarkdownOptions {
  /** When true, renders Markdown links as plain non-clickable text (used for Task Prompt). */
  disableLinks?: boolean;
}

function applyInlineFormatting(input: string): string {
  let out = input;
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(
    /(?<![\w/\\])__([^_\s][^_\n]*?[^_\s]|[^_\s])__(?!(?:[\w/\\]|\.\w))/g,
    '<strong>$1</strong>',
  );
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, '<em>$1</em>');
  out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  return out;
}

function renderInline(raw: string, options: RenderMarkdownOptions = {}): string {
  // 1. Extract inline code spans (supports single and multi-backtick spans like `` `code` ``).
  const codeSpans: string[] = [];
  let text = raw.replace(/(`+)(?!`)([^\n]+?)(?<!`)\1(?!`)/g, (_m, _ticks: string, code: string) => {
    const trimmed =
      code.length >= 2 && code.startsWith(' ') && code.endsWith(' ') && code.trim().length > 0
        ? code.slice(1, -1)
        : code;
    const idx = codeSpans.push(`<code>${escapeHtml(trimmed)}</code>`) - 1;
    return `\u0000CODE${idx}\u0000`;
  });

  text = escapeHtml(text);

  // 2. Extract and protect [label](url) links (supporting one level of balanced parentheses in URLs)
  //    BEFORE bold/italic/strikethrough regexes so paths like `__tests__` or `__init__.py` inside
  //    data-href / title attributes are never corrupted.
  const linkSpans: string[] = [];
  text = text.replace(
    /\[([^\]]+)\]\(((?:[^()\s]+|\([^()\s]*\))+)\)/g,
    (_m, label: string, href: string) => {
      const formattedLabel = applyInlineFormatting(label);
      const unescapedHref = href.replaceAll('&amp;', '&');
      let rendered: string;
      if (options.disableLinks) {
        rendered = `<span class="md-link-disabled">${formattedLabel}</span>`;
      } else if (!isSafeHref(unescapedHref)) {
        rendered = `${formattedLabel} (${href})`;
      } else {
        const isFile = unescapedHref.trim().toLowerCase().startsWith('file:');
        const cls = isFile ? 'md-link md-link-file' : 'md-link';
        const safeAttr = escapeHtml(unescapedHref);
        rendered = `<a href="#" class="${cls}" data-href="${safeAttr}" title="${safeAttr}">${formattedLabel}</a>`;
      }
      const idx = linkSpans.push(rendered) - 1;
      return `\u0000LINK${idx}\u0000`;
    },
  );

  // 3. Apply bold, italic, and strikethrough to remaining non-link, non-code text.
  text = applyInlineFormatting(text);

  // 4. Restore protected links first, then inline code spans (including code inside link labels).
  text = text.replace(/\u0000LINK(\d+)\u0000/g, (_m, idxStr: string) => {
    return linkSpans[Number(idxStr)] ?? '';
  });
  text = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, idxStr: string) => {
    return codeSpans[Number(idxStr)] ?? '';
  });

  return text;
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) {
    trimmed = trimmed.slice(0, -1);
  }

  const cells: string[] = [];
  let current = '';
  let codeFenceLen = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;

    if (ch === '`') {
      let run = 1;
      while (i + run < trimmed.length && trimmed[i + run] === '`') {
        run += 1;
      }
      if (codeFenceLen === 0) {
        codeFenceLen = run;
      } else if (codeFenceLen === run) {
        codeFenceLen = 0;
      }
      current += trimmed.slice(i, i + run);
      i += run - 1;
      continue;
    }

    if (codeFenceLen === 0 && ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }

    if (codeFenceLen === 0 && ch === '|') {
      cells.push(current.trim());
      current = '';
      continue;
    }

    current += ch;
  }

  cells.push(current.trim());
  return cells;
}

export function renderSafeMarkdown(
  markdown: string,
  options: RenderMarkdownOptions = {},
): string {
  const normalized = markdown.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return '<p class="md-empty">(no response text yet)</p>';
  }

  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block ```lang
    const fenceMatch = /^\s*(`{3,}|~{3,})\s*([A-Za-z0-9._+-]*)\s*$/.exec(line);
    if (fenceMatch) {
      const fence = fenceMatch[1]!;
      const lang = fenceMatch[2] || '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`).test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const langBadge = lang ? `<div class="md-code-lang">${escapeHtml(lang)}</div>` : '';
      blocks.push(
        `<div class="md-code-block">${langBadge}<pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`,
      );
      continue;
    }

    // Heading #..######
    const headingMatch = /^\s*(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      blocks.push(
        `<h${level} class="md-h md-h${level}">${renderInline(headingMatch[2]!, options)}</h${level}>`,
      );
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push('<hr class="md-hr" />');
      i += 1;
      continue;
    }

    // GFM Table
    if (line.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      const headers = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i]!.trim() && lines[i]!.includes('|')) {
        rows.push(splitTableRow(lines[i]!));
        i += 1;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h, options)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows
        .map(
          (row) =>
            `<tr>${headers
              .map((_h, idx) => `<td>${renderInline(row[idx] ?? '', options)}</td>`)
              .join('')}</tr>`,
        )
        .join('')}</tbody>`;
      blocks.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push(
        `<blockquote class="md-quote">${renderSafeMarkdown(quoteLines.join('\n'), options)}</blockquote>`,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        let itemText = lines[i]!.replace(/^\s*[-*+]\s+/, '');
        i += 1;
        while (
          i < lines.length &&
          lines[i]!.trim() &&
          !/^\s*(?:[-*+]\s+|\d+\.\s+|#{1,6}\s+|```|~~~|>|---+|\*\*\*+)/.test(lines[i]!) &&
          /^\s{2,}/.test(lines[i]!)
        ) {
          itemText += ` ${lines[i]!.trim()}`;
          i += 1;
        }
        items.push(`<li>${renderInline(itemText, options)}</li>`);
      }
      blocks.push(`<ul class="md-list">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        let itemText = lines[i]!.replace(/^\s*\d+\.\s+/, '');
        i += 1;
        while (
          i < lines.length &&
          lines[i]!.trim() &&
          !/^\s*(?:[-*+]\s+|\d+\.\s+|#{1,6}\s+|```|~~~|>|---+|\*\*\*+)/.test(lines[i]!) &&
          /^\s{2,}/.test(lines[i]!)
        ) {
          itemText += ` ${lines[i]!.trim()}`;
          i += 1;
        }
        items.push(`<li>${renderInline(itemText, options)}</li>`);
      }
      blocks.push(`<ol class="md-list md-olist">${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (collect consecutive non-block lines)
    const paraLines: string[] = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !/^\s*(?:```|~~~|#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s?|---+|\*\*\*+|___+)/.test(lines[i]!) &&
      !(lines[i]!.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]!))
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push(
      `<p class="md-p">${paraLines.map((l) => renderInline(l, options)).join('<br />')}</p>`,
    );
  }

  return blocks.join('');
}
