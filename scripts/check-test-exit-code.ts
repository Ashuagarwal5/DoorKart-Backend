/**
 * `npm run test:exit-code` (also run in CI): makes sure a failing backend test still fails the test command.
 *
 * The test setup starts a throwaway PostgreSQL through `embedded-postgres`, whose `async-exit-hook` would otherwise
 * end the process with exit code 0 even when tests failed (see tests/global-setup.ts). This runs two probe files
 * through the real setup, each in its own Vitest process, and checks their exit codes: the failing probe must end
 * non-zero, the passing probe with 0. If either is wrong, this exits non-zero and prints that run's output. It does
 * not import embedded-postgres itself, so its own exit code can be trusted.
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const backend = path.resolve(import.meta.dirname, '..');
const vitest = path.join(backend, 'node_modules', 'vitest', 'vitest.mjs');

function runProbe(file: string) {
  const result = spawnSync(process.execPath, [vitest, 'run', '--config', 'tests/exit-code/vitest.config.ts'], {
    cwd: backend,
    env: { ...process.env, EXIT_CODE_PROBE: `tests/exit-code/${file}` },
    encoding: 'utf8',
  });
  return { file, status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

const failing = runProbe('failing.probe.ts');
const passing = runProbe('passing.probe.ts');
const failingOk = failing.status !== null && failing.status !== 0;
const passingOk = passing.status === 0;

console.log(`[test:exit-code] ${failing.file}: exit ${failing.status} (expected non-zero) ${failingOk ? 'OK' : 'WRONG'}`);
console.log(`[test:exit-code] ${passing.file}: exit ${passing.status} (expected 0) ${passingOk ? 'OK' : 'WRONG'}`);
for (const run of [failingOk ? null : failing, passingOk ? null : passing]) {
  if (run) console.log(`\n----- output of ${run.file} -----\n${run.output}`);
}
process.exit(failingOk && passingOk ? 0 : 1);
