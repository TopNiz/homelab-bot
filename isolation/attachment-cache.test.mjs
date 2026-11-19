import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AttachmentCache, attachmentFileName } from './attachment-cache.mjs';

function fixture(t) {
  const base = realpathSync(mkdtempSync(join(process.cwd(), '.attachment-test-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const downloaded = join(base, 'downloaded');
  mkdirSync(downloaded);
  const create = (scope = {}) => new AttachmentCache({ base, downloaded, roomId: 'room-a', threadId: null, ...scope });
  return { base, downloaded, create, cache: create() };
}

const upload = (fileId = 'upload-a', extra = {}) => ({ fileId, name: 'report.pdf', data: Buffer.from('%PDF-report'), messageIds: ['message-a'], ...extra });

test('cache names preserve file identity and extensions without numeric order prefixes', () => {
  assert.equal(attachmentFileName('report.pdf', 'upload-a'), 'report__upload-a.pdf');
  assert.equal(attachmentFileName('../../report.pdf', 'upload-a'), 'report__upload-a.pdf');
  const long = attachmentFileName('文'.repeat(200) + '.pdf', 'a'.repeat(64));
  assert.ok(long.length <= 96 && Buffer.byteLength(long) <= 240);
  assert.ok(long.endsWith('__' + 'a'.repeat(64) + '.pdf'));
  assert.throws(() => attachmentFileName('report.pdf', '../other'));
});

test('one persisted download is reused across requests and cache instance restarts', (t) => {
  const f = fixture(t);
  const first = f.cache.put(upload());
  const path = join(f.downloaded, first.name);
  const before = statSync(path, { bigint: true }).mtimeNs;
  const hit = f.create().lookup({ fileId: 'upload-a', messageIds: ['message-b'] });
  assert.equal(hit.name, first.name);
  assert.equal(statSync(path, { bigint: true }).mtimeNs, before);
  assert.deepEqual(readdirSync(f.downloaded), ['report__upload-a.pdf']);
  const index = JSON.parse(readFileSync(f.cache.indexPath('upload-a'), 'utf8'));
  assert.deepEqual(index.messageIds, ['message-a', 'message-b']);
  assert.equal(index.roomId, 'room-a');
  assert.equal(index.threadId, null);
});

test('idempotent storage recovers an orphaned canonical file without another copy', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.downloaded, 'report__upload-a.pdf'), '%PDF-report');
  const before = statSync(join(f.downloaded, 'report__upload-a.pdf'), { bigint: true }).mtimeNs;
  const first = f.cache.put(upload());
  const repeated = f.cache.put(upload());
  assert.equal(first.reused, true);
  assert.equal(repeated.name, first.name);
  assert.equal(statSync(join(f.downloaded, first.name), { bigint: true }).mtimeNs, before);
  assert.equal(readdirSync(f.downloaded).length, 1);
});

test('same-name uploads and multiple attachments in one message remain distinct', (t) => {
  const f = fixture(t);
  const a = f.cache.put(upload('upload-a'));
  const b = f.cache.put(upload('upload-b'));
  assert.notEqual(a.name, b.name);
  assert.equal(readdirSync(f.downloaded).length, 2);
  assert.deepEqual(JSON.parse(readFileSync(f.cache.indexPath('upload-b'), 'utf8')).messageIds, ['message-a']);
});

test('cache lookups never reuse another room or thread index', (t) => {
  const f = fixture(t); f.cache.put(upload());
  assert.equal(f.create({ roomId: 'room-b' }).lookup({ fileId: 'upload-a' }), null);
  assert.equal(f.create({ threadId: 'thread-b' }).lookup({ fileId: 'upload-a' }), null);
  assert.ok(f.cache.lookup({ fileId: 'upload-a' }));
});

test('legacy numbered downloads remain unchanged', (t) => {
  const f = fixture(t);
  const legacy = ['01-report.pdf', '02-report.pdf', '01-report-2.pdf'];
  for (const name of legacy) writeFileSync(join(f.downloaded, name), 'legacy-' + name);
  const before = legacy.map((name) => statSync(join(f.downloaded, name), { bigint: true }).mtimeNs);
  f.cache.put(upload());
  for (const [index, name] of legacy.entries()) {
    assert.equal(readFileSync(join(f.downloaded, name), 'utf8'), 'legacy-' + name);
    assert.equal(statSync(join(f.downloaded, name), { bigint: true }).mtimeNs, before[index]);
  }
});

test('modified cache files are not trusted or overwritten; a valid recovery copy is reused', (t) => {
  const f = fixture(t);
  const stored = f.cache.put(upload());
  writeFileSync(join(f.downloaded, stored.name), 'user edits');
  assert.equal(f.cache.lookup({ fileId: 'upload-a' }), null);
  const recovered = f.cache.put(upload());
  assert.notEqual(recovered.name, stored.name);
  assert.equal(readFileSync(join(f.downloaded, stored.name), 'utf8'), 'user edits');
  assert.equal(f.create().lookup({ fileId: 'upload-a' }).name, recovered.name);
  assert.equal(f.cache.put(upload()).name, recovered.name);
  assert.equal(readdirSync(f.downloaded).length, 2);
});

test('untracked filename collisions do not overwrite existing files', (t) => {
  const f = fixture(t);
  writeFileSync(join(f.downloaded, 'report__upload-a.pdf'), 'existing user file');
  const stored = f.cache.put(upload());
  assert.notEqual(stored.name, 'report__upload-a.pdf');
  assert.equal(readFileSync(join(f.downloaded, 'report__upload-a.pdf'), 'utf8'), 'existing user file');
  assert.equal(f.cache.lookup({ fileId: 'upload-a' }).name, stored.name);
});

test('invalid, corrupt, or foreign-scope index files fail closed', (t) => {
  const f = fixture(t); f.cache.put(upload());
  const path = f.cache.indexPath('upload-a');
  const valid = JSON.parse(readFileSync(path, 'utf8'));
  for (const content of ['{', JSON.stringify({ ...valid, roomId: 'other-room' }), JSON.stringify({ ...valid, name: '../outside' })]) {
    writeFileSync(path, content);
    assert.throws(() => f.cache.lookup({ fileId: 'upload-a' }));
    assert.throws(() => f.cache.put(upload()));
  }
});

test('cache paths reject symlinked indexes and do not overwrite symlink targets', (t) => {
  const f = fixture(t);
  const target = join(f.base, 'sentinel.txt');
  writeFileSync(target, 'do not change');
  mkdirSync(f.cache.indexRoot);
  symlinkSync(target, f.cache.indexPath('upload-a'));
  assert.throws(() => f.cache.lookup({ fileId: 'upload-a' }));
  assert.throws(() => f.cache.put(upload()));
  assert.equal(readFileSync(target, 'utf8'), 'do not change');
});

test('cache content symlinks are rejected and preserved rather than followed', (t) => {
  const f = fixture(t);
  const target = join(f.base, 'sentinel.txt');
  writeFileSync(target, 'do not change');
  symlinkSync(target, join(f.downloaded, 'report__upload-a.pdf'));
  const recovered = f.cache.put(upload());
  assert.notEqual(recovered.name, 'report__upload-a.pdf');
  assert.equal(readFileSync(target, 'utf8'), 'do not change');
});

test('cache requests keep existing size, source-ID, and reference-count bounds', (t) => {
  const f = fixture(t);
  for (const change of [
    { fileId: '../other' }, { data: Buffer.alloc(0) }, { data: Buffer.alloc(10 * 1024 * 1024 + 1) },
    { messageIds: ['../message'] }, { messageIds: Array.from({ length: 32 }, () => 'message') },
  ]) assert.throws(() => f.cache.put(upload('upload-a', change)));
  assert.equal(readdirSync(f.downloaded).length, 0);
});
