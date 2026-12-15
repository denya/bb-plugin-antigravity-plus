/*
 * What: copies an Antigravity CLI conversation under a new id, so ACP session/fork can continue it separately.
 *
 * Why: bb's Fork action needs the agent to advertise session/fork. agy has a native
 * ForkConversation and a `/fork` command, but exposes neither over ACP, and refuses `/fork`
 * in print mode. agy does resume any conversation whose `<id>.db` exists, so a fork is a
 * consistent copy of the source database with its ids swapped.
 *
 * Design notes:
 * - Layout (agy 1.5.14): `<appData>/conversations/<id>.db` (SQLite, WAL), `<appData>/brain/<id>/`
 *   (artifacts, transcripts), `<appData>/annotations/<id>.pbtxt` (title). The shared index files
 *   (cache/*.json, conversation_summaries.db) hold no per-conversation entries agy needs to resume.
 * - The conversation (cascade) id and the trajectory id live in `trajectory_meta` and inside
 *   protobuf blobs. Both are 36-character UUIDs, so a byte-for-byte swap keeps every protobuf
 *   length prefix valid. Other UUIDs (steps, messages, projects) are left alone.
 * - `VACUUM INTO` takes a transactionally consistent snapshot, including rows still in the
 *   source's WAL, and writes nothing to the source rows. The source is opened read-write on
 *   purpose: agy deletes -wal/-shm when it exits, and SQLite cannot open a WAL database
 *   read-only without them.
 * - The SQLite class is passed in, so importing this module never loads `node:sqlite`
 *   (unavailable or flagged on older Node 22 releases).
 *
 * Gotchas:
 * - Ported from mturilin/antigravity-acp src/conversation/fork.ts (Bun) to node:sqlite.
 * - Brain and annotation copies are best effort; the database copy is what makes the fork resumable.
 * - Forks only at the tip: the whole history is copied.
 */
import { randomUUID } from "node:crypto";
import { cpSync, copyFileSync, existsSync, lstatSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, posix, win32 } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const BB_ANTIGRAVITY_GEMINI_DIR_ENV = "BB_ANTIGRAVITY_GEMINI_DIR";
export const BB_ANTIGRAVITY_APP_DATA_DIR_ENV = "BB_ANTIGRAVITY_APP_DATA_DIR";

function nonEmptyProfileEnv(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function hasProfileFlag(args: readonly unknown[], names: readonly string[]): boolean {
  return args.some(arg => {
    if (typeof arg !== "string") return false;
    return names.some(name => arg === name || arg.startsWith(`${name}=`));
  });
}

export function resolveAntigravityProfileArgs(env: Record<string, unknown>, args: readonly unknown[] = []): string[] {
  const extraArgs: string[] = [];
  // Emit underscore flags: `agy acp` accepts both forms, while root `agy usage` and `-p /usage` only accept underscores.
  const geminiDir = nonEmptyProfileEnv(env[BB_ANTIGRAVITY_GEMINI_DIR_ENV]);
  if (geminiDir !== null && !hasProfileFlag(args, ["--gemini-dir", "--gemini_dir"])) {
    extraArgs.push("--gemini_dir", geminiDir);
  }
  const appDataDir = nonEmptyProfileEnv(env[BB_ANTIGRAVITY_APP_DATA_DIR_ENV]);
  if (appDataDir !== null && !hasProfileFlag(args, ["--app-data-dir", "--app_data_dir"])) {
    extraArgs.push("--app_data_dir", appDataDir);
  }
  return extraArgs;
}

interface Statement {
  all(...params: unknown[]): any[];
  run(...params: unknown[]): unknown;
}
export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}
export type SqliteDatabaseClass = new (path: string, options?: Record<string, unknown>) => SqliteDatabase;

/** Where agy keeps account data and conversations, following its directory flags. */
export function resolveAgyProfile(agyArgs: readonly string[], home = homedir()): { geminiDir: string; appDataDir: string } {
  const flag = (...names: string[]) => {
    for (let i = 0; i < agyArgs.length; i++) {
      for (const name of names) {
        if (agyArgs[i] === name) return agyArgs[i + 1];
        if (agyArgs[i].startsWith(`${name}=`)) return agyArgs[i].slice(name.length + 1);
      }
    }
    return undefined;
  };
  const gemini = flag("--gemini-dir", "--gemini_dir") ?? ".gemini";
  const geminiDir = isAbsolute(gemini) ? normalize(gemini) : join(home, gemini);
  const appData = flag("--app-data-dir", "--app_data_dir") ?? "antigravity-cli";
  const appDataDir = isAbsolute(appData) ? normalize(appData) : join(geminiDir, appData);
  return { geminiDir, appDataDir };
}

export function resolveAgyAppDataDir(agyArgs: readonly string[], home?: string): string {
  return resolveAgyProfile(agyArgs, home).appDataDir;
}

/** Returns a copy of `value` with every pair swapped, or undefined when nothing matched. */
function replaceBytes(value: Uint8Array, pairs: Array<[Buffer, Buffer]>): Buffer | undefined {
  const view = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  let copy: Buffer | undefined;
  for (const [from, to] of pairs) {
    let at = (copy ?? view).indexOf(from);
    if (at === -1) continue;
    copy ??= Buffer.from(view);
    while (at !== -1) {
      copy.set(to, at);
      at = copy.indexOf(from, at + to.length);
    }
  }
  return copy;
}

function rewriteIds(db: SqliteDatabase, ids: Map<string, string>): void {
  const pairs = [...ids].map(([from, to]) => [Buffer.from(from), Buffer.from(to)] as [Buffer, Buffer]);
  const quote = (name: string) => `"${name.replace(/"/g, '""')}"`;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map(row => String(row.name));
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_info(${quote(table)})`).all().map(row => String(row.name));
    for (const row of db.prepare(`SELECT rowid AS __rowid, * FROM ${quote(table)}`).all()) {
      for (const column of columns) {
        const value = row[column];
        let next: Buffer | string | undefined;
        if (value instanceof Uint8Array) {
          next = replaceBytes(value, pairs);
        } else if (typeof value === "string") {
          let text = value;
          for (const [from, to] of ids) text = text.split(from).join(to);
          if (text !== value) next = text;
        }
        if (next !== undefined) db.prepare(`UPDATE ${quote(table)} SET ${quote(column)} = ? WHERE rowid = ?`).run(next, row.__rowid);
      }
    }
  }
}

/**
 * Copies conversation `sourceId` under a new id and returns the id. The source is only read.
 * Throws if the id is malformed, the conversation does not exist, or the copy fails.
 */
export function forkAgyConversation(
  appDataDir: string,
  sourceId: string,
  Database: SqliteDatabaseClass,
  newId: string = randomUUID(),
  log: (message: string) => void = () => {},
): string {
  if (!UUID_PATTERN.test(sourceId)) throw new Error(`not an Antigravity conversation id: ${sourceId}`);
  if (!UUID_PATTERN.test(newId)) throw new Error("Invalid Antigravity fork conversation id");
  const conversations = join(appDataDir, "conversations");
  const sourcePath = join(conversations, `${sourceId}.db`);
  if (!existsSync(sourcePath)) throw new Error(`Antigravity conversation not found: ${sourceId}`);
  const targetPath = join(conversations, `${newId}.db`);
  const brainTarget = join(appDataDir, "brain", newId);
  try {
    const source = new Database(sourcePath);
    try {
      source.prepare("VACUUM INTO ?").run(targetPath);
    } finally {
      source.close();
    }
    const target = new Database(targetPath);
    try {
      // VACUUM INTO writes a rollback-journal database; agy keeps conversations in WAL mode.
      target.exec("PRAGMA journal_mode = WAL");
      const ids = new Map<string, string>([[sourceId, newId]]);
      for (const row of target.prepare("SELECT trajectory_id FROM trajectory_meta").all()) {
        const trajectoryId = row.trajectory_id;
        if (typeof trajectoryId === "string" && UUID_PATTERN.test(trajectoryId)) ids.set(trajectoryId, randomUUID());
      }
      target.exec("BEGIN");
      try {
        rewriteIds(target, ids);
        target.exec("COMMIT");
      } catch (error) {
        target.exec("ROLLBACK");
        throw error;
      }
    } finally {
      target.close();
    }
  } catch (error) {
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${targetPath}${suffix}`, { force: true });
    throw error;
  }
  const brainSource = join(appDataDir, "brain", sourceId);
  try {
    if (existsSync(brainSource)) cpSync(brainSource, brainTarget, { recursive: true });
  } catch (error) {
    log(`could not copy the conversation's brain folder for the fork: ${error instanceof Error ? error.message : String(error)}`);
  }
  const annotation = join(appDataDir, "annotations", `${sourceId}.pbtxt`);
  try {
    if (existsSync(annotation)) copyFileSync(annotation, join(appDataDir, "annotations", `${newId}.pbtxt`));
  } catch (error) {
    log(`could not copy the conversation's title for the fork: ${error instanceof Error ? error.message : String(error)}`);
  }
  return newId;
}

interface ProtoField {
  readonly fieldNumber: number;
  readonly wireType: 0 | 1 | 2 | 5;
  readonly value: Uint8Array;
  readonly raw: Uint8Array;
}

function skipProtoVarint(buf: Uint8Array, start: number): number | null {
  let pos = start;
  for (let count = 0; count < 10; count++) {
    if (pos >= buf.length) return null;
    const byte = buf[pos++]!;
    if (count === 9 && byte > 0x01) return null;
    if ((byte & 0x80) === 0) return pos;
  }
  return null;
}

function decodeProtoSafeUint(buf: Uint8Array, start: number): { readonly value: number; readonly next: number } | null {
  let pos = start;
  let value = 0;
  let mult = 1;
  for (let count = 0; count < 10; count++) {
    if (pos >= buf.length) return null;
    const byte = buf[pos++]!;
    if (count === 9 && byte > 0x01) return null;
    value += (byte & 0x7f) * mult;
    if (!Number.isSafeInteger(value)) return null;
    if ((byte & 0x80) === 0) return { value, next: pos };
    mult *= 128;
  }
  return null;
}

function encodeProtoVarint(value: number): Uint8Array {
  const bytes: number[] = [];
  let remaining = value;
  do {
    let byte = remaining & 0x7f;
    remaining = Math.floor(remaining / 128);
    if (remaining > 0) byte |= 0x80;
    bytes.push(byte);
  } while (remaining > 0);
  return Uint8Array.from(bytes);
}

function encodeProtoLengthDelimited(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return Buffer.concat([
    encodeProtoVarint(fieldNumber * 8 + 2),
    encodeProtoVarint(payload.length),
    payload,
  ]);
}

function decodeProtoFields(buf: Uint8Array): ProtoField[] | null {
  const fields: ProtoField[] = [];
  let pos = 0;
  while (pos < buf.length) {
    const start = pos;
    const tag = decodeProtoSafeUint(buf, pos);
    if (tag === null) return null;
    pos = tag.next;
    const wireType = tag.value % 8;
    const fieldNumber = Math.floor(tag.value / 8);
    if (fieldNumber < 1) return null;
    if (wireType === 0) {
      const next = skipProtoVarint(buf, pos);
      if (next === null) return null;
      fields.push({ fieldNumber, wireType: 0, value: buf.subarray(pos, next), raw: buf.subarray(start, next) });
      pos = next;
    } else if (wireType === 1) {
      if (pos + 8 > buf.length) return null;
      fields.push({ fieldNumber, wireType: 1, value: buf.subarray(pos, pos + 8), raw: buf.subarray(start, pos + 8) });
      pos += 8;
    } else if (wireType === 2) {
      const length = decodeProtoSafeUint(buf, pos);
      if (length === null || length.next + length.value > buf.length) return null;
      const valueEnd = length.next + length.value;
      fields.push({
        fieldNumber,
        wireType: 2,
        value: buf.subarray(length.next, valueEnd),
        raw: buf.subarray(start, valueEnd),
      });
      pos = valueEnd;
    } else if (wireType === 5) {
      if (pos + 4 > buf.length) return null;
      fields.push({ fieldNumber, wireType: 5, value: buf.subarray(pos, pos + 4), raw: buf.subarray(start, pos + 4) });
      pos += 4;
    } else {
      return null;
    }
  }
  return fields;
}

function bytesToUtf8(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("utf8");
}

/** Returns `undefined` when the sub-message is malformed, `null` when it carries no workspace URI. */
function extractWorkspaceUri(subMessage: Uint8Array): string | null | undefined {
  const inner = decodeProtoFields(subMessage);
  if (inner === null) return undefined;
  let uri: string | null = null;
  for (const field of inner) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      const text = bytesToUtf8(field.value);
      if (text.length > 0) uri = text;
    }
  }
  return uri;
}

function pathOpsFor(platform: NodeJS.Platform): typeof posix | typeof win32 {
  return platform === "win32" ? win32 : posix;
}

function isAbsoluteForPlatform(value: string, platform: NodeJS.Platform): boolean {
  if (platform === "win32") {
    return /^[a-zA-Z]:[\\/]/.test(value) || /^(?:\\\\|\/\/)(?!\.[\\/])[^\\/]+[\\/][^\\/]+/.test(value);
  }
  return posix.isAbsolute(value);
}

function fileUriToPath(uri: string, platform: NodeJS.Platform): string | null {
  if (!/^file:\/\//i.test(uri)) return null;
  try {
    return fileURLToPath(uri, { windows: platform === "win32" });
  } catch {
    return null;
  }
}

function normalizePathKey(path: string, platform: NodeJS.Platform): string {
  const resolved = pathOpsFor(platform).resolve(path);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function addDarwinPrivateTwins(keys: Set<string>): void {
  const roots = ["/var", "/tmp", "/etc"];
  for (const key of [...keys]) {
    for (const root of roots) {
      if (key === root || key.startsWith(`${root}/`)) {
        keys.add(`/private${key}`);
      } else if (key === `/private${root}` || key.startsWith(`/private${root}/`)) {
        keys.add(key.slice("/private".length));
      }
    }
  }
}

function equivalentPathKeys(
  rawPath: string,
  realpathOf: (path: string) => string | null,
  platform: NodeJS.Platform,
): Set<string> {
  const keys = new Set<string>([normalizePathKey(rawPath, platform)]);
  const real = realpathOf(rawPath);
  if (real !== null) keys.add(normalizePathKey(real, platform));
  if (platform === "darwin") addDarwinPrivateTwins(keys);
  return keys;
}

function setsOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const value of a) {
    if (b.has(value)) return true;
  }
  return false;
}

function defaultRealpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Rewrites the primary workspace URI inside agy's `CortexTrajectoryMetadata` protobuf blob
 * (`trajectory_metadata_blob`) to `newCwd` while preserving additional workspaces (such as
 * BB thread storage) and every other protobuf field byte-for-byte.
 *
 * Returns `null` when the primary workspace already matches `newCwd`, when no workspace
 * URI is present, or when the protobuf payload is malformed (fail-closed).
 */
export function rewriteTrajectoryMetadataWorkspace(
  blob: Uint8Array,
  newCwd: string,
  options: {
    realpath?: (path: string) => string | null;
    platform?: NodeJS.Platform;
  } = {},
): Uint8Array | null {
  const platform = options.platform ?? process.platform;
  if (!newCwd || !isAbsoluteForPlatform(newCwd, platform)) return null;
  const fields = decodeProtoFields(blob);
  if (fields === null || fields.length === 0) return null;
  const realpathOf = options.realpath ?? defaultRealpath;
  const pathOps = pathOpsFor(platform);

  const workspaceUris = new Map<ProtoField, string | null>();
  let oldPrimaryUri: string | null = null;
  for (const field of fields) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      const uri = extractWorkspaceUri(field.value);
      if (uri === undefined) return null;
      workspaceUris.set(field, uri);
      if (oldPrimaryUri === null && uri !== null && fileUriToPath(uri, platform) !== null) {
        oldPrimaryUri = uri;
      }
    }
  }
  if (oldPrimaryUri === null) {
    for (const field of fields) {
      if (field.fieldNumber === 7 && field.wireType === 2) {
        const uri = bytesToUtf8(field.value);
        if (fileUriToPath(uri, platform) !== null) {
          oldPrimaryUri = uri;
          break;
        }
      }
    }
  }
  if (oldPrimaryUri === null) return null;
  const oldPrimaryPath = fileUriToPath(oldPrimaryUri, platform);
  if (oldPrimaryPath === null) return null;

  const targetPath = pathOps.resolve(newCwd);
  const oldPrimaryKeys = equivalentPathKeys(oldPrimaryPath, realpathOf, platform);
  const targetKeys = equivalentPathKeys(targetPath, realpathOf, platform);
  if (setsOverlap(oldPrimaryKeys, targetKeys)) return null;

  const newUri = pathToFileURL(targetPath, { windows: platform === "win32" }).href;
  const newUriBytes = Buffer.from(newUri, "utf8");
  const newWorkspaceField = encodeProtoLengthDelimited(1, encodeProtoLengthDelimited(1, newUriBytes));
  const newUriField = encodeProtoLengthDelimited(7, newUriBytes);

  const entryMatchesAny = (uri: string | null, keys: ReadonlySet<string>): boolean => {
    if (uri === null) return false;
    const path = fileUriToPath(uri, platform);
    if (path === null) return false;
    return setsOverlap(equivalentPathKeys(path, realpathOf, platform), keys);
  };

  const chunks: Uint8Array[] = [];
  let emittedF1 = false;
  let emittedF7 = false;
  for (const field of fields) {
    if (field.fieldNumber === 1 && field.wireType === 2) {
      const uri = workspaceUris.get(field) ?? null;
      if (entryMatchesAny(uri, oldPrimaryKeys) || entryMatchesAny(uri, targetKeys)) {
        if (!emittedF1) {
          chunks.push(newWorkspaceField);
          emittedF1 = true;
        }
        continue;
      }
      chunks.push(field.raw);
    } else if (field.fieldNumber === 7 && field.wireType === 2) {
      const uri = bytesToUtf8(field.value);
      if (entryMatchesAny(uri, oldPrimaryKeys) || entryMatchesAny(uri, targetKeys)) {
        if (!emittedF7) {
          chunks.push(newUriField);
          emittedF7 = true;
        }
        continue;
      }
      chunks.push(field.raw);
    } else {
      chunks.push(field.raw);
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Updates the persisted primary workspace directory in `<appDataDir>/conversations/<sessionId>.db`
 * before `agy` opens the session via `session/resume` or `session/load`.
 *
 * `agy` retains the original `session/new` workspace in `trajectory_metadata_blob` across
 * `session/resume` and `session/load`, causing `run_command` to fail if the thread switched
 * directories (e.g. via `update_environment_directory`) and the old worktree was removed.
 * Returns `true` when the database was updated, or `false` on no-op or best-effort skip.
 */
export function syncAgyConversationWorkspace(
  appDataDir: string,
  sessionId: string,
  cwd: string,
  Database: SqliteDatabaseClass,
  log: (message: string) => void = () => {},
): boolean {
  if (!UUID_PATTERN.test(sessionId)) return false;
  if (!cwd || !isAbsoluteForPlatform(cwd, process.platform)) return false;
  try {
    if (!statSync(cwd).isDirectory()) return false;
  } catch {
    return false;
  }
  const dbPath = join(appDataDir, "conversations", `${sessionId}.db`);
  try {
    if (!lstatSync(dbPath).isFile()) return false;
  } catch {
    return false;
  }
  let db: SqliteDatabase | undefined;
  try {
    db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 500");
    const hasTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'trajectory_metadata_blob'")
      .all();
    if (hasTable.length === 0) return false;
    const initialRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").all()[0];
    if (!(initialRow?.data instanceof Uint8Array)) return false;
    if (rewriteTrajectoryMetadataWorkspace(initialRow.data, cwd) === null) return false;
    db.exec("BEGIN IMMEDIATE");
    try {
      const currentRow = db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main'").all()[0];
      const updated = currentRow?.data instanceof Uint8Array
        ? rewriteTrajectoryMetadataWorkspace(currentRow.data, cwd)
        : null;
      if (updated === null) {
        db.exec("ROLLBACK");
        return false;
      }
      db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(updated);
      db.exec("COMMIT");
      return true;
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* Best effort. */ }
      throw error;
    }
  } catch (error) {
    log(`could not sync workspace directory for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    try { db?.close(); } catch { /* Best effort. */ }
  }
}

const MAX_EMPTY_BRAIN_DEPTH = 4;
const MAX_EMPTY_BRAIN_DIRS = 32;

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function unlinkRegularFile(filePath: string): boolean {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (error) {
    if (isEnoent(error)) return false;
    throw error;
  }
  if (!st.isFile()) return false;
  unlinkSync(filePath);
  return true;
}

function collectEmptyDirs(dirPath: string, depth: number, postOrder: string[]): boolean {
  if (depth > MAX_EMPTY_BRAIN_DEPTH || postOrder.length >= MAX_EMPTY_BRAIN_DIRS) return false;
  let st;
  try {
    st = lstatSync(dirPath);
  } catch {
    return false;
  }
  if (!st.isDirectory()) return false;
  let entries;
  try {
    entries = readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) return false;
    if (!collectEmptyDirs(join(dirPath, entry.name), depth + 1, postOrder)) return false;
  }
  if (postOrder.length >= MAX_EMPTY_BRAIN_DIRS) return false;
  postOrder.push(dirPath);
  return true;
}

function removeEmptyDirectoryTree(dirPath: string): void {
  const postOrder: string[] = [];
  if (!collectEmptyDirs(dirPath, 0, postOrder)) return;
  for (const dir of postOrder) {
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
  }
}

/**
 * Removes a verified zero-step ephemeral discovery conversation (`conversations/<id>.db`,
 * its WAL/SHM sidecars, annotation, and an empty `brain/<id>/` directory tree).
 * Fails closed without deleting anything when the DB has steps, lacks a `steps` table,
 * or is a symlink, and leaves `brain/<id>/` untouched if any file or symlink exists inside it.
 */
export function cleanupEphemeralDiscoverySession(
  appDataDir: string,
  sessionId: string,
  Database: SqliteDatabaseClass,
  log: (message: string) => void = () => {},
): boolean {
  if (!UUID_PATTERN.test(sessionId)) return false;
  const dbPath = join(appDataDir, "conversations", `${sessionId}.db`);
  try {
    if (!lstatSync(dbPath).isFile()) return false;
  } catch {
    return false;
  }
  let db: SqliteDatabase | undefined;
  try {
    db = new Database(dbPath);
    db.exec("PRAGMA busy_timeout = 500");
    db.exec("PRAGMA query_only = ON");
    const hasStepsTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'")
      .all();
    if (hasStepsTable.length === 0) return false;
    const rows = db.prepare("SELECT count(*) AS count FROM steps").all();
    if (rows.length !== 1) return false;
    const count = rows[0]?.count;
    if (typeof count !== "number" && typeof count !== "bigint") return false;
    if (Number(count) !== 0) return false;
  } catch (error) {
    log(`could not verify empty discovery conversation ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  } finally {
    try { db?.close(); } catch { /* Best effort. */ }
  }
  try {
    if (!unlinkRegularFile(dbPath)) return false;
  } catch (error) {
    log(`could not remove ephemeral discovery conversation ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  for (const extra of [`${dbPath}-wal`, `${dbPath}-shm`, join(appDataDir, "annotations", `${sessionId}.pbtxt`)]) {
    try { unlinkRegularFile(extra); } catch { /* Best effort. */ }
  }
  try { removeEmptyDirectoryTree(join(appDataDir, "brain", sessionId)); } catch { /* Best effort. */ }
  return true;
}
