'use strict';

/**
 * Hush — client.
 *
 * Flow: age check → mic → matchmaking socket → pairing → direct WebRTC audio.
 * There is deliberately no text chat anywhere in this app.
 */

const $ = (id) => document.getElementById(id);

/**
 * Optional separate backend, configured in public/config.js. When empty, the
 * app talks to the host that served the page. On localhost the configured URL
 * is ignored so `npm start` keeps using the local server.
 */
const SIGNAL_BASE = (() => {
  const configured =
    typeof window.HUSH_SIGNAL_URL === 'string' ? window.HUSH_SIGNAL_URL.replace(/\/+$/, '') : '';
  if (!configured) return '';
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname);
  if (local) return '';
  // A page opened from disk has no server of its own either.
  if (location.protocol === 'file:') return configured;
  return configured === location.origin ? '' : configured;
})();
const apiUrl = (path) => (SIGNAL_BASE ? `${SIGNAL_BASE}${path}` : path);

const ui = {
  title: $('statusTitle'),
  line: $('statusLine'),
  timer: $('timer'),
  mainBtn: $('mainBtn'),
  controls: $('controls'),
  extras: $('extras'),
  muteBtn: $('muteBtn'),
  nextBtn: $('nextBtn'),
  stopBtn: $('stopBtn'),
  reportBtn: $('reportBtn'),
  volume: $('volume'),
  remote: $('remoteAudio'),
  toast: $('toast'),
  gate: $('ageGate'),
  gateAccept: $('gateAccept'),
};

const COPY = {
  idleTitle: 'Talk to a stranger',
  idleLine: 'Microphone only. No text box, no camera, no history.',
  searchingTitle: 'Looking for someone…',
  searchingLine: 'Hang tight — you’ll connect the moment another stranger shows up.',
  searchingNewTitle: 'Looking for someone new…',
  connectingTitle: 'Connecting…',
  connectingLine: 'Setting up a direct audio link. This takes a second.',
  liveTitle: 'You’re live',
  liveLine: 'Say hi. Hit Next for someone new, or End to leave.',
  leftTitle: 'They left the call',
  leftLine: 'Finding you someone new…',
};

const GATE_KEY = 'hush.ageConfirmed';

/** Used if /turn-credentials is unreachable. TURN comes from the server. */
const FALLBACK_ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const SPEAKING_THRESHOLD = 0.09;
const DROP_GRACE_MS = 6000;

let socket = null;
let suppressDropNotice = false;
let pc = null;
let peerId = null;
let localStream = null;
let localAnalyser = null;
let localSource = null;
let remoteAnalyser = null;
let remoteSource = null;
let audioCtx = null;
let pendingIce = [];
let muted = false;
let volume = 1;
let state = 'idle';
let callTimer = null;
let callStartedAt = 0;
let dropTimer = null;
let qualityTimer = null;
let qualityWarned = false;
let toastTimer = null;
let smoothLocal = 0;
let smoothRemote = 0;
let iceConfig = {
  iceServers: FALLBACK_ICE,
  iceTransportPolicy: 'all',
  bundlePolicy: 'max-bundle',
  rtcpMuxPolicy: 'require',
  iceCandidatePoolSize: 2,
};
let iceFetchedAt = 0;
let gateBypassed = false;

/* ------------------------------------------------------------------ */
/* UI                                                                  */
/* ------------------------------------------------------------------ */

function setState(next, title, line) {
  state = next;
  document.body.dataset.state = next;

  if (title) ui.title.textContent = title;
  if (line) ui.line.textContent = line;

  const browsing = next === 'idle' || next === 'searching';
  ui.mainBtn.hidden = !browsing;
  ui.mainBtn.textContent = next === 'searching' ? 'Cancel search' : 'Find a stranger';
  ui.mainBtn.classList.toggle('ghost', next === 'searching');
  ui.controls.hidden = browsing;
  ui.extras.hidden = browsing;

  if (browsing) {
    stopTimer();
    ui.timer.hidden = true;
    ui.timer.textContent = '00:00';
  }
}

function toast(message) {
  ui.toast.textContent = message;
  ui.toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ui.toast.classList.remove('show'), 4200);
}

function startTimer() {
  if (callTimer) return;
  callStartedAt = Date.now();
  ui.timer.hidden = false;

  const tick = () => {
    const seconds = Math.floor((Date.now() - callStartedAt) / 1000);
    const mm = String(Math.floor(seconds / 60)).padStart(2, '0');
    const ss = String(seconds % 60).padStart(2, '0');
    ui.timer.textContent = `${mm}:${ss}`;
  };

  tick();
  callTimer = setInterval(tick, 500);
}

function stopTimer() {
  if (callTimer) {
    clearInterval(callTimer);
    callTimer = null;
  }
}

/* ------------------------------------------------------------------ */
/* Age gate                                                            */
/* ------------------------------------------------------------------ */

function gatePassed() {
  if (gateBypassed) return true;
  try {
    return window.localStorage.getItem(GATE_KEY) === '1';
  } catch {
    return true; // storage blocked — don't wedge the app
  }
}

function openGate() {
  try {
    if (!ui.gate.open) ui.gate.showModal();
  } catch {
    gateBypassed = true;
    start();
  }
}

ui.gateAccept.addEventListener('click', () => {
  try {
    window.localStorage.setItem(GATE_KEY, '1');
  } catch {
    /* private mode: allow for this session */
  }
  ui.gate.close();
  start();
});

/* ------------------------------------------------------------------ */
/* Microphone + audio meters                                           */
/* ------------------------------------------------------------------ */

async function ensureMic() {
  if (localStream && localStream.getAudioTracks().some((t) => t.readyState === 'live')) {
    return true;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('This browser can’t access a microphone.');
    return false;
  }

  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
      video: false,
    });
  } catch (err) {
    const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
    if (denied) {
      toast('Microphone blocked. Allow mic access in your browser, then try again.');
      return false;
    }
    // Some devices reject specific constraints — retry with the defaults.
    try {
      localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    } catch {
      toast('Couldn’t start your microphone. Is another app using it?');
      return false;
    }
  }

  muted = false;
  applyMute();
  attachLocalMeter(localStream);
  return true;
}

function releaseMic() {
  if (localStream) {
    localStream.getTracks().forEach((track) => track.stop());
    localStream = null;
  }
  if (localSource) {
    try {
      localSource.disconnect();
    } catch {
      /* already detached */
    }
    localSource = null;
  }
  if (localAnalyser) {
    try {
      localAnalyser.disconnect();
    } catch {
      /* already detached */
    }
    localAnalyser = null;
  }
  muted = false;
  applyMute();
}

function getAudioContext() {
  if (!audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    audioCtx = new Ctx();
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}

function makeAnalyser(stream, tag) {
  const ctx = getAudioContext();
  if (!ctx) return null;
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  analyser.smoothingTimeConstant = 0.6;
  source.connect(analyser);
  if (tag === 'local') {
    localSource = source;
    localAnalyser = analyser;
  } else {
    remoteSource = source;
    remoteAnalyser = analyser;
  }
  return analyser;
}

function attachLocalMeter(stream) {
  try {
    makeAnalyser(stream, 'local');
  } catch {
    localAnalyser = null;
  }
}

function attachRemoteMeter(stream) {
  try {
    makeAnalyser(stream, 'remote');
  } catch {
    remoteAnalyser = null;
  }
}

function rms(analyser) {
  if (!analyser) return 0;
  if (!analyser._buf || analyser._buf.length !== analyser.fftSize) {
    analyser._buf = new Uint8Array(analyser.fftSize);
  }
  const data = analyser._buf;
  analyser.getByteTimeDomainData(data);
  let sum = 0;
  for (let i = 0; i < data.length; i += 1) {
    const v = (data[i] - 128) / 128;
    sum += v * v;
  }
  return Math.min(1, Math.sqrt(sum / data.length) * 5);
}

let lastMeterAt = 0;

function frame(now) {
  requestAnimationFrame(frame);

  // 25fps is plenty for a glow and keeps the main thread free for WebRTC.
  if (now - lastMeterAt < 40) return;
  lastMeterAt = now;

  const local = muted ? 0 : rms(localAnalyser);
  const remote = rms(remoteAnalyser);

  smoothLocal += (local - smoothLocal) * 0.25;
  smoothRemote += (remote - smoothRemote) * 0.2;

  document.body.style.setProperty('--level', smoothLocal.toFixed(3));
  document.body.style.setProperty('--remote-level', smoothRemote.toFixed(3));
  document.body.classList.toggle(
    'remote-speaking',
    state === 'in-call' && smoothRemote > SPEAKING_THRESHOLD
  );
}
requestAnimationFrame(frame);

/* ------------------------------------------------------------------ */
/* Mute + volume                                                       */
/* ------------------------------------------------------------------ */

function applyMute() {
  if (localStream) {
    localStream.getAudioTracks().forEach((track) => {
      track.enabled = !muted;
    });
  }
  document.body.classList.toggle('is-muted', muted);
  ui.muteBtn.classList.toggle('active', muted);
  ui.muteBtn.setAttribute('aria-pressed', String(muted));
  ui.muteBtn.querySelector('span').textContent = muted ? 'Unmute' : 'Mute';
}

function toggleMute() {
  if (!localStream) return;
  muted = !muted;
  applyMute();
}

ui.volume.addEventListener('input', () => {
  volume = Number(ui.volume.value) / 100;
  ui.remote.volume = volume;
});

/* ------------------------------------------------------------------ */
/* ICE config                                                          */
/* ------------------------------------------------------------------ */

async function loadIceConfig() {
  if (Date.now() - iceFetchedAt < 30 * 60 * 1000) return iceConfig;
  try {
    const res = await fetch(apiUrl('/turn-credentials'), {
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return iceConfig;
    const data = await res.json();
    if (Array.isArray(data.iceServers) && data.iceServers.length) {
      iceConfig = {
        iceServers: data.iceServers,
        iceTransportPolicy: data.relayOnly ? 'relay' : 'all',
        bundlePolicy: 'max-bundle',
        rtcpMuxPolicy: 'require',
        iceCandidatePoolSize: 2,
      };
      iceFetchedAt = Date.now();
    }
  } catch {
    /* offline or blocked: STUN alone still works on most networks */
  }
  return iceConfig;
}

/* ------------------------------------------------------------------ */
/* Signalling socket                                                   */
/* ------------------------------------------------------------------ */

function send(payload) {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(payload));
  }
}

function connectSocket() {
  if (socket && socket.readyState === WebSocket.OPEN) return Promise.resolve(socket);
  if (socket && socket.readyState === WebSocket.CONNECTING) {
    return new Promise((resolve, reject) => {
      socket.addEventListener('open', () => resolve(socket), { once: true });
      socket.addEventListener('error', () => reject(new Error('socket error')), { once: true });
    });
  }

  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const base = SIGNAL_BASE || `${protocol}//${location.host}`;
  const ws = new WebSocket(base.replace(/^http/i, 'ws'));
  socket = ws;

  ws.addEventListener('message', onSocketMessage);
  ws.addEventListener('close', () => {
    if (socket === ws) socket = null;

    // Ignore drops caused by our own retry loop; it reports failures itself.
    if (suppressDropNotice) return;

    // Once WebRTC is connected the media path no longer needs the server.
    if (pc && pc.connectionState === 'connected') {
      toast('Matchmaking went offline — your call is still connected.');
      return;
    }

    if (state !== 'idle') {
      closePeer();
      releaseMic();
      setState('idle', 'Connection lost', 'The server is unreachable. Try again in a moment.');
      toast('Disconnected from the matchmaking server.');
    }
  });

  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve(ws), { once: true });
    ws.addEventListener('error', () => reject(new Error('socket error')), { once: true });
  });
}

/**
 * Free-tier hosts (Render, Fly) stop the process after a few idle minutes, so
 * the first visitor waits for a cold start. Retry for about a minute before
 * telling anyone the server is down.
 */
async function connectSocketWithRetry(onRetry) {
  const waits = [0, 1500, 2500, 4000, 6000, 8000, 12000, 12000, 12000];
  let lastError = null;
  suppressDropNotice = true;
  try {
    for (let attempt = 0; attempt < waits.length; attempt += 1) {
      if (waits[attempt]) {
        if (onRetry) onRetry(attempt);
        await new Promise((resolve) => setTimeout(resolve, waits[attempt]));
      }
      if (state === 'idle') throw new Error('cancelled');
      try {
        return await connectSocket();
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError || new Error('socket error');
  } finally {
    suppressDropNotice = false;
  }
}

async function onSocketMessage(event) {
  let msg;
  try {
    msg = JSON.parse(event.data);
  } catch {
    return;
  }
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'searching') {
    if (state !== 'searching') {
      setState('searching', COPY.searchingTitle, COPY.searchingLine);
    }
    return;
  }

  if (msg.type === 'matched') {
    await beginPeer(Boolean(msg.initiator), msg.peerId);
    return;
  }

  if (msg.type === 'peer-left') {
    onPeerLeft();
    return;
  }

  if (msg.type === 'signal') {
    await handleSignal(msg.payload);
    return;
  }

  if (msg.type === 'error') {
    toast(msg.message || 'Something went wrong.');
    if (msg.code === 'rate_limited' && state === 'searching') cancelSearch();
  }
}

/* ------------------------------------------------------------------ */
/* WebRTC                                                              */
/* ------------------------------------------------------------------ */

/** Trade a little latency for smoother audio on jittery networks. */
function tuneReceiver(receiver) {
  if (!receiver) return;
  try {
    // Chrome/Edge: target jitter buffer in milliseconds.
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 200;
    // Firefox/Safari: requested playout delay in seconds.
    if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0.2;
  } catch {
    /* unsupported — browser defaults are fine */
  }
}

async function tuneSender(sender) {
  if (!sender) return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = 64_000;
    params.encodings[0].networkPriority = 'high';
    await sender.setParameters(params);
  } catch {
    /* not supported on this browser */
  }
}

async function restartOffer(conn) {
  if (conn !== pc || !conn.localDescription) return;
  try {
    const offer = await conn.createOffer({ iceRestart: true });
    await conn.setLocalDescription(offer);
    send({ type: 'signal', payload: { description: conn.localDescription } });
  } catch {
    /* the recovery timer will take it from here */
  }
}

function requestIceRestart(conn) {
  if (conn !== pc || conn.restartPending) return;
  conn.restartPending = true;
  setTimeout(() => {
    conn.restartPending = false;
  }, 5000);

  if (conn.isPrimary) restartOffer(conn);
  else send({ type: 'signal', payload: { needRestart: true } });
}

/**
 * Give a broken connection one chance to recover (ICE restart) before moving
 * on to a new stranger. A short network switch shouldn't kill the call.
 */
function scheduleRecovery(conn, delayMs) {
  clearTimeout(dropTimer);
  dropTimer = setTimeout(() => {
    if (conn !== pc || conn.connectionState === 'connected') return;

    if ((conn.recoveryAttempts || 0) < 1) {
      conn.recoveryAttempts = 1;
      toast('Audio hiccup — reconnecting…');
      requestIceRestart(conn);
      scheduleRecovery(conn, 12000);
      return;
    }

    toast('The call dropped. Finding someone else…');
    nextStranger();
  }, delayMs);
}

function createPeer(initiator = false) {
  const conn = new RTCPeerConnection(iceConfig);
  pc = conn;
  pendingIce = [];
  conn.isPrimary = initiator;
  conn.recoveryAttempts = 0;
  conn.restartPending = false;

  conn.onicecandidate = (event) => {
    if (event.candidate) {
      send({ type: 'signal', payload: { candidate: event.candidate } });
    }
  };

  conn.ontrack = (event) => {
    tuneReceiver(event.receiver);
    const [stream] = event.streams;
    if (!stream) return;
    ui.remote.srcObject = stream;
    ui.remote.volume = volume;
    ui.remote.play().catch(() => {
      toast('Tap the page once to enable sound.');
    });
    attachRemoteMeter(stream);
  };

  conn.onconnectionstatechange = () => {
    if (conn !== pc) return;
    const status = conn.connectionState;

    if (status === 'connected') {
      clearTimeout(dropTimer);
      conn.recoveryAttempts = 0;
      conn.getReceivers().forEach((receiver) => {
        if (receiver.track && receiver.track.kind === 'audio') tuneReceiver(receiver);
      });
      if (state !== 'in-call') {
        setState('in-call', COPY.liveTitle, COPY.liveLine);
        startTimer();
      }
      startQualityWatch(conn);
    } else if (status === 'failed') {
      scheduleRecovery(conn, 0);
    } else if (status === 'disconnected') {
      scheduleRecovery(conn, DROP_GRACE_MS);
    }
  };

  if (localStream) {
    localStream.getAudioTracks().forEach((track) => {
      const sender = conn.addTrack(track, localStream);
      tuneSender(sender);
    });
  }
  return conn;
}

/** Call window.hushStats() in the console during a call to see audio health. */
async function collectStats(conn) {
  if (!conn) return { state, inCall: false, note: 'No active peer connection.' };

  const report = await conn.getStats();
  const candidates = new Map();
  let inbound = null;
  let pair = null;
  let transport = null;

  report.forEach((stat) => {
    if (stat.type === 'local-candidate' || stat.type === 'remote-candidate') {
      candidates.set(stat.id, stat);
    }
    if (stat.type === 'inbound-rtp' && (stat.kind === 'audio' || stat.mediaType === 'audio')) {
      inbound = stat;
    }
    if (stat.type === 'transport') transport = stat;
  });

  if (transport && transport.selectedCandidatePairId) {
    pair = report.get(transport.selectedCandidatePairId) || null;
  }
  if (!pair) {
    report.forEach((stat) => {
      if (stat.type === 'candidate-pair' && stat.nominated && stat.state === 'succeeded') {
        pair = stat;
      }
    });
  }

  const summary = {
    state,
    connection: conn.connectionState,
    ice: conn.iceConnectionState,
    rttMs: pair && pair.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null,
    route: null,
    received: null,
    lost: null,
    lossPercent: null,
    jitterMs: null,
  };

  if (pair) {
    const local = candidates.get(pair.localCandidateId);
    const remote = candidates.get(pair.remoteCandidateId);
    summary.route = {
      local: local ? `${local.candidateType}/${local.protocol}` : 'unknown',
      remote: remote ? `${remote.candidateType}/${remote.protocol}` : 'unknown',
      relayed: Boolean(
        (local && local.candidateType === 'relay') || (remote && remote.candidateType === 'relay')
      ),
    };
  }

  if (inbound) {
    const received = inbound.packetsReceived || 0;
    const lost = inbound.packetsLost || 0;
    summary.received = received;
    summary.lost = lost;
    summary.lossPercent =
      received + lost > 0 ? Number(((lost / (received + lost)) * 100).toFixed(2)) : 0;
    summary.jitterMs = inbound.jitter != null ? Math.round(inbound.jitter * 1000) : null;
  }

  return summary;
}

window.hushStats = async function hushStats() {
  const summary = await collectStats(pc);
  console.table(summary);
  return summary;
};

/**
 * Watch call health in the background. Bad audio is usually packet loss or
 * jitter, so say it once instead of leaving people wondering whether it's them.
 */
function stopQualityWatch() {
  if (qualityTimer) clearInterval(qualityTimer);
  qualityTimer = null;
}

function startQualityWatch(conn) {
  stopQualityWatch();
  qualityWarned = false;

  qualityTimer = setInterval(async () => {
    if (conn !== pc || conn.connectionState !== 'connected') return;

    const stats = await collectStats(conn).catch(() => null);
    if (!stats || qualityWarned) return;

    const lossy = stats.lossPercent != null && stats.lossPercent > 5;
    const jittery = stats.jitterMs != null && stats.jitterMs > 60;
    if (!lossy && !jittery) return;

    qualityWarned = true;
    console.warn('hush: poor audio path', stats);
    toast(
      stats.route && stats.route.relayed
        ? 'Weak signal — the audio may break up. Moving closer to the router helps.'
        : 'Choppy connection — audio may cut out. Switching networks usually fixes it.'
    );
  }, 5000);
}

async function beginPeer(initiator, id) {
  closePeer();
  peerId = id || null;
  setState('connecting', COPY.connectingTitle, COPY.connectingLine);

  const conn = createPeer(initiator);
  if (!initiator) return; // the other side creates the offer

  try {
    const offer = await conn.createOffer();
    await conn.setLocalDescription(offer);
    send({ type: 'signal', payload: { description: conn.localDescription } });
  } catch {
    toast('Couldn’t start the call. Trying someone else…');
    nextStranger();
  }
}

async function handleSignal(payload) {
  if (!payload) return;

  try {
    if (payload.needRestart) {
      if (pc && pc.isPrimary) restartOffer(pc);
      return;
    }

    if (payload.description) {
      if (!pc) createPeer();
      await pc.setRemoteDescription(payload.description);
      await flushIce();

      if (payload.description.type === 'offer') {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        send({ type: 'signal', payload: { description: pc.localDescription } });
      }
      return;
    }

    if (payload.candidate) {
      if (pc && pc.remoteDescription) {
        await pc.addIceCandidate(payload.candidate);
      } else {
        pendingIce.push(payload.candidate);
      }
    }
  } catch {
    /* A stale candidate or a call that already ended — safe to ignore. */
  }
}

async function flushIce() {
  if (!pc) return;
  const queued = pendingIce;
  pendingIce = [];
  for (const candidate of queued) {
    try {
      await pc.addIceCandidate(candidate);
    } catch {
      /* ignore malformed or stale candidates */
    }
  }
}

function closePeer() {
  pendingIce = [];
  peerId = null;
  clearTimeout(dropTimer);
  stopTimer();
  stopQualityWatch();
  ui.timer.hidden = true;

  if (pc) {
    pc.onicecandidate = null;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    try {
      pc.close();
    } catch {
      /* already closed */
    }
    pc = null;
  }

  if (remoteSource) {
    try {
      remoteSource.disconnect();
    } catch {
      /* already detached */
    }
    remoteSource = null;
  }
  if (remoteAnalyser) {
    try {
      remoteAnalyser.disconnect();
    } catch {
      /* already detached */
    }
    remoteAnalyser = null;
  }

  ui.remote.srcObject = null;
  document.body.classList.remove('remote-speaking');
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

async function start() {
  if (state !== 'idle') return;
  if (!gatePassed()) {
    openGate();
    return;
  }

  ui.mainBtn.disabled = true;

  try {
    const [micOk] = await Promise.all([ensureMic(), loadIceConfig()]);
    if (!micOk) return;

    setState('searching', COPY.searchingTitle, COPY.searchingLine);
    await connectSocketWithRetry(() =>
      setState(
        'searching',
        'Waking up the server…',
        'The free server sleeps when nobody is around. Give it a few seconds.'
      )
    );
    send({ type: 'join' });
  } catch (err) {
    releaseMic();
    closePeer();
    if (err && err.message === 'cancelled') return; // user hit stop mid-retry
    setState('idle', COPY.idleTitle, COPY.idleLine);
    toast('Can’t reach the server. Is it running?');
  } finally {
    ui.mainBtn.disabled = false;
  }
}

function cancelSearch() {
  send({ type: 'leave' });
  closePeer();
  releaseMic();
  setState('idle', COPY.idleTitle, COPY.idleLine);
}

async function nextStranger() {
  if (state === 'idle') return;
  closePeer();
  setState('searching', COPY.searchingNewTitle, COPY.searchingLine);

  try {
    await connectSocketWithRetry(() =>
      setState('searching', 'Waking up the server…', 'Reconnecting. This can take a moment.')
    );
    send({ type: 'next' });
  } catch (err) {
    releaseMic();
    if (err && err.message === 'cancelled') return;
    setState('idle', 'Connection lost', 'The server is unreachable. Try again in a moment.');
    toast('Disconnected from the matchmaking server.');
  }
}

function endCall() {
  send({ type: 'leave' });
  closePeer();
  releaseMic();
  setState('idle', COPY.idleTitle, COPY.idleLine);
}

function onPeerLeft() {
  if (state === 'idle') return;
  closePeer();
  setState('searching', COPY.leftTitle, COPY.leftLine);
  send({ type: 'next' });
}

function reportStranger() {
  if (!peerId) return;
  send({ type: 'report', peerId, reason: 'user report' });
  toast('Reported — you won’t be matched with them again.');
  endCall();
}

ui.mainBtn.addEventListener('click', () => {
  if (state === 'searching') cancelSearch();
  else start();
});

ui.muteBtn.addEventListener('click', toggleMute);
ui.nextBtn.addEventListener('click', nextStranger);
ui.stopBtn.addEventListener('click', endCall);
ui.reportBtn.addEventListener('click', reportStranger);

// Some browsers block autoplay until a gesture: retry on the next tap.
document.addEventListener('click', () => {
  if (ui.remote.srcObject && ui.remote.paused) {
    ui.remote.play().catch(() => {});
  }
});

document.addEventListener('keydown', (event) => {
  if (event.repeat || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key === 'm' || event.key === 'M') toggleMute();
  if (event.key === 'n' || event.key === 'N') {
    if (state === 'in-call' || state === 'connecting') nextStranger();
  }
});

window.addEventListener('pagehide', () => {
  send({ type: 'leave' });
});

setState('idle', COPY.idleTitle, COPY.idleLine);

// Everything is wired up: let people press the button.
ui.mainBtn.disabled = false;
window.hushReady = true;
