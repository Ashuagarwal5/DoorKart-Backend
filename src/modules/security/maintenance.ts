import { sweepExpiredRateLimits } from '../../lib/rate-limit-store.js';
import { describeError } from '../../lib/safe-log.js';
import { sweepSecurityAudit } from './audit.service.js';

/**
 * Background housekeeping for the security tables: expired rate-limit counters every 10 minutes, and
 * audit entries past their retention once a day. Safe with several instances: each sweep is a single
 * idempotent DELETE. A failed sweep is reported and retried on the next run; it never stops the API.
 */

const RATE_LIMIT_SWEEP_MS = 10 * 60 * 1000;
const AUDIT_SWEEP_MS = 24 * 60 * 60 * 1000;
const timers: NodeJS.Timeout[] = [];

async function run(name: string, sweep: () => Promise<number>) {
  try {
    const removed = await sweep();
    if (removed > 0) console.log(`[security] ${name}: removed ${removed}`);
  } catch (error) {
    console.error(`[security] ${name} failed: ${describeError(error, { stack: false })}`);
  }
}

export function startSecurityMaintenance(): void {
  void run('expired rate limits', sweepExpiredRateLimits);
  void run('audit retention', () => sweepSecurityAudit());
  timers.push(setInterval(() => void run('expired rate limits', sweepExpiredRateLimits), RATE_LIMIT_SWEEP_MS).unref());
  timers.push(setInterval(() => void run('audit retention', () => sweepSecurityAudit()), AUDIT_SWEEP_MS).unref());
}

export function stopSecurityMaintenance(): void {
  for (const timer of timers.splice(0)) clearInterval(timer);
}
