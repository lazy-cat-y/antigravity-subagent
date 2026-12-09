import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

await fs.mkdir(distDir, { recursive: true });

// Rename Vite's single-file output index.html -> app.html if present.
const builtIndexHtml = path.join(distDir, 'index.html');
const targetAppHtml = path.join(distDir, 'app.html');
try {
  await fs.access(builtIndexHtml);
  await fs.rename(builtIndexHtml, targetAppHtml);
} catch {
  // Verify dist/app.html exists so broken UI builds never slip through silently.
  try {
    await fs.access(targetAppHtml);
  } catch {
    throw new Error(
      `Expected UI bundle at ${targetAppHtml} (run "npm run build:ui" before "npm run build:server").`,
    );
  }
}

await build({
  entryPoints: [path.join(rootDir, 'src', 'index.ts')],
  outfile: path.join(distDir, 'server.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: false,
  minify: false,
  banner: {
    js: [
      '#!/usr/bin/env node',
      "import { createRequire as __createRequire } from 'node:module';",
      'const require = __createRequire(import.meta.url);',
    ].join('\n'),
  },
  logLevel: 'info',
});

await build({
  entryPoints: [path.join(rootDir, 'src', 'session-hook.ts')],
  outfile: path.join(distDir, 'session-hook.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: false,
  minify: false,
  banner: {
    js: '#!/usr/bin/env node',
  },
  logLevel: 'info',
});

console.log('Built dist/server.mjs and dist/session-hook.mjs successfully.');
