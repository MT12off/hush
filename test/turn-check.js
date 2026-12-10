'use strict';

/**
 * Self-test for scripts/check-turn.js.
 *
 * Starts a fake STUN server on localhost (UDP and TCP) that answers binding
 * requests the way coturn does, then runs the real checker against it. This
 * keeps the packet encoding honest — if a real TURN box is unreachable, the
 * problem is the network or coturn, not our parser.
 */

const assert = require('node:assert');
const dgram = require('node:dgram');
const net = require('node:net');
const { spawn } = require('node:child_process');
const path = require('node:path');

const CHECK = path.join(__dirname, '..', 'scripts', 'check-turn.js');

/** Build a STUN Binding Success response for the request received. */
function respond(request, address) {
  const transactionId = request.subarray(8, 20);
  const value = Buffer.alloc(8);
  value.writeUInt8(0x00, 0); // reserved
  value.writeUInt8(0x01, 1); // IPv4
  value.writeUInt16BE(address.port ^ 0x2112, 2);
  const ip = address.address.split('.').map(Number);
  [0x21, 0x12, 0xa4, 0x42].forEach((mask, i) => value.writeUInt8(ip[i] ^ mask, 4 + i));

  const message = Buffer.alloc(20 + 4 + 8);
  message.writeUInt16BE(0x0101, 0); // Binding Success
  message.writeUInt16BE(12, 2); // attribute area length
  message.writeUInt32BE(0x2112a442, 4);
  transactionId.copy(message, 8);
  message.writeUInt16BE(0x0020, 20); // XOR-MAPPED-ADDRESS
  message.writeUInt16BE(8, 22);
  value.copy(message, 24);
  return message;
}

function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHECK, ...args], {
      // Run outside the repo root so a local .env can't leak TURN_URLS in.
      cwd: __dirname,
      env: { ...process.env, TURN_URLS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (out += chunk));
    child.on('close', (code) => resolve({ code, out }));
  });
}

(async () => {
  const udp = dgram.createSocket('udp4');
  await new Promise((resolve) => udp.bind(0, '127.0.0.1', resolve));
  const udpPort = udp.address().port;
  udp.on('message', (message, remote) => {
    udp.send(respond(message, remote), remote.port, remote.address);
  });

  const tcp = net.createServer((socket) => {
    socket.once('data', (request) => {
      const response = respond(request, { address: '127.0.0.1', port: socket.remotePort });
      const framing = Buffer.alloc(2);
      framing.writeUInt16BE(response.length, 0);
      socket.write(Buffer.concat([framing, response]));
    });
  });
  await new Promise((resolve) => tcp.listen(0, '127.0.0.1', resolve));
  const tcpPort = tcp.address().port;

  try {
    const good = await run([
      `stun:127.0.0.1:${udpPort}`,
      `turn:127.0.0.1:${tcpPort}?transport=tcp`,
    ]);
    assert.strictEqual(good.code, 0, `checker failed against fake STUN:\n${good.out}`);
    assert.match(good.out, /ok\s+STUN 127\.0\.0\.1/);
    assert.match(good.out, /ok\s+TURN 127\.0\.0\.1/);
    assert.match(good.out, /your IP:\s+127\.0\.0\.1:/);

    // A closed port must fail loudly, not report success.
    const bad = await run(['turn:127.0.0.1:1']);
    assert.strictEqual(bad.code, 1, 'checker should exit 1 on an unreachable server');
    assert.match(bad.out, /FAIL/);

    // Nothing configured must be a distinct, explained exit.
    const none = await run([]);
    assert.strictEqual(none.code, 2);
    assert.match(none.out, /No TURN server to check/);
  } finally {
    udp.close();
    tcp.close();
  }

  console.log('TURN checker self-test passed.');
})();
