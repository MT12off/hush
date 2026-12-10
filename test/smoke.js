'use strict';

/**
 * Smoke test for the matchmaking layer. Spins up the real server(s) and checks
 * pairing, signal relay, cooldowns, blocking, TURN credentials and limits.
 *
 *   npm test
 */

const assert = require('node:assert');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const WebSocket = require('ws');

const PORT = 3456;
const LIMIT_PORT = 3460;
const MAIN = `ws://127.0.0.1:${PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const startServer = (port, extraEnv = {}) =>
  spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), ...extraEnv },
    stdio: 'inherit',
  });

function client(name, options = {}) {
  const ws = new WebSocket(MAIN, options);
  const log = [];
  ws.on('message', (raw) => log.push(JSON.parse(raw.toString())));
  return new Promise((resolve, reject) => {
    ws.once('open', () => resolve({ name, ws, log }));
    ws.once('error', reject);
  });
}

const waitFor = async (fn, ms = 4000) => {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (fn()) return true;
    await sleep(25);
  }
  return false;
};

const matchedCount = (c) => c.log.filter((m) => m.type === 'matched').length;
const matchedMsg = (c) => c.log.find((m) => m.type === 'matched');

const closeAll = (clients) =>
  Promise.all(
    clients.map(
      (c) =>
        new Promise((resolve) => {
          if (c.ws.readyState === WebSocket.CLOSED) return resolve();
          c.ws.once('close', resolve);
          c.ws.close();
        })
    )
  );

const server = startServer(PORT, {
  REMATCH_COOLDOWN_MS: '2000',
  MAX_CONNECTIONS_PER_IP: '10',
  ALLOWED_ORIGINS: 'https://ui.example.com',
  TURN_SECRET: 'smoke-test-secret',
  TURN_URLS: 'turn:turn.example.com:3478?transport=udp',
  TURN_TTL: '600',
});
const limitServer = startServer(LIMIT_PORT, { MAX_CONNECTIONS_PER_IP: '2' });

(async () => {
  await sleep(900);

  /* ---------- HTTP surface ---------- */

  const credRes = await fetch(`http://127.0.0.1:${PORT}/turn-credentials`);
  const creds = await credRes.json();
  assert.strictEqual(credRes.headers.get('cache-control'), 'no-store');
  assert.ok(creds.iceServers.some((s) => s.urls === 'stun:stun.l.google.com:19302'));
  const turn = creds.iceServers.find((s) => s.username);
  assert.ok(turn, 'TURN credentials are issued when configured');
  assert.match(turn.username, /^\d+:hush$/);
  assert.ok(turn.credential.length > 10);
  assert.strictEqual(creds.relayOnly, false);

  const page = await fetch(`http://127.0.0.1:${PORT}/`);
  assert.ok(page.ok);
  assert.ok(page.headers.get('content-security-policy').includes("default-src 'self'"));
  assert.strictEqual(page.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(page.headers.get('x-frame-options'), 'DENY');

  // Split deploy: allowed origins get CORS, others don't.
  const corsAllowed = await fetch(`http://127.0.0.1:${PORT}/turn-credentials`, {
    headers: { Origin: 'https://ui.example.com' },
  });
  assert.strictEqual(
    corsAllowed.headers.get('access-control-allow-origin'),
    'https://ui.example.com'
  );
  const corsBlocked = await fetch(`http://127.0.0.1:${PORT}/turn-credentials`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.strictEqual(corsBlocked.headers.get('access-control-allow-origin'), null);

  /* ---------- WebSocket hardening ---------- */

  const evilCode = await new Promise((resolve, reject) => {
    const evil = new WebSocket(MAIN, { headers: { Origin: 'https://evil.example' } });
    evil.once('close', (code) => resolve(code));
    evil.once('error', reject);
  });
  assert.strictEqual(evilCode, 1008, 'cross-site websocket is rejected');

  const limited = [];
  for (let i = 0; i < 2; i += 1) {
    const ws = new WebSocket(`ws://127.0.0.1:${LIMIT_PORT}`);
    await new Promise((resolve) => ws.once('open', resolve));
    limited.push(ws);
  }
  const overLimitCode = await new Promise((resolve) => {
    const extra = new WebSocket(`ws://127.0.0.1:${LIMIT_PORT}`);
    extra.once('close', (code) => resolve(code));
  });
  assert.strictEqual(overLimitCode, 1013, 'per-IP connection cap holds');
  await Promise.all(
    limited.map(
      (ws) =>
        new Promise((resolve) => {
          ws.once('close', resolve);
          ws.close();
        })
    )
  );

  /* ---------- Matching ---------- */

  const a = await client('A');
  const b = await client('B');

  a.ws.send(JSON.stringify({ type: 'join' }));
  assert.ok(await waitFor(() => a.log.some((m) => m.type === 'searching')), 'A is searching');

  b.ws.send(JSON.stringify({ type: 'join' }));
  assert.ok(await waitFor(() => a.log.some((m) => m.type === 'matched')), 'A matched');
  assert.ok(await waitFor(() => b.log.some((m) => m.type === 'matched')), 'B matched');

  assert.strictEqual(matchedMsg(a).initiator, true, 'A (waited longer) makes the offer');
  assert.strictEqual(matchedMsg(b).initiator, false, 'B answers');
  assert.ok(matchedMsg(a).peerId, 'matched messages carry peer IDs');

  // Signals relay verbatim and are never echoed to the sender.
  a.ws.send(JSON.stringify({ type: 'signal', payload: { description: { type: 'offer', sdp: 'x' } } }));
  assert.ok(
    await waitFor(() => b.log.some((m) => m.type === 'signal' && m.payload.description.sdp === 'x')),
    'offer relayed to B'
  );
  assert.ok(!a.log.some((m) => m.type === 'signal'), 'signals are not echoed');

  // "Next" tells the partner and re-queues the skipper.
  b.ws.send(JSON.stringify({ type: 'next' }));
  assert.ok(await waitFor(() => a.log.some((m) => m.type === 'peer-left')), 'A notified');
  assert.ok(
    await waitFor(() => b.log.filter((m) => m.type === 'searching').length >= 2),
    'B searching again'
  );

  a.ws.send(JSON.stringify({ type: 'next' }));
  assert.ok(
    await waitFor(() => a.log.filter((m) => m.type === 'searching').length >= 2),
    'A searching again'
  );

  await sleep(700);
  assert.strictEqual(matchedCount(a), 1, 'no instant re-match during cooldown');
  assert.strictEqual(matchedCount(b), 1, 'no instant re-match during cooldown');

  // A third stranger breaks the standoff.
  const c = await client('C');
  c.ws.send(JSON.stringify({ type: 'join' }));
  assert.ok(await waitFor(() => c.log.some((m) => m.type === 'matched')), 'C matches someone');

  await closeAll([a, b, c]);
  await sleep(300);

  /* ---------- Reports block re-matching ---------- */

  const d = await client('D');
  const e = await client('E');
  d.ws.send(JSON.stringify({ type: 'join' }));
  e.ws.send(JSON.stringify({ type: 'join' }));
  assert.ok(await waitFor(() => d.log.some((m) => m.type === 'matched')), 'D matched');

  d.ws.send(JSON.stringify({ type: 'report', peerId: matchedMsg(d).peerId, reason: 'test' }));
  d.ws.send(JSON.stringify({ type: 'next' }));
  e.ws.send(JSON.stringify({ type: 'next' }));

  // Wait past the 2s cooldown: only the report block can keep them apart now.
  await sleep(3200);
  assert.strictEqual(matchedCount(d), 1, 'reported person is not re-matched');
  assert.strictEqual(matchedCount(e), 1, 'report block is mutual');

  const health = await fetch(`http://127.0.0.1:${PORT}/healthz`).then((r) => r.json());
  assert.strictEqual(health.ok, true);
  assert.strictEqual(health.turn, true);
  assert.strictEqual(health.turnProvider, 'coturn');

  /* ---------- Cloudflare TURN provider (free managed relay) ---------- */

  let cfCalls = 0;
  const cfApi = http.createServer((req, res) => {
    cfCalls += 1;
    assert.strictEqual(req.url, '/v1/turn/keys/key123/credentials/generate');
    assert.strictEqual(req.headers.authorization, 'Bearer token-abc');
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        iceServers: {
          urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'stun:stun.cloudflare.com:3478'],
          username: 'cf-user',
          credential: 'cf-pass',
        },
      })
    );
  });
  await new Promise((resolve) => cfApi.listen(3458, '127.0.0.1', resolve));

  const cfServer = startServer(3459, {
    TURN_PROVIDER: 'cloudflare',
    CF_TURN_KEY_ID: 'key123',
    CF_TURN_TOKEN: 'token-abc',
    CF_TURN_API_BASE: 'http://127.0.0.1:3458',
    ALLOWED_ORIGINS: '',
  });
  // Points at a closed port: minting must fail soft, not break matching.
  const brokenServer = startServer(3461, {
    TURN_PROVIDER: 'cloudflare',
    CF_TURN_KEY_ID: 'key123',
    CF_TURN_TOKEN: 'token-abc',
    CF_TURN_API_BASE: 'http://127.0.0.1:1',
    ALLOWED_ORIGINS: '',
  });
  await sleep(900);

  const cfHealth = await fetch('http://127.0.0.1:3459/healthz').then((r) => r.json());
  assert.strictEqual(cfHealth.turn, true);
  assert.strictEqual(cfHealth.turnProvider, 'cloudflare');

  const cfCreds = await fetch('http://127.0.0.1:3459/turn-credentials').then((r) => r.json());
  const cfTurn = cfCreds.iceServers.find((s) => Array.isArray(s.urls));
  assert.ok(cfTurn, 'cloudflare provider returns TURN servers');
  assert.deepStrictEqual(cfTurn.urls, [
    'turn:turn.cloudflare.com:3478?transport=udp',
    'stun:stun.cloudflare.com:3478',
  ]);
  assert.strictEqual(cfTurn.username, 'cf-user');
  assert.strictEqual(cfTurn.credential, 'cf-pass');

  // Second call is served from cache — no extra API traffic.
  await fetch('http://127.0.0.1:3459/turn-credentials');
  assert.strictEqual(cfCalls, 1, 'cloudflare credentials are cached');

  const broken = await fetch('http://127.0.0.1:3461/turn-credentials');
  assert.strictEqual(broken.status, 200, 'a TURN API outage still yields STUN config');
  const brokenCreds = await broken.json();
  assert.ok(brokenCreds.iceServers.length > 0);
  assert.ok(!brokenCreds.iceServers.some((s) => s.username), 'no bogus TURN creds on failure');

  cfApi.close();
  cfServer.kill();
  brokenServer.kill();

  await closeAll([d, e]);

  console.log('\nAll smoke tests passed.');
  server.kill();
  limitServer.kill();
  process.exit(0);
})().catch((err) => {
  console.error('\nSmoke test failed:', err);
  server.kill();
  limitServer.kill();
  process.exit(1);
});
