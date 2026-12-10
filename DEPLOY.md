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

From the project folder:

```bash
git init
git add -A
git commit -m "Hush: voice-only stranger chat"
```

Create the repo (needs GitHub CLI or the website):

```bash
gh repo create hush --private --source=. --push
```

Then set up auth once:

```bash
gh auth login
```

## Step 2 — Backend on Render

1. Push the repo to GitHub.
2. In Render: **New → Blueprint**, pick the repo. It reads `render.yaml` and
   creates `hush-server`.
3. Set the prompted env vars (or leave them for now):
   - `ALLOWED_ORIGINS` — your Vercel URL, e.g. `https://hush.vercel.app`
   - `TURN_URLS`, `TURN_SECRET` — see Step 5
   - `REPORT_WEBHOOK_URL` — optional Discord/Slack webhook
4. Deploy. Note the URL: `https://hush-server-xxxx.onrender.com`.
5. Check `https://hush-server-xxxx.onrender.com/healthz` → `{"ok":true,...}`.

Free Render services sleep after inactivity, so the first connection may take
~50s to wake. Fine for testing, not for launch.

## Step 3 — Point the UI at the backend

Edit `public/config.js`:

```js
window.HUSH_SIGNAL_URL = 'https://hush-server-xxxx.onrender.com';
```

(No trailing slash.) Commit and push.

Locally this file can stay empty — that makes the UI talk to `localhost:3000`.

## Step 4 — Frontend on Vercel

1. **Add New → Project**, import the repo.
2. Framework preset: **Other**. Build command: leave empty.
   Output directory: `public` (already set in `vercel.json`).
3. Deploy. You get `https://hush-xxxx.vercel.app`.
4. Go back to Render → `hush-server` → Environment → set
   `ALLOWED_ORIGINS=https://hush-xxxx.vercel.app` and redeploy.

Open the Vercel URL in two tabs and click **Find a stranger**; you should get
matched. If the console shows a WebSocket 403, the `ALLOWED_ORIGINS` value is
wrong or you didn't redeploy.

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
