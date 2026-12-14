import type { ProviderErrorInfo, ProviderRateLimitState } from "@get-bb/plugin-sdk/provider-bridge";
import { BoundedSet } from "./runtime-primitives.ts";

/*
 * What: turns agy's inline quota-reached, transient 5xx, and structured 4xx/501/executor error
 * notices into failed turns.
 *
 * Why: when an Antigravity quota runs out or Google's servers return an API error mid-turn,
 * agy does not fail the ACP prompt. It streams one ⚠ assistant message and ends the prompt
 * with `end_turn`, so bb records a completed turn, hides the failure from the UI/sidebar/parent
 * thread, and skips retries. The shared ACP bridge has no error classification hook, so this
 * module rewrites the bridge's own `thread/delta` output on the host:
 * - Quota notices ("⚠ … quota reached … Resets in 2h53m16s.") rewrite `turn.boundary` into:
 *   1. `provider.rateLimits`, a blocked subscription-window snapshot whose reset is the time
 *      agy reported, so BB's Provider Retry knows when to retry;
 *   2. `provider.error` with `errorInfo.category: "rate-limit"` (HTTP 429);
 *   3. the original boundary with `status: "failed"`, which puts the thread in `error`.
 * - Transient 500/502/503/504 server notices (such as "⚠ Our servers are experiencing high
 *   traffic right now … (UNAVAILABLE (code 503): …)") rewrite `turn.boundary` into:
 *   1. `provider.error` with `errorInfo.category: "internal"` and the reported HTTP status
 *      code, so BB's Provider Retry schedules its doubling "Provider unavailable" backoff
 *      starting at 1-2 minutes (up to 4 retries) without touching `provider.rateLimits`;
 *   2. the original boundary with `status: "failed"`.
 * - Structured non-retryable gRPC 4xx/501 notices (such as "⚠ NOT_FOUND (code 404): …",
 *   "⚠ INVALID_ARGUMENT (code 400): …", "⚠ UNAUTHENTICATED (code 401): …", or
 *   "⚠ failed to construct executor: …") rewrite `turn.boundary` into:
 *   1. `provider.error` with a non-retryable `errorInfo` (`bad-request`, `unauthorized`,
 *      `unknown`, or `rate-limit` for 429 without a quota snapshot) so BB surfaces the failure
 *      in chat, the sidebar, and parent notifications while Provider Retry declines automatic
 *      retries without touching `provider.rateLimits`;
 *   2. the original boundary with `status: "failed"`.
 *
 * Gotchas:
 * - Only the turn's LAST assistant message counts, and only when it starts with agy's ⚠
 *   marker and matches a quota, transient 5xx, or canonical gRPC/executor error notice on its
 *   first line. Agent prose, exit-code lines, mismatched gRPC/status pairs, or a notice
 *   followed by more work (any other item opening or closing, including a tool call that
 *   arrives already closed) leaves the turn untouched.
 * - Per-turn state exists only while an assistant message is the latest thing in the turn;
 *   the boundary and session end drop it, so idle threads hold no memory. Only a thread whose
 *   last turn was quota-blocked stays remembered, until its next normal turn or `forgetThread`.
 * - Transient 5xx and structured non-retryable notices do not touch `provider.rateLimits` or
 *   clear an existing quota block entry; the next normal turn still publishes an allowed
 *   snapshot.
 * - A quota notice without a parsable "Resets in" still fails the turn as a rate limit, with
 *   an unknown reset; Provider Retry then records "not-resettable" instead of guessing.
 */

export const ANTIGRAVITY_RATE_LIMIT_PROVIDER_ID = "antigravity-plus";
export const QUOTA_REACHED_PROVIDER_CODE = "quota_reached";

export type UnavailableHttpStatusCode = 500 | 502 | 503 | 504;
export type UnavailableProviderCode =
  | "server_error"
  | "bad_gateway"
  | "service_unavailable"
  | "deadline_exceeded";

/**
 * Compile-time separation of non-retryable API errors from retryable 5xx/internal categories:
 * TypeScript rejects any accidental 500/502/503/504 or "internal"/"overloaded" entry, and
 * `GrpcApiErrorTable` binds each gRPC key to its matching lowercase `providerCode`.
 */
export type NonRetryableApiErrorDescriptor =
  | {
      readonly category: "bad-request";
      readonly httpStatusCode: 400 | 404 | 409 | null;
      readonly providerCode:
        | "invalid_argument"
        | "failed_precondition"
        | "out_of_range"
        | "not_found"
        | "already_exists"
        | "aborted"
        | "executor_init_failed";
    }
  | {
      readonly category: "unauthorized";
      readonly httpStatusCode: 401 | 403;
      readonly providerCode: "unauthenticated" | "permission_denied";
    }
  | {
      readonly category: "unknown";
      readonly httpStatusCode: 501;
      readonly providerCode: "unimplemented";
    };

export type ApiErrorDescriptor =
  | NonRetryableApiErrorDescriptor
  | {
      readonly category: "rate-limit";
      readonly httpStatusCode: 429;
      readonly providerCode: "resource_exhausted";
    };

type GrpcApiErrorTable = {
  readonly [K in
    | "INVALID_ARGUMENT"
    | "FAILED_PRECONDITION"
    | "OUT_OF_RANGE"
    | "UNAUTHENTICATED"
    | "PERMISSION_DENIED"
    | "NOT_FOUND"
    | "ALREADY_EXISTS"
    | "ABORTED"
    | "RESOURCE_EXHAUSTED"
    | "UNIMPLEMENTED"]: ApiErrorDescriptor & { readonly providerCode: Lowercase<K> };
};

const QUOTA_WINDOW_KEY = "antigravity-quota";
const QUOTA_WINDOW_LABEL = "Antigravity quota";
/** agy's notices are one or two lines; anything longer is the agent talking. */
const MAX_NOTICE_LENGTH = 600;
const LEADING_WARNING_PATTERN = /^⚠️?\s*/;
const NOTICE_PATTERN = /^⚠️?\s*[^\n]*\bquota\b/i;
const QUOTA_EXHAUSTION_PATTERN = /\b(?:reached|exceeded|exhausted|limit|depleted|out\s+of\s+quota|ran\s+out)\b/i;
const RESETS_IN_PATTERN = /\bresets?\s+in\s+((?:\d+\s*(?:d|h|m|s)(?![a-z])(?:\s+(?=\d))?)+)(?!\s*\d)/i;
const DURATION_PART_PATTERN = /(\d+)\s*(d|h|m|s)(?![a-z])/gi;
const GRPC_TUPLE_CORE = String.raw`([A-Z][A-Z0-9_]+)\s*\(\s*code\s*:?\s*(\d{3})\s*\)`;
const LEADING_GRPC_PATTERN = new RegExp(`^⚠️?\\s*${GRPC_TUPLE_CORE}(?::|\\s*$)`);
const WRAPPED_GRPC_PATTERN = new RegExp(`\\(\\s*${GRPC_TUPLE_CORE}(?::|\\s*$|\\s*\\))`, "g");
const SERVER_UNAVAILABLE_CUE_PATTERN =
  /\b(?:our\s+servers\b|high\s+traffic|no\s+capacity|service\s+(?:is\s+)?(?:currently\s+|temporarily\s+)?unavailable|internal\s+server\s+error|bad\s+gateway|gateway\s+timeout)\b/i;
const HTTP_UNAVAILABLE_CODE_PATTERN =
  /(?<!\bexit(?:ed\s+with)?\s+)\b(?:status\s+code|code|http(?:\/[\d.]+)?|status)\s*[:=]?\s*(500|502|503|504)\b/i;
const EXECUTOR_INIT_ERROR_PATTERN = /^⚠️?\s*failed to construct executor:\s*\S/;
const UNAVAILABLE_GRPC_STATUSES: ReadonlySet<string> = new Set([
  "UNAVAILABLE",
  "INTERNAL",
  "DEADLINE_EXCEEDED",
  "SERVICE_UNAVAILABLE",
  "BAD_GATEWAY",
  "GATEWAY_TIMEOUT",
  "UNKNOWN",
]);
const UNAVAILABLE_STATUS_MAP = new Map<string, {
  readonly httpStatusCode: UnavailableHttpStatusCode;
  readonly providerCode: UnavailableProviderCode;
}>([
  ["500", { httpStatusCode: 500, providerCode: "server_error" }],
  ["502", { httpStatusCode: 502, providerCode: "bad_gateway" }],
  ["503", { httpStatusCode: 503, providerCode: "service_unavailable" }],
  ["504", { httpStatusCode: 504, providerCode: "deadline_exceeded" }],
]);
const API_ERROR_BY_GRPC_STATUS: GrpcApiErrorTable = {
  INVALID_ARGUMENT: { category: "bad-request", httpStatusCode: 400, providerCode: "invalid_argument" },
  FAILED_PRECONDITION: { category: "bad-request", httpStatusCode: 400, providerCode: "failed_precondition" },
  OUT_OF_RANGE: { category: "bad-request", httpStatusCode: 400, providerCode: "out_of_range" },
  UNAUTHENTICATED: { category: "unauthorized", httpStatusCode: 401, providerCode: "unauthenticated" },
  PERMISSION_DENIED: { category: "unauthorized", httpStatusCode: 403, providerCode: "permission_denied" },
  NOT_FOUND: { category: "bad-request", httpStatusCode: 404, providerCode: "not_found" },
  ALREADY_EXISTS: { category: "bad-request", httpStatusCode: 409, providerCode: "already_exists" },
  ABORTED: { category: "bad-request", httpStatusCode: 409, providerCode: "aborted" },
  RESOURCE_EXHAUSTED: { category: "rate-limit", httpStatusCode: 429, providerCode: "resource_exhausted" },
  UNIMPLEMENTED: { category: "unknown", httpStatusCode: 501, providerCode: "unimplemented" },
};
const EXECUTOR_INIT_DESCRIPTOR: NonRetryableApiErrorDescriptor = {
  category: "bad-request",
  httpStatusCode: null,
  providerCode: "executor_init_failed",
};
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const MAX_RESET_DURATION_MS = 365 * 86_400_000;
const MAX_BLOCKED_THREADS = 512;

export interface QuotaNotice {
  message: string;
  resetsAtMs: number | null;
}

export interface UnavailableNotice {
  message: string;
  httpStatusCode: UnavailableHttpStatusCode;
  providerCode: UnavailableProviderCode;
}

export type ApiErrorNotice = { message: string } & ApiErrorDescriptor;

export type TerminalNotice =
  | ({ kind: "quota" } & QuotaNotice)
  | ({ kind: "unavailable" } & UnavailableNotice)
  | ({ kind: "api-error" } & ApiErrorNotice);

interface WarningFirstLine {
  readonly message: string;
  readonly firstLine: string;
}

type ClassifiedGrpcNotice =
  | { readonly kind: "unavailable"; readonly notice: UnavailableNotice }
  | { readonly kind: "api-error"; readonly notice: ApiErrorNotice };

function warningNoticeFirstLine(text: string): WarningFirstLine | null {
  const message = text.trim();
  if (
    message.length === 0 ||
    message.length > MAX_NOTICE_LENGTH ||
    !LEADING_WARNING_PATTERN.test(message)
  ) {
    return null;
  }
  const firstLineEnd = message.indexOf("\n");
  return {
    message,
    firstLine: firstLineEnd === -1 ? message : message.slice(0, firstLineEnd),
  };
}

function classifyGrpcTuple(grpcName: string, codeText: string, message: string): ClassifiedGrpcNotice | null {
  if (UNAVAILABLE_GRPC_STATUSES.has(grpcName)) {
    const status = UNAVAILABLE_STATUS_MAP.get(codeText);
    if (status === undefined) return null;
    return {
      kind: "unavailable",
      notice: {
        message,
        httpStatusCode: status.httpStatusCode,
        providerCode: status.providerCode,
      },
    };
  }
  if (Object.hasOwn(API_ERROR_BY_GRPC_STATUS, grpcName)) {
    const descriptor = API_ERROR_BY_GRPC_STATUS[grpcName as keyof GrpcApiErrorTable];
    if (descriptor.httpStatusCode === Number(codeText)) {
      return {
        kind: "api-error",
        notice: { message, ...descriptor },
      };
    }
  }
  return null;
}

function parseLeadingStructuredNotice(parsed: WarningFirstLine): ClassifiedGrpcNotice | null {
  const grpcMatch = LEADING_GRPC_PATTERN.exec(parsed.firstLine);
  if (grpcMatch !== null) {
    const grpcName = grpcMatch[1];
    const codeText = grpcMatch[2];
    return grpcName !== undefined && codeText !== undefined
      ? classifyGrpcTuple(grpcName, codeText, parsed.message)
      : null;
  }
  if (EXECUTOR_INIT_ERROR_PATTERN.test(parsed.firstLine)) {
    return {
      kind: "api-error",
      notice: { message: parsed.message, ...EXECUTOR_INIT_DESCRIPTOR },
    };
  }
  return null;
}

function parseWrappedGrpcNotice(parsed: WarningFirstLine): ClassifiedGrpcNotice | null {
  for (const match of parsed.firstLine.matchAll(WRAPPED_GRPC_PATTERN)) {
    const grpcName = match[1];
    const codeText = match[2];
    if (grpcName === undefined || codeText === undefined) continue;
    const classified = classifyGrpcTuple(grpcName, codeText, parsed.message);
    if (classified !== null) return classified;
  }
  return null;
}

function parseHeuristicUnavailableNotice(parsed: WarningFirstLine): UnavailableNotice | null {
  if (!SERVER_UNAVAILABLE_CUE_PATTERN.test(parsed.firstLine)) return null;
  const codeText = HTTP_UNAVAILABLE_CODE_PATTERN.exec(parsed.firstLine)?.[1];
  if (codeText === undefined) return null;
  const status = UNAVAILABLE_STATUS_MAP.get(codeText);
  if (status === undefined) return null;
  return {
    message: parsed.message,
    httpStatusCode: status.httpStatusCode,
    providerCode: status.providerCode,
  };
}

function toTerminalNotice(classified: ClassifiedGrpcNotice): TerminalNotice {
  return classified.kind === "unavailable"
    ? { kind: "unavailable", ...classified.notice }
    : { kind: "api-error", ...classified.notice };
}

/** agy's quota notice in an assistant message, or null when the message is anything else. */
export function parseQuotaNotice(text: string, nowMs: number): QuotaNotice | null {
  const message = text.trim();
  if (
    message.length === 0 ||
    message.length > MAX_NOTICE_LENGTH ||
    !NOTICE_PATTERN.test(message) ||
    !QUOTA_EXHAUSTION_PATTERN.test(message)
  ) {
    return null;
  }
  const resetsIn = RESETS_IN_PATTERN.exec(message)?.[1];
  let resetsAtMs: number | null = null;
  if (resetsIn !== undefined) {
    let durationMs = 0;
    for (const [, amount, unit] of resetsIn.matchAll(DURATION_PART_PATTERN)) {
      durationMs += Number(amount) * UNIT_MS[unit!.toLowerCase()]!;
      if (!Number.isFinite(durationMs) || durationMs > MAX_RESET_DURATION_MS) {
        durationMs = Number.NaN;
        break;
      }
    }
    if (Number.isFinite(durationMs) && Number.isFinite(nowMs)) {
      const candidate = Math.max(0, Math.round(nowMs + durationMs));
      if (Number.isSafeInteger(candidate)) resetsAtMs = candidate;
    }
  }
  return { message, resetsAtMs };
}

/** agy's transient 500/502/503/504 server notice in an assistant message, or null otherwise. */
export function parseUnavailableNotice(text: string): UnavailableNotice | null {
  const parsed = warningNoticeFirstLine(text);
  if (parsed === null) return null;
  const leading = parseLeadingStructuredNotice(parsed);
  if (leading !== null) return leading.kind === "unavailable" ? leading.notice : null;
  const wrapped = parseWrappedGrpcNotice(parsed);
  if (wrapped !== null) return wrapped.kind === "unavailable" ? wrapped.notice : null;
  return parseHeuristicUnavailableNotice(parsed);
}

/** agy's structured non-retryable gRPC 4xx/501 or executor-init notice, or null otherwise. */
export function parseApiErrorNotice(text: string): ApiErrorNotice | null {
  const parsed = warningNoticeFirstLine(text);
  if (parsed === null) return null;
  const leading = parseLeadingStructuredNotice(parsed);
  if (leading !== null) return leading.kind === "api-error" ? leading.notice : null;
  const wrapped = parseWrappedGrpcNotice(parsed);
  if (wrapped !== null) return wrapped.kind === "api-error" ? wrapped.notice : null;
  return null;
}

/** Classifies an assistant message as an agy quota, transient 5xx, or structured API error notice. */
export function parseTerminalNotice(text: string, nowMs: number): TerminalNotice | null {
  const parsed = warningNoticeFirstLine(text);
  if (parsed === null) return null;
  const quota = parseQuotaNotice(text, nowMs);
  const leading = parseLeadingStructuredNotice(parsed);
  if (leading !== null) {
    if (leading.kind === "api-error" && leading.notice.category === "rate-limit" && quota !== null) {
      return { kind: "quota", ...quota };
    }
    return toTerminalNotice(leading);
  }
  if (quota !== null && quota.resetsAtMs !== null) return { kind: "quota", ...quota };
  const wrapped = parseWrappedGrpcNotice(parsed);
  if (wrapped !== null) {
    if (wrapped.kind === "api-error" && wrapped.notice.category === "rate-limit" && quota !== null) {
      return { kind: "quota", ...quota };
    }
    return toTerminalNotice(wrapped);
  }
  const heuristicUnavailable = parseHeuristicUnavailableNotice(parsed);
  if (heuristicUnavailable !== null) return { kind: "unavailable", ...heuristicUnavailable };
  if (quota !== null) return { kind: "quota", ...quota };
  return null;
}

function providerErrorInfo(notice: TerminalNotice): ProviderErrorInfo {
  switch (notice.kind) {
    case "quota":
      return {
        category: "rate-limit",
        providerCode: QUOTA_REACHED_PROVIDER_CODE,
        httpStatusCode: 429,
      };
    case "unavailable":
      return {
        category: "internal",
        providerCode: notice.providerCode,
        httpStatusCode: notice.httpStatusCode,
      };
    case "api-error":
      return {
        category: notice.category,
        providerCode: notice.providerCode,
        httpStatusCode: notice.httpStatusCode,
      };
    default: {
      const _exhaustive: never = notice;
      return _exhaustive;
    }
  }
}

function rateLimitState(status: "blocked" | "allowed", notice: QuotaNotice | null): ProviderRateLimitState {
  return {
    providerId: ANTIGRAVITY_RATE_LIMIT_PROVIDER_ID,
    status,
    kind: "subscription-window",
    windows: [{
      providerKey: QUOTA_WINDOW_KEY,
      label: QUOTA_WINDOW_LABEL,
      status,
      resetsAtMs: notice?.resetsAtMs ?? null,
    }],
    reachedReason: notice?.message ?? null,
    overageStatus: null,
    overageReason: null,
  };
}

interface ThreadState {
  /** Text of the turn's most recent assistant message, while nothing else has followed it. */
  lastMessage: string;
  streamOpen: boolean;
}

type Delta = { kind?: unknown; channel?: unknown; text?: unknown; status?: unknown; [key: string]: unknown };

export function createQuotaLimitTracker(options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const threads = new Map<string, ThreadState>();
  const blockedThreads = new BoundedSet<string>(MAX_BLOCKED_THREADS);

  function stateFor(threadId: string): ThreadState {
    let state = threads.get(threadId);
    if (!state) {
      state = { lastMessage: "", streamOpen: false };
      threads.set(threadId, state);
    }
    return state;
  }

  /** Returns rewritten deltas, or the same array when nothing changed. */
  function processDeltas<T extends Delta>(threadId: string, deltas: readonly T[]): readonly (T | Delta)[] {
    let rewritten: (T | Delta)[] | undefined;
    for (const [index, delta] of deltas.entries()) {
      const replacement = processDelta(threadId, delta);
      if (replacement !== undefined) {
        rewritten ??= deltas.slice(0, index);
        rewritten.push(...replacement);
      } else {
        rewritten?.push(delta);
      }
    }
    return rewritten ?? deltas;
  }

  function processDelta(threadId: string, delta: Delta): Delta[] | undefined {
    switch (delta?.kind) {
      case "item.textDelta":
        if (delta.channel === "agentMessage" && typeof delta.text === "string") {
          const state = stateFor(threadId);
          if (!state.streamOpen) state.lastMessage = "";
          state.streamOpen = true;
          if (state.lastMessage.length <= MAX_NOTICE_LENGTH) state.lastMessage += delta.text;
        } else {
          threads.delete(threadId);
        }
        return undefined;
      case "item.textClose":
        if (delta.channel === "agentMessage") {
          const existing = threads.get(threadId);
          if (typeof delta.text === "string" && (delta.text.length > 0 || !existing?.streamOpen)) {
            const state = stateFor(threadId);
            state.lastMessage = delta.text.slice(0, MAX_NOTICE_LENGTH + 1);
            state.streamOpen = false;
          } else if (existing) {
            existing.streamOpen = false;
          }
        }
        return undefined;
      case "item.open":
      case "item.close":
      case "turn.open":
      case "input.accepted":
      case "input.provider":
      case "session.reset":
      case "session.ended":
        threads.delete(threadId);
        return undefined;
      case "turn.boundary": {
        const lastMessage = threads.get(threadId)?.lastMessage ?? "";
        threads.delete(threadId);
        if (delta.status !== "completed") return undefined;
        const notice = parseTerminalNotice(lastMessage, now());
        if (notice === null) {
          if (!blockedThreads.delete(threadId)) return undefined;
          return [{ kind: "provider.rateLimits", rateLimits: rateLimitState("allowed", null) }, delta];
        }
        const providerTurnId = typeof delta.providerTurnId === "string" ? { providerTurnId: delta.providerTurnId } : {};
        const errorDelta: Delta = {
          kind: "provider.error",
          message: notice.message,
          errorInfo: providerErrorInfo(notice),
          ...providerTurnId,
        };
        const failedBoundary: Delta = { ...delta, status: "failed", error: { message: notice.message } };
        switch (notice.kind) {
          case "quota":
            blockedThreads.add(threadId);
            return [
              { kind: "provider.rateLimits", rateLimits: rateLimitState("blocked", notice) },
              errorDelta,
              failedBoundary,
            ];
          case "unavailable":
          case "api-error":
            return [errorDelta, failedBoundary];
          default: {
            const _exhaustive: never = notice;
            return _exhaustive;
          }
        }
      }
      default:
        return undefined;
    }
  }

  return {
    processDeltas,
    onThreadStop(threadId: string) { threads.delete(threadId); },
    /** Drops everything remembered for a discarded thread. */
    forgetThread(threadId: string) {
      threads.delete(threadId);
      blockedThreads.delete(threadId);
    },
    /** Number of threads holding any state; for diagnostics and tests. */
    trackedThreadCount() {
      return new Set([...threads.keys(), ...blockedThreads]).size;
    },
    dispose() {
      threads.clear();
      blockedThreads.clear();
    },
  };
}
