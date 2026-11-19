import { readFileSync, lstatSync, unlinkSync, chmodSync } from 'node:fs';
import { lookup } from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { allowedRequest, deny, DOCUMENT_LIMIT, publicIpv4, readBody, PROVIDER_SOCKET } from './policy.mjs';

// This process alone receives the provider credential. Never log request data.
const credential = readFileSync('/run/provider-secrets/deepseek.key', 'utf8').trim();
if (!credential || /[\r\n]/.test(credential)) throw new Error('Provider credential unavailable');

let tika;
try { tika = JSON.parse(readFileSync('/run/provider-secrets/tika.json', 'utf8')); } catch {}

function publicLookup(hostname, options, callback) {
  if (!['api.deepseek.com', 'tika.codimeo.com'].includes(hostname)) return callback(new Error('Destination denied'));
  lookup(hostname, { family: 4, all: true }, (error, addresses) => {
    if (error || !addresses?.length || addresses.some((item) => !publicIpv4(item.address))) {
      callback(new Error('Destination denied'));
    } else if (options?.all) {
      callback(null, addresses);
    } else {
      callback(null, addresses[0].address, 4);
    }
  });
}

const server = http.createServer(async (request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    response.end('ready');
    return;
  }
  if (!allowedRequest(request.method, request.url)) return deny(response);
  const document = request.method === 'PUT';
  if (document && (!tika?.user || !tika?.password)) return deny(response, 503);
  let body;
  try {
    body = await readBody(request, document ? DOCUMENT_LIMIT : undefined);
    if (!document) {
      const data = JSON.parse(body);
      if (data.model !== 'deepseek-flash' || !Array.isArray(data.messages)) return deny(response);
    }
  } catch {
    return deny(response, 400);
  }
  const accept = ['text/plain', 'text/html', 'application/json'].includes(request.headers.accept) ? request.headers.accept : 'text/plain';
  const upstream = https.request({
    hostname: document ? 'tika.codimeo.com' : 'api.deepseek.com', port: 443,
    path: document ? request.url : '/chat/completions', method: document ? 'PUT' : 'POST',
    lookup: publicLookup, family: 4, rejectUnauthorized: true,
    headers: {
      Authorization: document ? `Basic ${Buffer.from(`${tika.user}:${tika.password}`).toString('base64')}` : `Bearer ${credential}`,
      'Content-Type': document ? 'application/octet-stream' : 'application/json',
      Accept: document ? accept : 'text/event-stream', 'Content-Length': body.length,
    },
  }, (incoming) => {
    if (incoming.statusCode !== 200) {
      incoming.resume();
      deny(response, 502);
      return;
    }
    response.writeHead(200, {
      'Content-Type': incoming.headers['content-type'] ?? 'text/event-stream',
      'Cache-Control': 'no-store',
    });
    incoming.on('error', () => response.destroy());
    incoming.pipe(response);
  });
  upstream.setTimeout(document ? 180000 : 65000, () => upstream.destroy());
  upstream.on('error', () => {
    if (!response.headersSent) deny(response, 502);
    else response.destroy();
  });
  response.on('close', () => upstream.destroy());
  upstream.end(body);
});
server.requestTimeout = 190000;
server.headersTimeout = 10000;
server.maxConnections = 4;
if (lstatSync(PROVIDER_SOCKET, { throwIfNoEntry: false })) {
  if (!lstatSync(PROVIDER_SOCKET).isSocket()) throw new Error('Invalid provider socket');
  unlinkSync(PROVIDER_SOCKET);
}
server.listen(PROVIDER_SOCKET, () => {
  chmodSync(PROVIDER_SOCKET, 0o600);
  console.log(JSON.stringify({ event: 'provider_relay_ready' }));
});
server.on('error', () => { console.error('Provider relay startup failed'); process.exitCode = 1; });
process.on('SIGTERM', () => { server.close(); server.closeAllConnections(); });
