import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { PiRpcProcess } from './pi-rpc.mjs';
import { AiError } from './ai.mjs';
import { RPC_PREFIX, SELECTED_SKILLS } from './isolation/policy.mjs';

const config = { mode: 'pi-rpc', provider: 'deepseek', model: 'deepseek-flash', command: '/bot/pi-agent/bin/pi', agentDir: '/bot/pi-agent', cwd: '/bot/pi-workspace' };
const state = { model: { provider: 'deepseek', id: 'deepseek-flash' }, thinkingLevel: 'off', sessionFile: null };

function fixture(custom) {
  const commands = []; const spawns = []; const children = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null; child.signals = [];
    const send = (record) => child.stdout.write(JSON.stringify(record) + '\n');
    const respond = (request, data) => send({ id: request.id, type: 'response', command: request.type, success: true, data });
    const finish = (text = 'RPC answer', stopReason = 'stop') => {
      send({ type: 'message_end', message: { role: 'assistant', stopReason, content: [{ type: 'text', text }] } });
      send({ type: 'agent_end', messages: [], willRetry: false });
      send({ type: 'agent_settled', aborted: false });
    };
    const handle = (request) => {
      commands.push(request);
      if (custom?.({ request, child, send, respond, finish })) return;
      if (request.type === 'get_state') respond(request, state);
      else if (request.type === 'new_session') respond(request, { cancelled: false });
      else if (request.type === 'prompt') { respond(request, { disposition: 'started' }); finish(); }
      else respond(request, {});
    };
    child.stdin = new Writable({ write(chunk, encoding, callback) { handle(JSON.parse(chunk.toString())); callback(); } });
    const exit = () => {
      if (child.exitCode !== null) return;
      child.exitCode = 0; child.emit('exit', 0, null); child.stdout.end(); child.stderr.end();
    };
    child.stdin.on('finish', () => queueMicrotask(exit));
    child.kill = (signal) => { child.signals.push(signal); queueMicrotask(exit); return true; };
    spawns.push({ command, args, options }); children.push(child);
    return child;
  };
  const client = new PiRpcProcess(config, { spawnImpl, commandTimeoutMs: 100, runTimeoutMs: 100 });
  return { client, commands, spawns, children };
}

test('starts isolated Pi with exactly the approved skills, tools, and guard extension', async () => {
  const f = fixture();
  try {
    await f.client.start();
    assert.equal(f.spawns[0].command, config.command);
    for (const flag of ['--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-approve', '--offline', '--no-session']) assert.ok(f.spawns[0].args.includes(flag));
    assert.deepEqual(f.spawns[0].args.slice(0, -1), RPC_PREFIX);
    assert.equal(f.spawns[0].args[f.spawns[0].args.indexOf('--tools') + 1], 'read,bash,edit,write');
    assert.equal(f.spawns[0].args.filter((arg) => arg === '--skill').length, SELECTED_SKILLS.length);
    assert.equal(f.spawns[0].options.env.PI_CODING_AGENT_DIR, config.agentDir);
    assert.ok(!('BOT_CONFIG' in f.spawns[0].options.env));
    assert.ok(!('RC_AUTH_TOKEN' in f.spawns[0].options.env));
    assert.ok(f.commands.some((c) => c.type === 'set_auto_retry' && c.enabled === false));
    assert.ok(f.commands.some((c) => c.type === 'set_auto_compaction' && c.enabled === false));
  } finally { await f.client.close(); }
});

test('reuses one Pi process but resets the session before each chat request', async () => {
  const f = fixture();
  try {
    assert.equal(await f.client.prompt('first room'), 'RPC answer');
    assert.equal(await f.client.prompt('second room'), 'RPC answer');
    assert.equal(f.spawns.length, 1);
    assert.equal(f.commands.filter((c) => c.type === 'new_session').length, 2);
    assert.deepEqual(f.commands.filter((c) => c.type === 'prompt').map((c) => c.message), ['Rocket.Chat message:\nfirst room', 'Rocket.Chat message:\nsecond room']);
  } finally { await f.client.close(); }
});

test('waits for agent_settled, not prompt acceptance or agent_end', async () => {
  const f = fixture(({ request, respond, send, finish }) => {
    if (request.type !== 'prompt') return false;
    respond(request, { disposition: 'started' }); send({ type: 'agent_end', messages: [] });
    setTimeout(() => finish('settled answer'), 15); return true;
  });
  try {
    let settled = false;
    const result = f.client.prompt('hello').then((answer) => { settled = true; return answer; });
    await delay(3); assert.equal(settled, false);
    assert.equal(await result, 'settled answer');
  } finally { await f.client.close(); }
});

test('strict LF framing accepts Unicode line separators and chunked JSON', async () => {
  const text = 'A\u2028B\u2029C';
  const f = fixture(({ request, child, respond }) => {
    if (request.type !== 'prompt') return false;
    respond(request, { disposition: 'started' });
    const records = JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } }) + '\r\n' + JSON.stringify({ type: 'agent_settled', aborted: false }) + '\n';
    const bytes = Buffer.from(records); const split = bytes.indexOf(Buffer.from('\u2028')) + 1;
    child.stdout.write(bytes.subarray(0, split)); child.stdout.write(bytes.subarray(split)); return true;
  });
  try { assert.equal(await f.client.prompt('hello'), text); }
  finally { await f.client.close(); }
});

test('correlates out-of-order command responses by ID', async () => {
  const pending = [];
  const f = fixture(({ request, respond }) => {
    if (!['get_commands', 'get_session_stats'].includes(request.type)) return false;
    pending.push(request);
    if (pending.length === 2) for (const command of [...pending].reverse()) respond(command, { name: command.type });
    return true;
  });
  try {
    await f.client.start();
    const [commands, stats] = await Promise.all([f.client.request('get_commands'), f.client.request('get_session_stats')]);
    assert.equal(commands.name, 'get_commands'); assert.equal(stats.name, 'get_session_stats');
    await assert.rejects(f.client.request('bash', { command: 'not authorized' }), AiError);
    assert.ok(!f.commands.some((c) => c.type === 'bash'));
  } finally { await f.client.close(); }
});

test('handled prompts and provider failures do not produce a chat answer', async () => {
  for (const handled of [true, false]) {
    const f = fixture(({ request, respond, finish }) => {
      if (request.type !== 'prompt') return false;
      respond(request, { disposition: handled ? 'handled' : 'started' });
      if (!handled) finish('must not be posted', 'error');
      return true;
    });
    try { await assert.rejects(f.client.prompt('hello'), AiError); }
    finally { await f.client.close(); }
  }
});

test('unexpected tool execution stops only the owned Pi child', async () => {
  const f = fixture(({ request, respond, send }) => {
    if (request.type !== 'prompt') return false;
    respond(request, { disposition: 'started' }); send({ type: 'tool_execution_start', toolName: 'ssh', args: {} }); return true;
  });
  try {
    await assert.rejects(f.client.prompt('hello'), AiError);
    assert.deepEqual(f.children[0].signals, ['SIGTERM']);
  } finally { await f.client.close(); }
});

test('approved tool events continue through to a final assistant answer', async () => {
  const f = fixture(({ request, respond, send, finish }) => {
    if (request.type !== 'prompt') return false;
    respond(request, { disposition: 'started' });
    for (const toolName of ['read', 'bash', 'edit', 'write']) {
      send({ type: 'tool_execution_start', toolName, args: {} });
      send({ type: 'tool_execution_end', toolName, result: { content: [] } });
    }
    finish('Tools completed'); return true;
  });
  try { assert.equal(await f.client.prompt('Use the approved tools'), 'Tools completed'); }
  finally { await f.client.close(); }
});

test('interactive extension requests remain fail-closed', async () => {
  const f = fixture(({ request, respond, send }) => {
    if (request.type !== 'prompt') return false;
    respond(request, { disposition: 'started' });
    send({ type: 'extension_ui_request', id: 'approval', method: 'confirm' }); return true;
  });
  try { await assert.rejects(f.client.prompt('hello'), AiError); }
  finally { await f.client.close(); }
});

test('image-sized tool frames do not terminate the RPC connection', async () => {
  const f = fixture(({ request, respond, send, finish }) => {
    if (request.type !== 'prompt') return false;
    respond(request, { disposition: 'started' });
    send({ type: 'tool_execution_end', toolName: 'read', result: { content: [{ type: 'image', data: 'a'.repeat(1500000), mimeType: 'image/png' }] } });
    finish('Image processed'); return true;
  });
  try { assert.equal(await f.client.prompt('Inspect image'), 'Image processed'); }
  finally { await f.client.close(); }
});

test('deadline stops a stalled owned process and rejects the request', async () => {
  const f = fixture(({ request, respond }) => {
    if (request.type !== 'prompt') return false;
    respond(request, { disposition: 'started' }); return true;
  });
  f.client.runTimeoutMs = 10;
  try {
    await assert.rejects(f.client.prompt('hello'), AiError);
    assert.deepEqual(f.children[0].signals, ['SIGTERM']);
  } finally { await f.client.close(); }
});

test('concurrent chat requests cannot mix Pi sessions', async () => {
  const f = fixture(({ request, respond, finish }) => {
    if (request.type !== 'prompt') return false;
    respond(request, { disposition: 'started' }); setTimeout(() => finish(), 10); return true;
  });
  try {
    const first = f.client.prompt('first');
    await assert.rejects(f.client.prompt('second'), (e) => e instanceof AiError && e.reason === 'rpc_busy');
    await first;
    assert.equal(f.commands.filter((c) => c.type === 'prompt').length, 1);
  } finally { await f.client.close(); }
});

test('RPC configuration rejects unsupported provider, model, and relative launch paths', () => {
  for (const invalid of [null, {}, { ...config, provider: 'other' }, { ...config, model: 'other' }, { ...config, command: 'pi' }, { ...config, agentDir: 'relative' }]) {
    assert.throws(() => new PiRpcProcess(invalid), AiError);
  }
});
