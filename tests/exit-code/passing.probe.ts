import { expect, it } from 'vitest';

// Run only by `npm run test:exit-code`, which expects this run to end with exit code 0.
it('passes, so the run must end with exit code 0', () => {
  expect(1 + 1).toBe(2);
});
