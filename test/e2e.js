'use strict';

/**
 * End-to-end check: three headless Chrome tabs use the real UI — age gate,
 * matching, a real WebRTC audio call, mute, volume, next, report.
 *
 *   npm run test:e2e
 *
 * Uses Chrome's fake microphone, so no real mic is needed.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('ws');

const CHROME = 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe';
const PORT = 3457;
const CDP = 9333;
const RELAY = process.env.E2E_RELAY === '1';
const APP = `http://127.0.0.1:${PORT}/`;
const SHOTS = path.join(__dirname, '..', 'shots');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Tab {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    });
  }

  send(method, params = {}) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const out = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (out.exceptionDetails) {
      throw new Error(out.exceptionDetails.exception?.description || 'eval failed');
    }
    return out.result.value;
  }

  async waitFor(expression, label, timeout = 25000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      if (await this.eval(expression)) return;
      await sleep(150);
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  async shot(name, width = 1280, height = 880) {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await sleep(350);
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(SHOTS, { recursive: true });
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
  }
}

async function newTab(url) {
  const res = await fetch(`http://127.0.0.1:${CDP}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
  });
  const info = await res.json();
  const ws = new WebSocket(info.webSocketDebuggerUrl, { maxPayload: 32 * 1024 * 1024 });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const tab = new Tab(ws);
  await tab.send('Runtime.enable');
  await tab.send('Page.enable');
  return tab;
}

const boot = async (tab) => tab.waitFor('window.hushReady === true', 'app boot');

(async () => {
  const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), ...(RELAY ? { RELAY_ONLY: '1' } : {}) },
    stdio: 'inherit',
  });

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'hush-chrome-'));
  const chrome = spawn(
    CHROME,
    [
      '--headless=new',
      `--remote-debugging-port=${CDP}`,
      `--user-data-dir=${profile}`,
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-extensions',
      'about:blank',
    ],
    { stdio: 'ignore' }
  );

  const cleanup = () => {
    try {
      chrome.kill();
    } catch {}
    try {
      server.kill();
    } catch {}
  };

  try {
    for (let i = 0; i < 100; i += 1) {
      try {
        const health = await fetch(`http://127.0.0.1:${PORT}/healthz`);
        const version = await fetch(`http://127.0.0.1:${CDP}/json/version`);
        if (health.ok && version.ok) break;
      } catch {
        await sleep(200);
      }
    }

    if (RELAY) {
      const health = await (await fetch(`http://127.0.0.1:${PORT}/healthz`)).json();
      if (!health.turn) {
        throw new Error(
          'E2E_RELAY=1 needs TURN configured: set TURN_URLS and TURN_SECRET (see .env.example)'
        );
      }
    }

    const a = await newTab(APP);
    await boot(a);
    await a.shot('idle');

    // Mic-only guarantee: no text inputs, no video elements.
    const textInputs = await a.eval(
      'document.querySelectorAll("input:not([type=range]), textarea, [contenteditable]").length'
    );
    if (textInputs !== 0) throw new Error('expected zero text inputs');
    if ((await a.eval('document.querySelectorAll("video").length')) !== 0) {
      throw new Error('expected zero video elements');
    }

    // Age gate appears and blocks the first call until accepted.
    await a.eval('document.getElementById("mainBtn").click()');
    await a.waitFor('document.getElementById("ageGate").open === true', 'age gate');
    if ((await a.eval('state')) !== 'idle') throw new Error('gate should block the call');
    await a.eval('document.getElementById("gateAccept").click()');
    await a.waitFor('state === "searching"', 'A searching after gate');

    const b = await newTab(APP);
    await boot(b);
    await b.eval('document.getElementById("mainBtn").click()');
    await b.waitFor('state !== "idle"', 'B joined');

    await a.waitFor('state === "in-call"', 'A in call (webrtc connected)');
    await b.waitFor('state === "in-call"', 'B in call (webrtc connected)');

    if (!(await a.eval('!!document.getElementById("remoteAudio").srcObject'))) {
      throw new Error('remote audio stream missing on A');
    }
    if (!(await b.eval('!!document.getElementById("remoteAudio").srcObject'))) {
      throw new Error('remote audio stream missing on B');
    }
    console.log('connection state:', await a.eval('pc && pc.connectionState'));

    // Audio packets must actually be flowing, not merely "connected".
    await sleep(1200);
    const statsA = await a.eval('hushStats()');
    if (!statsA || statsA.connection !== 'connected') {
      throw new Error(`stats report ${statsA && statsA.connection}`);
    }
    if (!(statsA.received > 0)) throw new Error('no audio RTP received on A');
    const packetsBefore = statsA.received;
    await sleep(1200);
    const packetsAfter = await a.eval('hushStats().then((s) => s.received)');
    if (!(packetsAfter > packetsBefore)) throw new Error('audio RTP stalled mid-call');
    if (RELAY && !(statsA.route && statsA.route.relayed)) {
      throw new Error(
        `expected a relayed TURN candidate pair, got ${JSON.stringify(statsA.route)} — coturn reachable? credentials valid?`
      );
    }
    console.log(
      'audio:',
      JSON.stringify({
        route: statsA.route,
        rttMs: statsA.rttMs,
        jitterMs: statsA.jitterMs,
        lossPercent: statsA.lossPercent,
      })
    );

    if (!(await a.eval('!document.getElementById("timer").hidden'))) {
      throw new Error('call timer should be running');
    }
    if (!(await a.eval('!document.getElementById("extras").hidden'))) {
      throw new Error('volume/report row should be visible during a call');
    }

    // Mute disables the outgoing track and updates the UI.
    await a.eval('document.getElementById("muteBtn").click()');
    const muted = await a.eval(
      '[document.body.classList.contains("is-muted"), localStream.getAudioTracks()[0].enabled]'
    );
    if (!muted[0] || muted[1] !== false) throw new Error('mute did not disable the track');
    await a.eval('document.getElementById("muteBtn").click()');

    // Volume slider drives the remote audio element.
    const volume = await a.eval(`(() => {
      const slider = document.getElementById('volume');
      slider.value = '40';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      return document.getElementById('remoteAudio').volume;
    })()`);
    if (Math.abs(volume - 0.4) > 0.001) throw new Error(`volume slider failed: ${volume}`);

    await a.shot('in-call');

    // "Next" drops the call and re-queues both sides.
    await a.eval('document.getElementById("nextBtn").click()');
    await a.waitFor('state === "searching"', 'A searching after next');
    await b.waitFor('state === "searching"', 'B auto-requeued after peer-left');
    if (!(await a.eval('document.getElementById("timer").hidden'))) {
      throw new Error('timer should reset after next');
    }

    // A third stranger gets matched with one of them.
    const c = await newTab(APP);
    await boot(c);
    await c.eval('document.getElementById("mainBtn").click()');
    await c.waitFor('state === "in-call"', 'C in call');
    await a.waitFor('state === "in-call"', 'A matched with C');

    // Reporting ends the call and blocks the pair.
    await a.eval('document.getElementById("reportBtn").click()');
    await a.waitFor('state === "idle"', 'A idle after report');
    const toastText = await a.eval('document.getElementById("toast").textContent');
    if (!/report/i.test(toastText)) throw new Error('report should confirm with a toast');

    // A re-joining immediately must not be matched with the reported person.
    await a.eval('document.getElementById("mainBtn").click()');
    await a.waitFor('state === "searching"', 'A searching again');
    await sleep(3500);
    if ((await a.eval('state')) !== 'searching') {
      throw new Error('reported pair must not be re-matched');
    }

    console.log('\nE2E passed: gate, match, audio, mute, volume, next, report and blocking all work.');
    cleanup();
    process.exit(0);
  } catch (err) {
    console.error('\nE2E failed:', err.message);
    cleanup();
    process.exit(1);
  }
})();
