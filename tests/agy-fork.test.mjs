import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  cleanupEphemeralDiscoverySession,
  forkAgyConversation,
  resolveAgyAppDataDir,
  rewriteTrajectoryMetadataWorkspace,
  syncAgyConversationWorkspace,
} from '../agy-fork.ts';

const SOURCE = '11111111-2222-4333-8444-555555555555';
const TRAJECTORY = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER = '99999999-8888-4777-8666-555555555555';
const NEW = '12345678-1234-4234-8234-123456789abc';

function fixture() {
  const app = mkdtempSync(join(tmpdir(), 'agy-fork-'));
  mkdirSync(join(app, 'conversations'));
  mkdirSync(join(app, 'brain', SOURCE, 'scratch'), { recursive: true });
  mkdirSync(join(app, 'annotations'));
  writeFileSync(join(app, 'brain', SOURCE, 'scratch', 'notes.md'), 'artifact');
  writeFileSync(join(app, 'annotations', `${SOURCE}.pbtxt`), 'title:"Source"');
  const db = new DatabaseSync(join(app, 'conversations', `${SOURCE}.db`));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text, PRIMARY KEY (trajectory_id))');
  db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, metadata blob, note text)');
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(TRAJECTORY, SOURCE);
  const blob = Buffer.concat([Buffer.from([10, 36]), Buffer.from(SOURCE), Buffer.from([18, 36]), Buffer.from(TRAJECTORY), Buffer.from([26, 36]), Buffer.from(OTHER), Buffer.from(SOURCE)]);
  db.prepare('INSERT INTO steps VALUES (?, ?, ?)').run(0, blob, `brain/${SOURCE}/scratch`);
  db.close();
  return app;
}

function readAll(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      meta: db.prepare('SELECT * FROM trajectory_meta').get(),
      step: db.prepare('SELECT * FROM steps').get(),
      journal: db.prepare('PRAGMA journal_mode').get().journal_mode,
    };
  } finally {
    db.close();
  }
}

test('copies a conversation under a new id, swapping its ids byte for byte', () => {
  const app = fixture();
  try {
    const sourceFile = join(app, 'conversations', `${SOURCE}.db`);
    const before = readAll(sourceFile);
    assert.equal(forkAgyConversation(app, SOURCE, DatabaseSync, NEW), NEW);
    const fork = readAll(join(app, 'conversations', `${NEW}.db`));
    assert.equal(fork.journal, 'wal');
    assert.equal(fork.meta.cascade_id, NEW);
    assert.notEqual(fork.meta.trajectory_id, TRAJECTORY);
    const blob = Buffer.from(fork.step.metadata);
    assert.equal(blob.length, Buffer.from(before.step.metadata).length);
    assert.equal(blob.includes(SOURCE), false);
    assert.equal(blob.includes(TRAJECTORY), false);
    assert.equal(blob.indexOf(NEW), 2);
    assert.equal(blob.includes(fork.meta.trajectory_id), true);
    assert.equal(blob.includes(OTHER), true, 'unrelated ids are kept');
    assert.equal(fork.step.note, `brain/${NEW}/scratch`);
    assert.deepEqual(readAll(sourceFile), before, 'the source is unchanged');
    assert.equal(readFileSync(join(app, 'brain', NEW, 'scratch', 'notes.md'), 'utf8'), 'artifact');
    assert.equal(readFileSync(join(app, 'annotations', `${NEW}.pbtxt`), 'utf8'), 'title:"Source"');
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test('refuses malformed or missing conversations and cleans up a failed copy', () => {
  const app = fixture();
  try {
    assert.throws(() => forkAgyConversation(app, '../etc/passwd', DatabaseSync, NEW), /not an Antigravity conversation id/);
    assert.throws(() => forkAgyConversation(app, OTHER, DatabaseSync, NEW), /not found/);
    const broken = join(app, 'conversations', `${OTHER}.db`);
    const db = new DatabaseSync(broken);
    db.exec('CREATE TABLE steps (idx integer)');
    db.close();
    assert.throws(() => forkAgyConversation(app, OTHER, DatabaseSync, NEW), /trajectory_meta/);
    assert.equal(existsSync(join(app, 'conversations', `${NEW}.db`)), false);
  } finally {
    rmSync(app, { recursive: true, force: true });
  }
});

test('follows agy --gemini-dir and --app-data-dir', () => {
  assert.equal(resolveAgyAppDataDir(['acp'], '/home/u'), join('/home/u', '.gemini', 'antigravity-cli'));
  assert.equal(resolveAgyAppDataDir(['acp', '--gemini-dir', '/g'], '/home/u'), join('/g', 'antigravity-cli'));
  assert.equal(resolveAgyAppDataDir(['acp', '--gemini_dir=g2', '--app-data-dir', 'custom'], '/home/u'), join('/home/u', 'g2', 'custom'));
  assert.equal(resolveAgyAppDataDir(['acp', '--app_data_dir=/abs'], '/home/u'), join('/abs'));
});

function encodeVarint(value) {
  const out = [];
  let v = value;
  do {
    let byte = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) byte |= 0x80;
    out.push(byte);
  } while (v > 0);
  return Buffer.from(out);
}

function lenField(fieldNumber, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  return Buffer.concat([encodeVarint(fieldNumber * 8 + 2), encodeVarint(buf.length), buf]);
}

function varintField(fieldNumber, value) {
  return Buffer.concat([encodeVarint(fieldNumber * 8), encodeVarint(value)]);
}

test('rewriteTrajectoryMetadataWorkspace updates primary workspace, drops stale git metadata and aliases, and preserves other fields', () => {
  const oldUri = 'file:///var/folders/ab/worktree-old';
  const oldPrivateUri = 'file:///private/var/folders/ab/worktree-old';
  const extraUri = 'file:///Users/dev/.bb/thread-storage/thr_1';
  const targetDir = '/Users/dev/projects/primary repo';
  const targetUri = pathToFileURL(targetDir, { windows: false }).href;
  const darwinOpts = { realpath: () => null, platform: 'darwin' };

  const timestampMsg = Buffer.concat([varintField(1, 1797267819), varintField(2, 920112000)]);
  const negInt64Field = Buffer.concat([
    encodeVarint(25 * 8),
    Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]),
  ]);
  const blob = Buffer.concat([
    lenField(1, Buffer.concat([
      lenField(1, oldUri),
      lenField(2, oldUri),
      lenField(3, Buffer.concat([lenField(1, 'org/repo'), lenField(2, 'https://example.com/repo.git')])),
      lenField(4, 'feat/old-branch'),
    ])),
    lenField(1, lenField(1, oldPrivateUri)),
    lenField(1, lenField(1, extraUri)),
    lenField(2, timestampMsg),
    lenField(6, SOURCE),
    lenField(7, oldUri),
    lenField(7, oldPrivateUri),
    lenField(7, extraUri),
    lenField(18, 'default-cli-project'),
    negInt64Field,
  ]);

  // Same workspace (including macOS /private alias) returns null (no-op).
  assert.equal(
    rewriteTrajectoryMetadataWorkspace(blob, '/private/var/folders/ab/worktree-old', { realpath: () => null, platform: 'darwin' }),
    null,
  );

  // Different workspace updates primary workspace + field 7, drops deleted /private twin and old git branch, keeps extra + other fields verbatim.
  const rewritten = rewriteTrajectoryMetadataWorkspace(blob, targetDir, { realpath: () => null, platform: 'darwin' });
  assert.ok(rewritten instanceof Uint8Array);
  const buf = Buffer.from(rewritten);
  assert.equal(buf.includes(Buffer.from(targetUri, 'utf8')), true);
  assert.equal(buf.includes(Buffer.from(oldUri, 'utf8')), false);
  assert.equal(buf.includes(Buffer.from(oldPrivateUri, 'utf8')), false);
  assert.equal(buf.includes(Buffer.from('feat/old-branch', 'utf8')), false);
  assert.equal(buf.includes(Buffer.from(extraUri, 'utf8')), true);
  assert.equal(buf.includes(timestampMsg), true);
  assert.equal(buf.includes(Buffer.from(SOURCE, 'utf8')), true);
  assert.equal(buf.includes(Buffer.from('default-cli-project', 'utf8')), true);
  assert.equal(buf.includes(negInt64Field), true);

  // Applying the same target again is idempotent (returns null).
  assert.equal(
    rewriteTrajectoryMetadataWorkspace(rewritten, targetDir, { realpath: () => null, platform: 'darwin' }),
    null,
  );

  // Moving into a directory that was already an additional workspace promotes it without duplicating it.
  const promoted = rewriteTrajectoryMetadataWorkspace(blob, '/Users/dev/.bb/thread-storage/thr_1', { realpath: () => null, platform: 'darwin' });
  assert.ok(promoted instanceof Uint8Array);
  const promotedText = Buffer.from(promoted).toString('utf8');
  assert.equal(promotedText.split(extraUri).length - 1, 2, 'one entry in field 1 and one entry in field 7, with zero duplicates');

  // Asymmetric blob where field 7 already holds only the target URI keeps that field 7 entry intact.
  const asymmetric = Buffer.concat([
    lenField(1, lenField(1, oldUri)),
    lenField(1, lenField(1, extraUri)),
    lenField(7, extraUri),
  ]);
  const rewrittenAsym = rewriteTrajectoryMetadataWorkspace(asymmetric, '/Users/dev/.bb/thread-storage/thr_1', { realpath: () => null, platform: 'darwin' });
  assert.ok(rewrittenAsym instanceof Uint8Array);
  assert.equal(Buffer.from(rewrittenAsym).toString('utf8').split(extraUri).length - 1, 2, 'field 7 must retain the target URI in asymmetric blobs');

  // Fail-closed on malformed protobuf, invalid wire type, truncated varint, or missing workspace fields.
  assert.equal(rewriteTrajectoryMetadataWorkspace(Buffer.from([0x0b]), targetDir, darwinOpts), null, 'deprecated group wire type 3');
  assert.equal(rewriteTrajectoryMetadataWorkspace(Buffer.from([0x0a, 0x50, 0x01]), targetDir, darwinOpts), null, 'truncated length-delimited field');
  assert.equal(rewriteTrajectoryMetadataWorkspace(lenField(1, Buffer.from([0x0a, 0x50])), targetDir, darwinOpts), null, 'malformed inner workspace message');
  assert.equal(rewriteTrajectoryMetadataWorkspace(lenField(6, SOURCE), targetDir, darwinOpts), null, 'no workspace fields');
  assert.equal(rewriteTrajectoryMetadataWorkspace(blob, 'relative/path', darwinOpts), null, 'relative cwd rejected');
  assert.equal(rewriteTrajectoryMetadataWorkspace(blob, 'C:\\Users\\dev\\repo', darwinOpts), null, 'win32 cwd rejected on darwin platform');
});

test('rewriteTrajectoryMetadataWorkspace honors options.platform for win32 URIs across host OSes', () => {
  const oldUri = 'file:///C:/Users/dev/worktree-old';
  const oldCaseAliasUri = 'file:///c:/users/dev/WORKTREE-OLD';
  const extraUri = 'file:///C:/Users/dev/.bb/thread-storage/thr_1';
  const targetDir = 'C:\\Users\\dev\\primary repo';
  const targetUri = pathToFileURL(targetDir, { windows: true }).href;
  const winOpts = { realpath: () => null, platform: 'win32' };

  const blob = Buffer.concat([
    lenField(1, Buffer.concat([lenField(1, oldUri), lenField(4, 'feat/win-wt')])),
    lenField(1, lenField(1, oldCaseAliasUri)),
    lenField(1, lenField(1, extraUri)),
    lenField(6, SOURCE),
    lenField(7, oldUri),
    lenField(7, oldCaseAliasUri),
    lenField(7, extraUri),
  ]);

  // Case-insensitive match on Windows is a no-op.
  assert.equal(
    rewriteTrajectoryMetadataWorkspace(blob, 'c:\\users\\dev\\WORKTREE-OLD', winOpts),
    null,
  );

  // Rewriting updates primary workspace + field 7, drops case-alias twin and git branch, preserves extra workspace and other fields.
  const rewritten = rewriteTrajectoryMetadataWorkspace(blob, targetDir, winOpts);
  assert.ok(rewritten instanceof Uint8Array);
  const buf = Buffer.from(rewritten);
  assert.equal(buf.includes(Buffer.from(targetUri, 'utf8')), true);
  assert.equal(buf.includes(Buffer.from(oldUri, 'utf8')), false);
  assert.equal(buf.includes(Buffer.from(oldCaseAliasUri, 'utf8')), false);
  assert.equal(buf.includes(Buffer.from('feat/win-wt', 'utf8')), false);
  assert.equal(buf.includes(Buffer.from(extraUri, 'utf8')), true);
  assert.equal(buf.includes(Buffer.from(SOURCE, 'utf8')), true);

  // Idempotent on second call (including forward-slash Windows path form).
  assert.equal(
    rewriteTrajectoryMetadataWorkspace(rewritten, 'C:/Users/dev/primary repo/', winOpts),
    null,
  );

  // UNC target rewrites cleanly under win32.
  const uncTarget = '\\\\server\\share\\primary repo';
  const uncRewritten = rewriteTrajectoryMetadataWorkspace(blob, uncTarget, winOpts);
  assert.ok(uncRewritten instanceof Uint8Array);
  assert.equal(Buffer.from(uncRewritten).includes(Buffer.from('file://server/share/primary%20repo', 'utf8')), true);

  // Drive-less POSIX path and Windows device-namespace paths are rejected under win32.
  assert.equal(rewriteTrajectoryMetadataWorkspace(blob, '/Users/dev/primary repo', winOpts), null);
  assert.equal(rewriteTrajectoryMetadataWorkspace(blob, '\\\\.\\C:\\Users\\dev\\primary repo', winOpts), null);
});

test('syncAgyConversationWorkspace updates SQLite safely under concurrent readers and skips invalid or unchanged targets', t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-sync-ws-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app-data');
  const dirA = join(root, 'wt-a');
  const dirB = join(root, 'checkout-b');
  const extra = join(root, 'storage');
  mkdirSync(join(app, 'conversations'), { recursive: true });
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  mkdirSync(extra, { recursive: true });

  const oldUri = pathToFileURL(dirA).href;
  const newUri = pathToFileURL(dirB).href;
  const extraUri = pathToFileURL(extra).href;
  const blob = Buffer.concat([
    lenField(1, Buffer.concat([lenField(1, oldUri), lenField(4, 'wt-branch')])),
    lenField(1, lenField(1, extraUri)),
    lenField(7, oldUri),
    lenField(7, extraUri),
  ]);
  const dbPath = join(app, 'conversations', `${SOURCE}.db`);
  const seed = new DatabaseSync(dbPath);
  seed.exec('PRAGMA journal_mode = WAL');
  seed.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))');
  seed.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', blob);
  seed.close();

  // Same cwd is a no-op.
  assert.equal(syncAgyConversationWorkspace(app, SOURCE, dirA, DatabaseSync), false);

  // Remove dirA, keep a concurrent WAL reader open, and sync to dirB.
  rmSync(dirA, { recursive: true, force: true });
  const concurrentReader = new DatabaseSync(dbPath);
  try {
    assert.ok(concurrentReader.prepare('SELECT data FROM trajectory_metadata_blob WHERE id = ?').get('main'));
    assert.equal(syncAgyConversationWorkspace(app, SOURCE, dirB, DatabaseSync), true);
  } finally {
    concurrentReader.close();
  }
  assert.equal(syncAgyConversationWorkspace(app, SOURCE, dirB, DatabaseSync), false, 'second sync is a no-op');

  const verify = new DatabaseSync(dbPath);
  try {
    const data = Buffer.from(verify.prepare('SELECT data FROM trajectory_metadata_blob WHERE id = ?').get('main').data);
    assert.equal(data.includes(Buffer.from(newUri, 'utf8')), true);
    assert.equal(data.includes(Buffer.from(oldUri, 'utf8')), false);
    assert.equal(data.includes(Buffer.from(extraUri, 'utf8')), true);
  } finally {
    verify.close();
  }

  // Missing DB, invalid UUID, non-existent cwd, and symlinked DB all return false cleanly.
  assert.equal(syncAgyConversationWorkspace(app, OTHER, dirB, DatabaseSync), false);
  assert.equal(syncAgyConversationWorkspace(app, '../escape', dirB, DatabaseSync), false);
  assert.equal(syncAgyConversationWorkspace(app, SOURCE, join(root, 'missing-dir'), DatabaseSync), false);
  if (process.platform !== 'win32') {
    const symlinkDb = join(app, 'conversations', `${OTHER}.db`);
    symlinkSync(dbPath, symlinkDb);
    assert.equal(syncAgyConversationWorkspace(app, OTHER, extra, DatabaseSync), false, 'symlinked conversation DB must be rejected');
  }
});

function createDiscoveryStub(app, id, { stepCount = 0, includeStepsTable = true, withSidecars = true, withAnnotation = true, brainFiles = [] } = {}) {
  mkdirSync(join(app, 'conversations'), { recursive: true });
  mkdirSync(join(app, 'brain', id, '.user_uploaded'), { recursive: true });
  mkdirSync(join(app, 'brain', id, 'scratch'), { recursive: true });
  for (const rel of brainFiles) {
    const full = join(app, 'brain', id, rel);
    writeFileSync(full, 'user artifact');
  }
  if (withAnnotation) {
    mkdirSync(join(app, 'annotations'), { recursive: true });
    writeFileSync(join(app, 'annotations', `${id}.pbtxt`), 'title:""');
  }
  const dbPath = join(app, 'conversations', `${id}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text)');
  if (includeStepsTable) {
    db.exec('CREATE TABLE steps (idx integer PRIMARY KEY, note text)');
    for (let i = 0; i < stepCount; i += 1) {
      db.prepare('INSERT INTO steps VALUES (?, ?)').run(i, `step-${i}`);
    }
  }
  db.close();
  if (withSidecars) {
    writeFileSync(`${dbPath}-wal`, '');
    writeFileSync(`${dbPath}-shm`, '');
  }
  return dbPath;
}

test('cleanupEphemeralDiscoverySession removes verified zero-step discovery stubs and empty brain dirs idempotently', t => {
  const app = mkdtempSync(join(tmpdir(), 'agy-cleanup-empty-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const dbPath = createDiscoveryStub(app, SOURCE, { stepCount: 0 });
  const brainDir = join(app, 'brain', SOURCE);
  const annotation = join(app, 'annotations', `${SOURCE}.pbtxt`);

  assert.equal(cleanupEphemeralDiscoverySession(app, SOURCE, DatabaseSync), true);
  assert.equal(existsSync(dbPath), false, 'zero-step stub .db must be removed');
  assert.equal(existsSync(`${dbPath}-wal`), false, 'stub -wal sidecar must be removed');
  assert.equal(existsSync(`${dbPath}-shm`), false, 'stub -shm sidecar must be removed');
  assert.equal(existsSync(annotation), false, 'stub annotation must be removed');
  assert.equal(existsSync(brainDir), false, 'empty brain/<id>/ tree must be removed');

  assert.equal(cleanupEphemeralDiscoverySession(app, SOURCE, DatabaseSync), false, 'repeat cleanup is an idempotent no-op');
});

test('cleanupEphemeralDiscoverySession fails closed on non-empty conversations, unknown schemas, missing DBs, non-empty brain dirs, and symlinks', t => {
  const app = mkdtempSync(join(tmpdir(), 'agy-cleanup-guard-'));
  t.after(() => rmSync(app, { recursive: true, force: true }));

  const activeDb = createDiscoveryStub(app, SOURCE, { stepCount: 1 });
  assert.equal(cleanupEphemeralDiscoverySession(app, SOURCE, DatabaseSync), false, 'conversation with steps must never be deleted');
  assert.equal(existsSync(activeDb), true);
  assert.equal(existsSync(join(app, 'brain', SOURCE)), true);

  const schemaLessDb = createDiscoveryStub(app, OTHER, { includeStepsTable: false });
  assert.equal(cleanupEphemeralDiscoverySession(app, OTHER, DatabaseSync), false, 'DB missing steps table must fail closed');
  assert.equal(existsSync(schemaLessDb), true);
  assert.equal(existsSync(join(app, 'brain', OTHER)), true);

  assert.equal(cleanupEphemeralDiscoverySession(app, '../escape', DatabaseSync), false, 'non-UUID id must fail closed');

  const orphanBrainId = '22222222-3333-4444-8555-666666666666';
  mkdirSync(join(app, 'brain', orphanBrainId, 'scratch'), { recursive: true });
  assert.equal(cleanupEphemeralDiscoverySession(app, orphanBrainId, DatabaseSync), false, 'missing DB must not remove brain dir');
  assert.equal(existsSync(join(app, 'brain', orphanBrainId, 'scratch')), true);

  const artifactDb = createDiscoveryStub(app, NEW, { stepCount: 0, brainFiles: ['scratch/notes.md'] });
  assert.equal(cleanupEphemeralDiscoverySession(app, NEW, DatabaseSync), true, 'zero-step DB removes even when brain holds files');
  assert.equal(existsSync(artifactDb), false);
  assert.equal(existsSync(join(app, 'brain', NEW, 'scratch', 'notes.md')), true, 'non-empty brain artifact must be preserved');
  assert.equal(existsSync(join(app, 'brain', NEW, '.user_uploaded')), true, 'sibling empty brain subdir must stay intact all-or-nothing');

  if (process.platform !== 'win32') {
    const symlinkId = '33333333-4444-4555-8666-777777777777';
    const targetDb = createDiscoveryStub(app, '44444444-5555-4666-8777-888888888888', { stepCount: 0 });
    const symlinkDb = join(app, 'conversations', `${symlinkId}.db`);
    symlinkSync(targetDb, symlinkDb);
    assert.equal(cleanupEphemeralDiscoverySession(app, symlinkId, DatabaseSync), false, 'symlinked .db must be refused');
    assert.equal(existsSync(targetDb), true, 'target of symlinked .db must stay intact');

    const symlinkBrainId = '55555555-6666-4777-8888-999999999999';
    const externalDir = join(app, 'external-dir');
    mkdirSync(externalDir, { recursive: true });
    const symlinkBrainDb = createDiscoveryStub(app, symlinkBrainId, { stepCount: 0 });
    symlinkSync(externalDir, join(app, 'brain', symlinkBrainId, 'linked'));
    assert.equal(cleanupEphemeralDiscoverySession(app, symlinkBrainId, DatabaseSync), true);
    assert.equal(existsSync(symlinkBrainDb), false);
    assert.equal(existsSync(join(app, 'brain', symlinkBrainId, 'linked')), true, 'brain dir with symlink must stay untouched');
    assert.equal(existsSync(externalDir), true, 'symlink target dir must stay untouched');

    const symlinkRootId = '66666666-7777-4888-8999-aaaaaaaaaaaa';
    const emptyExternalDir = join(app, 'empty-external-dir');
    mkdirSync(emptyExternalDir, { recursive: true });
    const symlinkRootDb = createDiscoveryStub(app, symlinkRootId, { stepCount: 0 });
    rmSync(join(app, 'brain', symlinkRootId), { recursive: true, force: true });
    symlinkSync(emptyExternalDir, join(app, 'brain', symlinkRootId));
    assert.equal(cleanupEphemeralDiscoverySession(app, symlinkRootId, DatabaseSync), true);
    assert.equal(existsSync(symlinkRootDb), false);
    assert.equal(existsSync(emptyExternalDir), true, 'symlinked brain root target must stay untouched');
  }
});
