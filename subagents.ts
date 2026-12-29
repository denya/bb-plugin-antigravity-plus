import { BoundedMap, BoundedSet } from "./runtime-primitives.ts";
import {
  deriveRememberableGrant,
  type DerivedRememberableGrant,
  type RememberedGrantsStore,
} from "./remembered-grants.ts";
import {
  threadStartParamsSchema,
  threadResumeParamsSchema,
  threadForkParamsSchema,
  turnStartParamsSchema,
  turnSteerParamsSchema,
} from "@get-bb/plugin-sdk/provider-bridge";

export const ANTIGRAVITY_SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
]);
const SUBAGENT_TITLES = new Set([
  "invoke subagent",
  "running subagent",
  "subagent launched",
  "define subagent",
  "defining subagent",
  "manage subagents",
  "listing subagents",
  "stopping subagents",
  "send message",
  "messaging subagent",
]);

export const BB_SUBAGENT_DELEGATION_INSTRUCTIONS =
  "Native Antigravity subagent tools (invoke_subagent, define_subagent, manage_subagents, send_message) are disabled for this thread. Do not call invoke_subagent, define_subagent, manage_subagents, or send_message. When you need to delegate work to subagents or run parallel agent tasks, use BB threads via the bb CLI (bb thread spawn --parent-self ..., bb thread wait ..., bb thread tell ...) or perform the task directly in this thread.";

export const STEER_POLICY_CHANGE_ERROR =
  "Permission or subagent settings changed. Wait for the current turn to finish, then send this input as a new turn.";
export const SUBAGENTS_DISABLED_ERROR = "Native subagents are disabled for this thread.";

const VALID_APPROVAL_DECISIONS = new Set(["allow_once", "allow_for_session", "deny"]);

export type ApprovalMode =
  | { readonly kind: "ask" }
  | { readonly kind: "auto-in-sandbox" }
  | { readonly kind: "auto-all" }
  | { readonly kind: "restricted-full" };

export interface ThreadPolicy {
  readonly approvalMode: ApprovalMode;
  readonly subagentsEnabled: boolean;
  readonly permissionMode?: string;
  readonly permissionEscalation?: string | null;
  readonly wireDowngradedFromFull?: boolean;
}

export interface PendingSubagentPolicyInput {
  readonly method: "thread/start" | "thread/resume" | "thread/fork" | "turn/start" | "turn/steer";
  readonly threadId: string;
  readonly requestOptions: Record<string, unknown> | undefined;
  readonly wireDowngradedFromFull: boolean;
  readonly clientRequestId?: string;
}

const MAX_SESSION_GRANTS_PER_THREAD = 256;
const MAX_PENDING_SESSION_APPROVALS = 512;
const DESTRUCTIVE_MCP_GRANT_TTL_MS = 15 * 60_000;
const DESTRUCTIVE_MCP_TOOL_RE = /(?:delete|remove|ban|kick|leave|block|purge|clear|drop|wipe)/i;
const GENERIC_SESSION_GRANT_TOOLS = new Set([
  "",
  "tool",
  "call_mcp_tool",
  "bb_call_tool",
  "bb_mcp_call_tool",
]);

interface PendingSessionApproval {
  readonly threadId: string;
  readonly grantKey: string;
  readonly injectedSessionDecision: boolean;
  readonly rememberableGrant?: DerivedRememberableGrant;
}

export type ApprovalDecision =
  | { readonly kind: "forward" }
  | { readonly kind: "deny" }
  | { readonly kind: "deny-error"; readonly message: string }
  | { readonly kind: "allow"; readonly decision: "allow_once" | "allow_for_session" };

export interface PolicyRequestError {
  readonly id: string | number;
  readonly message: string;
}

export function isNativeSubagentTool(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const name = value.trim().toLowerCase();
  return (
    ANTIGRAVITY_SUBAGENT_TOOLS.has(name) ||
    SUBAGENT_TITLES.has(name) ||
    /^(?:define subagent\s+\S+|message\s+\S+|list subagents|stop subagents?|manage subagents)$/i.test(name)
  );
}

export function resolveProviderSubagentsEnabled(
  providerOptions: Record<string, unknown> | undefined,
  previousValue = true,
): boolean {
  if (providerOptions?.providerSubagentsEnabled === false || providerOptions?.subagentsDisabled === true) return false;
  if (providerOptions?.providerSubagentsEnabled === true || providerOptions?.subagentsDisabled === false) return true;
  return previousValue;
}

export function mergeSubagentInstructions(
  existing: string | null | undefined,
  providerSubagentsEnabled: boolean,
): string | undefined {
  if (providerSubagentsEnabled) return existing ?? undefined;
  if (existing?.includes(BB_SUBAGENT_DELEGATION_INSTRUCTIONS)) return existing;
  return existing ? `${existing}\n\n${BB_SUBAGENT_DELEGATION_INSTRUCTIONS}` : BB_SUBAGENT_DELEGATION_INSTRUCTIONS;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasJsonRpcId(value: unknown): value is string | number {
  return typeof value === "string" || typeof value === "number";
}

function resolveApprovalMode(
  rawPermissionMode: string | undefined,
  permissionMode: string | undefined,
  permissionEscalation: string | null | undefined,
  providerOptions: Record<string, unknown> | undefined,
  subagentsEnabled: boolean,
  previousMode?: ApprovalMode,
  wireDowngradedFromFull = false,
): ApprovalMode {
  if (permissionMode === "full") {
    if (!subagentsEnabled) return { kind: "restricted-full" };
    return wireDowngradedFromFull ? { kind: "auto-all" } : { kind: "ask" };
  }
  if (permissionMode === "auto") {
    return { kind: "ask" };
  }
  if (permissionMode === "accept-edits" && permissionEscalation === "ask") {
    if (providerOptions?.autoApprove === true) {
      return providerOptions.promptOnSandboxEscape === false
        ? { kind: "auto-all" }
        : { kind: "auto-in-sandbox" };
    }
    if (providerOptions?.autoApprove === false) {
      return { kind: "ask" };
    }
    if (rawPermissionMode === undefined && previousMode) {
      return previousMode;
    }
    return { kind: "ask" };
  }
  if (rawPermissionMode === undefined && permissionMode === undefined && previousMode) {
    return previousMode;
  }
  return { kind: "ask" };
}

function resolveNextPolicy(
  method: string,
  requestOptions: Record<string, unknown> | undefined,
  previousPolicy: ThreadPolicy | undefined,
  wasReleasedDisabled: boolean,
  wireDowngradedOnThisRequest = false,
): ThreadPolicy {
  const providerOptions = isRecord(requestOptions?.providerOptions) ? requestOptions.providerOptions : undefined;
  const preservePrevious = method === "turn/start" || method === "turn/steer" || method === "thread/fork";
  const previousEnabled = preservePrevious
    ? previousPolicy?.subagentsEnabled
    : method === "thread/resume" && wasReleasedDisabled
      ? false
      : undefined;
  const subagentsEnabled = resolveProviderSubagentsEnabled(providerOptions, previousEnabled);
  const rawPermissionMode = typeof requestOptions?.permissionMode === "string" ? requestOptions.permissionMode : undefined;
  const rawEscalation = typeof requestOptions?.permissionEscalation === "string"
    ? requestOptions.permissionEscalation
    : requestOptions?.permissionEscalation === null
      ? null
      : undefined;
  const permissionMode = rawPermissionMode ?? (preservePrevious ? previousPolicy?.permissionMode : undefined);
  const permissionEscalation = rawEscalation !== undefined
    ? rawEscalation
    : (preservePrevious ? previousPolicy?.permissionEscalation : undefined);
  const effectiveWireDowngradedFromFull =
    permissionMode !== "full"
      ? false
      : wireDowngradedOnThisRequest
        ? true
        : (preservePrevious && rawPermissionMode === undefined && previousPolicy?.permissionMode === "full") ||
            (method === "turn/steer" &&
              previousPolicy?.permissionMode === "full" &&
              subagentsEnabled === previousPolicy.subagentsEnabled)
          ? previousPolicy.wireDowngradedFromFull === true
          : false;
  const approvalMode = resolveApprovalMode(
    rawPermissionMode,
    permissionMode,
    permissionEscalation,
    providerOptions,
    subagentsEnabled,
    preservePrevious ? previousPolicy?.approvalMode : undefined,
    effectiveWireDowngradedFromFull,
  );
  return {
    approvalMode,
    subagentsEnabled,
    ...(permissionMode !== undefined ? { permissionMode } : {}),
    ...(permissionEscalation !== undefined ? { permissionEscalation } : {}),
    ...(effectiveWireDowngradedFromFull ? { wireDowngradedFromFull: true } : {}),
  };
}

function policiesMatch(left: ThreadPolicy, right: ThreadPolicy): boolean {
  return (
    left.subagentsEnabled === right.subagentsEnabled &&
    left.approvalMode.kind === right.approvalMode.kind &&
    left.permissionMode === right.permissionMode &&
    left.permissionEscalation === right.permissionEscalation
  );
}

function parseApprovalEnvelope(message: unknown): {
  id: string | number;
  threadId: string;
  payload: Record<string, unknown>;
  subject: Record<string, unknown>;
  availableDecisions: unknown[];
} | null {
  if (!isRecord(message)) return null;
  if (message.jsonrpc !== "2.0" || message.method !== "interaction/request" || !hasJsonRpcId(message.id)) {
    return null;
  }
  const params = isRecord(message.params) ? message.params : null;
  const threadId = typeof params?.threadId === "string" ? params.threadId : null;
  const payload = isRecord(params?.payload) ? params.payload : null;
  const subject = isRecord(payload?.subject) ? payload.subject : null;
  if (!threadId || !payload || !subject || payload.kind !== "approval" || !Array.isArray(payload.availableDecisions)) {
    return null;
  }
  return { id: message.id, threadId, payload, subject, availableDecisions: payload.availableDecisions };
}

function isNativeSubagentSubject(subject: Record<string, unknown>): boolean {
  if (subject.kind !== "tool_use") return false;
  const tool = typeof subject.tool === "string" ? subject.tool.trim().toLowerCase() : "";
  if (tool) return ANTIGRAVITY_SUBAGENT_TOOLS.has(tool);
  const presentation = isRecord(subject.presentation) ? subject.presentation : null;
  const label = isRecord(presentation?.label) ? presentation.label : null;
  return isNativeSubagentTool(presentation?.title) || isNativeSubagentTool(label?.pending);
}

function allowDecisionForPayload(
  payload: Record<string, unknown>,
  subject: Record<string, unknown>,
  availableDecisions: unknown[],
): ApprovalDecision {
  if (
    typeof subject.itemId !== "string" ||
    (subject.kind !== "command" && subject.kind !== "file_change" && subject.kind !== "tool_use") ||
    !(payload.reason === null || typeof payload.reason === "string") ||
    !availableDecisions.every(value => typeof value === "string" && VALID_APPROVAL_DECISIONS.has(value))
  ) {
    return { kind: "forward" };
  }
  if (
    subject.kind === "command" &&
    (typeof subject.command !== "string" ||
      !Array.isArray(subject.actions) ||
      !(subject.cwd === null || typeof subject.cwd === "string") ||
      subject.sessionGrant !== null)
  ) {
    return { kind: "forward" };
  }
  if (
    subject.kind === "file_change" &&
    (!(subject.writeScope === null || typeof subject.writeScope === "string") || subject.sessionGrant !== null)
  ) {
    return { kind: "forward" };
  }
  if (subject.kind === "tool_use") {
    const presentation = isRecord(subject.presentation) ? subject.presentation : null;
    const icon = isRecord(presentation?.icon) ? presentation.icon : null;
    const label = isRecord(presentation?.label) ? presentation.label : null;
    if (
      typeof subject.tool !== "string" ||
      typeof icon?.glyph !== "string" ||
      typeof label?.pending !== "string" ||
      typeof label?.completed !== "string"
    ) {
      return { kind: "forward" };
    }
  }
  if (availableDecisions.includes("allow_once")) return { kind: "allow", decision: "allow_once" };
  if (availableDecisions.includes("allow_for_session")) return { kind: "allow", decision: "allow_for_session" };
  return { kind: "forward" };
}

function transformOutboundRequest(
  line: string,
  request: Record<string, unknown>,
  params: Record<string, unknown>,
  policy: ThreadPolicy,
): { line: string; parsed: Record<string, unknown>; wireDowngradedFromFull: boolean } {
  const downgradeWireFromFull =
    policy.approvalMode.kind === "restricted-full" ||
    (request.method === "turn/steer" && policy.wireDowngradedFromFull === true);
  if (policy.subagentsEnabled && !downgradeWireFromFull) {
    return { line, parsed: request, wireDowngradedFromFull: false };
  }
  const originalOptions = isRecord(params.options) ? params.options : {};
  const nextOptions: Record<string, unknown> = {
    ...originalOptions,
    ...(!policy.subagentsEnabled
      ? {
          instructions: mergeSubagentInstructions(
            typeof originalOptions.instructions === "string" ? originalOptions.instructions : undefined,
            false,
          ),
        }
      : {}),
    // The shared ACP bridge resolves permissionMode "full" before emitting interaction/request.
    // Downgrade the bridge policy while the host keeps Full intent for non-subagent tools.
    ...(downgradeWireFromFull
      ? {
          permissionMode: "accept-edits",
          permissionScope: "workspace",
          approvalReviewer: "user",
          permissionEscalation: "ask",
        }
      : {}),
  };
  const transformed: Record<string, unknown> = { ...request, params: { ...params, options: nextOptions } };
  return { line: JSON.stringify(transformed), parsed: transformed, wireDowngradedFromFull: downgradeWireFromFull };
}

interface SessionGrantSpec {
  readonly key: string;
  readonly ttlMs: number | null;
}

// Mirrors the `acp-proxy.ts` card encoding: fully anchored, known keys, percent-encoded values.
const MCP_CARD_PART = String.raw`[a-z_]+=[A-Za-z0-9._~%!'()*-]+`;
const MCP_CARD_RE = new RegExp(String.raw`^MCP Tool ([A-Za-z0-9._~%!'()*/-]+) \[(${MCP_CARD_PART}(?:, ${MCP_CARD_PART})*)\]$`);
const MCP_TARGET_KEYS = new Set([
  "chat_id", "peer", "channel_id", "dialog_id", "chat", "username", "user_id",
  "bank_id", "environment_id", "folder_id", "document_id",
]);
const MCP_VOLATILE_KEYS = new Set(["messages", "items"]);
/** Bridge wrappers hide the real tool and target behind their arguments. */
const MCP_WRAPPER_TOOL_RE = /(?:bb_call_tool|bb_mcp_call_tool|call_mcp_tool)/;

/** Returns the grant scope of a proxy-built MCP card, or null when no target can be determined. */
function parseMcpCardScope(card: string): string | null {
  const match = MCP_CARD_RE.exec(card);
  if (!match) return null;
  const stable: string[] = [];
  let sawTarget = false;
  for (const part of match[2].split(", ")) {
    const key = part.slice(0, part.indexOf("="));
    if (MCP_VOLATILE_KEYS.has(key)) continue;
    if (MCP_TARGET_KEYS.has(key)) sawTarget = true;
    else if (key !== "server" && key !== "account") return null;
    stable.push(part);
  }
  return sawTarget ? `${match[1]}\0${stable.join(",")}` : null;
}

/** The MCP tool a card names, for both `tool_use` subjects and `MCP Tool ...` command cards. */
function mcpCardTool(subject: Record<string, unknown>): { tool: string; card: string } | null {
  if (subject.kind === "tool_use") {
    const presentation = isRecord(subject.presentation) ? subject.presentation : null;
    const card = typeof presentation?.title === "string" ? presentation.title.trim() : "";
    return { tool: typeof subject.tool === "string" ? subject.tool.trim() : "", card };
  }
  if (subject.kind === "command" && typeof subject.command === "string" && subject.command.startsWith("MCP Tool ")) {
    const card = subject.command.trim();
    const label = card.slice("MCP Tool ".length).split(" [")[0];
    // Skip the server segment so a server's name does not classify all of its tools.
    return { tool: label.slice(label.indexOf("/") + 1), card };
  }
  return null;
}

function isDestructiveMcpSubject(subject: Record<string, unknown>): boolean {
  const mcp = mcpCardTool(subject);
  return mcp !== null && (DESTRUCTIVE_MCP_TOOL_RE.test(mcp.tool) || MCP_WRAPPER_TOOL_RE.test(mcp.tool));
}

function computeSessionGrantSpec(subject: Record<string, unknown>): SessionGrantSpec | null {
  if (subject.kind === "tool_use") {
    const tool = typeof subject.tool === "string" ? subject.tool.trim() : "";
    if (GENERIC_SESSION_GRANT_TOOLS.has(tool)) return null;
  }
  if (isDestructiveMcpSubject(subject)) {
    const mcp = mcpCardTool(subject);
    if (!mcp || MCP_WRAPPER_TOOL_RE.test(mcp.tool)) return null;
    const scope = parseMcpCardScope(mcp.card);
    return scope === null
      ? null
      : { key: `destructive-mcp:${mcp.tool}\0${scope}`, ttlMs: DESTRUCTIVE_MCP_GRANT_TTL_MS };
  }
  if (subject.kind === "tool_use") {
    const tool = typeof subject.tool === "string" ? subject.tool.trim() : "";
    if (tool.startsWith("mcp_")) return { key: `tool_use:mcp:${tool}`, ttlMs: null };
    const presentation = isRecord(subject.presentation) ? subject.presentation : null;
    const title = typeof presentation?.title === "string" ? presentation.title.trim() : "";
    return { key: `tool_use:${tool}\0${title}`, ttlMs: null };
  }
  if (subject.kind === "command") {
    const command = typeof subject.command === "string" ? subject.command.trim() : "";
    if (!command) return null;
    const cwd = typeof subject.cwd === "string" ? subject.cwd.trim() : "";
    return { key: `command:${cwd}\0${command}`, ttlMs: null };
  }
  if (subject.kind === "file_change") {
    const writeScope = typeof subject.writeScope === "string" ? subject.writeScope.trim() : "";
    if (!writeScope) return null;
    return { key: `file_change:${writeScope}`, ttlMs: null };
  }
  return null;
}

function computeSessionGrantKey(subject: Record<string, unknown>): string | null {
  return computeSessionGrantSpec(subject)?.key ?? null;
}

export function createSubagentController(
  options: {
    replyToBridge?: (line: string) => void;
    now?: () => number;
    rememberedGrants?: RememberedGrantsStore;
  } = {},
) {
  const now = options.now ?? (() => Date.now());
  const policies = new Map<string, ThreadPolicy>();
  const releasedDisabledThreads = new BoundedSet<string>(512);
  const sessionGrantsByThread = new Map<string, BoundedMap<string, number | null>>();
  const pendingSessionApprovals = new BoundedMap<string | number, PendingSessionApproval & { grantTtlMs?: number | null }>(MAX_PENDING_SESSION_APPROVALS);

  function clearSessionGrantsForThread(threadId: string): void {
    sessionGrantsByThread.delete(threadId);
    for (const [id, entry] of pendingSessionApprovals) {
      if (entry.threadId === threadId) pendingSessionApprovals.delete(id);
    }
  }

  function addSessionGrant(threadId: string, grantKey: string, ttlMs: number | null = null): void {
    let grants = sessionGrantsByThread.get(threadId);
    if (!grants) {
      grants = new BoundedMap<string, number | null>(MAX_SESSION_GRANTS_PER_THREAD);
      sessionGrantsByThread.set(threadId, grants);
    }
    grants.set(grantKey, ttlMs === null ? null : now() + ttlMs);
  }

  function hasSessionGrant(threadId: string, grantKey: string): boolean {
    const grants = sessionGrantsByThread.get(threadId);
    if (!grants) return false;
    const expiresAt = grants.get(grantKey);
    if (expiresAt === undefined) return false;
    if (expiresAt !== null && now() >= expiresAt) {
      grants.delete(grantKey);
      return false;
    }
    return true;
  }

  function isSubagentsDisabled(threadId: string): boolean {
    return policies.get(threadId)?.subagentsEnabled === false;
  }

  function usesRestrictedFullAccess(threadId: string): boolean {
    return policies.get(threadId)?.approvalMode.kind === "restricted-full";
  }

  function getThreadPolicy(threadId: string): ThreadPolicy | undefined {
    return policies.get(threadId);
  }

  function clearThread(threadId: string): void {
    policies.delete(threadId);
    releasedDisabledThreads.delete(threadId);
    clearSessionGrantsForThread(threadId);
  }

  function onThreadStop(threadId: string): void {
    if (isSubagentsDisabled(threadId)) releasedDisabledThreads.add(threadId);
    policies.delete(threadId);
    clearSessionGrantsForThread(threadId);
  }

  function commitPolicyInput(input: PendingSubagentPolicyInput): ThreadPolicy {
    const nextPolicy = resolveNextPolicy(
      input.method,
      input.requestOptions,
      policies.get(input.threadId),
      releasedDisabledThreads.has(input.threadId),
      input.wireDowngradedFromFull,
    );
    releasedDisabledThreads.delete(input.threadId);
    policies.set(input.threadId, nextPolicy);
    return nextPolicy;
  }

  function prepareRequest(
    line: string,
    parsed?: unknown,
    prepareOptions?: { pendingSubagentsDisabled?: boolean },
  ): {
    line: string;
    parsed: unknown;
    providerSubagentsEnabled: boolean;
    policyError?: PolicyRequestError;
    nextPolicy?: ThreadPolicy;
    policyInput?: PendingSubagentPolicyInput;
    commit: () => void;
  } {
    const noop = () => {};
    if (parsed === undefined) {
      try {
        parsed = JSON.parse(line);
      } catch {
        return { line, parsed: null, providerSubagentsEnabled: true, commit: noop };
      }
    }
    const request = isRecord(parsed) ? parsed : undefined;
    const params = isRecord(request?.params) ? request.params : undefined;
    const threadId = typeof params?.threadId === "string" ? params.threadId : undefined;
    if (!request || !params || !threadId) {
      return { line, parsed, providerSubagentsEnabled: true, commit: noop };
    }
    const method = typeof request.method === "string" ? request.method : "";
    if (method === "thread/stop" || method === "thread/discard") {
      const commit = method === "thread/stop" ? () => onThreadStop(threadId) : () => clearThread(threadId);
      return { line, parsed, providerSubagentsEnabled: true, commit };
    }
    const schema =
      method === "thread/start"
        ? threadStartParamsSchema
        : method === "thread/resume"
          ? threadResumeParamsSchema
          : method === "thread/fork"
            ? threadForkParamsSchema
            : method === "turn/start"
              ? turnStartParamsSchema
              : method === "turn/steer"
                ? turnSteerParamsSchema
                : undefined;
    if (!schema) {
      return { line, parsed, providerSubagentsEnabled: !isSubagentsDisabled(threadId), commit: noop };
    }

    const validated = schema.safeParse(params);
    const requestOptions = validated.success
      ? (isRecord(validated.data.options) ? validated.data.options : undefined)
      : (isRecord(params.options) ? params.options : undefined);
    const previousPolicy = policies.get(threadId);
    const nextPolicy = resolveNextPolicy(
      method,
      requestOptions,
      previousPolicy,
      releasedDisabledThreads.has(threadId),
    );

    // Queued turn/steer arrives while the current turn can still have pending approvals.
    // Never mutate the active turn's policy immediately; transform the outbound steer with its
    // target policy and return a deferred policyInput so host.ts activates it on `input.accepted`.
    if (method === "turn/steer") {
      const clientRequestId =
        typeof params.clientRequestId === "string" && params.clientRequestId.length > 0
          ? params.clientRequestId
          : undefined;
      if (!previousPolicy || policiesMatch(previousPolicy, nextPolicy)) {
        const effective = previousPolicy ?? nextPolicy;
        const outbound = transformOutboundRequest(line, request, params, effective);
        const policyInput: PendingSubagentPolicyInput | undefined =
          clientRequestId !== undefined
            ? {
                method: "turn/steer",
                threadId,
                requestOptions,
                wireDowngradedFromFull: outbound.wireDowngradedFromFull,
                clientRequestId,
              }
            : undefined;
        return {
          line: outbound.line,
          parsed: outbound.parsed,
          providerSubagentsEnabled: effective.subagentsEnabled,
          ...(policyInput ? { policyInput } : {}),
          commit: noop,
        };
      }
      const providerOptions = isRecord(requestOptions?.providerOptions) ? requestOptions.providerOptions : undefined;
      const hasExplicitSubagentsSetting =
        typeof providerOptions?.providerSubagentsEnabled === "boolean" ||
        typeof providerOptions?.subagentsDisabled === "boolean";
      const outboundPolicy: ThreadPolicy =
        !hasExplicitSubagentsSetting &&
        nextPolicy.subagentsEnabled &&
        prepareOptions?.pendingSubagentsDisabled
          ? {
              ...nextPolicy,
              subagentsEnabled: false,
              approvalMode: nextPolicy.permissionMode === "full" ? { kind: "restricted-full" } : nextPolicy.approvalMode,
            }
          : nextPolicy;
      const outbound = transformOutboundRequest(line, request, params, outboundPolicy);
      const policyInput: PendingSubagentPolicyInput = {
        method: "turn/steer",
        threadId,
        requestOptions,
        wireDowngradedFromFull: outbound.wireDowngradedFromFull,
        ...(clientRequestId !== undefined ? { clientRequestId } : {}),
      };
      const effectiveNextPolicy = outbound.wireDowngradedFromFull
        ? resolveNextPolicy(method, requestOptions, previousPolicy, releasedDisabledThreads.has(threadId), true)
        : nextPolicy;
      return {
        line: outbound.line,
        parsed: outbound.parsed,
        providerSubagentsEnabled: outboundPolicy.subagentsEnabled,
        nextPolicy: effectiveNextPolicy,
        policyInput,
        commit: noop,
      };
    }

    const providerOptions = isRecord(requestOptions?.providerOptions) ? requestOptions.providerOptions : undefined;
    const hasExplicitSubagentsSetting =
      typeof providerOptions?.providerSubagentsEnabled === "boolean" ||
      typeof providerOptions?.subagentsDisabled === "boolean";
    // When an overlapping pending request tightens subagentsDisabled on the same thread, fail
    // closed on a partial turn/start or thread/fork outbound transform so the worker cannot run
    // unrestricted Full access if that pending request succeeds first. Accepted state still commits
    // strictly from accepted policy + this request's own inputs + whether the wire was downgraded.
    const outboundPolicy: ThreadPolicy =
      !hasExplicitSubagentsSetting &&
      nextPolicy.subagentsEnabled &&
      prepareOptions?.pendingSubagentsDisabled &&
      (method === "turn/start" || method === "thread/fork")
        ? {
            ...nextPolicy,
            subagentsEnabled: false,
            approvalMode: nextPolicy.permissionMode === "full" ? { kind: "restricted-full" } : nextPolicy.approvalMode,
          }
        : nextPolicy;
    const outbound = transformOutboundRequest(line, request, params, outboundPolicy);
    const policyInput: PendingSubagentPolicyInput = {
      method: method as PendingSubagentPolicyInput["method"],
      threadId,
      requestOptions,
      wireDowngradedFromFull: outbound.wireDowngradedFromFull,
    };
    const effectiveInitialPolicy = outbound.wireDowngradedFromFull
      ? resolveNextPolicy(method, requestOptions, previousPolicy, releasedDisabledThreads.has(threadId), true)
      : nextPolicy;
    const commit = () => {
      commitPolicyInput(policyInput);
    };
    return {
      line: outbound.line,
      parsed: outbound.parsed,
      providerSubagentsEnabled: outboundPolicy.subagentsEnabled,
      nextPolicy: effectiveInitialPolicy,
      policyInput,
      commit,
    };
  }

  function rememberAndTransformRequest(
    line: string,
    parsed?: unknown,
  ): { line: string; parsed: unknown; providerSubagentsEnabled: boolean; policyError?: PolicyRequestError } {
    const prepared = prepareRequest(line, parsed);
    prepared.commit();
    return {
      line: prepared.line,
      parsed: prepared.parsed,
      providerSubagentsEnabled: prepared.providerSubagentsEnabled,
      ...(prepared.policyError ? { policyError: prepared.policyError } : {}),
    };
  }

  function isSubagentApprovalForDisabledThread(message: unknown): boolean {
    const envelope = parseApprovalEnvelope(message);
    if (!envelope) return false;
    return isSubagentsDisabled(envelope.threadId) && isNativeSubagentSubject(envelope.subject);
  }

  function isBlockedSubagentApproval(message: unknown): boolean {
    const envelope = parseApprovalEnvelope(message);
    if (!envelope) return false;
    return (
      isSubagentsDisabled(envelope.threadId) &&
      isNativeSubagentSubject(envelope.subject) &&
      envelope.availableDecisions.includes("deny")
    );
  }

  function decideApproval(
    message: unknown,
    isSandboxEscape?: (payload: Record<string, unknown>, threadId: string) => boolean,
    fallbackPolicyForThread?: (threadId: string) => ThreadPolicy | undefined,
  ): ApprovalDecision {
    const envelope = parseApprovalEnvelope(message);
    if (!envelope) return { kind: "forward" };
    const policy = policies.get(envelope.threadId) ?? fallbackPolicyForThread?.(envelope.threadId);

    if (policy && !policy.subagentsEnabled && isNativeSubagentSubject(envelope.subject)) {
      if (envelope.availableDecisions.includes("deny")) return { kind: "deny" };
      if (policy.approvalMode.kind === "restricted-full") {
        return { kind: "deny-error", message: SUBAGENTS_DISABLED_ERROR };
      }
      return { kind: "forward" };
    }

    if (policy) {
      switch (policy.approvalMode.kind) {
        case "ask":
          break;
        case "auto-in-sandbox":
          if (isSandboxEscape?.(envelope.payload, envelope.threadId)) return { kind: "forward" };
          return allowDecisionForPayload(envelope.payload, envelope.subject, envelope.availableDecisions);
        case "auto-all":
        case "restricted-full":
          return allowDecisionForPayload(envelope.payload, envelope.subject, envelope.availableDecisions);
        default: {
          const _exhaustive: never = policy.approvalMode;
          return _exhaustive;
        }
      }
    }

    if (
      options.rememberedGrants &&
      envelope.subject.kind === "command" &&
      typeof envelope.subject.command === "string"
    ) {
      const matched = options.rememberedGrants.matchesCommand(
        envelope.subject.command,
        typeof envelope.subject.cwd === "string" ? envelope.subject.cwd : undefined,
      );
      if (matched) {
        return allowDecisionForPayload(envelope.payload, envelope.subject, envelope.availableDecisions);
      }
    }

    if (!isSandboxEscape?.(envelope.payload, envelope.threadId)) {
      const grantKey = computeSessionGrantKey(envelope.subject);
      if (grantKey !== null && hasSessionGrant(envelope.threadId, grantKey)) {
        return allowDecisionForPayload(envelope.payload, envelope.subject, envelope.availableDecisions);
      }
    }

    return { kind: "forward" };
  }

  /**
   * Ensures eligible non-sandbox-escape approval cards expose `allow_for_session` and tracks the
   * request ID so a user's `allow_for_session` reply caches a thread-scoped session grant.
   */
  function prepareApprovalForClient(
    message: unknown,
    isSandboxEscape?: (payload: Record<string, unknown>, threadId: string) => boolean,
  ): boolean {
    const envelope = parseApprovalEnvelope(message);
    if (!envelope) return false;
    const destructive = isDestructiveMcpSubject(envelope.subject);
    const sandboxEscape = isSandboxEscape?.(envelope.payload, envelope.threadId) === true;
    const canAllow =
      envelope.availableDecisions.includes("allow_once") &&
      allowDecisionForPayload(envelope.payload, envelope.subject, envelope.availableDecisions).kind === "allow";
    const rememberableGrant =
      options.rememberedGrants &&
      canAllow &&
      envelope.subject.kind === "command" &&
      typeof envelope.subject.command === "string"
        ? deriveRememberableGrant(
            envelope.subject.command,
            typeof envelope.subject.cwd === "string" ? envelope.subject.cwd : undefined,
          )
        : null;
    const grantSpec =
      rememberableGrant !== null
        ? { key: `remembered:${rememberableGrant.key}`, ttlMs: rememberableGrant.ttlMs }
        : !sandboxEscape && canAllow
          ? computeSessionGrantSpec(envelope.subject)
          : null;
    if (grantSpec === null) {
      // An upstream `allow_for_session` would become a permanent, unscoped grant in the CLI.
      if (!destructive || !envelope.availableDecisions.includes("allow_for_session")) return false;
      envelope.payload.availableDecisions = envelope.availableDecisions.filter(d => d !== "allow_for_session");
      return true;
    }

    const alreadyOffered = envelope.availableDecisions.includes("allow_for_session");
    pendingSessionApprovals.set(envelope.id, {
      threadId: envelope.threadId,
      grantKey: grantSpec.key,
      grantTtlMs: grantSpec.ttlMs,
      ...(rememberableGrant ? { rememberableGrant } : {}),
      // Destructive and persisted-remember grants are owned by the plugin: never let the reply reach the CLI as-is.
      injectedSessionDecision: destructive || rememberableGrant !== null || !alreadyOffered,
    });
    if (alreadyOffered) return false;

    const allowOnceIndex = envelope.availableDecisions.indexOf("allow_once");
    const nextDecisions = [...envelope.availableDecisions];
    nextDecisions.splice(allowOnceIndex + 1, 0, "allow_for_session");
    envelope.payload.availableDecisions = nextDecisions;
    return true;
  }

  /**
   * Inspects a JSON-RPC approval response from BB UI. Records a session grant on `allow_for_session`
   * (and persists eligible narrow grants when backed by a RememberedGrantsStore), rewriting
   * synthetically offered `allow_for_session` decisions back to `allow_once` for the SDK.
   */
  function handleApprovalResponse(parsed: unknown, line: string): string {
    if (!isRecord(parsed) || parsed.method !== undefined || !hasJsonRpcId(parsed.id)) return line;
    const pending = pendingSessionApprovals.get(parsed.id);
    if (!pending) return line;
    pendingSessionApprovals.delete(parsed.id);
    const result = isRecord(parsed.result) ? parsed.result : null;
    if (result?.decision !== "allow_for_session") return line;
    if (pending.rememberableGrant && options.rememberedGrants) {
      try {
        options.rememberedGrants.recordGrant(pending.rememberableGrant);
      } catch {
        // Best effort: still keep the in-memory session grant.
      }
    }
    addSessionGrant(pending.threadId, pending.grantKey, pending.grantTtlMs ?? null);
    if (!pending.injectedSessionDecision) return line;
    return JSON.stringify({ ...parsed, result: { ...result, decision: "allow_once" } });
  }

  function interceptSubagentApprovalMessage(message: unknown): boolean {
    if (!options.replyToBridge) return false;
    const envelope = parseApprovalEnvelope(message);
    if (!envelope || !isNativeSubagentSubject(envelope.subject)) return false;
    const decision = decideApproval(message);
    if (decision.kind === "deny") {
      options.replyToBridge(
        JSON.stringify({ jsonrpc: "2.0", id: envelope.id, result: { decision: "deny", grantedPermissions: null } }),
      );
      return true;
    }
    if (decision.kind === "deny-error") {
      options.replyToBridge(
        JSON.stringify({
          jsonrpc: "2.0",
          id: envelope.id,
          error: { code: -32000, message: decision.message },
        }),
      );
      return true;
    }
    return false;
  }

  function interceptSubagentApproval(line: string): boolean {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return false;
    }
    return interceptSubagentApprovalMessage(message);
  }

  return {
    prepareRequest,
    commitPolicyInput,
    rememberAndTransformRequest,
    getThreadPolicy,
    isSubagentsDisabled,
    usesRestrictedFullAccess,
    isSubagentApprovalForDisabledThread,
    isBlockedSubagentApproval,
    decideApproval,
    prepareApprovalForClient,
    handleApprovalResponse,
    hasSessionGrant,
    interceptSubagentApproval,
    interceptSubagentApprovalMessage,
    clearThread,
    onThreadStop,
    onThreadDiscard: clearThread,
    onSessionEnded: onThreadStop,
    dispose() {
      policies.clear();
      releasedDisabledThreads.clear();
      sessionGrantsByThread.clear();
      pendingSessionApprovals.clear();
    },
  };
}
