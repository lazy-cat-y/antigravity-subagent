import { handleLifecycleHook } from './session-hook-core.js';

async function main(): Promise<void> {
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  const out = await handleLifecycleHook(raw, { env: process.env });
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

main().catch(() => {
  process.stdout.write('{}\n');
  process.exit(0);
});
