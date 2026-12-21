/**
 * Starts a throwaway PostgreSQL for the test run and applies the real migrations to it,
 * so tests exercise the same schema, constraints and locking as production. Nothing here
 * touches the development database.
 */

import { execSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { stopPostgres } from '../scripts/postgres-control.js';

/**
 * Why `embedded-postgres` is imported this way (test runs only).
 *
 * Importing it installs `async-exit-hook` (embedded-postgres 18.4.0-beta.17 with async-exit-hook 2.0.1), which adds
 * listeners to process events. Its 'beforeExit' listener ends the process with an explicit `process.exit(0)`. Vitest
 * reports failed tests by setting `process.exitCode = 1` and letting the process end, so that listener turned every
 * failing run into exit code 0: `npm test`, and CI with it, passed with failing tests. Its 'exit' listener then calls
 * the library's async shutdown without the callback it needs, which crashes a passing run once 'beforeExit' is gone.
 *
 * So, in this process only, right after the import, exactly those two listeners are removed: only listeners the
 * import itself added, and only ones recognisable as async-exit-hook's. Anything else is left alone, with a warning.
 * Its signal listeners (Ctrl+C and the like) stay, so an interrupted run still stops the test database, and the
 * teardown below still stops PostgreSQL and deletes its folders. This relies on the library installing the hook when
 * it is imported, as these versions do. `npm run test:exit-code` (also run in CI) sends a failing and a passing probe
 * through this setup and fails if their exit codes are wrong, so an upgrade cannot bring the problem back unnoticed.
 */
const EXIT_EVENTS = ['beforeExit', 'exit'] as const;
const processEvents = process as unknown as NodeJS.EventEmitter;
const listenersBefore = new Map(EXIT_EVENTS.map((event) => [event, new Set(processEvents.listeners(event))]));
const { default: EmbeddedPostgres } = await import('embedded-postgres');
for (const event of EXIT_EVENTS) {
  for (const listener of processEvents.listeners(event)) {
    if (listenersBefore.get(event)?.has(listener)) continue;
    // async-exit-hook's handler for every event it watches reads its per-event filters first.
    if (String(listener).includes('eventFilters')) processEvents.removeListener(event, listener as (...args: unknown[]) => void);
    else console.warn(`[test setup] embedded-postgres added an unexpected '${event}' listener; it was left in place.`);
  }
}

const DATABASE = 'buynest_test';

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === 'object') {
          resolve(address.port);
        } else {
          reject(new Error('Could not find a free port'));
        }
      });
    });
  });
}

export default async function setup() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'buynest-test-pg-'));
  const port = await getFreePort();

  const postgres = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres',
    port,
    // Teardown below stops the server and removes the folder itself.
    persistent: true,
    // The real database is UTF-8; without this a Windows machine defaults to a legacy code page.
    initdbFlags: ['--encoding=UTF8'],
    onLog: () => {},
    onError: () => {},
  });

  await postgres.initialise();
  await postgres.start();
  await postgres.createDatabase(DATABASE);

  // Set before the test workers start, so the app under test connects to this database.
  process.env['DATABASE_URL'] = `postgresql://postgres:postgres@localhost:${port}/${DATABASE}`;
  process.env['NODE_ENV'] = 'test';
  // One allowed admin origin, so tests can check that other origins are refused.
  process.env['CORS_ORIGINS'] = 'http://localhost:3000';
  // Uploaded files go to a throwaway folder, never the real uploads directory.
  const uploadDir = mkdtempSync(path.join(os.tmpdir(), 'buynest-test-uploads-'));
  process.env['UPLOAD_DIR'] = uploadDir;
  // A fixed key for tests only: secrets saved during a run are unreadable afterwards anyway.
  process.env['SECRETS_KEY'] = Buffer.alloc(32, 7).toString('base64');

  execSync('npx prisma migrate deploy', {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: process.env,
    stdio: 'pipe',
  });

  return async () => {
    await stopPostgres(postgres, dataDir);
    // Windows keeps the data files locked for a moment after PostgreSQL exits, so retry.
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    await rm(uploadDir, { recursive: true, force: true });
  };
}
