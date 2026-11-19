import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { join } from 'node:path';
import { RoomService } from './room-service.mjs';
import { MAX_HISTORY_CHARS, MAX_HISTORY_MESSAGES } from './ai.mjs';

function fixture(type = 'p') {
  const room = { rid: 'room-a', t: type };
  const message = {
    _id: 'request-a', rid: room.rid, msg: '@botty summarize', ts: '2026-01-01T01:00:00.000Z',
    u: { _id: 'human' }, mentions: [{ _id: 'bot' }],
  };
  const state = {
    joined: true, addressed: true, archived: false, encrypted: false, calls: [], clock: 0,
    info: { name: 'room-a', fname: 'Room A', topic: 'Planning', description: 'A room', announcement: '' },
    members: [{ _id: 'human', username: 'alice', name: 'Alice', emails: ['private@example.test'], roles: ['admin'] }],
    total: 1, history: [], onMembers: null, onContext: null,
  };
  const api = {
    async call(path, options) {
      state.calls.push({ path, options });
      if (path === 'subscriptions.get') return { update: state.joined ? [room] : [] };
      if (path.endsWith('.info')) return {
        [type === 'p' ? 'group' : 'channel']: { _id: room.rid, t: type, ...state.info, archived: state.archived, encrypted: state.encrypted },
      };
      if (path.endsWith('.members')) {
        if (state.onMembers) await state.onMembers();
        return { members: state.members, total: state.total };
      }
      assert.fail('Unexpected API endpoint');
    },
  };
  const service = new RoomService({ api, userId: 'bot', now: () => state.clock });
  const input = (op, extra = {}) => ({ op, requestId: message._id, ...extra });
  const begin = () => service.begin({
    room, message, addressed: async () => state.addressed,
    getContext: async () => {
      if (state.onContext) await state.onContext();
      return { roomId: room.rid, threadId: message.tmid ?? null, current: message, messages: state.history };
    },
  });
  return { room, message, state, service, input, begin };
}

function historical(id, msg = 'Earlier text', extra = {}) {
  return { _id: id, rid: 'room-a', msg, ts: '2026-01-01T00:00:00.000Z', u: { username: 'Alice' }, ...extra };
}

test('room API has no access outside an active request or after scope revocation', async () => {
  const f = fixture();
  await assert.rejects(f.service.handle(f.input('info')));
  const scope = f.begin();
  assert.equal((await f.service.handle(f.input('info'))).room.id, f.room.rid);
  f.service.end(scope);
  await assert.rejects(f.service.handle(f.input('info')));
  assert.equal(f.state.calls.length, 4);
});

test('requests cannot choose another request, room, thread, route, identity, or operation', async () => {
  const f = fixture(); f.begin();
  for (const input of [
    null, [], {}, f.input('admin'), f.input('info', { requestId: 'other' }),
    ...['roomId', 'rid', 'threadId', 'tmid', 'url', 'path', 'headers', 'userId', 'offset', 'count', 'text'].map((key) => f.input('info', { [key]: 'other' })),
    f.input('reply', { text: 'Hello', roomId: 'other' }),
  ]) await assert.rejects(f.service.handle(input));
  assert.equal(f.state.calls.length, 0);
  assert.throws(() => f.begin(), /denied/);
});

test('public and private room inspection uses only the selected bot API endpoints', async () => {
  for (const type of ['c', 'p']) {
    const f = fixture(type); f.begin();
    const result = await f.service.handle(f.input('info'));
    assert.equal(result.room.topic, 'Planning');
    assert.equal(result.untrustedData, true);
    assert.ok(f.state.calls.every(({ path }) => ['subscriptions.get', `${type === 'p' ? 'groups' : 'channels'}.info`].includes(path)));
    assert.ok(f.state.calls.filter(({ options }) => options).every(({ options }) => options.query.roomId === f.room.rid));
  }
});

test('member responses are bounded projections without email addresses or roles', async () => {
  const f = fixture(); f.begin(); f.state.total = 40;
  const result = await f.service.handle(f.input('members'));
  assert.deepEqual(result.members, [{ id: 'human', username: 'alice', name: 'Alice' }]);
  assert.equal(result.limited, true);
  assert.ok(!JSON.stringify(result).includes('private@example.test'));
  const call = f.state.calls.find(({ path }) => path.endsWith('.members'));
  assert.deepEqual(call.options.query, { roomId: 'room-a', count: 30, offset: 0 });
  f.state.members = Array.from({ length: 31 }, () => ({ _id: 'human' }));
  await assert.rejects(f.service.handle(f.input('members')));
});

test('history reuses existing scope, cutoff, redaction, and serialization limits', async () => {
  const f = fixture(); f.begin();
  f.state.history = [
    historical('valid'), historical('foreign', 'Other room', { rid: 'room-b' }),
    historical('thread', 'Other thread', { tmid: 'root-b' }),
    historical('future', 'Future', { ts: '2026-01-02T00:00:00.000Z' }),
    historical('system', 'System', { t: 'uj' }), historical('encrypted', 'Encrypted', { e2e: true }),
    historical('sensitive', 'a'.repeat(3000) + ' password=' + 'x'.repeat(24)),
    { ...f.message },
  ];
  const result = await f.service.handle(f.input('history'));
  assert.deepEqual(result.history.map((item) => item.id), ['sensitive', 'valid']);
  assert.match(result.history[0].text, /redacted/);
  assert.equal(result.cutoff, f.message.ts);
  f.state.history = Array.from({ length: 60 }, (_, index) => historical(`item-${index}`, '\\'.repeat(5000)));
  const bounded = await f.service.handle(f.input('history'));
  assert.ok(bounded.history.length <= MAX_HISTORY_MESSAGES);
  assert.ok(JSON.stringify(bounded.history).length <= MAX_HISTORY_CHARS);
});

test('thread inspection cannot include general room messages or another thread', async () => {
  const f = fixture(); f.message.tmid = 'root'; f.begin();
  f.state.history = [historical('root'), historical('reply', 'Reply', { tmid: 'root' }), historical('general'), historical('foreign-thread', 'Other', { tmid: 'other' })];
  const result = await f.service.handle(f.input('history'));
  assert.deepEqual(result.history.map((item) => item.id), ['root', 'reply']);
  assert.equal(result.conversation.threadId, 'root');
});

test('complete room metadata and member labels are checked before truncation', async () => {
  const f = fixture(); f.begin();
  f.state.info.topic = 'x'.repeat(1000) + ' api_key=' + 'z'.repeat(24);
  f.state.members[0].name = f.state.info.topic;
  const info = await f.service.handle(f.input('info'));
  const members = await f.service.handle(f.input('members'));
  assert.match(info.room.topic, /redacted/);
  assert.match(members.members[0].name, /redacted/);
  assert.ok(!JSON.stringify([info, members]).includes('z'.repeat(24)));
});

test('membership, original routing, archived and encrypted state are rechecked', async () => {
  for (const key of ['joined', 'addressed', 'archived', 'encrypted']) {
    const f = fixture(); f.begin(); f.state[key] = !f.state[key];
    await assert.rejects(f.service.handle(f.input('info')));
  }
  const f = fixture(); f.begin();
  f.state.onMembers = async () => { f.state.joined = false; };
  await assert.rejects(f.service.handle(f.input('members')));
  f.state.joined = true;
  f.state.onContext = async () => { f.state.addressed = false; };
  await assert.rejects(f.service.handle(f.input('history')));
});

test('room inspection rejects a mismatched API room and unsupported source contexts', async () => {
  const f = fixture(); f.begin(); f.state.info._id = 'foreign';
  await assert.rejects(f.service.handle(f.input('info')));
  for (const change of [
    (x) => { x.room.t = 'd'; }, (x) => { x.message.rid = 'foreign'; },
    (x) => { x.message.e2e = true; }, (x) => { x.message.t = 'uj'; },
    (x) => { x.message.u._id = 'bot'; }, (x) => { x.message.ts = 'invalid'; },
  ]) {
    const next = fixture(); change(next); assert.throws(next.begin);
  }
});

test('one reply is staged, sanitized, and never sent by the API service', async () => {
  const f = fixture(); const scope = f.begin();
  const result = await f.service.handle(f.input('reply', { text: 'Hello @all\u2014room' }));
  assert.equal(result.sent, false);
  assert.equal(result.status, 'staged');
  assert.equal(f.service.stagedReply(scope), 'Hello ＠all:room');
  await f.service.handle(f.input('reply', { text: 'Hello @all\u2014room' }));
  await assert.rejects(f.service.handle(f.input('reply', { text: 'A second reply' })));
  assert.ok(!f.state.calls.some(({ path }) => path.startsWith('chat.')));
  f.service.end(scope);
  assert.throws(() => f.service.stagedReply(scope));
});

test('credential-like, empty, or oversized replies cannot be staged', async () => {
  const f = fixture(); const scope = f.begin();
  for (const text of ['', ' ', null, 'x'.repeat(3501), 'password=' + 'x'.repeat(24)]) {
    await assert.rejects(f.service.handle(f.input('reply', { text })));
  }
  assert.equal(f.service.stagedReply(scope), null);
});

test('operation count, lifetime, and parallel-operation limits fail closed', async () => {
  const f = fixture(); const scope = f.begin();
  for (let index = 0; index < 8; index++) await f.service.handle(f.input('info'));
  await assert.rejects(f.service.handle(f.input('info')));
  f.service.end(scope); f.begin(); f.state.clock = 240000;
  await assert.rejects(f.service.handle(f.input('info')));
  const g = fixture(); g.begin();
  const first = g.service.handle(g.input('info'));
  await assert.rejects(g.service.handle(g.input('info')));
  await first;
});

test('pending operations and stale request IDs cannot switch to the next room', async () => {
  const f = fixture(); const firstScope = f.begin();
  let release;
  let entered;
  const pending = new Promise((resolve) => { entered = resolve; });
  f.state.onMembers = () => new Promise((resolve) => { release = resolve; entered(); });
  const request = f.service.handle(f.input('members'));
  await pending;
  f.service.end(firstScope);
  f.room.rid = 'room-b'; f.message.rid = f.room.rid; f.message._id = 'request-b';
  const secondScope = f.begin();
  f.service.end(firstScope);
  assert.equal(f.service.active, secondScope);
  release();
  await assert.rejects(request);
  await assert.rejects(f.service.handle({ op: 'info', requestId: 'request-a' }));
});

function request(socketPath, body, path = '/room', method = 'POST') {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request({ socketPath, path, method, headers: { 'Content-Length': Buffer.byteLength(payload) } }, async (res) => {
      const chunks = [];
      for await (const chunk of res) chunks.push(chunk);
      resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

test('host socket denies malformed, oversized, arbitrary-route and inactive requests without raw errors', async () => {
  const f = fixture();
  const socketPath = join(process.cwd(), `.room-${randomBytes(3).toString('hex')}`);
  await f.service.start(socketPath);
  try {
    assert.equal((await request(socketPath, f.input('info'))).status, 403);
    f.begin();
    assert.equal((await request(socketPath, f.input('info'))).status, 200);
    for (const [body, path, method] of [
      ['{', '/room', 'POST'], ['x'.repeat(16385), '/room', 'POST'],
      [f.input('info'), '/room?roomId=foreign', 'POST'], [f.input('info'), '/room', 'GET'],
    ]) {
      const response = await request(socketPath, body, path, method);
      assert.equal(response.status, 403);
      assert.ok(!response.body.includes('SyntaxError'));
    }
  } finally { await f.service.close(); }
});

test('a delayed HTTP body cannot acquire the next active room scope', async () => {
  const f = fixture();
  const socketPath = join(process.cwd(), `.room-${randomBytes(3).toString('hex')}`);
  await f.service.start(socketPath);
  try {
    const oldScope = f.begin();
    const payload = JSON.stringify({ op: 'info', requestId: 'request-b' });
    const headersSeen = new Promise((resolve) => f.service.server.once('request', resolve));
    let req;
    const response = new Promise((resolve, reject) => {
      req = http.request({ socketPath, path: '/room', method: 'POST', headers: { 'Content-Length': Buffer.byteLength(payload) } }, (res) => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.flushHeaders();
    });
    await headersSeen;
    f.service.end(oldScope);
    f.room.rid = 'room-b'; f.message.rid = f.room.rid; f.message._id = 'request-b';
    f.begin();
    req.end(payload);
    assert.equal(await response, 403);
    assert.equal(f.state.calls.length, 0);
    assert.equal((await request(socketPath, f.input('info'))).status, 200);
  } finally { await f.service.close(); }
});

test('starting a second room service never removes an existing service socket', async () => {
  const first = fixture(); const second = fixture();
  const socketPath = join(process.cwd(), `.room-${randomBytes(3).toString('hex')}`);
  await first.service.start(socketPath);
  try {
    first.begin();
    await assert.rejects(second.service.start(socketPath));
    assert.equal((await request(socketPath, first.input('info'))).status, 200);
  } finally { await second.service.close(); await first.service.close(); }
});
