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

const COTURN = Boolean(process.env.TURN_URLS && process.env.TURN_SECRET);
const CLOUDFLARE = Boolean(process.env.CF_TURN_KEY_ID && process.env.CF_TURN_TOKEN);

if (!COTURN && !CLOUDFLARE) {
  console.error(
    [
      'TURN is not configured, so there is nothing to relay through.',
      '',
      'Set one of these first (see .env.example and DEPLOY.md step 5):',
      '  coturn:     TURN_URLS=turn:your-turn-host:3478?transport=udp',
      '              TURN_SECRET=<static-auth-secret from coturn>',
      '  cloudflare: CF_TURN_KEY_ID=<key id>',
      '              CF_TURN_TOKEN=<api token>',
      '',
      'Check reachability first: npm run turn:check',
    ].join('\n')
  );
  process.exit(2);
}

require('./e2e.js');
