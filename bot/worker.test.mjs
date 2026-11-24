import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { attachmentFileName } from './isolation/attachment-cache.mjs';
import { ApiError, BotWorker, openState, replyFor, replyId } from './worker.mjs';
import { AI_UNAVAILABLE, MAX_HISTORY_MESSAGES } from './ai.mjs';
import { PiRpcAi } from './pi-rpc.mjs';
import { RoomService } from './room-service.mjs';

const botId = 'bot-id';
const room = { rid: 'test-room', t: 'p' };
const message = (id, msg = '@botty ping', extra = {}) => ({
  _id: id, rid: room.rid, msg, ts: '2026-01-01T00:00:01.000Z',
  u: { _id: 'human-id' }, mentions: [{ _id: botId }], ...extra,
});

function fixture() {
  const db = openState(':memory:');
  const state = { rooms: [room], messages: [], replies: new Map(), calls: [], time: '2026-01-01T00:00:00.000Z', loseResponse: false, dropMembership: false,
    memberIds: [botId, 'human-id', 'other-id'], memberQueries: [], memberError: false, memberResponse: null, joinBeforeSecondLookup: false,
    contextQueries: [], contextError: false, dropDuringHistory: false, roomInfo: {}, uploads: [], confirms: [], downloads: [], fileContent: Buffer.from('%PDF-1.4') };
  const api = {
    origin: 'http://rc.local',
    async download(path) {
      state.downloads.push(path);
      return { stream: Readable.from([state.fileContent]), contentLength: state.fileContent.length };
    },
    async upload(path, { name }) {
      state.uploads.push({ path, name });
      const id = `upload-${state.uploads.length}`;
      return { file: { _id: id, url: `/file-upload/${id}/${name}` } };
    },
    async call(path, options = {}) {
      state.calls.push(path);
      if (path === 'subscriptions.get') {
        if (state.dropMembership && state.calls.filter((p) => p === path).length > 1) return { update: [] };
        return { update: state.rooms };
      }
      if (path === 'rooms.get') return { update: state.rooms.map((r) => ({ _id: r.rid })) };
      if (path.endsWith('.info')) {
        const found = state.rooms.find((r) => r.rid === options.query.roomId);
        return { [path.startsWith('groups.') ? 'group' : 'channel']: found ? { _id: found.rid, t: found.t, name: 'Test room', ...state.roomInfo } : null };
      }
      if (path.endsWith('.members')) {
        state.memberQueries.push({ path, ...options.query });
        if (state.memberError) throw new ApiError(403);
        if (state.joinBeforeSecondLookup && state.memberQueries.length >= 2) state.memberIds = [botId, 'human-id', 'third-id'];
        const members = state.memberIds.map((_id) => ({ _id, status: 'offline' }));
        return state.memberResponse ?? { members: members.slice(0, options.query.count), total: members.length };
      }
      if (path.endsWith('.history')) {
        const q = options.query;
        if (!q.oldest) {
          state.contextQueries.push({ path, ...q });
          if (state.contextError) throw new ApiError(403);
          if (state.dropDuringHistory) state.rooms = [];
        }
        const messages = state.messages.filter((m) => m.rid === q.roomId && (!q.oldest || m.ts >= q.oldest) && (q.latest === undefined || m.ts <= q.latest) && (q.showThreadMessages !== 'false' || !m.tmid));
        messages.sort((a, b) => a.ts.localeCompare(b.ts) * (q.sort ? JSON.parse(q.sort).ts : 1));
        return { messages: messages.slice(q.offset ?? 0, (q.offset ?? 0) + q.count) };
      }
      if (path === 'chat.getThreadMessages') {
        state.contextQueries.push({ path, ...options.query });
        if (state.contextError) throw new ApiError(403);
        return { messages: state.messages.filter((m) => m.tmid === options.query.tmid).sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, options.query.count) };
      }
      if (path.startsWith('rooms.mediaConfirm/')) {
        state.confirms.push({ path, body: options.body });
        const fileId = path.split('/').at(-1);
        const sent = { _id: `confirm-${fileId}`, rid: room.rid, msg: options.body.msg, u: { _id: botId }, ts: state.time, file: { _id: fileId }, ...(options.body.tmid ? { tmid: options.body.tmid } : {}) };
        state.messages.push(sent);
        return { message: sent };
      }
      if (path === 'chat.sendMessage') {
        const msg = options.body.message;
        assert.ok(!state.replies.has(msg._id), 'must not send the same response twice');
        state.replies.set(msg._id, { ...msg, u: { _id: botId } });
        if (state.loseResponse) throw new ApiError(502);
        return { message: msg };
      }
      if (path === 'chat.getMessage') {
        const found = state.replies.get(options.query.msgId) ?? state.messages.find((m) => m._id === options.query.msgId);
        if (!found) throw new ApiError(400);
        return { message: found };
      }
      throw new Error(`Unexpected endpoint: ${path}`);
    },
  };
  const worker = (options = {}) => new BotWorker({ api, db, userId: botId, now: () => state.time, ...options });
  return { api, db, state, worker };
}

const using = (name, fn) => test(name, async () => {
  const f = fixture();
  try { await fn(f); } finally { f.db.close(); }
});

test('reply rules: ping, mention, ordinary message, own message, system event', () => {
  assert.equal(replyFor(message('1'), botId), 'Pong!');
  assert.match(replyFor(message('2', '@botty hello'), botId), /^Hello!/);
  assert.equal(replyFor(message('3', 'ordinary conversation', { mentions: [] }), botId), null);
  assert.equal(replyFor(message('4', '@botty ping', { u: { _id: botId } }), botId), null);
  assert.equal(replyFor(message('5', '@botty ping', { t: 'uj' }), botId), null);
  assert.equal(replyFor(message('6', '@botty-other ping', { mentions: [{ _id: 'other' }] }), botId), null);
});

using('new membership skips old messages, then replies once to a new mention', async ({ state, worker }) => {
  state.messages = [message('old', '@botty ping', { ts: '2025-12-31T23:59:59.000Z' })];
  const w = worker();
  await w.step();
  state.time = '2026-01-01T00:00:02.000Z';
  state.messages.push(message('new'));
  await w.step();
  await w.step();
  assert.equal(state.replies.size, 1);
  assert.equal([...state.replies.values()][0].msg, 'Pong!');
});

using('ordinary messages and the bot own messages remain silent', async ({ state, worker }) => {
  const w = worker(); await w.step();
  state.time = '2026-01-01T00:00:02.000Z';
  state.messages = [message('ordinary', 'no mention', { mentions: [] }), message('own', '@botty ping', { u: { _id: botId } })];
  await w.step();
  assert.equal(state.replies.size, 0);
});

using('restart preserves processed message IDs', async ({ state, worker }) => {
  await worker().step();
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('restart')];
  await worker().step(); await worker().step();
  assert.equal(state.replies.size, 1);
});

using('lost send response does not duplicate a visible reply', async ({ state, worker }) => {
  const w = worker(); await w.step();
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('lost')]; state.loseResponse = true;
  await w.step(); await worker().step();
  assert.equal(state.replies.size, 1);
});

using('pending response from a crash is recovered without another send', async ({ db, state, worker }) => {
  await worker().step();
  const m = message('crash'); const id = replyId(room.rid, m._id);
  db.prepare('INSERT INTO processed (id) VALUES (?)').run(m._id);
  state.replies.set(id, { _id: id, rid: room.rid, u: { _id: botId }, msg: 'Pong!' });
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [m];
  await worker().step();
  assert.equal(state.calls.filter((p) => p === 'chat.sendMessage').length, 0);
  assert.equal(db.prepare('SELECT done FROM processed WHERE id = ?').get(m._id).done, 1);
});

using('new room membership is discovered without restarting', async ({ db, state, worker }) => {
  const w = worker(); await w.step();
  state.rooms.push({ rid: 'second-room', t: 'p' });
  await w.step();
  assert.equal(db.prepare('SELECT active FROM rooms WHERE rid = ?').get('second-room').active, 1);
  state.time = '2026-01-01T00:00:02.000Z';
  state.messages = [message('second', '@botty ping', { rid: 'second-room' })];
  await w.step();
  assert.equal([...state.replies.values()][0].rid, 'second-room');
});

using('removed room is not polled and rejoining skips messages from the absence', async ({ state, worker }) => {
  const w = worker(); await w.step();
  state.rooms = []; state.calls = []; await w.step();
  assert.ok(!state.calls.some((p) => p.endsWith('.history')));
  state.messages = [message('absent')]; state.time = '2026-01-01T00:00:02.000Z'; state.rooms = [room];
  await w.step(); await w.step();
  assert.equal(state.replies.size, 0);
});

using('membership is checked again immediately before replying', async ({ state, worker }) => {
  const w = worker(); await w.step(); state.calls = [];
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('removed')]; state.dropMembership = true;
  await w.step();
  assert.equal(state.replies.size, 0);
});

using('history pagination processes more than 100 messages with equal timestamps', async ({ state, worker }) => {
  const w = worker(); await w.step();
  state.time = '2026-01-01T00:00:02.000Z';
  state.messages = Array.from({ length: 105 }, (_, i) => message(`page-${i}`, 'ordinary', { mentions: [] }));
  state.messages.push(message('last-page'));
  await w.step(); await w.step();
  assert.equal(state.replies.size, 1);
});

using('AI answers a non-ping mention once and does not regenerate after restart', async ({ state, worker }) => {
  const prompts = [];
  const ai = { async reply(prompt) { prompts.push(prompt); return 'An AI answer.'; } };
  await worker({ ai }).step();
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('ai', '@botty explain DNS')];
  await worker({ ai }).step(); await worker({ ai }).step();
  assert.deepEqual(prompts, ['@botty explain DNS']);
  assert.equal(state.replies.size, 1);
  assert.equal([...state.replies.values()][0].msg, 'An AI answer.');
});

using('ping, ordinary messages, and own mentions never call AI', async ({ state, worker }) => {
  let calls = 0;
  const ai = { async reply() { calls++; return 'Must not be called'; } };
  const w = worker({ ai }); await w.step();
  state.time = '2026-01-01T00:00:02.000Z';
  state.messages = [message('ping'), message('ordinary', 'hello', { mentions: [] }), message('own', '@botty hello', { u: { _id: botId } })];
  await w.step();
  assert.equal(calls, 0);
  assert.equal(state.replies.size, 1);
  assert.equal([...state.replies.values()][0].msg, 'Pong!');
});

using('membership loss before AI prevents provider access', async ({ state, worker }) => {
  let calls = 0;
  const ai = { async reply() { calls++; return 'Unused'; } };
  const w = worker({ ai }); await w.step(); state.calls = [];
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('removed-ai', '@botty hello')]; state.dropMembership = true;
  await w.step();
  assert.equal(calls, 0);
  assert.equal(state.replies.size, 0);
});

using('membership loss during AI generation prevents posting the response', async ({ state, worker }) => {
  const ai = { async reply() { state.rooms = []; return 'Discard this answer'; } };
  const w = worker({ ai }); await w.step();
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('removed-during-ai', '@botty hello')];
  await w.step();
  assert.equal(state.replies.size, 0);
});

using('AI failure posts one safe fallback without logging provider error content', async ({ state, worker }) => {
  let calls = 0; const logs = [];
  const ai = { async reply() { calls++; throw new Error('provider detail must not be logged'); } };
  const options = { ai, log: (event) => logs.push(event) };
  await worker(options).step();
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('ai-failure', '@botty hello')];
  await worker(options).step(); await worker(options).step();
  assert.equal(calls, 1);
  assert.equal(state.replies.size, 1);
  assert.equal([...state.replies.values()][0].msg, AI_UNAVAILABLE);
  assert.ok(logs.some((event) => event.event === 'ai_failed'));
  assert.ok(!JSON.stringify(logs).includes('provider detail'));
});

using('a visible pending AI reply is recovered without another provider request', async ({ db, state, worker }) => {
  let calls = 0;
  const ai = { async reply() { calls++; return 'Unused'; } };
  await worker({ ai }).step();
  const m = message('ai-pending', '@botty hello'); const id = replyId(room.rid, m._id);
  db.prepare('INSERT INTO processed (id) VALUES (?)').run(m._id);
  state.replies.set(id, { _id: id, rid: room.rid, u: { _id: botId }, msg: 'Already sent' });
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [m];
  await worker({ ai }).step();
  assert.equal(calls, 0);
  assert.equal(state.calls.filter((path) => path === 'chat.sendMessage').length, 0);
});

using('lost AI send response does not regenerate or duplicate the reply', async ({ state, worker }) => {
  let calls = 0;
  const ai = { async reply() { calls++; return 'An AI answer'; } };
  await worker({ ai }).step();
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('ai-lost', '@botty hello')]; state.loseResponse = true;
  await worker({ ai }).step(); await worker({ ai }).step();
  assert.equal(calls, 1);
  assert.equal(state.replies.size, 1);
});

test('reply helper allows unmentioned text only when explicitly enabled', () => {
  assert.equal(replyFor(message('plain-ping', 'ping', { mentions: [] }), botId, true), 'Pong!');
  assert.match(replyFor(message('plain-ai', 'hello', { mentions: [] }), botId, true), /^Hello!/);
  assert.equal(replyFor(message('blank', '  ', { mentions: [] }), botId, true), null);
  assert.equal(replyFor(message('own-plain', 'hello', { mentions: [], u: { _id: botId } }), botId, true), null);
});

using('two-member private room answers unmentioned AI requests and local ping once', async ({ state, worker }) => {
  state.memberIds = [botId, 'human-id']; const prompts = [];
  const ai = { async reply(prompt) { prompts.push(prompt); return 'Pair answer'; } };
  const w = worker({ ai }); await w.step();
  state.time = '2026-01-01T00:00:02.000Z';
  state.messages = [message('pair-ai', 'Explain DNS', { mentions: [] }), message('pair-ping', 'ping', { mentions: [] })];
  await w.step(); await worker({ ai }).step();
  assert.deepEqual(prompts, ['Explain DNS']);
  assert.equal(state.replies.size, 2);
  assert.deepEqual(new Set([...state.replies.values()].map((m) => m.msg)), new Set(['Pair answer', 'Pong!']));
  assert.ok(state.memberQueries.every((q) => q.path === 'groups.members' && q.count === 3 && !('status' in q)));
});

using('two-member public channel also supports unmentioned replies', async ({ state, worker }) => {
  state.rooms = [{ ...room, t: 'c' }]; state.memberIds = [botId, 'human-id'];
  const w = worker(); await w.step();
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('public-pair', 'ping', { mentions: [] })];
  await w.step();
  assert.equal([...state.replies.values()][0].msg, 'Pong!');
  assert.ok(state.memberQueries.every((q) => q.path === 'channels.members'));
});

using('larger rooms require mentions even when other members are offline', async ({ state, worker }) => {
  let calls = 0; const ai = { async reply() { calls++; return 'Unused'; } };
  const w = worker({ ai }); await w.step();
  state.time = '2026-01-01T00:00:02.000Z';
  state.messages = [message('larger-plain', 'Explain DNS', { mentions: [] }), message('larger-ping', 'ping', { mentions: [] }), message('larger-mentioned', '@botty ping')];
  await w.step();
  assert.equal(calls, 0);
  assert.equal(state.replies.size, 1);
  assert.equal([...state.replies.values()][0].msg, 'Pong!');
  assert.equal(state.memberQueries.length, 1, 'larger-room lookup is cached for the poll cycle');
});

using('a third member joining before generation prevents sending text to AI', async ({ db, state, worker }) => {
  state.memberIds = [botId, 'human-id']; state.joinBeforeSecondLookup = true;
  let calls = 0; const ai = { async reply() { calls++; return 'Unused'; } };
  const w = worker({ ai }); await w.step();
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('third-before', 'hello', { mentions: [] })];
  await w.step();
  assert.equal(calls, 0);
  assert.equal(state.replies.size, 0);
  assert.equal(db.prepare('SELECT done FROM processed WHERE id=?').get('third-before').done, 1);
});

using('a third member joining during generation discards and finalizes an unmentioned request', async ({ db, state, worker }) => {
  state.memberIds = [botId, 'human-id']; let calls = 0;
  const ai = { async reply() { calls++; state.memberIds.push('third-id'); return 'Discard this answer'; } };
  const w = worker({ ai }); await w.step();
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('third-during', 'hello', { mentions: [] })];
  await w.step();
  state.memberIds = [botId, 'human-id']; await worker({ ai }).step();
  assert.equal(calls, 1);
  assert.equal(state.replies.size, 0);
  assert.equal(db.prepare('SELECT done FROM processed WHERE id=?').get('third-during').done, 1);
});

using('room mode changes automatically as members join and leave without replaying ignored text', async ({ state, worker }) => {
  state.memberIds = [botId, 'human-id']; let calls = 0;
  const ai = { async reply() { calls++; return 'Pair answer'; } };
  const w = worker({ ai }); await w.step();
  state.time = '2026-01-01T00:00:02.000Z'; state.messages = [message('mode-two', 'hello', { mentions: [] })]; await w.step();
  state.memberIds.push('third-id'); state.time = '2026-01-01T00:00:04.000Z';
  state.messages.push(message('mode-three', 'ordinary', { mentions: [], ts: '2026-01-01T00:00:03.000Z' })); await w.step();
  state.memberIds = [botId, 'human-id']; state.time = '2026-01-01T00:00:06.000Z';
  state.messages.push(message('mode-two-again', 'hello again', { mentions: [], ts: '2026-01-01T00:00:05.000Z' })); await w.step();
  assert.equal(calls, 2);
  assert.equal(state.replies.size, 2);
});

using('member lookup failure falls back to mention-only behavior', async ({ state, worker }) => {
  state.memberError = true; const logs = []; let calls = 0;
  const ai = { async reply() { calls++; return 'Unused'; } };
  const w = worker({ ai, log: (event) => logs.push(event) }); await w.step();
  state.time = '2026-01-01T00:00:02.000Z';
  state.messages = [message('unknown-plain', 'hello', { mentions: [] }), message('unknown-mention', '@botty ping')];
  await w.step();
  assert.equal(calls, 0);
  assert.equal(state.replies.size, 1);
  assert.ok(logs.some((e) => e.event === 'room_mode_failed' && e.status === 403));
});

using('two-member mode requires a complete member list containing the bot and message author', async ({ state, worker }) => {
  const w = worker(); const plain = message('verify-peer', 'hello', { mentions: [] });
  for (const response of [
    { total: 2, members: [{ _id: botId }] },
    { total: 2, members: [{ _id: botId }, { _id: botId }] },
    { total: 3, members: [{ _id: botId }, { _id: 'human-id' }] },
    { members: [{ _id: botId }, { _id: 'human-id' }] },
    { total: 2, members: [{ _id: 'other-id' }, { _id: 'human-id' }] },
    { total: 2, members: [{ _id: botId }, { _id: 'other-id' }] },
    { total: 1, members: [{ _id: botId }] },
  ]) {
    state.memberResponse = response;
    assert.equal(await w.addressed(room, plain, true), false);
  }
});

using('pair mode still ignores the bot own messages and system events', async ({ state, worker }) => {
  state.memberIds = [botId, 'human-id']; let calls = 0;
  const ai = { async reply() { calls++; return 'Unused'; } };
  const w = worker({ ai }); await w.step();
  state.time = '2026-01-01T00:00:02.000Z';
  state.messages = [message('pair-own', 'hello', { mentions: [], u: { _id: botId } }), message('pair-system', 'hello', { mentions: [], t: 'uj' })];
  await w.step();
  assert.equal(calls, 0);
  assert.equal(state.replies.size, 0);
  assert.equal(state.memberQueries.length, 0);
});

using('room context includes prior human and bot replies but excludes other rooms, threads, future messages, and the current request', async ({ state, worker }) => {
  const prompts = [];
  const ai = new PiRpcAi(null, { client: { async prompt(text) { prompts.push(JSON.parse(text)); return 'Context answer'; } } });
  const current = message('context-current', '@botty what did we decide?', { ts: '2026-01-01T00:01:00.000Z' });
  state.messages = [
    message('prior', 'Use the green server', { mentions: [] }),
    message('bot-prior', 'I noted that choice', { u: { _id: botId, username: 'botty' }, ts: '2026-01-01T00:00:02.000Z' }),
    message('other-room', 'Wrong room', { rid: 'elsewhere' }),
    message('other-thread', 'Wrong thread', { tmid: 'unrelated-thread' }),
    message('future', 'Not yet said', { ts: '2026-01-01T00:02:00.000Z' }), current,
  ];
  await worker({ ai }).processMessage(room, current);
  assert.deepEqual(prompts[0].history.map((m) => m.id), ['prior', 'bot-prior']);
  assert.equal(prompts[0].history[1].sender, 'botty');
  assert.equal(prompts[0].currentRequest.text, 'what did we decide?');
  assert.equal(prompts[0].conversation.threadId, null);
  assert.equal(state.contextQueries[0].count, MAX_HISTORY_MESSAGES + 1);
  assert.equal(state.contextQueries[0].latest, current.ts);
  assert.equal(state.contextQueries[0].showThreadMessages, 'false');
});

using('thread context keeps the opening message and same-thread replies, then posts inside that thread', async ({ state, worker }) => {
  const prompts = [];
  const ai = new PiRpcAi(null, { client: { async prompt(text) { prompts.push(JSON.parse(text)); return 'Thread answer'; } } });
  const current = message('thread-current', '@botty summarize', { tmid: 'thread-root', ts: '2026-01-01T00:01:00.000Z' });
  state.messages = [
    message('thread-root', 'Opening decision'),
    message('thread-prior', 'Use plan B', { tmid: 'thread-root', ts: '2026-01-01T00:00:02.000Z' }),
    message('other-thread', 'Use plan C', { tmid: 'other-root' }),
    message('room-only', 'Unrelated room conversation'), current,
  ];
  await worker({ ai }).processMessage(room, current);
  assert.deepEqual(prompts[0].history.map((m) => m.id), ['thread-root', 'thread-prior']);
  assert.equal(prompts[0].conversation.threadId, 'thread-root');
  assert.equal([...state.replies.values()][0].tmid, 'thread-root');
  assert.equal(state.contextQueries[0].path, 'chat.getThreadMessages');
  assert.equal(state.contextQueries[0].aroundId, current._id);
  assert.equal(state.contextQueries[0].count, MAX_HISTORY_MESSAGES + 1);
});

using('a thread root from another room blocks provider access and thread retrieval', async ({ state, worker }) => {
  let calls = 0;
  const ai = { async reply() { calls++; return 'Unused'; } };
  state.messages = [message('foreign-root', 'Foreign', { rid: 'elsewhere' })];
  await worker({ ai }).processMessage(room, message('foreign-current', '@botty hello', { tmid: 'foreign-root' }));
  assert.equal(calls, 0);
  assert.ok(!state.calls.includes('chat.getThreadMessages'));
  assert.equal([...state.replies.values()][0].msg, AI_UNAVAILABLE);
});

using('history failures do not call Pi or log message content', async ({ state, worker }) => {
  let calls = 0; const logs = [];
  state.contextError = true;
  const ai = { async reply() { calls++; return 'Unused'; } };
  await worker({ ai, log: (event) => logs.push(event) }).processMessage(room, message('history-denied', '@botty test text'));
  assert.equal(calls, 0);
  assert.equal([...state.replies.values()][0].msg, AI_UNAVAILABLE);
  assert.ok(!JSON.stringify(logs).includes('test text'));
});

using('membership loss during history retrieval prevents provider access and sending', async ({ state, worker }) => {
  let calls = 0;
  state.dropDuringHistory = true;
  await worker({ ai: { async reply() { calls++; return 'Unused'; } } }).processMessage(room, message('history-removal', '@botty hello'));
  assert.equal(calls, 0);
  assert.equal(state.replies.size, 0);
});

using('public rooms and discussions fetch history only from their own room ID', async ({ state, worker }) => {
  const discussion = { rid: 'discussion-room', t: 'c', prid: 'parent-room' };
  state.rooms = [discussion];
  const current = message('discussion-current', '@botty summarize', { rid: discussion.rid });
  const contexts = [];
  await worker({ ai: { async reply(text, context) { contexts.push(context); return 'Discussion answer'; } } }).processMessage(discussion, current);
  assert.equal(state.contextQueries[0].path, 'channels.history');
  assert.equal(state.contextQueries[0].roomId, discussion.rid);
  assert.equal(contexts[0].roomId, discussion.rid);
  assert.equal([...state.replies.values()][0].rid, discussion.rid);
});

using('local thread ping stays in its thread without fetching history or calling Pi', async ({ state, worker }) => {
  await worker({ ai: { async reply() { assert.fail('ping must not reach Pi'); } } }).processMessage(room, message('thread-ping', '@botty ping', { tmid: 'ping-root' }));
  assert.equal([...state.replies.values()][0].tmid, 'ping-root');
  assert.equal(state.contextQueries.length, 0);
});

function fakeExchange() {
  const states = new Map();
  const documents = new Map();
  const attachments = new Map();
  let clock = 0;
  const pathOf = (base, folder, name) => `${base}|${folder}|${name}`;
  const segment = (value) => String(value ?? '').replace(/[^\w.-]+/g, '-');
  return {
    states,
    documents,
    seed(key, folder, name, data) {
      const { base } = states.get(key);
      documents.set(pathOf(base, folder, name), { data: Buffer.from(data), mtimeMs: ++clock });
    },
    async request({ op, key, name, data, folder = 'generated', room, thread, fileId, messageIds = [] }) {
      if (op === 'prepare') {
        const base = `/workspaces/${segment(room)}/${segment(thread)}`;
        states.set(key, { base });
        return { ok: true, base };
      }
      const state = states.get(key);
      if (!state) throw new Error('state');
      if (op === 'attachment_lookup') {
        const entry = attachments.get(`${state.base}|${fileId}`);
        const file = entry && documents.get(pathOf(state.base, 'downloaded', entry.name));
        if (!file || createHash('sha256').update(file.data).digest('hex') !== entry.sha256) return { ok: true, cached: null };
        entry.messageIds = [...new Set([...entry.messageIds, ...messageIds])];
        return { ok: true, cached: { name: entry.name, size: file.data.length, sha256: entry.sha256 } };
      }
      if (op === 'attachment_put') {
        const buffer = Buffer.from(data, 'base64');
        const sha256 = createHash('sha256').update(buffer).digest('hex');
        let candidate = attachmentFileName(name, fileId);
        const previous = documents.get(pathOf(state.base, 'downloaded', candidate));
        if (previous && !previous.data.equals(buffer)) candidate = attachmentFileName(name, fileId, sha256.slice(0, 12));
        if (!documents.has(pathOf(state.base, 'downloaded', candidate))) documents.set(pathOf(state.base, 'downloaded', candidate), { data: buffer, mtimeMs: ++clock });
        attachments.set(`${state.base}|${fileId}`, { name: candidate, sha256, messageIds });
        return { ok: true, name: candidate, size: buffer.length, sha256 };
      }
      if (op === 'put') {
        const index = name.lastIndexOf('.');
        const stem = index > 0 ? name.slice(0, index) : name;
        const extension = index > 0 ? name.slice(index) : '';
        let candidate = name;
        for (let suffix = 2; documents.has(pathOf(state.base, 'downloaded', candidate)); suffix += 1) candidate = `${stem}-${suffix}${extension}`;
        documents.set(pathOf(state.base, 'downloaded', candidate), { data: Buffer.from(String(data), 'base64'), mtimeMs: ++clock });
        return { ok: true, name: candidate, size: Buffer.from(String(data), 'base64').length };
      }
      if (op === 'list') {
        const prefix = `${state.base}|${folder}|`;
        return {
          ok: true,
          files: [...documents].filter(([path]) => path.startsWith(prefix)).map(([path, value]) => ({ name: path.slice(prefix.length), size: value.data.length, mtimeMs: value.mtimeMs })),
        };
      }
      if (op === 'get') {
        const entry = documents.get(pathOf(state.base, folder, name));
        if (!entry) throw new Error('missing');
        return { ok: true, data: entry.data.toString('base64'), mtimeMs: entry.mtimeMs };
      }
      if (op === 'clean') { states.delete(key); return { ok: true }; }
      throw new Error('op');
    },
  };
}

using('current message attachments are copied into the room folder and described to Pi', async ({ state, worker }) => {
  const exchange = fakeExchange();
  await worker({ exchange: { client: exchange } }).step();
  const source = message('attach-current', '@botty summarize', {
    ts: '2026-01-01T00:00:02.000Z',
    files: [{ _id: 'file-1', name: 'report.pdf', type: 'application/pdf', size: 8 }],
  });
  state.time = source.ts; state.messages = [source];
  let seen;
  const ai = {
    async reply(prompt, context, resources) {
      seen = resources;
      assert.equal(exchange.documents.get('/workspaces/test-room/general|downloaded|report__file-1.pdf').data.toString(), '%PDF-1.4');
      return 'Summary of the attached report.';
    },
  };
  await worker({ ai, exchange: { client: exchange } }).step();
  const key = replyId(room.rid, source._id);
  assert.equal(seen.files.length, 1);
  assert.equal(seen.files[0].path, '/workspaces/test-room/general/downloaded/report__file-1.pdf');
  assert.equal(seen.files[0].origin, 'current');
  assert.equal(seen.inbox, '/workspaces/test-room/general/downloaded');
  assert.equal(seen.outbox, '/workspaces/test-room/general/generated');
  assert.equal([...state.replies.values()][0].msg, 'Summary of the attached report.');
  assert.equal(state.downloads.length, 1);
  assert.equal(exchange.states.has(key), false);
  assert.ok(exchange.documents.has('/workspaces/test-room/general|downloaded|report__file-1.pdf'));
});

using('a later request collects a captionless file without answering the file-only message', async ({ state, worker }) => {
  const exchange = fakeExchange();
  const attachment = message('file-only-source', '', {
    mentions: [], files: [{ _id: 'upload-empty', name: 'report.pdf', type: 'application/pdf', size: 8 }],
  });
  const current = message('file-only-follow-up', '@botty summarize the earlier file', { ts: '2026-01-01T00:00:02.000Z' });
  state.messages = [attachment, current];
  let resources;
  const ai = { async reply(prompt, context, files) { resources = files; return 'Summary'; } };
  const w = worker({ ai, exchange: { client: exchange } });
  await w.processMessage(room, attachment);
  assert.equal(state.replies.size, 0);
  assert.equal(resources, undefined);
  await w.processMessage(room, current);
  assert.equal(resources.files.length, 1);
  assert.equal(resources.files[0].fileId, 'upload-empty');
  assert.deepEqual(resources.files[0].messageIds, ['file-only-source']);
  assert.equal(resources.files[0].origin, 'history');
  assert.equal(state.downloads.length, 1);
});

using('follow-up requests reuse prior attachments after per-request exchange state is cleaned', async ({ state, worker }) => {
  const exchange = fakeExchange();
  const attachment = message('cached-source', 'Please read this', {
    mentions: [], files: [{ _id: 'upload-a', name: 'report.pdf', type: 'application/pdf', size: 8 }],
  });
  state.messages = [attachment];
  const resources = [];
  const ai = { async reply(prompt, context, files) { resources.push(files); return 'Answer'; } };
  const w = worker({ ai, exchange: { client: exchange } });
  for (const [index, id] of ['follow-up-a', 'follow-up-b'].entries()) {
    const current = message(id, '@botty summarize the attachment', { ts: `2026-01-01T00:00:0${index + 2}.000Z` });
    state.messages.push(current);
    await w.processMessage(room, current);
  }
  assert.equal(state.downloads.length, 1);
  assert.equal(resources[0].files[0].path, resources[1].files[0].path);
  assert.equal(resources[1].files[0].cached, true);
  assert.equal(exchange.states.size, 0);
  assert.equal(exchange.documents.size, 1);
});

using('unsupported and oversized attachments are reported without stopping the answer', async ({ state, worker }) => {
  const exchange = fakeExchange();
  await worker({ exchange: { client: exchange } }).step();
  const source = message('attach-skip', '@botty hello', {
    ts: '2026-01-01T00:00:02.000Z',
    files: [
      { _id: 'file-exe', name: 'tool.exe', type: 'application/octet-stream', size: 4 },
      { _id: 'file-big', name: 'huge.pdf', type: 'application/pdf', size: 20 * 1024 * 1024 },
    ],
  });
  state.time = source.ts; state.messages = [source];
  let seen;
  const ai = { async reply(prompt, context, resources) { seen = resources; return 'Answer without attachments.'; } };
  await worker({ ai, exchange: { client: exchange } }).step();
  assert.deepEqual(seen.skipped.map((item) => item.reason).sort(), ['file_too_large', 'unsupported_type']);
  assert.equal(state.downloads.length, 0);
  assert.equal([...state.replies.values()][0].msg, 'Answer without attachments.');
});

using('generated files are uploaded, confirmed with the reply, and kept in the room folder', async ({ state, worker }) => {
  const exchange = fakeExchange();
  await worker({ exchange: { client: exchange } }).step();
  const source = message('deliver-files', '@botty make a report', { ts: '2026-01-01T00:00:02.000Z' });
  state.time = source.ts; state.messages = [source];
  const key = replyId(room.rid, source._id);
  const ai = {
    async reply() {
      exchange.seed(key, 'generated', 'report.pdf', '%PDF-report');
      return 'The report is attached.';
    },
  };
  await worker({ ai, exchange: { client: exchange } }).step();
  assert.equal(state.uploads.length, 1);
  assert.equal(state.uploads[0].name, 'report.pdf');
  assert.equal(state.confirms.length, 1);
  assert.equal(state.confirms[0].body.msg, 'The report is attached.');
  assert.ok(state.messages.some((m) => m.file?._id === 'upload-1'));
  assert.equal(exchange.states.has(key), false);
  assert.equal(exchange.documents.get('/workspaces/test-room/general|generated|report.pdf').data.toString(), '%PDF-report');
});

using('a retry does not upload or confirm an already delivered file a second time', async ({ db, state, worker }) => {
  const exchange = fakeExchange();
  await worker({ exchange: { client: exchange } }).step();
  const source = message('deliver-retry', '@botty make a report', { ts: '2026-01-01T00:00:02.000Z' });
  state.time = source.ts; state.messages = [source];
  const key = replyId(room.rid, source._id);
  const ai = { async reply() { exchange.seed(key, 'generated', 'report.pdf', '%PDF'); return 'Attached.'; } };
  const options = { ai, exchange: { client: exchange } };
  await worker(options).step();
  assert.equal(state.uploads.length, 1);
  assert.equal(state.confirms.length, 1);
  db.prepare('UPDATE processed SET done = 0 WHERE id = ?').run(source._id);
  await worker(options).step();
  assert.equal(state.uploads.length, 1);
  assert.equal(state.confirms.length, 1);
});

using('an unsupported generated file falls back to a text reply without uploading', async ({ state, worker }) => {
  const exchange = fakeExchange();
  await worker({ exchange: { client: exchange } }).step();
  const source = message('deliver-unsupported', '@botty make a tool', { ts: '2026-01-01T00:00:02.000Z' });
  state.time = source.ts; state.messages = [source];
  const key = replyId(room.rid, source._id);
  const ai = { async reply() { exchange.seed(key, 'generated', 'tool.exe', 'x'); return 'Done.'; } };
  await worker({ ai, exchange: { client: exchange } }).step();
  assert.equal(state.uploads.length, 0);
  assert.equal(state.confirms.length, 0);
  assert.equal([...state.replies.values()][0].msg, 'Done.');
});

using('room skill reads bot-scoped context and stages exactly one durable thread reply', async ({ api, state, worker }) => {
  const roomService = new RoomService({ api, userId: botId });
  const current = message('skill-current', '@botty summarize this room', { tmid: 'skill-root', ts: '2026-01-01T00:01:00.000Z' });
  state.messages = [message('skill-root', 'Opening'), message('skill-prior', 'Earlier reply', { tmid: 'skill-root' }), current];
  const ai = {
    async reply() {
      const input = (op, extra) => ({ op, requestId: current._id, ...extra });
      assert.equal((await roomService.handle(input('info'))).room.id, room.rid);
      assert.equal((await roomService.handle(input('members'))).members.length, 3);
      assert.deepEqual((await roomService.handle(input('history'))).history.map((item) => item.id), ['skill-root', 'skill-prior']);
      assert.equal((await roomService.handle(input('reply', { text: 'Summary @all' }))).sent, false);
      assert.equal(state.replies.size, 0, 'staging does not send');
      return 'A final answer that must not create a second message';
    },
  };
  const w = worker({ ai, roomService });
  await w.processMessage(room, current);
  await w.processMessage(room, current);
  assert.equal(state.replies.size, 1);
  assert.equal([...state.replies.values()][0].msg, 'Summary ＠all');
  assert.equal([...state.replies.values()][0].tmid, 'skill-root');
  assert.equal([...state.replies.keys()][0], replyId(room.rid, current._id));
  assert.equal(roomService.active, null);
});

using('staged room replies retain lost-response duplicate prevention', async ({ api, state, worker }) => {
  const roomService = new RoomService({ api, userId: botId });
  let generations = 0;
  const current = message('staged-lost', '@botty reply here');
  const ai = { async reply() {
    generations++;
    await roomService.handle({ op: 'reply', requestId: current._id, text: 'Staged response' });
    return 'Unused';
  } };
  state.loseResponse = true;
  await worker({ ai, roomService }).processMessage(room, current);
  await worker({ ai, roomService }).processMessage(room, current);
  assert.equal(generations, 1);
  assert.equal(state.replies.size, 1);
  assert.equal([...state.replies.values()][0].msg, 'Staged response');
});

using('failed Pi generation discards staged text and revokes room access', async ({ api, state, worker }) => {
  const roomService = new RoomService({ api, userId: botId });
  const current = message('staged-failed', '@botty reply here');
  const ai = { async reply() {
    await roomService.handle({ op: 'reply', requestId: current._id, text: 'Do not send this' });
    throw new Error('Generation failed');
  } };
  await worker({ ai, roomService }).processMessage(room, current);
  assert.equal([...state.replies.values()][0].msg, AI_UNAVAILABLE);
  assert.equal(roomService.active, null);
  await assert.rejects(roomService.handle({ op: 'info', requestId: current._id }));
});

using('membership and pair-mode changes discard staged room replies', async ({ api, state, worker }) => {
  for (const change of ['removed', 'third-member']) {
    state.rooms = [room]; state.memberIds = [botId, 'human-id'];
    const roomService = new RoomService({ api, userId: botId });
    const current = message(`staged-${change}`, 'Reply here', { mentions: [] });
    const ai = { async reply() {
      await roomService.handle({ op: 'reply', requestId: current._id, text: 'Discard this reply' });
      if (change === 'removed') state.rooms = [];
      else state.memberIds.push('third-id');
      return 'Unused';
    } };
    await worker({ ai, roomService }).processMessage(room, current);
    assert.equal(state.replies.size, 0);
    assert.equal(roomService.active, null);
  }
});

using('archiving or encrypting a room during generation prevents final delivery', async ({ api, state, worker }) => {
  for (const property of ['archived', 'encrypted']) {
    state.roomInfo = {};
    const roomService = new RoomService({ api, userId: botId });
    const current = message(`staged-${property}`, '@botty reply here');
    const ai = { async reply() {
      await roomService.handle({ op: 'reply', requestId: current._id, text: 'Discard this reply' });
      state.roomInfo[property] = true;
      return 'Unused';
    } };
    await worker({ ai, roomService }).processMessage(room, current);
    assert.equal(state.replies.size, 0);
    assert.equal(roomService.active, null);
  }
});

using('unavailable, archived, or encrypted room metadata blocks AI and room skill access', async ({ api, state, worker }) => {
  for (const info of [{ archived: true }, { encrypted: true }, { _id: 'another-room' }]) {
    state.roomInfo = info;
    const roomService = new RoomService({ api, userId: botId });
    const ai = { async reply() { assert.fail('Unexpected AI call'); } };
    await worker({ ai, roomService }).processMessage(room, message(`metadata-${Object.keys(info)[0]}`, '@botty inspect'));
    assert.equal(state.replies.size, 0);
    assert.equal(roomService.active, null);
  }
});

using('ping and unaddressed messages do not open a room skill scope', async ({ api, state, worker }) => {
  const roomService = new RoomService({ api, userId: botId });
  roomService.begin = () => assert.fail('Unexpected room scope');
  const ai = { async reply() { assert.fail('Unexpected AI call'); } };
  const w = worker({ ai, roomService });
  await w.processMessage(room, message('skill-ping'));
  await w.processMessage(room, message('skill-ordinary', 'Ordinary text', { mentions: [] }));
  assert.equal(state.replies.size, 1);
});
