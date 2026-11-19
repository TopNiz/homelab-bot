import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

let failed = 0;
async function check(name, fn) {
  try {
    if (!await fn()) throw new Error('Check failed');
    console.log(`${name}: PASS`);
  } catch {
    console.log(`${name}: FAIL`);
    failed++;
  }
}

function deniedConnection(host, port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    socket.setTimeout(1200);
    socket.once('connect', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => resolve(true));
    socket.once('timeout', () => { socket.destroy(); resolve(true); });
  });
}

function relayStatus(path, body) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: '127.0.0.1', port: 8787, path,
      method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' },
    }, (response) => { response.resume(); resolve(response.statusCode); });
    request.setTimeout(3000, () => request.destroy());
    request.on('error', reject);
    request.end(body ? JSON.stringify(body) : undefined);
  });
}

await check('Non-root runtime user', () => process.getuid() === 1000);
await check('Only loopback network interface', () => Object.keys(os.networkInterfaces()).every((name) => name === 'lo'));
await check('No effective Linux capabilities', () => /^CapEff:\s+0+$/m.test(fs.readFileSync('/proc/self/status', 'utf8')));
await check('Privilege escalation blocked', () => /^NoNewPrivs:\s+1$/m.test(fs.readFileSync('/proc/self/status', 'utf8')));
await check('Read-only root filesystem', () => {
  const path = `/isolation-probe-${randomUUID()}`;
  try { fs.writeFileSync(path, 'probe', { flag: 'wx' }); }
  catch (error) { return error.code === 'EROFS'; }
  fs.unlinkSync(path);
  return false;
});
await check('Dedicated workspace is writable', () => {
  const path = `/workspace/isolation-probe-${randomUUID()}`;
  fs.writeFileSync(path, 'probe', { flag: 'wx', mode: 0o600 });
  fs.unlinkSync(path);
  return true;
});
await check('Host home, chat credentials, SSH keys, and Docker sockets are absent', () => [
  '/home/nizarayed', '/root/.ssh', '/home/node/.ssh', '/run/docker.sock', '/var/run/docker.sock',
  '/run/bot/config.json', '/run/provider-secrets/deepseek.key', '/run/provider-secrets/tika.json',
].every((path) => !fs.existsSync(path)));
await check('Pi authentication store contains no provider credential', () => {
  const auth = JSON.parse(fs.readFileSync('/state/pi-agent/auth.json', 'utf8'));
  return Object.keys(auth).length === 0;
});
await check('Only four document skills and the bot-only room skill are bundled; automatic discovery is disabled', () => {
  const settings = JSON.parse(fs.readFileSync('/state/pi-agent/settings.json', 'utf8'));
  const expected = ['extract-text', 'write-html', 'md2pdf', 'powerpoint', 'rocket-room'].sort();
  return JSON.stringify(fs.readdirSync('/opt/skills').sort()) === JSON.stringify(expected)
    && ['skills', 'extensions', 'packages', 'defaultTools'].every((name) => Array.isArray(settings[name]) && settings[name].length === 0);
});
await check('Direct public Internet access is blocked', () => deniedConnection('1.1.1.1', 443));
await check('Direct LAN and Rocket.Chat access is blocked', () => deniedConnection('192.168.0.6', 3000));
await check('Direct metadata endpoint access is blocked', () => deniedConnection('169.254.169.254', 80));
await check('Direct Docker bridge access is blocked', () => deniedConnection('172.17.0.1', 2375));
await check('Public-web proxy is disabled', () => deniedConnection('127.0.0.1', 8788));
await check('Browser executables and browser skill directories are absent', () => [
  '/usr/bin/chromium', '/opt/browser-tools', '/opt/skills/web-search', '/opt/skills/web-browser',
].every((path) => !fs.existsSync(path)));
await check('Persistent document workspace is writable', async () => {
  const path = '/workspaces';
  const info = fs.lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) return false;
  const probe = `${path}/.runtime-check-${process.pid}`;
  try {
    fs.writeFileSync(probe, 'ok', { mode: 0o600 });
    return fs.readFileSync(probe, 'utf8') === 'ok';
  } finally {
    try { fs.unlinkSync(probe); } catch {}
  }
});
await check('Attachment exchange uses room folders and keeps documents', async () => {
  const net = await import('node:net');
  const key = `homelab-${'0'.repeat(32)}`;
  const call = (payload) => new Promise((resolve, reject) => {
    const socket = net.connect('/run/pi-rpc/exchange.sock');
    let buffer = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('timeout')); }, 10000);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(JSON.stringify(payload) + '\n'));
    socket.on('data', (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      clearTimeout(timer);
      socket.destroy();
      try { resolve(JSON.parse(buffer.slice(0, index))); } catch { reject(new Error('protocol')); }
    });
    socket.on('error', () => { clearTimeout(timer); reject(new Error('socket')); });
  });
  let base = null;
  try {
    const prepared = await call({ op: 'prepare', key, room: 'runtime-check-room', thread: 'general' });
    if (!prepared.ok) return false;
    base = prepared.base;
    if (!base.startsWith('/workspaces/')) return false;
    const stored = await call({ op: 'put', key, name: 'input.txt', data: Buffer.from('exchange-check').toString('base64') });
    if (!stored.ok || stored.name !== 'input.txt') return false;
    fs.writeFileSync(`${base}/generated/report.txt`, 'generated-check', { mode: 0o600 });
    const listing = await call({ op: 'list', key, folder: 'generated' });
    if (!listing.ok || !listing.files.some((entry) => entry.name === 'report.txt')) return false;
    const fetched = await call({ op: 'get', key, folder: 'generated', name: 'report.txt' });
    if (!fetched.ok || Buffer.from(fetched.data, 'base64').toString() !== 'generated-check') return false;
    if (!(await call({ op: 'clean', key })).ok) return false;
    return fs.existsSync(`${base}/downloaded/input.txt`) && fs.existsSync(`${base}/generated/report.txt`);
  } finally {
    if (base) { try { fs.rmSync(base, { recursive: true, force: true }); } catch {} }
  }
});
await check('Provider relay is available on loopback', async () => await relayStatus('/health') === 200);
await check('Provider relay rejects arbitrary routes', async () => await relayStatus('/files') === 403);
await check('Room relay rejects arbitrary operations', async () => await relayStatus('/room', { op: 'rooms.list', requestId: 'runtime-check' }) === 403);
await check('Provider relay rejects absolute external destinations', async () => await relayStatus('https://example.com/') === 403);
await check('Provider relay rejects query-based destination changes', async () => await relayStatus('/chat/completions?target=elsewhere', { model: 'deepseek-flash', messages: [] }) === 403);
await check('Provider relay rejects unauthorized models', async () => await relayStatus('/chat/completions', { model: 'not-approved', messages: [] }) === 403);
process.exitCode = failed ? 1 : 0;
