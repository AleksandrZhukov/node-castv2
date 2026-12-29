const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { once } = require('node:events');
const { tmpdir } = require('node:os');
const path = require('node:path');
const tls = require('node:tls');
const { Client, Server, DeviceAuthMessage } = require('../');
const { CastMessage } = require('../lib/proto');

function selfSigned() {
  const dir = mkdtempSync(path.join(tmpdir(), 'castv2-'));
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=castv2'], { stdio: 'ignore' });
    return { key: readFileSync(key), cert: readFileSync(cert) };
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const credentials = selfSigned();
// Reference bytes produced by castv2@0.1.10.
const GOLDEN = '0800120873656e6465722d301a0a72656365697665722d30220875726e3a7465737428003202c3a9';

async function connect(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server.server, 'listening');
  const client = new Client();
  client.connect({ host: '127.0.0.1', port: server.server.address().port });
  await once(client, 'connect');
  t.after(() => {
    if (client.socket) client.close();
    server.close();
  });
  return client;
}

test('wire format matches castv2@0.1.10', () => {
  const message = { protocolVersion: 0, sourceId: 'sender-0', destinationId: 'receiver-0', namespace: 'urn:test', payloadType: 0, payloadUtf8: 'é' };
  const bytes = CastMessage.serialize(message);
  assert.equal(Buffer.from(bytes).toString('hex'), GOLDEN);
  assert.deepEqual({ ...CastMessage.parse(bytes) }, message);
});

test('rejects a message without required fields', () => {
  assert.throws(() => CastMessage.parse(Buffer.from('0800', 'hex')), /missing required/);
});

test('DeviceAuthMessage round trip keeps Buffers', () => {
  const parsed = DeviceAuthMessage.parse(Buffer.from(DeviceAuthMessage.serialize({
    response: { signature: Buffer.from([1, 2]), clientAuthCertificate: Buffer.from([3]), clientCa: [Buffer.from([4]), Buffer.from([5])] },
  })));
  assert.ok(Buffer.isBuffer(parsed.response.signature));
  assert.deepEqual(parsed.response.clientCa.map((ca) => ca[0]), [4, 5]);
});

test('client and server exchange JSON, binary and large messages', async (t) => {
  const server = new Server(credentials);
  server.on('message', (id, source, destination, namespace, data) => server.send(id, destination, source, namespace, data));
  const client = await connect(t, server);

  const json = client.createChannel('sender-0', 'receiver-0', 'urn:json', 'JSON');
  const raw = client.createChannel('sender-0', 'receiver-0', 'urn:raw');
  for (const payload of [{ type: 'GET_STATUS', requestId: 1 }, { text: 'ж'.repeat(200000) }]) {
    const reply = once(json, 'message');
    json.send(payload);
    assert.deepEqual((await reply)[0], payload);
  }
  const reply = once(raw, 'message');
  raw.send(Buffer.from([0, 255, 1]));
  const [data] = await reply;
  assert.ok(Buffer.isBuffer(data));
  assert.deepEqual([...data], [0, 255, 1]);
});

test('client reassembles split and coalesced packets', async (t) => {
  const message = Buffer.from(GOLDEN, 'hex');
  const header = Buffer.alloc(4);
  header.writeUInt32BE(message.length);
  const packet = Buffer.concat([header, message]);
  const server = tls.createServer(credentials, async (socket) => {
    socket.on('error', () => {});
    socket.setNoDelay(true);
    await once(socket, 'data');
    for (const part of [packet.subarray(0, 2), packet.subarray(2, 9), Buffer.concat([packet.subarray(9), packet])]) {
      socket.write(part);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  });
  const client = await connect(t, { server, listen: (...args) => server.listen(...args), close: () => server.close() });
  let received = 0;
  const done = new Promise((resolve) => client.on('message', () => ++received === 2 && resolve()));
  client.send('a', 'b', 'c', 'go');
  await done;
});

test('client emits close when the server goes away', async (t) => {
  const server = new Server(credentials);
  const client = await connect(t, server);
  // TLS 1.3 clients finish the handshake first, so wait until the server knows this one.
  client.send('sender-0', 'receiver-0', 'urn:test', 'hi');
  await once(server, 'message');
  const closed = once(client, 'close');
  server.close();
  await closed;
  assert.equal(client.socket, null);
});
