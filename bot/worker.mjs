import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { AI_UNAVAILABLE, AiError, MAX_HISTORY_MESSAGES, scopedMessages } from './ai.mjs';
import { ExchangeClient } from './exchange-client.mjs';
import { collectAttachments, confirmFiles, deliveredFileIds, listGenerated, snapshotGenerated, uploadFiles } from './media.mjs';
import { PiRpcAi } from './pi-rpc.mjs';
import { RoomService } from './room-service.mjs';

export class ApiError extends Error {
  constructor(status) {
    super(`Rocket.Chat request failed (${status})`);
    this.status = status;
  }
}

export class RocketChatApi {
  constructor(config) {
    this.config = config;
  }

  get origin() {
    return new URL(this.config.url).origin;
  }

  authHeaders() {
    return { 'X-User-Id': this.config.userId, 'X-Auth-Token': this.config.authToken };
  }

  async download(path, { maxBytes = 10 * 1024 * 1024, timeoutMs = 60000 } = {}) {
    const base = new URL(this.config.url);
    let url = new URL(path, base);
    for (let hop = 0; hop < 4; hop += 1) {
      if (url.origin !== base.origin) throw new ApiError(403);
      const response = await fetch(url, { headers: this.authHeaders(), redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (!location) throw new ApiError(502);
        url = new URL(location, url);
        continue;
      }
      if (!response.ok || !response.body) throw new ApiError(response.status || 502);
      const length = Number(response.headers.get('content-length'));
      if (Number.isFinite(length) && length > maxBytes) throw new ApiError(413);
      return { stream: Readable.fromWeb(response.body), contentLength: Number.isFinite(length) ? length : null };
    }
    throw new ApiError(508);
  }

  async upload(path, { data, name, mime, timeoutMs = 120000 } = {}) {
    const base = new URL(this.config.url);
    const url = new URL(path, base);
    if (url.origin !== base.origin) throw new ApiError(403);
    const form = new FormData();
    form.append('file', new Blob([data], { type: mime }), name);
    const response = await fetch(url, { method: 'POST', headers: this.authHeaders(), body: form, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new ApiError(response.status);
    const result = await response.json();
    if (result.success === false) throw new ApiError(response.status);
    return result;
  }

  async call(path, { query, body } = {}) {
    const url = new URL(`/api/v1/${path}`, this.config.url);
    for (const [key, value] of Object.entries(query ?? {})) {
      url.searchParams.set(key, String(value));
    }
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: {
        'X-User-Id': this.config.userId,
        'X-Auth-Token': this.config.authToken,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(15000),
      redirect: 'error',
    });
    // Do not include response bodies or request headers in errors or logs.
    if (!response.ok) throw new ApiError(response.status);
    const data = await response.json();
    if (data.success === false) throw new ApiError(response.status);
    return data;
  }
}

export function replyFor(message, userId, allowUnmentioned = false) {
  if (message.t || message.u?._id === userId || typeof message.msg !== 'string' || !message.msg.trim()) return null;
  if (!allowUnmentioned && !message.mentions?.some((mention) => mention._id === userId)) return null;
  const command = message.msg.replace(/@botty\b/gi, '').trim().toLowerCase();
  return command === 'ping' ? 'Pong!' : 'Hello! Mention me with @botty ping to check that I am running.';
}

export function replyId(roomId, messageId) {
  return `homelab-${createHash('sha256').update(`${roomId}:${messageId}`).digest('hex').slice(0, 32)}`;
}

export function openState(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS rooms (rid TEXT PRIMARY KEY, cursor TEXT NOT NULL, active INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS processed (id TEXT PRIMARY KEY, done INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY, files TEXT NOT NULL DEFAULT '[]', done INTEGER NOT NULL DEFAULT 0);
  `);
  return db;
}

export class BotWorker {
  constructor({ api, db, userId, ai = null, exchange = null, roomService = null, now = () => new Date().toISOString(), log = () => {} }) {
    Object.assign(this, { api, db, userId, ai, exchange, roomService, now, log });
    this.roomPeers = new Map();
    this.exchangeClient = exchange ? (exchange.client ?? new ExchangeClient(exchange.socket)) : null;
  }

  async prepareResources(key, context, room, message) {
    if (!this.exchangeClient) return null;
    const thread = message.tmid ? `thread-${message.tmid}` : 'general';
    const prepared = await this.exchangeClient.request({
      op: 'prepare', key, room: room.name ?? room.fname ?? room.rid, thread,
      roomId: room.rid, threadId: message.tmid ?? null,
    });
    const base = prepared.base;
    const baseline = await snapshotGenerated({ exchange: this.exchangeClient, key });
    const scoped = scopedMessages(context);
    const messages = [scoped.current, ...scoped.recent.toReversed(), ...(scoped.root ? [scoped.root] : [])];
    const found = await collectAttachments({
      api: this.api, origin: this.api.origin, messages, currentId: scoped.current._id,
      exchange: this.exchangeClient, key, containerBase: `${base}/downloaded`,
    });
    return { inbox: `${base}/downloaded`, outbox: `${base}/generated`, files: found.files, skipped: found.skipped, baseline };
  }

  async recentFileIds(room) {
    const family = room.t === 'p' ? 'groups' : 'channels';
    const data = await this.api.call(`${family}.history`, { query: { roomId: room.rid, count: 50 } });
    return deliveredFileIds(data.messages ?? []);
  }

  async deliverFiles(room, message, id, text, files) {
    const stored = this.db.prepare('SELECT files, done FROM deliveries WHERE id = ?').get(id);
    const known = new Map(stored ? JSON.parse(stored.files).map((file) => [file.name, file.fileId]) : []);
    const entries = files.map((file) => ({ ...file, fileId: known.get(file.name) ?? null }));
    const missing = entries.filter((file) => !file.fileId);
    if (missing.length) {
      const uploaded = await uploadFiles({ api: this.api, roomId: room.rid, files: missing });
      for (const file of uploaded) {
        const entry = entries.find((item) => !item.fileId && item.name === file.name);
        if (entry) entry.fileId = file.fileId;
      }
      this.db.prepare('INSERT INTO deliveries (id, files) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET files = excluded.files')
        .run(id, JSON.stringify(entries.map(({ name, fileId }) => ({ name, fileId }))));
    }
    const already = stored ? await this.recentFileIds(room) : new Set();
    const confirmed = await confirmFiles({ api: this.api, roomId: room.rid, threadId: message.tmid, text, files: entries, alreadyDelivered: already });
    this.db.prepare('UPDATE deliveries SET done = 1 WHERE id = ?').run(id);
    return confirmed;
  }

  async memberships() {
    const data = await this.api.call('subscriptions.get');
    return (data.update ?? []).filter((room) => ['c', 'p'].includes(room.t) && !room.archived);
  }

  async replyExists(id, roomId) {
    try {
      const data = await this.api.call('chat.getMessage', { query: { msgId: id } });
      return data.message?.u?._id === this.userId && data.message?.rid === roomId;
    } catch (error) {
      if (error instanceof ApiError && error.status === 400) return false;
      throw error;
    }
  }

  async addressed(room, message, fresh = false) {
    if (message.mentions?.some((mention) => mention._id === this.userId)) return true;
    if (!['c', 'p'].includes(room.t) || !message.u?._id || message.u._id === this.userId) return false;
    if (fresh || !this.roomPeers.has(room.rid)) {
      let peer = null;
      try {
        const family = room.t === 'p' ? 'groups' : 'channels';
        // No online-status filter: offline members still count.
        const data = await this.api.call(`${family}.members`, { query: { roomId: room.rid, count: 3, offset: 0 } });
        const ids = new Set((data.members ?? []).map((member) => member._id));
        if (data.total === 2 && data.members?.length === 2 && ids.size === 2 && ids.has(this.userId)) {
          peer = [...ids].find((id) => id !== this.userId) ?? null;
        }
      } catch (error) {
        this.log({ event: 'room_mode_failed', status: error instanceof ApiError ? error.status : 'internal', roomId: room.rid });
      }
      this.roomPeers.set(room.rid, peer);
    }
    return this.roomPeers.get(room.rid) === message.u._id;
  }

  async conversationContext(room, message) {
    if (message.rid !== room.rid || !Number.isFinite(Date.parse(message.ts))) throw new AiError('context_invalid');
    const threadId = typeof message.tmid === 'string' && message.tmid ? message.tmid : null;
    let messages;
    if (threadId) {
      // Validate the opening message before fetching any thread replies.
      const root = await this.api.call('chat.getMessage', { query: { msgId: threadId } });
      if (root.message?._id !== threadId || root.message.rid !== room.rid || root.message.tmid || root.message.t || root.message.e2e) {
        throw new AiError('context_scope');
      }
      const data = await this.api.call('chat.getThreadMessages', {
        query: { tmid: threadId, count: MAX_HISTORY_MESSAGES + 1, offset: 0, sort: JSON.stringify({ ts: -1 }), aroundId: message._id },
      });
      messages = [root.message, ...(data.messages ?? [])];
    } else {
      const family = room.t === 'p' ? 'groups' : 'channels';
      const data = await this.api.call(`${family}.history`, {
        query: {
          roomId: room.rid, latest: message.ts, inclusive: 'true', count: MAX_HISTORY_MESSAGES + 1,
          offset: 0, sort: JSON.stringify({ ts: -1 }), showThreadMessages: 'false',
        },
      });
      messages = data.messages ?? [];
    }
    return { roomId: room.rid, threadId, current: message, messages };
  }

  markProcessed(messageId) {
    this.db.prepare('INSERT INTO processed (id, done) VALUES (?, 1) ON CONFLICT(id) DO UPDATE SET done = 1').run(messageId);
  }

  async processMessage(room, message) {
    const previous = this.db.prepare('SELECT done FROM processed WHERE id = ?').get(message._id);
    if (previous?.done) return;
    let text = replyFor(message, this.userId, true);
    if (text && await this.addressed(room, message)) {
      const id = replyId(room.rid, message._id);
      // A pending row means a previous process may have sent this response.
      if (!previous || !(await this.replyExists(id, room.rid))) {
        const joined = await this.memberships();
        if (!joined.some((item) => item.rid === room.rid)) return;
        if (!(await this.addressed(room, message, true))) {
          this.markProcessed(message._id);
          return;
        }
        this.db.prepare('INSERT OR IGNORE INTO processed (id) VALUES (?)').run(message._id);
        let resources = null;
        if (this.ai && text !== 'Pong!') {
          try {
            const context = await this.conversationContext(room, message);
            // History requests can race with membership changes too.
            const beforeGeneration = await this.memberships();
            if (!beforeGeneration.some((item) => item.rid === room.rid) || !(await this.addressed(room, message, true))) {
              this.markProcessed(message._id);
              return;
            }
            if (this.roomService && !(await this.roomService.permitted(room, message, this.addressed.bind(this)))) {
              this.markProcessed(message._id);
              return;
            }
            try { resources = await this.prepareResources(id, context, room, message); }
            catch { this.log({ event: 'attachments_failed' }); }
            const scope = this.roomService?.begin({
              room, message, addressed: this.addressed.bind(this), getContext: this.conversationContext.bind(this),
            });
            try {
              text = await this.ai.reply(message.msg, context, resources);
              if (scope) text = this.roomService.stagedReply(scope) ?? text;
            } finally {
              if (scope) this.roomService.end(scope);
            }
          } catch (error) {
            this.log({ event: 'ai_failed', status: error instanceof AiError ? error.status ?? error.reason : 'internal' });
            text = AI_UNAVAILABLE;
            resources = null;
          }
          // Membership can change while the provider generates its response.
          const stillJoined = await this.memberships();
          if (!stillJoined.some((item) => item.rid === room.rid) || !(await this.addressed(room, message, true))
            || this.roomService && !(await this.roomService.permitted(room, message, this.addressed.bind(this)))) {
            this.markProcessed(message._id);
            return;
          }
        }
        try {
          const outbox = resources && this.exchangeClient
            ? await listGenerated({ exchange: this.exchangeClient, key: id, baseline: resources.baseline, containerBase: resources.outbox })
            : { files: [], skipped: [] };
          if (outbox.files.length) {
            await this.deliverFiles(room, message, id, text, outbox.files);
          } else {
            await this.api.call('chat.sendMessage', {
              body: { message: { _id: id, rid: room.rid, msg: text, ...(message.tmid ? { tmid: message.tmid } : {}) } },
            });
          }
        } catch (error) {
          // A lost text response must not produce a second reply. File delivery checks recent room files.
          if (!(await this.replyExists(id, room.rid))) throw error;
        }
        this.log({ event: 'reply', roomId: room.rid, sourceId: message._id, replyId: id, attachments: resources?.files?.length ?? 0 });
        if (this.exchangeClient) await this.exchangeClient.request({ op: 'clean', key: id }).catch(() => {});
      }
    }
    this.markProcessed(message._id);
  }

  async step() {
    this.roomPeers.clear();
    const joined = await this.memberships();
    const liveIds = new Set(joined.map((room) => room.rid));
    for (const room of this.db.prepare('SELECT rid FROM rooms WHERE active = 1').all()) {
      if (!liveIds.has(room.rid)) {
        this.db.prepare('UPDATE rooms SET active = 0 WHERE rid = ?').run(room.rid);
        this.log({ event: 'room_removed', roomId: room.rid });
      }
    }
    const roomData = await this.api.call('rooms.get');
    const metadata = new Map((roomData.update ?? []).map((room) => [room._id, room]));
    for (const room of joined) {
      if (!metadata.has(room.rid) || metadata.get(room.rid).encrypted || metadata.get(room.rid).archived) continue;
      let saved = this.db.prepare('SELECT cursor, active FROM rooms WHERE rid = ?').get(room.rid);
      if (!saved?.active) {
        const cursor = this.now();
        this.db.prepare('INSERT INTO rooms VALUES (?, ?, 1) ON CONFLICT(rid) DO UPDATE SET cursor = excluded.cursor, active = 1').run(room.rid, cursor);
        this.log({ event: 'room_added', roomId: room.rid });
        // Do not process messages from before the bot joined or rejoined.
        continue;
      }
      const latest = this.now();
      const family = room.t === 'p' ? 'groups' : 'channels';
      let offset = 0;
      let cursor = saved.cursor;
      while (true) {
        const data = await this.api.call(`${family}.history`, {
          query: {
            roomId: room.rid, oldest: saved.cursor, latest, inclusive: 'true',
            count: 100, offset, sort: JSON.stringify({ ts: 1 }), showThreadMessages: 'true',
          },
        });
        const messages = data.messages ?? [];
        for (const message of messages) {
          if (message.rid !== room.rid || typeof message._id !== 'string' || typeof message.ts !== 'string') continue;
          if (message.ts < saved.cursor || message.ts > latest) continue;
          await this.processMessage(room, message);
          if (message.ts > cursor) cursor = message.ts;
        }
        if (messages.length < 100) break;
        offset += messages.length;
      }
      this.db.prepare('UPDATE rooms SET cursor = ? WHERE rid = ?').run(cursor, room.rid);
    }
  }
}

async function main() {
  process.umask(0o077);
  const config = JSON.parse(readFileSync(process.env.BOT_CONFIG ?? '/run/bot/config.json', 'utf8'));
  const api = new RocketChatApi(config);
  const me = await api.call('me');
  if (me._id !== config.userId || me.username !== 'botty' || me.roles?.includes('admin') || !me.roles?.includes('bot')) {
    throw new Error('Bot identity or permissions check failed');
  }
  const ai = config.ai ? new PiRpcAi(config.ai) : null;
  if (ai) await ai.start();
  const exchange = config.exchange ?? (config.ai ? { socket: resolve(dirname(config.ai.command), 'rpc', 'exchange.sock') } : null);
  if (exchange && !exchange.socket?.startsWith('/')) throw new Error('Exchange configuration check failed');
  const db = openState(process.env.BOT_STATE ?? '/var/lib/bot/state.sqlite');
  const log = (event) => console.log(JSON.stringify({ time: new Date().toISOString(), ...event }));
  const roomService = ai && exchange ? new RoomService({ api, userId: config.userId }) : null;
  if (roomService) await roomService.start(resolve(dirname(exchange.socket), 'room.sock'));
  const worker = new BotWorker({ api, db, userId: config.userId, ai, exchange, roomService, log });
  let stopping = false;
  process.once('SIGTERM', () => { stopping = true; });
  process.once('SIGINT', () => { stopping = true; });
  log({ event: 'started', aiBackend: ai ? 'pi-rpc' : null, aiProvider: ai ? 'deepseek' : null, aiModel: ai ? 'deepseek-flash' : null });
  while (!stopping) {
    try {
      await worker.step();
    } catch (error) {
      log({ event: 'poll_failed', status: error instanceof ApiError ? error.status : 'internal' });
    }
    if (!stopping) await delay(5000);
  }
  if (roomService) await roomService.close();
  if (ai) await ai.close();
  db.close();
  log({ event: 'stopped' });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error(JSON.stringify({ event: 'startup_failed' }));
    process.exitCode = 1;
  });
}
