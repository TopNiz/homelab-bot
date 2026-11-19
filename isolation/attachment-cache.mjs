import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';

const ID = /^[A-Za-z0-9_-]{1,64}$/;
const HASH = /^[a-f0-9]{64}$/;
const MAX_BYTES = 10 * 1024 * 1024;
const INDEX_LIMIT = 256 * 1024;
const MAX_MESSAGE_IDS = 1000;
const FORMAT = 'homelab-attachment-cache-v1';
const digest = (data) => createHash('sha256').update(data).digest('hex');
const invalid = () => { throw new Error('Attachment cache unavailable'); };

function validId(value) {
  if (typeof value !== 'string' || !ID.test(value)) invalid();
  return value;
}

function validName(value) {
  if (typeof value !== 'string' || !value || value.length > 96 || Buffer.byteLength(value) > 240
    || value === '.' || value === '..' || /[\/\\\u0000-\u001f\u007f]/.test(value)) invalid();
  return value;
}

export function attachmentFileName(original, fileId, revision = '') {
  validId(fileId);
  if (revision && !/^[a-f0-9]{12}$/.test(revision)) invalid();
  const clean = String(original ?? 'file').normalize('NFKC').split(/[\/\\]/).pop()
    .replace(/[\u0000-\u001f\u007f]/g, '').replace(/[^\p{L}\p{N}._ ()+-]/gu, '_').replace(/^[.\-\s]+/, '').trim() || 'file';
  const extension = extname(clean).slice(0, 12);
  const suffix = `__${fileId}${revision ? `__${revision}` : ''}${extension}`;
  let stem = (extname(clean) ? clean.slice(0, -extname(clean).length) : clean).slice(0, 96 - suffix.length) || 'f';
  while (stem.length > 1 && Buffer.byteLength(stem + suffix) > 240) stem = stem.slice(0, -1);
  stem = stem.replace(/[\uD800-\uDBFF]$/, '') || 'f';
  return validName(stem + suffix);
}

function readRegular(path, limit) {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return null;
  if (!before.isFile() || before.nlink !== 1 || before.size <= 0 || before.size > limit) invalid();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size !== before.size || info.ino !== before.ino || info.dev !== before.dev) invalid();
    const data = readFileSync(fd);
    if (data.length !== info.size || data.length > limit) invalid();
    return data;
  } finally { closeSync(fd); }
}

// One index per fileId, inside a room/thread-specific metadata directory. No global cache.
export class AttachmentCache {
  constructor({ base, downloaded, roomId, threadId = null }) {
    this.roomId = validId(roomId);
    this.threadId = threadId === null ? null : validId(threadId);
    this.base = realpathSync(base);
    this.downloaded = realpathSync(downloaded);
    if (lstatSync(base).isSymbolicLink() || lstatSync(downloaded).isSymbolicLink()
      || this.downloaded !== join(this.base, 'downloaded')) invalid();
    this.scope = digest(JSON.stringify([roomId, threadId]));
    this.indexRoot = join(this.base, `.attachment-cache-${this.scope}`);
  }

  directory(create = false) {
    if (realpathSync(this.base) !== this.base || realpathSync(this.downloaded) !== this.downloaded) invalid();
    let info = lstatSync(this.indexRoot, { throwIfNoEntry: false });
    if (!info && create) {
      mkdirSync(this.indexRoot, { mode: 0o700 });
      info = lstatSync(this.indexRoot);
    }
    if (info && (!info.isDirectory() || info.isSymbolicLink() || realpathSync(this.indexRoot) !== this.indexRoot)) invalid();
    return Boolean(info);
  }

  indexPath(fileId) { return join(this.indexRoot, `${validId(fileId)}.json`); }

  metadata(fileId) {
    if (!this.directory()) return null;
    const data = readRegular(this.indexPath(fileId), INDEX_LIMIT);
    if (data === null) return null;
    let item;
    try { item = JSON.parse(data.toString('utf8')); } catch { invalid(); }
    if (item?.format !== FORMAT || item.roomId !== this.roomId || item.threadId !== this.threadId || item.fileId !== fileId
      || !HASH.test(item.sha256) || !Number.isSafeInteger(item.size) || item.size <= 0 || item.size > MAX_BYTES
      || !Array.isArray(item.messageIds) || item.messageIds.length > MAX_MESSAGE_IDS) invalid();
    validName(item.name);
    item.messageIds.forEach(validId);
    return item;
  }

  references(item, messageIds) {
    if (!Array.isArray(messageIds) || messageIds.length > 31) invalid();
    messageIds.forEach(validId);
    const ids = [...new Set([...(item?.messageIds ?? []), ...messageIds])];
    return { messageIds: ids.slice(-MAX_MESSAGE_IDS), messageIdsLimited: Boolean(item?.messageIdsLimited) || ids.length > MAX_MESSAGE_IDS };
  }

  save(item) {
    this.directory(true);
    // An existing index must be ours and valid before it can be replaced.
    this.metadata(item.fileId);
    const data = JSON.stringify(item);
    if (Buffer.byteLength(data) > INDEX_LIMIT) invalid();
    const temporary = join(this.indexRoot, `.index-${randomUUID()}`);
    writeFileSync(temporary, data, { mode: 0o600, flag: 'wx' });
    renameSync(temporary, this.indexPath(item.fileId));
  }

  lookup({ fileId, messageIds = [] }) {
    validId(fileId);
    const item = this.metadata(fileId);
    const refs = this.references(item, messageIds);
    if (!item) return null;
    let data;
    try { data = readRegular(join(this.downloaded, item.name), MAX_BYTES); }
    catch { return null; }
    if (!data || data.length !== item.size || digest(data) !== item.sha256) return null;
    if (JSON.stringify(refs.messageIds) !== JSON.stringify(item.messageIds)) this.save({ ...item, ...refs });
    return { name: item.name, size: item.size, sha256: item.sha256 };
  }

  put({ fileId, name, data, messageIds = [] }) {
    validId(fileId);
    if (!Buffer.isBuffer(data) || data.length === 0 || data.length > MAX_BYTES) invalid();
    const old = this.metadata(fileId);
    const refs = this.references(old, messageIds);
    const sha256 = digest(data);
    const candidates = [...new Set([
      ...(old?.sha256 === sha256 ? [old.name] : []),
      attachmentFileName(name, fileId), attachmentFileName(name, fileId, sha256.slice(0, 12)),
    ])];
    for (const candidate of candidates) {
      const target = join(this.downloaded, candidate);
      const exists = lstatSync(target, { throwIfNoEntry: false });
      let reused = false;
      if (exists) {
        try {
          const previous = readRegular(target, MAX_BYTES);
          if (!previous || digest(previous) !== sha256) continue;
          reused = true;
        } catch { continue; }
      } else {
        // Exclusive creation preserves all existing downloads, including legacy numbered files.
        writeFileSync(target, data, { mode: 0o666, flag: 'wx' });
      }
      this.save({
        format: FORMAT, roomId: this.roomId, threadId: this.threadId, fileId,
        originalName: String(name).slice(0, 96), name: candidate, size: data.length, sha256, ...refs,
      });
      return { name: candidate, size: data.length, sha256, reused };
    }
    invalid();
  }
}
