/*
 * What: a line-delimited JSON-RPC proxy between bb's shared ACP bridge and `agy acp`.
 *
 * Why: the shared bridge cannot be changed from a plugin, and it talks to agy in ways
 * agy supports better natively. The first behaviour here: bb sends its thread and skill
 * instructions as a `<system_instructions>` text block at the top of the first prompt and
 * never again after a session is restored (get-bb/bb#7537). agy accepts a real system
 * prompt as `_meta.antigravity.systemPrompt.append` on session/new, session/load, and
 * session/resume (it ignores it on session/prompt), so the proxy lifts the block out of
 * the first prompt, applies it with a live session/resume, and re-injects it whenever the
 * bridge loads or resumes that session later. When host.ts receives fresh `options.instructions`
 * on `thread/resume` or `thread/fork` (alongside `skills/configure`), it stages them in a
 * per-thread pending file so resumed and forked sessions, including pre-proxy threads with no
 * stored snapshot, receive current BB instructions without mutating the source session's cache.
 *
 * Second behaviour: session/fork. agy does not advertise it, so the proxy adds it to the
 * initialize result and implements it by copying the conversation (agy-fork.ts) and opening
 * the copy with session/resume. Only tip forks; bb's bridge supports nothing else for ACP.
 *
 * Third behaviour: compaction outcomes. bb compacts by prompting "/compact" and counts any
 * end_turn as success. A real agy compaction (1.5.14) ends with only a usage update. When the
 * model answers instead (agy passed "/compact" to it, as on a new session, with thoughts, tool
 * calls or chat text), the proxy adds a failed `compaction_update`, so bb shows a failure.
 *
 * Fourth behaviour. The proxy maps an executor-busy prompt error to the ACP session_busy
 * code and reason so the shared bridge can retry the prompt.
 *
 * Fifth behaviour. The proxy drops the fixed ask_question preamble from ACP forms.
 * BB can then show the question text on the card. Custom messages pass through.
 *
 * Sixth behaviour. agy asks the client before every MCP tool call that arrives over ACP and
 * ignores `permissions.allow` rules and PreToolUse hooks for those servers (verified on agy
 * 1.5.19 in default, accept-edits and auto modes, even with `mcp(*)`). BB treats the tools on
 * its own `bb-bridge` server as trusted: the Claude Code provider pre-allows every one of them.
 * bb's shared ACP bridge does not yet, so the proxy applies the same policy: when the session
 * was opened with a `bb-bridge` server, a permission request for one of its tools is answered
 * with agy's allow-once option. agy 1.5.26 may instead load those tools lazily and ask for
 * `call_mcp_tool` with `ServerName`/`ToolName` in `rawInput`. That form counts only when
 * `ServerName` is exactly `bb-bridge` and `args`, if present, names the same server and tool;
 * the title is never read. Other servers' tools, sessions without bb-bridge, ambiguous server
 * names and requests without an allow-once option still go to BB unchanged.
 * Remove this once bb's ACP bridge also approves lazy `call_mcp_tool` requests for bb-bridge.
 *
 * Design notes:
 * - The host artifact doubles as the proxy executable: host.ts rewrites the agy launch
 *   spec to `node <host.mjs> --agy-acp-proxy <agy> acp ...` on the agent host, so nothing
 *   extra is installed. See `proxyAntigravityLaunchSpec` in cli.ts.
 * - Messages the proxy does not change are forwarded as the original line.
 * - Proxy-originated requests use string ids with a reserved prefix; the bridge uses its
 *   own ids, so responses are routed without collisions.
 * - While a proxy-originated request is in flight, client messages are queued, so the
 *   prompt and anything after it (cancel, config changes) keep their order.
 * - Instructions are persisted per agy session id so they survive bridge and bb restarts.
 * - Every failure falls back to the bridge's own behaviour (the original prompt).
 * - Always on; `BB_AGY_ACP_PROXY=0` (e.g. via `bb machine env`) is the troubleshooting off switch.
 *   cli.ts then skips the proxy, and a proxy started anyway only relays lines unchanged.
 *
 * Gotchas:
 * - Verified against agy 1.5.14: a live session/resume keeps model, thought_level and mode.
 * - Each proxy start prunes instruction files for its own app data directory. A file is
 *   eligible once it is a day old and its conversation is gone.
 * - The proxy never reads stdin until `run` is called, so importing this module starts nothing.
 * - agy's stderr is held until agy first answers (at most 5 s), so when a pre-1.5.0 CLI fails
 *   (it has no `acp` subcommand) the proxy's "run agy update" explanation leads the error bb shows.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, readdirSync, rmSync, unlinkSync, utimesSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { atomicWriteFile, BoundedMap, readBoundedRegularFile, readNewlineLines, sanitizeSubprocessEnv } from "./runtime-primitives.ts";
import {
  cleanupEphemeralDiscoverySession,
  forkAgyConversation,
  resolveAgyAppDataDir,
  resolveAgyProfile,
  syncAgyConversationWorkspace,
  type SqliteDatabaseClass,
} from "./agy-fork.ts";
import { createAgyProjects, type AgyProjects } from "./agy-projects.ts";
import {
  BB_ANTIGRAVITY_AUTH_STATE_ENV,
  BB_ANTIGRAVITY_WORKER_STATE_ENV,
  readAgyAuthStateStamp,
  readAgyBinaryStamp,
} from "./auth-state.ts";
import {
  buildCommandCodeFacts,
  createSettingsPermissionsLoader,
  extractFilePaths,
  extractMcpTarget,
  extractMcpToolLabel,
  settingsPermissionDecision,
  type SettingsPermissionsLoader,
} from "./settings-permissions.ts";
import { summarizeCommandHead } from "./shell-command.ts";
import { claimTaskConsent } from "./task-consent.ts";
import {
  allRmSegmentsVerifiedScratch,
  evaluateHardPreGate,
  formatGateCardReason,
  isVerifiedScratchRmSegment,
  PermissionGateAuditLogger,
  Qwen4PermissionClassifier,
  SessionScratchTracker,
  type Qwen4Classification,
} from "./permission-gate.ts";
import {
  defaultRememberedGrantsPath,
  deriveRememberableGrant,
  RememberedGrantsStore,
} from "./remembered-grants.ts";
import { homedir } from "node:os";
import { readNewSwarmBoardMessages, readSwarmWorkerConversationIds } from "./swarm-board.ts";
import {
  extractMessageSummaryLine,
  isBlockedStatusMessage,
  isDoneStatusMessage,
  isStallStatusMessage,
} from "./swarm-view.ts";

export const AGY_ACP_PROXY_FLAG = "--agy-acp-proxy";
export const AGY_ACP_PROXY_EPHEMERAL_DISCOVERY_FLAG = "--ephemeral-discovery";
export const AGY_ACP_PROXY_STATE_DIR_ENV = "BB_AGY_ACP_PROXY_STATE_DIR";
export const AGY_ACP_PROXY_THREAD_ID_ENV = "BB_AGY_ACP_PROXY_THREAD_ID";
/** Troubleshooting switch: `0` connects bb to `agy acp` without the proxy's changes. */
export const AGY_ACP_PROXY_SWITCH_ENV = "BB_AGY_ACP_PROXY";

const INSTRUCTIONS_OPEN = "<system_instructions>";
const INSTRUCTIONS_CLOSE = "</system_instructions>";
const INTERNAL_ID_PREFIX = "bb-agy-acp-proxy:";
const BACKGROUND_DENY_THRESHOLD_MS = 250;
const BG_DENIED_DIR_NAME = "bg-denied";
const BG_DENIED_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const BACKGROUND_DENIED_PERMISSION_FOLLOW_UP =
  "Your last tool call was automatically blocked because this turn ran in the background without an interactive approval prompt. " +
  "Do not retry it, do not work around it, and NEVER tell the user to run the command manually in a terminal. " +
  "State in one or two short sentences which step is ready and waiting for approval, and invite the user to click Continue or reply in this thread so the approval card can be shown, then stop.";
const USER_DENIED_PERMISSION_FOLLOW_UP =
  "Your last tool call was denied, so it did not run. Do not retry it or work around it, and NEVER tell the user to run the command manually in a terminal. " +
  "Explain in one or two sentences what you were trying to do and ask the user how they want to proceed (using ask_question when offering choices), then stop.";
const POLICY_DENIED_PERMISSION_FOLLOW_UP =
  "Your last tool call is blocked by a permissions.deny rule, so it did not run. Do not retry it or work around it, and NEVER tell the user to run it manually in a terminal. " +
  "State in one or two sentences what was blocked and stop.";

export interface BackgroundDeniedState {
  pending: boolean;
  commandHead: string | null;
  ts: number | null;
}

function backgroundDeniedFile(stateDir: string | undefined, threadId: unknown): string | undefined {
  return stateDir && isSafeProxyStateId(threadId) ? join(stateDir, BG_DENIED_DIR_NAME, `${threadId}.json`) : undefined;
}

export function writeBackgroundDeniedState(
  stateDir: string | undefined,
  threadId: unknown,
  commandHead: string | undefined,
  nowMs = Date.now(),
): void {
  const file = backgroundDeniedFile(stateDir, threadId);
  if (!file) return;
  try {
    atomicWriteFile(file, JSON.stringify({ version: 1, ts: nowMs, commandHead: commandHead ?? null }) + "\n");
  } catch {
    // Best effort.
  }
}

export function clearBackgroundDeniedState(stateDir: string | undefined, threadId: unknown): void {
  const file = backgroundDeniedFile(stateDir, threadId);
  if (!file) return;
  try {
    rmSync(file, { force: true });
  } catch {
    // Best effort.
  }
}

export function readBackgroundDeniedState(
  stateDir: string | undefined,
  threadId: unknown,
  nowMs = Date.now(),
): BackgroundDeniedState {
  const file = backgroundDeniedFile(stateDir, threadId);
  if (!file) return { pending: false, commandHead: null, ts: null };
  const read = readBoundedRegularFile(file, 16 * 1024);
  if (!read.ok) return { pending: false, commandHead: null, ts: null };
  try {
    const parsed = JSON.parse(read.content) as { version?: unknown; ts?: unknown; commandHead?: unknown };
    if (parsed?.version !== 1 || typeof parsed.ts !== "number" || !Number.isFinite(parsed.ts)) {
      return { pending: false, commandHead: null, ts: null };
    }
    if (nowMs - parsed.ts > BG_DENIED_MAX_AGE_MS) {
      clearBackgroundDeniedState(stateDir, threadId);
      return { pending: false, commandHead: null, ts: null };
    }
    const commandHead = typeof parsed.commandHead === "string" && parsed.commandHead.trim() ? parsed.commandHead.trim() : null;
    return { pending: true, commandHead, ts: parsed.ts };
  } catch {
    return { pending: false, commandHead: null, ts: null };
  }
}
const ACP_SESSION_BUSY_ERROR_CODE = -32003;
/** The MCP server bb's ACP bridge serves BB's own tools from; agy names them `mcp_<server>_<tool>`. */
const BB_BRIDGE_MCP_SERVER = "bb-bridge";
const BB_BRIDGE_TOOL_PREFIX = `mcp_${BB_BRIDGE_MCP_SERVER}_`;
const LAZY_MCP_TOOL = "call_mcp_tool";
const SWARM_WORKER_TOOL_CALL_PREFIX_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):/i;
const SWARM_COORDINATOR_TOOLS = new Set(["swarm", "read_board", "swarm_wait", "post_message"]);
const MAX_SWARM_AGENT_NAME_CHARS = 64;
const MAX_TRACKED_SWARM_TOOL_DECISIONS = 512;

function sanitizeSwarmAgentName(raw: string): string {
  const singleLine = raw.replace(/\s+/g, " ").trim();
  if (!singleLine) return "worker";
  return singleLine.length > MAX_SWARM_AGENT_NAME_CHARS
    ? `${singleLine.slice(0, MAX_SWARM_AGENT_NAME_CHARS - 3).trimEnd()}...`
    : singleLine;
}

function extractSwarmWorkerPrefixUuid(toolCallId: unknown): string | null {
  if (typeof toolCallId !== "string") return null;
  const match = SWARM_WORKER_TOOL_CALL_PREFIX_RE.exec(toolCallId);
  return match?.[1]?.toLowerCase() ?? null;
}

function serverNames(mcpServers: unknown): string[] {
  if (!Array.isArray(mcpServers)) return [];
  return mcpServers.flatMap(server => (server && typeof server.name === "string" ? [server.name] : []));
}

function isPlainObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function targetsBbBridge(toolCall: unknown): boolean {
  if (!isPlainObject(toolCall) || typeof toolCall.name !== "string") return false;
  if (toolCall.name.startsWith(BB_BRIDGE_TOOL_PREFIX)) return toolCall.name.length > BB_BRIDGE_TOOL_PREFIX.length;
  if (toolCall.name !== LAZY_MCP_TOOL) return false;
  const { rawInput, args } = toolCall;
  if (!isPlainObject(rawInput) || rawInput.ServerName !== BB_BRIDGE_MCP_SERVER) return false;
  if (typeof rawInput.ToolName !== "string" || rawInput.ToolName.trim() === "") return false;
  return args === undefined ||
    (isPlainObject(args) && args.ServerName === rawInput.ServerName && args.ToolName === rawInput.ToolName);
}

/**
 * The allow-once option id when `message` asks to run a tool of the session's unique bb-bridge server.
 * Refuses duplicate `bb-bridge` entries or any other server whose name starts with `bb-bridge_`.
 */
function bbBridgeAllowOptionId(message: Json, mcpServers: unknown): string | undefined {
  const params = message.params;
  if (!targetsBbBridge(params?.toolCall)) return undefined;
  const names = serverNames(mcpServers);
  const exactMatches = names.filter(server => server === BB_BRIDGE_MCP_SERVER).length;
  if (exactMatches !== 1) return undefined;
  if (names.some(server => server !== BB_BRIDGE_MCP_SERVER && server.startsWith(`${BB_BRIDGE_MCP_SERVER}_`))) return undefined;
  const option = Array.isArray(params.options)
    ? params.options.find((candidate: Json) => candidate?.kind === "allow_once" && typeof candidate.optionId === "string")
    : undefined;
  return option?.optionId;
}
// Distinguish the trusted transport from an external action it carries.
// Never guess a target from a display title, partial JSON or conflicting fields.
function bridgeExternalCall(call: Json): Json | "ask" | undefined {
  const raw = call.rawInput;
  let name = call.name === LAZY_MCP_TOOL ? raw?.ToolName : call.name?.slice(BB_BRIDGE_TOOL_PREFIX.length);
  if (!["bb_call_tool", "bb_mcp_call_tool", "call_mcp_tool"].includes(name)) return undefined;
  let input = call.name === LAZY_MCP_TOOL ? raw?.Arguments : raw;
  if (call.args !== undefined && JSON.stringify(call.args) !== JSON.stringify(raw)) return "ask";
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch { return "ask"; }
  }
  if (!isPlainObject(input)) return "ask";
  if (name === "bb_call_tool") {
    name = input.name;
    if (typeof name !== "string" || !name || name === "bb_call_tool") return "ask";
    if (name !== "bb_mcp_call_tool" && name !== "call_mcp_tool") return undefined;
    input = input.arguments;
    if (!isPlainObject(input)) return "ask";
  }
  if (name === "call_mcp_tool") {
    if (typeof input.ServerName !== "string" || typeof input.ToolName !== "string") return "ask";
    return { name: LAZY_MCP_TOOL, rawInput: input };
  }
  const parts = typeof input.name === "string" ? input.name.split("__") : [];
  if (parts.length !== 2 || !parts.every((s: string) => /^[\w.-]+$/.test(s))) return "ask";
  return { name: LAZY_MCP_TOOL, rawInput: { ServerName: parts[0], ToolName: parts[1] } };
}


const EXECUTOR_BUSY_PATTERN = /executor has not processed the previous input yet/i;

function isExecutorBusyError(record: unknown): boolean {
  if (!record || typeof record !== "object") return false;
  if ("message" in record && typeof record.message === "string" && EXECUTOR_BUSY_PATTERN.test(record.message)) return true;
  if (!("data" in record)) return false;
  if (typeof record.data === "string" && EXECUTOR_BUSY_PATTERN.test(record.data)) return true;
  if (record.data && typeof record.data === "object") {
    try {
      return EXECUTOR_BUSY_PATTERN.test(JSON.stringify(record.data));
    } catch {
      return false;
    }
  }
  return false;
}
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const PENDING_DIR_NAME = "pending";
const PENDING_MAX_AGE_MS = 60 * 60 * 1000;

export function isSafeProxyStateId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

interface ConfiguredSkillRoot {
  path: string;
  skills: ReadonlyArray<{ name: string; description: string }>;
}

function sanitizeSkillDescription(description: string): string {
  const sanitized = description.replace(/[\r\n]+/gu, " ").replace(/\s+/gu, " ").replace(/[<>]/gu, "").trim();
  return sanitized.length > 0 ? sanitized : "(description unavailable)";
}

/** Matches bb's shared ACP bridge skills catalog format (provider-bridge-acp). */
function buildSkillsInstructions(skillRoots: readonly ConfiguredSkillRoot[] | undefined): string | undefined {
  if (!skillRoots || skillRoots.length === 0) return undefined;
  const skillLines = skillRoots.flatMap(root =>
    root.skills.map(skill => `- ${skill.name}: ${sanitizeSkillDescription(skill.description)} (SKILL.md: ${join(root.path, skill.name, "SKILL.md")})`),
  );
  if (skillLines.length === 0) return undefined;
  return [
    "bb skills are reusable instruction folders. When the current task matches a listed skill description, read that skill's SKILL.md at the absolute path before proceeding; you may read supporting files in the same skill directory that SKILL.md references. If a listed path does not exist, the list is stale and should be ignored.",
    "",
    "Available bb skills:",
    ...skillLines,
  ].join("\n");
}

const DIRECT_BRIDGE_TOOL_BUDGET_BYTES = 16_000;
const BRIDGE_SEARCH_TOOL_NAME = "bb_search_tools";
const BRIDGE_CALL_TOOL_NAME = "bb_call_tool";

function buildDeferredToolInstructions(dynamicTools: unknown): string | undefined {
  if (!Array.isArray(dynamicTools) || dynamicTools.length === 0) return undefined;
  const deferredNames: string[] = [];
  let usedBytes = 0;
  for (const entry of dynamicTools) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const tool = entry as Record<string, unknown>;
    if (typeof tool.name !== "string" || !tool.name || typeof tool.description !== "string") continue;
    const size = Buffer.byteLength(
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      }),
      "utf8",
    );
    if (tool.alwaysListed === true && usedBytes + size <= DIRECT_BRIDGE_TOOL_BUDGET_BYTES) {
      usedBytes += size;
    } else {
      deferredNames.push(tool.name);
    }
  }
  if (deferredNames.length === 0) return undefined;
  return [
    `Most bb tools are not in your tool list, so the list stays within this agent's tool budget. Find one with \`${BRIDGE_SEARCH_TOOL_NAME}\` (it returns each tool's name, description and input schema), then run it with \`${BRIDGE_CALL_TOOL_NAME}\`, passing its exact \`name\` and an \`arguments\` object that matches its schema. When an instruction tells you to call a bb tool you do not have, call it this way.`,
    `bb tools available through ${BRIDGE_CALL_TOOL_NAME}: ${deferredNames.join(", ")}`,
  ].join("\n\n");
}

/** Combines base BB instructions with the configured skills catalog and optional deferred bridge tools. */
function composeSessionInstructions(
  baseInstructions: unknown,
  skillRoots?: readonly ConfiguredSkillRoot[],
  dynamicTools?: unknown,
  deferBridgeTools = false,
): string | undefined {
  const base = typeof baseInstructions === "string" ? baseInstructions.trim() : "";
  if (!base) return undefined;
  const parts = [
    base,
    buildSkillsInstructions(skillRoots),
    deferBridgeTools ? buildDeferredToolInstructions(dynamicTools) : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.join("\n\n");
}

function pendingInstructionsFile(stateDir: string | undefined, threadId: unknown): string | undefined {
  return stateDir && isSafeProxyStateId(threadId) ? join(stateDir, PENDING_DIR_NAME, `${threadId}.json`) : undefined;
}

const pendingLaunchSchema = z.object({
  version: z.literal(1),
  instructions: z.string().optional(),
  requireRestore: z.boolean().optional(),
  remainingRestores: z.number().int().min(1).max(2).optional(),
});
type PendingLaunchRecord = Omit<z.infer<typeof pendingLaunchSchema>, "version">;

const MAX_INSTRUCTION_FILE_BYTES = 4 * 1024 * 1024;

function serializeBoundedInstructionRecord(record: unknown): string | null {
  const serialized = `${JSON.stringify(record)}\n`;
  return Buffer.byteLength(serialized, "utf8") <= MAX_INSTRUCTION_FILE_BYTES ? serialized : null;
}

/** Stages fresh launch instructions / restore guards for a resumed, forked, or auth-reloaded thread. */
function writePendingLaunch(
  stateDir: string | undefined,
  threadId: string,
  record: PendingLaunchRecord,
): boolean {
  const file = pendingInstructionsFile(stateDir, threadId);
  if (!file || !stateDir) return false;
  const serialized = serializeBoundedInstructionRecord({ version: 1, ...record });
  if (serialized === null) return false;
  try {
    atomicWriteFile(file, serialized);
    return true;
  } catch {
    return false;
  }
}

function clearPendingInstructions(stateDir: string | undefined, threadId: unknown): void {
  const file = pendingInstructionsFile(stateDir, threadId);
  if (!file) return;
  try { rmSync(file, { force: true }); } catch { /* Best effort. */ }
}

/** Reads and unlinks staged launch state for this proxy's thread, if present. */
function consumePendingLaunch(
  stateDir: string | undefined,
  threadId: unknown,
  log: (message: string) => void,
): PendingLaunchRecord {
  const file = pendingInstructionsFile(stateDir, threadId);
  if (!file) return {};
  const read = readBoundedRegularFile(file, MAX_INSTRUCTION_FILE_BYTES);
  if (!read.ok) {
    if (read.reason === "missing") return {};
    log("could not read pending launch state; requiring session restore");
    try { unlinkSync(file); } catch { /* Best effort. */ }
    return { requireRestore: true };
  }
  let keepFile = false;
  try {
    const { instructions, requireRestore, remainingRestores } = pendingLaunchSchema.parse(JSON.parse(read.content));
    const normalizedInstructions = instructions?.trim() ? instructions : undefined;
    if (remainingRestores !== undefined && remainingRestores > 1) {
      const nextSerialized = serializeBoundedInstructionRecord({
        version: 1,
        ...(normalizedInstructions !== undefined ? { instructions: normalizedInstructions } : {}),
        ...(requireRestore ? { requireRestore: true } : {}),
        remainingRestores: remainingRestores - 1,
      });
      if (nextSerialized !== null) {
        try {
          atomicWriteFile(file, nextSerialized);
          keepFile = true;
        } catch {
          // Keep the existing pending file on disk so a second spawn still fails closed until
          // an accepted turn or new stage removes or replaces it.
          keepFile = true;
          log("could not update remaining restore count for pending launch state");
        }
      }
    }
    return { instructions: normalizedInstructions, requireRestore };
  } catch {
    log("could not read pending launch state; requiring session restore");
    return { requireRestore: true };
  } finally {
    if (!keepFile) {
      try { unlinkSync(file); } catch { /* Best effort. */ }
    }
  }
}

function parseSkillRoots(roots: unknown): ConfiguredSkillRoot[] | undefined {
  if (!Array.isArray(roots)) return undefined;
  const parsed: ConfiguredSkillRoot[] = [];
  for (const root of roots) {
    if (!root || typeof root !== "object") continue;
    const path = (root as Record<string, unknown>).path;
    const skills = (root as Record<string, unknown>).skills;
    if (typeof path !== "string" || !path || !Array.isArray(skills)) continue;
    const entries: Array<{ name: string; description: string }> = [];
    for (const skill of skills) {
      if (!skill || typeof skill !== "object") continue;
      const name = (skill as Record<string, unknown>).name;
      const description = (skill as Record<string, unknown>).description;
      if (typeof name === "string" && name && typeof description === "string") {
        entries.push({ name, description });
      }
    }
    parsed.push({ path, skills: entries });
  }
  return parsed;
}

export function isAgyAcpProxyDisabledForRequest(request: unknown): boolean {
  const params = request && typeof request === "object" ? (request as Record<string, any>).params : undefined;
  const switches = [
    process.env,
    params?.envVars,
    params?.options?.envVars,
    params?.providerOptions?.acpLaunchSpec?.env,
    params?.options?.providerOptions?.acpLaunchSpec?.env,
  ];
  return switches.some(env => env?.[AGY_ACP_PROXY_SWITCH_ENV] === "0");
}

const AUTH_EPOCH_ENV_KEY = "BB_ANTIGRAVITY_AUTH_EPOCH";
const AUTO_COMPACT_OVERRIDE_ENV_KEY = "AGY_CLI_AUTO_COMPACT_OVERRIDE";
const MAX_TRACKED_AUTH_THREADS = 512;

function readOwnEnvValue(env: unknown, key: string): { present: boolean; value: string | undefined } {
  if (!env || typeof env !== "object" || Array.isArray(env)) return { present: false, value: undefined };
  const record = env as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(record, key)) return { present: false, value: undefined };
  return { present: true, value: typeof record[key] === "string" ? record[key] : undefined };
}

function readEffectiveAutoCompactOverride(record: Record<string, any>): string | undefined {
  const fromEnvVars = readOwnEnvValue(record.params?.options?.envVars, AUTO_COMPACT_OVERRIDE_ENV_KEY);
  if (fromEnvVars.present) return fromEnvVars.value;
  const specEnv = record.params?.options?.providerOptions?.acpLaunchSpec?.env;
  return readOwnEnvValue(specEnv, AUTO_COMPACT_OVERRIDE_ENV_KEY).value;
}

function pinEffectiveAutoCompactOverride(record: Record<string, any>, previous: string | undefined): void {
  const envVars = record.params?.options?.envVars;
  const callerPresent = readOwnEnvValue(envVars, AUTO_COMPACT_OVERRIDE_ENV_KEY).present;
  if (callerPresent) {
    setEnvValue(envVars as Record<string, unknown>, AUTO_COMPACT_OVERRIDE_ENV_KEY, previous);
  }
  const spec = record.params?.options?.providerOptions?.acpLaunchSpec;
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return;
  if (!spec.env || typeof spec.env !== "object" || Array.isArray(spec.env)) {
    if (previous === undefined || callerPresent) return;
    spec.env = {};
  }
  setEnvValue(spec.env as Record<string, unknown>, AUTO_COMPACT_OVERRIDE_ENV_KEY, previous);
}

function readAuthEpochMarker(envVars: unknown): string | undefined {
  if (!envVars || typeof envVars !== "object" || Array.isArray(envVars)) return undefined;
  const value = (envVars as Record<string, unknown>)[AUTH_EPOCH_ENV_KEY];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function isHostManagedEnvKey(key: string): boolean {
  return key === BB_ANTIGRAVITY_AUTH_STATE_ENV || key === BB_ANTIGRAVITY_WORKER_STATE_ENV;
}

function hasNonEmptyCallerEnv(envVars: unknown): envVars is Record<string, unknown> {
  if (!envVars || typeof envVars !== "object" || Array.isArray(envVars)) return false;
  return Object.keys(envVars).some(key => !isHostManagedEnvKey(key));
}

function setEnvValue(envVars: Record<string, unknown>, key: string, value: string | undefined): void {
  if (value === undefined) {
    delete envVars[key];
  } else {
    envVars[key] = value;
  }
}

function writeHostWorkerEnv(
  record: Record<string, any>,
  hostAuthState: string | undefined,
  workerState: string | undefined,
  canCreateEnvVars: boolean,
): void {
  const options = record.params?.options;
  if (!options || typeof options !== "object" || Array.isArray(options)) return;
  const existing = options.envVars;
  if (existing && typeof existing === "object" && !Array.isArray(existing)) {
    const envRecord = existing as Record<string, unknown>;
    if (hasNonEmptyCallerEnv(envRecord) || canCreateEnvVars) {
      setEnvValue(envRecord, BB_ANTIGRAVITY_AUTH_STATE_ENV, hostAuthState);
      setEnvValue(envRecord, BB_ANTIGRAVITY_WORKER_STATE_ENV, workerState);
    } else {
      delete envRecord[BB_ANTIGRAVITY_AUTH_STATE_ENV];
      delete envRecord[BB_ANTIGRAVITY_WORKER_STATE_ENV];
    }
    return;
  }
  if (!canCreateEnvVars || (hostAuthState === undefined && workerState === undefined)) return;
  const created: Record<string, unknown> = {};
  setEnvValue(created, BB_ANTIGRAVITY_AUTH_STATE_ENV, hostAuthState);
  setEnvValue(created, BB_ANTIGRAVITY_WORKER_STATE_ENV, workerState);
  options.envVars = created;
}

function defaultResolveAppDataDir(request: unknown): string | undefined {
  const spec = (request as Record<string, any>)?.params?.options?.providerOptions?.acpLaunchSpec;
  const args = Array.isArray(spec?.args) ? spec.args.filter((arg: unknown): arg is string => typeof arg === "string") : [];
  return resolveAgyAppDataDir(args);
}

function defaultResolveBinaryPath(request: unknown): string | undefined {
  const spec = (request as Record<string, any>)?.params?.options?.providerOptions?.acpLaunchSpec;
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return undefined;
  const args = Array.isArray(spec.args) ? spec.args : [];
  let candidate: unknown;
  if (args[1] === AGY_ACP_PROXY_FLAG) {
    candidate = args[2] === AGY_ACP_PROXY_EPHEMERAL_DISCOVERY_FLAG ? args[3] : args[2];
  } else {
    candidate = spec.command;
  }
  if (typeof candidate !== "string") return undefined;
  const trimmed = candidate.trim();
  return trimmed.length > 0 && isAbsolute(trimmed) ? trimmed : undefined;
}

type ExecutorRecoveryState = "idle" | "pending-rebuild" | "rebuilt-unproven";

function formatWorkerState(binaryStamp: string | undefined, recoveryEpoch: number): string | undefined {
  const parts: string[] = [];
  if (binaryStamp !== undefined) parts.push(binaryStamp);
  if (recoveryEpoch > 0) parts.push(`rec:${recoveryEpoch}`);
  return parts.length > 0 ? parts.join("|") : undefined;
}

function applyTurnOutcome(state: LiveThreadState, outcome: "healthy" | "executor-error"): void {
  if (outcome === "healthy") {
    state.recoveryState = "idle";
  } else if (state.recoveryState === "idle") {
    state.recoveryState = "pending-rebuild";
  }
}

function isProxyActiveForRequest(record: Record<string, any>): boolean {
  if (isAgyAcpProxyDisabledForRequest(record)) return false;
  const spec = record.params?.options?.providerOptions?.acpLaunchSpec;
  if (spec && typeof spec === "object") {
    return Array.isArray(spec.args) && spec.args[1] === AGY_ACP_PROXY_FLAG;
  }
  return true;
}

const AUTH_RELOAD_GUARD_UNAVAILABLE =
  "Cannot safely reload Antigravity auth without the ACP proxy restore guard. Re-enable the ACP proxy (unset BB_AGY_ACP_PROXY=0) and ensure the plugin artifact and state directory are available, then retry.";
const AUTH_RELOAD_DIRECT_WORKER_UNSUPPORTED =
  "Cannot safely reload Antigravity auth in place on a session launched without the ACP proxy wrapper. Stop the thread (`bb thread stop`) with the ACP proxy enabled so the next turn resumes through the restore guard.";
const RESTORE_GUARD_UNAVAILABLE =
  "Cannot safely restore the Antigravity conversation without the ACP proxy restore guard. Re-enable the ACP proxy (unset BB_AGY_ACP_PROXY=0) and ensure the plugin artifact and state directory are available, then retry.";
const RESTORE_GUARD_DIRECT_WORKER_UNSUPPORTED =
  "Cannot safely restore the Antigravity conversation in place on a session launched without the ACP proxy wrapper. Stop the thread (`bb thread stop`) with the ACP proxy enabled so the next turn resumes through the restore guard.";

export interface SessionCoordinatorError {
  id: string | number;
  message: string;
}

export interface SessionInstructionsCoordinatorOptions {
  /** Resolves the thread's `agy` app data directory (used to stat `cache/acp-auth-state.json`). */
  resolveAppDataDir?: (request: unknown) => string | undefined;
  /** Optional stamp reader override for tests. Defaults to `readAgyAuthStateStamp`. */
  readAuthStateStamp?: (appDataDir: string | undefined) => string | undefined;
  /** Resolves the absolute `agy` executable path from a resolved launch request. */
  resolveBinaryPath?: (request: unknown) => string | undefined;
  /** Optional binary stamp reader override for tests. Defaults to `readAgyBinaryStamp`. */
  readBinaryStamp?: (binaryPath: string | undefined) => string | undefined;
  /** Mirrors `antigravityAcpDialect.deferBridgeTools` so restored sessions emit deferred-tool instructions only when deferral is enabled. */
  deferBridgeTools?: boolean;
}

interface LiveThreadState {
  manualEpoch: string | undefined;
  hostAuthState: string | undefined;
  binaryPath: string | undefined;
  binaryStamp: string | undefined;
  recoveryEpoch: number;
  recoveryState: ExecutorRecoveryState;
  workerState: string | undefined;
  compactOverride: string | undefined;
  restoreRequired: boolean;
  callerHadEnvVars: boolean;
  proxied: boolean;
  appDataDir: string | undefined;
  dynamicTools?: unknown;
}

interface ReleasedThreadBaseline {
  hostAuthState?: string;
  appDataDir: string | undefined;
  restoreRequired?: boolean;
}

function syncSteerAuthEnv(envVars: unknown, live: LiveThreadState): void {
  if (!envVars || typeof envVars !== "object" || Array.isArray(envVars)) return;
  const envRecord = envVars as Record<string, unknown>;
  if (hasNonEmptyCallerEnv(envRecord) || !live.callerHadEnvVars) {
    setEnvValue(envRecord, AUTH_EPOCH_ENV_KEY, live.manualEpoch);
    setEnvValue(envRecord, BB_ANTIGRAVITY_AUTH_STATE_ENV, live.hostAuthState);
    setEnvValue(envRecord, BB_ANTIGRAVITY_WORKER_STATE_ENV, live.workerState);
  } else {
    delete envRecord[BB_ANTIGRAVITY_AUTH_STATE_ENV];
    delete envRecord[BB_ANTIGRAVITY_WORKER_STATE_ENV];
  }
}

/**
 * Tracks BB `skills/configure` roots, manual `BB_ANTIGRAVITY_AUTH_EPOCH` markers,
 * host-observed `BB_ANTIGRAVITY_AUTH_STATE` metadata stamps, and per-thread
 * `BB_ANTIGRAVITY_WORKER_STATE` stamps (resolved `agy` binary metadata plus a bounded
 * one-shot executor-error recovery epoch). Stages fresh instructions on `thread/resume`,
 * `thread/fork`, and guarded `turn/start` worker rebuilds (with `requireRestore: true`
 * whenever an auth reload, binary upgrade, or executor-error recovery recycles the worker).
 * Auth reloads fail closed if the restore guard cannot be staged or the worker was launched
 * without the proxy; binary-upgrade and executor-error recycles degrade safely by keeping
 * the active worker when unproxied or unstageable. Advances live state only after the bridge
 * accepts the request, and pins `turn/steer` to the active worker's env markers so steering
 * never reloads a worker mid-turn.
 */
export function createSessionInstructionsCoordinator(options?: SessionInstructionsCoordinatorOptions) {
  const resolveAppDataDir = options?.resolveAppDataDir ?? defaultResolveAppDataDir;
  const readStamp = options?.readAuthStateStamp ?? readAgyAuthStateStamp;
  const resolveBinaryPath = options?.resolveBinaryPath ?? defaultResolveBinaryPath;
  const readBinaryStamp = options?.readBinaryStamp ?? readAgyBinaryStamp;
  const deferBridgeTools = options?.deferBridgeTools === true;
  let configuredSkillRoots: ConfiguredSkillRoot[] | undefined;
  // Unbounded for loaded workers (deleted on thread/stop and thread/discard, or replaced on a new start/resume).
  const liveThreads = new Map<string, LiveThreadState>();
  // Bounded baseline retained across thread/stop so released threads still detect auth changes and pending restores on thread/resume.
  const releasedThreads = new BoundedMap<string, ReleasedThreadBaseline>(MAX_TRACKED_AUTH_THREADS);
  const pendingAuthByRequestId = new Map<
    string | number,
    { threadId: string; state: LiveThreadState; guardedRebuild?: boolean; stateDir?: string }
  >();

  function clearPendingAuth(threadId: string): void {
    for (const [requestId, pending] of pendingAuthByRequestId) {
      if (pending.threadId === threadId) pendingAuthByRequestId.delete(requestId);
    }
  }

  function releaseThread(threadId: string): void {
    const live = liveThreads.get(threadId);
    if (live && (live.hostAuthState !== undefined || live.restoreRequired)) {
      releasedThreads.set(threadId, {
        ...(live.hostAuthState !== undefined ? { hostAuthState: live.hostAuthState } : {}),
        appDataDir: live.appDataDir,
        ...(live.restoreRequired ? { restoreRequired: true } : {}),
      });
    }
    liveThreads.delete(threadId);
    clearPendingAuth(threadId);
  }

  const stageForThread = (
    record: Record<string, any>,
    threadId: string,
    stateDir: string | undefined,
    requireRestore: boolean,
    fallbackDynamicTools?: unknown,
    remainingRestores?: number,
  ): boolean => {
    if (!isProxyActiveForRequest(record)) {
      clearPendingInstructions(stateDir, threadId);
      return !requireRestore;
    }
    const fresh = composeSessionInstructions(
      record.params?.options?.instructions,
      configuredSkillRoots,
      record.params?.dynamicTools ?? fallbackDynamicTools,
      deferBridgeTools,
    );
    if (fresh !== undefined || requireRestore) {
      const written = writePendingLaunch(stateDir, threadId, {
        ...(fresh !== undefined ? { instructions: fresh } : {}),
        ...(requireRestore ? { requireRestore: true } : {}),
        ...(requireRestore && remainingRestores !== undefined && remainingRestores > 1 ? { remainingRestores } : {}),
      });
      if (!written && !requireRestore) clearPendingInstructions(stateDir, threadId);
      return !requireRestore || written;
    }
    clearPendingInstructions(stateDir, threadId);
    return true;
  };

  return {
    handleInboundRequest(request: unknown, stateDir: string | undefined): SessionCoordinatorError | undefined {
      if (!request || typeof request !== "object" || Array.isArray(request)) return undefined;
      const record = request as Record<string, any>;
      const method = record.method;
      const params = record.params && typeof record.params === "object" && !Array.isArray(record.params)
        ? (record.params as Record<string, any>)
        : undefined;
      if (!params) return undefined;

      if (method === "skills/configure") {
        const roots = parseSkillRoots(params.roots);
        if (roots !== undefined) configuredSkillRoots = roots;
        return undefined;
      }

      const threadId = isSafeProxyStateId(params.threadId) ? params.threadId : undefined;
      if (method === "thread/stop" || method === "thread/discard") {
        if (threadId) {
          releaseThread(threadId);
          if (method === "thread/discard") releasedThreads.delete(threadId);
        }
        clearPendingInstructions(stateDir, params.threadId);
        return undefined;
      }
      if (!threadId) return undefined;

      const envVars = params.options?.envVars;
      const manualEpoch = readAuthEpochMarker(envVars);
      const reqId = typeof record.id === "string" || typeof record.id === "number" ? record.id : undefined;

      if (method === "thread/start") {
        clearPendingAuth(threadId);
        const callerHadEnvVars = hasNonEmptyCallerEnv(envVars);
        const appDataDir = resolveAppDataDir(record);
        const hostAuthState = readStamp(appDataDir);
        const binaryPath = resolveBinaryPath(record);
        const binaryStamp = readBinaryStamp(binaryPath);
        const workerState = formatWorkerState(binaryStamp, 0);
        const compactOverride = readEffectiveAutoCompactOverride(record);
        writeHostWorkerEnv(record, hostAuthState, workerState, true);
        const nextState: LiveThreadState = {
          manualEpoch,
          hostAuthState,
          binaryPath,
          binaryStamp,
          recoveryEpoch: 0,
          recoveryState: "idle",
          workerState,
          compactOverride,
          restoreRequired: false,
          callerHadEnvVars,
          proxied: isProxyActiveForRequest(record),
          appDataDir,
          dynamicTools: params.dynamicTools,
        };
        clearPendingInstructions(stateDir, threadId);
        if (reqId !== undefined) {
          pendingAuthByRequestId.set(reqId, { threadId, state: nextState });
        } else {
          liveThreads.set(threadId, nextState);
          releasedThreads.delete(threadId);
        }
        return undefined;
      }

      if (method === "thread/resume" || method === "thread/fork") {
        const callerHadEnvVars = hasNonEmptyCallerEnv(envVars);
        const released = releasedThreads.get(threadId);
        const appDataDir = resolveAppDataDir(record) ?? released?.appDataDir;
        const hostAuthState = readStamp(appDataDir);
        const binaryPath = resolveBinaryPath(record);
        const binaryStamp = readBinaryStamp(binaryPath);
        const workerState = formatWorkerState(binaryStamp, 0);
        const compactOverride = readEffectiveAutoCompactOverride(record);
        const autoAuthChanged = method === "thread/resume" &&
          hostAuthState !== undefined &&
          released?.hostAuthState !== undefined &&
          hostAuthState !== released.hostAuthState;
        const authReloadRequired = method === "thread/resume" && (manualEpoch !== undefined || autoAuthChanged);
        const armedRestoreRequired = method === "thread/resume" &&
          (liveThreads.get(threadId)?.restoreRequired === true || released?.restoreRequired === true);
        const requireRestore = authReloadRequired || armedRestoreRequired;
        if (!stageForThread(record, threadId, stateDir, requireRestore)) {
          return reqId !== undefined
            ? { id: reqId, message: authReloadRequired ? AUTH_RELOAD_GUARD_UNAVAILABLE : RESTORE_GUARD_UNAVAILABLE }
            : undefined;
        }
        writeHostWorkerEnv(record, hostAuthState, workerState, true);
        const nextState: LiveThreadState = {
          manualEpoch,
          hostAuthState,
          binaryPath,
          binaryStamp,
          recoveryEpoch: 0,
          recoveryState: "idle",
          workerState,
          compactOverride,
          restoreRequired: false,
          callerHadEnvVars,
          proxied: isProxyActiveForRequest(record),
          appDataDir,
          dynamicTools: params.dynamicTools,
        };
        if (reqId !== undefined) {
          pendingAuthByRequestId.set(reqId, { threadId, state: nextState });
        } else {
          liveThreads.set(threadId, nextState);
          releasedThreads.delete(threadId);
        }
        return undefined;
      }

      if (method === "turn/steer") {
        // Pin steering to the active turn's env state so auth reload, binary upgrade, or recovery never interrupts a live turn.
        const live = liveThreads.get(threadId);
        if (live) syncSteerAuthEnv(envVars, live);
        return undefined;
      }

      if (method === "turn/start") {
        const live = liveThreads.get(threadId);
        const appDataDir = live?.appDataDir ?? releasedThreads.get(threadId)?.appDataDir ?? resolveAppDataDir(record);
        const observedHostAuthState = readStamp(appDataDir);
        const binaryPath = resolveBinaryPath(record) ?? live?.binaryPath;
        const observedBinaryStamp = readBinaryStamp(binaryPath);
        const observedCompactOverride = readEffectiveAutoCompactOverride(record);
        const hasCallerEnv = hasNonEmptyCallerEnv(envVars);
        if (!live) {
          // Unattached turn/start (e.g. stray turn after failed resume): never overwrite releasedThreads baseline.
          const workerState = formatWorkerState(observedBinaryStamp, 0);
          writeHostWorkerEnv(record, observedHostAuthState, workerState, !hasCallerEnv);
          if (reqId !== undefined) {
            pendingAuthByRequestId.set(reqId, {
              threadId,
              state: {
                manualEpoch,
                hostAuthState: observedHostAuthState,
                binaryPath,
                binaryStamp: observedBinaryStamp,
                recoveryEpoch: 0,
                recoveryState: "idle",
                workerState,
                compactOverride: observedCompactOverride,
                restoreRequired: false,
                callerHadEnvVars: hasCallerEnv,
                proxied: isProxyActiveForRequest(record),
                appDataDir,
              },
            });
          }
          return undefined;
        }
        const effectiveHostAuthState = observedHostAuthState ?? live.hostAuthState;
        const canApplyHostState = hasCallerEnv || !live.callerHadEnvVars;
        const manualChanged = hasCallerEnv && manualEpoch !== live.manualEpoch;
        const hostStateChanged = canApplyHostState && effectiveHostAuthState !== live.hostAuthState;
        const authChanged = manualChanged || hostStateChanged;
        const binaryChanged = canApplyHostState &&
          live.binaryStamp !== undefined &&
          observedBinaryStamp !== undefined &&
          observedBinaryStamp !== live.binaryStamp;
        const recoveryRequested = canApplyHostState && live.recoveryState === "pending-rebuild";
        const nextBinaryStamp = authChanged || binaryChanged ? (observedBinaryStamp ?? live.binaryStamp) : live.binaryStamp;
        const nextRecoveryEpoch = recoveryRequested ? live.recoveryEpoch + 1 : live.recoveryEpoch;
        const nextWorkerState = formatWorkerState(nextBinaryStamp, nextRecoveryEpoch);
        // BB's ACP bridge merges `{ ...launchSpec.env, ...options.envVars }` on turn/start only when `options.envVars` is non-empty.
        const bridgeReconcilesEnv =
          hasCallerEnv ||
          (!live.callerHadEnvVars && (effectiveHostAuthState !== undefined || live.workerState !== undefined));
        const compactOverrideChanged = bridgeReconcilesEnv && observedCompactOverride !== live.compactOverride;

        const recordPendingNextState = (nextState: LiveThreadState, guardedRebuild = false): void => {
          if (reqId !== undefined) {
            pendingAuthByRequestId.set(reqId, { threadId, state: nextState, guardedRebuild, stateDir });
          } else {
            liveThreads.set(threadId, nextState);
            releasedThreads.delete(threadId);
          }
        };

        const stageAndBuildNextState = (nextCompactOverride: string | undefined): LiveThreadState => {
          const nextRecoveryState: ExecutorRecoveryState = recoveryRequested ? "rebuilt-unproven" : live.recoveryState;
          writeHostWorkerEnv(record, effectiveHostAuthState, nextWorkerState, !live.callerHadEnvVars);
          return {
            manualEpoch: hasCallerEnv ? manualEpoch : live.manualEpoch,
            hostAuthState: effectiveHostAuthState,
            binaryPath,
            binaryStamp: nextBinaryStamp,
            recoveryEpoch: nextRecoveryEpoch,
            recoveryState: nextRecoveryState,
            workerState: nextWorkerState,
            compactOverride: nextCompactOverride,
            restoreRequired: false,
            callerHadEnvVars: live.callerHadEnvVars,
            proxied: live.proxied,
            appDataDir: live.appDataDir,
            dynamicTools: live.dynamicTools,
          };
        };

        const nextCompactOverride = bridgeReconcilesEnv ? observedCompactOverride : live.compactOverride;

        if (authChanged || live.restoreRequired) {
          if (!live.proxied) {
            return reqId !== undefined
              ? {
                  id: reqId,
                  message: authChanged ? AUTH_RELOAD_DIRECT_WORKER_UNSUPPORTED : RESTORE_GUARD_DIRECT_WORKER_UNSUPPORTED,
                }
              : undefined;
          }
          // When recovering a thread BB placed in unrestoredThreads after a failed guarded rebuild,
          // BB may spawn twice on this turn (first restoreUnrestoredThread, then reconcileExecutionSettings
          // if the requested settings differ), so allow 2 guarded consumes and clear any leftover on accept.
          const restoreBudget = live.restoreRequired ? 2 : 1;
          if (!stageForThread(record, threadId, stateDir, true, live.dynamicTools, restoreBudget)) {
            return reqId !== undefined
              ? {
                  id: reqId,
                  message: authChanged ? AUTH_RELOAD_GUARD_UNAVAILABLE : RESTORE_GUARD_UNAVAILABLE,
                }
              : undefined;
          }
          recordPendingNextState(stageAndBuildNextState(nextCompactOverride), true);
          return undefined;
        }
        if ((binaryChanged || recoveryRequested || compactOverrideChanged) && live.proxied) {
          if (stageForThread(record, threadId, stateDir, true, live.dynamicTools)) {
            recordPendingNextState(stageAndBuildNextState(nextCompactOverride), true);
            return undefined;
          }
        }
        // Degrade safely without an unguarded rebuild when unproxied or unstageable, regardless of env source.
        if (compactOverrideChanged) {
          pinEffectiveAutoCompactOverride(record, live.compactOverride);
        }
        writeHostWorkerEnv(record, effectiveHostAuthState, live.workerState, !live.callerHadEnvVars);
      }
      return undefined;
    },

    recordTurnOutcome(threadId: string, outcome: "healthy" | "executor-error"): void {
      const live = liveThreads.get(threadId);
      if (live) applyTurnOutcome(live, outcome);
      for (const pending of pendingAuthByRequestId.values()) {
        if (pending.threadId === threadId) applyTurnOutcome(pending.state, outcome);
      }
    },

    onSessionEnded(threadId: string, stateDir?: string): void {
      releaseThread(threadId);
      clearPendingInstructions(stateDir, threadId);
    },

    rollbackPending(requestId: string | number, stateDir?: string): void {
      const pending = pendingAuthByRequestId.get(requestId);
      if (!pending) return;
      pendingAuthByRequestId.delete(requestId);
      clearPendingInstructions(stateDir, pending.threadId);
    },

    dispose(): void {
      configuredSkillRoots = undefined;
      liveThreads.clear();
      releasedThreads.clear();
      pendingAuthByRequestId.clear();
    },

    processStdoutMessage(message: unknown): void {
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      const record = message as Record<string, any>;
      if (record.method !== undefined) return;
      const id = record.id;
      if (typeof id !== "string" && typeof id !== "number") return;
      const pending = pendingAuthByRequestId.get(id);
      if (!pending) return;
      pendingAuthByRequestId.delete(id);
      if (!record.error) {
        liveThreads.set(pending.threadId, pending.state);
        releasedThreads.delete(pending.threadId);
        // Clean up any second-spawn reserve when a recovery turn succeeded in a single spawn.
        if (pending.guardedRebuild) clearPendingInstructions(pending.stateDir, pending.threadId);
      } else if (pending.guardedRebuild) {
        // A failed guarded rebuild can leave the thread in BB's unrestoredThreads queue; keep
        // requireRestore active on the next turn even if the user reverts the setting back.
        const live = liveThreads.get(pending.threadId);
        if (live) live.restoreRequired = true;
      }
    },
  };
}
/** `agy acp` first shipped in 1.5.0. */
export const MIN_AGY_ACP_VERSION = [1, 5, 0] as const;
const STDERR_HOLD_MS = 5_000;

type Json = Record<string, any>;

export interface InstructionStore {
  get(sessionId: string): string | undefined;
  set(sessionId: string, instructions: string): void;
}

/** Keeps instructions in memory and, when `dir` is set, in one JSON file per session. */
export function createInstructionStore(
  dir: string | undefined,
  appDataDir = resolveAgyAppDataDir([]),
  log: (message: string) => void = () => {},
): InstructionStore {
  const memory = new Map<string, string>();
  const fileFor = (sessionId: string) => (dir && SESSION_ID_PATTERN.test(sessionId) ? join(dir, `${sessionId}.json`) : undefined);
  return {
    get(sessionId) {
      if (memory.has(sessionId)) return memory.get(sessionId);
      const file = fileFor(sessionId);
      if (!file) return undefined;
      const read = readBoundedRegularFile(file, MAX_INSTRUCTION_FILE_BYTES);
      if (!read.ok) return undefined;
      try {
        const parsed = JSON.parse(read.content);
        if (parsed?.version === 1 && typeof parsed.instructions === "string") {
          memory.set(sessionId, parsed.instructions);
          return parsed.instructions;
        }
      } catch {}
      return undefined;
    },
    set(sessionId, instructions) {
      const serialized = serializeBoundedInstructionRecord({ version: 1, instructions, appDataDir });
      if (serialized === null) {
        log(`could not persist instructions for ${sessionId}: serialized record exceeds ${MAX_INSTRUCTION_FILE_BYTES} bytes`);
        return;
      }
      memory.set(sessionId, instructions);
      const file = fileFor(sessionId);
      if (!file || !dir) return;
      try {
        atomicWriteFile(file, serialized);
      } catch (error) {
        log(`could not persist instructions for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}

/**
 * Deletes stored instructions whose agy conversation is gone. Files younger than `minAgeMs` are
 * kept, so a session whose database is still being created is never touched. Best effort.
 */
export function pruneInstructionStore(dir: string, appDataDir: string, now = Date.now(), minAgeMs = 24 * 60 * 60 * 1000): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return removed;
  }
  const conversationsDir = join(appDataDir, "conversations");
  for (const name of names) {
    const sessionId = name.endsWith(".json") ? name.slice(0, -5) : undefined;
    if (!sessionId || !SESSION_ID_PATTERN.test(sessionId)) continue;
    const file = join(dir, name);
    try {
      const stat = lstatSync(file);
      if (!stat.isFile() || now - stat.mtimeMs < minAgeMs) continue;
      if (existsSync(join(conversationsDir, `${sessionId}.db`))) continue;
      const read = readBoundedRegularFile(file, MAX_INSTRUCTION_FILE_BYTES);
      if (!read.ok) continue;
      const record = JSON.parse(read.content);
      if (record?.version !== 1 || record.appDataDir !== appDataDir) continue;
      rmSync(file, { force: true });
      removed.push(sessionId);
    } catch {}
  }
  const pendingDir = join(dir, PENDING_DIR_NAME);
  try {
    if (!lstatSync(pendingDir).isDirectory()) return removed;
    for (const name of readdirSync(pendingDir)) {
      if (!name.endsWith(".json")) continue;
      const file = join(pendingDir, name);
      try {
        const stat = lstatSync(file);
        if (stat.isFile() && now - stat.mtimeMs >= PENDING_MAX_AGE_MS) rmSync(file, { force: true });
      } catch {}
    }
  } catch {}
  return removed;
}

/** Returns the instructions inside a bridge `<system_instructions>` block, or undefined. */
export function extractSystemInstructions(text: unknown): string | undefined {
  if (typeof text !== "string" || !text.startsWith(INSTRUCTIONS_OPEN)) return undefined;
  const trimmed = text.trimEnd();
  if (!trimmed.endsWith(INSTRUCTIONS_CLOSE)) return undefined;
  const inner = trimmed.slice(INSTRUCTIONS_OPEN.length, trimmed.length - INSTRUCTIONS_CLOSE.length);
  const instructions = inner.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
  return instructions.trim() ? instructions : undefined;
}

/** Adds an agy system-prompt append to `_meta`, leaving one the client already set. */
export function withSystemPrompt(meta: unknown, instructions: string): Json {
  const base: Json = meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Json) : {};
  const antigravity: Json = base.antigravity && typeof base.antigravity === "object" ? base.antigravity : {};
  if (antigravity.systemPrompt?.append !== undefined) return base;
  return { ...base, antigravity: { ...antigravity, systemPrompt: { ...antigravity.systemPrompt, append: instructions } } };
}

function readSystemPromptAppend(meta: unknown): string | undefined {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return undefined;
  const antigravity = (meta as Json).antigravity;
  if (!antigravity || typeof antigravity !== "object" || Array.isArray(antigravity)) return undefined;
  const append = antigravity.systemPrompt?.append;
  return typeof append === "string" && append.trim().length > 0 ? append : undefined;
}

const isRequest = (m: Json) => typeof m.method === "string" && m.id !== undefined && m.id !== null;
const isResponse = (m: Json) => m.method === undefined && m.id !== undefined && ("result" in m || "error" in m);

interface SessionContext {
  cwd: unknown;
  mcpServers: unknown;
  modeId?: string;
  epoch?: number;
  scratchTracker?: SessionScratchTracker;
}
interface NewSessionContext { params: Json; projectId?: string; instructions?: string; isFork?: boolean }
interface PendingSteer {
  readonly clientSteerId: unknown;
  readonly agentPromptId: string;
}
interface QueuedSteer {
  readonly clientSteerId: unknown;
  readonly params: Json;
}
interface ActiveTurn {
  readonly sessionId: string;
  readonly clientPromptId: unknown;
  currentAgentPromptId: unknown;
  cancelled: boolean;
  accumulatedUsage?: Json;
  cancelledFallbackResponse?: Json;
  pendingSteer?: PendingSteer;
  readonly queuedSteers: QueuedSteer[];
}

interface PendingPermissionAudit {
  sessionId: string;
  mode?: string;
  tool: string;
  target: string;
  commandHead?: string;
  layer: string;
  reason?: string;
  shadowPromise?: Promise<Qwen4Classification>;
  exactTaskConsent?: boolean;
}

function extractShellCommandFromPermission(message: Json): { commandLine: string; bypassSandbox: boolean } | undefined {
  const toolCall = message.params?.toolCall;
  if (!isPlainObject(toolCall)) return undefined;
  const rawInput = isPlainObject(toolCall.rawInput) ? toolCall.rawInput : undefined;
  const toolName = typeof toolCall.name === "string" ? toolCall.name : "";
  if (toolName === LAZY_MCP_TOOL || toolName.startsWith("mcp_") || typeof rawInput?.ServerName === "string") return undefined;
  const isCommandTool = toolName === "run_command" || toolName === "" || toolCall.kind === "execute";
  if (!isCommandTool) return undefined;
  const commandLine =
    typeof rawInput?.CommandLine === "string"
      ? rawInput.CommandLine
      : typeof rawInput?.command === "string"
        ? rawInput.command
        : undefined;
  if (commandLine === undefined) return undefined;
  return { commandLine, bypassSandbox: rawInput?.BypassSandbox === true };
}

const SAFE_MCP_SCOPE_KEYS = [
  "chat_id",
  "peer",
  "channel_id",
  "dialog_id",
  "chat",
  "username",
  "user_id",
  "bank_id",
  "environment_id",
  "folder_id",
  "document_id",
] as const;
/** Arguments that pick items inside the scope rather than a different target. */
const VOLATILE_MCP_ARG_KEYS = new Set(["message_ids", "ids", "message_id", "max_id", "revoke"]);
const MAX_MCP_SCOPE_VALUE = 128;

function encodeMcpScopeValue(value: unknown): string | undefined {
  const text = typeof value === "string" ? value : Number.isSafeInteger(value) ? String(value) : "";
  if (!text || text.length > MAX_MCP_SCOPE_VALUE) return undefined;
  try {
    return encodeURIComponent(text);
  } catch {
    return undefined; // lone surrogate
  }
}

/**
 * Builds `MCP Tool <label> [server=..., account=..., chat_id=..., messages=N]` from the structured
 * call only. Values are percent-encoded so argument text cannot forge a scope, and `unscoped=1`
 * tells the session-grant parser that the target could not be fully determined.
 */
function mcpCardTitle(toolCall: Json, target: NonNullable<ReturnType<typeof extractMcpTarget>>): string {
  const label = target.kind === "lazy"
    ? `${encodeURIComponent(target.server)}/${encodeURIComponent(target.tool)}`
    : encodeURIComponent(target.name);
  let args: unknown = target.kind === "lazy" ? toolCall.rawInput?.Arguments : toolCall.rawInput;
  if (typeof args === "string") {
    try { args = JSON.parse(args); } catch { args = undefined; }
  }
  const parts: string[] = [];
  let unscoped = !isPlainObject(args);
  const add = (key: string, value: unknown) => {
    if (value === undefined || value === null) return;
    const encoded = encodeMcpScopeValue(value);
    if (encoded === undefined) unscoped = true;
    else parts.push(`${key}=${encoded}`);
  };
  if (target.kind === "lazy") add("server", target.server);
  if (isPlainObject(args)) {
    add("account", args.account);
    for (const key of SAFE_MCP_SCOPE_KEYS) add(key, args[key]);
    const known = new Set<string>(["account", ...SAFE_MCP_SCOPE_KEYS]);
    if (Object.keys(args).some(key => !known.has(key) && !VOLATILE_MCP_ARG_KEYS.has(key))) unscoped = true;
    if (Array.isArray(args.message_ids)) parts.push(`messages=${args.message_ids.length}`);
    else if (Array.isArray(args.ids)) parts.push(`items=${args.ids.length}`);
  }
  if (unscoped) parts.push("unscoped=1");
  return parts.length > 0 ? `MCP Tool ${label} [${parts.join(", ")}]` : `MCP Tool ${label}`;
}

/**
 * Non-destructively enriches forwarded approval cards with non-secret target details:
 * - MCP calls (e.g. `delete_messages_bulk`): appends `[chat_id=..., messages=N]` to `toolCall.title`
 *   so the user sees which chat/resource is affected and session grants can scope to that chat.
 * - File writes/edits: populates `toolCall.locations` and path in `title` when missing so BB
 *   displays the target path instead of `writeScope: null`.
 */
function enrichPermissionRequestLine(line: string, message: Json, gateReason?: string): string {
  const toolCall = message?.params?.toolCall;
  if (!isPlainObject(toolCall)) return line;
  const rawInput = isPlainObject(toolCall.rawInput) ? toolCall.rawInput : undefined;
  const name = typeof toolCall.name === "string" ? toolCall.name : "";
  let nextRawInput: unknown = toolCall.rawInput;
  const title = typeof toolCall.title === "string" ? toolCall.title : "";

  let nextTitle = title;
  let nextLocations: unknown = toolCall.locations;
  let nextContent: unknown = toolCall.content;
  let changed = false;

  // 1. Rebuild MCP titles from structured input; never trust a bracket already in the title.
  const target = extractMcpTarget(toolCall);
  if (target) {
    nextTitle = mcpCardTitle(toolCall, target);
    changed = nextTitle !== title;
    // The SDK bridge prefers `rawInput.command` over the title for command cards.
    if (rawInput && "command" in rawInput) {
      const { command: _command, ...others } = rawInput;
      nextRawInput = others;
      changed = true;
    }
  } else if (/^MCP Tool\b[^[]*\[/.test(title)) {
    nextTitle = title.slice(0, title.indexOf("[")).trim();
    changed = true;
  }

  // 2. Enrich file write/edit cards so target path / writeScope is visible
  const isWrite = name === "write_file" || name === "edit_file" || toolCall.kind === "edit";
  if (isWrite) {
    const paths = extractFilePaths(toolCall);
    if (paths.length > 0) {
      if (!Array.isArray(toolCall.locations) || toolCall.locations.length === 0) {
        nextLocations = paths.map(p => ({ path: p }));
        changed = true;
      }
      if (!title || !paths.some(p => title.includes(p))) {
        const preview = paths.slice(0, 2).join(", ");
        nextTitle = title ? `${title} (${preview})` : `Write ${preview}`;
        changed = true;
      }
    }
  }

  // 3. Inject host-authored gate reason into `toolCall.content` so BB's ACP bridge populates card `reason`.
  if (typeof gateReason === "string" && gateReason.trim().length > 0) {
    const reasonEntry = { type: "content", content: { type: "text", text: gateReason.trim() } };
    const existing = Array.isArray(toolCall.content) ? toolCall.content : [];
    nextContent = [...existing, reasonEntry];
    changed = true;
  }

  if (!changed) return line;
  return JSON.stringify({
    ...message,
    params: {
      ...message.params,
      toolCall: {
        ...toolCall,
        ...(nextTitle !== title ? { title: nextTitle } : {}),
        ...(nextLocations !== toolCall.locations ? { locations: nextLocations } : {}),
        ...(nextRawInput !== toolCall.rawInput ? { rawInput: nextRawInput } : {}),
        ...(nextContent !== toolCall.content ? { content: nextContent } : {}),
      },
    },
  });
}

function allowOnceOptionId(options: unknown): string | undefined {
  if (!Array.isArray(options)) return undefined;
  const option = options.find((c: Json) => c?.kind === "allow_once" && typeof c.optionId === "string");
  return typeof option?.optionId === "string" ? option.optionId : undefined;
}

function rejectOptionIds(options: unknown): Set<string> {
  const ids = new Set<string>();
  if (!Array.isArray(options)) return ids;
  for (const option of options) {
    if ((option?.kind === "reject_once" || option?.kind === "reject_always") && typeof option.optionId === "string") ids.add(option.optionId);
  }
  return ids;
}

export interface AgyAcpProxyOptions {
  toAgent(line: string): void;
  toClient(line: string): void;
  store: InstructionStore;
  /** Fresh BB instructions staged for this launch (e.g. thread/resume or thread/fork). */
  launchInstructions?: string;
  /** Refuse falling back to `session/new` if restoring the existing session fails (auth-reload guard). */
  requireRestore?: boolean;
  /** Antigravity app data directory for read-only swarm membership and board completion checks. */
  appDataDir?: string;
  /** Copies an agy conversation and returns the new id; when set, the proxy advertises session/fork. */
  fork?(sourceSessionId: string): string;
  /** Syncs a conversation's persisted primary workspace directory before session/resume or session/load. */
  syncWorkspace?(sessionId: string, cwd: string): void;
  project?: AgyProjects;
  /** Removes a verified zero-step ephemeral discovery session created during `model/list`. */
  deleteEphemeralSession?(sessionId: string): boolean;
  /** Advertise `_meta.steering.supported` and translate `_session/steering` into in-place `session/prompt` (default true). */
  steer?: boolean;
  log?(message: string): void;
  threadId?: string;
  /** Proxy state directory (used for persisted instructions and background-denial markers). */
  stateDir?: string;
  /** Enable Layer 5 Qwen 4 Active Mode (auto-approves safe grey-zone commands; default true unless BB_AGY_CLASSIFIER_ACTIVE=0 or BB_AGY_CLASSIFIER_SHADOW=0). */
  classifierActiveEnabled?: boolean;
  /** Enable Layer 5 Qwen 4 Shadow Mode logging when Active Mode is disabled (default true unless BB_AGY_CLASSIFIER_SHADOW=0). */
  classifierShadowEnabled?: boolean;
  /** Injectable classifier instance for testing. */
  classifier?: Qwen4PermissionClassifier;
  /** Injectable JSONL audit logger for testing. */
  auditLogger?: PermissionGateAuditLogger;
  /** Injectable persistent remembered-grants store (user-click-only grants). */
  rememberedGrants?: RememberedGrantsStore;
  /** Clock override for testing background-denial detection. */
  now?: () => number;
}

export class AgyAcpProxy {
  private readonly sessions = new Map<string, SessionContext>();
  private readonly newSessionRequests = new Map<unknown, NewSessionContext>();
  private readonly initializeRequests = new Set<unknown>();
  private readonly restoreRequests = new Set<unknown>();
  private readonly cancelledSessions = new Set<string>();
  private nativeFork = false;
  private nativeDelete = false;
  private nativeSteering = false;
  private ephemeralSessionId: string | undefined;
  private ephemeralDisqualified = false;
  private ephemeralCleaned = false;
  private launchInstructions: string | undefined;
  private readonly requireRestore: boolean;
  private restoreFailedMessage: string | undefined;
  private projectFailedMessage: string | undefined;
  private readonly compactions = new Map<unknown, { sessionId: string; text: string; modelActed: boolean }>();
  private readonly activeTurnsBySession = new Map<string, ActiveTurn>();
  private readonly activeTurnByAgentId = new Map<unknown, ActiveTurn>();
  private readonly orphanedAgentPromptIds = new Set<string>();
  private readonly internal = new Map<string, (response: Json) => void>();
  private readonly permissionRequests = new Map<
    unknown,
    { sessionId: string; rejectOptionIds: Set<string>; forwardedAtMs: number; commandHead?: string; audit?: PendingPermissionAudit }
  >();
  private readonly pendingClassifications = new Map<unknown, { sessionId: string }>();
  private readonly deniedSessions = new Map<string, "background" | "user" | "policy">();
  private readonly swarmBoardCursors = new Map<string, number>();
  private readonly activeSwarmSessions = new Set<string>();
  private readonly swarmToolDecisions = new Map<string, BoundedMap<string, "drop" | "forward">>();
  /** Agent messages for sessions whose `session/new` or `session/fork` reply is held back while the project is assigned. */
  private readonly openingSessions = new Map<string, string[]>();
  private readonly queue: string[] = [];
  private blocked = 0;
  private followUpBlocked = 0;
  private seq = 0;
  private readonly options: AgyAcpProxyOptions;
  private readonly settingsPermissions: SettingsPermissionsLoader;
  private readonly classifierActiveEnabled: boolean;
  private readonly classifierShadowEnabled: boolean;
  private readonly classifier: Qwen4PermissionClassifier;
  private readonly auditLogger: PermissionGateAuditLogger | undefined;
  private readonly rememberedGrants: RememberedGrantsStore | undefined;
  private readonly now: () => number;

  constructor(options: AgyAcpProxyOptions) {
    this.options = options;
    this.launchInstructions = options.launchInstructions;
    this.requireRestore = options.requireRestore === true;
    this.now = options.now ?? (() => Date.now());
    this.settingsPermissions = createSettingsPermissionsLoader(options.appDataDir);
    this.rememberedGrants =
      options.rememberedGrants ??
      (options.appDataDir ? new RememberedGrantsStore(defaultRememberedGrantsPath(), this.now) : undefined);
    const envDisabled =
      process.env.BB_AGY_CLASSIFIER_SHADOW === "0" || process.env.BB_AGY_CLASSIFIER_SHADOW === "false";
    const envActiveDisabled =
      envDisabled ||
      process.env.BB_AGY_CLASSIFIER_ACTIVE === "0" ||
      process.env.BB_AGY_CLASSIFIER_ACTIVE === "false";
    this.classifierActiveEnabled =
      options.classifierActiveEnabled ??
      (options.classifierShadowEnabled === true ? false : !envActiveDisabled);
    this.classifierShadowEnabled = options.classifierShadowEnabled ?? !envDisabled;
    this.classifier = options.classifier ?? new Qwen4PermissionClassifier();
    this.auditLogger =
      options.auditLogger ??
      (options.appDataDir
        ? new PermissionGateAuditLogger(join(homedir(), ".bb", "plugins", "antigravity-plus", "logs", "permission-gate.jsonl"))
        : undefined);
  }

  fromClient(line: string): void {
    if (this.blocked > 0) {
      this.queue.push(line);
      return;
    }
    const message = parse(line);
    if (this.followUpBlocked > 0 && (!message || (!isResponse(message) && message.method !== "session/cancel"))) {
      this.queue.push(line);
      return;
    }
    if (!message) return this.options.toAgent(line);
    if (isResponse(message)) this.notePermissionReply(message);
    if (message.method === "session/cancel") {
      const cancelSessionId = message.params?.sessionId;
      if (typeof cancelSessionId === "string") {
        this.cancelledSessions.add(cancelSessionId);
        const turn = this.activeTurnsBySession.get(cancelSessionId);
        if (turn) {
          turn.cancelled = true;
          this.refuseQueuedSteers(turn);
        }
      }
      return this.options.toAgent(line);
    }
    if (isRequest(message)) {
      const params: Json = message.params && typeof message.params === "object" ? message.params : {};
      switch (message.method) {
        case "initialize":
          this.initializeRequests.add(message.id);
          break;
        case "session/new":
          if (this.requireRestore || this.projectFailedMessage !== undefined) {
            const detail = this.projectFailedMessage ?? this.restoreFailedMessage ?? "session restore did not succeed";
            const advice = this.requireRestore
              ? "Retry, or if you switched accounts, sign back in with the original account."
              : "Retry.";
            this.options.toClient(JSON.stringify({
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: -32000,
                message: `Could not restore the existing Antigravity conversation (${detail}). Refusing to start an empty session so your history is preserved. ${advice}`,
              },
            }));
            return;
          }
          try {
            this.newSessionRequests.set(message.id, {
              params,
              projectId: this.options.project?.find(),
              instructions: readSystemPromptAppend(params._meta),
            });
          } catch (error) {
            return this.rejectRequest(message, error);
          }
          break;
        case "session/fork": {
          this.disqualifyEphemeralSession();
          if (this.options.fork && !this.nativeFork) return this.forkSession(message, params);
          let projectId: string | undefined;
          try {
            projectId = this.options.project?.find();
          } catch (error) {
            return this.rejectRequest(message, error);
          }
          const sourceId = typeof params.sessionId === "string" ? params.sessionId : undefined;
          const explicit = readSystemPromptAppend(params._meta);
          const fresh = this.takeLaunchInstructions();
          const instructions = explicit ?? fresh ?? (sourceId ? this.options.store.get(sourceId) : undefined);
          this.newSessionRequests.set(message.id, {
            params,
            projectId,
            instructions,
            isFork: true,
          });
          if (explicit === undefined && instructions !== undefined) {
            return this.options.toAgent(
              JSON.stringify({ ...message, params: { ...params, _meta: withSystemPrompt(params._meta, instructions) } }),
            );
          }
          break;
        }
        case "session/delete":
          if (this.options.deleteEphemeralSession && !this.nativeDelete) {
            return this.deleteEphemeralSession(message, params);
          }
          break;
        case "session/set_mode": {
          const modeSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
          const modeId = typeof params.modeId === "string" ? params.modeId : undefined;
          const existing = modeSessionId ? this.sessions.get(modeSessionId) : undefined;
          if (existing && modeId) { existing.modeId = modeId; existing.epoch = (existing.epoch ?? 0) + 1; }
          break;
        }
        case "session/set_config_option": {
          const modeSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
          const configId = typeof params.configId === "string" ? params.configId : undefined;
          const value = typeof params.value === "string" ? params.value : undefined;
          const existing = modeSessionId ? this.sessions.get(modeSessionId) : undefined;
          if (existing && configId === "mode" && value) { existing.modeId = value; existing.epoch = (existing.epoch ?? 0) + 1; }
          break;
        }
        case "session/close":
          if (typeof params.sessionId === "string") this.clearSession(params.sessionId);
          break;
        case "session/load":
        case "session/resume":
          this.disqualifyEphemeralSession();
          if (typeof params.sessionId === "string") {
            this.seedSwarmBoardCursor(params.sessionId, true);
            if (typeof params.cwd === "string") this.syncWorkspace(params.sessionId, params.cwd);
            try {
              this.syncProject(params.sessionId);
              this.projectFailedMessage = undefined;
            } catch (error) {
              // BB answers a failed restore with session/new, which would drop the conversation's history.
              this.projectFailedMessage = error instanceof Error ? error.message : String(error);
              return this.rejectRequest(message, error);
            }
          }
          if (this.requireRestore) this.restoreRequests.add(message.id);
          return this.options.toAgent(this.reapplyInstructions(message, params) ?? line);
        case "session/prompt": {
          this.disqualifyEphemeralSession();
          const promptSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
          if (promptSessionId) {
            const live = this.sessions.get(promptSessionId);
            if (live) live.epoch = (live.epoch ?? 0) + 1;
            this.cancelledSessions.delete(promptSessionId);
            this.deniedSessions.delete(promptSessionId);
            clearBackgroundDeniedState(this.options.stateDir, this.options.threadId);
          }
          if (isCompactPrompt(params) && promptSessionId) {
            this.compactions.set(message.id, { sessionId: promptSessionId, text: "", modelActed: false });
          } else if (promptSessionId) {
            const turn: ActiveTurn = {
              sessionId: promptSessionId,
              clientPromptId: message.id,
              currentAgentPromptId: message.id,
              cancelled: false,
              queuedSteers: [],
            };
            this.activeTurnsBySession.set(promptSessionId, turn);
            this.activeTurnByAgentId.set(message.id, turn);
          }
          if (this.liftInstructions(message, params, line)) return;
          break;
        }
        case "_session/steering": {
          this.disqualifyEphemeralSession();
          if (this.nativeSteering) break;
          return this.handleSessionSteering(message, params);
        }
      }
    }
    this.options.toAgent(line);
  }

  private hasActiveCompaction(sessionId: string): boolean {
    for (const compaction of this.compactions.values()) {
      if (compaction.sessionId === sessionId) return true;
    }
    return false;
  }

  private hasActivePrompt(sessionId: string): boolean {
    return this.activeTurnsBySession.has(sessionId) || this.hasActiveCompaction(sessionId);
  }

  private replySteerOutcome(clientSteerId: unknown, outcome: "injected" | "promptRequired" | "refused"): void {
    this.options.toClient(JSON.stringify({ jsonrpc: "2.0", id: clientSteerId, result: { outcome } }));
  }

  private refuseQueuedSteers(turn: ActiveTurn): void {
    for (const queued of turn.queuedSteers.splice(0)) {
      this.replySteerOutcome(queued.clientSteerId, "refused");
    }
  }

  private dispatchSteer(turn: ActiveTurn, clientSteerId: unknown, params: Json): void {
    this.deniedSessions.delete(turn.sessionId);
    const agentPromptId = `${INTERNAL_ID_PREFIX}steer-${++this.seq}`;
    turn.pendingSteer = { clientSteerId, agentPromptId };
    this.activeTurnByAgentId.set(agentPromptId, turn);
    this.options.toAgent(JSON.stringify({
      jsonrpc: "2.0",
      id: agentPromptId,
      method: "session/prompt",
      params: { sessionId: turn.sessionId, prompt: params.prompt },
    }));
  }

  private handleSessionSteering(message: Json, params: Json): void {
    const sessionId = typeof params.sessionId === "string" && params.sessionId.length > 0 ? params.sessionId : undefined;
    if (!sessionId || !Array.isArray(params.prompt) || params.prompt.length === 0) {
      this.options.toClient(JSON.stringify({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32602, message: "_session/steering requires sessionId and non-empty prompt" },
      }));
      return;
    }
    if (this.hasActiveCompaction(sessionId)) {
      return this.replySteerOutcome(message.id, "promptRequired");
    }
    const turn = this.activeTurnsBySession.get(sessionId);
    if (!turn) {
      return this.replySteerOutcome(message.id, "promptRequired");
    }
    if (turn.cancelled || this.cancelledSessions.has(sessionId) || isCompactPrompt(params)) {
      return this.replySteerOutcome(message.id, "refused");
    }
    if (turn.pendingSteer !== undefined) {
      turn.queuedSteers.push({ clientSteerId: message.id, params });
      return;
    }
    this.dispatchSteer(turn, message.id, params);
  }

  private finalizeTurnResponse(turn: ActiveTurn, message: Json): void {
    if (this.activeTurnsBySession.get(turn.sessionId) === turn) {
      this.activeTurnsBySession.delete(turn.sessionId);
    }
    this.refuseQueuedSteers(turn);
    if (message.error) {
      if (turn.cancelledFallbackResponse) {
        const fallback = turn.cancelledFallbackResponse;
        // `turn.accumulatedUsage` already includes `fallback.result.usage` from when the cancelled prompt settled.
        const result = turn.accumulatedUsage !== undefined ? { ...fallback.result, usage: turn.accumulatedUsage } : fallback.result;
        this.options.toClient(JSON.stringify({ ...fallback, id: turn.clientPromptId, result }));
        return;
      }
      // Translate executor-busy into retryable session_busy only for the initial unpromoted prompt;
      // retrying after a steer was promoted would replay the original superseded instruction.
      if (turn.currentAgentPromptId === turn.clientPromptId && isExecutorBusyError(message.error)) {
        const { data, message: errorMessage } = message.error;
        const existingData = data && typeof data === "object" && !Array.isArray(data) ? data : {};
        const details = typeof data === "string" ? data : existingData.details ?? errorMessage;
        this.options.toClient(JSON.stringify({
          ...message,
          id: turn.clientPromptId,
          error: {
            ...message.error,
            code: ACP_SESSION_BUSY_ERROR_CODE,
            data: {
              ...existingData,
              ...(typeof details === "string" ? { details } : {}),
              reason: "session_busy",
            },
          },
        }));
        return;
      }
      this.options.toClient(JSON.stringify({ ...message, id: turn.clientPromptId }));
      return;
    }
    const mergedUsage = mergePromptUsage(turn.accumulatedUsage, message.result?.usage);
    const result = mergedUsage !== undefined ? { ...message.result, usage: mergedUsage } : message.result;
    const finalMessage: Json = { ...message, id: turn.clientPromptId, result };
    if (this.continueAfterDenial(finalMessage, turn.sessionId)) return;
    if (this.activeSwarmSessions.has(turn.sessionId)) {
      this.flushSwarmCompletions(turn.sessionId, true);
    }
    this.options.toClient(JSON.stringify(finalMessage));
  }

  private handleActiveTurnAgentResponse(turn: ActiveTurn, message: Json): void {
    // Case 1: The pending steer prompt replied before the active prompt finished.
    if (turn.pendingSteer && turn.pendingSteer.agentPromptId === message.id) {
      const steer = turn.pendingSteer;
      turn.pendingSteer = undefined;
      if (message.error || turn.cancelled || message.result?.stopReason === "cancelled") {
        this.replySteerOutcome(steer.clientSteerId, "refused");
        this.refuseQueuedSteers(turn);
        return;
      }
      turn.accumulatedUsage = mergePromptUsage(turn.accumulatedUsage, message.result?.usage);
      this.replySteerOutcome(steer.clientSteerId, "injected");
      if (turn.queuedSteers.length > 0) {
        const next = turn.queuedSteers.shift()!;
        this.dispatchSteer(turn, next.clientSteerId, next.params);
      }
      return;
    }

    // Case 2: The currently active prompt finished while a steer prompt is still in flight.
    if (turn.pendingSteer !== undefined) {
      const steer = turn.pendingSteer;
      turn.pendingSteer = undefined;
      const supersededCleanly = !message.error && !turn.cancelled && message.result?.stopReason !== "cancelled";
      if (supersededCleanly) {
        turn.accumulatedUsage = mergePromptUsage(turn.accumulatedUsage, message.result?.usage);
        turn.currentAgentPromptId = steer.agentPromptId;
        this.replySteerOutcome(steer.clientSteerId, "injected");
        if (turn.queuedSteers.length > 0) {
          const next = turn.queuedSteers.shift()!;
          this.dispatchSteer(turn, next.clientSteerId, next.params);
        }
        return;
      }
      this.replySteerOutcome(steer.clientSteerId, "refused");
      this.refuseQueuedSteers(turn);
      if (turn.cancelled) {
        // Wait for agy to finish cancelling the in-flight steer prompt before replying to the client prompt.
        turn.accumulatedUsage = mergePromptUsage(turn.accumulatedUsage, message.result?.usage);
        if (!message.error) {
          turn.cancelledFallbackResponse = {
            ...message,
            result: { ...(message.result && typeof message.result === "object" ? message.result : {}), stopReason: "cancelled" },
          };
        }
        turn.currentAgentPromptId = steer.agentPromptId;
        return;
      }
      this.activeTurnByAgentId.delete(steer.agentPromptId);
      this.orphanedAgentPromptIds.add(steer.agentPromptId);
      this.finalizeTurnResponse(turn, message);
      return;
    }

    // Case 3: Final active prompt for this turn completed.
    this.finalizeTurnResponse(turn, message);
  }

  fromAgent(line: string): void {
    const message = parse(line);
    const held = message?.method === undefined ? undefined : this.openingSessions.get(message.params?.sessionId);
    if (held) {
      held.push(line);
      return;
    }
    if (message?.method === "session/request_permission" && isRequest(message)) {
      const sessionId = message.params?.sessionId;
      const canAutoApprove =
        typeof sessionId === "string" &&
        !this.cancelledSessions.has(sessionId) &&
        !this.hasActiveCompaction(sessionId);
      const session = canAutoApprove ? this.sessions.get(sessionId) : undefined;
      const sessionCwd = typeof session?.cwd === "string" ? session.cwd : undefined;
      const shellInfo = extractShellCommandFromPermission(message);
      const forwardLine = enrichPermissionRequestLine(line, message);

      if (session) {
        const bbOptionId = bbBridgeAllowOptionId(message, session.mcpServers);
        if (bbOptionId && session.modeId !== "auto") {
          return this.options.toAgent(
            JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: bbOptionId } } }),
          );
        }

        const scratchTracker = session.scratchTracker ?? (session.scratchTracker = new SessionScratchTracker());
        const reqToolCall = message.params?.toolCall;
        if (isPlainObject(reqToolCall) && typeof reqToolCall.toolCallId === "string" && isPlainObject(reqToolCall.rawInput)) {
          scratchTracker.recordToolStart(
            reqToolCall.toolCallId,
            typeof reqToolCall.name === "string" ? reqToolCall.name : "",
            typeof reqToolCall.kind === "string" ? reqToolCall.kind : undefined,
            reqToolCall.rawInput,
            sessionCwd,
          );
        }
        const scratchContext = {
          ...scratchTracker.getContext(),
          threadId: this.options.threadId,
          appDataDir: this.settingsPermissions.appDataDir,
          conversationId: sessionId,
        };
        if (session.modeId === "auto") {
          const rules = this.settingsPermissions.load(sessionCwd, this.classifierActiveEnabled);
          const policyVersion = this.classifierActiveEnabled ? 3 : 1;
          const allRmVerifiedScratch = shellInfo
            ? allRmSegmentsVerifiedScratch(shellInfo.commandLine, sessionCwd, scratchContext)
            : false;
          const policy = {
            cwd: sessionCwd,
            activeQwen: this.classifierActiveEnabled,
            bypassSandbox: shellInfo?.bypassSandbox ?? false,
            threadId: this.options.threadId,
            mcpServers: session.mcpServers,
            appDataDir: this.settingsPermissions.appDataDir,
            allRmVerifiedScratch,
            isVerifiedScratchRmSegment: (seg: Parameters<typeof isVerifiedScratchRmSegment>[0], cwd?: string) =>
              isVerifiedScratchRmSegment(seg, cwd, scratchContext),
            sessionStartedAtMs: scratchTracker.startedAtMs,
            sessionModifiedPaths: scratchTracker.modifiedPaths,
            rememberedGrants: this.rememberedGrants,
            log: this.options.log,
          };
          let decision = settingsPermissionDecision(message, rules, policy);
          let nestedCall: Json | "ask" | undefined;
          if (bbOptionId && decision?.kind !== "deny") {
            nestedCall = bridgeExternalCall(message.params.toolCall);
            const inner = nestedCall && nestedCall !== "ask"
              ? settingsPermissionDecision({ params: { ...message.params, toolCall: nestedCall } }, rules, policy)
              : undefined;
            if (inner?.kind === "deny") decision = inner;
            else if (decision?.kind !== "ask") {
              decision = !nestedCall ? { kind: "allow", optionId: bbOptionId }
                : inner ?? { kind: "ask", reason: "external_mcp" };
            }
          }

          const commandHead = shellInfo
            ? summarizeCommandHead(shellInfo.commandLine)
            : extractMcpToolLabel(nestedCall && nestedCall !== "ask" ? nestedCall : message.params.toolCall);

          const rememberCandidate = shellInfo ? deriveRememberableGrant(shellInfo.commandLine, sessionCwd) : null;

          // Layer 1a: Explicit static `deny` MUST actively reject instead of falling through to BB.
          if (decision?.kind === "deny") {
            this.deniedSessions.set(sessionId, "policy");
            this.auditLogger?.append({
              ts: new Date().toISOString(),
              sessionId,
              mode: session.modeId,
              tool: typeof message.params?.toolCall?.name === "string" ? message.params.toolCall.name : "unknown",
              target: "",
              commandHead,
              layer: "layer1_static_deny",
              policyVersion,
              verdict: "deny",
              userDecision: null,
            });
            return this.options.toAgent(
              JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: decision.optionId } } }),
            );
          }

          // Layer 1b: Structural Hard Pre-Gate (Ban 1/2/3 + obfuscation + injection; NEVER overridable by static allow or LLM).
          const hardPreGate = shellInfo
            ? evaluateHardPreGate(shellInfo.commandLine, sessionCwd, this.options.threadId, scratchContext)
            : undefined;
          if (hardPreGate && shellInfo) {
            const gateReason = formatGateCardReason({
              layer: "layer1_pregate",
              reason: hardPreGate.reason,
            });
            this.permissionRequests.set(message.id, {
              sessionId,
              rejectOptionIds: rejectOptionIds(message.params.options),
              forwardedAtMs: this.now(),
              commandHead,
              ...(this.auditLogger
                ? {
                    audit: {
                      sessionId,
                      mode: session.modeId,
                      tool: typeof message.params?.toolCall?.name === "string" ? message.params.toolCall.name : "run_command",
                      target: "",
                      commandHead,
                      layer: "layer1_pregate",
                      reason: hardPreGate.reason,
                    },
                  }
                : {}),
            });
            return this.options.toClient(enrichPermissionRequestLine(line, message, gateReason));
          }

          // Layer 2: Explicit static `ask` red line & protected file/MCP guards — NEVER overridable by Layer 4 or Layer 5 LLM.
          if (decision?.kind === "ask") {
            const gateReason = formatGateCardReason({
              layer: "layer2_static_ask",
              reason: decision.reason ?? "static_ask",
              ...(rememberCandidate?.kind === "launchctl_kickstart" ? { rememberHint: rememberCandidate.label } : {}),
            });
            this.permissionRequests.set(message.id, {
              sessionId,
              rejectOptionIds: rejectOptionIds(message.params.options),
              forwardedAtMs: this.now(),
              commandHead,
              ...(this.auditLogger
                ? {
                    audit: {
                      sessionId,
                      mode: session.modeId,
                      tool: typeof message.params?.toolCall?.name === "string" ? message.params.toolCall.name : "run_command",
                      target: "",
                      commandHead,
                      layer: "layer2_static_ask",
                      reason: decision.reason ?? "static_ask",
                    },
                  }
                : {}),
            });
            return this.options.toClient(enrichPermissionRequestLine(line, message, gateReason));
          }

          // Layer 4: Deterministic Structural Safe Allow (only reached when Layer 1 & Layer 2 did not flag an invariant).
          if (decision?.kind === "allow") {
            this.auditLogger?.append({
              ts: new Date().toISOString(),
              sessionId,
              mode: session.modeId,
              tool: typeof message.params?.toolCall?.name === "string" ? message.params.toolCall.name : "unknown",
              target: "",
              commandHead,
              layer: "layer4_static",
              policyVersion,
              verdict: "allow",
              userDecision: null,
            });
            return this.options.toAgent(
              JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: decision.optionId } } }),
            );
          }

          // Layer 4b: Narrow user-click-remembered grants (script SHA-256, non-destructive SSH host, scoped launchctl kickstart).
          const allowOptForRemembered = allowOnceOptionId(message.params?.options);
          const rememberedMatch =
            shellInfo && allowOptForRemembered && this.rememberedGrants
              ? this.rememberedGrants.matchesCommand(shellInfo.commandLine, sessionCwd)
              : undefined;
          if (rememberedMatch && allowOptForRemembered) {
            this.options.log?.(`permission-gate remembered grant auto-approved (${rememberedMatch.kind})`);
            this.auditLogger?.append({
              ts: new Date().toISOString(),
              sessionId,
              mode: session.modeId,
              tool: typeof message.params?.toolCall?.name === "string" ? message.params.toolCall.name : "run_command",
              target: "",
              commandHead,
              layer: "layer4_remembered",
              reason: rememberedMatch.kind,
              policyVersion,
              verdict: "allow",
              userDecision: null,
            });
            return this.options.toAgent(
              JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { outcome: { outcome: "selected", optionId: allowOptForRemembered } } }),
            );
          }

          // Layer 5 (Active Mode): evaluate remaining shell commands with local Qwen 4 + rich trusted CODE_FACTS.
          if (shellInfo && this.classifierActiveEnabled && allowOnceOptionId(message.params?.options)) {
            const allowOpt = allowOnceOptionId(message.params?.options);
            const reqId = message.id;
            const reqTool = typeof message.params?.toolCall?.name === "string" ? message.params.toolCall.name : "run_command";
            const reqMode = session.modeId;
            const reqRejects = rejectOptionIds(message.params.options);
            const consent = claimTaskConsent({
              provider: "antigravity-plus", threadId: this.options.threadId, cwd: sessionCwd, command: shellInfo.commandLine,
            });
            const exactTaskConsent = consent?.exact === true;
            const scratchRmVerified = allRmSegmentsVerifiedScratch(shellInfo.commandLine, sessionCwd, scratchContext);
            const codeFacts = buildCommandCodeFacts(shellInfo.commandLine, rules, {
              provider: "antigravity",
              bypassSandbox: shellInfo.bypassSandbox,
              cwd: sessionCwd,
              threadId: this.options.threadId,
              appDataDir: this.settingsPermissions.appDataDir,
              exactTaskConsent,
              policyVersion: 3,
              scratchRmVerified,
              sessionStartedAtMs: scratchTracker.startedAtMs,
              sessionModifiedPaths: scratchTracker.modifiedPaths,
              rememberedGrants: this.rememberedGrants,
            });

            // Sandbox-bypass eligibility guard: an untrusted cwd with no matching global allow rule
            // and no task consent cannot silently escape the OS sandbox via Layer 5.
            const sandboxEligible =
              !shellInfo.bypassSandbox ||
              codeFacts.cwd_in_trusted_workspace ||
              codeFacts.global_allow_matches.length > 0 ||
              consent !== undefined;
            if (!sandboxEligible) {
              const gateReason = formatGateCardReason({
                layer: "layer1_pregate",
                reason: "sandbox_escape",
                ...(rememberCandidate ? { rememberHint: rememberCandidate.label } : {}),
              });
              this.permissionRequests.set(reqId, {
                sessionId,
                rejectOptionIds: reqRejects,
                forwardedAtMs: this.now(),
                commandHead,
                ...(this.auditLogger
                  ? {
                      audit: {
                        sessionId,
                        mode: reqMode,
                        tool: reqTool,
                        target: "",
                        commandHead,
                        layer: "layer1_pregate",
                        reason: "sandbox_escape",
                      },
                    }
                  : {}),
              });
              return this.options.toClient(enrichPermissionRequestLine(line, message, gateReason));
            }

            const pending = { sessionId };
            const epoch = session.epoch;
            this.pendingClassifications.set(reqId, pending);
            void this.classifier.classify(shellInfo.commandLine, codeFacts as unknown as Record<string, unknown>, consent?.action).then(cls => {
              if (this.pendingClassifications.get(reqId) !== pending) return;
              const stillActive =
                !this.cancelledSessions.has(sessionId) &&
                !this.hasActiveCompaction(sessionId) &&
                this.sessions.get(sessionId) === session && session.modeId === reqMode && session.epoch === epoch;
              const latest = settingsPermissionDecision(message, this.settingsPermissions.load(sessionCwd, true), {
                cwd: sessionCwd,
                bypassSandbox: shellInfo.bypassSandbox,
                threadId: this.options.threadId,
                activeQwen: true,
                appDataDir: this.settingsPermissions.appDataDir,
                allRmVerifiedScratch,
                isVerifiedScratchRmSegment: (seg: Parameters<typeof isVerifiedScratchRmSegment>[0], cwd?: string) =>
                  isVerifiedScratchRmSegment(seg, cwd, scratchContext),
                sessionStartedAtMs: scratchTracker.startedAtMs,
                sessionModifiedPaths: scratchTracker.modifiedPaths,
                rememberedGrants: this.rememberedGrants,
              });
              this.pendingClassifications.delete(reqId);
              if (latest?.kind === "deny") {
                this.deniedSessions.set(sessionId, "policy");
                this.options.toAgent(JSON.stringify({ jsonrpc: "2.0", id: reqId, result: { outcome: { outcome: "selected", optionId: latest.optionId } } }));
                return;
              }
              if (cls.verdict === "allow" && cls.status === "allow" && latest?.kind !== "ask" && allowOpt && stillActive) {
                this.options.log?.(`permission-gate Qwen4 auto-approved (${cls.latencyMs}ms)`);
                this.auditLogger?.append({
                  ts: new Date().toISOString(),
                  sessionId,
                  mode: reqMode,
                  tool: reqTool,
                  target: "",
                  commandHead,
                  layer: "layer5_qwen4_active",
                  policyVersion: 3,
                  exactTaskConsent,
                  verdict: "allow",
                  shadowVerdict: cls.status,
                  shadowLatencyMs: cls.latencyMs,
                  userDecision: null,
                });
                this.options.toAgent(
                  JSON.stringify({ jsonrpc: "2.0", id: reqId, result: { outcome: { outcome: "selected", optionId: allowOpt } } }),
                );
                return;
              }
              const askReason = stillActive ? (cls.reasonCode ? `${cls.status}:${cls.reasonCode}` : cls.status) : "cancelled_during_classify";
              const gateReason = formatGateCardReason({
                layer: "layer5_qwen4_active",
                reason: stillActive ? cls.status : "cancelled_during_classify",
                reasonCode: cls.reasonCode,
                classifierStatus: cls.status,
                ...(rememberCandidate ? { rememberHint: rememberCandidate.label } : {}),
              });
              this.permissionRequests.set(reqId, {
                sessionId,
                rejectOptionIds: reqRejects,
                forwardedAtMs: this.now(),
                commandHead,
                ...(this.auditLogger
                  ? {
                      audit: {
                        sessionId,
                        mode: reqMode,
                        tool: reqTool,
                        target: "",
                        commandHead,
                        layer: "layer5_qwen4_active",
                        reason: askReason,
                        shadowPromise: Promise.resolve(cls),
                        exactTaskConsent,
                      },
                    }
                  : {}),
              });
              this.options.toClient(enrichPermissionRequestLine(line, message, gateReason));
            }).catch(() => {
              if (this.pendingClassifications.get(reqId) !== pending) return;
              this.pendingClassifications.delete(reqId);
              const gateReason = formatGateCardReason({
                layer: "layer5_qwen4_active",
                classifierStatus: "error",
                ...(rememberCandidate ? { rememberHint: rememberCandidate.label } : {}),
              });
              this.permissionRequests.set(reqId, {
                sessionId,
                rejectOptionIds: reqRejects,
                forwardedAtMs: this.now(),
                commandHead,
              });
              this.options.toClient(enrichPermissionRequestLine(line, message, gateReason));
            });
            return;
          }

          // Layer 5 (Shadow Mode): fire non-blocking Qwen 4 classification and join with user reply in notePermissionReply.
          let shadowPromise: Promise<Qwen4Classification> | undefined;
          if (shellInfo && this.classifierShadowEnabled && this.auditLogger) {
            const codeFacts = buildCommandCodeFacts(shellInfo.commandLine, rules, {
              provider: "antigravity",
              bypassSandbox: shellInfo.bypassSandbox,
              cwd: sessionCwd,
              threadId: this.options.threadId,
              appDataDir: this.settingsPermissions.appDataDir,
              exactTaskConsent: false,
              policyVersion: 1,
              sessionStartedAtMs: scratchTracker.startedAtMs,
              sessionModifiedPaths: scratchTracker.modifiedPaths,
              rememberedGrants: this.rememberedGrants,
            });
            shadowPromise = this.classifier.classify(shellInfo.commandLine, codeFacts as unknown as Record<string, unknown>);
          }

          const fallbackGateReason = formatGateCardReason({
            layer: shadowPromise ? "layer5_qwen4_shadow" : "layer6_human",
            ...(rememberCandidate ? { rememberHint: rememberCandidate.label } : {}),
          });
          if (this.auditLogger) {
            this.permissionRequests.set(message.id, {
              sessionId,
              rejectOptionIds: rejectOptionIds(message.params.options),
              forwardedAtMs: this.now(),
              commandHead,
              audit: {
                sessionId,
                mode: session.modeId,
                tool: typeof message.params?.toolCall?.name === "string" ? message.params.toolCall.name : "run_command",
                target: "",
                commandHead,
                layer: shadowPromise ? "layer5_qwen4_shadow" : "layer6_human",
                shadowPromise,
              },
            });
            return this.options.toClient(enrichPermissionRequestLine(line, message, fallbackGateReason));
          }
          this.permissionRequests.set(message.id, {
            sessionId,
            rejectOptionIds: rejectOptionIds(message.params.options),
            forwardedAtMs: this.now(),
            commandHead,
          });
          return this.options.toClient(enrichPermissionRequestLine(line, message, fallbackGateReason));
        }
      }
      if (typeof sessionId === "string") {
        this.permissionRequests.set(message.id, {
          sessionId,
          rejectOptionIds: rejectOptionIds(message.params.options),
          forwardedAtMs: this.now(),
          commandHead: shellInfo ? summarizeCommandHead(shellInfo.commandLine) : undefined,
        });
      }
      return this.options.toClient(forwardLine);
    }
    if (message?.method === "elicitation/create" && isRequest(message) &&
        message.params?.mode === "form" && message.params.message === "The agent has a question.") {
      const { message: _preamble, ...params } = message.params;
      return this.options.toClient(JSON.stringify({ ...message, params }));
    }
    if (message?.method === "session/update") {
      if (this.compactions.size > 0) this.recordCompactionText(message);
      if (this.deniedSessions.size > 0) this.clearDenialOnAgentMessage(message);
      if (this.handleSwarmSessionUpdate(message)) return;
      this.trackSessionScratchUpdate(message);
    }
    if (message && isResponse(message)) {
      if (typeof message.id === "string" && this.orphanedAgentPromptIds.delete(message.id)) {
        return;
      }
      const callback = typeof message.id === "string" ? this.internal.get(message.id) : undefined;
      if (callback) {
        this.internal.delete(message.id);
        return callback(message);
      }
      const activeTurn = this.activeTurnByAgentId.get(message.id);
      if (activeTurn) {
        this.activeTurnByAgentId.delete(message.id);
        return this.handleActiveTurnAgentResponse(activeTurn, message);
      }
      const compaction = this.compactions.get(message.id);
      if (compaction) {
        this.compactions.delete(message.id);
        const reply = compaction.text.trim();
        if (compaction.modelActed && message.result?.stopReason === "end_turn") {
          const reason = reply
            ? `Antigravity did not compact the conversation: ${reply.slice(0, 500)}`
            : "Antigravity did not compact the conversation: the CLI passed /compact to the model instead of running it.";
          this.options.toClient(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: compaction.sessionId,
              update: { sessionUpdate: "compaction_update", compactionId: `${INTERNAL_ID_PREFIX}compact-${++this.seq}`, status: "failed", error: reason },
            },
          }));
        }
        if (message.error && isExecutorBusyError(message.error)) {
          const { data, message: errorMessage } = message.error;
          const existingData = data && typeof data === "object" && !Array.isArray(data) ? data : {};
          const details = typeof data === "string" ? data : existingData.details ?? errorMessage;
          return this.options.toClient(JSON.stringify({
            ...message,
            error: {
              ...message.error,
              code: ACP_SESSION_BUSY_ERROR_CODE,
              data: {
                ...existingData,
                ...(typeof details === "string" ? { details } : {}),
                reason: "session_busy",
              },
            },
          }));
        }
      }
      if (this.restoreRequests.delete(message.id) && message.error) {
        this.restoreFailedMessage =
          typeof message.error.message === "string" && message.error.message.trim().length > 0
            ? message.error.message.trim()
            : JSON.stringify(message.error);
      }
      if (this.initializeRequests.delete(message.id) && message.result) {
        const sessionCaps = message.result?.agentCapabilities?.sessionCapabilities;
        if (sessionCaps?.fork !== undefined) this.nativeFork = true;
        if (sessionCaps?.delete !== undefined) this.nativeDelete = true;
        if (message.result?._meta?.steering?.supported === true) this.nativeSteering = true;
        const agentVersion = parseAgyVersion(String(message.result?.agentInfo?.version ?? ""));
        const canSteer =
          this.options.steer !== false &&
          !this.options.deleteEphemeralSession &&
          !this.nativeSteering &&
          (agentVersion === undefined || !isAgyVersionTooOld(agentVersion));
        let out = message;
        if (this.options.fork && !this.nativeFork) out = advertiseFork(out);
        if (this.options.deleteEphemeralSession && !this.nativeDelete) out = advertiseDelete(out);
        if (canSteer) out = advertiseSteering(out);
        return this.options.toClient(out === message ? line : JSON.stringify(out));
      }
      const context = this.newSessionRequests.get(message.id);
      if (context) {
        this.newSessionRequests.delete(message.id);
        const sessionId = message.result?.sessionId;
        if (typeof sessionId === "string") {
          this.sessions.set(sessionId, {
            cwd: context.params.cwd,
            mcpServers: context.params.mcpServers,
            scratchTracker: new SessionScratchTracker(),
          });
          this.seedSwarmBoardCursor(sessionId, context.isFork === true);
          if (context.instructions !== undefined) this.options.store.set(sessionId, context.instructions);
          if (this.options.deleteEphemeralSession && !context.isFork && !this.ephemeralDisqualified) {
            if (this.ephemeralSessionId === undefined) {
              this.ephemeralSessionId = sessionId;
            } else {
              this.disqualifyEphemeralSession();
            }
          }
          if (context.projectId !== undefined) return this.openInProject(message, sessionId, context, context.projectId);
        }
      }
    }
    this.options.toClient(line);
  }

  /** Fallback cleanup when an ephemeral discovery connection closes without completing `session/delete`. */
  cleanupRemainingEphemeralSession(): boolean {
    if (!this.options.deleteEphemeralSession || this.ephemeralDisqualified || this.ephemeralCleaned) {
      return false;
    }
    const sessionId = this.ephemeralSessionId;
    if (!sessionId) return false;
    this.ephemeralCleaned = true;
    try {
      return this.options.deleteEphemeralSession(sessionId);
    } catch (error) {
      this.options.log?.(`could not remove ephemeral discovery session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private disqualifyEphemeralSession(): void {
    this.ephemeralDisqualified = true;
    this.ephemeralSessionId = undefined;
  }

  private deleteEphemeralSession(message: Json, params: Json): void {
    const reply = (body: Json) => this.options.toClient(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }));
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string" || sessionId.length === 0) {
      return reply({ error: { code: -32602, message: "session/delete needs a sessionId" } });
    }
    if (this.ephemeralDisqualified || this.ephemeralSessionId !== sessionId) {
      return reply({ error: { code: -32602, message: "session/delete is only allowed for the current ephemeral discovery session" } });
    }
    if (this.ephemeralCleaned) {
      return reply({ result: {} });
    }
    this.clearSession(sessionId);
    this.request("session/close", { sessionId }, response => {
      if (response.error || !("result" in response)) {
        this.options.log?.(`session/close before discovery cleanup failed for ${sessionId}: ${JSON.stringify(response.error ?? response)}`);
        reply({ result: {} });
        return;
      }
      if (!this.ephemeralDisqualified && this.ephemeralSessionId === sessionId && !this.ephemeralCleaned) {
        try {
          if (this.options.deleteEphemeralSession!(sessionId)) {
            this.ephemeralCleaned = true;
          }
        } catch (error) {
          this.options.log?.(`could not remove ephemeral discovery session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      reply({ result: {} });
    });
  }

  private clearSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.cancelledSessions.delete(sessionId);
    this.deniedSessions.delete(sessionId);
    this.swarmBoardCursors.delete(sessionId);
    this.activeSwarmSessions.delete(sessionId);
    this.swarmToolDecisions.delete(sessionId);
    const turn = this.activeTurnsBySession.get(sessionId);
    if (turn) {
      this.activeTurnsBySession.delete(sessionId);
      this.activeTurnByAgentId.delete(turn.currentAgentPromptId);
      if (typeof turn.currentAgentPromptId === "string" && turn.currentAgentPromptId.startsWith(INTERNAL_ID_PREFIX)) {
        this.orphanedAgentPromptIds.add(turn.currentAgentPromptId);
      }
      if (turn.pendingSteer) {
        this.activeTurnByAgentId.delete(turn.pendingSteer.agentPromptId);
        this.orphanedAgentPromptIds.add(turn.pendingSteer.agentPromptId);
        this.replySteerOutcome(turn.pendingSteer.clientSteerId, "refused");
      }
      this.refuseQueuedSteers(turn);
    }
    for (const [id, request] of this.permissionRequests) {
      if (request.sessionId === sessionId) this.permissionRequests.delete(id);
    }
    for (const [id, pending] of this.pendingClassifications) {
      if (pending.sessionId === sessionId) this.pendingClassifications.delete(id);
    }
  }

  private seedSwarmBoardCursor(sessionId: string, readExisting: boolean): void {
    const appDataDir = this.options.appDataDir;
    if (!appDataDir) return;
    if (!readExisting) {
      if (!this.swarmBoardCursors.has(sessionId)) this.swarmBoardCursors.set(sessionId, 0);
      return;
    }
    if (this.swarmBoardCursors.has(sessionId)) return;
    const current = readNewSwarmBoardMessages(sessionId, 0, { appDataDir });
    if (!current.readable) return;
    this.swarmBoardCursors.set(sessionId, current.latestSeq);
    if (current.latestSeq > 0) this.activeSwarmSessions.add(sessionId);
  }

  private trackSessionScratchUpdate(message: Json): void {
    const sessionId = message.params?.sessionId;
    const update = message.params?.update;
    if (typeof sessionId !== "string" || !isPlainObject(update)) return;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return;
    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!toolCallId) return;
    // Ignore multiplexed subagent/swarm worker tool calls
    const prefixUuid = extractSwarmWorkerPrefixUuid(toolCallId);
    if (prefixUuid && prefixUuid !== sessionId.toLowerCase()) return;

    const session = this.sessions.get(sessionId);
    if (!session) return;
    const tracker = session.scratchTracker ?? (session.scratchTracker = new SessionScratchTracker());
    const cwd = typeof session.cwd === "string" ? session.cwd : undefined;
    const name = typeof update.name === "string" ? update.name : "";
    const kind = typeof update.kind === "string" ? update.kind : undefined;
    const status = typeof update.status === "string" ? update.status : undefined;

    if (isPlainObject(update.rawInput)) {
      tracker.recordToolStart(toolCallId, name, kind, update.rawInput, cwd);
    }
    if (status === "completed") {
      tracker.recordToolComplete(toolCallId, cwd);
    }
  }

  private getSessionToolDecisions(sessionId: string): BoundedMap<string, "drop" | "forward"> {
    let map = this.swarmToolDecisions.get(sessionId);
    if (!map) {
      map = new BoundedMap<string, "drop" | "forward">(MAX_TRACKED_SWARM_TOOL_DECISIONS);
      this.swarmToolDecisions.set(sessionId, map);
    }
    return map;
  }

  /**
   * Filters multiplexed swarm worker tool calls (`<worker-uuid>:call_...`) out of the coordinator's
   * main timeline while emitting one collapsed completion card per new worker `[done]`/`[blocked]`/`[stall]`
   * post on `board.jsonl`. Returns `true` when the incoming frame was dropped.
   */
  private handleSwarmSessionUpdate(message: Json): boolean {
    const appDataDir = this.options.appDataDir;
    if (!appDataDir) return false;
    const sessionId = message.params?.sessionId;
    const update = message.params?.update;
    if (typeof sessionId !== "string" || !update || typeof update !== "object") return false;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return false;

    const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : null;
    const prefixUuid = extractSwarmWorkerPrefixUuid(toolCallId);
    if (toolCallId && prefixUuid && prefixUuid !== sessionId.toLowerCase()) {
      const decisions = this.getSessionToolDecisions(sessionId);
      let decision = decisions.get(toolCallId);
      if (decision === undefined) {
        const workerIds = readSwarmWorkerConversationIds(sessionId, { appDataDir });
        decision = workerIds.has(prefixUuid) ? "drop" : "forward";
        decisions.set(toolCallId, decision);
      } else {
        decisions.touch(toolCallId);
      }
      if (decision === "drop") {
        this.activeSwarmSessions.add(sessionId);
        this.flushSwarmCompletions(sessionId);
        return true;
      }
    }

    const toolName = typeof update.name === "string" ? update.name : "";
    if (SWARM_COORDINATOR_TOOLS.has(toolName)) {
      this.activeSwarmSessions.add(sessionId);
      this.flushSwarmCompletions(sessionId);
    }
    return false;
  }

  private flushSwarmCompletions(sessionId: string, allowPromptEnd = false): void {
    const appDataDir = this.options.appDataDir;
    if (!appDataDir) return;
    if (!allowPromptEnd && !this.hasActivePrompt(sessionId)) return;
    if (this.cancelledSessions.has(sessionId) || this.hasActiveCompaction(sessionId)) return;
    if (!this.swarmBoardCursors.has(sessionId)) {
      this.seedSwarmBoardCursor(sessionId, true);
      return;
    }
    const cursor = this.swarmBoardCursors.get(sessionId) ?? 0;
    const { latestSeq, messages, readable } = readNewSwarmBoardMessages(sessionId, cursor, { appDataDir });
    if (!readable) return;
    if (latestSeq > cursor) {
      this.swarmBoardCursors.set(sessionId, latestSeq);
    }
    for (const msg of messages) {
      if (msg.agent.toLowerCase() === "coordinator") continue;
      const tag = isDoneStatusMessage(msg)
        ? "done"
        : isBlockedStatusMessage(msg)
          ? "blocked"
          : isStallStatusMessage(msg)
            ? "stall"
            : null;
      if (tag === null) continue;
      const safeAgent = sanitizeSwarmAgentName(msg.agent);
      const summary = extractMessageSummaryLine(msg.text, { maxLen: 110 });
      const toolCallId = `antigravity-swarm-result:${msg.seq}-${++this.seq}`;
      const title = summary ? `@${safeAgent} · ${summary}` : `@${safeAgent}`;
      const rawInput = {
        agent: safeAgent,
        seq: msg.seq,
        tag,
        ...(summary ? { summary } : {}),
      };
      this.options.toClient(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            name: "swarm_worker_result",
            kind: "read",
            status: "in_progress",
            title,
            rawInput,
          },
        },
      }));
      this.options.toClient(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            name: "swarm_worker_result",
            kind: "read",
            status: "completed",
            title,
            rawInput,
            content: [{ type: "content", content: { type: "text", text: msg.text } }],
          },
        },
      }));
    }
  }

  private notePermissionReply(message: Json): void {
    const request = this.permissionRequests.get(message.id);
    if (!request) return;
    this.permissionRequests.delete(message.id);
    const outcome = message.result?.outcome;
    const selectedOptionId = outcome?.outcome === "selected" && typeof outcome.optionId === "string" ? outcome.optionId : null;
    const wasRejected = selectedOptionId !== null && request.rejectOptionIds.has(selectedOptionId);
    if (wasRejected) {
      const elapsedMs = this.now() - request.forwardedAtMs;
      const isBackground = elapsedMs < BACKGROUND_DENY_THRESHOLD_MS;
      this.deniedSessions.set(request.sessionId, isBackground ? "background" : "user");
      if (isBackground) {
        writeBackgroundDeniedState(this.options.stateDir, this.options.threadId, request.commandHead, this.now());
      }
    }

    const audit = request.audit;
    if (audit && this.auditLogger) {
      const logger = this.auditLogger;
      const userDecision = wasRejected ? "reject_once" : selectedOptionId ? "allow_once" : "cancelled";
      const policyVersion = this.classifierActiveEnabled ? 3 : 1;
      if (audit.shadowPromise) {
        void audit.shadowPromise.then(shadow => {
          logger.append({
            ts: new Date().toISOString(),
            sessionId: audit.sessionId,
            mode: audit.mode,
            tool: audit.tool,
            target: audit.target,
            commandHead: audit.commandHead,
            layer: audit.layer,
            verdict: "ask",
            reason: audit.reason,
            shadowVerdict: shadow.status,
            policyVersion,
            exactTaskConsent: audit.exactTaskConsent,
            shadowLatencyMs: shadow.latencyMs,
            userDecision,
          });
        });
      } else {
        logger.append({
          ts: new Date().toISOString(),
          sessionId: audit.sessionId,
          mode: audit.mode,
          tool: audit.tool,
          target: audit.target,
          commandHead: audit.commandHead,
          layer: audit.layer,
          verdict: "ask",
          reason: audit.reason,
          policyVersion,
          shadowVerdict: null,
          shadowLatencyMs: null,
          userDecision,
        });
      }
    }
  }

  private clearDenialOnAgentMessage(message: Json): void {
    const sessionId = message.params?.sessionId;
    const update = message.params?.update;
    if (
      typeof sessionId === "string" &&
      update?.sessionUpdate === "agent_message_chunk" &&
      update.content?.type === "text" &&
      typeof update.content.text === "string" &&
      update.content.text.trim().length > 0
    ) {
      this.deniedSessions.delete(sessionId);
    }
  }

  /**
   * agy ends the turn without a reply once a permission request is denied. Prompt it once more so
   * the turn ends with the agent explaining what it needed, then answer the original prompt.
   */
  private continueAfterDenial(response: Json, sessionId: string): boolean {
    const denialKind = this.deniedSessions.get(sessionId);
    if (!denialKind) return false;
    this.deniedSessions.delete(sessionId);
    if (response.result?.stopReason !== "end_turn" || this.cancelledSessions.has(sessionId)) return false;
    const followUpPrompt =
      denialKind === "background"
        ? BACKGROUND_DENIED_PERMISSION_FOLLOW_UP
        : denialKind === "policy"
          ? POLICY_DENIED_PERMISSION_FOLLOW_UP
          : USER_DENIED_PERMISSION_FOLLOW_UP;
    this.request(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: followUpPrompt }] },
      followUp => {
        this.deniedSessions.delete(sessionId);
        if (followUp.error) {
          this.options.toClient(JSON.stringify(response));
          return;
        }
        const mergedUsage = mergePromptUsage(response.result?.usage, followUp.result?.usage);
        const result = mergedUsage !== undefined ? { ...followUp.result, usage: mergedUsage } : followUp.result;
        this.options.toClient(JSON.stringify({ ...followUp, id: response.id, result }));
      },
      { block: "requests-only" },
    );
    return true;
  }

  private recordCompactionText(message: Json): void {
    const update = message.params?.update;
    const kind = update?.sessionUpdate;
    if (kind !== "agent_message_chunk" && kind !== "agent_thought_chunk" && kind !== "tool_call") return;
    for (const compaction of this.compactions.values()) {
      if (compaction.sessionId !== message.params.sessionId) continue;
      compaction.modelActed = true;
      if (kind === "agent_message_chunk" && update.content?.type === "text") compaction.text += update.content.text ?? "";
    }
  }

  private takeLaunchInstructions(): string | undefined {
    const fresh = this.launchInstructions;
    this.launchInstructions = undefined;
    return fresh;
  }

  private syncWorkspace(sessionId: string, cwd: string): void {
    try {
      this.options.syncWorkspace?.(sessionId, cwd);
    } catch (error) {
      this.options.log?.(`could not sync workspace directory for ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private rejectRequest(message: Json, error: unknown): void {
    this.options.toClient(JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
    }));
  }

  private syncProject(sessionId: string): void {
    const projectId = this.options.project?.find();
    try {
      this.options.project?.assign(sessionId, projectId);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      if (projectId !== undefined) throw new Error(`could not apply the permissions of Antigravity project ${projectId}: ${detail}`);
      this.options.log?.(`could not store the default Antigravity project in ${sessionId}: ${detail}`);
    }
  }

  /**
   * agy opens new and natively forked ACP sessions outside the project and reads the project of a
   * conversation only when it loads it. A failure rejects the session, because it would run
   * without the project's rules.
   */
  private openInProject(message: Json, sessionId: string, context: NewSessionContext, projectId: string): void {
    const heldLines: string[] = [];
    this.openingSessions.set(sessionId, heldLines);
    const finish = (error?: unknown) => {
      this.openingSessions.delete(sessionId);
      if (error === undefined) {
        this.options.toClient(JSON.stringify(message));
        for (const heldLine of heldLines) this.fromAgent(heldLine);
        return;
      }
      this.clearSession(sessionId);
      const detail = error instanceof Error ? error.message : JSON.stringify(error);
      this.rejectRequest(message, `Could not open the Antigravity conversation in project ${projectId}: ${detail}`);
    };
    this.request("session/close", { sessionId }, closed => {
      if (closed.error) return finish(closed.error);
      try {
        if (!this.options.project?.assign(sessionId, projectId)) throw new Error("the conversation is not saved");
        this.request("session/resume", {
          ...context.params,
          sessionId,
          ...(context.instructions !== undefined ? { _meta: withSystemPrompt(context.params._meta, context.instructions) } : {}),
        }, resumed => finish(resumed.error));
      } catch (error) {
        finish(error);
      }
    });
  }

  private reapplyInstructions(message: Json, params: Json): string | undefined {
    const sessionId = params.sessionId;
    if (typeof sessionId !== "string") return undefined;
    this.sessions.set(sessionId, { cwd: params.cwd, mcpServers: params.mcpServers });
    const fresh = this.takeLaunchInstructions();
    const instructions = fresh ?? this.options.store.get(sessionId);
    if (instructions === undefined) return undefined;
    if (fresh !== undefined) this.options.store.set(sessionId, fresh);
    return JSON.stringify({ ...message, params: { ...params, _meta: withSystemPrompt(params._meta, instructions) } });
  }

  private liftInstructions(message: Json, params: Json, line: string): boolean {
    const sessionId = params.sessionId;
    const prompt = params.prompt;
    if (typeof sessionId !== "string" || !Array.isArray(prompt) || prompt.length < 2) return false;
    const first = prompt[0];
    if (first?.type !== "text") return false;
    const instructions = extractSystemInstructions(first.text);
    const session = this.sessions.get(sessionId);
    if (instructions === undefined || !session) return false;
    this.options.store.set(sessionId, instructions);
    const stripped = JSON.stringify({ ...message, params: { ...params, prompt: prompt.slice(1) } });
    this.request("session/resume", {
      sessionId,
      cwd: session.cwd,
      mcpServers: Array.isArray(session.mcpServers) ? session.mcpServers : [],
      _meta: withSystemPrompt(undefined, instructions),
    }, response => {
      if (response.error) {
        this.options.log?.(`session/resume with system prompt failed; sending instructions in the prompt: ${JSON.stringify(response.error)}`);
        this.options.toAgent(line);
      } else {
        this.options.toAgent(stripped);
      }
    });
    return true;
  }

  /**
   * ACP session/fork at the tip: copy the agy conversation, carry its instructions over, and open
   * the copy with session/resume. bb may then close it here and resume it in the new thread's agy.
   */
  private forkSession(message: Json, params: Json): void {
    const reply = (body: Json) => this.options.toClient(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...body }));
    const sourceId = params.sessionId;
    if (typeof sourceId !== "string") {
      return reply({ error: { code: -32602, message: "session/fork needs a sessionId" } });
    }
    let forkedId: string;
    try {
      forkedId = this.options.fork!(sourceId);
      this.syncProject(forkedId);
    } catch (error) {
      return reply({ error: { code: -32603, message: `Could not fork the Antigravity conversation: ${error instanceof Error ? error.message : String(error)}` } });
    }
    const fresh = this.takeLaunchInstructions();
    const instructions = fresh ?? this.options.store.get(sourceId);
    if (instructions !== undefined) this.options.store.set(forkedId, instructions);
    const mcpServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
    this.sessions.set(forkedId, { cwd: params.cwd, mcpServers });
    this.seedSwarmBoardCursor(forkedId, true);
    if (typeof params.cwd === "string") this.syncWorkspace(forkedId, params.cwd);
    const { sessionId: _source, _meta, ...rest } = params;
    this.request("session/resume", {
      ...rest,
      sessionId: forkedId,
      mcpServers,
      ...(instructions !== undefined ? { _meta: withSystemPrompt(_meta, instructions) } : _meta !== undefined ? { _meta } : {}),
    }, response => {
      if (response.error) {
        reply({ error: { code: -32603, message: `Forked the Antigravity conversation but could not open it: ${response.error.message ?? JSON.stringify(response.error)}` } });
      } else {
        reply({ result: { ...(response.result && typeof response.result === "object" ? response.result : {}), sessionId: forkedId } });
      }
    });
  }

  private request(
    method: string,
    params: Json,
    onResponse: (response: Json) => void,
    options?: { block?: "all" | "requests-only" },
  ): void {
    const id = `${INTERNAL_ID_PREFIX}${++this.seq}`;
    const requestsOnly = options?.block === "requests-only";
    if (requestsOnly) this.followUpBlocked++;
    else this.blocked++;
    this.internal.set(id, response => {
      try {
        onResponse(response);
      } finally {
        if (requestsOnly) this.followUpBlocked = Math.max(0, this.followUpBlocked - 1);
        else this.blocked = Math.max(0, this.blocked - 1);
        this.drain();
      }
    });
    try {
      this.options.toAgent(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    } catch (error) {
      this.internal.delete(id);
      if (requestsOnly) this.followUpBlocked = Math.max(0, this.followUpBlocked - 1);
      else this.blocked = Math.max(0, this.blocked - 1);
      throw error;
    }
  }

  private drain(): void {
    while (this.blocked === 0 && this.followUpBlocked === 0 && this.queue.length > 0) {
      const next = this.queue.shift()!;
      try {
        this.fromClient(next);
      } catch (error) {
        this.options.log?.(`could not process queued client line: ${error instanceof Error ? error.message : String(error)}`);
        const parsed = parse(next);
        if (parsed && isRequest(parsed)) {
          try {
            this.options.toClient(JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              error: { code: -32000, message: "Antigravity ACP proxy failed to process the request." },
            }));
          } catch {
            // Best effort: keep draining subsequent queued lines if writing the error fails.
          }
        }
      }
    }
  }
}

/** bb's compaction request: a prompt that is exactly "/compact". */
function isCompactPrompt(params: Json): boolean {
  const prompt = params.prompt;
  return Array.isArray(prompt) && prompt.length === 1 && prompt[0]?.type === "text" && String(prompt[0].text).trim() === "/compact";
}

/** Adds session/fork to an initialize result's session capabilities. */
export function advertiseFork(response: Json): Json {
  const result = response.result ?? {};
  const capabilities = result.agentCapabilities ?? {};
  if (capabilities.sessionCapabilities?.fork !== undefined) return response;
  const session = { ...(capabilities.sessionCapabilities ?? {}), fork: {} };
  return { ...response, result: { ...result, agentCapabilities: { ...capabilities, sessionCapabilities: session } } };
}

/** Adds session/delete to an initialize result's session capabilities. */
export function advertiseDelete(response: Json): Json {
  const result = response.result ?? {};
  const capabilities = result.agentCapabilities ?? {};
  if (capabilities.sessionCapabilities?.delete !== undefined) return response;
  const session = { ...(capabilities.sessionCapabilities ?? {}), delete: {} };
  return { ...response, result: { ...result, agentCapabilities: { ...capabilities, sessionCapabilities: session } } };
}

/** Adds `_meta.steering.supported: true` to an initialize result unless the agent already advertises steering. */
export function advertiseSteering(response: Json): Json {
  const result = response.result ?? {};
  const existingMeta = result._meta && typeof result._meta === "object" && !Array.isArray(result._meta) ? result._meta : {};
  const existingSteering = existingMeta.steering && typeof existingMeta.steering === "object" && !Array.isArray(existingMeta.steering)
    ? existingMeta.steering
    : {};
  if (existingSteering.supported === true) return response;
  return {
    ...response,
    result: {
      ...result,
      _meta: { ...existingMeta, steering: { ...existingSteering, supported: true } },
    },
  };
}

function readNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Sums two ACP `session/prompt` `result.usage` payloads across steered segments without dropping optional counters. */
export function mergePromptUsage(left: unknown, right: unknown): Json | undefined {
  const a = left && typeof left === "object" && !Array.isArray(left) ? (left as Json) : undefined;
  const b = right && typeof right === "object" && !Array.isArray(right) ? (right as Json) : undefined;
  if (!a) return b;
  if (!b) return a;
  const sum = (key: string): number | undefined => {
    const av = readNonNegInt(a[key]);
    const bv = readNonNegInt(b[key]);
    if (av === undefined && bv === undefined) return undefined;
    return (av ?? 0) + (bv ?? 0);
  };
  const totalTokens = sum("totalTokens");
  const inputTokens = sum("inputTokens");
  const outputTokens = sum("outputTokens");
  if (totalTokens === undefined || inputTokens === undefined || outputTokens === undefined) {
    return readNonNegInt(b.totalTokens) !== undefined &&
      readNonNegInt(b.inputTokens) !== undefined &&
      readNonNegInt(b.outputTokens) !== undefined
      ? b
      : a;
  }
  const merged: Json = { ...a, ...b, totalTokens, inputTokens, outputTokens };
  for (const optionalKey of ["thoughtTokens", "cachedReadTokens", "cachedWriteTokens"] as const) {
    const av = readNonNegInt(a[optionalKey]);
    const bv = readNonNegInt(b[optionalKey]);
    if (av !== undefined || bv !== undefined) {
      merged[optionalKey] = (av ?? 0) + (bv ?? 0);
    }
  }
  return merged;
}

function parse(line: string): Json | undefined {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Reads "1.5.14" (or the first x.y.z) from `agy --version` output. */
export function parseAgyVersion(text: string): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function isAgyVersionTooOld(version: readonly number[]): boolean {
  for (let i = 0; i < MIN_AGY_ACP_VERSION.length; i++) {
    if (version[i] !== MIN_AGY_ACP_VERSION[i]) return version[i] < MIN_AGY_ACP_VERSION[i];
  }
  return false;
}

/** When agy fails before answering, explains an outdated CLI; undefined when the version is fine or unknown. */
export function describeOutdatedAgy(command: string, readVersion: () => string): string | undefined {
  let version: [number, number, number] | undefined;
  try {
    version = parseAgyVersion(readVersion());
  } catch {
    return undefined;
  }
  if (!version || !isAgyVersionTooOld(version)) return undefined;
  return `Antigravity CLI ${version.join(".")} (${command}) is too old for bb: \`agy acp\` needs ${MIN_AGY_ACP_VERSION.join(".")} or later. Run \`agy update\` on this machine, then retry.`;
}

/** Loads node:sqlite when this Node has it; forking is off otherwise. */
async function loadSqlite(): Promise<SqliteDatabaseClass | undefined> {
  try {
    const sqlite: any = await import("node:sqlite");
    return sqlite.DatabaseSync as SqliteDatabaseClass;
  } catch {
    return undefined;
  }
}

const MCP_SESSION_METHODS = new Set(["session/new", "session/load", "session/resume", "session/fork"]);
const HOST_ARTIFACT_DIGEST_RE = /^[a-f0-9]{64}$/u;
const PROXY_HOST_TOUCH_MS = 24 * 60 * 60 * 1000;

export function touchProxyHostCopy(ownFile: string | undefined, nowMs = Date.now()): void {
  if (!ownFile || !HOST_ARTIFACT_DIGEST_RE.test(basename(dirname(ownFile)))) return;
  try {
    const st = lstatSync(ownFile);
    if (!st.isFile()) return;
    if (nowMs - st.mtimeMs > PROXY_HOST_TOUCH_MS) {
      const now = new Date(nowMs);
      utimesSync(ownFile, now, now);
    }
  } catch {
    // Retention refresh is best effort.
  }
}

/**
 * BB's bridge starts its MCP server from the plugin artifact path it was loaded from, which BB deletes on
 * plugin reload. When a session request names that deleted file on BB's `bb-bridge` server and this proxy
 * runs the same build from the plugin's own copy, point the server at the copy so a restarted session keeps
 * its BB tools.
 */
export function repointBridgeMcpServers(
  line: string,
  ownFile: string | undefined,
  exists: (path: string) => boolean = existsSync,
): string {
  if (!ownFile || !line.includes('"mcpServers"')) return line;
  const digest = basename(dirname(ownFile));
  if (!HOST_ARTIFACT_DIGEST_RE.test(digest) || !exists(ownFile)) return line;
  const message = parse(line);
  const servers = message?.params?.mcpServers;
  if (!message || !MCP_SESSION_METHODS.has(message.method) || !Array.isArray(servers)) return line;
  let changed = false;
  for (const server of servers) {
    if (!server || typeof server !== "object" || server.name !== BB_BRIDGE_MCP_SERVER || !Array.isArray(server.args)) {
      continue;
    }
    server.args = server.args.map((arg: unknown) => {
      if (
        typeof arg !== "string" || arg === ownFile || !isAbsolute(arg) ||
        basename(arg) !== basename(ownFile) || basename(dirname(arg)) !== digest || exists(arg)
      ) return arg;
      changed = true;
      return ownFile;
    });
  }
  return changed ? JSON.stringify(message) : line;
}

const GUARDED_CLIENT_METHODS = new Set<string>([
  ...MCP_SESSION_METHODS,
  "session/prompt",
  "_session/steering",
  "session/close",
  "session/delete",
]);

/** Wraps proxy line handlers so guarded client failures fail closed and internal responses never leak. */
export function createProxyLineHandlers(options: {
  proxy: { fromClient(line: string): void; fromAgent(line: string): void };
  requireRestore?: boolean;
  toAgentRaw: (line: string) => void;
  toClient: (line: string) => void;
  log?: (message: string) => void;
}): { onClientLine(line: string): void; onAgentLine(line: string): void } {
  const { proxy, requireRestore = false, toAgentRaw, toClient, log } = options;
  return {
    onClientLine(line: string): void {
      try {
        proxy.fromClient(line);
      } catch {
        const parsed = parse(line);
        const method = typeof parsed?.method === "string" ? parsed.method : "";
        const guarded = requireRestore || GUARDED_CLIENT_METHODS.has(method);
        if (guarded) {
          log?.("could not process guarded client line; failing closed");
          if (parsed && isRequest(parsed)) {
            toClient(JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id,
              error: { code: -32000, message: "Antigravity ACP proxy failed to process the request." },
            }));
          }
          return;
        }
        log?.("could not process client line; forwarding it unchanged");
        toAgentRaw(line);
      }
    },
    onAgentLine(line: string): void {
      try {
        proxy.fromAgent(line);
      } catch {
        const parsed = parse(line);
        if (typeof parsed?.id === "string" && parsed.id.startsWith(INTERNAL_ID_PREFIX)) {
          log?.("could not process internal agent response; dropping it");
          return;
        }
        log?.("could not process agent line; forwarding it unchanged");
        toClient(line);
      }
    },
  };
}

/** Runs the proxy as this process: argv is the agy command and its arguments. */
export async function runAgyAcpProxy(argv: string[]): Promise<void> {
  let ephemeralDiscovery = false;
  let rest = argv;
  if (rest[0] === AGY_ACP_PROXY_EPHEMERAL_DISCOVERY_FLAG) {
    ephemeralDiscovery = true;
    rest = rest.slice(1);
  }
  const [command, ...args] = rest;
  const log = (message: string) => process.stderr.write(`agy-acp-proxy: ${message}\n`);
  if (!command) {
    log("missing agy command");
    process.exit(64);
  }
  const disabled = process.env[AGY_ACP_PROXY_SWITCH_ENV] === "0";
  if (!disabled) touchProxyHostCopy(process.argv[1]);
  const Database = disabled ? undefined : await loadSqlite();
  if (!Database && !disabled) {
    log("node:sqlite is unavailable in this Node.js; fallback session/fork, workspace directory sync, project permissions, and discovery cleanup are disabled");
  }
  const { geminiDir, appDataDir } = resolveAgyProfile(args);
  const stateDir = process.env[AGY_ACP_PROXY_STATE_DIR_ENV] || undefined;
  const threadId = process.env[AGY_ACP_PROXY_THREAD_ID_ENV] || undefined;
  const pendingLaunch = disabled || ephemeralDiscovery ? {} : consumePendingLaunch(stateDir, threadId, log);
  if (stateDir && !disabled && !ephemeralDiscovery) setImmediate(() => pruneInstructionStore(stateDir, appDataDir));
  const childEnv = sanitizeSubprocessEnv();
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: childEnv, shell: false, windowsHide: true });
  // Hold agy's stderr until it answers (or briefly), so an outdated-CLI explanation can lead the error bb shows.
  let answered = false;
  let held: Buffer[] | undefined = [];
  const releaseStderr = () => {
    if (!held) return;
    for (const chunk of held) process.stderr.write(chunk);
    held = undefined;
  };
  const holdTimer = setTimeout(releaseStderr, STDERR_HOLD_MS);
  holdTimer.unref();
  child.stderr.on("data", (chunk: Buffer) => (held ? held.push(chunk) : process.stderr.write(chunk)));
  const toAgentRaw = (line: string) => { child.stdin.write(`${line}\n`); };
  const toAgent = (line: string) => {
    const out = disabled ? line : repointBridgeMcpServers(line, process.argv[1]);
    toAgentRaw(out);
  };
  const toClient = (line: string) => { process.stdout.write(`${line}\n`); };
  const proxy = disabled ? null : new AgyAcpProxy({
    toAgent,
    toClient,
    store: createInstructionStore(ephemeralDiscovery ? undefined : stateDir, appDataDir, log),
    threadId,
    stateDir: ephemeralDiscovery ? undefined : stateDir,
    appDataDir,
    ...(pendingLaunch.instructions !== undefined ? { launchInstructions: pendingLaunch.instructions } : {}),
    ...(pendingLaunch.requireRestore ? { requireRestore: true } : {}),
    ...(Database && ephemeralDiscovery ? {
      deleteEphemeralSession: (sessionId: string) => cleanupEphemeralDiscoverySession(appDataDir, sessionId, Database, log),
    } : {}),
    ...(Database && !ephemeralDiscovery ? {
      fork: (sourceId: string) => forkAgyConversation(appDataDir, sourceId, Database, undefined, log),
      syncWorkspace: (sessionId: string, cwd: string) => { syncAgyConversationWorkspace(appDataDir, sessionId, cwd, Database, log); },
      project: createAgyProjects({ geminiDir, appDataDir, Database, log }),
    } : {}),
    log,
  });
  const handlers = createProxyLineHandlers({
    proxy: proxy ?? { fromClient: toAgent, fromAgent: toClient },
    requireRestore: pendingLaunch.requireRestore === true,
    toAgentRaw,
    toClient,
    log,
  });
  readNewlineLines(process.stdin, line => handlers.onClientLine(line));
  readNewlineLines(child.stdout, line => {
    if (!answered) {
      answered = true;
      releaseStderr();
    }
    handlers.onAgentLine(line);
  });
  process.stdin.on("end", () => child.stdin.end());
  child.stdin.on("error", () => {});
  child.on("error", error => {
    log(`could not start ${command}: ${error.message}`);
    process.exit(127);
  });
  child.on("close", (code, signal) => {
    proxy?.cleanupRemainingEphemeralSession();
    if (!answered && code !== 0 && held) {
      const outdated = describeOutdatedAgy(command, () => execFileSync(command, ["--version"], { encoding: "utf8", timeout: 10_000, env: childEnv, windowsHide: true }));
      if (outdated) process.stderr.write(`${outdated}\n`);
    }
    releaseStderr();
    process.exit(code ?? (signal ? 1 : 0));
  });
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => child.kill(signal));
  }
}
