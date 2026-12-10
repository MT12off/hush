'use strict';

/**
 * Hush — voice-only stranger matching.
 *
 * The server does three things:
 *   1. Pairs two waiting people together.
 *   2. Relays WebRTC signalling (SDP + ICE) between that pair.
 *   3. Issues short-lived TURN credentials so audio can relay through coturn
 *      when peer-to-peer fails.
 *
 * No text messages and no audio ever pass through here: the audio goes
 * peer-to-peer (or via TURN). Signalling payloads are forwarded as opaque JSON.
 */

const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');

/* ------------------------------------------------------------------ */
/* Config                                                              */
/* ------------------------------------------------------------------ */

const toList = (value, fallback = []) => {
  const items = String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length ? items : fallback;
};

const isFlag = (value) => value === '1' || value === 'true';

const PORT = Number(process.env.PORT) || 3000;
const TRUST_PROXY = isFlag(process.env.TRUST_PROXY);

/** Extra allowed origins, e.g. "https://hush.app,https://www.hush.app".
 *  Same-origin is always allowed; "*" disables the check (not recommended). */
const ALLOWED_ORIGINS = toList(process.env.ALLOWED_ORIGINS);

const STUN_URLS = toList(process.env.STUN_URLS, [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
]);
const TURN_URLS = toList(process.env.TURN_URLS);
const TURN_SECRET = process.env.TURN_SECRET || '';
const TURN_TTL_SECONDS = Math.max(300, Number(process.env.TURN_TTL) || 3600);

/**
 * TURN credentials come from one of two providers:
 *
 *   coturn (default) — self-hosted relay, authenticated with HMAC credentials
 *                      derived from TURN_SECRET (coturn's use-auth-secret).
 *   cloudflare       — Cloudflare's managed TURN. Free tier covers 1 TB/month,
 *                      nothing to run. Credentials are minted per call through
 *                      their API using a key id + API token.
 *
 * Pick with TURN_PROVIDER=coturn|cloudflare|none; it defaults to whichever is
 * configured.
 */
const CF_TURN_KEY_ID = process.env.CF_TURN_KEY_ID || '';
const CF_TURN_TOKEN = process.env.CF_TURN_TOKEN || '';
const CF_TURN_API_BASE = (process.env.CF_TURN_API_BASE || 'https://rtc.live.cloudflare.com').replace(
  /\/+$/,
  ''
);
const CF_TURN_READY = Boolean(CF_TURN_KEY_ID && CF_TURN_TOKEN);
const RELAY_ONLY = isFlag(process.env.RELAY_ONLY);

const TURN_PROVIDER = (() => {
  const explicit = String(process.env.TURN_PROVIDER || '').trim().toLowerCase();
  if (explicit === 'none') return 'none';
  if (explicit === 'cloudflare') return CF_TURN_READY ? 'cloudflare' : 'none';
  if (explicit === 'coturn') return TURN_SECRET && TURN_URLS.length ? 'coturn' : 'none';
  if (CF_TURN_READY) return 'cloudflare';
  return TURN_SECRET && TURN_URLS.length ? 'coturn' : 'none';
})();

const TURN_READY = TURN_PROVIDER !== 'none';

const REMATCH_COOLDOWN_MS = Math.max(2000, Number(process.env.REMATCH_COOLDOWN_MS) || 8000);
const MAX_SOCKETS = Math.max(10, Number(process.env.MAX_CONNECTIONS) || 5000);
const MAX_SOCKETS_PER_IP = Math.max(2, Number(process.env.MAX_CONNECTIONS_PER_IP) || 25);
const JOINS_PER_MINUTE = Math.max(5, Number(process.env.JOINS_PER_MINUTE) || 40);
const REPORT_WEBHOOK_URL = process.env.REPORT_WEBHOOK_URL || '';

if (RELAY_ONLY && !TURN_READY) {
  console.warn('[hush] RELAY_ONLY is set but TURN is not configured — ignoring it.');
}

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

/** People looking for a stranger, oldest first. */
const queue = [];
/** ws -> ws, for people currently paired. */
const partner = new Map();

/** ip -> open socket count */
const ipSockets = new Map();
/** ip -> [join timestamps] (rate limit) */
const ipJoins = new Map();
/** ip -> [credential request timestamps] */
const ipCredFetches = new Map();

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

const send = (ws, payload) => {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
};

const dropFromQueue = (ws) => {
  const i = queue.indexOf(ws);
  if (i !== -1) queue.splice(i, 1);
};

const clientIp = (req) => {
  if (TRUST_PROXY) {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded) return String(forwarded).split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
};

/** Sliding-window limiter: true when the action is allowed. */
const hit = (map, key, limit, windowMs) => {
  const now = Date.now();
  let stamps = map.get(key);
  if (!stamps) {
    stamps = [];
    map.set(key, stamps);
  }
  while (stamps.length && now - stamps[0] > windowMs) stamps.shift();
  if (stamps.length >= limit) return false;
  stamps.push(now);
  return true;
};

const isAllowedOrigin = (origin, host) => {
  if (!origin) return true; // non-browser client (curl, tests, bots)
  if (ALLOWED_ORIGINS.includes('*')) return true;
  try {
    const url = new URL(origin);
    if (ALLOWED_ORIGINS.includes(url.origin)) return true;
    // Same host as the page being served = same-origin app.
    if (host && url.host === host) return true;
  } catch {
    return false;
  }
  return false;
};

const originAllowed = (req) => isAllowedOrigin(req.headers.origin, req.headers.host);

const buildIceConfig = async () => {
  const iceServers = STUN_URLS.map((urls) => ({ urls }));
  if (TURN_PROVIDER === 'coturn') {
    // coturn "use-auth-secret": username is "<expiry>:<label>", credential is
    // base64(HMAC-SHA1(secret, username)). Credentials expire on their own.
    const username = `${Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS}:hush`;
    const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    iceServers.push({ urls: TURN_URLS, username, credential });
  } else if (TURN_PROVIDER === 'cloudflare') {
    const turn = await cloudflareIceServers();
    if (turn) iceServers.push(turn);
  }
  return { iceServers, relayOnly: RELAY_ONLY && TURN_READY, provider: TURN_PROVIDER };
};

/**
 * Cloudflare TURN credentials. Cached for a minute of the credential lifetime
 * so a burst of joins doesn't hammer their API, but never long enough to hand
 * out an expired credential.
 */
let cfCache = { at: 0, server: null };

async function cloudflareIceServers() {
  const ttl = Math.max(300, Math.min(TURN_TTL_SECONDS, 86_400));
  const freshFor = Math.max(30, Math.min(ttl / 2, 600));
  if (cfCache.server && Date.now() - cfCache.at < freshFor * 1000) return cfCache.server;

  try {
    const res = await fetch(
      `${CF_TURN_API_BASE}/v1/turn/keys/${encodeURIComponent(
        CF_TURN_KEY_ID
      )}/credentials/generate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${CF_TURN_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ ttl }),
        signal: AbortSignal.timeout(4000),
      }
    );
    if (!res.ok) throw new Error(`cloudflare ${res.status}`);
    const data = await res.json();
    const ice = data && data.iceServers;
    const urls = ice && (Array.isArray(ice.urls) ? ice.urls : [ice.urls]).filter(Boolean);
    if (!urls || !urls.length || !ice.username) throw new Error('malformed response');

    cfCache = { at: Date.now(), server: { urls, username: ice.username, credential: ice.credential } };
    return cfCache.server;
  } catch (err) {
    // Never fail a match because the relay API hiccuped: calls still work over
    // STUN for most networks, just not behind strict NATs.
    console.warn('[hush] cloudflare TURN credential failed:', err.message);
    return cfCache.server && Date.now() - cfCache.at < ttl * 1000 ? cfCache.server : null;
  }
}

/* ------------------------------------------------------------------ */
/* App                                                                 */
/* ------------------------------------------------------------------ */

const app = express();

app.disable('x-powered-by');
if (TRUST_PROXY) app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "media-src 'self' blob:",
      "connect-src 'self' ws: wss:",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; ')
  );
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use((req, res, next) => {
  // Cross-origin support for the split deploy (UI on Vercel, server here).
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin, req.headers.host)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Max-Age', '600');
      res.status(204).end();
      return;
    }
  }
  next();
});

app.use(
  express.static(path.join(__dirname, 'public'), {
    extensions: ['html'],
    maxAge: '1h',
    setHeaders(res, filePath) {
      if (filePath.endsWith('.html') || filePath.endsWith('config.js')) {
        res.setHeader('Cache-Control', 'no-cache');
      }
    },
  })
);

app.get('/healthz', (_req, res) => {
  res.json({
    ok: true,
    waiting: queue.length,
    pairs: partner.size / 2,
    turn: TURN_READY,
    turnProvider: TURN_PROVIDER,
  });
});

app.get('/turn-credentials', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!hit(ipCredFetches, clientIp(req), 60, 60_000)) {
    return res.status(429).json({ error: 'too many requests' });
  }
  return res.json(await buildIceConfig());
});

/* ------------------------------------------------------------------ */
/* Matching                                                            */
/* ------------------------------------------------------------------ */

function unpair(ws, notifyPeer = true) {
  const peer = partner.get(ws);
  partner.delete(ws);
  if (!peer) return;

  partner.delete(peer);
  // Remember each other so "next" never instantly re-matches the same person.
  ws.lastPartner = peer;
  ws.lastPartnerAt = Date.now();
  peer.lastPartner = ws;
  peer.lastPartnerAt = Date.now();

  if (notifyPeer) send(peer, { type: 'peer-left' });
}

function pair(a, b) {
  dropFromQueue(a);
  dropFromQueue(b);
  partner.set(a, b);
  partner.set(b, a);
  // One side creates the offer, the other answers.
  send(a, { type: 'matched', initiator: true, peerId: b.id });
  send(b, { type: 'matched', initiator: false, peerId: a.id });
}

const cooldownActive = (a, b) =>
  a.lastPartner === b && Date.now() - (a.lastPartnerAt || 0) < REMATCH_COOLDOWN_MS;

const blockedBetween = (a, b) => a.blocked.has(b.id) || b.blocked.has(a.id);

/**
 * Pair as many waiting people as possible. Runs on every join and on a slow
 * timer so cooldowns can expire while two people are waiting.
 */
function matchQueue() {
  for (let i = 0; i < queue.length; i += 1) {
    const a = queue[i];
    if (a.readyState !== WebSocket.OPEN) {
      queue.splice(i, 1);
      i -= 1;
      continue;
    }
    for (let j = i + 1; j < queue.length; j += 1) {
      const b = queue[j];
      if (b.readyState !== WebSocket.OPEN) {
        queue.splice(j, 1);
        j -= 1;
        continue;
      }
      if (cooldownActive(a, b) || cooldownActive(b, a) || blockedBetween(a, b)) continue;
      pair(a, b);
      i -= 1; // queue shifted, re-check this slot for the next person
      break;
    }
  }
}

function join(ws) {
  if (partner.has(ws) || queue.includes(ws)) return;
  if (!hit(ipJoins, ws.ip, JOINS_PER_MINUTE, 60_000)) {
    send(ws, {
      type: 'error',
      code: 'rate_limited',
      message: 'Slow down a little — give it a few seconds.',
    });
    return;
  }
  queue.push(ws);
  send(ws, { type: 'searching' });
  matchQueue();
}

function leave(ws) {
  dropFromQueue(ws);
  unpair(ws);
}

/* ------------------------------------------------------------------ */
/* Reports                                                             */
/* ------------------------------------------------------------------ */

function recordReport(reporter, reported, reason) {
  // Mutual block for the lifetime of both sessions.
  reporter.blocked.add(reported.id);
  reported.blocked.add(reporter.id);

  const entry = {
    at: new Date().toISOString(),
    reporter: reporter.id,
    reported: reported.id,
    reporterIp: reporter.ip,
    reason,
  };
  console.warn('[hush] report', JSON.stringify(entry));

  if (REPORT_WEBHOOK_URL) {
    const text = [
      'Hush report',
      `reporter session: ${entry.reporter}`,
      `reported session: ${entry.reported}`,
      `reporter ip: ${entry.reporterIp}`,
      `reason: ${entry.reason}`,
      `at: ${entry.at}`,
    ].join('\n');
    fetch(REPORT_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: text, text }),
      signal: AbortSignal.timeout(5000),
    }).catch((err) => console.warn('[hush] report webhook failed:', err.message));
  }
}

/* ------------------------------------------------------------------ */
/* WebSocket server                                                    */
/* ------------------------------------------------------------------ */

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });

wss.on('connection', (ws, req) => {
  if (!originAllowed(req)) {
    ws.close(1008, 'origin not allowed');
    return;
  }
  if (wss.clients.size > MAX_SOCKETS) {
    ws.close(1013, 'server busy');
    return;
  }

  const ip = clientIp(req);
  const open = ipSockets.get(ip) || 0;
  if (open >= MAX_SOCKETS_PER_IP) {
    ws.close(1013, 'too many connections');
    return;
  }
  ipSockets.set(ip, open + 1);

  ws.id = crypto.randomBytes(4).toString('hex');
  ws.ip = ip;
  ws.isAlive = true;
  ws.lastPartner = null;
  ws.lastPartnerAt = 0;
  ws.blocked = new Set();
  ws.msgWindow = { start: Date.now(), count: 0 };

  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (raw) => {
    const now = Date.now();
    if (now - ws.msgWindow.start > 5000) ws.msgWindow = { start: now, count: 0 };
    ws.msgWindow.count += 1;
    if (ws.msgWindow.count > 150) {
      ws.close(1008, 'too many messages');
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    switch (msg.type) {
      case 'join':
        join(ws);
        break;
      case 'leave':
        leave(ws);
        break;
      case 'next':
        leave(ws);
        join(ws);
        break;
      case 'signal': {
        const peer = partner.get(ws);
        if (peer) send(peer, { type: 'signal', payload: msg.payload });
        break;
      }
      case 'report': {
        const peer = partner.get(ws);
        if (!peer) break;
        const reason = typeof msg.reason === 'string' ? msg.reason.slice(0, 200) : 'unspecified';
        recordReport(ws, peer, reason);
        break;
      }
      default:
        break;
    }
  });

  ws.on('close', () => {
    leave(ws);
    const remaining = (ipSockets.get(ip) || 1) - 1;
    if (remaining > 0) ipSockets.set(ip, remaining);
    else ipSockets.delete(ip);
  });

  ws.on('error', () => leave(ws));
});

// Drop dead sockets so they never sit in the queue forever.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      leave(ws);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30_000);

// Let re-match cooldowns expire for people already waiting.
const matcher = setInterval(matchQueue, 2000);

// Keep the rate-limit maps from growing without bound.
const cleanup = setInterval(() => {
  const now = Date.now();
  for (const [ip, stamps] of ipJoins) {
    while (stamps.length && now - stamps[0] > 60_000) stamps.shift();
    if (!stamps.length) ipJoins.delete(ip);
  }
  for (const [ip, stamps] of ipCredFetches) {
    while (stamps.length && now - stamps[0] > 60_000) stamps.shift();
    if (!stamps.length) ipCredFetches.delete(ip);
  }
}, 10 * 60_000);

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

server.listen(PORT, () => {
  console.log(`Hush is live at http://localhost:${PORT}`);
  console.log(
    `[hush] turn: ${TURN_PROVIDER === 'none' ? 'not configured' : TURN_PROVIDER} · relay-only: ${
      RELAY_ONLY && TURN_READY
    }`
  );
});

function shutdown(signal) {
  console.log(`[hush] ${signal} received, shutting down…`);
  clearInterval(heartbeat);
  clearInterval(matcher);
  clearInterval(cleanup);
  for (const ws of wss.clients) ws.close(1001, 'server shutting down');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
