import { createApp } from './app.js';
import { describeEnvironment, env } from './config/env.js';
import { prisma } from './lib/prisma.js';
import { startNotificationWorker, stopNotificationWorker } from './modules/notifications/dispatcher.js';
import { startSecurityMaintenance, stopSecurityMaintenance } from './modules/security/maintenance.js';
import { startAutoCancel, stopAutoCancel } from './modules/orders/auto-cancel.js';
import { startStockAlerts, stopStockAlerts } from './modules/stock-alerts/stock-alert-worker.js';
import { describeError } from './lib/safe-log.js';

console.log(`[config] ${describeEnvironment()}`);
if (!env.isProduction) {
  console.warn('[config] DEVELOPMENT MODE: not for a real shop (any website may call the API, errors show a masked summary, cookies are not HTTPS-only).');
}

const server = createApp().listen(env.port, () => {
  console.log(`DoorKart API listening on http://localhost:${env.port} (${env.nodeEnv})`);
});

// The admin panel's proxy keeps connections open and reuses them. Node closes an idle one after 5
// seconds, and a request sent on a connection closed that instant fails with a bare 500 (it showed
// up as "the server had a problem" on uploads). Keeping them open longer than the proxy does avoids it.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

// Delivers queued push notifications; safe with several instances (rows are leased).
startNotificationWorker();
// Sweeps expired rate-limit counters and audit entries past their retention.
startSecurityMaintenance();
// Cancels unconfirmed orders after the time set in Settings; safe with several instances.
startAutoCancel();
// Tells customers that a product they asked about is back; safe with several instances.
startStockAlerts();

server.on('error', (error) => {
  console.error(`The API server could not start: ${describeError(error)}`);
  process.exit(1);
});

let isShuttingDown = false;

/** Stop accepting requests, let in-flight ones finish, then release database connections. */
function shutdown(signal: string): void {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  console.log(`${signal} received, shutting down`);

  stopNotificationWorker();
  stopSecurityMaintenance();
  stopAutoCancel();
  stopStockAlerts();

  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
