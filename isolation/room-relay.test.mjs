import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { relayRoom, ROOM_REQUEST_LIMIT } from './room-relay.mjs';
import { RoomService } from '../room-service.mjs';

function call(port, body, path = '/room', method = 'POST', headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path, method, headers: { ...headers, 'Content-Length': Buffer.byteLength(payload) } }, async (response) => {
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      resolve({ status: response.statusCode, data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function listen(server, address) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    if (typeof address === 'string') server.listen(address, resolve);
    else server.listen(0, '127.0.0.1', resolve);
  });
}

async function close(server) {
  await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
}

test('loopback relay reaches only the bound host room service with no caller auth headers', async () => {
  const room = { rid: 'room-a', t: 'p' };
  const message = { _id: 'request-a', rid: room.rid, msg: 'Room details', ts: '2026-01-01T00:00:00.000Z', u: { _id: 'human' } };
  const apiCalls = [];
  const service = new RoomService({ userId: 'bot', api: { async call(path, options) {
    apiCalls.push({ path, options });
    if (path === 'subscriptions.get') return { update: [room] };
    if (path === 'groups.info') return { group: { _id: room.rid, t: room.t, name: 'Room A' } };
    assert.fail('Unexpected API call');
  } } });
  const socketPath = join(process.cwd(), `.room-${randomBytes(3).toString('hex')}`);
  await service.start(socketPath);
  const relay = http.createServer((req, res) => relayRoom(req, res, socketPath));
  await listen(relay);
  try {
    const port = relay.address().port;
    const input = { op: 'info', requestId: message._id };
    assert.equal((await call(port, input)).status, 403);
    const scope = service.begin({ room, message, addressed: async () => true, getContext: async () => null });
    const result = await call(port, input, '/room', 'POST', { 'X-User-Id': 'another-user', 'X-Auth-Token': 'not-a-credential' });
    assert.equal(result.status, 200);
    assert.equal(result.data.room.id, room.rid);
    assert.ok(apiCalls.filter(({ options }) => options).every(({ options }) => options.query.roomId === room.rid && !options.headers));
    for (const [body, path, method] of [
      [input, '/room?roomId=room-b', 'POST'], [input, '/api/v1/groups.list', 'POST'],
      [input, '/room', 'GET'], ['{', '/room', 'POST'],
      ['x'.repeat(ROOM_REQUEST_LIMIT + 1), '/room', 'POST'],
      [{ ...input, roomId: 'room-b' }, '/room', 'POST'],
    ]) {
      await assert.doesNotReject(async () => {
        assert.equal((await call(port, body, path, method)).status, 403);
      }, `Expected safe denial for ${method} ${path}, body length ${JSON.stringify(body).length}`);
    }
    service.end(scope);
    assert.equal((await call(port, input)).status, 403);
  } finally { await close(relay); await service.close(); }
});

test('relay errors and unsuccessful host bodies never reach the caller', async () => {
  const socketPath = join(process.cwd(), `.room-${randomBytes(3).toString('hex')}`);
  const host = http.createServer((req, res) => {
    req.resume();
    res.writeHead(500);
    res.end('Internal diagnostic that must not escape');
  });
  await listen(host, socketPath);
  const relay = http.createServer((req, res) => relayRoom(req, res, socketPath));
  await listen(relay);
  try {
    const result = await call(relay.address().port, { op: 'info', requestId: 'request' });
    assert.equal(result.status, 403);
    assert.ok(!JSON.stringify(result).includes('Internal diagnostic'));
  } finally { await close(relay); await close(host); }
});

test('the bot-only helper rejects arbitrary operations and extra arguments before connecting', () => {
  const path = fileURLToPath(new URL('./bot-skills/rocket-room/room.mjs', import.meta.url));
  for (const args of [[], ['admin', 'request'], ['info'], ['info', 'request', 'room-b']]) {
    const result = spawnSync(process.execPath, [path, ...args], { encoding: 'utf8', timeout: 2000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr.trim(), 'Room request denied or unavailable');
  }
});
