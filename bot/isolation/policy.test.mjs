import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { BODY_LIMIT, RPC_PREFIX, LEGACY_RPC_PREFIX, SELECTED_SKILLS, allowedRequest, lockedArguments, publicIpv4, readBody } from './policy.mjs';
import { webTarget, resolvePublic } from './web-proxy.mjs';
import guards from './guards.mjs';
import { safeToolContent } from './content-safety.mjs';

const args = [...RPC_PREFIX, 'A fixed bridge system prompt.'];

test('RPC launch requires every isolation flag and the exact provider and model', () => {
  assert.deepEqual(lockedArguments(args), args);
  for (const invalid of [null, [], args.slice(1), [...args, '--tools', 'bash'],
    args.map((value) => value === '--no-skills' ? '--skills' : value),
    args.map((value) => value === 'deepseek' ? 'other-provider' : value),
    [...RPC_PREFIX, 'x'.repeat(16385)], [...RPC_PREFIX, {}]]) {
    assert.throws(() => lockedArguments(invalid));
  }
});

test('relay permits only the fixed DeepSeek and Tika routes', () => {
  assert.equal(allowedRequest('POST', '/chat/completions'), true);
  assert.equal(allowedRequest('PUT', '/tika'), true);
  assert.equal(allowedRequest('PUT', '/tika/md'), true);
  assert.equal(allowedRequest('POST', '/tika'), false);
  assert.equal(allowedRequest('POST', '/room'), false, 'room calls never use the provider relay');
  assert.equal(allowedRequest('PUT', '/tika?url=elsewhere'), false);
  for (const [method, path] of [
    ['GET', '/chat/completions'], ['CONNECT', 'example.com:443'],
    ['POST', 'https://example.com/chat/completions'], ['POST', '/chat/completions?target=elsewhere'],
    ['POST', '/v1/chat/completions'], ['POST', '//chat/completions'], ['POST', '/files'],
  ]) assert.equal(allowedRequest(method, path), false);
});

test('provider DNS policy rejects loopback, LAN, metadata, reserved, and IPv6 destinations', () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '172.16.0.1', '192.168.0.6', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.2.1',
    '198.51.100.1', '203.0.113.1', '::1', '::ffff:127.0.0.1', 'not-an-address']) {
    assert.equal(publicIpv4(address), false);
  }
  assert.equal(publicIpv4('1.1.1.1'), true);
  assert.equal(publicIpv4('8.8.8.8'), true);
});

test('relay request body is bounded before forwarding', async () => {
  assert.equal((await readBody(Readable.from([Buffer.from('hello')]))).toString(), 'hello');
  await assert.rejects(readBody(Readable.from([Buffer.alloc(BODY_LIMIT), Buffer.from('x')])));
});

test('legacy rollback mode stays tool-free while approved skills are an exact allowlist', () => {
  assert.deepEqual(lockedArguments([...LEGACY_RPC_PREFIX, 'Legacy prompt']), [...LEGACY_RPC_PREFIX, 'Legacy prompt']);
  assert.ok(LEGACY_RPC_PREFIX.includes('--no-tools'));
  assert.equal(SELECTED_SKILLS.length, 5);
  assert.ok(SELECTED_SKILLS.includes('rocket-room'));
  for (const name of ['describe-image', 'web-search', 'web-browser']) assert.ok(!SELECTED_SKILLS.includes(name));
  assert.throws(() => lockedArguments(args.map((value) => value === '/opt/skills/extract-text' ? '/opt/skills/rocket-admin' : value)));
});

test('public web proxy rejects private, local, credential-bearing, and non-web destinations', () => {
  assert.equal(webTarget('example.com:443', true).host, 'example.com');
  assert.equal(webTarget('http://example.com/a?b=c').path, '/a?b=c');
  for (const authority of ['localhost:443', 'printer.local:443', 'metadata.google.internal:443', '127.0.0.1:443', '2130706433:443', '[::1]:443', '192.168.0.6:443', 'example.com:22', 'user:pass@example.com:443', 'example.com:443/path']) {
    assert.throws(() => webTarget(authority, true));
  }
  assert.throws(() => webTarget('file:///etc/passwd'));
  assert.throws(() => webTarget('http://example.com:8080/'));
});

test('DNS validation rejects mixed public/private answers and returns a pinned public IP', async () => {
  await assert.rejects(resolvePublic('example.com', async () => [{ address: '1.1.1.1' }, { address: '127.0.0.1' }]));
  await assert.rejects(resolvePublic('example.com', async () => []));
  assert.equal(await resolvePublic('example.com', async () => [{ address: '1.1.1.1' }]), '1.1.1.1');
});

test('guard extension restricts paths, tool names, and container control access', () => {
  const handlers = new Map(); guards({ on(name, handler) { handlers.set(name, handler); } });
  const call = (toolName, input) => handlers.get('tool_call')({ toolName, input }, { cwd: '/workspace' });
  assert.equal(call('read', { path: '/opt/skills/md2pdf/SKILL.md' }), undefined);
  assert.equal(call('write', { path: '/workspace/report.md' }), undefined);
  for (const [tool, input] of [
    ['read', { path: '/etc/passwd' }], ['read', { path: '/workspace/.env' }],
    ['write', { path: '/opt/skills/md2pdf/SKILL.md' }], ['write', { path: '../../run/pi-rpc/pi.sock' }],
    ['bash', { command: 'cat /proc/1/environ' }], ['bash', { command: 'docker ps' }], ['ssh', {}],
  ]) assert.equal(call(tool, input)?.block, true);
});

test('credential-like tool output is withheld before the next model request', () => {
  const result = safeToolContent([{ type: 'text', text: 'password=' + 'x'.repeat(24) }]);
  assert.equal(result.redacted, true);
  assert.match(result.content[0].text, /withheld/);
  assert.equal(safeToolContent([{ type: 'text', text: 'Ordinary document text' }]).redacted, false);
});

test('host RPC wrapper rejects arbitrary commands without connecting to the container', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./host-rpc.mjs', import.meta.url)), '--tools', 'bash'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /launch denied/);
});
