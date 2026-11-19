import http from 'node:http';
import { readBody } from './policy.mjs';

export const ROOM_REQUEST_LIMIT = 16384;
const RESPONSE_LIMIT = 65536;

// Fixed host bridge socket only. No credentials or caller-selected destinations.
export async function relayRoom(request, response, socketPath = '/run/pi-rpc/room.sock') {
  const deny = () => {
    if (response.headersSent) return response.destroy();
    response.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    response.end(JSON.stringify({ ok: false, error: 'Room request denied or unavailable' }));
  };
  if (request.method !== 'POST' || request.url !== '/room') { request.resume(); deny(); return; }
  let body;
  try { body = await readBody(request.iterator({ destroyOnReturn: false }), ROOM_REQUEST_LIMIT); }
  catch { request.resume(); deny(); return; }
  const upstream = http.request({
    socketPath, path: '/room', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
  }, async (incoming) => {
    try {
      const data = await readBody(incoming, RESPONSE_LIMIT);
      if (incoming.statusCode !== 200) return deny();
      const result = JSON.parse(data.toString('utf8'));
      if (result.ok !== true) return deny();
      response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify(result));
    } catch { deny(); }
  });
  upstream.setTimeout(65000, () => upstream.destroy());
  upstream.on('error', deny);
  response.on('close', () => upstream.destroy());
  upstream.end(body);
}
