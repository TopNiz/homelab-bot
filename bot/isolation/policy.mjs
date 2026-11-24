import { BlockList, isIPv4 } from 'node:net';

export const BODY_LIMIT = 16 * 1024 * 1024;
export const DOCUMENT_LIMIT = 25 * 1024 * 1024;
export const SELECTED_SKILLS = ['extract-text', 'write-html', 'md2pdf', 'powerpoint', 'rocket-room'];
export const PROVIDER_SOCKET = '/run/provider/api.sock';
export const RPC_SOCKET = '/run/pi-rpc/pi.sock';
export const CLI = '/opt/pi-runtime/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js';
export const LEGACY_RPC_PREFIX = [
  '--mode', 'rpc', '--provider', 'deepseek', '--model', 'deepseek-flash',
  '--thinking', 'off', '--no-session', '--no-tools', '--no-extensions', '--no-mcp',
  '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
  '--no-approve', '--offline', '--system-prompt',
];
export const RPC_PREFIX = [
  '--mode', 'rpc', '--provider', 'deepseek', '--model', 'deepseek-flash',
  '--thinking', 'off', '--no-session', '--tools', 'read,bash,edit,write', '--no-extensions', '--no-mcp',
  '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-approve', '--offline',
  '--extension', '/opt/isolation/guards.mjs',
  ...SELECTED_SKILLS.flatMap((name) => ['--skill', `/opt/skills/${name}`]), '--system-prompt',
];

export function lockedArguments(args) {
  if (!Array.isArray(args) || ![RPC_PREFIX, LEGACY_RPC_PREFIX].some((prefix) =>
    args.length === prefix.length + 1 && prefix.every((value, index) => args[index] === value))
    || typeof args.at(-1) !== 'string' || args.at(-1).length > 16384) {
    throw new Error('RPC launch denied');
  }
  return [...args];
}

export function allowedRequest(method, path) {
  return method === 'POST' && path === '/chat/completions'
    || method === 'PUT' && ['/tika', '/tika/md'].includes(path);
}

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) blocked.addSubnet(address, prefix, 'ipv4');

export function publicIpv4(address) {
  return isIPv4(address) && !blocked.check(address, 'ipv4');
}

export async function readBody(request, limit = BODY_LIMIT) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function deny(response, status = 403) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify({ error: { message: 'Provider relay request denied' } }));
}
