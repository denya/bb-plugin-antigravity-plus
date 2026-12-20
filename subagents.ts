import { BoundedSet } from "./runtime-primitives.ts";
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
  readonly method: "thread/start" | "thread/resume" | "thread/fork" | "turn/start";
  readonly threadId: string;
  readonly requestOptions: Record<string, unknown> | undefined;
  readonly wireDowngradedFromFull: boolean;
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
            (method === "turn/steer" && previousPolicy?.permissionMode === "full")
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

/**
 * BB sets `permissionEscalation: "deny"` on system/agent-initiated turns (e.g. child-thread
 * notifications) and `"ask"` when the user steers that running turn. Allow user steers on an
 * unattended turn when `permissionMode` and `subagentsEnabled` are unchanged; `turn/steer` never
 * mutates the active turn's `previousPolicy`.
 */
function isUserSteerOnUnattendedTurn(previous: ThreadPolicy, next: ThreadPolicy): boolean {
  return (
    previous.permissionEscalation === "deny" &&
    next.permissionEscalation === "ask" &&
    previous.permissionMode === next.permissionMode &&
    previous.subagentsEnabled === next.subagentsEnabled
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

export function createSubagentController(options: { replyToBridge?: (line: string) => void } = {}) {
  const policies = new Map<string, ThreadPolicy>();
  const releasedDisabledThreads = new BoundedSet<string>(512);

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
  }

  function onThreadStop(threadId: string): void {
    if (isSubagentsDisabled(threadId)) releasedDisabledThreads.add(threadId);
    policies.delete(threadId);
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
    // Never mutate the active turn's policy; reject steers that change approval or subagent settings.
    if (method === "turn/steer") {
      if (
        previousPolicy &&
        !policiesMatch(previousPolicy, nextPolicy) &&
        !isUserSteerOnUnattendedTurn(previousPolicy, nextPolicy)
      ) {
        const safeOutbound = transformOutboundRequest(line, request, params, previousPolicy);
        return {
          line: safeOutbound.line,
          parsed: safeOutbound.parsed,
          providerSubagentsEnabled: previousPolicy.subagentsEnabled,
          ...(hasJsonRpcId(request.id)
            ? { policyError: { id: request.id, message: STEER_POLICY_CHANGE_ERROR } }
            : {}),
          commit: noop,
        };
      }
      const effective = previousPolicy ?? nextPolicy;
      const outbound = transformOutboundRequest(line, request, params, effective);
      return {
        line: outbound.line,
        parsed: outbound.parsed,
        providerSubagentsEnabled: effective.subagentsEnabled,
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
    if (!policy) return { kind: "forward" };

    if (!policy.subagentsEnabled && isNativeSubagentSubject(envelope.subject)) {
      if (envelope.availableDecisions.includes("deny")) return { kind: "deny" };
      if (policy.approvalMode.kind === "restricted-full") {
        return { kind: "deny-error", message: SUBAGENTS_DISABLED_ERROR };
      }
      return { kind: "forward" };
    }

    switch (policy.approvalMode.kind) {
      case "ask":
        return { kind: "forward" };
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
    interceptSubagentApproval,
    interceptSubagentApprovalMessage,
    clearThread,
    onThreadStop,
    onThreadDiscard: clearThread,
    onSessionEnded: onThreadStop,
    dispose() {
      policies.clear();
      releasedDisabledThreads.clear();
    },
  };
}
