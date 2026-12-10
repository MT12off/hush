'use strict';

/**
 * Prove that a real call can go through your TURN relay.
 *
 *   npm run test:turn
 *
 * Reads TURN_URLS / TURN_SECRET (from .env or the environment), starts the app
 * in relay-only mode and runs the normal end-to-end call. It passes only if the
 * browser actually picks a relay candidate and audio RTP flows across it — which
 * means coturn is reachable, the shared secret matches and the credentials work.
 */

process.env.E2E_RELAY = '1';

if (!process.env.TURN_URLS || !process.env.TURN_SECRET) {
  if (typeof process.loadEnvFile === 'function') {
    try {
      process.loadEnvFile();
    } catch {
      /* handled below */
    }
  }
}

if (!process.env.TURN_URLS || !process.env.TURN_SECRET) {
  console.error(
    [
      'TURN is not configured, so there is nothing to relay through.',
      '',
      'Set these first (see .env.example and DEPLOY.md step 5):',
      '  TURN_URLS=turn:your-turn-host:3478?transport=udp',
      '  TURN_SECRET=<the static-auth-secret from coturn>',
      '',
      'Check reachability first: npm run turn:check',
    ].join('\n')
  );
  process.exit(2);
}

require('./e2e.js');
