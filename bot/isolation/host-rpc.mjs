#!/usr/bin/env node
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { lockedArguments } from './policy.mjs';

let args;
try { args = lockedArguments(process.argv.slice(2)); }
catch { console.error('Pi container launch denied'); process.exit(1); }
const socket = net.createConnection({
  path: fileURLToPath(new URL('./rpc/pi.sock', import.meta.url)), allowHalfOpen: true,
});
socket.on('connect', () => {
  socket.write(JSON.stringify({ args }) + '\n');
  process.stdin.pipe(socket);
});
socket.pipe(process.stdout, { end: false });
socket.on('end', () => socket.end());
socket.on('error', () => {
  console.error('Pi container RPC connection failed');
  process.exitCode = 1;
});
socket.on('close', () => {
  process.stdin.unpipe(socket);
  process.stdin.destroy();
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    process.stdin.unpipe(socket);
    process.stdin.pause();
    socket.end();
    setTimeout(() => socket.destroy(), 2500).unref();
  });
}
