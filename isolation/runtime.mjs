import { spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { extname, join, sep } from 'node:path';
import { allowedRequest, CLI, deny, DOCUMENT_LIMIT, lockedArguments, PROVIDER_SOCKET, readBody, RPC_SOCKET } from './policy.mjs';
import { relayRoom } from './room-relay.mjs';
import { AttachmentCache } from './attachment-cache.mjs';

process.umask(0o077);
mkdirSync('/state/pi-agent', { recursive: true, mode: 0o700 });
for (const name of ['models.json', 'settings.json', 'auth.json']) {
  copyFileSync(`/opt/pi-config/${name}`, `/state/pi-agent/${name}`);
}

mkdirSync('/state/home', { recursive: true, mode: 0o700 });

// Fixed provider relays and the request-scoped room bridge only. No external network interface.
const relay = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    response.end('ready');
    return;
  }
  if (request.url === '/room') return relayRoom(request, response);
  if (!allowedRequest(request.method, request.url)) return deny(response);
  let body;
  try { body = await readBody(request, request.method === 'PUT' ? DOCUMENT_LIMIT : undefined); } catch { return deny(response, 400); }
  const upstream = http.request({
    socketPath: PROVIDER_SOCKET, path: request.url, method: request.method,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, Accept: request.headers.accept ?? 'text/plain' },
  }, (incoming) => {
    response.writeHead(incoming.statusCode, {
      'Content-Type': incoming.headers['content-type'] ?? 'application/json',
      'Cache-Control': 'no-store',
    });
    incoming.on('error', () => response.destroy());
    incoming.pipe(response);
  });
  upstream.setTimeout(request.method === 'PUT' ? 185000 : 70000, () => upstream.destroy());
  upstream.on('error', () => {
    if (!response.headersSent) deny(response, 502);
    else response.destroy();
  });
  response.on('close', () => upstream.destroy());
  upstream.end(body);
});
relay.requestTimeout = 190000;
relay.headersTimeout = 10000;
relay.maxConnections = 4;
relay.listen(8787, '127.0.0.1');

const WORKSPACES_ROOT = '/workspaces';
const EXCHANGE_SOCKET = '/run/pi-rpc/exchange.sock';
const EXCHANGE_KEY = /^homelab-[a-f0-9]{32}$/;
const EXCHANGE_LIMIT = 10 * 1024 * 1024;
const EXCHANGE_TOTAL = 25 * 1024 * 1024;
const exchangeState = new Map();

function exchangeName(value) {
  if (typeof value !== 'string' || !value || value.length > 120 || value === '.' || value === '..' || /[\/\\\u0000-\u001f]/.test(value)) throw new Error('name');
  return value;
}

function folderSegment(value, fallback) {
  const clean = String(value ?? '').normalize('NFKC').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[.-]+/, '').replace(/-+$/g, '').slice(0, 80);
  return clean || fallback;
}

function withOpenUmask(callback) {
  const previous = process.umask(0o000);
  try { return callback(); } finally { process.umask(previous); }
}

function ensureDirectory(dir) {
  withOpenUmask(() => mkdirSync(dir, { recursive: true, mode: 0o777 }));
  try { chmodSync(dir, 0o777); } catch {}
}

function exchangePaths(request) {
  if (!EXCHANGE_KEY.test(String(request.key ?? ''))) throw new Error('key');
  const state = exchangeState.get(request.key);
  if (!state) throw new Error('state');
  return state;
}

function uniqueName(dir, name) {
  const extension = extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  for (let index = 1; index < 100; index += 1) {
    const candidate = index === 1 ? name : `${stem}-${index}${extension}`;
    if (!existsSync(join(dir, candidate))) return candidate;
  }
  throw new Error('name');
}

function handleExchange(request) {
  if (!request || typeof request !== 'object') return { ok: false, error: 'request' };
  try {
    if (request.op === 'prepare') {
      const room = folderSegment(request.room, 'room');
      const thread = folderSegment(request.thread, 'general');
      const base = join(WORKSPACES_ROOT, room, thread);
      const downloaded = join(base, 'downloaded');
      const generated = join(base, 'generated');
      ensureDirectory(downloaded);
      ensureDirectory(generated);
      const attachmentCache = request.roomId ? new AttachmentCache({
        base, downloaded, roomId: request.roomId, threadId: request.threadId ?? null,
      }) : null;
      exchangeState.set(request.key, { base, downloaded, generated, attachmentCache });
      return { ok: true, base };
    }
    if (request.op === 'attachment_lookup' || request.op === 'attachment_put') {
      const state = exchangePaths(request);
      if (!state.attachmentCache) return { ok: false, error: 'scope' };
      const identity = { fileId: request.fileId, messageIds: request.messageIds };
      if (request.op === 'attachment_lookup') {
        return { ok: true, cached: state.attachmentCache.lookup(identity) };
      }
      const data = Buffer.from(String(request.data ?? ''), 'base64');
      const stored = withOpenUmask(() => state.attachmentCache.put({ ...identity, name: request.name, data }));
      return { ok: true, ...stored };
    }
    if (request.op === 'put') {
      const state = exchangePaths(request);
      const data = Buffer.from(String(request.data ?? ''), 'base64');
      if (data.length === 0 || data.length > EXCHANGE_LIMIT) return { ok: false, error: 'size' };
      const name = uniqueName(state.downloaded, exchangeName(request.name));
      const target = join(state.downloaded, name);
      withOpenUmask(() => writeFileSync(target, data, { mode: 0o666, flag: 'wx' }));
      try { chmodSync(target, 0o666); } catch {}
      return { ok: true, name, size: data.length };
    }
    if (request.op === 'list') {
      const state = exchangePaths(request);
      const folder = request.folder === 'downloaded' ? state.downloaded : state.generated;
      const files = [];
      let total = 0;
      for (const name of readdirSync(folder).sort()) {
        if (files.length >= 50) break;
        const target = join(folder, name);
        const info = lstatSync(target);
        if (!info.isFile() || info.size === 0) continue;
        if (total + info.size > EXCHANGE_TOTAL) continue;
        total += info.size;
        files.push({ name, size: info.size, mtimeMs: info.mtimeMs });
      }
      return { ok: true, files };
    }
    if (request.op === 'get') {
      const state = exchangePaths(request);
      const folder = request.folder === 'downloaded' ? state.downloaded : state.generated;
      const name = exchangeName(request.name);
      const target = join(folder, name);
      const info = lstatSync(target);
      if (!info.isFile() || info.size > EXCHANGE_LIMIT) return { ok: false, error: 'size' };
      const real = realpathSync(target);
      if (!real.startsWith(folder + sep)) return { ok: false, error: 'path' };
      return { ok: true, data: readFileSync(real).toString('base64'), mtimeMs: info.mtimeMs };
    }
    if (request.op === 'clean') {
      exchangePaths(request);
      exchangeState.delete(request.key);
      return { ok: true };
    }
    return { ok: false, error: 'op' };
  } catch { return { ok: false, error: 'request' }; }
}

if (!existsSync(WORKSPACES_ROOT)) ensureDirectory(WORKSPACES_ROOT);
const exchangeServer = net.createServer((socket) => {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk) => {
    if (buffer.length + chunk.length > 40 * 1024 * 1024) return socket.destroy();
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let request;
      try { request = JSON.parse(line); } catch { return socket.destroy(); }
      socket.write(JSON.stringify(handleExchange(request)) + '\n');
    }
  });
  socket.on('error', () => {});
});
if (lstatSync(EXCHANGE_SOCKET, { throwIfNoEntry: false })) {
  if (!lstatSync(EXCHANGE_SOCKET).isSocket()) throw new Error('Invalid exchange socket');
  unlinkSync(EXCHANGE_SOCKET);
}
exchangeServer.listen(EXCHANGE_SOCKET, () => chmodSync(EXCHANGE_SOCKET, 0o666));

const clients = new Set();
const server = net.createServer({ allowHalfOpen: true }, (socket) => {
  if (clients.size >= 2) return socket.destroy();
  clients.add(socket);
  let header = Buffer.alloc(0);
  let child;
  let stopping = false;
  let timer;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    if (!child || child.exitCode !== null) return;
    child.stdin.end();
    child.kill('SIGTERM');
    timer = setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 2000);
    timer.unref();
  };
  const handshake = (chunk) => {
    header = Buffer.concat([header, chunk]);
    const index = header.indexOf(10);
    if ((index < 0 && header.length > 20000) || index > 20000) return socket.destroy();
    if (index < 0) return;
    let args;
    try { args = lockedArguments(JSON.parse(header.subarray(0, index).toString('utf8')).args); }
    catch { return socket.destroy(); }
    socket.off('data', handshake);
    const previousUmask = process.umask(0o000);
    try {
      child = spawn(process.execPath, [CLI, ...args], {
        cwd: '/workspace', env: {
          HOME: '/state/home', PATH: '/opt/skill-venv/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8',
          PI_CODING_AGENT_DIR: '/state/pi-agent', PI_OFFLINE: '1', PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
          XDG_CACHE_HOME: '/workspace/.cache', XDG_CONFIG_HOME: '/state/home/.config',
          TIKA_URL: 'http://127.0.0.1:8787', TIKA_USER: 'relay', TIKA_PASSWORD: 'relay-managed',
        }, stdio: ['pipe', 'pipe', 'pipe'],
      });
    } finally {
      process.umask(previousUmask);
    }
    child.stderr.on('data', () => {});
    child.stdin.on('error', () => socket.destroy());
    child.stdout.on('error', () => socket.destroy());
    child.stdout.pipe(socket, { end: false });
    child.on('error', () => socket.destroy());
    child.on('exit', () => {
      clearTimeout(timer);
      socket.end();
    });
    if (header.length > index + 1) child.stdin.write(header.subarray(index + 1));
    header = null;
    socket.pipe(child.stdin);
  };
  socket.on('data', handshake);
  socket.on('error', stop);
  socket.on('end', stop);
  socket.on('close', () => { clients.delete(socket); stop(); });
});
if (lstatSync(RPC_SOCKET, { throwIfNoEntry: false })) {
  if (!lstatSync(RPC_SOCKET).isSocket()) throw new Error('Invalid RPC socket');
  unlinkSync(RPC_SOCKET);
}
server.listen(RPC_SOCKET, () => {
  // The bind directory's host parent is private. Rootless UID mappings differ.
  chmodSync(RPC_SOCKET, 0o666);
  console.log(JSON.stringify({ event: 'isolated_pi_ready' }));
});
server.on('error', () => { console.error('Isolated Pi startup failed'); process.exitCode = 1; });
process.on('SIGTERM', () => {
  server.close();
  exchangeServer.close();
  for (const socket of clients) socket.destroy();
  relay.close();
  relay.closeAllConnections();
});
