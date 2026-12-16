import { createApp } from './app.js';
import { env } from './config/env.js';
import { prisma } from './lib/prisma.js';
import { startNotificationWorker, stopNotificationWorker } from './modules/notifications/dispatcher.js';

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

server.on('error', (error) => {
  console.error('The API server could not start', error);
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

  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
