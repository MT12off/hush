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

Both audio and the `/turn-credentials` endpoint will work without TURN on most
home networks, but mobile carriers and strict NATs need it.

On a small VPS:

```bash
sudo apt install coturn
sudo cp deploy/turnserver.conf /etc/turnserver.conf
# edit /etc/turnserver.conf: realm, static-auth-secret
sudo systemctl enable --now coturn
```

Open `3478/udp`, `3478/tcp` and `49160–49200/udp` in the firewall.

Then on Render set:

```
TURN_URLS   = turn:turn.yourdomain.com:3478?transport=udp,turn:turn.yourdomain.com:3478?transport=tcp
TURN_SECRET = <same secret as static-auth-secret>
```

Redeploy and confirm `/healthz` shows `"turn": true`. During a call,
`hushStats()` in the browser console will show `relayed: true` when the call
uses TURN.

## Step 6 — Before announcing

- Replace the legal placeholders in `public/terms.html` and
  `public/privacy.html`, and `abuse@yourdomain.com` in `public/index.html`.
- Test on a real iPhone and Android phone (mic permission, autoplay).
- Set `REPORT_WEBHOOK_URL` so reports reach you.
- Read the "Audio troubleshooting" section in `README.md` — missing TURN is the
  most common cause of choppy calls.
