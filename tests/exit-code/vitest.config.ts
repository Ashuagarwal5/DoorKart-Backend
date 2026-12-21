import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

/**
 * Used only by `npm run test:exit-code` (scripts/check-test-exit-code.ts). Runs one probe file, chosen with
 * EXIT_CODE_PROBE, through the real test setup (a throwaway PostgreSQL, the migrations, the teardown), so the run's
 * exit code shows whether a failed test still fails the test command. The probes end in `.probe.ts`, so the normal
 * suite (tests/**\/*.test.ts) never runs them.
 */
export default defineConfig({
  test: {
    root: fileURLToPath(new URL('../..', import.meta.url)),
    include: [process.env['EXIT_CODE_PROBE'] ?? 'tests/exit-code/passing.probe.ts'],
    globalSetup: ['tests/global-setup.ts'],
    hookTimeout: 120_000,
  },
});
