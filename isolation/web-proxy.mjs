import { lookup } from 'node:dns/promises';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { publicIpv4 } from './policy.mjs';

export const WEB_SOCKET = '/run/provider/web.sock';

export function webTarget(authority, tunnel = false) {
  const url = new URL(tunnel ? `https://${authority}` : authority);
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (url.username || url.password || url.hash || !host || host.includes(':')
    || (tunnel ? url.protocol !== 'https:' || port !== 443 || url.pathname !== '/' || url.search : url.protocol !== 'http:' || port !== 80)
    || host === 'localhost' || /\.(?:localhost|local|internal|home|lan|test)$/.test(host)
    || (net.isIP(host) && !publicIpv4(host))) throw new Error('Destination denied');
  return { host, port, path: url.pathname + url.search };
}

export async function resolvePublic(host, resolver = lookup) {
  const addresses = await resolver(host, { family: 4, all: true });
  if (!addresses.length || addresses.some((item) => !publicIpv4(item.address))) throw new Error('Destination denied');
  return addresses[0].address;
}

function listenSocket(server, path) {
  if (lstatSync(path, { throwIfNoEntry: false })) {
    if (!lstatSync(path).isSocket()) throw new Error('Invalid web proxy socket');
    unlinkSync(path);
  }
  server.listen(path, () => chmodSync(path, 0o600));
}

export function startPublicWebProxy() {
  const sockets = new Set();
  const server = http.createServer(async (request, response) => {
    let target, address;
    try {
      if (!['GET', 'HEAD', 'POST'].includes(request.method)) throw new Error('Method denied');
      target = webTarget(request.url);
      address = await resolvePublic(target.host);
    } catch { response.writeHead(403).end(); return; }
    const headers = { ...request.headers, host: target.host };
    for (const name of ['proxy-authorization', 'proxy-connection', 'connection', 'upgrade']) delete headers[name];
    const upstream = http.request({ host: address, port: 80, path: target.path, method: request.method, headers }, (incoming) => {
      response.writeHead(incoming.statusCode, incoming.headers);
      incoming.on('error', () => response.destroy());
      incoming.pipe(response);
    });
    upstream.setTimeout(60000, () => upstream.destroy());
    upstream.on('error', () => {
      if (!response.headersSent) response.writeHead(502).end();
      else response.destroy();
    });
    response.on('close', () => upstream.destroy());
    request.pipe(upstream);
  });
  server.on('connect', async (request, client, head) => {
    let target, address;
    try { target = webTarget(request.url, true); address = await resolvePublic(target.host); }
    catch { client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); return; }
    // Connect to the validated IP, not the hostname: DNS cannot change between checks and connection.
    const upstream = net.createConnection({ host: address, port: 443 });
    upstream.setTimeout(90000, () => upstream.destroy());
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
    socket.setTimeout(90000, () => socket.destroy());
  });
  server.maxConnections = 32;
  server.requestTimeout = 65000;
  server.headersTimeout = 10000;
  listenSocket(server, WEB_SOCKET);
  return () => { server.close(); for (const socket of sockets) socket.destroy(); };
}

export function startWebGateway() {
  const sockets = new Set();
  const server = net.createServer((client) => {
    const upstream = net.createConnection({ path: WEB_SOCKET });
    sockets.add(client);
    client.on('close', () => { sockets.delete(client); upstream.destroy(); });
    upstream.on('close', () => client.destroy());
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.pipe(upstream);
    upstream.pipe(client);
  });
  server.maxConnections = 32;
  server.listen(8788, '127.0.0.1');
  return () => { server.close(); for (const socket of sockets) socket.destroy(); };
}
