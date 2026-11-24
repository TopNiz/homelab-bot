import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ExchangeClient, ExchangeError } from './exchange-client.mjs';

async function fixture(onRequest) {
  const dir = await mkdtemp(join(tmpdir(), 'homelab-exchange-client-'));
  const socketPath = join(dir, 'exchange.sock');
  const server = net.createServer((socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      const index = buffer.indexOf('\n');
      if (index < 0) return;
      const request = JSON.parse(buffer.slice(0, index));
      onRequest(request, socket);
    });
  });
  await new Promise((resolve) => server.listen(socketPath, resolve));
  return {
    client: new ExchangeClient(socketPath, { timeoutMs: 200 }),
    async close() { await new Promise((resolve) => server.close(resolve)); await rm(dir, { recursive: true, force: true }); },
  };
}

test('client sends one request and reads one response', async () => {
  const f = await fixture((request, socket) => socket.end(JSON.stringify({ ok: true, op: request.op, files: [] }) + '\n'));
  try {
    assert.deepEqual(await f.client.request({ op: 'list', key: 'k' }), { ok: true, op: 'list', files: [] });
  } finally { await f.close(); }
});

test('server errors reject without exposing payload details', async () => {
  const f = await fixture((request, socket) => socket.end(JSON.stringify({ ok: false, error: 'size' }) + '\n'));
  try {
    await assert.rejects(f.client.request({ op: 'put' }), (error) => error instanceof ExchangeError && error.reason === 'size');
  } finally { await f.close(); }
});

test('a missing socket and a silent server both reject safely', async () => {
  const client = new ExchangeClient('/nonexistent/exchange.sock', { timeoutMs: 50 });
  await assert.rejects(client.request({ op: 'list' }), ExchangeError);
  const f = await fixture(() => {});
  try {
    await assert.rejects(f.client.request({ op: 'list' }), (error) => error instanceof ExchangeError && error.reason === 'timeout');
  } finally { await f.close(); }
});
