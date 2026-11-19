import { chmodSync } from 'node:fs';
import http from 'node:http';
import { containsCredentials, MAX_HISTORY_MESSAGES, MAX_REPLY_CHARS, prepareConversation, safeReply } from './ai.mjs';

const REQUEST_LIMIT = 16384;
const MAX_CALLS = 8;
const SCOPE_TTL_MS = 240000;

function denied() { throw new Error('Room access denied'); }
function label(value, limit = 500) {
  if (typeof value !== 'string') return '';
  return containsCredentials(value) ? '[redacted: possible credentials]' : value.slice(0, limit);
}

// Only the host bridge owns credentials and selects a room. Callers cannot choose API routes.
export class RoomService {
  constructor({ api, userId, now = Date.now }) {
    Object.assign(this, { api, userId, now });
    this.active = null;
    this.server = null;
  }

  begin({ room, message, addressed, getContext }) {
    if (this.active || !['c', 'p'].includes(room?.t) || !room.rid || message?.rid !== room.rid
      || typeof message._id !== 'string' || !message._id || !Number.isFinite(Date.parse(message.ts))
      || !message.u?._id || message.u._id === this.userId || message.t || message.e2e
      || typeof addressed !== 'function' || typeof getContext !== 'function') denied();
    const scope = {
      room: structuredClone(room), message: structuredClone(message), addressed, getContext,
      expires: this.now() + SCOPE_TTL_MS, calls: 0, busy: false, staged: null,
    };
    this.active = scope;
    return scope;
  }

  end(scope) {
    if (this.active === scope) this.active = null;
  }

  current(scope) {
    if (!scope || this.active !== scope || this.now() >= scope.expires) denied();
  }

  async access(room, message, addressed) {
    if (!['c', 'p'].includes(room?.t) || message?.rid !== room.rid || message.t || message.e2e
      || !message.u?._id || message.u._id === this.userId) denied();
    const subscriptions = await this.api.call('subscriptions.get');
    if (!(subscriptions.update ?? []).some((item) => item.rid === room.rid && item.t === room.t && !item.archived)) denied();
    const family = room.t === 'p' ? 'groups' : 'channels';
    const data = await this.api.call(`${family}.info`, { query: { roomId: room.rid } });
    const info = data[room.t === 'p' ? 'group' : 'channel'];
    if (info?._id !== room.rid || info.archived || info.encrypted || info.e2e
      || (info.t && info.t !== room.t) || !await addressed(room, message, true)) denied();
    return info;
  }

  async permitted(room, message, addressed) {
    try { await this.access(room, message, addressed); return true; }
    catch { return false; }
  }

  async guard(scope) {
    this.current(scope);
    const info = await this.access(scope.room, scope.message, scope.addressed);
    this.current(scope);
    return info;
  }

  stagedReply(scope) {
    this.current(scope);
    return scope.staged;
  }

  async handle(input) {
    // Capture the scope before any await. A pending operation cannot move to the next request.
    const scope = this.active;
    this.current(scope);
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || !['info', 'members', 'history', 'reply'].includes(input.op)
      || input.requestId !== scope.message._id
      || Object.keys(input).some((key) => !['op', 'requestId', ...(input.op === 'reply' ? ['text'] : [])].includes(key))
      || scope.busy || scope.calls >= MAX_CALLS) denied();
    scope.calls += 1;
    scope.busy = true;
    try {
      const info = await this.guard(scope);
      let result;
      if (input.op === 'info') {
        result = {
          room: {
            id: label(scope.room.rid, 160), type: scope.room.t, name: label(info.name, 160),
            displayName: label(info.fname, 160), topic: label(info.topic),
            description: label(info.description), announcement: label(info.announcement),
          },
          threadId: label(scope.message.tmid, 160) || null,
        };
      } else if (input.op === 'members') {
        const family = scope.room.t === 'p' ? 'groups' : 'channels';
        const data = await this.api.call(`${family}.members`, { query: { roomId: scope.room.rid, count: MAX_HISTORY_MESSAGES, offset: 0 } });
        if (!Array.isArray(data.members) || data.members.length > MAX_HISTORY_MESSAGES
          || !Number.isSafeInteger(data.total) || data.total < data.members.length) denied();
        result = {
          members: data.members.map((member) => ({ id: label(member._id, 160), username: label(member.username, 160), name: label(member.name, 160) })),
          total: data.total, limited: data.total > data.members.length,
        };
      } else if (input.op === 'history') {
        const context = await scope.getContext(scope.room, scope.message);
        if (context?.roomId !== scope.room.rid || (context.threadId ?? null) !== (scope.message.tmid ?? null)
          || context.current?._id !== scope.message._id || context.current?.ts !== scope.message.ts) denied();
        const prepared = prepareConversation(scope.message.msg, context);
        if (prepared.refusal) denied();
        const conversation = JSON.parse(prepared.text);
        result = { conversation: conversation.conversation, history: conversation.history, cutoff: scope.message.ts };
      } else {
        if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > MAX_REPLY_CHARS
          || containsCredentials(input.text)) denied();
        const text = safeReply(input.text);
        if (scope.staged !== null && scope.staged !== text) denied();
        // Nothing is sent here. The worker uses its existing durable reply delivery path.
        result = { status: 'staged', sent: false };
      }
      await this.guard(scope);
      if (input.op === 'reply') scope.staged = safeReply(input.text);
      return { ok: true, untrustedData: true, ...result };
    } finally {
      scope.busy = false;
    }
  }

  async start(socketPath) {
    if (this.server || typeof socketPath !== 'string' || !socketPath.startsWith('/')) denied();
    const server = http.createServer(async (request, response) => {
      const respond = (status, data) => {
        response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        response.end(JSON.stringify(data));
      };
      if (request.method !== 'POST' || request.url !== '/room') {
        request.resume();
        return respond(403, { ok: false, error: 'Room request denied' });
      }
      // A scope is fixed at header arrival, not when a delayed body finishes.
      const scope = this.active;
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of request.iterator({ destroyOnReturn: false })) {
          size += chunk.length;
          if (size > REQUEST_LIMIT) denied();
          chunks.push(chunk);
        }
        this.current(scope);
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        respond(200, await this.handle(input));
      } catch {
        request.resume();
        respond(403, { ok: false, error: 'Room request denied or unavailable' });
      }
    });
    server.requestTimeout = 10000;
    server.headersTimeout = 5000;
    server.maxConnections = 4;
    // Never remove an existing socket: another bridge may own it.
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        try { chmodSync(socketPath, 0o666); resolve(); }
        catch { server.close(); reject(new Error('Room service startup failed')); }
      });
    });
    server.on('error', () => {});
    this.server = server;
  }

  async close() {
    this.active = null;
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  }
}
