import { resolve, sep } from 'node:path';
import { realpathSync } from 'node:fs';
import { safeToolContent } from './content-safety.mjs';

const allowed = new Set(['read', 'bash', 'edit', 'write']);
function below(path, root) { return path === root || path.startsWith(root + sep); }
function canonical(path) {
  let current = path;
  const tail = [];
  while (true) {
    try { return resolve(realpathSync(current), ...tail.reverse()); }
    catch {
      const parent = resolve(current, '..');
      if (parent === current) return path;
      tail.push(current.slice(parent.length + (parent === '/' ? 0 : 1)));
      current = parent;
    }
  }
}

export default function (pi) {
  pi.on('tool_call', (event, ctx) => {
    if (!allowed.has(event.toolName)) return { block: true, reason: 'Tool is not approved.' };
    if (['read', 'write', 'edit'].includes(event.toolName)) {
      const path = canonical(resolve(ctx.cwd, String(event.input.path ?? '').replace(/^@/, '')));
      const roots = event.toolName === 'read' ? ['/workspace', '/workspaces', '/tmp', '/opt/skills'] : ['/workspace', '/workspaces', '/tmp'];
      if (!roots.some((root) => below(path, root)) || /(?:^|\/)(?:\.env|auth\.json|Cookies|Login Data|Local State)(?:$|\/)/i.test(path)) {
        return { block: true, reason: 'Path is outside the approved document workspace.' };
      }
    }
    if (event.toolName === 'bash') {
      const command = String(event.input.command ?? '');
      if (/\/(?:run\/(?:provider|pi-rpc)|proc|state|opt\/isolation)(?:\/|\b)/.test(command)
        || /(?:^|[;&|]\s*)(?:sudo|docker|ssh|scp|rsync|mount|umount|nsenter|killall|pkill)\b/m.test(command)) {
        return { block: true, reason: 'Access to container control resources is not approved.' };
      }
      event.input.timeout = Math.min(Number(event.input.timeout) || 120, 180);
    }
  });
  pi.on('tool_result', (event) => {
    const result = safeToolContent(event.content);
    if (result.redacted) return { content: result.content, details: {}, structuredContent: undefined };
  });
}
