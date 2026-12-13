import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
// The issue-bound explicit acceptance run is stronger than the general
// fixture suite, which also runs on CI checkouts without model weights.
if (args.some((arg) => arg.replaceAll('\\', '/').split('/').at(-1) === 'audit-clear-reader-recovery.test.ts')) {
  await import('./verify-clear-recovery-models.mjs');
}

const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
const run = spawnSync(process.execPath, [vitest, 'run', ...args], { stdio: 'inherit' });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
