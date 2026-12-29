import { experimental_acpLaunchSpecSchema, experimental_acpProviderBridge } from "@get-bb/plugin-sdk/provider-bridge/acp";
import { experimental_defineHostEntry, experimental_filterResolvedNativeRoots, experimental_nativeRootsHostContract } from "@get-bb/plugin-sdk/host";
import { threadStartParamsSchema, threadResumeParamsSchema, threadForkParamsSchema, turnStartParamsSchema } from "@get-bb/plugin-sdk/provider-bridge";
import { createAutoCompactionTracker } from "./auto-compaction.ts";
import { createBackgroundTaskTracker, defaultBackgroundTaskStatePath } from "./background-tasks.ts";
import { ANTIGRAVITY_ACP_DIALECT_ID, antigravityAcpDialect, applyThreadCommandDescriptionMessage, onToolUpdate, registerAntigravityAcpDialect } from "./dialect.ts";
import { jsonlOutput, presentModeControlMessage } from "./mode-controls.ts";
import { mapPromptMode } from "./prompt-mode.ts";
import { createProfileBindings } from "./profile-bindings.ts";
import { createSubagentController, type PendingSubagentPolicyInput, type ThreadPolicy } from "./subagents.ts";
import { BoundedMap, BoundedSet, sanitizeSubprocessEnv } from "./runtime-primitives.ts";
import { readSwarmBoard, readSwarmScreenshot } from "./swarm-board.ts";
import { hostContract } from "./swarm-contract.ts";
import { readAntigravityProviderUsage } from "./usage.ts";
import { createQuotaLimitTracker } from "./quota-limit.ts";
import { AGY_LOGIN_COMMAND, MINIMUM_SUPPORTED_AGY_VERSION, planAntigravityInstallationRun, readAntigravityHealth, readAntigravityInstallationStatus } from "./maintenance.ts";
import { ensureStableProxyHostFile, resolveAntigravityCommand, resolveAntigravityLaunchProfile, resolveAntigravityLaunchSpec, resolveAntigravityProfileArgs } from "./cli.ts";
import {
  AGY_ACP_PROXY_FLAG,
  clearBackgroundDeniedState,
  createSessionInstructionsCoordinator,
  readBackgroundDeniedState,
  runAgyAcpProxy,
} from "./acp-proxy.ts";
import { RememberedGrantsStore } from "./remembered-grants.ts";
import { resolveAgyAppDataDir, resolveAgyProfile } from "./agy-fork.ts";
import { resolveAgyPluginSkillRoots } from "./agy-plugins.ts";
import { readAgyAuthStateStamp } from "./auth-state.ts";
import { statSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const isAcpProxyProcess = process.argv[2] === AGY_ACP_PROXY_FLAG;
const MAX_TRACKED_SANDBOX_ESCAPES = 500;
const LOCAL_IMAGE_INPUT_METHODS = new Set(["thread/start", "turn/start", "turn/steer"]);
const ACP_DEFAULT_MODEL_ID = "acp-default";
const MODEL_LIST_FALLBACK_ERROR =
  "Antigravity model discovery returned no concrete models; keeping the cached model catalog.";

function hasConcreteModel(entries: unknown): boolean {
  if (!Array.isArray(entries)) return false;
  return entries.some(entry => {
    if (!entry || typeof entry !== "object") return false;
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== "string") return false;
    const trimmed = id.trim();
    return trimmed.length > 0 && trimmed !== ACP_DEFAULT_MODEL_ID;
  });
}

/**
 * Returns true when a `model/list` result contains no concrete Antigravity models (empty or only
 * BB's synthetic `acp-default` fallback), so the host rejects transient discovery failures instead
 * of letting BB overwrite its cached multi-model catalog.
 */
export function isSyntheticDefaultOnlyModelList(result: unknown): boolean {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const record = result as { models?: unknown; selectedOnlyModels?: unknown };
  if (!Array.isArray(record.models)) return false;
  return !hasConcreteModel(record.models) && !hasConcreteModel(record.selectedOnlyModels);
}

export function findEmptyLocalImageError(parsed: unknown): { id: string | number; message: string } | null {
  if (!parsed || typeof parsed !== "object") return null;
  const req = parsed as { id?: unknown; method?: unknown; params?: { input?: unknown } };
  if ((typeof req.id !== "string" && typeof req.id !== "number") || typeof req.method !== "string") return null;
  if (!LOCAL_IMAGE_INPUT_METHODS.has(req.method)) return null;
  const input = req.params?.input;
  if (!Array.isArray(input) || input.length === 0) return null;

  const emptyNames: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    if (!item || typeof item !== "object") continue;
    const candidate = item as { type?: unknown; path?: unknown };
    if (candidate.type !== "localImage" || typeof candidate.path !== "string" || candidate.path.length === 0) continue;
    let size: number;
    try {
      const info = statSync(candidate.path);
      if (!info.isFile()) continue;
      size = info.size;
    } catch {
      continue;
    }
    if (size === 0) {
      const name = basename(candidate.path) || "image";
      if (!seen.has(name)) {
        seen.add(name);
        emptyNames.push(name);
      }
    }
  }
  if (emptyNames.length === 0) return null;
  const message = emptyNames.length === 1
    ? `Attached image "${emptyNames[0]}" is empty (0 bytes) on disk, so Antigravity cannot read it. Re-attach the image or send a fresh copy.`
    : `Attached images ${emptyNames.map(name => `"${name}"`).join(", ")} are empty (0 bytes) on disk, so Antigravity cannot read them. Re-attach them or send fresh copies.`;
  return { id: req.id, message };
}

let rawStdoutWrite: typeof process.stdout.write | null = null;
let trackerInstance: ReturnType<typeof createBackgroundTaskTracker> | null = null;
let autoCompactionInstance: ReturnType<typeof createAutoCompactionTracker> | null = null;
let profileBindings: ReturnType<typeof createProfileBindings> | undefined;
let sessionInstructions: ReturnType<typeof createSessionInstructionsCoordinator> | undefined;
let quotaLimits: ReturnType<typeof createQuotaLimitTracker> | undefined;

function getProfileBindings() {
  return profileBindings ??= createProfileBindings();
}

function getQuotaLimits() {
  return quotaLimits ??= createQuotaLimitTracker({
    onTurnOutcome(threadId, outcome) {
      sessionInstructions?.recordTurnOutcome(threadId, outcome);
    },
  });
}

function getSessionInstructions() {
  return sessionInstructions ??= createSessionInstructionsCoordinator({
    resolveAppDataDir: request => resolveAntigravityLaunchProfile(request).appDataDir,
    deferBridgeTools: antigravityAcpDialect.deferBridgeTools === true,
  });
}

function getAutoCompactionTracker() {
  if (!autoCompactionInstance) {
    autoCompactionInstance = createAutoCompactionTracker();
  }
  return autoCompactionInstance;
}

function getBackgroundTaskTracker() {
  if (!trackerInstance) {
    trackerInstance = createBackgroundTaskTracker({
      persistPath: defaultBackgroundTaskStatePath(),
      onAsyncDeltas(threadId, deltas) {
        if (!deltas.length) return;
        const write = rawStdoutWrite ?? process.stdout.write.bind(process.stdout);
        write(`${JSON.stringify({ jsonrpc: "2.0", method: "thread/delta", params: { threadId, deltas } })}\n`);
      },
    });
  }
  return trackerInstance;
}

const unscopedSandboxEscapeIds = new BoundedSet<string>(MAX_TRACKED_SANDBOX_ESCAPES);
const sandboxEscapeByThread = new Map<string, BoundedSet<string>>();
const threadCwds = new Map<string, string>();
const openAssistantStreams = new Set<string>();

function rememberUnscopedSandboxEscape(toolCallId: string): void {
  unscopedSandboxEscapeIds.add(toolCallId);
}

function rememberThreadSandboxEscape(threadId: string, itemId: string): void {
  let set = sandboxEscapeByThread.get(threadId);
  if (!set) {
    set = new BoundedSet<string>(MAX_TRACKED_SANDBOX_ESCAPES);
    sandboxEscapeByThread.set(threadId, set);
  }
  set.add(itemId);
}

export function recordSandboxEscapeToolCall(toolCallId: string, threadId?: string): void {
  if (!toolCallId) return;
  if (threadId) rememberThreadSandboxEscape(threadId, toolCallId);
  else rememberUnscopedSandboxEscape(toolCallId);
}

function recordSandboxEscapeDeltas(message: any): void {
  const params = message?.params;
  if (message?.method !== "thread/delta" || typeof params?.threadId !== "string" || !Array.isArray(params.deltas)) {
    return;
  }
  for (const delta of params.deltas) {
    const presentation = delta?.presentation;
    if (!presentation || typeof presentation !== "object") continue;
    const hasBadge = isSandboxEscapeBadge(presentation.badge);
    if (!hasBadge) continue;
    const itemId =
      typeof delta.key?.providerItemId === "string" && delta.key.providerItemId.length > 0
        ? delta.key.providerItemId
        : typeof delta.item?.id === "string" && delta.item.id.length > 0
          ? delta.item.id
          : null;
    if (itemId) {
      unscopedSandboxEscapeIds.delete(itemId);
      rememberThreadSandboxEscape(params.threadId, itemId);
    }
  }
}

if (!isAcpProxyProcess) {
  registerAntigravityAcpDialect();
  onToolUpdate(event => {
    const rawInput = event?.rawInput && typeof event.rawInput === "object" ? (event.rawInput as Record<string, unknown>) : null;
    if (rawInput?.BypassSandbox === true && typeof event.toolCallId === "string" && event.toolCallId.length > 0) {
      rememberUnscopedSandboxEscape(event.toolCallId);
    }
    getBackgroundTaskTracker().recordToolEvent({ ...event, rawInput: rawInput ?? undefined });
  });
}

function parseMaintenanceRequest(parsed: unknown): {
  id: string | number;
  method: "provider/usage" | "provider/health" | "provider/installation/status" | "provider/installation/run";
  action?: "install" | "update";
  checkUpdates?: boolean;
  command: string;
  cwd?: string;
  env?: Record<string, string>;
} | null {
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  const method = record.method;
  if (
    method !== "provider/usage" &&
    method !== "provider/health" &&
    method !== "provider/installation/status" &&
    method !== "provider/installation/run"
  ) {
    return null;
  }
  const id = record.id;
  if (typeof id !== "string" && typeof id !== "number") return null;
  const params = record.params && typeof record.params === "object" ? (record.params as Record<string, unknown>) : undefined;
  const providerOptions =
    params?.providerOptions && typeof params.providerOptions === "object"
      ? (params.providerOptions as Record<string, unknown>)
      : undefined;
  const spec = experimental_acpLaunchSpecSchema.safeParse(providerOptions?.acpLaunchSpec);
  const action = params?.action === "install" || params?.action === "update" ? params.action : undefined;
  const checkUpdates = typeof params?.checkUpdates === "boolean" ? params.checkUpdates : undefined;
  const envVars =
    params?.envVars && typeof params.envVars === "object" && !Array.isArray(params.envVars)
      ? (params.envVars as Record<string, string>)
      : undefined;
  return {
    id,
    method,
    action,
    checkUpdates,
    command: spec.success ? spec.data.command : "agy",
    cwd: spec.success ? spec.data.cwd : (typeof params?.cwd === "string" ? params.cwd : undefined),
    env: { ...(spec.success ? spec.data.env : undefined), ...envVars },
  };
}

let stdoutFilterInstalled = false;
const hostFile = fileURLToPath(import.meta.url);
let proxyStateDir: string | undefined;
let proxyHostCacheDir: string | undefined;
const commandDescriptionsThreads = new Map<string, boolean>();
const nativeAutoOffered = new Set<string>();
const nativeAutoWarned = new Set<string>();

// Read the native options before hiding the mode select from BB.
function recordNativeModes(message: any): void {
  const params = message?.params;
  if (message?.method !== "thread/delta" || typeof params?.threadId !== "string" || !Array.isArray(params.deltas)) return;
  for (const delta of params.deltas) {
    const options = delta?.payload?.options;
    if (delta?.kind !== "extension.state" || delta.extensionKind !== "bb/session-options" || !Array.isArray(options)) continue;
    const mode = options.find(option => option?.id === "mode" && option.type === "select");
    if (Array.isArray(mode?.values) && mode.values.some((value: unknown) =>
      value !== null && typeof value === "object" && "id" in value && value.id === "auto"
    )) {
      nativeAutoOffered.add(params.threadId);
    } else {
      nativeAutoOffered.delete(params.threadId);
    }
  }
}

function warnIfNativeAutoUnavailable(request: any): void {
  const threadId = request?.params?.threadId;
  if ((request?.method !== "turn/start" && request?.method !== "turn/steer") ||
      typeof threadId !== "string" || request.params.options?.permissionMode !== "auto" ||
      nativeAutoOffered.has(threadId) || nativeAutoWarned.has(threadId)) return;
  nativeAutoWarned.add(threadId);
  const write = rawStdoutWrite ?? process.stdout.write.bind(process.stdout);
  write(`${JSON.stringify({
    jsonrpc: "2.0",
    method: "thread/delta",
    params: { threadId, deltas: [{
      kind: "provider.warning",
      summary: "Antigravity Auto is unavailable",
      details: "Auto requires agy 1.5.4+, account rollout, and the OS terminal sandbox. Turns without /plan use Accept edits with user review. You can enable the CLI sandbox in plugin settings.",
    }] },
  })}\n`);
}

interface PendingHostMetadataInput {
  readonly clearNativeAutoOffered: boolean;
  readonly cwd?: string;
  readonly commandDescriptionsEnabled?: boolean;
}

function extractHostThreadMetadataInput(request: any): PendingHostMetadataInput {
  const method = request?.method;
  const params = request?.params;
  if (!params || typeof params !== "object" || typeof params.threadId !== "string") {
    return { clearNativeAutoOffered: false };
  }

  const clearNativeAutoOffered =
    method === "thread/start" || method === "thread/resume" || method === "thread/fork";
  const cwd = typeof params.cwd === "string" && params.cwd.trim().length > 0 ? resolve(params.cwd) : undefined;

  const schema = method === "thread/start" ? threadStartParamsSchema
    : method === "thread/resume" ? threadResumeParamsSchema
    : method === "thread/fork" ? threadForkParamsSchema
    : method === "turn/start" ? turnStartParamsSchema : null;
  const parsed = schema?.safeParse(params);
  const options = parsed?.success
    ? parsed.data.options
    : (schema || method === "turn/steer") &&
      params.options && typeof params.options === "object" && !Array.isArray(params.options)
      ? params.options
      : null;

  const commandDescriptionsEnabled =
    options && typeof options === "object" && typeof options.providerOptions?.commandDescriptionsEnabled === "boolean"
      ? options.providerOptions.commandDescriptionsEnabled
      : undefined;

  return {
    clearNativeAutoOffered,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(commandDescriptionsEnabled !== undefined ? { commandDescriptionsEnabled } : {}),
  };
}

function applyHostThreadMetadataInput(
  threadId: string,
  input: PendingHostMetadataInput,
  { clearNativeAuto = false }: { clearNativeAuto?: boolean } = {},
): void {
  if (clearNativeAuto && input.clearNativeAutoOffered) {
    nativeAutoOffered.delete(threadId);
  }
  if (input.cwd !== undefined) {
    threadCwds.set(threadId, input.cwd);
  }
  if (input.commandDescriptionsEnabled !== undefined) {
    commandDescriptionsThreads.set(threadId, input.commandDescriptionsEnabled);
  }
}

export function rememberApprovalSetting(request: any) {
  subagentController.rememberAndTransformRequest("", request);
  const threadId = request?.params?.threadId;
  if (typeof threadId === "string") {
    applyHostThreadMetadataInput(threadId, extractHostThreadMetadataInput(request), { clearNativeAuto: true });
  }
}

function applyAntigravityDefaults(line: string, parsed: unknown): { line: string; parsed: unknown } {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { line, parsed };
  const record = parsed as Record<string, any>;
  const params = record.params && typeof record.params === "object" && !Array.isArray(record.params)
    ? (record.params as Record<string, any>)
    : null;
  if (!params) return { line, parsed };
  const options = params.options && typeof params.options === "object" && !Array.isArray(params.options)
    ? (params.options as Record<string, any>)
    : null;
  const providerOptions = options?.providerOptions && typeof options.providerOptions === "object" && !Array.isArray(options.providerOptions)
    ? (options.providerOptions as Record<string, any>)
    : null;
  if (providerOptions && (!providerOptions.acpDialect || providerOptions.acpDialect === "acp")) {
    const updated = {
      ...record,
      params: {
        ...params,
        options: {
          ...options,
          providerOptions: {
            ...providerOptions,
            acpDialect: ANTIGRAVITY_ACP_DIALECT_ID,
          },
        },
      },
    };
    return { line: JSON.stringify(updated), parsed: updated };
  }
  return { line, parsed };
}

function isPathOutsideWorkspace(writeScope: string, workspaceCwd: string): boolean {
  const rel = relative(resolve(workspaceCwd), resolve(workspaceCwd, writeScope));
  return rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);
}

function isSandboxEscapeBadge(badge: { label?: unknown } | undefined): boolean {
  return typeof badge?.label === "string" && /outside\s+(?:of\s+)?sandbox/i.test(badge.label);
}

function isSandboxEscapeApproval(payload: any, threadId?: string): boolean {
  const itemId = typeof payload?.subject?.itemId === "string" ? payload.subject.itemId : null;
  if (itemId) {
    if (unscopedSandboxEscapeIds.has(itemId)) return true;
    if (threadId && sandboxEscapeByThread.get(threadId)?.has(itemId)) return true;
  }
  const reason = typeof payload?.reason === "string" ? payload.reason : "";
  if (/\b(?:outside\s+(?:of\s+)?sandbox|bypass\s*sandbox|sandbox\s+escape)\b/i.test(reason)) return true;
  if (isSandboxEscapeBadge(payload?.subject?.presentation?.badge)) return true;
  if (payload?.subject?.rawInput?.BypassSandbox === true) return true;
  if (payload?.subject?.kind === "file_change" && typeof payload.subject.writeScope === "string" && threadId) {
    const effectiveCwd =
      threadCwds.get(threadId) ??
      (!subagentController.getThreadPolicy(threadId) ? getOpeningPendingPolicyRequest(threadId)?.metadata.cwd : undefined);
    if (effectiveCwd !== undefined && isPathOutsideWorkspace(payload.subject.writeScope, effectiveCwd)) {
      return true;
    }
  }
  return false;
}

function replyToAcpBridge(line: string): void {
  queueMicrotask(() => experimental_acpProviderBridge.handleLine(line));
}

const subagentController = createSubagentController({
  replyToBridge: replyToAcpBridge,
  rememberedGrants: new RememberedGrantsStore(),
});

export function interceptApproval(
  line: string,
  { subagents = subagentController, reply = replyToAcpBridge } = {},
): boolean {
  let message: any;
  try { message = JSON.parse(line); } catch { return false; }
  return interceptApprovalMessage(message, subagents, reply);
}

function interceptApprovalMessage(
  message: any,
  subagents = subagentController,
  reply = replyToAcpBridge,
): boolean {
  if (message?.method !== "interaction/request") return false;
  const decision = subagents.decideApproval(
    message,
    isSandboxEscapeApproval,
    subagents === subagentController
      ? threadId => getOpeningPendingPolicyRequest(threadId)?.initialSubagentPolicy
      : undefined,
  );
  switch (decision.kind) {
    case "forward":
      return false;
    case "deny":
      reply(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { decision: "deny", grantedPermissions: null } }));
      return true;
    case "deny-error":
      reply(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: decision.message } }));
      return true;
    case "allow":
      reply(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { decision: decision.decision, grantedPermissions: null } }));
      return true;
    default: {
      const _exhaustive: never = decision;
      return _exhaustive;
    }
  }
}

const assistantTextClose = {
  kind: "item.textClose",
  key: { channel: "assistant" },
  channel: "agentMessage",
} as const;

const STREAM_RESET_KINDS = new Set(["turn.boundary", "session.reset", "session.ended"]);
const STREAM_INTERRUPTING_KINDS = new Set(["input.accepted", "input.provider", "turn.open"]);

// SDK 0.6.216 leaves an open agentMessage stream unclosed when another text
// channel starts (such as agent_thought_chunk) or a steered/new input begins mid-stream.
export function closeOpenAssistantStream<Delta extends { kind?: string; channel?: string }>(
  threadId: string,
  deltas: readonly Delta[],
  openStreams: Set<string>,
): readonly (Delta | typeof assistantTextClose)[] {
  let ordered: (Delta | typeof assistantTextClose)[] | undefined;
  for (const [index, delta] of deltas.entries()) {
    const kind = delta?.kind;
    if (typeof kind === "string" && STREAM_RESET_KINDS.has(kind)) {
      openStreams.delete(threadId);
    } else if (delta?.channel === "agentMessage") {
      if (kind === "item.textDelta") openStreams.add(threadId);
      if (kind === "item.textClose") openStreams.delete(threadId);
    } else if (
      ((typeof kind === "string" && STREAM_INTERRUPTING_KINDS.has(kind)) ||
        (kind === "item.textDelta" && typeof delta.channel === "string" && delta.channel !== "agentMessage")) &&
      openStreams.delete(threadId)
    ) {
      ordered ??= deltas.slice(0, index);
      ordered.push(assistantTextClose);
    }
    ordered?.push(delta);
  }
  return ordered ?? deltas;
}

const MAX_OPENING_IDENTITY_THREADS = 512;
const openingIdentityThreads = new BoundedSet<string>(MAX_OPENING_IDENTITY_THREADS);

type PolicyCommitMethod = "thread/start" | "thread/resume" | "thread/fork" | "turn/start";
const POLICY_COMMIT_METHODS = new Set<PolicyCommitMethod>([
  "thread/start",
  "thread/resume",
  "thread/fork",
  "turn/start",
]);
const OPENING_POLICY_METHODS = new Set<PolicyCommitMethod>([
  "thread/start",
  "thread/resume",
  "thread/fork",
]);
function isPolicyCommitMethod(method: string | undefined): method is PolicyCommitMethod {
  return method !== undefined && POLICY_COMMIT_METHODS.has(method as PolicyCommitMethod);
}
const MAX_PENDING_POLICY_COMMITS = 512;
const MAX_QUEUED_STEER_POLICIES_PER_THREAD = 64;
interface PendingPolicyRequest {
  readonly id: string | number;
  readonly method: PolicyCommitMethod;
  readonly threadId: string;
  readonly subagentInput?: PendingSubagentPolicyInput;
  readonly initialSubagentPolicy?: ThreadPolicy;
  readonly metadata: PendingHostMetadataInput;
}
interface PendingSteerPolicy {
  readonly threadId: string;
  readonly clientRequestId?: string;
  readonly subagentInput: PendingSubagentPolicyInput;
  readonly metadata: PendingHostMetadataInput;
}
interface QueuedSteerPolicy {
  readonly clientRequestId: string;
  readonly subagentInput: PendingSubagentPolicyInput;
  readonly metadata: PendingHostMetadataInput;
}
interface PendingThreadTeardown {
  readonly method: "thread/stop" | "thread/discard";
  readonly threadId: string;
  readonly request: unknown;
}
const pendingPolicyRequestsByThread = new Map<string, PendingPolicyRequest[]>();
const pendingPolicyThreadByRequestId = new BoundedMap<string | number, string>(MAX_PENDING_POLICY_COMMITS);
const pendingSteerPoliciesByRequestId = new BoundedMap<string | number, PendingSteerPolicy>(MAX_PENDING_POLICY_COMMITS);
const queuedSteerPoliciesByThread = new Map<string, QueuedSteerPolicy[]>();
const pendingThreadTeardowns = new BoundedMap<string | number, PendingThreadTeardown>(MAX_PENDING_POLICY_COMMITS);
const pendingModelListRequestIds = new BoundedSet<string | number>(MAX_PENDING_POLICY_COMMITS);

function commitThreadTeardown({ method, threadId, request }: PendingThreadTeardown): string[] {
  getProfileBindings().handleRequest(request);
  getSessionInstructions().handleInboundRequest(request, proxyStateDir);
  getAutoCompactionTracker().handleInboundRequest(request);
  const closeDeltas = getBackgroundTaskTracker().handleInboundRequest(request);
  notifyThreadLifecycle(method === "thread/stop" ? "onThreadStop" : "onThreadDiscard", threadId);
  if (closeDeltas.length === 0) return [];
  return [JSON.stringify({ jsonrpc: "2.0", method: "thread/delta", params: { threadId, deltas: closeDeltas } })];
}

function getOpeningPendingPolicyRequest(threadId: string): PendingPolicyRequest | undefined {
  const queue = pendingPolicyRequestsByThread.get(threadId);
  if (!queue) return undefined;
  return queue.find(entry => OPENING_POLICY_METHODS.has(entry.method));
}

function hasPendingSubagentsDisabled(threadId: string): boolean {
  const queue = pendingPolicyRequestsByThread.get(threadId);
  return queue ? queue.some(entry => entry.initialSubagentPolicy?.subagentsEnabled === false) : false;
}

function stagePendingPolicyRequest(entry: PendingPolicyRequest): void {
  const existingThread = pendingPolicyThreadByRequestId.get(entry.id);
  if (existingThread !== undefined) discardPendingPolicyRequest(entry.id);
  if (pendingPolicyThreadByRequestId.size >= MAX_PENDING_POLICY_COMMITS) {
    const oldestId = pendingPolicyThreadByRequestId.keys().next().value;
    if (oldestId !== undefined) discardPendingPolicyRequest(oldestId);
  }
  let queue = pendingPolicyRequestsByThread.get(entry.threadId);
  if (!queue) {
    queue = [];
    pendingPolicyRequestsByThread.set(entry.threadId, queue);
  }
  queue.push(entry);
  pendingPolicyThreadByRequestId.set(entry.id, entry.threadId);
}

/** Commits an accepted policy reply on top of accepted state and prunes superseded older entries. */
function commitPendingPolicyRequest(requestId: string | number): void {
  const threadId = pendingPolicyThreadByRequestId.get(requestId);
  if (threadId === undefined) return;
  const queue = pendingPolicyRequestsByThread.get(threadId);
  if (!queue) {
    pendingPolicyThreadByRequestId.delete(requestId);
    return;
  }
  const index = queue.findIndex(entry => entry.id === requestId);
  if (index === -1) {
    pendingPolicyThreadByRequestId.delete(requestId);
    return;
  }
  const committed = queue.splice(0, index + 1);
  for (const entry of committed) pendingPolicyThreadByRequestId.delete(entry.id);
  if (queue.length === 0) pendingPolicyRequestsByThread.delete(threadId);
  const accepted = committed[committed.length - 1];
  if (!accepted) return;
  queuedSteerPoliciesByThread.delete(accepted.threadId);
  if (accepted.subagentInput) subagentController.commitPolicyInput(accepted.subagentInput);
  applyHostThreadMetadataInput(accepted.threadId, accepted.metadata);
}

function enqueueSteerPolicy(threadId: string, entry: QueuedSteerPolicy): void {
  let queue = queuedSteerPoliciesByThread.get(threadId);
  if (!queue) {
    queue = [];
    queuedSteerPoliciesByThread.set(threadId, queue);
  }
  queue.push(entry);
  if (queue.length > MAX_QUEUED_STEER_POLICIES_PER_THREAD) {
    queue.splice(0, queue.length - MAX_QUEUED_STEER_POLICIES_PER_THREAD);
  }
}

function stagePendingSteerPolicy(requestId: string | number, entry: PendingSteerPolicy): void {
  pendingSteerPoliciesByRequestId.set(requestId, entry);
}

function promotePendingSteerPolicy(requestId: string | number): void {
  const pending = pendingSteerPoliciesByRequestId.get(requestId);
  if (!pending) return;
  pendingSteerPoliciesByRequestId.delete(requestId);
  if (pending.clientRequestId) {
    enqueueSteerPolicy(pending.threadId, {
      clientRequestId: pending.clientRequestId,
      subagentInput: pending.subagentInput,
      metadata: pending.metadata,
    });
  }
}

function discardPendingSteerPolicy(requestId: string | number): void {
  pendingSteerPoliciesByRequestId.delete(requestId);
}

function activateQueuedSteerPolicy(threadId: string, clientRequestId: string): void {
  const queue = queuedSteerPoliciesByThread.get(threadId);
  if (!queue || queue.length === 0) return;
  const index = queue.findIndex(entry => entry.clientRequestId === clientRequestId);
  if (index === -1) return;
  const activated = queue.splice(0, index + 1)[index];
  if (queue.length === 0) queuedSteerPoliciesByThread.delete(threadId);
  if (!activated) return;
  subagentController.commitPolicyInput(activated.subagentInput);
  applyHostThreadMetadataInput(threadId, activated.metadata);
}

function clearSteerPoliciesForThread(threadId: string): void {
  queuedSteerPoliciesByThread.delete(threadId);
  for (const [id, entry] of pendingSteerPoliciesByRequestId) {
    if (entry.threadId === threadId) pendingSteerPoliciesByRequestId.delete(id);
  }
}

/** Drops a single rejected, throwing, or evicted pending policy entry without touching accepted state. */
function discardPendingPolicyRequest(requestId: string | number): void {
  const threadId = pendingPolicyThreadByRequestId.get(requestId);
  if (threadId === undefined) return;
  pendingPolicyThreadByRequestId.delete(requestId);
  const queue = pendingPolicyRequestsByThread.get(threadId);
  if (!queue) return;
  const index = queue.findIndex(entry => entry.id === requestId);
  if (index !== -1) queue.splice(index, 1);
  if (queue.length === 0) pendingPolicyRequestsByThread.delete(threadId);
}

function clearPendingPolicyRequestsForThread(threadId: string): void {
  const queue = pendingPolicyRequestsByThread.get(threadId);
  if (!queue) return;
  for (const entry of queue) pendingPolicyThreadByRequestId.delete(entry.id);
  pendingPolicyRequestsByThread.delete(threadId);
}

function processBridgeOutputLine(line: string): string[] {
  let message;
  try { message = JSON.parse(line); } catch { return [line]; }

  if (message?.method === "thread/identity" && typeof message.params?.threadId === "string") {
    openingIdentityThreads.add(message.params.threadId);
    // A new worker just opened; drop stale native Auto capability before its snapshot arrives.
    nativeAutoOffered.delete(message.params.threadId);
  }
  if (interceptApprovalMessage(message)) return [];
  const approvalChanged = subagentController.prepareApprovalForClient(message, isSandboxEscapeApproval);
  // Run profileBindings before settling policy commits and sessionInstructions so a reply
  // rewritten into STATE_ERROR or MISMATCH discards pending policy and preserves releasedThreads.
  const profileChanged = getProfileBindings().processStdoutMessage(message);
  let teardownDeltaLines: string[] = [];
  let modelListChanged = false;
  if (
    message &&
    !message.method &&
    (typeof message.id === "string" || typeof message.id === "number") &&
    ("result" in message || "error" in message)
  ) {
    if (message.error) {
      discardPendingPolicyRequest(message.id);
      discardPendingSteerPolicy(message.id);
    } else {
      commitPendingPolicyRequest(message.id);
      promotePendingSteerPolicy(message.id);
    }
    const pendingTeardown = pendingThreadTeardowns.get(message.id);
    if (pendingTeardown) {
      pendingThreadTeardowns.delete(message.id);
      if (!message.error) {
        teardownDeltaLines = commitThreadTeardown(pendingTeardown);
      }
    }
    if (pendingModelListRequestIds.delete(message.id) && !message.error && isSyntheticDefaultOnlyModelList(message.result)) {
      delete message.result;
      message.error = { code: -32000, message: MODEL_LIST_FALLBACK_ERROR };
      modelListChanged = true;
    }
  }
  getSessionInstructions().processStdoutMessage(message);
  recordNativeModes(message);
  const modesChanged = presentModeControlMessage(message);
  const descriptionsChanged = applyThreadCommandDescriptionMessage(message, commandDescriptionsThreads);
  recordSandboxEscapeDeltas(message);
  let tasksChanged = false;
  let streamChanged = false;
  const params = message?.params;
  if (message?.method === "thread/delta" && typeof params?.threadId === "string" && Array.isArray(params.deltas)) {
    for (const delta of params.deltas) {
      if (delta?.kind === "input.accepted" && typeof delta.clientRequestId === "string") {
        activateQueuedSteerPolicy(params.threadId, delta.clientRequestId);
      } else if (delta?.kind === "turn.boundary") {
        queuedSteerPoliciesByThread.delete(params.threadId);
      }
    }
    tasksChanged = getBackgroundTaskTracker().processStdoutMessage(message);
    const ordered = closeOpenAssistantStream(params.threadId, params.deltas, openAssistantStreams);
    const quotaChecked = getQuotaLimits().processDeltas(params.threadId, ordered);
    streamChanged = quotaChecked !== params.deltas;
    if (streamChanged) params.deltas = quotaChecked;
  }
  // Run after quotaLimits so synthetic auto-compaction items never clear a buffered
  // quota notice, and so quota exhaustion during manual /compact closes as failed.
  const compactionChanged = getAutoCompactionTracker().processStdoutMessage(message);
  if (message?.method === "thread/delta" && typeof params?.threadId === "string" && Array.isArray(params.deltas)) {
    // The SDK emits identity then reset when a new worker opens. Keep the state staged for that worker,
    // keyed per thread so interleaved messages from other threads cannot clobber the opening marker.
    const wasOpeningIdentity = openingIdentityThreads.delete(params.threadId);
    const sessionEndIndex = params.deltas.findIndex((delta: { kind?: unknown }) => delta?.kind === "session.ended" ||
      (delta?.kind === "session.reset" && !wasOpeningIdentity));
    if (sessionEndIndex !== -1) {
      const closeDeltas = getBackgroundTaskTracker().closeThread(params.threadId);
      if (closeDeltas.length > 0) {
        params.deltas = [
          ...params.deltas.slice(0, sessionEndIndex),
          ...closeDeltas,
          ...params.deltas.slice(sessionEndIndex),
        ];
        tasksChanged = true;
      }
      notifyThreadLifecycle("onSessionEnded", params.threadId);
    }
  }
  const responseLine = profileChanged || modelListChanged || approvalChanged || modesChanged || descriptionsChanged || compactionChanged || tasksChanged || streamChanged
    ? JSON.stringify(message)
    : line;
  return teardownDeltaLines.length > 0 ? [...teardownDeltaLines, responseLine] : [responseLine];
}

function ensureStdoutFilter() {
  if (stdoutFilterInstalled) return;
  stdoutFilterInstalled = true;
  registerAntigravityAcpDialect();
  const write = process.stdout.write.bind(process.stdout);
  rawStdoutWrite = write;
  const output = jsonlOutput(processBridgeOutputLine);
  output.on("data", chunk => write(chunk));
  process.stdout.write = ((chunk: any, encodingOrCallback?: any, callback?: any) =>
    output.write(chunk, encodingOrCallback, callback)) as typeof process.stdout.write;
}

interface ThreadLifecycle {
  onThreadStop?(threadId: string): void;
  onThreadDiscard?(threadId: string): void;
  onSessionEnded?(threadId: string): void;
  dispose(): void;
}

const hostThreadCollections = [
  commandDescriptionsThreads,
  sandboxEscapeByThread, threadCwds, openAssistantStreams, nativeAutoOffered, nativeAutoWarned,
  openingIdentityThreads,
];
function clearHostThread(threadId: string): void {
  for (const collection of hostThreadCollections) collection.delete(threadId);
  clearPendingPolicyRequestsForThread(threadId);
  clearSteerPoliciesForThread(threadId);
}
const hostThreadState: ThreadLifecycle = {
  onThreadStop: clearHostThread,
  onThreadDiscard(threadId: string) {
    clearHostThread(threadId);
    clearBackgroundDeniedState(proxyStateDir, threadId);
  },
  onSessionEnded: clearHostThread,
  dispose() {
    for (const collection of hostThreadCollections) collection.clear();
    pendingPolicyRequestsByThread.clear();
    pendingPolicyThreadByRequestId.clear();
    pendingSteerPoliciesByRequestId.clear();
    queuedSteerPoliciesByThread.clear();
    pendingThreadTeardowns.clear();
    pendingModelListRequestIds.clear();
    unscopedSandboxEscapeIds.clear();
  },
};

function threadLifecycles(): readonly (ThreadLifecycle | null | undefined)[] {
  return [
    hostThreadState,
    subagentController,
    profileBindings,
    sessionInstructions && {
      onSessionEnded: threadId => sessionInstructions?.onSessionEnded(threadId, proxyStateDir),
      dispose: sessionInstructions.dispose,
    },
    autoCompactionInstance,
    trackerInstance,
    quotaLimits && { ...quotaLimits, onThreadDiscard: quotaLimits.forgetThread, onSessionEnded: quotaLimits.onThreadStop },
  ];
}

function notifyThreadLifecycle(event: Exclude<keyof ThreadLifecycle, "dispose">, threadId: string): void {
  for (const tracker of threadLifecycles()) tracker?.[event]?.(threadId);
}

function disposeTracker(): void {
  for (const tracker of threadLifecycles()) tracker?.dispose();
  trackerInstance = null;
  autoCompactionInstance = null;
  profileBindings = undefined;
  sessionInstructions = undefined;
  quotaLimits = undefined;
  proxyStateDir = undefined;
  proxyHostCacheDir = undefined;
}

function writeRequestError({ id, message }: { id: string | number; message: string }): void {
  const write = rawStdoutWrite ?? process.stdout.write.bind(process.stdout);
  write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message } })}\n`);
}

function handleMaintenanceRequest(maintenanceRequest: NonNullable<ReturnType<typeof parseMaintenanceRequest>>): void {
  const write = rawStdoutWrite ?? process.stdout.write.bind(process.stdout);
  const probeOptions = {
    command: maintenanceRequest.command,
    cwd: maintenanceRequest.cwd,
    env: sanitizeSubprocessEnv({ ...process.env, ...maintenanceRequest.env }),
    resolveCommand: (command: string, options?: { cwd?: string; env?: NodeJS.ProcessEnv }) =>
      resolveAntigravityCommand(command, command === "agy" ? { env: process.env } : options),
  };
  if (maintenanceRequest.method === "provider/usage") {
    void readAntigravityProviderUsage(probeOptions).then(result => {
      write(`${JSON.stringify({ jsonrpc: "2.0", id: maintenanceRequest.id, result })}\n`);
    }).catch(error => {
      const result = {
        supported: true,
        usage: {
          status: "error",
          message: error instanceof Error ? error.message : "Antigravity CLI usage could not be collected.",
          planLabel: null,
          accountEmail: null,
        },
      };
      write(`${JSON.stringify({ jsonrpc: "2.0", id: maintenanceRequest.id, result })}\n`);
    });
    return;
  }
  if (maintenanceRequest.method === "provider/health") {
    void readAntigravityHealth(probeOptions).then(result => {
      write(`${JSON.stringify({ jsonrpc: "2.0", id: maintenanceRequest.id, result })}\n`);
    }).catch(error => {
      write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: maintenanceRequest.id,
        result: {
          supported: true,
          health: {
            status: "unknown",
            statusMessage: error instanceof Error ? error.message : "Antigravity CLI health check failed.",
            accountEmail: null,
            planLabel: null,
            installedVersion: null,
            minimumSupportedVersion: MINIMUM_SUPPORTED_AGY_VERSION,
            canInstall: false,
            canUpdate: false,
            loginCommand: AGY_LOGIN_COMMAND,
            localLoginCommand: AGY_LOGIN_COMMAND,
          },
        },
      })}\n`);
    });
    return;
  }
  if (maintenanceRequest.method === "provider/installation/status") {
    void readAntigravityInstallationStatus({
      ...probeOptions,
      checkUpdates: maintenanceRequest.checkUpdates ?? true,
    }).then(result => {
      write(`${JSON.stringify({ jsonrpc: "2.0", id: maintenanceRequest.id, result })}\n`);
    }).catch(error => {
      write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: maintenanceRequest.id,
        error: { code: -32000, message: error instanceof Error ? error.message : "Failed to inspect Antigravity CLI installation." },
      })}\n`);
    });
    return;
  }
  if (maintenanceRequest.method === "provider/installation/run") {
    const action = maintenanceRequest.action ?? "update";
    void planAntigravityInstallationRun(action, probeOptions).then(result => {
      write(`${JSON.stringify({ jsonrpc: "2.0", id: maintenanceRequest.id, result })}\n`);
    }).catch(error => {
      write(`${JSON.stringify({
        jsonrpc: "2.0",
        id: maintenanceRequest.id,
        result: { available: false, message: error instanceof Error ? error.message : "Failed to plan Antigravity CLI maintenance." },
      })}\n`);
    });
    return;
  }
}

export const experimental_providerBridge = {
  ...experimental_acpProviderBridge,
  start(context?: { dataDir?: string }) {
    const rawDataDir = typeof context?.dataDir === "string" ? context.dataDir.trim() : "";
    if (rawDataDir.length > 0) {
      const resolvedDataDir = resolve(rawDataDir);
      proxyStateDir = join(resolvedDataDir, "acp-proxy", "instructions");
      proxyHostCacheDir = join(resolvedDataDir, "acp-proxy", "host");
      // Eagerly copy this bridge's host bundle so a reload before the first thread/start never strands it.
      ensureStableProxyHostFile(hostFile, proxyHostCacheDir);
    }
    ensureStdoutFilter();
  },
  onClose() {
    disposeTracker();
    experimental_acpProviderBridge.onClose?.();
  },
  onSigterm() {
    disposeTracker();
    experimental_acpProviderBridge.onSigterm?.();
  },
  onSigint() {
    disposeTracker();
    experimental_acpProviderBridge.onSigint?.();
  },
  handleLine(line: string) {
    ensureStdoutFilter();
    let parsed: unknown;
    try { parsed = JSON.parse(line); } catch { parsed = null; }
    // Reject 0-byte localImage attachments before mutating profile or launch state.
    const emptyImageError = findEmptyLocalImageError(parsed);
    if (emptyImageError) return writeRequestError(emptyImageError);

    const request = parsed as { id?: unknown; method?: unknown; params?: { threadId?: unknown }; result?: unknown; error?: unknown } | null;
    const method = typeof request?.method === "string" ? request.method : undefined;
    const id = request?.id;
    const hasRequestId = typeof id === "string" || typeof id === "number";
    const threadId = typeof request?.params?.threadId === "string" ? request.params.threadId : undefined;
    // Inbound JSON-RPC responses from BB UI (e.g. interaction/request approval decisions).
    if (!method && hasRequestId && request && ("result" in request || "error" in request)) {
      const outboundResponseLine = subagentController.handleApprovalResponse(parsed, line);
      experimental_acpProviderBridge.handleLine(outboundResponseLine);
      return;
    }
    // Defer destructive request-form thread/stop and thread/discard teardown until the SDK accepts it;
    // notification-form messages (no id) never receive a reply and release immediately.
    if ((method === "thread/stop" || method === "thread/discard") && threadId !== undefined) {
      if (hasRequestId) {
        pendingThreadTeardowns.set(id, { method, threadId, request: parsed });
        try {
          experimental_acpProviderBridge.handleLine(line);
        } catch (error) {
          pendingThreadTeardowns.delete(id);
          writeRequestError({ id, message: error instanceof Error ? error.message : "Antigravity bridge request failed." });
        }
        return;
      }
      const deltaLines = commitThreadTeardown({ method, threadId, request: parsed });
      if (deltaLines.length > 0) {
        const write = rawStdoutWrite ?? process.stdout.write.bind(process.stdout);
        for (const deltaLine of deltaLines) write(`${deltaLine}\n`);
      }
      experimental_acpProviderBridge.handleLine(line);
      return;
    }

    // Admission checks the original launch profile before the request can change runtime state.
    const profile = getProfileBindings();
    const profileError = profile.handleRequest(parsed);
    if (profileError) return writeRequestError(profileError);

    let stagedPendingPolicy = false;
    let trackedModelList = false;
    let stagedPendingSteer = false;
    try {
      // Phase 2: pure enrichment against accepted thread state (never mutating live maps).
      const defaults = applyAntigravityDefaults(line, parsed);
      const preparedSubagent = subagentController.prepareRequest(defaults.line, defaults.parsed, {
        pendingSubagentsDisabled: threadId !== undefined && hasPendingSubagentsDisabled(threadId),
      });
      if (preparedSubagent.policyError) {
        profile.rollbackPending(preparedSubagent.policyError.id);
        return writeRequestError(preparedSubagent.policyError);
      }
      const enriched = preparedSubagent.parsed;
      const maintenanceRequest = parseMaintenanceRequest(enriched);
      if (maintenanceRequest) return handleMaintenanceRequest(maintenanceRequest);

      // Phase 3: stage the launch and pending policy inputs, then forward to the SDK.
      const coordinator = getSessionInstructions();
      resolveAntigravityLaunchSpec(enriched, { hostFile, stateDir: proxyStateDir, hostCacheDir: proxyHostCacheDir });
      const sessionError = coordinator.handleInboundRequest(enriched, proxyStateDir);
      if (sessionError) {
        profile.rollbackPending(sessionError.id);
        coordinator.rollbackPending(sessionError.id, proxyStateDir);
        return writeRequestError(sessionError);
      }
      const metadataInput = extractHostThreadMetadataInput(defaults.parsed);
      if (threadId !== undefined && isPolicyCommitMethod(method)) {
        if (hasRequestId) {
          stagePendingPolicyRequest({
            id,
            method,
            threadId,
            subagentInput: preparedSubagent.policyInput,
            initialSubagentPolicy: preparedSubagent.nextPolicy,
            metadata: metadataInput,
          });
          stagedPendingPolicy = true;
        } else {
          preparedSubagent.commit();
          applyHostThreadMetadataInput(threadId, metadataInput, { clearNativeAuto: true });
        }
      } else if (threadId !== undefined && method === "turn/steer" && preparedSubagent.policyInput) {
        if (hasRequestId) {
          stagePendingSteerPolicy(id, {
            threadId,
            clientRequestId: preparedSubagent.policyInput.clientRequestId,
            subagentInput: preparedSubagent.policyInput,
            metadata: metadataInput,
          });
          stagedPendingSteer = true;
        } else if (preparedSubagent.policyInput.clientRequestId) {
          enqueueSteerPolicy(threadId, {
            clientRequestId: preparedSubagent.policyInput.clientRequestId,
            subagentInput: preparedSubagent.policyInput,
            metadata: metadataInput,
          });
        }
      }
      const outboundLine = mapPromptMode(
        enriched === null ? line : JSON.stringify(enriched),
        enriched,
        threadId !== undefined && !metadataInput.clearNativeAutoOffered && nativeAutoOffered.has(threadId),
      );
      getAutoCompactionTracker().handleInboundRequest(enriched);
      const closeDeltas = getBackgroundTaskTracker().handleInboundRequest(enriched);
      if (closeDeltas.length > 0 && threadId !== undefined) {
        const write = rawStdoutWrite ?? process.stdout.write.bind(process.stdout);
        write(`${JSON.stringify({ jsonrpc: "2.0", method: "thread/delta", params: { threadId, deltas: closeDeltas } })}\n`);
      }
      warnIfNativeAutoUnavailable(enriched);
      if (method === "model/list" && hasRequestId) {
        pendingModelListRequestIds.add(id);
        trackedModelList = true;
      }
      experimental_acpProviderBridge.handleLine(outboundLine);
    } catch (error) {
      if (stagedPendingPolicy && hasRequestId) discardPendingPolicyRequest(id);
      if (trackedModelList && hasRequestId) pendingModelListRequestIds.delete(id);
      if (stagedPendingSteer && hasRequestId) discardPendingSteerPolicy(id);
      if (!hasRequestId) throw error;
      profile.rollbackPending(id);
      sessionInstructions?.rollbackPending(id, proxyStateDir);
      writeRequestError({ id, message: error instanceof Error ? error.message : "Antigravity bridge request failed." });
    }
  },
};

export default experimental_defineHostEntry({
  // bb core calls resolveNativeRoots; the server client and the app only use hostContract.
  contract: { ...hostContract, ...experimental_nativeRootsHostContract },
  handlers: {
    readSwarmBoard: ({ providerThreadId }) => readSwarmBoard(providerThreadId, {
      appDataDir: getProfileBindings().getAppDataDir(providerThreadId.trim()),
    }),
    readSwarmScreenshot: ({ providerThreadId, screenshotId }) => {
      let appDataDir: string | undefined;
      try {
        appDataDir = getProfileBindings().getAppDataDir(providerThreadId.trim());
      } catch {
        return { found: false, dataUrl: null, error: "Failed to load screenshot" };
      }
      return readSwarmScreenshot(providerThreadId, screenshotId, { appDataDir });
    },
    readAuthStateStamp: () => ({
      stamp: readAgyAuthStateStamp(resolveAgyAppDataDir(resolveAntigravityProfileArgs(process.env))) ?? null,
    }),
    readBackgroundDenied: ({ threadId }) => readBackgroundDeniedState(proxyStateDir, threadId),
    resolveNativeRoots: async ({ cwd }) => {
      const { geminiDir, appDataDir } = resolveAgyProfile(resolveAntigravityProfileArgs(process.env));
      const skills = await resolveAgyPluginSkillRoots({ cwd, geminiDir, appDataDir });
      return experimental_filterResolvedNativeRoots({ skills }, {
        warn: message => process.stderr.write(`antigravity-plus: ${message}\n`),
      }).answer;
    },
  },
});

// bb imports this module as the provider bridge and host RPC entry; agy sessions start it again as the ACP proxy.
if (isAcpProxyProcess) void runAgyAcpProxy(process.argv.slice(3));
