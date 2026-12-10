# Hush

Get matched with a random stranger and **talk**. Microphone only — there is no
text chat, no camera, no accounts and no history.

Audio goes directly between the two browsers over WebRTC, or through a TURN
relay when a direct connection isn't possible. The server pairs people, relays
connection setup messages and issues short-lived TURN credentials. It never
sees your audio.

## Run it locally

```bash
npm install
npm start
```

Open <http://localhost:3000>, click **Find a stranger**, accept the 18+ notice,
allow the mic. To try it alone, open the page in two tabs and click
**Find a stranger** in both — they'll be matched with each other.

## What's in the box

| Piece | What it does |
| --- | --- |
| `server.js` | Queue + pairing, signalling relay, TURN credentials, rate limits, reports |
| `public/index.html` | The whole UI (no text inputs by design) |
| `public/app.js` | Age gate, mic capture, WebRTC, mute, volume, next/report/end |
| `public/styles.css` | Dark, orb-centric visual design |
| `public/terms.html` | Terms of Service template |
| `public/privacy.html` | Privacy Policy template |
| `Dockerfile`, `docker-compose.yml`, `deploy/` | Production deploy helpers |

### Behaviour

- **Find a stranger** — 18+ notice once, then joins the queue.
- **Mute / Unmute** — toggles your outgoing track (`M`).
- **Next** — hangs up and immediately searches for someone else (`N`).
- **End** — leaves the call and releases the microphone.
- **Volume** — per-stranger playback volume.
- **Report** — ends the call, logs the session pair for moderation and blocks
  the two of you from being matched again.
- If the stranger hangs up, you're automatically re-queued.
- A stranger you just skipped won't be re-matched instantly (8s cooldown).
- If the matchmaking socket drops *during* a connected call, the call keeps
  working — only matchmaking needs the server.
- The orb reacts to your voice and glows when the stranger speaks.

## Tests

```bash
npm test          # pairing, relay, limits, cooldown, reports, TURN creds
npm run test:e2e  # real Chrome + fake mic: 3 tabs through a real WebRTC call
npm run turn:check  # is the TURN server reachable and really coturn?
npm run test:turn   # relay-only call: proves coturn + credentials work
```

`test/e2e.js` expects Chrome at the default Windows install path and uses
`--use-fake-device-for-media-stream`, so no microphone is required.

`turn:check` and `test:turn` need a real TURN server; see
[DEPLOY.md step 5](DEPLOY.md). Everything else runs offline.

## Configuration

Copy `.env.example` to `.env`. The important ones:

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port (default 3000). |
| `TRUST_PROXY` | `1` behind a proxy, so real IPs are used for limits/reports. |
| `ALLOWED_ORIGINS` | Extra browser origins allowed to open a socket (same-origin always works). |
| `TURN_URLS` / `TURN_SECRET` | coturn URLs + `use-auth-secret` shared secret. Without these the app is STUN-only. |
| `RELAY_ONLY` | `1` forces all audio through TURN (hides peer IPs, costs bandwidth). |
| `MAX_CONNECTIONS_PER_IP` | Sockets per IP (default 25). |
| `JOINS_PER_MINUTE` | Queue joins per IP per minute (default 40). |
| `REPORT_WEBHOOK_URL` | Optional Discord/Slack webhook for reports. |

## Audio troubleshooting

If a call sounds choppy or drops out, check what the browser actually sees.
During a call, open the console and run:

```js
hushStats();
```

It prints the route (direct vs TURN relay), round-trip time, jitter, packet
loss and packet counts. Reading it:

- **`route.relayed: false` + high `lossPercent` / `jitterMs`** — the network
  path is the problem. Add TURN (see below); relayed audio is often smoother
  than a bad direct path.
- **`lossPercent` close to 0 but the audio still "gates"** — usually echo
  cancellation. This is guaranteed if you test **two tabs on one machine with
  speakers**: both tabs share one mic, the browser hears the other side through
  the speakers and suppresses it. Wear headphones (or mute one side) when
  testing locally.
- **`rttMs` very high (> 400)** — distant TURN server or bad Wi-Fi. Pick a
  TURN host near your users.
- **`received` stops increasing** — RTP is actually stalled; the app now
  attempts one ICE restart before moving on.

Built-in mitigations in this version:

- A background watchdog samples packet loss and jitter every 5s and warns
  (once) when the call actually sounds bad, instead of leaving people guessing.
- 200 ms jitter buffer target on the receiving side (smooths stutter at the
  cost of a little latency).
- Audio sender marked high priority, capped at 64 kbps.
- One ICE restart on `failed`/`disconnected` before giving up on a call.
- Mic capture falls back to default constraints if a device rejects them.

Still the most common real-world cause of bad audio on a public deployment is
**missing TURN**. STUN-only works on most home networks, but mobile carriers
and strict NATs need the relay.

Two commands tell you exactly where you stand:

```bash
npm run turn:check   # port open, DNS right, coturn answering (run from your PC)
npm run test:turn    # a real relay-only call, with RTP flowing through TURN
```

For the relay itself there are two free-of-charge paths:

- **Cloudflare TURN** — managed, 1 TB/month free, nothing to run. Set
  `CF_TURN_KEY_ID` + `CF_TURN_TOKEN` and the server mints credentials per call.
- **Your own coturn** — `deploy/setup-turn.sh` installs and configures it in one
  step on any VPS.

Both are documented in [DEPLOY.md step 5](DEPLOY.md).

## Deploying

There are two supported shapes: everything on one always-on host, or the split
deploy (static UI on Vercel + Node server on Render/Fly). The split is explained
step by step in [DEPLOY.md](DEPLOY.md) — it's the only way to get a Vercel URL,
because Vercel caps WebSocket connections at 5 minutes, keeps the matching queue
in a single function instance and can't run TURN.

### Option A — any container host (Render, Fly, Railway, Cloud Run…)

Build the `Dockerfile`, set the env vars from `.env.example`, add a persistent
instance (WebSockets need an always-on process, not a sleeping free tier) and
point your domain at it with HTTPS. TURN still needs to be hosted separately —
use a TURN provider or the coturn setup below.

### Option B — one VPS with Caddy + coturn

```bash
cp .env.example .env      # fill in domain + secrets
docker compose up -d --build

# HTTPS + WebSocket proxy (Caddy gets certificates automatically)
HUSH_DOMAIN=yourdomain.com caddy run --config deploy/Caddyfile
```

- The app binds to `127.0.0.1:3000`; only Caddy can reach it.
- coturn runs with host networking (Linux) and the same `TURN_SECRET`.
- Open `3478/udp`, `3478/tcp` and the relay range `49160–49200/udp` in your
  firewall. The Caddy machine needs `80` and `443`.
- Generate the secret with `openssl rand -hex 32`.

### Before you announce it

1. **Fill in the placeholders** in `public/terms.html` and
   `public/privacy.html` (`[YOUR LEGAL NAME OR COMPANY]`, `[YOURDOMAIN.COM]`,
   `[DATE]`, contact emails) and in the footer of `public/index.html`
   (`abuse@yourdomain.com`). Have a lawyer review both pages.
2. **Set real TURN credentials** and confirm `GET /turn-credentials` returns a
   `turn:` server with a username. `GET /healthz` reports `"turn": true`.
3. **Decide on IP privacy.** With peer-to-peer audio each side can learn the
   other's public IP. Set `RELAY_ONLY=1` if you'd rather force all audio
   through TURN (more bandwidth, more anonymity) — and say so in the privacy
   policy either way.
4. **Test on real devices**: iPhone Safari, Android Chrome, desktop Firefox.
   Phones are where autoplay, mic permission and network switching behave
   differently.
5. **Watch reports.** Set `REPORT_WEBHOOK_URL` so reports land somewhere you
   actually read, and have a plan for repeat abusers.
6. **One instance only** for now: the queue is in memory. Running multiple
   instances behind a load balancer requires shared state (Redis) first.

### Costs to expect

A relayed call is roughly 60–80 kbps total. 100 concurrent calls ≈ 8 Mbps and
~3.5 GB/hour through TURN — that's the main recurring cost. The Node process
itself is tiny.

## A note on safety

Voice-only removes text moderation problems, but not abuse. This build ships
with a report button, per-session blocking and rate limits. For a public
deployment you should also consider a moderation queue with human review,
an abuse contact you monitor, and any age-verification or online-safety
obligations that apply where you operate.
