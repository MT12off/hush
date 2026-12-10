'use strict';

/**
 * Check that your TURN server is actually reachable from the outside.
 *
 *   npm run turn:check                                  # uses TURN_URLS from .env
 *   npm run turn:check -- turn:turn.example.com:3478
 *   npm run turn:check -- turn:turn.example.com:3478?transport=tcp
 *
 * It sends a STUN binding request (the first thing a browser does) over UDP or
 * TCP and reports the address the server sees. A reply means the port is open,
 * the DNS is right and coturn is answering. It does not test credentials —
 * `npm run test:turn` does that with a real browser call forced through TURN.
 */

const crypto = require('node:crypto');
const dgram = require('node:dgram');
const net = require('node:net');
const tls = require('node:tls');
const dns = require('node:dns').promises;

const MAGIC_COOKIE = 0x2112a442;
const BINDING_REQUEST = 0x0001;
const BINDING_SUCCESS = 0x0101;
const ATTR_MAPPED_ADDRESS = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const ATTR_SOFTWARE = 0x8022;

if (typeof process.loadEnvFile === 'function') {
  try {
    process.loadEnvFile();
  } catch {
    /* no .env — fine */
  }
}

function buildRequest(transactionId) {
  const message = Buffer.alloc(20);
  message.writeUInt16BE(BINDING_REQUEST, 0);
  message.writeUInt16BE(0, 2);
  message.writeUInt32BE(MAGIC_COOKIE, 4);
  transactionId.copy(message, 8);
  return message;
}

function formatAddress(buffer, offset, xor) {
  const family = buffer[offset + 1];
  let port = buffer.readUInt16BE(offset + 2);
  if (xor) port ^= MAGIC_COOKIE >>> 16;
  if (family === 0x01) {
    const raw = buffer.subarray(offset + 4, offset + 8);
    const address = xor
      ? Buffer.from(raw.map((byte, i) => byte ^ [0x21, 0x12, 0xa4, 0x42][i]))
      : raw;
    return `${[...address].join('.')}:${port}`;
  }
  if (family === 0x02 && !xor) {
    // Non-XOR IPv6 is rare; show it roughly rather than failing the check.
    const hex = buffer.subarray(offset + 4, offset + 20).toString('hex');
    const groups = hex.match(/.{4}/g) || [];
    return `[${groups.join(':')}]:${port}`;
  }
  return null;
}

function parseResponse(buffer) {
  if (buffer.length < 20) throw new Error('short STUN response');
  const type = buffer.readUInt16BE(0);
  const length = buffer.readUInt16BE(2);
  const cookie = buffer.readUInt32BE(4);
  if (cookie !== MAGIC_COOKIE) throw new Error('not a STUN response');
  if (type !== BINDING_SUCCESS) throw new Error(`unexpected STUN message 0x${type.toString(16)}`);

  const end = Math.min(buffer.length, 20 + length);
  let offset = 20;
  let mapped = null;
  let software = null;

  while (offset + 4 <= end) {
    const attrType = buffer.readUInt16BE(offset);
    const attrLength = buffer.readUInt16BE(offset + 2);
    const valueStart = offset + 4;
    const valueEnd = valueStart + attrLength;
    if (valueEnd > end) break;

    if (attrType === ATTR_XOR_MAPPED_ADDRESS) {
      mapped = formatAddress(buffer, valueStart, true) || mapped;
    } else if (attrType === ATTR_MAPPED_ADDRESS) {
      mapped = mapped || formatAddress(buffer, valueStart, false);
    } else if (attrType === ATTR_SOFTWARE) {
      software = buffer.subarray(valueStart, valueEnd).toString('utf8');
    }
    // Attributes are padded to a 4-byte boundary.
    offset = valueStart + Math.ceil(attrLength / 4) * 4;
  }

  return { mapped, software };
}

function udpCheck(host, port, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const transactionId = crypto.randomBytes(12);

    const finish = (error, result) => {
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        /* already closed */
      }
      error ? reject(error) : resolve(result);
    };

    const timer = setTimeout(
      () => finish(new Error(`no reply in ${timeout}ms (UDP ${port} blocked, or coturn not running)`)),
      timeout
    );

    socket.once('error', (err) => finish(err));
    socket.on('message', (message) => {
      try {
        finish(null, parseResponse(message));
      } catch (err) {
        finish(err);
      }
    });

    socket.send(buildRequest(transactionId), port, host, (err) => {
      if (err) finish(err);
    });
  });
}

function tcpCheck(host, port, timeout = 4000, secure = false) {
  return new Promise((resolve, reject) => {
    const socket = secure
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: false })
      : net.connect({ host, port });
    const transactionId = crypto.randomBytes(12);
    let buffer = Buffer.alloc(0);

    const finish = (error, result) => {
      socket.destroy();
      error ? reject(error) : resolve(result);
    };

    socket.setTimeout(timeout, () =>
      finish(
        new Error(
          secure
            ? `no reply in ${timeout}ms (TLS ${port} blocked, or the certificate is wrong)`
            : `no reply in ${timeout}ms (TCP ${port} blocked?)`
        )
      )
    );
    socket.once('error', (err) => finish(err));
    socket.once(secure ? 'secureConnect' : 'connect', () => socket.write(buildRequest(transactionId)));
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 2) return;
      const length = buffer.readUInt16BE(0);
      if (buffer.length < 2 + length) return;
      try {
        finish(null, parseResponse(buffer.subarray(2, 2 + length)));
      } catch (err) {
        finish(err);
      }
    });
  });
}

function parseTurnUrl(url) {
  const match = /^(turns?|stuns?):([^:?]+):(\d+)(?:\?transport=(udp|tcp))?$/i.exec(url.trim());
  if (!match) return null;
  return {
    scheme: match[1].toLowerCase(),
    host: match[2],
    port: Number(match[3]),
    transport: (match[4] || 'udp').toLowerCase(),
    raw: url.trim(),
  };
}

function collectTargets() {
  const args = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
  const fromEnv = String(process.env.TURN_URLS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  // Cloudflare's managed TURN answers STUN on its anycast UDP endpoint; the
  // TCP/TLS ports there need real credentials, so they aren't a useful probe.
  const fromCloudflare =
    process.env.CF_TURN_KEY_ID || process.env.CF_TURN_TOKEN
      ? ['turn:turn.cloudflare.com:3478?transport=udp']
      : [];
  const raw = args.length ? args : fromEnv.length ? fromEnv : fromCloudflare;
  return raw.map(parseTurnUrl).filter(Boolean);
}

(async () => {
  const targets = collectTargets();
  if (!targets.length) {
    console.error(
      [
        'No TURN server to check.',
        '',
        'Pass one explicitly:',
        '  npm run turn:check -- turn:turn.example.com:3478',
        '',
        'or set TURN_URLS in .env (see .env.example).',
      ].join('\n')
    );
    process.exit(2);
  }

  let failed = 0;

  for (const target of targets) {
    const label = `${target.scheme.toUpperCase()} ${target.host}:${target.port} via ${target.transport.toUpperCase()}`;
    try {
      const addresses = await dns.lookup(target.host, { all: true });
      const kind = addresses.map((a) => a.address).join(', ');
      const result =
        target.transport === 'tcp'
          ? await tcpCheck(target.host, target.port, 4000, target.scheme === 'turns')
          : await udpCheck(target.host, target.port);

      console.log(`ok    ${label}`);
      console.log(`      dns:      ${kind}`);
      console.log(`      server:   ${result.software || 'unknown'}`);
      console.log(`      your IP:  ${result.mapped || 'unreported'}`);
    } catch (err) {
      failed += 1;
      console.log(`FAIL  ${label}`);
      console.log(`      ${err.message}`);
    }
  }

  if (failed) {
    const managed = targets.some((t) => /\.cloudflare\.com$/i.test(t.host));
    console.log('');
    if (managed) {
      console.log('Cloudflare TURN unreachable from this network.');
      console.log('  - UDP 3478 is the main path; some corporate networks block it');
      console.log('  - check the TURN key/token in the dashboard');
      console.log('  - relayed audio only kicks in when a direct path fails, so a');
      console.log('    failure here is not always visible in a local test');
    } else {
      console.log('Things to check on the TURN box:');
      console.log('  - coturn running:   systemctl status coturn');
      console.log('  - firewall open:    3478/udp, 3478/tcp, and the relay range (49160-49200/udp)');
      console.log('  - external-ip set if the VPS is behind NAT');
      console.log('  - DNS points at the TURN box, not the app server');
    }
    process.exit(1);
  }

  console.log('');
  console.log('Reachable. Next: npm run test:turn (proves a real call relays through it).');
})();
