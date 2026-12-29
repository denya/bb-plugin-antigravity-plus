import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  hasUnsafeShellExpansion,
  isInterpreterExecutable,
  literalReviewComment,
  parseShellCommand,
  splitShellSegments,
  stripLeadingEnvAssignments,
  stripSingleQuotedHeredocBodies,
  type ParsedShellCommand,
  type ParsedShellSegment,
  createCwdTracker,
  literalCdTarget,
} from "./shell-command.ts";
import { readBoundedRegularFile } from "./runtime-primitives.ts";
import { hashScriptFile, type RememberedGrantsStore } from "./remembered-grants.ts";

export {
  hasUnsafeShellExpansion,
  literalReviewComment,
  stripLeadingEnvAssignments,
  stripSingleQuotedHeredocBodies,
};

type Json = Record<string, any>;

export interface ParsedPermissionRules {
  allow: PermissionRule[];
  ask: PermissionRule[];
  deny: PermissionRule[];
}

export type PermissionRuleSource = "global" | "project";

export type PermissionRule =
  | { action: "mcp"; server: string; tool: string; source?: PermissionRuleSource }
  | { action: "command"; wildcard?: true; prefix?: string; regex?: RegExp; source?: PermissionRuleSource }
  | { action: "read_file" | "write_file"; wildcard?: true; path?: string; source?: PermissionRuleSource }
  | { action: "read_url"; wildcard?: true; domain?: string; source?: PermissionRuleSource };

const RULE_RE = /^([a-z_]+)\(([\s\S]+)\)$/;
const LAZY_MCP_TOOL = "call_mcp_tool";
const MAX_PROJECT_WALK_DEPTH = 16;
const IS_CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function isPlainObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parsePermissionRule(raw: unknown, source: PermissionRuleSource = "global"): PermissionRule | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  const match = RULE_RE.exec(trimmed);
  if (!match) return undefined;
  const action = match[1];
  const target = match[2].trim();
  if (!target) return undefined;

  if (action === "mcp") {
    if (target === "*") return { action: "mcp", server: "*", tool: "*", source };
    const slash = target.indexOf("/");
    if (slash <= 0 || slash === target.length - 1) return undefined;
    const server = target.slice(0, slash).trim();
    const tool = target.slice(slash + 1).trim();
    if (!server || !tool) return undefined;
    return { action: "mcp", server, tool, source };
  }

  if (action === "command") {
    if (target === "*") return { action: "command", wildcard: true, source };
    if (target.startsWith("regex:")) {
      const pattern = target.slice("regex:".length);
      if (!pattern) return undefined;
      try {
        return { action: "command", regex: new RegExp(`^(?:${pattern})$`), source };
      } catch {
        return undefined;
      }
    }
    return { action: "command", prefix: target, source };
  }

  if (action === "read_file" || action === "write_file") {
    if (target === "*") return { action, wildcard: true, source };
    return { action, path: canonicalizePath(target), source };
  }

  if (action === "read_url") {
    if (target === "*") return { action: "read_url", wildcard: true, source };
    return { action: "read_url", domain: target.toLowerCase().replace(/^\.+/, ""), source };
  }

  return undefined;
}

export function parseSettingsPermissions(json: unknown, source: PermissionRuleSource = "global"): ParsedPermissionRules {
  const empty: ParsedPermissionRules = { allow: [], ask: [], deny: [] };
  if (!isPlainObject(json) || !isPlainObject(json.permissions)) return empty;
  const parseList = (list: unknown): PermissionRule[] =>
    Array.isArray(list) ? list.map(r => parsePermissionRule(r, source)).filter((r): r is PermissionRule => r !== undefined) : [];
  return {
    allow: parseList(json.permissions.allow),
    ask: parseList(json.permissions.ask),
    deny: parseList(json.permissions.deny),
  };
}

function canonicalizePath(targetPath: string, baseDir?: string): string {
  const resolved = baseDir && !isAbsolute(targetPath) ? resolve(baseDir, targetPath) : resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    // Target may not exist yet (e.g. new file write): canonicalize nearest existing ancestor.
    let current = resolved;
    const suffix: string[] = [];
    for (let i = 0; i < 32; i++) {
      const parent = dirname(current);
      if (parent === current) break;
      suffix.unshift(basename(current));
      current = parent;
      try {
        return join(realpathSync(current), ...suffix);
      } catch {
        // continue walking up
      }
    }
    return resolved;
  }
}

function normalizePathForCompare(p: string): string {
  const clean = p.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return IS_CASE_INSENSITIVE_FS ? clean.toLowerCase() : clean;
}

function isInsideOrEqualPath(candidate: string, root: string): boolean {
  const c = normalizePathForCompare(candidate);
  const r = normalizePathForCompare(root);
  if (r === "/") return c.startsWith("/");
  return c === r || c.startsWith(`${r}/`);
}

function isStrictlyInsidePath(candidate: string, root: string): boolean {
  const c = normalizePathForCompare(candidate);
  const r = normalizePathForCompare(root);
  if (r === "/") return c.startsWith("/") && c.length > 1;
  return c.startsWith(`${r}/`);
}

/**
 * Only loads per-project `.agents/settings.json` inside an actual git repository
 * (so non-git parent directories like `/home/user/code` never leak rules into child repos).
 */
function findProjectSettingsPaths(cwd: string): string[] {
  const candidates: string[] = [];
  let dir = canonicalizePath(cwd);
  let foundGitRoot = false;
  for (let depth = 0; depth < MAX_PROJECT_WALK_DEPTH; depth++) {
    const candidate = join(dir, ".agents", "settings.json");
    if (existsSync(candidate)) candidates.push(candidate);
    if (existsSync(join(dir, ".git"))) {
      foundGitRoot = true;
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return foundGitRoot ? candidates : [];
}

/**
 * Never auto-approve writes to permission config files themselves (prevents self-escalation).
 */
function isProtectedSettingsPath(targetPath: string, appDataDir?: string): boolean {
  const norm = normalizePathForCompare(canonicalizePath(targetPath));
  if (
    norm.endsWith("/.agents/settings.json") ||
    norm.endsWith("/.claude/settings.json") ||
    norm.endsWith("/.claude/settings.local.json") ||
    norm.endsWith("/remembered-grants.json")
  ) {
    return true;
  }
  if (appDataDir) {
    const globalNorm = normalizePathForCompare(canonicalizePath(join(appDataDir, "settings.json")));
    if (norm === globalNorm) return true;
  }
  return false;
}

function filterProjectAllowRules(allowRules: PermissionRule[], projectFile: string): PermissionRule[] {
  // Defense against untrusted repos: project .agents/settings.json may never grant
  // global wildcards (command(*), mcp(*), read_file(*), write_file(*), read_url(*)).
  const repoRoot = normalizePathForCompare(canonicalizePath(dirname(dirname(projectFile))));
  return allowRules.filter(rule => {
    if (rule.action === "command") return !rule.wildcard;
    if (rule.action === "mcp") return rule.server !== "*";
    if (rule.action === "read_url") return !rule.wildcard;
    if (rule.action === "read_file" || rule.action === "write_file") {
      if (rule.wildcard || !rule.path) return false;
      const p = normalizePathForCompare(rule.path);
      return p === repoRoot || p.startsWith(`${repoRoot}/`);
    }
    return true;
  });
}

export interface SettingsPermissionsLoader {
  load(cwd?: string, activeQwen?: boolean): ParsedPermissionRules;
  readonly appDataDir: string | undefined;
}

const MAX_SETTINGS_BYTES = 4 * 1024 * 1024;

export function createSettingsPermissionsLoader(appDataDir: string | undefined): SettingsPermissionsLoader {
  const globalPath = appDataDir ? join(appDataDir, "settings.json") : undefined;
  const cache = new Map<string, { key: string; rules: ParsedPermissionRules }>();

  const loadFile = (filePath: string, source: PermissionRuleSource): ParsedPermissionRules | undefined => {
    try {
      const stat = statSync(filePath);
      const key = `${source}:${stat.mtimeMs}:${stat.size}:${stat.ino}`;
      const cached = cache.get(filePath);
      if (cached && cached.key === key) return cached.rules;
      // Follow symlinks: dotfile-managed settings must keep their deny rules.
      const read = readBoundedRegularFile(filePath, MAX_SETTINGS_BYTES, { followSymlinks: true });
      if (!read.ok) throw new Error(read.reason);
      const parsed = JSON.parse(read.content);
      const rules = parseSettingsPermissions(parsed, source);
      cache.set(filePath, { key, rules });
      return rules;
    } catch {
      cache.delete(filePath);
      return undefined;
    }
  };

  return {
    appDataDir,
    load(cwd?: string, activeQwen?: boolean): ParsedPermissionRules {
      const merged: ParsedPermissionRules = { allow: [], ask: [], deny: [] };
      if (globalPath) {
        const globalRules = loadFile(globalPath, "global");
        if (globalRules) {
          merged.allow.push(...globalRules.allow);
          merged.ask.push(...globalRules.ask);
          merged.deny.push(...globalRules.deny);
        }
      }
      if (typeof cwd === "string" && cwd.trim()) {
        for (const projectFile of findProjectSettingsPaths(cwd.trim())) {
          if (projectFile === globalPath) continue;
          const rules = loadFile(projectFile, "project");
          if (!rules) continue;
          // An untrusted checkout may restrict the host but may not grant new
          // commands, network or MCP access in active policy mode.
          const local = filterProjectAllowRules(rules.allow, projectFile);
          merged.allow.push(...(activeQwen ? local.filter(r => r.action === "read_file" || r.action === "write_file") : local));
          merged.ask.push(...rules.ask);
          merged.deny.push(...rules.deny);
        }
      }
      return merged;
    },
  };
}

function serverNames(mcpServers: unknown): string[] {
  if (!Array.isArray(mcpServers)) return [];
  return mcpServers.flatMap(server => (server && typeof server.name === "string" ? [server.name] : []));
}

export function extractMcpTarget(toolCall: Json): { kind: "lazy"; server: string; tool: string } | { kind: "eager"; name: string } | undefined {
  const { name, rawInput, args } = toolCall;
  if (typeof name === "string" && name.startsWith("mcp_") && name.length > 4) {
    return { kind: "eager", name };
  }
  const isLazy = name === LAZY_MCP_TOOL || (name === undefined && isPlainObject(rawInput) && typeof rawInput.ServerName === "string");
  if (!isLazy || !isPlainObject(rawInput)) return undefined;
  const server = typeof rawInput.ServerName === "string" ? rawInput.ServerName.trim() : "";
  const tool = typeof rawInput.ToolName === "string" ? rawInput.ToolName.trim() : "";
  if (!server || !tool) return undefined;
  if (args !== undefined) {
    if (!isPlainObject(args) || args.ServerName !== rawInput.ServerName || args.ToolName !== rawInput.ToolName) {
      return undefined;
    }
  }
  return { kind: "lazy", server, tool };
}

/**
 * Returns a privacy-safe `server/tool` label for audit logs (never arguments or chat contents).
 */
export function extractMcpToolLabel(toolCall: Json): string | undefined {
  const target = extractMcpTarget(toolCall);
  if (!target) return undefined;
  const raw = target.kind === "lazy" ? `${target.server}/${target.tool}` : target.name;
  return /^[A-Za-z0-9._:/-]{1,64}$/.test(raw) ? raw : undefined;
}

function matchesMcpRule(
  rule: PermissionRule,
  target: { kind: "lazy"; server: string; tool: string } | { kind: "eager"; name: string },
  sessionMcpServers?: unknown,
): boolean {
  if (rule.action !== "mcp") return false;
  if (rule.server === "*") {
    if (rule.tool === "*") return true;
    if (target.kind === "lazy") return target.tool === rule.tool;
    return target.name.endsWith(`_${rule.tool}`);
  }
  if (target.kind === "lazy") {
    return target.server === rule.server && (rule.tool === "*" || target.tool === rule.tool);
  }
  // Eager tool name: refuse if another session server shares the `${rule.server}_` prefix.
  const names = serverNames(sessionMcpServers);
  if (names.some(s => s !== rule.server && s.startsWith(`${rule.server}_`))) {
    return false;
  }
  if (rule.tool === "*") {
    const singlePrefix = `mcp_${rule.server}_`;
    const doublePrefix = `mcp__${rule.server}__`;
    return (
      (target.name.startsWith(singlePrefix) && target.name.length > singlePrefix.length) ||
      (target.name.startsWith(doublePrefix) && target.name.length > doublePrefix.length)
    );
  }
  return (
    target.name === `mcp_${rule.server}_${rule.tool}` ||
    target.name === `mcp__${rule.server}__${rule.tool}`
  );
}

// =============================================================================
// Semantic MCP Capability Classifier (for wildcard `mcp(server/*)` rules)
// =============================================================================
// Wildcards cover routine read/inspect/search/local-media-ingest/draft-only tools.
// Outbound communication (Ban 1), secret-manager reads/writes (Ban 2), destructive/admin
// mutations (Ban 3), and unknown tool verbs NEVER inherit trust from a wildcard.
const SECRET_MANAGER_SERVER_RE = /(?:1password|password|secret|vault|keychain)/i;
const SECRET_MANAGER_SAFE_TOOLS = new Set(["list_environments", "list_local_env_files", "get_environment"]);

const BLOCKED_MCP_VERB_RE = /^(?:send|reply|forward|post|publish|broadcast|invite|join|subscribe|vote|press|add_contact|import_contact|export_contact|export_chat|create_group|create_channel|upgrade_group|create_poll|delete|remove|clear|destroy|drop|purge|wipe|ban|unban|block|unblock|kick|leave|promote|demote|edit|update|set|toggle|enable|disable|mute|unmute|archive|unarchive|pin|unpin|reorder|create|invalidate|upload|prepare_upload|request_sync|append|authenticate|transfer|pay|charge)(?:_|$)/i;
const SAFE_MCP_VERB_PREFIX_RE = /^(?:get|list|search|lookup|resolve|find|inspect|open|preview|read|fetch|compute|check|is|transcribe)_/i;
const SAFE_MCP_EXACT_TOOLS = new Set([
  "recall",
  "reflect",
  "download_media",
  "save_draft",
  "pairing_status",
  "incoming_feed_status",
  "export_unread_messages",
]);

export function isSafeWildcardMcpTool(server: string, tool: string): boolean {
  const normServer = server.trim().toLowerCase();
  const normTool = tool.trim().toLowerCase();
  if (!normServer || !normTool) return false;
  if (SECRET_MANAGER_SERVER_RE.test(normServer)) {
    return SECRET_MANAGER_SAFE_TOOLS.has(normTool);
  }
  if (BLOCKED_MCP_VERB_RE.test(normTool)) return false;
  return SAFE_MCP_VERB_PREFIX_RE.test(normTool) || SAFE_MCP_EXACT_TOOLS.has(normTool);
}

function extractEagerToolName(server: string, eagerName: string): string | undefined {
  const singlePrefix = `mcp_${server}_`;
  const doublePrefix = `mcp__${server}__`;
  if (eagerName.startsWith(doublePrefix) && eagerName.length > doublePrefix.length) {
    return eagerName.slice(doublePrefix.length);
  }
  if (eagerName.startsWith(singlePrefix) && eagerName.length > singlePrefix.length) {
    return eagerName.slice(singlePrefix.length);
  }
  return undefined;
}

function readMcpMatch(rule: PermissionRule, target: NonNullable<ReturnType<typeof extractMcpTarget>>, servers: unknown): boolean {
  if (rule.action !== "mcp" || rule.server === "*" || !matchesMcpRule(rule, target, servers)) return false;
  // Exact global tool rule (e.g. `mcp(custom/explicit_tool)`) is explicitly trusted.
  if (rule.tool !== "*") return rule.source !== "project";
  if (target.kind === "lazy") return isSafeWildcardMcpTool(target.server, target.tool);
  const eagerTool = extractEagerToolName(rule.server, target.name);
  return eagerTool ? isSafeWildcardMcpTool(rule.server, eagerTool) : false;
}

// =============================================================================
// Legacy Shell Helpers (kept for v1 fallback when activeQwen is disabled)
// =============================================================================
function matchesSegmentForAllow(rule: PermissionRule, segment: string): boolean {
  if (rule.action !== "command") return false;
  const parsed = parseShellCommand(segment);
  if (!parsed.ok || parsed.segments.length !== 1) return false;
  const seg = parsed.segments[0];
  if (seg.hasUnsafeExpansion || seg.hasUnsafeMeta || seg.hasUnsafeEnv) return false;
  if (rule.wildcard) return true;
  const candidate = stripLeadingEnvAssignments(segment);
  if (rule.regex) return rule.regex.test(segment) || (candidate !== segment && rule.regex.test(candidate));
  if (!rule.prefix) return false;
  const checkPrefix = (s: string) => s === rule.prefix || s.startsWith(`${rule.prefix} `) || s.startsWith(`${rule.prefix}\t`);
  return checkPrefix(segment) || (candidate !== segment && checkPrefix(candidate));
}

function matchesSegmentForBlock(rule: PermissionRule, segment: string): boolean {
  if (rule.action !== "command") return false;
  if (rule.wildcard) return true;
  const candidate = stripLeadingEnvAssignments(segment);
  if (rule.regex) return rule.regex.test(segment) || (candidate !== segment && rule.regex.test(candidate));
  if (!rule.prefix) return false;
  const checkPrefix = (s: string) => s === rule.prefix || s.startsWith(`${rule.prefix} `) || s.startsWith(`${rule.prefix}\t`);
  return checkPrefix(segment) || (candidate !== segment && checkPrefix(candidate));
}

const SAFE_READONLY_COMMANDS = new Set([
  "ls",
  "grep",
  "rg",
  "fd",
  "jq",
  "head",
  "tail",
  "wc",
  "cat",
  "echo",
  "pwd",
  "which",
  "stat",
  "file",
  "test",
  "[",
  "true",
  "false",
  "sleep",
  "sort",
  "uniq",
  "cut",
  "tr",
  "basename",
  "dirname",
  "date",
]);
export const SENSITIVE_ARG_RE = /(?:^|[\s/'"])(?:\.ssh|\.aws|\.gnupg|\.kube|\.netrc|\.npmrc|\.env(?:\.[^/\s'"]*)?|id_rsa|id_ed25519|telegram\.env|settings\.json|settings\.local\.json|mcp_config\.json|hosts\.yml|login data|keychain|secrets|keys|passwd)(?:$|[\s/'":])/i;
const SENSITIVE_PROSE_PATH_RE = /(?:~\/\.|\/\.ssh\b|\/\.aws\b|\/\.gnupg\b|\/etc\/(?:passwd|shadow|sudoers)\b|telegram\.env\b|id_rsa\b|id_ed25519\b|\.bb\/(?:bb\.db|auth-secret|local-access-token|thread-token-key|agents))/i;
const FD_EXEC_FLAG_RE = /(?:^|\s)(?:-[a-zA-Z]*[xX]|--exec(?:-batch)?)(?:\s|=|$)/;
const RG_PRE_FLAG_RE = /(?:^|\s)--pre(?:-glob)?(?:\s|=|$)/;
const READONLY_DANGEROUS_FLAGS = new Set([
  "-o", "--output", "--pre", "--pre-glob", "--exec", "--exec-batch",
  "--files0-from", "--rawfile", "--slurpfile", "--argfile", "-f", "--from-file",
]);

function isSafeReadonlySedSegment(candidate: string): boolean {
  // Strictly allow only read-only line-range printing: `sed -n '<range>p' <file>` (no w/W/e/-f/-i).
  const match = /^sed\s+-n\s+(?:'([^']+)'|"([^"]+)"|(\S+))\s+([^-\s]\S*)$/.exec(candidate.trim());
  if (!match) return false;
  const expr = match[1] ?? match[2] ?? match[3] ?? "";
  if (!/^[0-9$,; ]+p$/.test(expr)) return false;
  return !SENSITIVE_ARG_RE.test(candidate);
}

function isSafeBuiltinReadonlySegment(segment: string, rules?: ParsedPermissionRules, cwd?: string): boolean {
  const parsed = parseShellCommand(segment);
  if (!parsed.ok || parsed.segments.length !== 1) return false;
  const seg = parsed.segments[0];
  if (seg.hasUnsafeExpansion || seg.hasUnsafeMeta || seg.hasUnsafeEnv) return false;

  const candidate = stripLeadingEnvAssignments(segment);
  // Check args structurally: allow pattern arg of rg/grep/echo to contain prose words
  const isSearchCmd = seg.executable === "rg" || seg.executable === "grep";
  const isEcho = seg.executable === "echo";
  let seenPattern = false;

  for (let idx = 0; idx < seg.args.length; idx++) {
    const tok = seg.args[idx];
    const v = tok.value;
    if (v.startsWith("-")) {
      const flagBase = v.split("=")[0];
      if (READONLY_DANGEROUS_FLAGS.has(flagBase)) return false;
      if (seg.executable === "fd" && /^-[a-zA-Z]*[xX]/.test(v)) return false;
      if (isSearchCmd && (v === "-e" || v === "--regexp" || v === "-g" || v === "--glob" || v === "-A" || v === "-B" || v === "-C" || v === "-m")) {
        idx++;
        if (v === "-e" || v === "--regexp") seenPattern = true;
      }
      continue;
    }
    if (isEcho) {
      if (SENSITIVE_PROSE_PATH_RE.test(v)) return false;
      continue;
    }
    if (isSearchCmd && !seenPattern) {
      seenPattern = true;
      continue;
    }
    if (SENSITIVE_ARG_RE.test(v)) return false;
    if (rules && (rules.deny.length > 0 || rules.ask.length > 0) && (v.includes("/") || v.startsWith("."))) {
      if (rules.deny.some(r => matchesPathRule(r, "read_file", v, cwd, false))) return false;
      if (rules.ask.some(r => matchesPathRule(r, "read_file", v, cwd, false))) return false;
    }
  }

  if (isSafeReadonlySedSegment(candidate)) return true;
  if (!SAFE_READONLY_COMMANDS.has(seg.executable)) return false;
  if (seg.executable === "fd" && FD_EXEC_FLAG_RE.test(candidate)) return false;
  if (seg.executable === "rg" && RG_PRE_FLAG_RE.test(candidate)) return false;
  return true;
}

function isSafeCdSegment(segment: string, rules: PermissionRule[], cwd?: string, globalOnly = false): boolean {
  const parsed = parseShellCommand(segment);
  if (!parsed.ok || parsed.segments.length !== 1) return false;
  const seg = parsed.segments[0];
  if (seg.hasUnsafeExpansion || seg.hasUnsafeMeta || seg.hasUnsafeEnv) return false;
  if (seg.executable !== "cd" || seg.args.length !== 1) return false;
  const target = seg.args[0].value;
  if (!target || target === "-" || hasPathTraversal(target)) return false;
  if (cwd) {
    const resolvedTarget = canonicalizePath(target, cwd);
    const resolvedCwd = canonicalizePath(cwd);
    if (isInsideOrEqualPath(resolvedTarget, resolvedCwd)) return true;
  }
  return rules.some(r => (!globalOnly || r.source !== "project") && matchesPathRule(r, "read_file", target, cwd, true));
}

function hasPathTraversal(p: string): boolean {
  return /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p);
}

// =============================================================================
// Policy v3: Structural Safe Command Evaluation & Trusted Workspace Verification
// =============================================================================

const SECRET_FILE = /(?:^|\/)(?:\.ssh|\.aws|\.gnupg|\.kube|\.secrets|secrets|keys|\.npmrc|\.netrc|\.env(?:\.[^/]+)?|telegram\.env|id_rsa|id_ed25519|login data|models-store\.json|auth\.json|mcp_config\.json|[^/]+\.(?:pem|p12|pfx|key))(?:\/|$)|^\/etc\/(?:passwd|shadow|sudoers)$/i;
const POLICY_FILE = /(?:^|\/)(?:\.pi\/agent\/(?:extensions|settings\.json|auth\.json)|\.codex\/(?:config\.toml|rules)|\.gemini\/antigravity-cli\/settings\.json|\.bb\/(?:agents|bb\.db|plugin-data|plugins)|remembered-grants\.json|\.git\/(?:hooks|config)|Library\/Launch(?:Agents|Daemons)|\.zshrc|\.zshenv|\.zlogin|\.bashrc|\.zprofile|\.bash_profile|\.profile|\.gitconfig|(?:pi-)?permission-gate\.ts|settings-permissions\.ts|acp-proxy\.ts|task-consent\.ts|shell-command\.ts|remembered-grants\.ts)(?:\/|$)/i;

const PERSONAL_WORKSPACE_RE = /\/\.bb\/plugins\/environment-personal-workspace\/host-data\/workspaces\/(thr_[\w-]+)$/;

/**
 * Strips the current thread's own BB Personal Workspace and own thread-storage prefix so
 * legitimate working files inside this thread are not flagged as `.bb/plugins` or sibling threads.
 */
export function localWorkspacePath(text: string, cwd?: string, threadId?: string): string {
  let scoped = text;
  if (cwd && PERSONAL_WORKSPACE_RE.test(cwd)) {
    scoped = scoped.replaceAll(cwd + "/", "./");
  }
  if (threadId && /^thr_[\w-]+$/.test(threadId)) {
    scoped = scoped.replaceAll(".bb/thread-storage/" + threadId + "/", "./");
    scoped = scoped.replaceAll(".bb/plugins/environment-personal-workspace/host-data/workspaces/" + threadId + "/", "./");
  }
  return scoped;
}

export function protectedFileReason(file: string, write: boolean, threadId?: string, cwd?: string): string | undefined {
  const path = file.replace(/\\/g, "/");
  if (SECRET_FILE.test(path) || /\/\.bb\/(?:auth-secret|local-access-token|thread-token-key|access-signing-key|bb\.db(?:-wal|-shm)?|agents\/[^/]+\/(?:tasks|exchanges)\.json)$/i.test(path)) return "sensitive_path";
  if (write && POLICY_FILE.test(localWorkspacePath(path, cwd, threadId))) return "protected_config";
  const storage = /\/\.bb\/thread-storage(?:\/([^/]+))?(?:\/|$)/i.exec(path);
  if (storage && (!threadId || storage[1] !== threadId)) return "other_thread";
  return undefined;
}

function isGlobalWritableWorkspace(dir: string, rules: ParsedPermissionRules): boolean {
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return false;
  }
  return rules.allow.some(
    r => r.source !== "project" && r.action === "write_file" && !r.wildcard && matchesPathRule(r, "write_file", realDir, realDir, true),
  );
}

function isGlobalReadableWorkspace(dir: string, rules: ParsedPermissionRules): boolean {
  let realDir: string;
  try {
    realDir = realpathSync(dir);
  } catch {
    return false;
  }
  return rules.allow.some(
    r =>
      r.source !== "project" &&
      (r.action === "read_file" || r.action === "write_file") &&
      !r.wildcard &&
      matchesPathRule(r, "read_file", realDir, realDir, true),
  );
}

function isOwnPersonalWorkspace(dir: string | undefined, threadId?: string): boolean {
  if (!dir) return false;
  const m = PERSONAL_WORKSPACE_RE.exec(dir.replace(/\\/g, "/"));
  if (!m) return false;
  return !threadId || m[1] === threadId;
}

function hasGlobalCommandRule(rules: ParsedPermissionRules, prefixes: string[]): boolean {
  return rules.allow.some(
    r => r.source !== "project" && r.action === "command" && !r.wildcard && r.prefix !== undefined && prefixes.includes(r.prefix),
  );
}

// =============================================================================
// Structural Workspace Script Runner (replaces fragile TRUSTED_SCRIPT_SEGMENT_RE)
// =============================================================================
const UV_SAFE_VALUE_FLAGS = new Set(["--python", "-p", "--extra", "--group", "--only-group", "--directory", "--project"]);
const UV_SAFE_BOOL_FLAGS = new Set(["--frozen", "--offline", "--no-sync", "--quiet", "-q", "--no-dev", "--no-editable", "--no-project", "--isolated", "--locked"]);
const UV_BLOCKED_FLAGS = new Set(["--with", "--with-editable", "--with-requirements", "--from", "--index-url", "--extra-index-url", "--find-links", "--default-index"]);
const PYTHON_EXE_RE = /^python(?:3(?:\.\d+)?)?$/;
const PYTHON_SAFE_BOOL_FLAGS = new Set(["-u", "-B", "-s", "-S", "-E", "-I", "-O", "-OO"]);
const PYTHON_BLOCKED_FLAGS = new Set(["-c", "-m", "-"]);
const TRUSTED_SCRIPT_REL_RE = /^(?:\.\/)?(?:scripts|skills\/[A-Za-z0-9._-]+\/scripts)\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+\.py$/;
const BLOCKED_SCRIPT_NAME_RE = /^(?:send|publish|delete|remove|drop|wipe|destroy|transfer|pay|release)(?:[_.-]|$)/i;
const PROSE_VALUE_FLAGS = new Set(["--note", "--title", "--summary", "--message", "-m"]);

function argsContainSensitiveRef(args: ParsedShellSegment["args"], cwd?: string, threadId?: string): boolean {
  for (let i = 0; i < args.length; i++) {
    const val = args[i].value;
    const prev = i > 0 ? args[i - 1].value : "";
    const scoped = localWorkspacePath(val, cwd, threadId);
    if (PROSE_VALUE_FLAGS.has(prev) && args[i].quoted !== "none") {
      if (SENSITIVE_PROSE_PATH_RE.test(scoped)) return true;
      continue;
    }
    if (SENSITIVE_ARG_RE.test(scoped)) return true;
    if ((scoped.includes("/") || scoped.startsWith(".")) && protectedFileReason(scoped, false, threadId, cwd)) {
      return true;
    }
  }
  return false;
}

interface ParsedUvScriptInvocation {
  effectiveDir: string;
  relScript: string;
  scriptArgs: ParsedShellSegment["args"];
}

function parseUvWorkspaceScriptSegment(seg: ParsedShellSegment, baseCwd: string): ParsedUvScriptInvocation | undefined {
  if (seg.executable !== "uv" || seg.args[0]?.value !== "run") return undefined;
  let effectiveDir = baseCwd;
  let i = 1;

  // Walk optional safe `uv run` flags
  while (i < seg.args.length) {
    const tok = seg.args[i].value;
    if (tok === "--") {
      i++;
      break;
    }
    if (!tok.startsWith("-")) break;
    const [flag, inlineVal] = tok.includes("=") ? [tok.slice(0, tok.indexOf("=")), tok.slice(tok.indexOf("=") + 1)] : [tok, undefined];
    if (UV_BLOCKED_FLAGS.has(flag)) return undefined;
    if (UV_SAFE_BOOL_FLAGS.has(flag)) {
      i++;
      continue;
    }
    if (UV_SAFE_VALUE_FLAGS.has(flag)) {
      const val = inlineVal ?? seg.args[i + 1]?.value;
      if (!val || val.startsWith("-")) return undefined;
      if (flag === "--python" || flag === "-p") {
        // Strict version specifier only (never an arbitrary executable path)
        if (!/^\d+(?:\.\d+){0,2}$/.test(val)) return undefined;
      }
      if (flag === "--directory" || flag === "--project") {
        if (hasPathTraversal(val)) return undefined;
        effectiveDir = isAbsolute(val) ? resolve(val) : resolve(baseCwd, val);
      }
      i += inlineVal !== undefined ? 1 : 2;
      continue;
    }
    // Unknown uv flag -> fail closed to Qwen4
    return undefined;
  }

  if (i >= seg.args.length) return undefined;

  // Optional `python` / `python3` / `python3.x` token + safe python flags
  if (PYTHON_EXE_RE.test(seg.args[i].value)) {
    i++;
    while (i < seg.args.length) {
      const tok = seg.args[i].value;
      if (PYTHON_BLOCKED_FLAGS.has(tok) || tok.startsWith("-c") || tok.startsWith("-m")) return undefined;
      if (PYTHON_SAFE_BOOL_FLAGS.has(tok)) {
        i++;
        continue;
      }
      if (tok.startsWith("-")) return undefined;
      break;
    }
  }

  if (i >= seg.args.length) return undefined;
  const relScript = seg.args[i].value;
  if (!TRUSTED_SCRIPT_REL_RE.test(relScript) || hasPathTraversal(relScript)) return undefined;
  return { effectiveDir, relScript, scriptArgs: seg.args.slice(i + 1) };
}

/**
 * Structurally allows routine repo-local Python scripts invoked via `uv run`
 * (with optional safe uv flags and optional `python` / `python3` token, targeting
 * `scripts/.../*.py` or `skills/<name>/scripts/.../*.py`) strictly inside a workspace
 * explicitly allowed by a global `write_file(...)` rule and global `command(uv)`.
 * Rejects symlink escapes, inline code (`-c`/`-m`/`-`), package injection (`--with`/`--from`),
 * unsafe shell metacharacters/expansions, sensitive args, and send/publish/delete/release scripts.
 */
export interface ScriptTrustContext {
  sessionStartedAtMs?: number;
  sessionModifiedPaths?: ReadonlySet<string>;
  rememberedGrants?: RememberedGrantsStore;
}

const SESSION_SCRIPT_MTIME_GRACE_MS = 5;

function isUnapprovedSessionModifiedScript(
  realTarget: string,
  st: { mtimeMs: number; birthtimeMs: number },
  scriptTrust?: ScriptTrustContext,
): boolean {
  if (!scriptTrust) return false;
  const modifiedByTool = scriptTrust.sessionModifiedPaths?.has(realTarget) === true;
  const modifiedAfterStart =
    scriptTrust.sessionStartedAtMs !== undefined &&
    Number.isFinite(scriptTrust.sessionStartedAtMs) &&
    (st.mtimeMs > scriptTrust.sessionStartedAtMs + SESSION_SCRIPT_MTIME_GRACE_MS ||
      st.birthtimeMs > scriptTrust.sessionStartedAtMs + SESSION_SCRIPT_MTIME_GRACE_MS);
  if (!modifiedByTool && !modifiedAfterStart) return false;
  if (scriptTrust.rememberedGrants) {
    const sha256 = hashScriptFile(realTarget);
    if (sha256 && scriptTrust.rememberedGrants.hasScriptHash(sha256)) return false;
  }
  return true;
}

export function isTrustedWorkspaceScriptCommand(
  command: string,
  rules: ParsedPermissionRules,
  cwd?: string,
  threadId?: string,
  scriptTrust?: ScriptTrustContext,
): boolean {
  if (!cwd) return false;
  if (!hasGlobalCommandRule(rules, ["uv"])) return false;
  const parsed = parseShellCommand(command);
  if (!parsed.ok || parsed.hasInterpreterHeredoc || parsed.segments.length === 0) return false;

  let effectiveCwd: string;
  try {
    effectiveCwd = realpathSync(cwd);
  } catch {
    return false;
  }

  let sawScript = false;
  if (hasUncertainCwd(parsed.segments, cwd)) return false;
  for (const seg of parsed.segments) {
    if (seg.hasUnsafeExpansion || seg.hasUnsafeMeta || seg.hasUnsafeEnv) return false;
    // Allow leading `cd <trusted-dir>` inside the chain
    if (seg.executable === "cd" && seg.args.length === 1 && !hasPathTraversal(seg.args[0].value)) {
      const nextDir = canonicalizePath(seg.args[0].value, effectiveCwd);
      if (!isGlobalWritableWorkspace(nextDir, rules)) return false;
      try {
        effectiveCwd = realpathSync(nextDir);
      } catch {
        return false;
      }
      continue;
    }
    const inv = parseUvWorkspaceScriptSegment(seg, effectiveCwd);
    if (!inv) return false;
    if (!isGlobalWritableWorkspace(inv.effectiveDir, rules)) return false;
    if (argsContainSensitiveRef(inv.scriptArgs, inv.effectiveDir, threadId)) return false;
    const base = basename(inv.relScript);
    if (BLOCKED_SCRIPT_NAME_RE.test(base)) return false;
    try {
      const realDir = realpathSync(inv.effectiveDir);
      const target = join(realDir, inv.relScript);
      const lst = lstatSync(target);
      if (lst.isSymbolicLink()) return false;
      const realTarget = realpathSync(target);
      if (!isStrictlyInsidePath(realTarget, realDir)) return false;
      const st = statSync(realTarget);
      if (!st.isFile()) return false;
      if (isUnapprovedSessionModifiedScript(realTarget, st, scriptTrust)) return false;
      sawScript = true;
    } catch {
      return false;
    }
  }
  return sawScript;
}

// =============================================================================
// Structural Safe Fast-Allow Profiles (Policy v3 Layer 4)
// =============================================================================
const GIT_DANGEROUS_CONFIG_KEYS = [
  "core.sshcommand",
  "core.fsmonitor",
  "core.hookspath",
  "core.pager",
  "diff.external",
  "credential.",
  "filter.",
  "alias.",
  "protocol.",
];
const GIT_READONLY_SUBCMDS = new Set(["status", "diff", "log", "show", "rev-parse", "ls-files", "fetch"]);
const GIT_BRANCH_MUTATING_FLAGS = new Set(["-d", "-D", "-m", "-M", "-c", "-C", "-f", "--delete", "--move", "--copy", "--force", "--set-upstream-to", "--unset-upstream", "--edit-description"]);
const GIT_BRANCH_READ_FLAGS = new Set(["-a", "--all", "-r", "--remotes", "-l", "--list", "-v", "-vv", "--verbose", "--show-current", "--merged", "--no-merged", "--contains", "--no-contains", "--format", "--sort"]);
const SAFE_DEV_SCRIPTS = new Set(["test", "check", "lint", "typecheck", "build", "format:check", "check:release"]);

function isSafeBodyOrInputFile(
  rawPath: string,
  cwd: string | undefined,
  threadId: string | undefined,
  appDataDir: string | undefined,
  allowTmpAndScratch: boolean,
): boolean {
  if (!rawPath || hasPathTraversal(rawPath)) return false;
  const abs = isAbsolute(rawPath) ? resolve(rawPath) : cwd ? resolve(cwd, rawPath) : undefined;
  if (!abs) return false;
  let lst;
  try {
    lst = lstatSync(abs);
  } catch {
    return false;
  }
  // Never follow a symlinked body file
  if (lst.isSymbolicLink() || !lst.isFile()) return false;
  let realFile: string;
  try {
    realFile = realpathSync(abs);
  } catch {
    return false;
  }
  if (protectedFileReason(realFile, false, threadId, cwd)) return false;
  if (SENSITIVE_ARG_RE.test(localWorkspacePath(realFile, cwd, threadId))) return false;

  const allowedRoots: string[] = [];
  if (cwd) {
    try { allowedRoots.push(realpathSync(cwd)); } catch { /* ignore */ }
  }
  if (allowTmpAndScratch) {
    try { allowedRoots.push(realpathSync(tmpdir())); } catch { /* ignore */ }
    try { allowedRoots.push(realpathSync("/tmp")); } catch { /* ignore */ }
    if (threadId && /^thr_[\w-]+$/.test(threadId)) {
      const storage = join(homedir(), ".bb", "thread-storage", threadId);
      try { allowedRoots.push(realpathSync(storage)); } catch { /* ignore */ }
    }
    const brainRoot = appDataDir ? join(appDataDir, "brain") : join(homedir(), ".gemini", "antigravity-cli", "brain");
    try {
      const realBrain = realpathSync(brainRoot);
      // Strictly inside `<brain>/<uuid>/scratch/...`
      const normBrain = normalizePathForCompare(realBrain);
      const normFile = normalizePathForCompare(realFile);
      if (normFile.startsWith(`${normBrain}/`)) {
        const rest = normFile.slice(normBrain.length + 1);
        if (/^[0-9a-f-]{8,64}\/scratch\/.+/.test(rest)) return true;
      }
    } catch { /* ignore */ }
  }

  return allowedRoots.some(root => isStrictlyInsidePath(realFile, root));
}

function isSafeBbSegment(
  seg: ParsedShellSegment,
  rules: ParsedPermissionRules,
  ctx: { cwd?: string; threadId?: string; appDataDir?: string },
): boolean {
  if (seg.executable !== "bb") return false;
  const sub = seg.args[0]?.value;
  const sub2 = seg.args[1]?.value;
  if (!sub) return false;

  const hasBbAllow = hasGlobalCommandRule(rules, ["bb", `bb ${sub}`, ...(sub2 ? [`bb ${sub} ${sub2}`] : [])]);
  // Read-only BB commands work even without command(bb) only for basic status/show/list;
  // mutating/workflow BB commands require global `command(bb)` rule.
  if (sub === "status" || sub === "doctor" || sub === "guide") {
    return seg.args.length <= 3;
  }
  if (sub === "tasks") {
    if (sub2 === "list" || sub2 === "show") {
      return !argsContainSensitiveRef(seg.args.slice(2), ctx.cwd, ctx.threadId);
    }
    if (!hasBbAllow) return false;
    if (sub2 === "update" || sub2 === "create") {
      return !argsContainSensitiveRef(seg.args.slice(2), ctx.cwd, ctx.threadId);
    }
    if (sub2 === "comment") {
      // `bb tasks comment KEY --body <text>` or `--body-file <safe-file>`
      const key = seg.args[2]?.value;
      if (!key || !/^[A-Za-z]+-\d+$/.test(key)) return false;
      for (let i = 3; i < seg.args.length; i++) {
        const a = seg.args[i].value;
        if (a === "--body-file") {
          const fp = seg.args[i + 1]?.value;
          if (!fp) return false;
          if (fp === "-") continue; // literal heredoc verified at command level
          if (!isSafeBodyOrInputFile(fp, ctx.cwd, ctx.threadId, ctx.appDataDir, true)) return false;
          i++;
        } else if (a === "--body") {
          i++; // literal body string (no shell expansion since seg.hasUnsafeExpansion is false)
        }
      }
      return true;
    }
    return false;
  }
  if (sub === "agents") {
    if (sub2 === "list" || sub2 === "show" || sub2 === "doctor") return true;
    if (!hasBbAllow) return false;
    if (sub2 === "work-card" || sub2 === "progress" || sub2 === "handoff") {
      return !argsContainSensitiveRef(seg.args.slice(2), ctx.cwd, ctx.threadId);
    }
    return false; // `bb agents set|delete|create` -> Qwen4/PreGate
  }
  if (sub === "thread") {
    if (sub2 === "list" || sub2 === "show" || sub2 === "log" || sub2 === "messages" || sub2 === "status") {
      return !argsContainSensitiveRef(seg.args.slice(2), ctx.cwd, ctx.threadId);
    }
    if (!hasBbAllow) return false;
    if (sub2 === "tell") {
      return !argsContainSensitiveRef(seg.args.slice(2), ctx.cwd, ctx.threadId);
    }
    return false; // `bb thread spawn|delete|interactions` -> Qwen4/PreGate
  }
  if (sub === "plugin") {
    if (sub2 === "list" || sub2 === "show" || sub2 === "status" || sub2 === "config") return true;
    if (hasBbAllow && sub2 === "build") return true;
    return false; // `bb plugin reload|install|remove` -> Qwen4/PreGate
  }
  if (sub === "browser-automation") {
    if (!hasBbAllow) return false;
    if (sub2 && ["instances", "status", "tabs", "list", "open", "close", "snapshot", "screenshot"].includes(sub2)) {
      return !argsContainSensitiveRef(seg.args.slice(2), ctx.cwd, ctx.threadId);
    }
    return false;
  }
  if (sub === "voice" && sub2 === "transcribe") {
    if (!hasBbAllow) return false;
    const files = seg.args.slice(2).filter(a => !a.value.startsWith("-"));
    return files.length > 0 && files.every(f => isSafeBodyOrInputFile(f.value, ctx.cwd, ctx.threadId, ctx.appDataDir, true));
  }
  if ((sub === "skill" && sub2 === "list") || (sub === "settings" && sub2 === "usage") || (sub === "machine" && sub2 === "env" && seg.args[2]?.value === "list")) {
    return true;
  }
  return false;
}

function isSafeGitSegment(
  seg: ParsedShellSegment,
  rules: ParsedPermissionRules,
  ctx: { cwd?: string; bypassSandbox?: boolean; threadId?: string },
): boolean {
  if (seg.executable !== "git") return false;
  let i = 0;
  let repoDir = ctx.cwd;
  while (i < seg.args.length) {
    const a = seg.args[i].value;
    if (a === "--no-pager" || a === "-p" || a === "--paginate") {
      i++;
      continue;
    }
    if (a === "-C") {
      const dir = seg.args[i + 1]?.value;
      if (!dir || hasPathTraversal(dir)) return false;
      if (isAbsolute(dir)) {
        if (!isGlobalReadableWorkspace(dir, rules) && (!ctx.cwd || !isInsideOrEqualPath(canonicalizePath(dir), canonicalizePath(ctx.cwd)))) {
          return false;
        }
        repoDir = dir;
      } else if (ctx.cwd) {
        repoDir = resolve(ctx.cwd, dir);
      }
      i += 2;
      continue;
    }
    if (a === "-c") {
      const kv = (seg.args[i + 1]?.value ?? "").toLowerCase();
      if (!kv || GIT_DANGEROUS_CONFIG_KEYS.some(k => kv.startsWith(k))) return false;
      i += 2;
      continue;
    }
    if (a.startsWith("-")) return false;
    break;
  }

  const sub = seg.args[i]?.value;
  if (!sub) return false;
  const rest = seg.args.slice(i + 1);

  // Check if subcommand is read-only
  let isReadOnly = false;
  if (GIT_READONLY_SUBCMDS.has(sub)) {
    isReadOnly = !rest.some(a => a.value === "--ext-diff" || a.value === "--textconv" || a.value.startsWith("--upload-pack") || a.value.startsWith("--exec"));
  } else if (sub === "branch") {
    isReadOnly =
      !rest.some(a => GIT_BRANCH_MUTATING_FLAGS.has(a.value)) &&
      rest.every(a => {
        const v = a.value;
        if (v.startsWith("-")) {
          const base = v.split("=")[0];
          return GIT_BRANCH_READ_FLAGS.has(base);
        }
        return false; // positional arg could create a branch
      });
  } else if (sub === "worktree" && rest[0]?.value === "list") {
    isReadOnly = true;
  } else if (sub === "remote" && (rest.length === 0 || rest[0].value === "-v" || rest[0].value === "--verbose" || rest[0].value === "show" || rest[0].value === "get-url")) {
    isReadOnly = true;
  } else if (sub === "tag" && (rest.length === 0 || rest[0].value === "-l" || rest[0].value === "--list")) {
    isReadOnly = true;
  }

  if (isReadOnly) {
    if (argsContainSensitiveRef(rest, repoDir, ctx.threadId)) return false;
    if (ctx.bypassSandbox) {
      // Out-of-sandbox git read requires an explicit global `command(git ...)` rule, and when
      // global workspace roots are configured, the repo must lie inside a trusted root
      // (defends against untrusted `.git/config` fsmonitor hooks outside Seatbelt).
      if (!hasGlobalCommandRule(rules, ["git", `git ${sub}`])) return false;
      const hasGlobalRoots = rules.allow.some(r => r.source !== "project" && (r.action === "read_file" || r.action === "write_file") && !r.wildcard);
      if (hasGlobalRoots && repoDir) {
        return isGlobalReadableWorkspace(repoDir, rules) || isOwnPersonalWorkspace(repoDir, ctx.threadId);
      }
      return true;
    }
    return true;
  }

  // Reversible local writes ONLY when explicitly in global `settings.json` (never via command(*))
  if (sub === "add" && hasGlobalCommandRule(rules, ["git add"])) {
    return !argsContainSensitiveRef(rest, repoDir, ctx.threadId) && !rest.some(a => hasPathTraversal(a.value));
  }
  if (sub === "commit" && hasGlobalCommandRule(rules, ["git commit"])) {
    if (rest.some(a => a.value === "--amend" || a.value === "--no-verify" || a.value === "-n")) return false;
    return !argsContainSensitiveRef(rest, repoDir, ctx.threadId);
  }

  return false;
}

function isSafeNtnSegment(seg: ParsedShellSegment, rules: ParsedPermissionRules, cwd?: string, threadId?: string): boolean {
  if (seg.executable !== "ntn" || !hasGlobalCommandRule(rules, ["ntn"])) return false;
  if (argsContainSensitiveRef(seg.args, cwd, threadId)) return false;
  // Block DELETE methods (also blocked by Layer 1 Hard PreGate)
  for (let i = 0; i < seg.args.length; i++) {
    const v = seg.args[i].value;
    if ((v === "-X" || v === "--method") && (seg.args[i + 1]?.value ?? "").toUpperCase() === "DELETE") return false;
    if (v.toUpperCase() === "--METHOD=DELETE") return false;
  }
  const sub = seg.args[0]?.value;
  return sub === "api" || sub === "pages" || sub === "search" || sub === "databases" || sub === "blocks";
}

function isSafeGhSegment(seg: ParsedShellSegment, rules: ParsedPermissionRules, cwd?: string, threadId?: string): boolean {
  if (seg.executable !== "gh") return false;
  const sub = seg.args[0]?.value;
  const sub2 = seg.args[1]?.value;
  if (!sub) return false;
  if (argsContainSensitiveRef(seg.args, cwd, threadId)) return false;
  if (sub === "pr" && sub2 && ["view", "list", "status", "diff", "checks"].includes(sub2)) {
    return hasGlobalCommandRule(rules, ["gh", "gh pr", `gh pr ${sub2}`]) || (sub2 === "view" || sub2 === "list");
  }
  if (sub === "issue" && sub2 && ["view", "list", "status"].includes(sub2)) {
    return hasGlobalCommandRule(rules, ["gh", "gh issue", `gh issue ${sub2}`]) || (sub2 === "view" || sub2 === "list");
  }
  if ((sub === "repo" || sub === "run" || sub === "release") && sub2 && ["view", "list"].includes(sub2)) {
    return hasGlobalCommandRule(rules, ["gh", `gh ${sub}`, `gh ${sub} ${sub2}`]);
  }
  if (sub === "api" && hasGlobalCommandRule(rules, ["gh", "gh api"])) {
    // Only read-only GET requests fast-allow in Layer 4; mutating POST/PATCH/PUT go to Qwen4
    const hasMutateFlag = seg.args.slice(1).some((a, idx, arr) => {
      const v = a.value;
      if (v === "-f" || v === "-F" || v === "--field" || v === "--raw-field" || v === "--input") return true;
      if (v === "-X" || v === "--method") {
        const m = (arr[idx + 1]?.value ?? "").toUpperCase();
        return m !== "GET";
      }
      if (v.startsWith("--method=")) return v.slice("--method=".length).toUpperCase() !== "GET";
      return false;
    });
    return !hasMutateFlag;
  }
  return false;
}

function isSafeDevRunnerSegment(seg: ParsedShellSegment, rules: ParsedPermissionRules, cwd?: string): boolean {
  if (!cwd || !isGlobalReadableWorkspace(cwd, rules)) return false;
  const exe = seg.executable;
  const sub = seg.args[0]?.value;
  const script = seg.args[1]?.value;
  if (exe === "npm") {
    if (sub === "test" && hasGlobalCommandRule(rules, ["npm test"])) return true;
    if (sub === "run" && script && SAFE_DEV_SCRIPTS.has(script) && hasGlobalCommandRule(rules, ["npm run", `npm run ${script}`])) return true;
  }
  if (exe === "bun") {
    if (sub === "test" && hasGlobalCommandRule(rules, ["bun test", "bun run"])) return true;
    if (sub === "run" && script && SAFE_DEV_SCRIPTS.has(script) && hasGlobalCommandRule(rules, ["bun run", `bun run ${script}`])) return true;
  }
  return false;
}

function isSafeLoopbackCurlSegment(seg: ParsedShellSegment): boolean {
  if (seg.executable !== "curl") return false;
  let sawUrl = false;
  for (const a of seg.args) {
    const v = a.value;
    if (v.startsWith("-")) {
      if (!/^-[sSfIL]+$/.test(v)) return false;
      continue;
    }
    if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/[\w./?=&-]*)?$/.test(v)) {
      sawUrl = true;
      continue;
    }
    return false;
  }
  return sawUrl;
}

const READONLY_LAUNCHCTL_SUBCMDS_V3 = new Set([
  "managername",
  "list",
  "print",
  "print-disabled",
  "blame",
  "procinfo",
  "hostinfo",
  "version",
  "help",
]);

function isSafeLaunchctlSegmentV3(seg: ParsedShellSegment, rules: ParsedPermissionRules): boolean {
  if (seg.executable !== "launchctl") return false;
  if (seg.hasUnsafeMeta || seg.hasUnsafeExpansion || seg.hasUnsafeEnv) return false;
  if (seg.redirections.some(r => !r.safeNullOrStdErr)) return false;
  const sub = seg.args[0]?.value;
  if (sub && READONLY_LAUNCHCTL_SUBCMDS_V3.has(sub)) return true;
  if (sub === "kickstart") {
    const targets: string[] = [];
    for (const a of seg.args.slice(1)) {
      if (a.value.startsWith("-")) {
        if (!/^-[kp]+$/.test(a.value)) return false;
        continue;
      }
      targets.push(a.value);
    }
    if (targets.length !== 1 || !/^gui\/\d+\/[A-Za-z0-9._-]+$/.test(targets[0])) return false;
    // Scoped kickstart requires an explicit global allow rule (prefix or regex).
    return (
      matchesExplicitGlobalRegexRule(seg, rules) ||
      rules.allow.some(
        r =>
          r.source !== "project" &&
          r.action === "command" &&
          !r.wildcard &&
          r.prefix !== undefined &&
          (seg.raw === r.prefix || seg.raw.startsWith(r.prefix)),
      )
    );
  }
  return false;
}

function isSafeTmpMkdirSegmentV3(seg: ParsedShellSegment, cwd?: string): boolean {
  if (seg.executable !== "mkdir") return false;
  if (seg.hasUnsafeMeta || seg.hasUnsafeExpansion || seg.hasUnsafeEnv) return false;
  if (seg.redirections.some(r => !r.safeNullOrStdErr)) return false;
  const targets: string[] = [];
  for (const a of seg.args) {
    if (a.value.startsWith("-")) {
      if (!/^-[pv]+$/.test(a.value)) return false;
      continue;
    }
    targets.push(a.value);
  }
  if (targets.length === 0) return false;
  const roots = [canonicalizePath("/tmp"), canonicalizePath(tmpdir())];
  if (cwd) roots.push(canonicalizePath(join(cwd, "tmp")));
  return targets.every(t => {
    if (!t || hasPathTraversal(t)) return false;
    const resolved = isAbsolute(t) ? canonicalizePath(t) : cwd ? canonicalizePath(t, cwd) : undefined;
    if (!resolved) return false;
    return roots.some(root => isStrictlyInsidePath(resolved, root));
  });
}

/** Exact read-only command paths (confirmed against `wrangler --help`); a trailing `list` alone proves nothing. */
const READONLY_WRANGLER_COMMANDS = new Set([
  "whoami",
  "d1 list",
  "d1 migrations list",
  "deployments list",
  "dispatch-namespace list",
  "hyperdrive list",
  "kv key list",
  "kv namespace list",
  "pages deployment list",
  "pages project list",
  "pages secret list",
  "pipelines list",
  "queues consumer list",
  "queues list",
  "r2 bucket list",
  "secret list",
  "vectorize list",
  "versions list",
  "workflows list",
]);

function isSafeBunxWranglerReadSegment(seg: ParsedShellSegment, rules: ParsedPermissionRules): boolean {
  if (seg.executable !== "bunx" || seg.args[0]?.value !== "wrangler") return false;
  if (!hasGlobalCommandRule(rules, ["wrangler", "bunx wrangler"])) return false;
  if (seg.redirections.some(r => !r.safeNullOrStdErr)) return false;
  const args = seg.args.slice(1).map(a => a.value);
  if (args.length === 1 && (args[0] === "--version" || args[0] === "-v")) return true;
  // Positional words before the first flag; `queues consumer list <name>` keeps its operand.
  const flagAt = args.findIndex(a => a.startsWith("-"));
  const words = flagAt === -1 ? args : args.slice(0, flagAt);
  if (READONLY_WRANGLER_COMMANDS.has(words.join(" "))) return true;
  const withoutOperand = words.slice(0, -1).join(" ");
  return (withoutOperand === "d1 migrations list" || withoutOperand === "queues consumer list");
}

function matchesExplicitGlobalRegexRule(seg: ParsedShellSegment, rules: ParsedPermissionRules): boolean {
  return rules.allow.some(
    r =>
      r.source !== "project" &&
      r.action === "command" &&
      r.regex !== undefined &&
      (r.regex.test(seg.raw) || r.regex.test(stripLeadingEnvAssignments(seg.raw))),
  );
}

function isSafeBuiltinReadonlyV3(
  seg: ParsedShellSegment,
  rules: ParsedPermissionRules,
  ctx: { cwd?: string; bypassSandbox?: boolean; threadId?: string },
): boolean {
  if (!isSafeBuiltinReadonlySegment(seg.raw, rules, ctx.cwd)) return false;
  if (!ctx.bypassSandbox) return true;
  // When escaping sandbox, built-in read-only helpers are fast-allowed ONLY if:
  // (a) pure pipe filter / no path args (e.g. `| head -n 20`, `| rg -A 3 "foo"`, `ls -la`, `pwd`), OR
  // (b) every path arg stays strictly inside cwd or global read_file/write_file roots!
  const isSearchCmd = seg.executable === "rg" || seg.executable === "grep";
  const isEcho = seg.executable === "echo";
  if (isEcho) return true;
  let seenPattern = false;
  for (let i = 0; i < seg.args.length; i++) {
    const v = seg.args[i].value;
    if (v.startsWith("-")) {
      if (isSearchCmd && (v === "-e" || v === "--regexp" || v === "-g" || v === "--glob" || v === "-A" || v === "-B" || v === "-C" || v === "-m")) {
        i++;
        if (v === "-e" || v === "--regexp") seenPattern = true;
      }
      continue;
    }
    if (isSearchCmd && !seenPattern) {
      seenPattern = true;
      continue;
    }
    if (hasPathTraversal(v)) return false;
    if (isAbsolute(v) || v.includes("/")) {
      const target = isAbsolute(v) ? canonicalizePath(v) : ctx.cwd ? canonicalizePath(v, ctx.cwd) : undefined;
      if (!target) return false;
      const inCwd = ctx.cwd ? isInsideOrEqualPath(target, canonicalizePath(ctx.cwd)) : false;
      const inGlobalRoot = rules.allow.some(
        r => r.source !== "project" && (r.action === "read_file" || r.action === "write_file") && !r.wildcard && matchesPathRule(r, "read_file", target, ctx.cwd, true),
      );
      if (!inCwd && !inGlobalRoot) return false;
    }
  }
  return true;
}

/**
 * Policy v3 deterministic Layer 4 fast-allow evaluator.
 * Every segment must pass a clean structural safety profile; unknown/mutating/complex
 * commands return `false` and fall through cleanly to Layer 5 (local Qwen 4).
 */
function evaluateCommandAllowV3(
  command: string,
  rules: ParsedPermissionRules,
  ctx: {
    cwd?: string;
    bypassSandbox?: boolean;
    threadId?: string;
    appDataDir?: string;
    allRmVerifiedScratch?: boolean;
    isVerifiedScratchRmSegment?: (seg: ParsedShellSegment, cwd?: string) => boolean;
    scriptTrust?: ScriptTrustContext;
  },
): boolean {
  const text = command.trim();
  if (!text) return false;

  // 1. Literal `bb tasks comment` (inline quoted body, single-quoted heredoc, or `$(cat <<'EOF'...)`)
  if (literalReviewComment(text)) {
    return hasGlobalCommandRule(rules, ["bb", "bb tasks", "bb tasks comment"]);
  }

  // 2. Trusted workspace `uv run [flags] [python3?] scripts/.../*.py`
  if (isTrustedWorkspaceScriptCommand(text, rules, ctx.cwd, ctx.threadId, ctx.scriptTrust)) {
    return true;
  }

  const parsed = parseShellCommand(text);
  if (!parsed.ok || parsed.hasInterpreterHeredoc || parsed.segments.length === 0) return false;

  const trackCwd = createCwdTracker(ctx.cwd, (target, base) => canonicalizePath(target, base));
  for (let idx = 0; idx < parsed.segments.length; idx++) {
    const seg = parsed.segments[idx];
    const nextSeg = parsed.segments[idx + 1];
    const effectiveCwd = trackCwd(seg);
    if (ctx.cwd !== undefined && effectiveCwd === undefined) return false;
    if (seg.hasUnsafeExpansion || seg.hasUnsafeMeta || seg.hasUnsafeEnv) return false;

    if (seg.executable === "cd") {
      if (literalCdTarget(seg) === undefined || !isSafeCdSegment(seg.raw, rules.allow, effectiveCwd, true)) return false;
      continue;
    }

    if (seg.executable === "rm") {
      const rmNotPiped = (idx === 0 || seg.connectorBefore === "and") && nextSeg?.connectorBefore !== "pipe";
      if (rmNotPiped && (ctx.allRmVerifiedScratch || ctx.isVerifiedScratchRmSegment?.(seg, effectiveCwd))) {
        continue;
      }
      return false;
    }

    const segCtx = { ...ctx, cwd: effectiveCwd };
    const allowed =
      isSafeBuiltinReadonlyV3(seg, rules, segCtx) ||
      isSafeBbSegment(seg, rules, segCtx) ||
      isSafeGitSegment(seg, rules, segCtx) ||
      isSafeNtnSegment(seg, rules, effectiveCwd, ctx.threadId) ||
      isSafeGhSegment(seg, rules, effectiveCwd, ctx.threadId) ||
      isSafeDevRunnerSegment(seg, rules, effectiveCwd) ||
      isSafeLoopbackCurlSegment(seg) ||
      isSafeLaunchctlSegmentV3(seg, rules) ||
      isSafeTmpMkdirSegmentV3(seg, effectiveCwd) ||
      isSafeBunxWranglerReadSegment(seg, rules) ||
      matchesExplicitGlobalRegexRule(seg, rules);

    if (!allowed) return false;
  }
  return true;
}

// =============================================================================
// Layer 5 Trusted CODE_FACTS Builder (computed deterministically by host code)
// =============================================================================
export interface CommandCodeFacts {
  policy_version: number;
  provider: "antigravity" | "pi";
  bypass_sandbox: boolean;
  cwd: string | null;
  cwd_in_trusted_workspace: boolean;
  executables: string[];
  global_allow_matches: string[];
  has_redirections: boolean;
  has_pipes: boolean;
  has_inline_code: boolean;
  workspace_scripts_verified: boolean;
  pregate_hit: boolean;
  exact_task_consent: boolean;
  scratch_rm_verified?: boolean;
}

function expandTrustedHomePrefix(raw: string): string {
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  if (raw.startsWith("$HOME/")) return join(homedir(), raw.slice(6));
  if (raw.startsWith("${HOME}/")) return join(homedir(), raw.slice(8));
  return raw;
}

function isTrustedScriptPath(
  scriptPath: string,
  baseDir: string | undefined,
  rules: ParsedPermissionRules,
  threadId: string | undefined,
  appDataDir: string | undefined,
  scriptTrust?: ScriptTrustContext,
): boolean {
  if (!scriptPath) return false;
  const expanded = expandTrustedHomePrefix(scriptPath);
  if (/[`$]/.test(expanded) || hasPathTraversal(expanded)) return false;
  const abs = isAbsolute(expanded) ? resolve(expanded) : baseDir ? resolve(baseDir, expanded) : undefined;
  if (!abs) return false;
  let realTarget: string;
  try {
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) return false;
    realTarget = realpathSync(abs);
    const st = statSync(realTarget);
    if (!st.isFile()) return false;
    if (isUnapprovedSessionModifiedScript(realTarget, st, scriptTrust)) return false;
  } catch {
    return false;
  }
  if (BLOCKED_SCRIPT_NAME_RE.test(basename(realTarget))) return false;
  if (protectedFileReason(realTarget, false, threadId, baseDir)) return false;

  // Must reside strictly inside a globally allowed read_file/write_file root, own personal workspace, or brain scratch
  const inGlobalRoot = rules.allow.some(
    r => r.source !== "project" && (r.action === "read_file" || r.action === "write_file") && !r.wildcard && matchesPathRule(r, "read_file", realTarget, baseDir, true),
  );
  if (inGlobalRoot) return true;
  if (baseDir && isOwnPersonalWorkspace(baseDir, threadId)) {
    try {
      if (isStrictlyInsidePath(realTarget, realpathSync(baseDir))) return true;
    } catch { /* ignore */ }
  }
  const brainRoot = appDataDir ? join(appDataDir, "brain") : join(homedir(), ".gemini", "antigravity-cli", "brain");
  try {
    const normBrain = normalizePathForCompare(realpathSync(brainRoot));
    const normTarget = normalizePathForCompare(realTarget);
    if (normTarget.startsWith(`${normBrain}/`)) {
      const rest = normTarget.slice(normBrain.length + 1);
      if (/^[0-9a-f-]{8,64}\/scratch\/.+/.test(rest)) return true;
    }
  } catch { /* ignore */ }
  return false;
}

function detectSegmentInlineCode(seg: ParsedShellSegment): boolean {
  if (seg.isInterpreter) {
    return seg.args.some(a => a.value === "-c" || a.value === "-e" || a.value === "--eval" || a.value === "-");
  }
  if (seg.executable === "uv" && seg.args[0]?.value === "run") {
    return seg.args.some(a => a.value === "-c" || a.value === "-e" || a.value === "-m" || a.value === "-");
  }
  return false;
}

/** True when any segment may run somewhere other than the literal `cd` chain suggests. */
function hasUncertainCwd(segments: ParsedShellSegment[], cwd: string | undefined): boolean {
  const trackCwd = createCwdTracker(cwd ?? "/", (target, base) => resolve(base ?? "/", target));
  return segments.some(seg => trackCwd(seg) === undefined || (seg.executable === "cd" && literalCdTarget(seg) === undefined));
}

function verifyWorkspaceScripts(
  parsed: ParsedShellCommand,
  rules: ParsedPermissionRules,
  cwd: string | undefined,
  threadId: string | undefined,
  appDataDir: string | undefined,
  scriptTrust?: ScriptTrustContext,
): boolean {
  if (!parsed.ok || parsed.segments.length === 0 || hasUncertainCwd(parsed.segments, cwd)) return false;
  let effectiveCwd = cwd;
  let sawAnyScript = false;

  for (const seg of parsed.segments) {
    if (seg.executable === "cd" && seg.args.length === 1 && !hasPathTraversal(seg.args[0].value)) {
      effectiveCwd = effectiveCwd ? canonicalizePath(seg.args[0].value, effectiveCwd) : canonicalizePath(seg.args[0].value);
      continue;
    }
    if (seg.executable === "uv" && seg.args[0]?.value === "run") {
      // Reject package-injection flags (`--with`, `--from`, `--index-url`)
      if (seg.args.some(a => UV_BLOCKED_FLAGS.has(a.value.split("=")[0]))) return false;
      const inv = parseUvWorkspaceScriptSegment(seg, effectiveCwd ?? "");
      if (!inv || !isTrustedScriptPath(inv.relScript, inv.effectiveDir, rules, threadId, appDataDir, scriptTrust)) return false;
      sawAnyScript = true;
      continue;
    }
    if (seg.isInterpreter) {
      if (detectSegmentInlineCode(seg)) return false;
      // First non-flag argument is the script path (e.g. `sh scripts/beta.sh 1`, `python3 ./work-.../migrate.py`)
      const firstNonFlag = seg.args.find(a => !a.value.startsWith("-"));
      if (!firstNonFlag) return false;
      if (!isTrustedScriptPath(firstNonFlag.value, effectiveCwd, rules, threadId, appDataDir, scriptTrust)) return false;
      sawAnyScript = true;
      continue;
    }
    // Direct path execution (e.g. `/path/to/repo/scripts/tool.sh` or `./scripts/tool.sh`)
    if (seg.rawExecutable.includes("/")) {
      if (!isTrustedScriptPath(seg.rawExecutable, effectiveCwd, rules, threadId, appDataDir, scriptTrust)) return false;
      sawAnyScript = true;
    }
  }
  return sawAnyScript;
}

export function buildCommandCodeFacts(
  commandLine: string,
  rules: ParsedPermissionRules,
  ctx: {
    provider: "antigravity" | "pi";
    bypassSandbox: boolean;
    cwd?: string;
    threadId?: string;
    appDataDir?: string;
    exactTaskConsent: boolean;
    policyVersion?: number;
    scratchRmVerified?: boolean;
    sessionStartedAtMs?: number;
    sessionModifiedPaths?: ReadonlySet<string>;
    rememberedGrants?: RememberedGrantsStore;
  },
): CommandCodeFacts {
  const parsed = parseShellCommand(commandLine);
  const executables = parsed.segments.map(s => s.executable).filter(Boolean);

  // Match explicit non-wildcard global `command(...)` rules per segment
  const matchedPrefixes = new Set<string>();
  for (const seg of parsed.segments) {
    const stripped = stripLeadingEnvAssignments(seg.raw);
    for (const rule of rules.allow) {
      if (rule.source === "project" || rule.action !== "command" || rule.wildcard || !rule.prefix) continue;
      const p = rule.prefix;
      if (stripped === p || stripped.startsWith(`${p} `) || stripped.startsWith(`${p}\t`)) {
        matchedPrefixes.add(p);
      }
    }
    if (
      seg.executable === "bunx" &&
      seg.args[0]?.value === "wrangler" &&
      hasGlobalCommandRule(rules, ["wrangler", "bunx wrangler"])
    ) {
      matchedPrefixes.add("wrangler");
    }
  }

  // Determine whether cwd (or cd / git -C target inside command) is in a globally trusted workspace or own BB personal workspace
  let cwdTrusted = false;
  if (ctx.cwd) {
    if (isGlobalReadableWorkspace(ctx.cwd, rules) || isOwnPersonalWorkspace(ctx.cwd, ctx.threadId)) {
      cwdTrusted = true;
    }
  }
  if (!cwdTrusted && parsed.ok && !hasUncertainCwd(parsed.segments, ctx.cwd)) {
    for (const seg of parsed.segments) {
      if (seg.executable === "cd" && seg.args[0]?.value && !hasPathTraversal(seg.args[0].value)) {
        const dir = isAbsolute(seg.args[0].value) ? seg.args[0].value : ctx.cwd ? resolve(ctx.cwd, seg.args[0].value) : undefined;
        if (dir && isGlobalReadableWorkspace(dir, rules)) cwdTrusted = true;
      }
      if (seg.executable === "git" && seg.args[0]?.value === "-C" && seg.args[1]?.value && !hasPathTraversal(seg.args[1].value)) {
        const dir = isAbsolute(seg.args[1].value) ? seg.args[1].value : ctx.cwd ? resolve(ctx.cwd, seg.args[1].value) : undefined;
        if (dir && isGlobalReadableWorkspace(dir, rules)) cwdTrusted = true;
      }
    }
  }

  const hasRedirections = parsed.segments.some(s => s.redirections.some(r => !r.safeNullOrStdErr));
  const hasPipes = parsed.segments.some(s => s.connectorBefore === "pipe");
  const hasInlineCode = parsed.hasInterpreterHeredoc || parsed.segments.some(detectSegmentInlineCode);
  const scriptTrust: ScriptTrustContext | undefined =
    ctx.sessionStartedAtMs !== undefined || ctx.sessionModifiedPaths !== undefined || ctx.rememberedGrants !== undefined
      ? {
          sessionStartedAtMs: ctx.sessionStartedAtMs,
          sessionModifiedPaths: ctx.sessionModifiedPaths,
          rememberedGrants: ctx.rememberedGrants,
        }
      : undefined;
  const workspaceScriptsVerified = verifyWorkspaceScripts(parsed, rules, ctx.cwd, ctx.threadId, ctx.appDataDir, scriptTrust);

  return {
    policy_version: ctx.policyVersion ?? 3,
    provider: ctx.provider,
    bypass_sandbox: ctx.bypassSandbox,
    cwd: ctx.cwd ?? null,
    cwd_in_trusted_workspace: cwdTrusted,
    executables: Array.from(new Set(executables)).slice(0, 8),
    global_allow_matches: Array.from(matchedPrefixes).slice(0, 8),
    has_redirections: hasRedirections,
    has_pipes: hasPipes,
    has_inline_code: hasInlineCode,
    workspace_scripts_verified: workspaceScriptsVerified,
    pregate_hit: false,
    exact_task_consent: ctx.exactTaskConsent,
    ...(ctx.scratchRmVerified ? { scratch_rm_verified: true } : {}),
  };
}

function matchesCommandAllow(rules: ParsedPermissionRules, commandLine: string, cwd?: string): boolean {
  const trimmed = commandLine.trim();
  if (!trimmed) return false;
  const parsed = parseShellCommand(trimmed);
  if (!parsed.ok || parsed.hasInterpreterHeredoc || parsed.segments.length === 0) return false;
  if (hasUnsafeShellExpansion(parsed.shellPart)) return false;
  return parsed.segments.every(
    seg =>
      rules.allow.some(rule => matchesSegmentForAllow(rule, seg.raw)) ||
      isSafeBuiltinReadonlySegment(seg.raw, rules, cwd) ||
      isSafeCdSegment(seg.raw, rules.allow, cwd),
  );
}

function anyCommandRuleMatchesForBlock(rules: PermissionRule[], commandLine: string): boolean {
  if (rules.length === 0) return false;
  const trimmed = commandLine.trim();
  if (!trimmed) return false;
  const shellPart = stripSingleQuotedHeredocBodies(trimmed) ?? trimmed;
  const segments = splitShellSegments(shellPart) ?? [shellPart];
  return segments.some(seg => rules.some(rule => matchesSegmentForBlock(rule, seg)));
}

function matchesPathRule(
  rule: PermissionRule,
  kind: "read_file" | "write_file",
  targetPath: string,
  cwd?: string,
  allowWriteImpliesRead = true,
): boolean {
  if (rule.action !== kind && !(allowWriteImpliesRead && kind === "read_file" && rule.action === "write_file")) {
    return false;
  }
  if (rule.wildcard) return true;
  if (!rule.path) return false;
  const resolved = canonicalizePath(targetPath, cwd);
  return isInsideOrEqualPath(resolved, rule.path);
}

function matchesUrlRule(rule: PermissionRule, urlString: string): boolean {
  if (rule.action !== "read_url") return false;
  if (rule.wildcard) return true;
  if (!rule.domain) return false;
  try {
    const hostname = new URL(urlString).hostname.toLowerCase();
    return hostname === rule.domain || hostname.endsWith(`.${rule.domain}`);
  } catch {
    return false;
  }
}

export function extractFilePaths(toolCall: Json): string[] {
  const paths: string[] = [];
  const rawInput = isPlainObject(toolCall.rawInput) ? toolCall.rawInput : undefined;
  for (const candidate of [rawInput?.Path, rawInput?.path, rawInput?.file_path, rawInput?.target_file, rawInput?.TargetFile, rawInput?.AbsolutePath]) {
    if (typeof candidate === "string" && candidate.trim() && !paths.includes(candidate)) paths.push(candidate);
  }
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (isPlainObject(loc) && typeof loc.path === "string" && loc.path.trim()) {
        const p = loc.path.trim();
        if (!paths.includes(p)) paths.push(p);
      }
    }
  }
  return paths;
}

export interface EvaluatePermissionContext {
  activeQwen?: boolean;
  bypassSandbox?: boolean;
  threadId?: string;
  cwd?: string;
  mcpServers?: unknown;
  appDataDir?: string;
  allRmVerifiedScratch?: boolean;
  isVerifiedScratchRmSegment?: (seg: ParsedShellSegment, cwd?: string) => boolean;
  sessionStartedAtMs?: number;
  sessionModifiedPaths?: ReadonlySet<string>;
  rememberedGrants?: RememberedGrantsStore;
  log?: (message: string) => void;
}

export type SettingsPermissionDecision =
  | { kind: "allow"; optionId: string }
  | { kind: "deny"; optionId: string }
  | { kind: "ask"; reason?: string };

function findOptionId(options: unknown, predicate: (kind: string) => boolean): string | undefined {
  if (!Array.isArray(options)) return undefined;
  const match = options.find(
    (candidate: Json) => typeof candidate?.kind === "string" && predicate(candidate.kind) && typeof candidate.optionId === "string",
  );
  return typeof match?.optionId === "string" ? match.optionId : undefined;
}

/**
 * Evaluates Antigravity CLI global `settings.json` and per-project `.agents/settings.json`
 * (`permissions.allow` / `ask` / `deny`) against an ACP `session/request_permission` message.
 *
 * Precedence: deny > ask > allow. Fail-closed on malformed shell/path/MCP inputs.
 */
export function settingsPermissionDecision(
  message: Json,
  rules: ParsedPermissionRules,
  context: EvaluatePermissionContext = {},
): SettingsPermissionDecision | undefined {
  const params = message.params;
  if (!isPlainObject(params) || !isPlainObject(params.toolCall)) return undefined;
  const allowOptionId = findOptionId(params.options, k => k === "allow_once");
  const rejectOptionId = findOptionId(params.options, k => k === "reject_once" || k === "reject_always" || k.startsWith("reject"));
  const denyDecision = (): SettingsPermissionDecision =>
    rejectOptionId ? { kind: "deny", optionId: rejectOptionId } : { kind: "ask" };

  const toolCall = params.toolCall;

  // 1. MCP tool calls (lazy call_mcp_tool or eager mcp_<server>_<tool>)
  const mcpTarget = extractMcpTarget(toolCall);
  if (mcpTarget) {
    if (rules.deny.some(r => matchesMcpRule(r, mcpTarget, context.mcpServers))) {
      const label = mcpTarget.kind === "lazy" ? `${mcpTarget.server}/${mcpTarget.tool}` : mcpTarget.name;
      context.log?.(`settings-permissions denied MCP ${label}`);
      return denyDecision();
    }
    if (rules.ask.some(r => matchesMcpRule(r, mcpTarget, context.mcpServers))) return { kind: "ask" };
    if (allowOptionId && rules.allow.some(r => context.activeQwen
      ? readMcpMatch(r, mcpTarget, context.mcpServers)
      : matchesMcpRule(r, mcpTarget, context.mcpServers))) {
      const label = mcpTarget.kind === "lazy" ? `${mcpTarget.server}/${mcpTarget.tool}` : mcpTarget.name;
      context.log?.(`settings-permissions auto-approved MCP ${label}`);
      return { kind: "allow", optionId: allowOptionId };
    }
    return undefined;
  }

  const rawInput = isPlainObject(toolCall.rawInput) ? toolCall.rawInput : undefined;
  const toolName = typeof toolCall.name === "string" ? toolCall.name : "";
  if (toolName === LAZY_MCP_TOOL || typeof rawInput?.ServerName === "string") return { kind: "ask", reason: "invalid_mcp" };

  // 2. Shell commands (run_command / kind === "execute")
  const isCommandTool = toolName === "run_command" || toolName === "" || toolCall.kind === "execute";
  const commandLine =
    isCommandTool && typeof rawInput?.CommandLine === "string"
      ? rawInput.CommandLine
      : isCommandTool && typeof rawInput?.command === "string"
        ? rawInput.command
        : undefined;
  if (commandLine !== undefined) {
    if (anyCommandRuleMatchesForBlock(rules.deny, commandLine)) {
      context.log?.("settings-permissions denied command");
      return denyDecision();
    }
    const matchedAsk = anyCommandRuleMatchesForBlock(rules.ask, commandLine);
    let allAskSegmentsExempted = false;
    if (matchedAsk) {
      // In Policy v3 (activeQwen), verified scratch `rm` and safe read-only / explicitly allowed
      // `launchctl kickstart` segments may bypass broad `command(rm -rf)` / `command(launchctl)` ask rules.
      if (context.activeQwen) {
        const parsedAsk = parseShellCommand(commandLine.trim());
        if (parsedAsk.ok && parsedAsk.segments.length > 0) {
          const asked = parsedAsk.segments.filter(seg => rules.ask.some(rule => matchesSegmentForBlock(rule, seg.raw)));
          // Fail closed: a rule that matched only the whole command line exempts nothing.
          allAskSegmentsExempted = asked.length > 0 && asked.every(seg => {
            if (seg.executable === "rm" && context.allRmVerifiedScratch === true) return true;
            if (seg.executable === "launchctl") {
              if (isSafeLaunchctlSegmentV3(seg, rules)) return true;
              if (context.rememberedGrants?.matchesCommand(seg.raw, context.cwd)?.kind === "launchctl_kickstart") {
                return true;
              }
            }
            return false;
          });
        }
      }
      if (!allAskSegmentsExempted) return { kind: "ask" };
    }
    const bypassSandbox = context.bypassSandbox ?? (rawInput?.BypassSandbox === true);
    const scriptTrust: ScriptTrustContext | undefined =
      context.sessionStartedAtMs !== undefined ||
      context.sessionModifiedPaths !== undefined ||
      context.rememberedGrants !== undefined
        ? {
            sessionStartedAtMs: context.sessionStartedAtMs,
            sessionModifiedPaths: context.sessionModifiedPaths,
            rememberedGrants: context.rememberedGrants,
          }
        : undefined;
    if (allowOptionId && (context.activeQwen
      ? evaluateCommandAllowV3(commandLine, rules, {
          cwd: context.cwd,
          bypassSandbox,
          threadId: context.threadId,
          appDataDir: context.appDataDir,
          allRmVerifiedScratch: context.allRmVerifiedScratch,
          isVerifiedScratchRmSegment: context.isVerifiedScratchRmSegment,
          scriptTrust,
        })
      : matchesCommandAllow(rules, commandLine, context.cwd))) {
      context.log?.("settings-permissions auto-approved command");
      return { kind: "allow", optionId: allowOptionId };
    }
    if (matchedAsk && !allAskSegmentsExempted) return { kind: "ask" };
    return undefined;
  }

  // 3. File reads / writes (check ALL target paths; never auto-approve writes to settings.json files)
  const isWrite = toolName === "write_file" || toolName === "edit_file" || toolCall.kind === "edit";
  const isRead = toolName === "read_file" || toolCall.kind === "read";
  if (isWrite || isRead) {
    const filePaths = extractFilePaths(toolCall);
    if (filePaths.length === 0) return undefined;
    const kind = isWrite ? "write_file" : "read_file";
    const matches = (filePath: string, r: PermissionRule) =>
      matchesPathRule(r, kind, filePath, context.cwd, false) ||
      (isWrite && matchesPathRule(r, "read_file", filePath, context.cwd, false));
    // Check the whole request before the first ASK or unlisted path can win.
    if (filePaths.some(file => rules.deny.some(r => matches(file, r)))) return denyDecision();
    if (filePaths.some(file => rules.ask.some(r => matches(file, r)))) return { kind: "ask" };
    for (const filePath of filePaths) {
      const canonical = canonicalizePath(filePath, context.cwd);
      const reason = isWrite && isProtectedSettingsPath(canonical, context.appDataDir)
        ? "protected_config" : protectedFileReason(canonical, isWrite, context.threadId, context.cwd);
      if (reason) return { kind: "ask", reason };
    }
    if (!filePaths.every(file => rules.allow.some(r => matchesPathRule(r, kind, file, context.cwd, true)))) return undefined;
    if (!allowOptionId) return undefined;
    context.log?.(`settings-permissions auto-approved ${kind}: ${filePaths.join(", ")}`);
    return { kind: "allow", optionId: allowOptionId };
  }

  // 4. URL reads
  const urlString =
    typeof rawInput?.url === "string"
      ? rawInput.url
      : typeof rawInput?.Url === "string"
        ? rawInput.Url
        : undefined;
  if (urlString && (toolName === "read_url" || toolName === "read_url_content" || toolName === "fetch_url" || toolName === "web_fetch")) {
    if (rules.deny.some(r => matchesUrlRule(r, urlString))) {
      context.log?.(`settings-permissions denied read_url: ${urlString}`);
      return denyDecision();
    }
    if (rules.ask.some(r => matchesUrlRule(r, urlString))) return { kind: "ask" };
    if (allowOptionId && rules.allow.some(r => matchesUrlRule(r, urlString) && (!context.activeQwen || (r.action === "read_url" && !r.wildcard)))) {
      context.log?.(`settings-permissions auto-approved read_url: ${urlString}`);
      return { kind: "allow", optionId: allowOptionId };
    }
    return undefined;
  }

  return undefined;
}

export function settingsPermissionAllowOptionId(
  message: Json,
  rules: ParsedPermissionRules,
  context: EvaluatePermissionContext = {},
): string | undefined {
  const decision = settingsPermissionDecision(message, rules, context);
  return decision?.kind === "allow" ? decision.optionId : undefined;
}
