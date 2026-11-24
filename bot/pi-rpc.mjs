import { spawn } from 'node:child_process';
import { AiError, SYSTEM_PROMPT, prepareConversation, safeReply } from './ai.mjs';

const SELECTED_SKILLS = ['extract-text', 'write-html', 'md2pdf', 'powerpoint', 'rocket-room'];
const APPROVED_TOOLS = new Set(['read', 'bash', 'edit', 'write']);
const COMMANDS = new Set(['get_state', 'get_commands', 'get_messages', 'get_session_stats', 'new_session', 'prompt', 'set_auto_retry', 'set_auto_compaction', 'abort']);

export class PiRpcProcess {
  constructor(config, { spawnImpl = spawn, commandTimeoutMs = 15000, runTimeoutMs = 240000 } = {}) {
    if (config?.mode !== 'pi-rpc' || config.provider !== 'deepseek' || config.model !== 'deepseek-flash' || !config.command?.startsWith('/') || !config.agentDir?.startsWith('/') || !config.cwd?.startsWith('/')) {
      throw new AiError('configuration');
    }
    Object.assign(this, { config, spawnImpl, commandTimeoutMs, runTimeoutMs });
    this.pending = new Map();
    this.sequence = 0;
    this.child = null;
    this.run = null;
  }

  async start() {
    if (this.child) return;
    const args = ['--mode', 'rpc', '--provider', this.config.provider, '--model', this.config.model,
      '--thinking', 'off', '--no-session', '--tools', 'read,bash,edit,write', '--no-extensions', '--no-mcp',
      '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--offline',
      '--extension', '/opt/isolation/guards.mjs',
      ...SELECTED_SKILLS.flatMap((name) => ['--skill', `/opt/skills/${name}`]), '--system-prompt', SYSTEM_PROMPT];
    const env = {
      HOME: process.env.HOME, PATH: process.env.PATH, LANG: process.env.LANG ?? 'C.UTF-8',
      PI_CODING_AGENT_DIR: this.config.agentDir, PI_OFFLINE: '1', PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
    };
    const child = this.spawnImpl(this.config.command, args, { cwd: this.config.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      if (this.child !== child) return;
      buffer += chunk;
      if (buffer.length > 16 * 1024 * 1024) return this.fail(new AiError('rpc_frame'));
      let index;
      // Split only on LF. Unicode line separators can occur inside JSON strings.
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let record;
        try { record = JSON.parse(line); } catch { this.fail(new AiError('rpc_frame')); return; }
        this.handle(record);
      }
    });
    // Drain diagnostics without forwarding or retaining possible provider secrets.
    child.stderr.on('data', () => {});
    child.on('error', () => { if (this.child === child) this.fail(new AiError('rpc_process')); });
    child.on('exit', () => { if (this.child === child) this.fail(new AiError('rpc_exit')); });
    child.stdin.on('error', () => { if (this.child === child) this.fail(new AiError('rpc_process')); });
    try {
      const state = await this.request('get_state');
      if (state?.model?.provider !== this.config.provider || state?.model?.id !== this.config.model || state.thinkingLevel !== 'off' || state.sessionFile) {
        throw new AiError('rpc_configuration');
      }
      await this.request('set_auto_retry', { enabled: false });
      await this.request('set_auto_compaction', { enabled: false });
    } catch {
      await this.close();
      throw new AiError('rpc_startup');
    }
  }

  handle(record) {
    if (!record || typeof record !== 'object') return this.fail(new AiError('rpc_frame'));
    if (record.type === 'response') {
      const pending = this.pending.get(record.id);
      if (!pending) return;
      this.pending.delete(record.id);
      clearTimeout(pending.timer);
      if (record.success === true) pending.resolve(record.data);
      else pending.reject(new AiError('rpc_command'));
      return;
    }
    if (record.type === 'extension_ui_request' || record.type === 'tool_execution_start' && !APPROVED_TOOLS.has(record.toolName)) {
      // Only the selected container tools are permitted. Interactive approval remains fail-closed.
      this.fail(new AiError('rpc_tool_disabled'));
      return;
    }
    if (!this.run) return;
    if (record.type === 'message_end' && record.message?.role === 'assistant') {
      this.run.message = record.message;
    }
    if (record.type === 'agent_settled') {
      const run = this.run;
      this.run = null;
      clearTimeout(run.timer);
      const message = run.message;
      if (record.aborted || !message || !['stop', 'length'].includes(message.stopReason) || !Array.isArray(message.content) || message.content.some((block) => block.type === 'toolCall')) {
        run.reject(new AiError('rpc_completion'));
        return;
      }
      const text = message.content.filter((block) => block.type === 'text').map((block) => block.text).join('\n');
      if (!text.trim()) run.reject(new AiError('rpc_completion'));
      else run.resolve(text);
    }
  }

  request(type, fields = {}) {
    if (!COMMANDS.has(type) || !this.child || this.child.stdin.destroyed) return Promise.reject(new AiError('rpc_command'));
    const child = this.child;
    const id = `bot-rpc-${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AiError('rpc_timeout'));
        this.fail(new AiError('rpc_timeout'));
      }, this.commandTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      // The write callback follows stream backpressure. Never put credentials in commands.
      child.stdin.write(JSON.stringify({ ...fields, id, type }) + '\n', (error) => {
        if (error && this.child === child) this.fail(new AiError('rpc_process'));
      });
    });
  }

  async prompt(message) {
    if (this.prompting) throw new AiError('rpc_busy');
    this.prompting = true;
    try { return await this.runPrompt(message); }
    finally { this.prompting = false; }
  }

  async runPrompt(message) {
    await this.start();
    if (this.run) throw new AiError('rpc_busy');
    const reset = await this.request('new_session');
    if (reset?.cancelled !== false) throw new AiError('rpc_session');
    let completed;
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new AiError('rpc_timeout')), this.runTimeoutMs);
      completed = { resolve, reject, timer, message: null };
      this.run = completed;
    });
    // Attach a rejection handler before sending, including for fast process failures.
    result.catch(() => {});
    try {
      const accepted = await this.request('prompt', { message: `Rocket.Chat message:\n${message}` });
      if (accepted?.disposition !== 'started') {
        if (this.run === completed) this.run = null;
        clearTimeout(completed.timer);
        completed.reject(new AiError('rpc_disposition'));
      }
      return await result;
    } catch {
      if (this.run === completed) this.run = null;
      clearTimeout(completed.timer);
      completed.reject(new AiError('rpc_completion'));
      await this.close();
      throw new AiError('rpc_completion');
    }
  }

  fail(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    if (this.run) {
      clearTimeout(this.run.timer);
      this.run.reject(error);
      this.run = null;
    }
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) {
      child.stdin.end();
      child.kill('SIGTERM');
    }
  }

  async close() {
    const child = this.child;
    if (!child) return;
    this.child = null;
    this.fail(new AiError('rpc_closed'));
    if (child.exitCode !== null) return;
    child.stdin.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => { child.kill('SIGTERM'); resolve(); }, 2000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
}

export class PiRpcAi {
  constructor(config, { client = new PiRpcProcess(config) } = {}) {
    this.client = client;
  }

  async start() {
    await this.client.start();
  }

  async reply(text, context, resources = null) {
    const prompt = prepareConversation(text, context, resources);
    if (prompt.refusal) return prompt.refusal;
    return safeReply(await this.client.prompt(prompt.text));
  }

  async close() {
    await this.client.close();
  }
}
