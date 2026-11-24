import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { attachmentFileName } from './isolation/attachment-cache.mjs';
import {
  MAX_ATTACHMENT_BYTES, MAX_DELIVERABLE_FILES, attachmentRefs, collectAttachments,
  confirmFiles, deliveredFileIds, listGenerated, mimeFor, parseUploadPath, safeFileName, snapshotGenerated, uploadFiles,
} from './media.mjs';

function segment(value) {
  return String(value ?? '').replace(/[^\w.-]+/g, '-');
}

function fakeExchange() {
  const states = new Map();
  const documents = new Map();
  const attachments = new Map();
  let clock = 0;
  const pathOf = (base, folder, name) => `${base}|${folder}|${name}`;
  return {
    states,
    documents,
    attachments,
    seed(key, folder, name, data) {
      const { base } = states.get(key);
      documents.set(pathOf(base, folder, name), { data: Buffer.from(data), mtimeMs: ++clock });
    },
    async request({ op, key, name, data, folder = 'generated', room, thread, fileId, messageIds = [] }) {
      if (op === 'prepare') {
        const base = `/workspaces/${segment(room)}/${segment(thread)}`;
        states.set(key, { base });
        return { ok: true, base };
      }
      const state = states.get(key);
      if (!state) throw new Error('state');
      if (op === 'attachment_lookup') {
        const entry = attachments.get(`${state.base}|${fileId}`);
        const file = entry && documents.get(pathOf(state.base, 'downloaded', entry.name));
        if (!file || createHash('sha256').update(file.data).digest('hex') !== entry.sha256) return { ok: true, cached: null };
        entry.messageIds = [...new Set([...entry.messageIds, ...messageIds])];
        return { ok: true, cached: { name: entry.name, size: file.data.length, sha256: entry.sha256 } };
      }
      if (op === 'attachment_put') {
        const buffer = Buffer.from(data, 'base64');
        const sha256 = createHash('sha256').update(buffer).digest('hex');
        let candidate = attachmentFileName(name, fileId);
        const previous = documents.get(pathOf(state.base, 'downloaded', candidate));
        if (previous && !previous.data.equals(buffer)) candidate = attachmentFileName(name, fileId, sha256.slice(0, 12));
        if (!documents.has(pathOf(state.base, 'downloaded', candidate))) documents.set(pathOf(state.base, 'downloaded', candidate), { data: buffer, mtimeMs: ++clock });
        attachments.set(`${state.base}|${fileId}`, { name: candidate, sha256, messageIds });
        return { ok: true, name: candidate, size: buffer.length, sha256 };
      }
      if (op === 'put') {
        const extensionIndex = name.lastIndexOf('.');
        const stem = extensionIndex > 0 ? name.slice(0, extensionIndex) : name;
        const extension = extensionIndex > 0 ? name.slice(extensionIndex) : '';
        let candidate = name;
        for (let index = 2; documents.has(pathOf(state.base, 'downloaded', candidate)); index += 1) candidate = `${stem}-${index}${extension}`;
        documents.set(pathOf(state.base, 'downloaded', candidate), { data: Buffer.from(String(data), 'base64'), mtimeMs: ++clock });
        return { ok: true, name: candidate, size: Buffer.from(String(data), 'base64').length };
      }
      if (op === 'list') {
        const prefix = `${state.base}|${folder}|`;
        return {
          ok: true,
          files: [...documents].filter(([path]) => path.startsWith(prefix)).map(([path, value]) => ({ name: path.slice(prefix.length), size: value.data.length, mtimeMs: value.mtimeMs })),
        };
      }
      if (op === 'get') {
        const entry = documents.get(pathOf(state.base, folder, name));
        if (!entry) throw new Error('missing');
        return { ok: true, data: entry.data.toString('base64'), mtimeMs: entry.mtimeMs };
      }
      if (op === 'clean') { states.delete(key); return { ok: true }; }
      throw new Error('op');
    },
  };
}

function downloadApi(content = Buffer.from('data'), { contentLength = null, fail = false } = {}) {
  const calls = [];
  return {
    calls,
    origin: 'http://rc.local',
    async download(path, options) {
      calls.push({ path, ...options });
      if (fail) throw new Error('download failed');
      return { stream: Readable.from([content]), contentLength: contentLength ?? content.length };
    },
  };
}

test('file names cannot escape the target directory', () => {
  assert.equal(safeFileName('../../etc/passwd'), 'passwd');
  assert.equal(safeFileName('..'), 'file');
  assert.equal(safeFileName('a\u0000b.txt'), 'ab.txt');
  assert.equal(safeFileName('report final.pdf'), 'report final.pdf');
  assert.equal(safeFileName('.hidden'), 'hidden');
});

test('MIME allowlist accepts documents and images and rejects other types', () => {
  assert.equal(mimeFor('report.pdf'), 'application/pdf');
  assert.equal(mimeFor('photo.png'), 'image/png');
  assert.equal(mimeFor('notes', 'text/markdown'), 'text/markdown');
  assert.equal(mimeFor('tool.exe'), null);
  assert.equal(mimeFor('archive.zip'), null);
  assert.equal(mimeFor('unknown.bin', 'application/octet-stream'), null);
});

test('upload links are parsed only from the configured origin', () => {
  assert.deepEqual(parseUploadPath('/file-upload/abc123/report.pdf', 'http://rc.local'), { fileId: 'abc123', name: 'report.pdf' });
  assert.equal(parseUploadPath('http://evil.local/file-upload/abc123/report.pdf', 'http://rc.local'), null);
  assert.equal(parseUploadPath('/api/v1/rooms.media/abc123', 'http://rc.local'), null);
});

test('attachment references come from file, files, and attachments without duplicates', () => {
  const message = {
    _id: 'm1',
    file: { _id: 'one', name: 'a.pdf', type: 'application/pdf', size: 10 },
    files: [{ _id: 'one', name: 'a.pdf' }, { _id: 'two', name: 'b.png' }],
    attachments: [{ fileId: 'three', title: 'c.docx', type: 'file', size: 20 }],
  };
  const refs = attachmentRefs(message, 'http://rc.local');
  assert.deepEqual(refs.map((ref) => ref.fileId), ['one', 'one', 'two', 'three']);
});

test('attachments are stored in the room folder within count, size, and type limits', async () => {
  const exchange = fakeExchange();
  const key = `homelab-${'a'.repeat(32)}`;
  const { base } = await exchange.request({ op: 'prepare', key, room: 'Lab Room', thread: 'general' });
  const api = downloadApi(Buffer.from('%PDF'));
  const messages = [{
    _id: 'current',
    files: [
      { _id: 'ok', name: 'report.pdf', type: 'application/pdf', size: 4 },
      { _id: 'unsupported', name: 'tool.exe', type: 'application/octet-stream', size: 4 },
      { _id: 'large', name: 'large.pdf', type: 'application/pdf', size: MAX_ATTACHMENT_BYTES + 1 },
    ],
  }];
  const result = await collectAttachments({ api, origin: api.origin, messages, currentId: 'current', exchange, key, containerBase: `${base}/downloaded` });
  assert.equal(result.files.length, 1);
  assert.equal(result.files[0].path, `${base}/downloaded/report__ok.pdf`);
  assert.equal(exchange.documents.get(`${base}|downloaded|report__ok.pdf`).data.toString(), '%PDF');
  assert.deepEqual(result.skipped.map((item) => item.reason).sort(), ['file_too_large', 'unsupported_type']);
});

test('different uploads with the same name use their own stable file IDs', async () => {
  const exchange = fakeExchange();
  const key = `homelab-${'a'.repeat(32)}`;
  const { base } = await exchange.request({ op: 'prepare', key, room: 'Lab Room', thread: 'general' });
  const api = downloadApi(Buffer.from('x'));
  for (const id of ['one', 'two']) {
    const result = await collectAttachments({
      api, origin: api.origin, currentId: id, exchange, key, containerBase: `${base}/downloaded`,
      messages: [{ _id: id, files: [{ _id: id, name: 'report.pdf', type: 'application/pdf', size: 1 }] }],
    });
    assert.equal(result.files[0].name, `report__${id}.pdf`);
  }
});

test('identical uploads keep separate IDs and workspace files and report matching contents', async () => {
  const exchange = fakeExchange();
  const api = downloadApi(Buffer.from('same contents'));
  const messages = [{ _id: 'source', files: [
    { _id: 'one', name: 'report.txt' }, { _id: 'two', name: 'report.txt' },
  ] }];
  const collect = async (key) => {
    const { base } = await exchange.request({ op: 'prepare', key, room: 'room', thread: 'general' });
    return collectAttachments({ api, origin: api.origin, messages, currentId: 'source', exchange, key, containerBase: `${base}/downloaded` });
  };
  const first = await collect('first');
  assert.deepEqual(first.files.map((file) => file.fileId), ['one', 'two']);
  assert.notEqual(first.files[0].path, first.files[1].path);
  assert.deepEqual(first.files.map((file) => file.identicalToFileIds), [['two'], ['one']]);
  assert.equal(exchange.documents.size, 2);
  assert.equal(api.calls.length, 2);
  await exchange.request({ op: 'clean', key: 'first' });
  const cached = await collect('next');
  assert.ok(cached.files.every((file) => file.cached));
  assert.deepEqual(cached.files.map((file) => file.identicalToFileIds), [['two'], ['one']]);
  assert.equal(exchange.documents.size, 2);
  assert.equal(api.calls.length, 2);
});

test('matching-content reports do not rely on names or compare files outside the current selection', async () => {
  const exchange = fakeExchange();
  const api = downloadApi(Buffer.from('same contents'));
  const { base } = await exchange.request({ op: 'prepare', key: 'test', room: 'room', thread: 'general' });
  const options = { api, origin: api.origin, currentId: 'source', exchange, key: 'test', containerBase: `${base}/downloaded`,
    messages: [{ _id: 'source', files: [{ _id: 'one', name: 'first.txt' }, { _id: 'two', name: 'second.txt' }] }] };
  const both = await collectAttachments(options);
  assert.deepEqual(both.files[0].identicalToFileIds, ['two']);
  const limited = await collectAttachments({ ...options, limits: { maxFiles: 1 } });
  assert.equal(limited.files[0].identicalToFileIds, undefined);
  const other = await exchange.request({ op: 'prepare', key: 'other', room: 'other-room', thread: 'general' });
  const isolated = await collectAttachments({ ...options, key: 'other', containerBase: `${other.base}/downloaded`,
    messages: [{ _id: 'source', files: [{ _id: 'two', name: 'second.txt' }] }] });
  assert.equal(isolated.files[0].identicalToFileIds, undefined);
});

test('same-name same-size files with different contents are not reported as identical', async () => {
  const exchange = fakeExchange();
  const api = downloadApi(Buffer.from('aaaa'));
  const download = api.download.bind(api);
  api.download = async (path, options) => {
    const result = await download(path, options);
    return { ...result, stream: Readable.from([Buffer.from(path.includes('/one/') ? 'aaaa' : 'bbbb')]) };
  };
  const { base } = await exchange.request({ op: 'prepare', key: 'test', room: 'room', thread: 'general' });
  const result = await collectAttachments({ api, origin: api.origin, currentId: 'source', exchange, key: 'test', containerBase: `${base}/downloaded`,
    messages: [{ _id: 'source', files: [{ _id: 'one', name: 'report.txt' }, { _id: 'two', name: 'report.txt' }] }] });
  assert.equal(result.files.length, 2);
  assert.ok(result.files.every((file) => !file.identicalToFileIds));
  assert.equal(exchange.documents.size, 2);
});

test('reordered history and new requests reuse downloads and retain source message IDs', async () => {
  const exchange = fakeExchange();
  const api = downloadApi(Buffer.from('data'));
  const a = { _id: 'upload-a', name: 'report.pdf', type: 'application/pdf', size: 4 };
  const b = { _id: 'upload-b', name: 'report.pdf', type: 'application/pdf', size: 4 };
  const collect = async (key, messages) => {
    const { base } = await exchange.request({ op: 'prepare', key, room: 'room', thread: 'general' });
    return collectAttachments({ api, origin: api.origin, messages, currentId: messages[0]._id, exchange, key, containerBase: `${base}/downloaded` });
  };
  const first = await collect('first', [{ _id: 'message-a', files: [a] }]);
  await exchange.request({ op: 'clean', key: 'first' });
  const next = await collect('next', [{ _id: 'message-b', files: [b] }, { _id: 'message-a', files: [a] }, { _id: 'message-c', files: [a] }]);
  assert.equal(api.calls.length, 2);
  assert.equal(first.files[0].path, next.files[1].path);
  assert.equal(next.files[1].cached, true);
  assert.deepEqual(next.files[1].messageIds, ['message-a', 'message-c']);
  assert.deepEqual(exchange.attachments.get('/workspaces/room/general|upload-a').messageIds, ['message-a', 'message-c']);
  const again = await collect('again', [{ _id: 'message-a', files: [a, b] }]);
  assert.ok(again.files.every((file) => file.cached));
  assert.equal(api.calls.length, 2);
  assert.equal(exchange.documents.size, 2);
});

test('cached attachments still count toward request file and byte limits', async () => {
  const exchange = fakeExchange();
  const key = 'limits';
  const { base } = await exchange.request({ op: 'prepare', key, room: 'room', thread: 'general' });
  const api = downloadApi(Buffer.from('data'));
  const options = { api, origin: api.origin, currentId: 'source', exchange, key, containerBase: `${base}/downloaded`,
    messages: [{ _id: 'source', files: [{ _id: 'a', name: 'a.pdf', size: 4 }, { _id: 'b', name: 'b.pdf', size: 4 }] }] };
  await collectAttachments(options);
  const bytes = await collectAttachments({ ...options, limits: { maxTotalBytes: 4 } });
  assert.equal(bytes.files.length, 1);
  assert.equal(bytes.skipped[0].reason, 'total_too_large');
  const count = await collectAttachments({ ...options, limits: { maxFiles: 1 } });
  assert.equal(count.files.length, 1);
  assert.equal(count.skipped[0].reason, 'too_many_files');
  assert.equal(api.calls.length, 2);
});

test('an unavailable cache does not fall back to uncontrolled duplicate downloads', async () => {
  const api = downloadApi();
  const result = await collectAttachments({ api, origin: api.origin, currentId: 'source', key: 'key', containerBase: '/inbox',
    exchange: { async request() { throw new Error('Cache unavailable'); } },
    messages: [{ _id: 'source', files: [{ _id: 'a', name: 'a.pdf' }] }],
  });
  assert.equal(api.calls.length, 0);
  assert.equal(result.files.length, 0);
  assert.equal(result.skipped[0].reason, 'download_failed');
});

test('streaming size limits abort oversized downloads before storage', async () => {
  const exchange = fakeExchange();
  const key = `homelab-${'b'.repeat(32)}`;
  const { base } = await exchange.request({ op: 'prepare', key, room: 'room', thread: 'general' });
  const api = downloadApi(Buffer.alloc(64, 0x61), { contentLength: null });
  const result = await collectAttachments({
    api, origin: api.origin, currentId: 'c', exchange, key, containerBase: `${base}/downloaded`,
    messages: [{ _id: 'c', files: [{ _id: 'big', name: 'big.pdf', type: 'application/pdf' }] }],
    limits: { maxFileBytes: 32, maxTotalBytes: 32 },
  });
  assert.equal(result.files.length, 0);
  assert.equal(result.skipped[0].reason, 'download_failed');
  assert.equal([...exchange.documents.keys()].length, 0);
});

test('download failures become skipped entries instead of failing the request', async () => {
  const exchange = fakeExchange();
  const key = `homelab-${'c'.repeat(32)}`;
  const { base } = await exchange.request({ op: 'prepare', key, room: 'room', thread: 'general' });
  const api = downloadApi(Buffer.from('x'), { fail: true });
  const result = await collectAttachments({
    api, origin: api.origin, currentId: 'c', exchange, key, containerBase: `${base}/downloaded`,
    messages: [{ _id: 'c', files: [{ _id: 'bad', name: 'a.pdf', type: 'application/pdf' }] }],
  });
  assert.equal(result.files.length, 0);
  assert.equal(result.skipped[0].reason, 'download_failed');
});

test('only new or modified generated files are returned and unsupported files are reported', async () => {
  const exchange = fakeExchange();
  const key = `homelab-${'d'.repeat(32)}`;
  await exchange.request({ op: 'prepare', key, room: 'room', thread: 'general' });
  exchange.seed(key, 'generated', 'old.pdf', 'old');
  const baseline = await snapshotGenerated({ exchange, key });
  exchange.seed(key, 'generated', 'new.pdf', 'new');
  exchange.seed(key, 'generated', 'old.pdf', 'old-updated');
  exchange.seed(key, 'generated', 'bad.exe', 'bad');
  const result = await listGenerated({ exchange, key, baseline, containerBase: '/workspaces/room/general/generated' });
  assert.deepEqual(result.files.map((file) => file.name).sort(), ['new.pdf', 'old.pdf']);
  assert.equal(result.files.find((file) => file.name === 'old.pdf').data.toString(), 'old-updated');
  assert.deepEqual(result.skipped.map((item) => item.reason), ['unsupported_type']);
});

test('generated count and total size limits are enforced', async () => {
  const exchange = fakeExchange();
  const key = `homelab-${'e'.repeat(32)}`;
  await exchange.request({ op: 'prepare', key, room: 'room', thread: 'general' });
  for (let i = 0; i < MAX_DELIVERABLE_FILES + 1; i += 1) exchange.seed(key, 'generated', `f${i}.pdf`, 'x');
  const result = await listGenerated({ exchange, key, baseline: new Map(), containerBase: '/out' });
  assert.equal(result.files.length, MAX_DELIVERABLE_FILES);
  assert.equal(result.skipped[0].reason, 'too_many_files');
});

test('uploads and confirms attach text to the first file and keep the thread', async () => {
  const uploads = [];
  const confirms = [];
  const api = {
    async upload(path, { name, mime }) { uploads.push({ path, name, mime }); return { file: { _id: `id-${uploads.length}` } }; },
    async call(path, { body }) { confirms.push({ path, body }); },
  };
  const files = [
    { data: Buffer.from('a'), name: 'a.pdf', mime: 'application/pdf' },
    { data: Buffer.from('b'), name: 'b.pdf', mime: 'application/pdf' },
  ];
  const uploaded = await uploadFiles({ api, roomId: 'room-1', files });
  assert.deepEqual(uploaded.map((file) => file.fileId), ['id-1', 'id-2']);
  assert.equal(uploads[0].path, '/api/v1/rooms.media/room-1');
  const count = await confirmFiles({ api, roomId: 'room-1', threadId: 'thread-1', text: 'Files attached.', files: uploaded });
  assert.equal(count, 2);
  assert.equal(confirms[0].body.msg, 'Files attached.');
  assert.equal(confirms[0].body.tmid, 'thread-1');
  assert.equal(confirms[1].body.msg, '');
  assert.equal(confirms[1].body.tmid, 'thread-1');
});

test('already delivered files are not confirmed twice', async () => {
  const confirms = [];
  const api = { async call(path, { body }) { confirms.push({ path, body }); } };
  const files = [
    { fileId: 'one', name: 'a.pdf' },
    { fileId: 'two', name: 'b.pdf' },
  ];
  const count = await confirmFiles({ api, roomId: 'r', threadId: null, text: 'Reply', files, alreadyDelivered: new Set(['one']) });
  assert.equal(count, 1);
  assert.equal(confirms[0].path, 'rooms.mediaConfirm/r/two');
  assert.equal(confirms[0].body.msg, 'Reply');
});

test('delivered file IDs are read from message attachments', () => {
  assert.deepEqual([...deliveredFileIds([
    { file: { _id: 'a' } },
    { files: [{ _id: 'b' }] },
    { attachments: [{ fileId: 'c' }] },
  ])].sort(), ['a', 'b', 'c']);
});
