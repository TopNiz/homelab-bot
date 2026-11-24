import { extname } from 'node:path';

export const MAX_ATTACHMENT_FILES = 5;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENT_TOTAL_BYTES = 25 * 1024 * 1024;
export const MAX_DELIVERABLE_FILES = 5;
export const MAX_DELIVERABLE_BYTES = 10 * 1024 * 1024;
export const MAX_DELIVERABLE_TOTAL_BYTES = 25 * 1024 * 1024;

// Conservative read and delivery types. Unlisted types are reported, not copied.
const MIME_TYPES = new Map([
  ['png', 'image/png'], ['jpg', 'image/jpeg'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif'],
  ['pdf', 'application/pdf'], ['txt', 'text/plain'], ['md', 'text/markdown'], ['csv', 'text/csv'],
  ['json', 'application/json'], ['html', 'text/html'], ['xml', 'application/xml'],
  ['docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['pptx', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['odt', 'application/vnd.oasis.opendocument.text'],
  ['odp', 'application/vnd.oasis.opendocument.presentation'],
  ['ods', 'application/vnd.oasis.opendocument.spreadsheet'],
]);

const FILE_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function safeFileName(value, fallback = 'file') {
  const base = String(value ?? '').split(/[\\/]/).pop() ?? '';
  const clean = base.normalize('NFKC').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[^\p{L}\p{N}._ ()+-]/gu, '_').replace(/^[.\-\s]+/, '').trim().slice(0, 96);
  return clean && clean !== '.' && clean !== '..' ? clean : fallback;
}

export function mimeFor(name, declared = '') {
  const declaredType = typeof declared === 'string' ? declared.toLowerCase().split(';')[0].trim() : '';
  const extension = extname(String(name ?? '')).slice(1).toLowerCase();
  const byName = MIME_TYPES.get(extension) ?? null;
  if (byName) return byName;
  return declaredType && [...MIME_TYPES.values()].includes(declaredType) ? declaredType : null;
}

export function parseUploadPath(value, origin) {
  try {
    const url = new URL(String(value), origin);
    if (url.origin !== origin) return null;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'file-upload' || parts.length < 3 || !FILE_ID.test(parts[1])) return null;
    return { fileId: parts[1], name: safeFileName(decodeURIComponent(parts.slice(2).join('/'))) };
  } catch {
    return null;
  }
}

export function attachmentRefs(message, origin) {
  const refs = [];
  const add = (file) => {
    if (!file || typeof file !== 'object') return;
    const fromUrl = parseUploadPath(file.url ?? file.title_link ?? file.image_url ?? '', origin);
    const fileId = FILE_ID.test(String(file._id ?? file.fileId ?? '')) ? String(file._id ?? file.fileId) : fromUrl?.fileId;
    if (!fileId) return;
    refs.push({
      fileId,
      name: safeFileName(file.name ?? file.title ?? fromUrl?.name ?? 'file'),
      declared: file.type ?? file.mimetype ?? '',
      size: Number.isFinite(Number(file.size)) ? Number(file.size) : null,
    });
  };
  add(message?.file);
  for (const file of Array.isArray(message?.files) ? message.files : []) add(file);
  for (const attachment of Array.isArray(message?.attachments) ? message.attachments : []) add(attachment);
  return refs;
}

function skipped(name, reason) {
  return { name: safeFileName(name), reason };
}

async function downloadBuffer(download, maxFileBytes, remaining) {
  const chunks = [];
  let size = 0;
  for await (const chunk of download.stream) {
    size += chunk.length;
    if (size > maxFileBytes || size > remaining) throw new Error('size');
    chunks.push(chunk);
  }
  if (size === 0) throw new Error('empty');
  return Buffer.concat(chunks, size);
}

export async function collectAttachments({ api, origin, messages, currentId, exchange, key, containerBase, limits = {} }) {
  const maxFiles = limits.maxFiles ?? MAX_ATTACHMENT_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_ATTACHMENT_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_ATTACHMENT_TOTAL_BYTES;
  const files = [];
  const missing = [];
  let total = 0;
  const refs = new Map();
  const filesByContent = new Map();
  for (const message of messages) {
    if (!FILE_ID.test(String(message?._id ?? ''))) continue;
    for (const ref of attachmentRefs(message, origin)) {
      const previous = refs.get(ref.fileId);
      if (previous) {
        if (!previous.messageIds.includes(message._id)) previous.messageIds.push(message._id);
        continue;
      }
      refs.set(ref.fileId, { ...ref, messageId: message._id, messageIds: [message._id], origin: message._id === currentId ? 'current' : 'history' });
    }
  }
  for (const ref of refs.values()) {
    if (files.length >= maxFiles) { missing.push(skipped(ref.name, 'too_many_files')); continue; }
    const mime = mimeFor(ref.name, ref.declared);
    if (!mime) { missing.push(skipped(ref.name, 'unsupported_type')); continue; }
    if (ref.size !== null && ref.size > maxFileBytes) { missing.push(skipped(ref.name, 'file_too_large')); continue; }
    if (total >= maxTotalBytes) { missing.push(skipped(ref.name, 'total_too_large')); continue; }
    try {
      const identity = { key, fileId: ref.fileId, messageIds: ref.messageIds };
      const lookup = await exchange.request({ op: 'attachment_lookup', ...identity });
      let stored = lookup.cached;
      const cached = Boolean(stored);
      if (!stored) {
        const download = await api.download(`/file-upload/${ref.fileId}/${encodeURIComponent(ref.name)}`, { maxBytes: Math.min(maxFileBytes, maxTotalBytes - total) });
        if (download.contentLength !== null && download.contentLength > Math.min(maxFileBytes, maxTotalBytes - total)) throw new Error('size');
        const buffer = await downloadBuffer(download, maxFileBytes, maxTotalBytes - total);
        stored = await exchange.request({ op: 'attachment_put', ...identity, name: ref.name, data: buffer.toString('base64') });
      }
      const actual = safeFileName(stored.name);
      if (actual !== stored.name || !Number.isSafeInteger(stored.size) || stored.size <= 0 || stored.size > maxFileBytes) throw new Error('cache');
      if (total + stored.size > maxTotalBytes) { missing.push(skipped(ref.name, 'total_too_large')); continue; }
      total += stored.size;
      const file = { path: `${containerBase}/${actual}`, name: actual, mime, size: stored.size, fileId: ref.fileId,
        messageId: ref.messageId, messageIds: ref.messageIds, origin: ref.origin, cached };
      files.push(file);
      // Fingerprints describe content only; upload IDs remain the storage identity.
      if (typeof stored.sha256 === 'string' && /^[a-f0-9]{64}$/.test(stored.sha256)) {
        const fingerprint = `${stored.size}:${stored.sha256}`;
        if (!filesByContent.has(fingerprint)) filesByContent.set(fingerprint, []);
        filesByContent.get(fingerprint).push(file);
      }
    } catch {
      missing.push(skipped(ref.name, 'download_failed'));
    }
  }
  for (const group of filesByContent.values()) {
    if (group.length < 2) continue;
    for (const file of group) file.identicalToFileIds = group.filter((other) => other !== file).map((other) => other.fileId);
  }
  return { files, skipped: missing.slice(0, 8) };
}

export async function snapshotGenerated({ exchange, key }) {
  const snapshot = new Map();
  try {
    const listing = await exchange.request({ op: 'list', key, folder: 'generated' });
    for (const entry of Array.isArray(listing.files) ? listing.files : []) {
      snapshot.set(entry.name, `${entry.size}:${entry.mtimeMs}`);
    }
  } catch { /* missing state means an empty snapshot */ }
  return snapshot;
}

export async function listGenerated({ exchange, key, baseline = new Map(), containerBase, limits = {} }) {
  const maxFiles = limits.maxFiles ?? MAX_DELIVERABLE_FILES;
  const maxFileBytes = limits.maxFileBytes ?? MAX_DELIVERABLE_BYTES;
  const maxTotalBytes = limits.maxTotalBytes ?? MAX_DELIVERABLE_TOTAL_BYTES;
  const files = [];
  const skippedFiles = [];
  let total = 0;
  const listing = await exchange.request({ op: 'list', key, folder: 'generated' });
  for (const entry of Array.isArray(listing.files) ? listing.files : []) {
    if (baseline.get(entry.name) === `${entry.size}:${entry.mtimeMs}`) continue;
    if (files.length >= maxFiles) { skippedFiles.push(skipped(entry.name, 'too_many_files')); continue; }
    const name = safeFileName(entry.name);
    const mime = mimeFor(name);
    if (!mime) { skippedFiles.push(skipped(name, 'unsupported_type')); continue; }
    if (!Number.isFinite(entry.size) || entry.size <= 0) { skippedFiles.push(skipped(name, 'empty_file')); continue; }
    if (entry.size > maxFileBytes) { skippedFiles.push(skipped(name, 'file_too_large')); continue; }
    if (total + entry.size > maxTotalBytes) { skippedFiles.push(skipped(name, 'total_too_large')); continue; }
    try {
      const response = await exchange.request({ op: 'get', key, folder: 'generated', name: entry.name });
      const data = Buffer.from(String(response.data ?? ''), 'base64');
      if (data.length !== entry.size) throw new Error('size');
      total += data.length;
      files.push({ path: `${containerBase}/${name}`, name, mime, size: data.length, data });
    } catch {
      skippedFiles.push(skipped(name, 'unavailable'));
    }
  }
  return { files, skipped: skippedFiles.slice(0, 8) };
}

export function deliveredFileIds(messages) {
  const ids = new Set();
  for (const message of messages) {
    if (message?.file?._id) ids.add(message.file._id);
    for (const file of Array.isArray(message?.files) ? message.files : []) if (file?._id) ids.add(file._id);
    for (const attachment of Array.isArray(message?.attachments) ? message.attachments : []) if (attachment?.fileId) ids.add(attachment.fileId);
  }
  return ids;
}

export async function uploadFiles({ api, roomId, files }) {
  const uploaded = [];
  for (const file of files) {
    const response = await api.upload(`/api/v1/rooms.media/${encodeURIComponent(roomId)}`, { data: file.data, name: file.name, mime: file.mime });
    const fileId = response?.file?._id;
    if (!FILE_ID.test(String(fileId ?? ''))) throw new Error('upload_failed');
    uploaded.push({ ...file, fileId: String(fileId) });
  }
  return uploaded;
}

export async function confirmFiles({ api, roomId, threadId, text, files, alreadyDelivered = new Set() }) {
  let first = true;
  let confirmed = 0;
  for (const file of files) {
    if (alreadyDelivered.has(file.fileId)) continue;
    await api.call(`rooms.mediaConfirm/${encodeURIComponent(roomId)}/${encodeURIComponent(file.fileId)}`, {
      body: { msg: first ? text : '', ...(threadId ? { tmid: threadId } : {}), fileName: file.name },
    });
    first = false;
    confirmed += 1;
  }
  return confirmed;
}
