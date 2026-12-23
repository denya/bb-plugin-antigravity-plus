import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { claimTaskConsent } from "./task-consent.ts";
import {
  evaluateHardPreGate,
  PermissionGateAuditLogger,
  Qwen4PermissionClassifier,
  type Qwen4Classification,
} from "./permission-gate.ts";
import {
  buildCommandCodeFacts,
  createSettingsPermissionsLoader,
  settingsPermissionDecision,
  type SettingsPermissionsLoader,
} from "./settings-permissions.ts";
import { summarizeCommandHead } from "./shell-command.ts";

export type PiGateMode = "auto" | "shadow" | "full";

export interface PiExtensionUI {
  confirm(title: string, message: string, opts?: { timeout?: number }): Promise<boolean>;
  notify?(message: string, type?: "info" | "warning" | "error"): void;
}

export interface PiExtensionContext {
  hasUI: boolean;
  cwd: string;
  ui: PiExtensionUI;
  sessionManager?: {
    getSessionId?: () => string;
  };
}

export interface PiToolCallEvent {
  type?: "tool_call";
  toolCallId?: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface PiToolCallResult {
  block?: boolean;
  reason?: string;
}

export interface PiExtensionAPI {
  on(event: "tool_call", handler: (event: PiToolCallEvent, ctx: PiExtensionContext) => Promise<PiToolCallResult | void> | PiToolCallResult | void): void;
  on(event: "session_start", handler: (event: unknown, ctx: PiExtensionContext) => Promise<void> | void): void;
  registerCommand?(
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
    },
  ): void;
}

export interface PiGateStats {
  staticAllow: number;
  scratchAllow: number;
  qwenAllow: number;
  humanAllowed: number;
  humanDenied: number;
  staticDenied: number;
  headlessBlocked: number;
}

export interface PiPermissionGateOptions {
  mode?: PiGateMode;
  onlyInBb?: boolean;
  classifierEnabled?: boolean;
  threadId?: string;
  appDataDir?: string;
  settingsLoader?: SettingsPermissionsLoader;
  classifier?: Pick<Qwen4PermissionClassifier, "classify">;
  auditLogger?: Pick<PermissionGateAuditLogger, "append"> | null;
  extraWritableRoots?: string[];
  now?: () => number;
}

const BUILTIN_READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const BUILTIN_WRITE_TOOLS = new Set(["write", "edit"]);
const BUILTIN_EXEC_TOOLS = new Set(["bash", "powershell"]);
const READONLY_BB_TOOLS = new Set([
  "bb_search_tools",
  "bb_mcp_search_tools",
  "bb_mcp_list_connections",
]);

const SYNTHETIC_OPTIONS = [
  { optionId: "allow_once", kind: "allow_once" },
  { optionId: "reject_once", kind: "reject_once" },
];

const IS_CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

function parseGateMode(raw: string | undefined): PiGateMode {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "shadow" || v === "full" || v === "auto") return v;
  return "auto";
}

function expandHome(rawPath: string): string {
  const raw = rawPath.trim();
  const trimmed = raw.startsWith("@") ? raw.slice(1) : raw;
  const home = homedir();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return join(home, trimmed.slice(2));
  if (trimmed.startsWith("$HOME/")) return join(home, trimmed.slice(6));
  if (trimmed.startsWith("${HOME}/")) return join(home, trimmed.slice(8));
  return trimmed;
}

function canonicalizePathDeep(targetPath: string, baseDir?: string, depth = 0): string {
  const expanded = expandHome(targetPath);
  let abs = isAbsolute(expanded)
    ? resolve(expanded)
    : baseDir
      ? resolve(baseDir, expanded)
      : resolve(expanded);
  try {
    return realpathSync(abs);
  } catch {
    // Handle dangling or unreadable symlinks explicitly via lstatSync + readlinkSync.
    if (depth < 16) {
      try {
        if (lstatSync(abs).isSymbolicLink()) {
          const linkTarget = readlinkSync(abs);
          const resolvedLink = isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(dirname(abs), linkTarget);
          return canonicalizePathDeep(resolvedLink, undefined, depth + 1);
        }
      } catch {
        // fall through to ancestor resolution
      }
    }
    // Walk up to nearest existing ancestor so symlinks in parent dirs are still resolved.
    const trailing: string[] = [];
    let cur = abs;
    while (true) {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      trailing.unshift(cur.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
      cur = parent;
      try {
        return join(realpathSync(cur), ...trailing);
      } catch {
        if (depth < 16) {
          try {
            if (lstatSync(cur).isSymbolicLink()) {
              const linkTarget = readlinkSync(cur);
              const resolvedParent = isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(dirname(cur), linkTarget);
              return canonicalizePathDeep(join(resolvedParent, ...trailing), undefined, depth + 1);
            }
          } catch {
            // continue walking up
          }
        }
      }
    }
  }
}

function normalizeForCompare(p: string): string {
  const clean = p.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  return IS_CASE_INSENSITIVE_FS ? clean.toLowerCase() : clean;
}

function isInsideOrEqual(target: string, root: string): boolean {
  const t = normalizeForCompare(target);
  const r = normalizeForCompare(root);
  if (r === "/") return true;
  return t === r || t.startsWith(`${r}/`);
}

function singleLinePreview(text: string, maxLen = 420): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  return collapsed.length <= maxLen ? collapsed : `${collapsed.slice(0, maxLen - 1)}…`;
}

function extractMcpCall(event: PiToolCallEvent): { server: string; tool: string } | undefined {
  const input = event.input ?? {};
  const name = event.toolName;

  if (name === "call_mcp_tool" || name === "bb_mcp_call_tool") {
    const server =
      typeof input.ServerName === "string"
        ? input.ServerName
        : typeof input.server === "string"
          ? input.server
          : typeof input.connection === "string"
            ? input.connection
            : undefined;
    const tool =
      typeof input.ToolName === "string"
        ? input.ToolName
        : typeof input.tool === "string"
          ? input.tool
          : undefined;
    if (server && tool && input.name === undefined &&
        [input.ServerName, input.server, input.connection].every(v => v === undefined || v === server) &&
        [input.ToolName, input.tool].every(v => v === undefined || v === tool)) return { server: server.trim(), tool: tool.trim() };
    if (!server && !tool && name === "bb_mcp_call_tool" && typeof input.name === "string") {
      const parts = input.name.split("__");
      if (parts.length === 2 && parts.every(p => /^[\w.-]+$/.test(p))) return { server: parts[0], tool: parts[1] };
    }
  }

  if (name === "bb_call_tool" && typeof input.name === "string") {
    const innerName = input.name;
    const innerArgs =
      typeof input.arguments === "object" && input.arguments !== null
        ? (input.arguments as Record<string, unknown>)
        : {};
    if (innerName === "bb_mcp_call_tool" || innerName === "call_mcp_tool") {
      return extractMcpCall({ toolName: innerName, input: innerArgs });
    }
  }

  if (name.startsWith("mcp__")) {
    const rest = name.slice("mcp__".length);
    const sep = rest.indexOf("__");
    if (sep > 0 && sep < rest.length - 2) {
      return { server: rest.slice(0, sep), tool: rest.slice(sep + 2) };
    }
  }

  return undefined;
}

export function createPiPermissionGate(options: PiPermissionGateOptions = {}) {
  let mode: PiGateMode = options.mode ?? parseGateMode(process.env.BB_PI_GATE_MODE);
  const onlyInBb = options.onlyInBb === true;
  const classifierEnabled =
    options.classifierEnabled ??
    (process.env.BB_PI_CLASSIFIER !== "0" && process.env.BB_PI_CLASSIFIER !== "false");
  const active = () => mode === "auto" && classifierEnabled;
  const threadId = options.threadId ?? process.env.BB_THREAD_ID;
  let epoch = 0;
  const appDataDir = options.appDataDir ?? join(homedir(), ".gemini", "antigravity-cli");
  const settingsLoader = options.settingsLoader ?? createSettingsPermissionsLoader(appDataDir);
  const timeoutEnv = Number(process.env.BB_PI_CLASSIFIER_TIMEOUT_MS ?? process.env.BB_AGY_CLASSIFIER_TIMEOUT_MS);
  const classifier =
    options.classifier ??
    new Qwen4PermissionClassifier({
      endpoint: process.env.BB_PI_CLASSIFIER_URL ?? process.env.BB_AGY_CLASSIFIER_URL,
      model: process.env.BB_PI_CLASSIFIER_MODEL ?? process.env.BB_AGY_CLASSIFIER_MODEL,
      timeoutMs: Number.isFinite(timeoutEnv) && timeoutEnv > 0 ? timeoutEnv : 12000,
    });

  const auditLogger =
    options.auditLogger === undefined
      ? new PermissionGateAuditLogger(
          process.env.BB_PI_GATE_LOG ?? join(homedir(), ".pi", "agent", "logs", "permission-gate.jsonl"),
        )
      : options.auditLogger;

  const now = options.now ?? (() => Date.now());
  const stats: PiGateStats = {
    staticAllow: 0,
    scratchAllow: 0,
    qwenAllow: 0,
    humanAllowed: 0,
    humanDenied: 0,
    staticDenied: 0,
    headlessBlocked: 0,
  };

  function getSessionId(ctx: PiExtensionContext): string {
    try {
      const id = ctx.sessionManager?.getSessionId?.();
      if (typeof id === "string" && id.trim()) return id;
    } catch {
      // ignore
    }
    return process.env.BB_THREAD_ID ?? "pi-session";
  }

  function getAllowedWorkspaceRoots(cwd: string): string[] {
    const roots = [
      canonicalizePathDeep(cwd),
      ...(threadId && /^thr_[A-Za-z0-9_-]+$/.test(threadId)
        ? [canonicalizePathDeep(join(homedir(), ".bb", "thread-storage", threadId))] : []),
      ...(options.extraWritableRoots ?? []).map(r => canonicalizePathDeep(r)),
    ];
    return Array.from(new Set(roots));
  }

  function logAudit(
    ctx: PiExtensionContext,
    entry: {
      tool: string;
      target: string;
      commandHead?: string;
      layer: string;
      verdict: "allow" | "ask" | "deny";
      reason?: string;
      exactTaskConsent?: boolean;
      shadowVerdict?: Qwen4Classification["status"] | null;
      shadowLatencyMs?: number | null;
      userDecision?: string | null;
    },
  ): void {
    auditLogger?.append({
      ts: new Date(now()).toISOString(),
      sessionId: getSessionId(ctx),
      mode: `pi:${mode}`,
      ...entry,
      target: "",
      policyVersion: active() ? 3 : 1,
    });
  }

  async function askHuman(
    ctx: PiExtensionContext,
    params: {
      title: string;
      message: string;
      tool: string;
      target: string;
      commandHead?: string;
      layer: string;
      reason?: string;
      exactTaskConsent?: boolean;
      shadowVerdict?: Qwen4Classification["status"] | null;
      shadowLatencyMs?: number | null;
    },
  ): Promise<PiToolCallResult | void> {
    if (!ctx.hasUI) {
      stats.headlessBlocked++;
      logAudit(ctx, {
        tool: params.tool,
        target: params.target,
        commandHead: params.commandHead,
        exactTaskConsent: params.exactTaskConsent,
        layer: params.layer,
        verdict: "ask",
        reason: params.reason ? `${params.reason}:no_ui` : "no_ui",
        shadowVerdict: params.shadowVerdict ?? null,
        shadowLatencyMs: params.shadowLatencyMs ?? null,
        userDecision: "blocked_no_ui",
      });
      return {
        block: true,
        reason: `Blocked by permission gate (${params.reason ?? params.layer}): human confirmation required, but no interactive UI is available.`,
      };
    }

    let confirmed = false;
    try {
      confirmed = await ctx.ui.confirm(params.title, params.message);
    } catch {
      confirmed = false;
    }

    if (confirmed === true) {
      stats.humanAllowed++;
      logAudit(ctx, {
        tool: params.tool,
        target: params.target,
        commandHead: params.commandHead,
        exactTaskConsent: params.exactTaskConsent,
        layer: params.layer,
        verdict: "ask",
        reason: params.reason,
        shadowVerdict: params.shadowVerdict ?? null,
        shadowLatencyMs: params.shadowLatencyMs ?? null,
        userDecision: "allow",
      });
      return;
    }

    stats.humanDenied++;
    logAudit(ctx, {
      tool: params.tool,
      target: params.target,
      commandHead: params.commandHead,
      exactTaskConsent: params.exactTaskConsent,
      layer: params.layer,
      verdict: "ask",
      reason: params.reason,
      shadowVerdict: params.shadowVerdict ?? null,
      shadowLatencyMs: params.shadowLatencyMs ?? null,
      userDecision: "deny",
    });
    return {
      block: true,
      reason: `Denied by user (${params.reason ?? params.layer}).`,
    };
  }

  async function evaluateBash(
    commandLine: string,
    ctx: PiExtensionContext,
  ): Promise<PiToolCallResult | void> {
    const commandHead = summarizeCommandHead(commandLine);
    const rules = settingsLoader.load(ctx.cwd, active());
    const syntheticMessage = {
      params: {
        toolCall: {
          name: "run_command",
          kind: "execute",
          rawInput: { CommandLine: commandLine, BypassSandbox: true },
        },
        options: SYNTHETIC_OPTIONS,
      },
    };
    const decision = settingsPermissionDecision(syntheticMessage, rules, {
      cwd: ctx.cwd,
      bypassSandbox: true,
      appDataDir: settingsLoader.appDataDir,
      threadId, activeQwen: active(),
    });

    // Layer 1a: Explicit static `deny` -> hard block, no prompt.
    if (decision?.kind === "deny") {
      stats.staticDenied++;
      logAudit(ctx, {
        tool: "bash",
        target: commandLine.slice(0, 300),
        commandHead,
        layer: "layer1_static_deny",
        verdict: "deny",
        userDecision: null,
      });
      return {
        block: true,
        reason: "Blocked by permission policy (matches permissions.deny rule).",
      };
    }

    // Layer 1b: Deterministic Hard Pre-Gate (NEVER overridable by static allow or LLM).
    const preGate = evaluateHardPreGate(commandLine, ctx.cwd, threadId);
    if (preGate) {
      return askHuman(ctx, {
        title: `Allow bash? [${preGate.reason}]`,
        message: `Command: ${commandLine} — Flagged by hard pre-gate (${preGate.reason}).`,
        tool: "bash",
        target: commandLine.slice(0, 300),
        commandHead,
        layer: "layer1_pregate",
        reason: preGate.reason,
      });
    }

    if (decision?.kind === "ask") {
      return askHuman(ctx, {
        title: "Allow bash? [permissions.ask]",
        message: `Command: ${commandLine} — Matches a permissions.ask red-line rule.`,
        tool: "bash",
        target: commandLine.slice(0, 300),
        commandHead,
        layer: "layer2_static_ask",
        reason: "static_ask",
      });
    }

    // Layer 4: Static ALLOW + built-in safe read-only / safe cd.
    if (decision?.kind === "allow") {
      stats.staticAllow++;
      logAudit(ctx, {
        tool: "bash",
        target: commandLine.slice(0, 300),
        commandHead,
        layer: "layer4_static",
        verdict: "allow",
        userDecision: null,
      });
      return;
    }

    // Layer 5: Local Qwen4-35B-A3B classifier (reasoning_effort: "low", fail-closed).
    if (classifierEnabled) {
      const consent = active() ? claimTaskConsent({
        provider: "pi", threadId, cwd: ctx.cwd, command: commandLine,
      }) : undefined;
      const exactTaskConsent = consent?.exact === true;
      const codeFacts = buildCommandCodeFacts(commandLine, rules, {
        provider: "pi",
        bypassSandbox: true,
        cwd: ctx.cwd,
        threadId,
        appDataDir: settingsLoader.appDataDir,
        exactTaskConsent,
        policyVersion: active() ? 3 : 1,
      });
      const startEpoch = epoch;
      const startSession = getSessionId(ctx);
      const cls: Qwen4Classification = await classifier.classify(commandLine, codeFacts as unknown as Record<string, unknown>, consent?.action).catch(() => ({
        verdict: "ask", status: "error", latencyMs: 0, raw: "",
      }));
      if (epoch !== startEpoch || getSessionId(ctx) !== startSession) return { block: true, reason: "Session changed during permission check." };
      const latest = settingsPermissionDecision(syntheticMessage, settingsLoader.load(ctx.cwd, active()), {
        cwd: ctx.cwd, bypassSandbox: true, threadId, activeQwen: active(), appDataDir: settingsLoader.appDataDir,
      });
      if (latest?.kind === "deny") return { block: true, reason: "Denied by updated permission policy." };
      if (active() && cls.verdict === "allow" && cls.status === "allow" && latest?.kind !== "ask") {
        stats.qwenAllow++;
        logAudit(ctx, {
          tool: "bash",
          target: commandLine.slice(0, 300),
          commandHead,
          layer: "layer5_qwen4_active",
          exactTaskConsent,
          verdict: "allow",
          shadowVerdict: cls.status,
          shadowLatencyMs: cls.latencyMs,
          userDecision: null,
        });
        return;
      }

      const tag = latest?.kind === "ask" ? "permissions.ask" : cls.status === "ask" ? `qwen4:ask (${cls.latencyMs}ms)` : `qwen4:${cls.status}`;
      const res = await askHuman(ctx, {
        title: `Allow bash? [${tag}]`,
        message: `Command: ${commandLine} — Classifier verdict: ${cls.status}${cls.error ? ` (${cls.error})` : ""} (${cls.latencyMs}ms).`,
        tool: "bash",
        target: commandLine.slice(0, 300),
        commandHead,
        layer: mode === "shadow" ? "layer5_qwen4_shadow" : "layer5_qwen4_active",
        reason: cls.status,
        exactTaskConsent,
        shadowVerdict: cls.status,
        shadowLatencyMs: cls.latencyMs,
      });
      return res;
    }

    // Layer 6: Human confirmation when classifier is disabled.
    const res = await askHuman(ctx, {
      title: "Allow bash? [unmatched]",
      message: `Command: ${commandLine} — Not matched by static allow rules.`,
      tool: "bash",
      target: commandLine.slice(0, 300),
      layer: "layer6_human",
      reason: "unmatched_command",
    });
    return res;
  }

  async function evaluateFileTool(
    toolName: string,
    rawPath: string | undefined,
    isWrite: boolean,
    ctx: PiExtensionContext,
  ): Promise<PiToolCallResult | void> {
    const cleaned = typeof rawPath === "string" && rawPath.trim() ? rawPath.trim() : ctx.cwd;
    const canonical = canonicalizePathDeep(cleaned, ctx.cwd);

    if ((!rawPath || !rawPath.trim()) && (isWrite || toolName === "read")) {
      return { block: true, reason: "Missing file path." };
    }
    const rules = settingsLoader.load(ctx.cwd, active());
    const syntheticMessage = {
      params: {
        toolCall: {
          name: isWrite ? "write_file" : "read_file",
          kind: isWrite ? "edit" : "read",
          rawInput: { Path: canonical },
        },
        options: SYNTHETIC_OPTIONS,
      },
    };
    const decision = settingsPermissionDecision(syntheticMessage, rules, {
      cwd: ctx.cwd,
      appDataDir: settingsLoader.appDataDir,
      threadId, activeQwen: active(),
    });

    if (decision?.kind === "deny") {
      stats.staticDenied++;
      logAudit(ctx, {
        tool: toolName,
        target: canonical.slice(0, 300),
        layer: "layer1_static_deny",
        verdict: "deny",
        userDecision: null,
      });
      return {
        block: true,
        reason: `Blocked by permission policy (${toolName} on ${canonical} matches permissions.deny).`,
      };
    }

    if (decision?.kind === "ask") {
      const reason = decision.reason ?? "permissions.ask";
      return askHuman(ctx, {
        title: `Allow ${toolName}? [${reason}]`,
        message: `Path: ${canonical} — ${reason}.`,
        tool: toolName,
        target: "",
        layer: decision.reason ? "layer1_" + decision.reason : "layer2_static_ask",
        reason,
      });
    }

    if (decision?.kind === "allow" || getAllowedWorkspaceRoots(ctx.cwd).some(root => isInsideOrEqual(canonical, root))) {
      stats.staticAllow++;
      logAudit(ctx, { tool: toolName, target: "", layer: "layer4_static", verdict: "allow" });
      return;
    }

    // Outside workspace and not in permissions.allow -> ask human.
    return askHuman(ctx, {
      title: `Allow ${toolName} outside workspace?`,
      message: `Path: ${canonical} (workspace: ${ctx.cwd}) — Path is outside workspace and not in permissions.allow.`,
      tool: toolName,
      target: canonical.slice(0, 300),
      layer: "layer6_outside_workspace",
      reason: "outside_workspace",
    });
  }

  async function evaluateMcpTool(
    server: string,
    tool: string,
    ctx: PiExtensionContext,
  ): Promise<PiToolCallResult | void> {
    const label = `${server}/${tool}`;
    const rules = settingsLoader.load(ctx.cwd, active());
    const syntheticMessage = {
      params: {
        toolCall: {
          name: "call_mcp_tool",
          rawInput: { ServerName: server, ToolName: tool },
        },
        options: SYNTHETIC_OPTIONS,
      },
    };
    const decision = settingsPermissionDecision(syntheticMessage, rules, {
      cwd: ctx.cwd,
      appDataDir: settingsLoader.appDataDir,
      threadId, activeQwen: active(),
    });

    if (decision?.kind === "deny") {
      stats.staticDenied++;
      logAudit(ctx, {
        tool: "mcp",
        target: label,
        layer: "layer1_static_deny",
        verdict: "deny",
        userDecision: null,
      });
      return {
        block: true,
        reason: `Blocked by permission policy (MCP ${label} matches permissions.deny).`,
      };
    }

    if (decision?.kind === "ask") {
      return askHuman(ctx, {
        title: `Allow MCP ${label}? [permissions.ask]`,
        message: `MCP tool: ${label} — Matches a permissions.ask rule.`,
        tool: "mcp",
        target: label,
        layer: "layer2_static_ask",
        reason: "static_ask",
      });
    }

    if (decision?.kind === "allow") {
      stats.staticAllow++;
      logAudit(ctx, {
        tool: "mcp",
        target: label,
        layer: "layer4_static",
        verdict: "allow",
        userDecision: null,
      });
      return;
    }

    return askHuman(ctx, {
      title: `Allow MCP ${label}?`,
      message: `MCP tool: ${label} — Not matched by permissions.allow.`,
      tool: "mcp",
      target: label,
      layer: "layer6_human",
      reason: "unmatched_mcp",
    });
  }

  async function handleToolCall(
    event: PiToolCallEvent,
    ctx: PiExtensionContext,
  ): Promise<PiToolCallResult | void> {
    if (onlyInBb && !process.env.BB_THREAD_ID && !process.env.BB_PI_BRIDGE_CHANNEL) return;
    if (mode === "full") return;

    const toolName = event.toolName;
    const input = event.input ?? {};

    if (BUILTIN_EXEC_TOOLS.has(toolName)) {
      const cmd = typeof input.command === "string" ? input.command : "";
      return evaluateBash(cmd, ctx);
    }

    if (BUILTIN_READ_TOOLS.has(toolName)) {
      const target = typeof input.path === "string" ? input.path : undefined;
      return evaluateFileTool(toolName, target, false, ctx);
    }

    if (BUILTIN_WRITE_TOOLS.has(toolName)) {
      const target = typeof input.path === "string" ? input.path : undefined;
      return evaluateFileTool(toolName, target, true, ctx);
    }

    if (READONLY_BB_TOOLS.has(toolName)) {
      stats.staticAllow++;
      logAudit(ctx, { tool: toolName, target: "", layer: "layer4_static", verdict: "allow" });
      return;
    }

    if (toolName === "bb_call_tool" && typeof input.name === "string" && READONLY_BB_TOOLS.has(input.name)) {
      stats.staticAllow++;
      logAudit(ctx, { tool: toolName, target: "", layer: "layer4_static", verdict: "allow" });
      return;
    }

    const mcp = extractMcpCall(event);
    if (mcp) {
      return evaluateMcpTool(mcp.server, mcp.tool, ctx);
    }

    // Unknown custom tool -> fail-closed to human confirmation.
    const preview = singleLinePreview(JSON.stringify(input), 260);
    return askHuman(ctx, {
      title: `Allow tool ${toolName}?`,
      message: `Tool: ${toolName}(${preview}) — Unclassified custom tool.`,
      tool: toolName,
      target: `${toolName}:${preview}`.slice(0, 300),
      layer: "layer6_custom_tool",
      reason: "custom_tool",
    });
  }

  function register(pi: PiExtensionAPI): void {
    pi.on("session_start", () => {
      epoch++;
    });

    pi.on("tool_call", (event, ctx) => handleToolCall(event, ctx));

    pi.registerCommand?.("gate", {
      description: "Inspect or switch permission gate mode: /gate [auto|shadow|full]",
      handler: (args, ctx) => {
        const arg = args.trim().toLowerCase();
        if (arg === "auto" || arg === "shadow" || arg === "full") {
          mode = arg;
          epoch++;
          ctx.ui.notify?.(`Permission gate mode set to: ${mode}`, "info");
          return;
        }
        const summary =
          `Permission gate: mode=${mode}, qwen4=${classifierEnabled ? "on" : "off"}, policy=${active() ? "v3" : "v1"}, scratchCleanup=off | ` +
          `allow(static=${stats.staticAllow}, scratch=${stats.scratchAllow}, qwen4=${stats.qwenAllow}, human=${stats.humanAllowed}) ` +
          `block(deny=${stats.staticDenied}, human=${stats.humanDenied}, noUI=${stats.headlessBlocked})`;
        ctx.ui.notify?.(summary, "info");
      },
    });
  }

  return {
    register,
    handleToolCall,
    getMode: () => mode,
    setMode: (next: PiGateMode) => {
      mode = next;
      epoch++;
    },
    getStats: () => ({ ...stats }),
  };
}

export default function registerPiPermissionGate(pi: PiExtensionAPI): void {
  const onlyInBb = process.env.BB_PI_GATE_FORCE !== "1" && process.env.BB_PI_GATE_ONLY_BB !== "0";
  createPiPermissionGate({ onlyInBb }).register(pi);
}
