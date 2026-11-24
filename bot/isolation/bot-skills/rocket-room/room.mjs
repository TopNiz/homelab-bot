import http from 'node:http';

const fail = () => { throw new Error('Room request denied or unavailable'); };

async function main() {
  const [op, requestId, ...extra] = process.argv.slice(2);
  if (!['info', 'members', 'history', 'reply'].includes(op) || !requestId || requestId.length > 160 || extra.length) fail();
  const input = { op, requestId };
  if (op === 'reply') {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 14000) fail();
      chunks.push(chunk);
    }
    input.text = Buffer.concat(chunks).toString('utf8').trim();
    if (!input.text || input.text.length > 3500) fail();
  }
  const body = Buffer.from(JSON.stringify(input));
  const result = await new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port: 8787, path: '/room', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length },
    }, async (response) => {
      try {
        const chunks = [];
        let size = 0;
        for await (const chunk of response) {
          size += chunk.length;
          if (size > 65536) fail();
          chunks.push(chunk);
        }
        if (response.statusCode !== 200) fail();
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (data.ok !== true) fail();
        resolve(data);
      } catch { reject(new Error('Room request denied or unavailable')); }
    });
    request.setTimeout(70000, () => request.destroy());
    request.on('error', () => reject(new Error('Room request denied or unavailable')));
    request.end(body);
  });
  process.stdout.write(JSON.stringify(result) + '\n');
}

main().catch(() => {
  console.error('Room request denied or unavailable');
  process.exitCode = 1;
});
