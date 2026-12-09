import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { build } from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const testsDir = path.join(rootDir, 'tests');
const outDir = path.join(rootDir, '.test-build');

await fs.rm(outDir, { recursive: true, force: true });
await fs.mkdir(outDir, { recursive: true });

const entries = (await fs.readdir(testsDir))
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => path.join(testsDir, name));

if (entries.length === 0) {
  console.error('No *.test.ts files found in tests/.');
  process.exit(1);
}

await build({
  entryPoints: entries,
  outdir: outDir,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  outExtension: { '.js': '.mjs' },
  sourcemap: 'inline',
  banner: {
    js: [
      "import { createRequire as __createRequire } from 'node:module';",
      'const require = __createRequire(import.meta.url);',
    ].join('\n'),
  },
});

const builtFiles = (await fs.readdir(outDir))
  .filter((name) => name.endsWith('.test.mjs'))
  .sort()
  .map((name) => path.join(outDir, name));

const result = spawnSync(process.execPath, ['--test', ...builtFiles], {
  stdio: 'inherit',
  windowsHide: true,
});

process.exit(result.status ?? 1);
