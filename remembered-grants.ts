import { createHash } from "node:crypto";
import { chmodSync, closeSync, lstatSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { atomicWriteFile, openRegularFileReadOnly, readBoundedRegularFile } from "./runtime-primitives.ts";
import { parseShellCommand, type ParsedShellSegment } from "./shell-command.ts";

export type RememberedGrantKind = "script_hash" | "ssh_host" | "launchctl_kickstart";

export interface DerivedRememberableGrant {
  readonly kind: RememberedGrantKind;
  readonly key: string;
  readonly label: string;
  readonly ttlMs: number | null;
  readonly sha256?: string;
}

export interface RememberedGrantRecord {
  readonly kind: RememberedGrantKind;
  readonly key: string;
  readonly label: string;
  readonly createdAt: string;
  readonly expiresAt: string | null;
}

interface PersistedGrantsFile {
  version: 1;
  grants: Record<string, RememberedGrantRecord>;
}

const MAX_STORE_BYTES = 2 * 1024 * 1024;
const MAX_SCRIPT_HASH_BYTES = 4 * 1024 * 1024;
export const SSH_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const BLOCKED_SCRIPT_NAME_RE =
  /^(?:send|publish|delete|remove|drop|wipe|destroy|transfer|pay|release)(?:[_.-]|$)/i;
const SENSITIVE_PATH_RE =
  /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube|\.secrets|secrets|keys|\.npmrc|\.netrc|\.env(?:\.[^/]+)?|telegram\.env|id_rsa|id_ed25519|login data|models-store\.json|auth\.json|mcp_config\.json|remembered-grants\.json|settings(?:\.local)?\.json|[^/]+\.(?:pem|p12|pfx|key))(?:\/|$)|^\/etc\/(?:passwd|shadow|sudoers)$/i;
const SENSITIVE_ARG_RE =
  /(?:^|[\s/'"])(?:\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc|\.env(?:\.[^/\s'"]*)?|id_rsa|id_ed25519|telegram\.env|settings\.json|settings\.local\.json|mcp_config\.json|remembered-grants\.json|hosts\.yml|login data|keychain|secrets|keys|passwd)(?:$|[\s/'":])/i;
const PROTECTED_GATE_SCRIPT_RE =
  /(?:^|\/)(?:(?:pi-)?permission-gate|settings-permissions|acp-proxy|task-consent|shell-command|remembered-grants)\.ts$/i;

const UV_SAFE_VALUE_FLAGS = new Set([
  "--python",
  "-p",
  "--extra",
  "--group",
  "--only-group",
  "--directory",
  "--project",
]);
const UV_SAFE_BOOL_FLAGS = new Set([
  "--frozen",
  "--offline",
  "--no-sync",
  "--quiet",
  "-q",
  "--no-dev",
  "--no-editable",
  "--no-project",
  "--isolated",
  "--locked",
]);
const UV_BLOCKED_FLAGS = new Set([
  "--with",
  "--with-editable",
  "--with-requirements",
  "--from",
  "--index-url",
  "--extra-index-url",
  "--find-links",
  "--default-index",
]);
const PYTHON_EXE_RE = /^python(?:3(?:\.\d+)?)?$/;
const SCRIPT_INTERPRETERS = new Set(["python", "python3", "node", "sh", "bash", "zsh"]);
const INTERPRETER_SAFE_BOOL_FLAGS = new Set(["-u", "-B", "-s", "-S", "-E", "-I", "-O", "-OO", "-e", "-x"]);
const PYTHON_BLOCKED_FLAGS = new Set(["-c", "-m", "-"]);
const NODE_BLOCKED_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-r", "--require", "--import", "-"]);
const SHELL_BLOCKED_FLAGS = new Set(["-c", "-s", "-"]);

const SAFE_SSH_BOOL_FLAGS = new Set(["-4", "-6", "-T", "-t", "-q", "-n", "-v"]);
const SAFE_SSH_OPTION_KEYS = new Set([
  "connecttimeout",
  "batchmode",
  "stricthostkeychecking",
  "serveraliveinterval",
  "serveralivecountmax",
  "connectionattempts",
  "loglevel",
  "userknownhostsfile",
  "identitiesonly",
]);
const SSH_HOST_RE = /^(?:[a-z0-9._-]+@)?[a-z0-9._-]+(?::\d{1,5})?$/;
const SSH_DANGEROUS_REMOTE_RE =
  /(?:(?:^|[;&|\n\s])(?:rm|unlink|rmdir|shred|truncate|mkfs|shutdown|reboot|halt|poweroff|sudo|eval)\b|\bdd\s+if=|\bchmod\s+(?:0?777|a\+rwx)\b|\bchown\b|\b(?:curl|wget)\b[^;&|\n]*\|\s*(?:ba|z|da)?sh\b|\bDROP\s+(?:TABLE|DATABASE)\b|\bsystemctl\s+(?:stop|disable|mask)\b|\bdocker\s+(?:rm|rmi|system\s+prune)\b|\.env\b|id_rsa|id_ed25519|authorized_keys|\/etc\/(?:shadow|sudoers))/i;

const SAFE_LAUNCHCTL_TARGET_RE = /^gui\/\d+\/[A-Za-z0-9._-]+$/;

export function defaultRememberedGrantsPath(): string {
  const override = process.env.BB_AGY_REMEMBERED_GRANTS_FILE?.trim();
  if (override) return override;
  return join(homedir(), ".bb", "plugins", "antigravity-plus", "remembered-grants.json");
}

function hasPathTraversal(p: string): boolean {
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p);
}

function expandHomePrefix(raw: string): string {
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return raw;
}

/**
 * Computes the SHA-256 hex digest of a regular, non-symlink script file up to 4 MB.
 * Fails closed (`undefined`) on symlinks, directories, missing files, or oversized files.
 */
export function hashScriptFile(filePath: string): string | undefined {
  try {
    const lst = lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile() || lst.size > MAX_SCRIPT_HASH_BYTES) return undefined;
    const real = realpathSync(filePath);
    const st = statSync(real);
    if (!st.isFile() || st.size > MAX_SCRIPT_HASH_BYTES) return undefined;
    const opened = openRegularFileReadOnly(real, { noFollow: true });
    if (!opened.ok) return undefined;
    const { fd, size } = opened.handle;
    try {
      if (size > MAX_SCRIPT_HASH_BYTES) return undefined;
      const hash = createHash("sha256");
      const scratch = Buffer.allocUnsafe(65_536);
      let total = 0;
      for (;;) {
        const count = readSync(fd, scratch, 0, scratch.length, null);
        if (count <= 0) break;
        total += count;
        if (total > MAX_SCRIPT_HASH_BYTES) return undefined;
        hash.update(scratch.subarray(0, count));
      }
      return hash.digest("hex");
    } finally {
      try { closeSync(fd); } catch { /* Best-effort close. */ }
    }
  } catch {
    return undefined;
  }
}

function argsContainSensitiveRef(args: ParsedShellSegment["args"]): boolean {
  for (const tok of args) {
    const val = tok.value;
    if (hasPathTraversal(val)) return true;
    if (SENSITIVE_ARG_RE.test(val)) return true;
    if ((val.includes("/") || val.startsWith(".")) && SENSITIVE_PATH_RE.test(val.replace(/\\/g, "/"))) {
      return true;
    }
  }
  return false;
}

function deriveLaunchctlKickstartGrant(seg: ParsedShellSegment): DerivedRememberableGrant | null {
  if (seg.executable !== "launchctl") return null;
  if (seg.args[0]?.value !== "kickstart") return null;
  if (seg.redirections.some(r => !r.safeNullOrStdErr)) return null;
  const targets: string[] = [];
  for (const a of seg.args.slice(1)) {
    if (a.value.startsWith("-")) {
      if (!/^-[kp]+$/.test(a.value)) return null;
      continue;
    }
    targets.push(a.value);
  }
  if (targets.length !== 1 || !SAFE_LAUNCHCTL_TARGET_RE.test(targets[0])) return null;
  const target = targets[0];
  return {
    kind: "launchctl_kickstart",
    key: `launchctl:kickstart:${target}`,
    label: `launchctl kickstart ${target}`,
    ttlMs: null,
  };
}

function deriveSshHostGrant(seg: ParsedShellSegment): DerivedRememberableGrant | null {
  if (seg.executable !== "ssh") return null;
  if (seg.redirections.some(r => !r.safeNullOrStdErr)) return null;
  let port: string | undefined;
  let user: string | undefined;
  let i = 0;
  while (i < seg.args.length) {
    const tok = seg.args[i].value;
    if (tok === "--") {
      i++;
      break;
    }
    if (!tok.startsWith("-")) break;
    if (SAFE_SSH_BOOL_FLAGS.has(tok)) {
      i++;
      continue;
    }
    if (tok === "-p") {
      const val = seg.args[i + 1]?.value;
      if (!val || !/^\d{1,5}$/.test(val)) return null;
      port = val;
      i += 2;
      continue;
    }
    if (tok === "-l") {
      const val = seg.args[i + 1]?.value;
      if (!val || !/^[A-Za-z0-9._-]+$/.test(val)) return null;
      user = val.toLowerCase();
      i += 2;
      continue;
    }
    if (tok === "-o") {
      const val = seg.args[i + 1]?.value;
      if (!val) return null;
      const eq = val.indexOf("=");
      const optKey = (eq === -1 ? val.split(/\s+/)[0] : val.slice(0, eq)).toLowerCase();
      if (!SAFE_SSH_OPTION_KEYS.has(optKey)) return null;
      i += 2;
      continue;
    }
    // Reject unknown flags (e.g. -F, -i, -L, -R, -D, -A, -J, -W)
    return null;
  }
  const rawHost = seg.args[i]?.value;
  if (!rawHost || rawHost.startsWith("-")) return null;
  let hostNorm = rawHost.toLowerCase();
  if (user && !hostNorm.includes("@")) hostNorm = `${user}@${hostNorm}`;
  if (port) hostNorm = `${hostNorm}:${port}`;
  if (!SSH_HOST_RE.test(hostNorm)) return null;

  // Inspect remote command payload for destructive or secret-access operations
  const remoteCmd = seg.args
    .slice(i + 1)
    .map(a => a.value)
    .join(" ")
    .trim();
  if (remoteCmd && SSH_DANGEROUS_REMOTE_RE.test(remoteCmd)) return null;

  return {
    kind: "ssh_host",
    key: `ssh:${hostNorm}`,
    label: `ssh ${hostNorm}`,
    ttlMs: SSH_GRANT_TTL_MS,
  };
}

function extractScriptInvocation(
  seg: ParsedShellSegment,
  effectiveCwd: string | undefined,
): { scriptAbs: string; scriptArgs: ParsedShellSegment["args"] } | null {
  if (seg.redirections.some(r => !r.safeNullOrStdErr)) return null;
  let baseDir = effectiveCwd;
  let rawScript: string | undefined;
  let scriptArgs: ParsedShellSegment["args"] = [];

  if (seg.executable === "uv" && seg.args[0]?.value === "run") {
    let i = 1;
    while (i < seg.args.length) {
      const tok = seg.args[i].value;
      if (tok === "--") {
        i++;
        break;
      }
      if (!tok.startsWith("-")) break;
      const [flag, inlineVal] = tok.includes("=")
        ? [tok.slice(0, tok.indexOf("=")), tok.slice(tok.indexOf("=") + 1)]
        : [tok, undefined];
      if (UV_BLOCKED_FLAGS.has(flag)) return null;
      if (UV_SAFE_BOOL_FLAGS.has(flag)) {
        i++;
        continue;
      }
      if (UV_SAFE_VALUE_FLAGS.has(flag)) {
        const val = inlineVal ?? seg.args[i + 1]?.value;
        if (!val || val.startsWith("-")) return null;
        if ((flag === "--python" || flag === "-p") && !/^\d+(?:\.\d+){0,2}$/.test(val)) return null;
        if (flag === "--directory" || flag === "--project") {
          if (hasPathTraversal(val)) return null;
          baseDir = isAbsolute(val) ? resolve(val) : baseDir ? resolve(baseDir, val) : undefined;
        }
        i += inlineVal !== undefined ? 1 : 2;
        continue;
      }
      return null;
    }
    if (i < seg.args.length && PYTHON_EXE_RE.test(seg.args[i].value)) {
      i++;
      while (i < seg.args.length) {
        const tok = seg.args[i].value;
        if (PYTHON_BLOCKED_FLAGS.has(tok) || tok.startsWith("-c") || tok.startsWith("-m")) return null;
        if (INTERPRETER_SAFE_BOOL_FLAGS.has(tok) && tok !== "-e" && tok !== "-x") {
          i++;
          continue;
        }
        if (tok.startsWith("-")) return null;
        break;
      }
    }
    if (i >= seg.args.length) return null;
    rawScript = seg.args[i].value;
    scriptArgs = seg.args.slice(i + 1);
  } else if (SCRIPT_INTERPRETERS.has(seg.executable) || PYTHON_EXE_RE.test(seg.executable)) {
    const isPy = PYTHON_EXE_RE.test(seg.executable);
    const isNode = seg.executable === "node";
    const blocked = isPy ? PYTHON_BLOCKED_FLAGS : isNode ? NODE_BLOCKED_FLAGS : SHELL_BLOCKED_FLAGS;
    let i = 0;
    while (i < seg.args.length) {
      const tok = seg.args[i].value;
      if (tok === "--") {
        i++;
        break;
      }
      if (blocked.has(tok) || (isPy && (tok.startsWith("-c") || tok.startsWith("-m")))) return null;
      if (tok.startsWith("-")) {
        if (isNode) return null;
        if (!isPy && (tok === "-e" || tok === "-x" || tok === "-u" || tok === "-eu")) {
          i++;
          continue;
        }
        if (isPy && INTERPRETER_SAFE_BOOL_FLAGS.has(tok) && tok !== "-e" && tok !== "-x") {
          i++;
          continue;
        }
        return null;
      }
      break;
    }
    if (i >= seg.args.length) return null;
    rawScript = seg.args[i].value;
    scriptArgs = seg.args.slice(i + 1);
  } else if (seg.rawExecutable.includes("/")) {
    rawScript = seg.rawExecutable;
    scriptArgs = seg.args;
  } else {
    return null;
  }

  if (!rawScript || rawScript.startsWith("-")) return null;
  const expanded = expandHomePrefix(rawScript);
  if (/[`$]/.test(expanded) || hasPathTraversal(expanded)) return null;
  const scriptAbs = isAbsolute(expanded)
    ? resolve(expanded)
    : baseDir
      ? resolve(baseDir, expanded)
      : undefined;
  if (!scriptAbs) return null;
  return { scriptAbs, scriptArgs };
}

function deriveScriptHashGrant(
  seg: ParsedShellSegment,
  effectiveCwd: string | undefined,
): DerivedRememberableGrant | null {
  const inv = extractScriptInvocation(seg, effectiveCwd);
  if (!inv) return null;
  if (argsContainSensitiveRef(inv.scriptArgs)) return null;

  let realScript: string;
  try {
    const lst = lstatSync(inv.scriptAbs);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    realScript = realpathSync(inv.scriptAbs);
  } catch {
    return null;
  }

  const norm = realScript.replace(/\\/g, "/");
  const base = basename(realScript);
  if (BLOCKED_SCRIPT_NAME_RE.test(base)) return null;
  if (SENSITIVE_PATH_RE.test(norm) || PROTECTED_GATE_SCRIPT_RE.test(norm)) return null;

  const sha256 = hashScriptFile(realScript);
  if (!sha256) return null;

  return {
    kind: "script_hash",
    key: `script:${sha256}`,
    label: `script ${base} (${sha256.slice(0, 8)})`,
    ttlMs: null,
    sha256,
  };
}

/**
 * Classifies a shell command into a narrow, safe rememberable grant — or returns `null`
 * if the command is NOT eligible for persistent "Allow for session" remembering.
 *
 * Allowed kinds ONLY:
 *   1. `script:<sha256>` (single regular non-symlink script invocation, hashed by content)
 *   2. `ssh:<host>` (non-destructive single `ssh` call, 30-day TTL)
 *   3. `launchctl:kickstart:<gui/uid/label>` (scoped service restart only)
 */
export function deriveRememberableGrant(
  command: string,
  cwd?: string,
): DerivedRememberableGrant | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const parsed = parseShellCommand(trimmed);
  if (!parsed.ok || parsed.hasInterpreterHeredoc || parsed.segments.length === 0) return null;

  let effectiveCwd = cwd;
  let activeSeg: ParsedShellSegment;

  if (parsed.segments.length === 1) {
    activeSeg = parsed.segments[0];
  } else if (
    parsed.segments.length === 2 &&
    parsed.segments[0].executable === "cd" &&
    parsed.segments[0].args.length === 1 &&
    !parsed.segments[0].hasUnsafeExpansion &&
    !parsed.segments[0].hasUnsafeMeta &&
    !parsed.segments[0].hasUnsafeEnv &&
    !hasPathTraversal(parsed.segments[0].args[0].value) &&
    parsed.segments[1].connectorBefore === "and"
  ) {
    const cdTarget = expandHomePrefix(parsed.segments[0].args[0].value);
    if (cdTarget === "-") return null;
    effectiveCwd = isAbsolute(cdTarget)
      ? resolve(cdTarget)
      : cwd
        ? resolve(cwd, cdTarget)
        : undefined;
    activeSeg = parsed.segments[1];
  } else {
    return null;
  }

  if (activeSeg.hasUnsafeExpansion || activeSeg.hasUnsafeMeta || activeSeg.hasUnsafeEnv) {
    return null;
  }

  return (
    deriveLaunchctlKickstartGrant(activeSeg) ??
    deriveSshHostGrant(activeSeg) ??
    deriveScriptHashGrant(activeSeg, effectiveCwd)
  );
}

function isValidRecord(value: unknown): value is RememberedGrantRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  return (
    (r.kind === "script_hash" || r.kind === "ssh_host" || r.kind === "launchctl_kickstart") &&
    typeof r.key === "string" &&
    r.key.length > 0 &&
    typeof r.label === "string" &&
    typeof r.createdAt === "string" &&
    (r.expiresAt === null || typeof r.expiresAt === "string")
  );
}

/**
 * Persistent user-click-only remembered grant store (`~/.bb/plugins/antigravity-plus/remembered-grants.json`, mode 0600).
 * Hot-reloads automatically when the file changes on disk.
 */
export class RememberedGrantsStore {
  readonly filePath: string;
  private readonly now: () => number;
  private cachedStamp: string | undefined;
  private grants = new Map<string, RememberedGrantRecord>();

  constructor(filePath = defaultRememberedGrantsPath(), now: () => number = () => Date.now()) {
    this.filePath = filePath;
    this.now = now;
  }

  private reloadIfNeeded(): void {
    try {
      const st = statSync(this.filePath);
      const stamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
      if (this.cachedStamp === stamp) return;
      const read = readBoundedRegularFile(this.filePath, MAX_STORE_BYTES);
      if (!read.ok) {
        this.grants.clear();
        this.cachedStamp = undefined;
        return;
      }
      const parsed = JSON.parse(read.content) as Partial<PersistedGrantsFile>;
      const next = new Map<string, RememberedGrantRecord>();
      if (parsed?.version === 1 && parsed.grants && typeof parsed.grants === "object") {
        for (const [k, v] of Object.entries(parsed.grants)) {
          if (isValidRecord(v) && v.key === k) {
            next.set(k, v);
          }
        }
      }
      this.grants = next;
      this.cachedStamp = stamp;
    } catch {
      this.grants.clear();
      this.cachedStamp = undefined;
    }
  }

  private getActive(key: string): RememberedGrantRecord | undefined {
    this.reloadIfNeeded();
    const record = this.grants.get(key);
    if (!record) return undefined;
    if (record.expiresAt !== null) {
      const exp = Date.parse(record.expiresAt);
      if (!Number.isFinite(exp) || this.now() >= exp) return undefined;
    }
    return record;
  }

  hasScriptHash(sha256: string): boolean {
    if (!/^[a-f0-9]{64}$/i.test(sha256)) return false;
    return this.getActive(`script:${sha256.toLowerCase()}`) !== undefined;
  }

  matchesCommand(command: string, cwd?: string): RememberedGrantRecord | undefined {
    const derived = deriveRememberableGrant(command, cwd);
    if (!derived) return undefined;
    return this.getActive(derived.key);
  }

  recordGrant(grant: DerivedRememberableGrant): RememberedGrantRecord {
    this.reloadIfNeeded();
    const nowMs = this.now();
    const record: RememberedGrantRecord = {
      kind: grant.kind,
      key: grant.key,
      label: grant.label,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: grant.ttlMs !== null ? new Date(nowMs + grant.ttlMs).toISOString() : null,
    };
    this.grants.set(record.key, record);
    this.persist();
    return record;
  }

  revokeGrant(key: string): boolean {
    this.reloadIfNeeded();
    if (!this.grants.delete(key)) return false;
    this.persist();
    return true;
  }

  listGrants(): RememberedGrantRecord[] {
    this.reloadIfNeeded();
    const nowMs = this.now();
    const active: RememberedGrantRecord[] = [];
    for (const record of this.grants.values()) {
      if (record.expiresAt !== null) {
        const exp = Date.parse(record.expiresAt);
        if (!Number.isFinite(exp) || nowMs >= exp) continue;
      }
      active.push(record);
    }
    return active;
  }

  private persist(): void {
    const nowMs = this.now();
    const grantsObj: Record<string, RememberedGrantRecord> = {};
    for (const [k, v] of this.grants.entries()) {
      if (v.expiresAt !== null) {
        const exp = Date.parse(v.expiresAt);
        if (!Number.isFinite(exp) || nowMs >= exp) continue;
      }
      grantsObj[k] = v;
    }
    const payload: PersistedGrantsFile = { version: 1, grants: grantsObj };
    atomicWriteFile(this.filePath, `${JSON.stringify(payload, null, 2)}\n`);
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // best effort on platforms without POSIX chmod
    }
    try {
      const st = statSync(this.filePath);
      this.cachedStamp = `${st.mtimeMs}:${st.size}:${st.ino}`;
    } catch {
      this.cachedStamp = undefined;
    }
  }
}
