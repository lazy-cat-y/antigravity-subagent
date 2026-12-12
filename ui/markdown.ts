/**
 * XSS-safe Markdown-to-HTML renderer backed by `markdown-it` (`html: false`).
 *
 * Security & streaming guarantees:
 * - Linear-time token scanner (eliminates O(2^N) regex backtracking freezes on unclosed streaming links).
 * - `html: false` escapes all raw HTML tags (`<script>`, `<svg>`, `<img>`, etc.) by default.
 * - Custom `validateLink` + `link_open` allowlists only `http:`, `https:`, and safe local `file:///` URIs
 *   (blocking `javascript:`, `vbscript:`, `data:`, and remote SMB/UNC `file://host/share`), routing
 *   clicks through `data-href` instead of direct navigation.
 * - Images render as inert labels (no external `<img>` fetches or tracking pixels in the side pane).
 * - Preserves Python/JS dunder filenames like `__init__.py` from CommonMark `__` emphasis mangling.
 */

import MarkdownIt from 'markdown-it';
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

interface RenderEnv {
  [key: PropertyKey]: unknown;
  disableLinks: boolean;
}

const DUNDER_FILENAME_RE = /^__[A-Za-z0-9]+__\.[A-Za-z0-9]+/;

function createMarkdownRenderer() {
  const md = new MarkdownIt('default', {
    html: false,
    xhtmlOut: false,
    breaks: true,
    linkify: false,
    typographer: false,
  });

  // Strict link protocol allowlist (enables safe local file:/// while blocking javascript:/data:/SMB).
  md.validateLink = (url: string) => isSafeHref(url);

  // Preserve filenames like `__init__.py` without letting CommonMark turn `__init__` into bold.
  md.inline.ruler.before('emphasis', 'dunder_filename', (state, silent) => {
    const pos = state.pos;
    if (state.src.charCodeAt(pos) !== 0x5f /* _ */ || state.src.charCodeAt(pos + 1) !== 0x5f) {
      return false;
    }
    if (pos > 0 && /[A-Za-z0-9_]/.test(state.src[pos - 1]!)) {
      return false;
    }
    const match = DUNDER_FILENAME_RE.exec(state.src.slice(pos));
    if (!match) {
      return false;
    }
    if (!silent) {
      const token = state.push('text', '', 0);
      token.content = match[0];
    }
    state.pos += match[0].length;
    return true;
  });

  // Add side-pane typography CSS classes on standard block elements.
  md.renderer.rules.heading_open = (tokens, idx, options, _env, self) => {
    const token = tokens[idx]!;
    const level = token.tag.slice(1);
    token.attrJoin('class', `md-h md-h${level}`);
    return self.renderToken(tokens, idx, options);
  };

  md.renderer.rules.paragraph_open = (tokens, idx, options, _env, self) => {
    tokens[idx]!.attrJoin('class', 'md-p');
    return self.renderToken(tokens, idx, options);
  };

  md.renderer.rules.blockquote_open = (tokens, idx, options, _env, self) => {
    tokens[idx]!.attrJoin('class', 'md-quote');
    return self.renderToken(tokens, idx, options);
  };

  md.renderer.rules.bullet_list_open = (tokens, idx, options, _env, self) => {
    tokens[idx]!.attrJoin('class', 'md-list');
    return self.renderToken(tokens, idx, options);
  };

  md.renderer.rules.ordered_list_open = (tokens, idx, options, _env, self) => {
    tokens[idx]!.attrJoin('class', 'md-list md-olist');
    return self.renderToken(tokens, idx, options);
  };

  md.renderer.rules.hr = () => '<hr class="md-hr" />';

  md.renderer.rules.table_open = () => '<div class="md-table-wrap"><table class="md-table">';
  md.renderer.rules.table_close = () => '</table></div>';

  md.renderer.rules.fence = (tokens, idx) => {
    const token = tokens[idx]!;
    const info = token.info.trim().split(/\s+/)[0] ?? '';
    const lang = /^[A-Za-z0-9._+-]+$/.test(info) ? info : '';
    const code = token.content.endsWith('\n') ? token.content.slice(0, -1) : token.content;
    const langBadge = lang ? `<div class="md-code-lang">${escapeHtml(lang)}</div>` : '';
    return `<div class="md-code-block">${langBadge}<pre><code>${escapeHtml(code)}</code></pre></div>`;
  };

  md.renderer.rules.code_block = (tokens, idx) => {
    const token = tokens[idx]!;
    const code = token.content.endsWith('\n') ? token.content.slice(0, -1) : token.content;
    return `<div class="md-code-block"><pre><code>${escapeHtml(code)}</code></pre></div>`;
  };

  md.renderer.rules.link_open = (tokens, idx, _options, env) => {
    const renderEnv = env as RenderEnv | undefined;
    if (renderEnv?.disableLinks) {
      return '<span class="md-link-disabled">';
    }
    const rawHref = String(tokens[idx]!.attrGet('href') ?? '');
    if (!isSafeHref(rawHref)) {
      return '<span class="md-link-disabled">';
    }
    const isFile = rawHref.trim().toLowerCase().startsWith('file:');
    const cls = isFile ? 'md-link md-link-file' : 'md-link';
    const safeAttr = escapeHtml(rawHref);
    return `<a href="#" class="${cls}" data-href="${safeAttr}" title="${safeAttr}">`;
  };

  md.renderer.rules.link_close = (tokens, idx, _options, env) => {
    const renderEnv = env as RenderEnv | undefined;
    if (renderEnv?.disableLinks) {
      return '</span>';
    }
    // Walk back to matching link_open to stay balanced even if link_open downgraded to <span>.
    let depth = 0;
    for (let j = idx - 1; j >= 0; j -= 1) {
      const t = tokens[j]!;
      if (t.type === 'link_close') depth += 1;
      else if (t.type === 'link_open') {
        if (depth === 0) {
          const rawHref = String(t.attrGet('href') ?? '');
          return isSafeHref(rawHref) ? '</a>' : '</span>';
        }
        depth -= 1;
      }
    }
    return '</a>';
  };

  // Never emit <img> elements from untrusted model output (prevents remote pixel tracking / SSRF).
  md.renderer.rules.image = (tokens, idx) => {
    const token = tokens[idx]!;
    const alt = token.content?.trim() || 'image';
    return `<span class="md-link-disabled">[${escapeHtml(alt)}]</span>`;
  };

  return md;
}

const markdownRenderer = createMarkdownRenderer();

export function renderSafeMarkdown(
  markdown: string,
  options: RenderMarkdownOptions = {},
): string {
  const normalized = markdown.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    return '<p class="md-empty">(no response text yet)</p>';
  }
  const env: RenderEnv = {
    disableLinks: Boolean(options.disableLinks),
  };
  return markdownRenderer.render(normalized, env).trim();
}
