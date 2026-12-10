# Deploying Hush

Two shapes work. Pick one:

| Shape | UI | Server | Best for |
| --- | --- | --- | --- |
| **Split** | Vercel (static) | Render / Fly / VPS | The "Vercel link" you want |
| **Single** | Render / Fly / VPS | same service | Fewer moving parts |

```
Split:

  browser ──► Vercel            (public/index.html, app.js, CSS)
     │
     ├──────► Render            wss:// signalling + /turn-credentials
     │
     └──────► stranger's browser (audio, peer-to-peer or via TURN)
```

## Why not the whole app on Vercel?

- Vercel's native WebSocket support (public beta, June 2026) caps a connection
  at **300 seconds on Hobby** (800s on Pro). A call would be cut every 5
  minutes.
- Each WebSocket is pinned to one function instance, and the matchmaking queue
  lives in that instance's memory. Two strangers can land on different
  instances and never be paired.
- TURN (the audio relay) can't run on Vercel at all.

So the static frontend goes on Vercel; the Node process goes somewhere that
keeps a process alive.

---

## Step 1 — GitHub

Already done: <https://github.com/MT12off/hush> (public, `main`).

To push later changes:

```bash
git add -A
git commit -m "…"
git push
```

The Vercel project is not Git-connected (that needs Vercel↔GitHub account
linking), so deploy with the CLI after pushing:

```bash
vercel deploy --prod --yes
```

## Step 2 — Backend on Render (one click)

Open:

<https://render.com/deploy?repo=https://github.com/MT12off/hush>

Sign in with GitHub (free), approve the repo, click **Apply**. It reads
`render.yaml` and creates `hush-signal-mt12off` with `ALLOWED_ORIGINS` already
set to the Vercel site.

That gives you `https://hush-signal-mt12off.onrender.com`. Check:

```
https://hush-signal-mt12off.onrender.com/healthz  →  {"ok":true,...}
```

If Render says the name is taken it appends a suffix (e.g.
`hush-signal-mt12off-a1b2`). In that case edit `public/config.js`, commit, and
let Vercel redeploy.

Free Render services sleep after ~15 minutes idle. The app retries for ~60s and
shows "Waking up the server…" while it boots, so the first visitor just waits a
little. Upgrade to Starter (~$7/mo) to keep it always-on.

## Step 3 — Point the UI at the backend

`public/config.js` currently holds:

```js
window.HUSH_SIGNAL_URL = 'https://hush-signal-mt12off.onrender.com';
```

Change it if your Render URL differs (no trailing slash). On `localhost` this
value is ignored, so `npm start` keeps talking to your own machine.

## Step 4 — Frontend on Vercel

Already deployed: <https://hush-swart-one.vercel.app>

```bash
vercel deploy --prod --yes
```

`vercel.json` sets the output directory (`public`), a CSP that allows mic
access, and `no-cache` on `config.js`. After changing `config.js` you must
redeploy, or the browser keeps the old value.

## Step 5 — TURN (do this before sharing with strangers)

Both audio and the `/turn-credentials` endpoint work without TURN on most home
networks, but mobile carriers and strict NATs need it. This is the difference
between "works at home" and "works for strangers".

Two providers are supported. **Both have a free path** — pick one.

### Option A — Cloudflare TURN (free, nothing to run)

Cloudflare's managed TURN gives 1 TB/month of relayed traffic at no cost, which
is far more than a small voice site uses. Nothing to install, no VPS.

1. Cloudflare dashboard → **Realtime** → **TURN** → create a TURN key.
2. Create an API token that can mint credentials for that key.
3. In Render, on `hush-signal-mt12off` → Environment, set:

   ```
   TURN_PROVIDER = cloudflare
   CF_TURN_KEY_ID = <key id>
   CF_TURN_TOKEN  = <api token>
   ```

4. Redeploy. `/healthz` now reports `"turnProvider":"cloudflare"`.

The server mints short-lived credentials per call and caches them briefly, so a
burst of joins doesn't hammer the API. If Cloudflare's API is down, the app
falls back to STUN-only instead of failing the match.

Verification:

```bash
npm run turn:check -- turn:turn.cloudflare.com:3478
npm run test:turn      # with TURN_URLS/TURN_SECRET unset this skips; see below
```

`test:turn` runs the app in relay-only mode and asserts the call actually
relayed, so it works for either provider: set `TURN_URLS`+`TURN_SECRET` (coturn)
or `CF_TURN_KEY_ID`+`CF_TURN_TOKEN` (Cloudflare) in `.env` first.

### Option B — your own coturn (a VPS, ~$5/mo)

Point a hostname (e.g. `turn.yourdomain.com`) at the VPS, then on that machine:

```bash
# only needs the repo's deploy/ folder — copy it over or clone the repo
sudo bash deploy/setup-turn.sh turn.yourdomain.com
```

The script installs coturn, detects whether the box is behind NAT, writes
`/etc/turnserver.conf`, opens the firewall and prints the two values to paste
into Render:

```
TURN_URLS=turn:turn.yourdomain.com:3478?transport=udp,turn:turn.yourdomain.com:3478?transport=tcp
TURN_SECRET=<generated>
```

Set them on `hush-signal-mt12off` → Environment, then **Redeploy**.

### Verify it before believing it

Three levels, cheapest first:

```bash
npm run turn:check          # is the port reachable and really coturn?
npm run test:turn           # does a real browser call relay through it?
```

`turn:check` sends the same STUN binding request a browser sends and prints the
address the server sees. It catches DNS typos, closed firewall ports and a
stopped coturn. Run it on your own machine, not the server, so it tests the
path your users take.

`test:turn` starts the app in relay-only mode and runs the full end-to-end call
(`E2E_RELAY=1`), then asserts the chosen candidate pair is a relay and that
audio RTP actually flows across it. This is the only test that proves the
shared secret matches. It needs the repo and Chrome on the machine you run it
from; TURN_URLS and TURN_SECRET are read from `.env`.

Finally, in a browser during a real call:

```js
hushStats();   // route.relayed: true means the audio went through coturn
```

If `relayed` stays `false` on a network that should need TURN, the credentials
are wrong: `/healthz` would still show `"turn": true` because that only means
the server *thinks* it issued credentials.

### Notes

- If coturn sits on the same box as a NAT, the script detects it and writes
  `external-ip=PUBLIC/PRIVATE`. Wrong `external-ip` is the classic
  "TURN connects then media never arrives" bug.
- Open **49160–49200/udp** as well as 3478 — relayed media uses that range.
- Optional TURNS on 5349: set `cert`/`pkey` in `/etc/turnserver.conf`, open
  5349/tcp and add `turns:turn.yourdomain.com:5349?transport=tcp` to
  `TURN_URLS`. Useful on networks that block non-HTTPS traffic.
- `RELAY_ONLY=1` forces every call through TURN. It hides peers' IP addresses
  and makes quality more predictable, but all audio bandwidth hits the VPS.
  Only enable it on a relay with a generous bandwidth allowance.


## Step 6 — Before announcing

- Replace the legal placeholders in `public/terms.html` and
  `public/privacy.html`, and `abuse@yourdomain.com` in `public/index.html`.
- Test on a real iPhone and Android phone (mic permission, autoplay).
- Set `REPORT_WEBHOOK_URL` so reports reach you.
- Read the "Audio troubleshooting" section in `README.md` — missing TURN is the
  most common cause of choppy calls.
