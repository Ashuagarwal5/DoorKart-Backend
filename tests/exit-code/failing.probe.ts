import { expect, it } from 'vitest';

// Fails on purpose. Run only by `npm run test:exit-code`, which expects this run to end with a non-zero exit code.
it('fails on purpose, so the run must end with a non-zero exit code', () => {
  expect('a failing test fails the test command').toBe('a failing test is ignored');
});
