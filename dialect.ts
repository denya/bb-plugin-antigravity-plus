import {
  experimental_planStepsPresentation,
  experimental_toolPresentation,
  type DeltaItemShape,
  type DeltaPresentation,
  type ThreadEventPlanStep,
} from "@get-bb/plugin-sdk/provider-bridge";
import { BoundedMap } from "./runtime-primitives.ts";
import {
  experimental_registerAcpDialect,
  type AcpDialect,
  type AcpToolCallUpdateEvent,
  type AcpToolIdentity,
  type AcpToolKind,
} from "@get-bb/plugin-sdk/provider-bridge/acp";

export type AcpToolUpdateEvent = AcpToolCallUpdateEvent;

export type AcpDialectToolIdentity = AcpToolIdentity;
export type DialectPresentation = DeltaPresentation;

const PRESENTATION_DETAIL_MAX_LENGTH = 280;
const PRESENTATION_TITLE_MAX_LENGTH = 160;
const MCP_TOOL_PAYLOAD_MAX_CHARS = 64 * 1024;
const INLINE_IMAGE_DATA_URL_PATTERN =
  /data:image\/[a-z0-9.+-]+(?:;[^,:;\s]{1,64}){0,4};base64,[a-z0-9+/_=-]+/giu;

function truncatePresentationDetail(text: string): string {
  return text.length > PRESENTATION_DETAIL_MAX_LENGTH
    ? `${text.slice(0, PRESENTATION_DETAIL_MAX_LENGTH - 3)}...`
    : text;
}

function normalizePresentationTitle(raw: string | undefined): string | undefined {
  const singleLine = raw?.replace(/\s+/g, " ").trim();
  if (!singleLine) return undefined;
  return singleLine.length > PRESENTATION_TITLE_MAX_LENGTH
    ? `${singleLine.slice(0, PRESENTATION_TITLE_MAX_LENGTH - 3)}...`
    : singleLine;
}

export type AcpDialectToolClassification =
  | {
      kind: "command";
      presentation: DialectPresentation;
      item: DeltaItemShape;
    }
  | {
      kind: "delegation";
      label: string;
      detail?: string | null;
      background: boolean;
      childRef?: string;
      presentation: DialectPresentation;
      item: DeltaItemShape;
    }
  | {
      kind: "tool_use";
      tool: string;
      detail?: string | null;
      presentation: DialectPresentation;
      item: DeltaItemShape;
    }
  | {
      kind: "plan_steps";
      steps: ThreadEventPlanStep[];
      presentation: DialectPresentation;
      item: DeltaItemShape;
    };

export const ANTIGRAVITY_ACP_DIALECT_ID = "antigravity-plus";

export const CANONICAL_ANTIGRAVITY_TOOLS: ReadonlySet<string> = new Set([
  // Execution
  "run_command",
  // File reading
  "read_file",
  "view_file",
  "view_file_outline",
  "view_code_item",
  "list_dir",
  "list_resources",
  "read_resource",
  // File editing
  "write_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  // Search
  "grep_search",
  "code_search",
  "find_by_name",
  // Web / Fetch
  "search_web",
  "read_url_content",
  // Subagents
  "invoke_subagent",
  "define_subagent",
  "manage_subagents",
  "send_message",
  // Swarm
  "swarm",
  "post_message",
  "read_board",
  "swarm_wait",
  "swarm_worker_result",
  // Background tasks & scheduling
  "manage_task",
  "schedule",
  // User interaction & planning
  "ask_question",
  "update_steps",
  "enter_plan_mode",
  "exit_plan_mode",
  // MCP
  "call_mcp_tool",
]);

export function applyThreadCommandDescriptionMessage(
  message: any,
  enabledByThread: ReadonlyMap<string, boolean>,
): boolean {
  const params = message?.params;
  if (
    message?.method !== "thread/delta" ||
    typeof params?.threadId !== "string" ||
    !Array.isArray(params.deltas)
  ) {
    return false;
  }

  const enabled = enabledByThread.get(params.threadId) ?? true;
  let modified = false;

  for (const delta of params.deltas) {
    if (delta?.item?.type === "command" && delta?.presentation && typeof delta.presentation === "object") {
      if (
        !enabled &&
        typeof delta.item.command === "string" &&
        delta.item.command.length > 0 &&
        delta.presentation.detail === truncatePresentationDetail(delta.item.command)
      ) {
        delta.presentation.title = delta.item.command;
        delete delta.presentation.detail;
        modified = true;
      }
    }
  }

  return modified;
}

export function extractEventOutputText(event: { content?: unknown; rawOutput?: unknown }): string {
  const parts: string[] = [];
  function collect(val: unknown) {
    if (typeof val === "string") {
      parts.push(val);
    } else if (Array.isArray(val)) {
      for (const item of val) collect(item);
    } else if (val && typeof val === "object") {
      const obj = val as Record<string, unknown>;
      if (typeof obj.text === "string") parts.push(obj.text);
      if (typeof obj.output === "string") parts.push(obj.output);
      if (typeof obj.content === "string") parts.push(obj.content);
      if (typeof obj.stdout === "string") parts.push(obj.stdout);
      if (typeof obj.stderr === "string") parts.push(obj.stderr);
      if (obj.content && typeof obj.content === "object" && obj.content !== null) {
        collect(obj.content);
      }
    }
  }
  if (event.content !== undefined) collect(event.content);
  if (event.rawOutput !== undefined) collect(event.rawOutput);
  return parts.join("\n");
}

// Event hook & deduplication
type ToolUpdateListener = (event: AcpToolUpdateEvent) => void;
const toolUpdateListeners = new Set<ToolUpdateListener>();
const lastNotifiedSteps = new BoundedMap<string, { stepKey: string; hasInput: boolean; hasTitle: boolean; outputText: string }>(1000);
const normalizedCommandResults = new WeakMap<AcpToolUpdateEvent, { exitCode: number | null; cleanOutput: string }>();

export function onToolUpdate(listener: ToolUpdateListener): () => void {
  toolUpdateListeners.add(listener);
  return () => {
    toolUpdateListeners.delete(listener);
  };
}

function notifyToolUpdate(event: AcpToolUpdateEvent): void {
  if (toolUpdateListeners.size === 0) return;
  const toolCallId = event.toolCallId;
  const status = event.status ?? "";
  const stepKey = `${toolCallId}:${status}`;
  const hasInput = Boolean(event.rawInput && typeof event.rawInput === "object" && Object.keys(event.rawInput).length > 0);
  const hasTitle = typeof event.title === "string" && event.title.length > 0;
  const outputText = extractEventOutputText(event);

  if (toolCallId) {
    const prev = lastNotifiedSteps.get(toolCallId);
    if (
      prev &&
      prev.stepKey === stepKey &&
      (prev.hasInput || !hasInput) &&
      (prev.hasTitle || !hasTitle) &&
      prev.outputText === outputText
    ) {
      return;
    }
    lastNotifiedSteps.set(toolCallId, {
      stepKey,
      hasInput: Boolean(prev?.hasInput || hasInput),
      hasTitle: Boolean(prev?.hasTitle || hasTitle),
      outputText,
    });
  }

  for (const listener of toolUpdateListeners) {
    try {
      listener(event);
    } catch {
      // Ignore listener failures
    }
  }
}

function mapAntigravityPlanStepStatus(raw: unknown): ThreadEventPlanStep["status"] | undefined {
  if (typeof raw !== "string") return undefined;
  switch (raw.trim().toLowerCase()) {
    case "in_progress":
    case "active":
      return "active";
    case "done":
    case "completed":
    case "skipped":
      return "completed";
    case "failed":
      return "failed";
    case "pending":
      return "pending";
    default:
      return undefined;
  }
}

export function parseAntigravityPlanSteps(rawSteps: unknown): ThreadEventPlanStep[] {
  let source = rawSteps;
  if (typeof source === "string") {
    try {
      source = JSON.parse(source);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(source)) return [];

  const steps: ThreadEventPlanStep[] = [];
  for (const entry of source) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const obj = entry as Record<string, unknown>;
    const rawTitle = typeof obj.title === "string" ? obj.title : typeof obj.step === "string" ? obj.step : "";
    const step = rawTitle.trim();
    if (!step) continue;
    const status = mapAntigravityPlanStepStatus(obj.status);
    steps.push(status === undefined ? { step } : { step, status });
  }
  return steps;
}

function scrubInlineImageDataUrls(text: string): string {
  return text.replace(INLINE_IMAGE_DATA_URL_PATTERN, "[image]");
}

function truncateToolText(text: string): string {
  if (text.length <= MCP_TOOL_PAYLOAD_MAX_CHARS) return text;
  const head = text.slice(0, MCP_TOOL_PAYLOAD_MAX_CHARS).replace(/[\uD800-\uDBFF]$/u, "");
  const removed = text.length - head.length;
  return `${head}\n…[${removed.toLocaleString("en-US")} more characters truncated]`;
}

function boundMcpToolArgs(value: unknown): unknown {
  if (value === undefined) return undefined;
  if (typeof value === "string") {
    return truncateToolText(scrubInlineImageDataUrls(value));
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value, (_key, entry: unknown) =>
      typeof entry === "string" ? scrubInlineImageDataUrls(entry) : entry,
    );
  } catch {
    return undefined;
  }
  if (serialized === undefined) return undefined;
  if (serialized.length <= MCP_TOOL_PAYLOAD_MAX_CHARS) {
    return JSON.parse(serialized);
  }
  return { truncated: truncateToolText(serialized) };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type ParsedMcpToolCall =
  | {
      kind: "deferred_bb_call";
      tool: string;
      args?: unknown;
    }
  | {
      kind: "deferred_bb_search";
      args?: unknown;
    }
  | {
      kind: "mcp_tool";
      server?: string;
      tool: string;
      args?: unknown;
    };

function unwrapDeferredBbCall(rawArgs: unknown): { tool: string; args: Record<string, unknown> } | null {
  if (!isPlainRecord(rawArgs)) return null;
  if (typeof rawArgs.name !== "string" || rawArgs.name.trim().length === 0) return null;
  const tool = rawArgs.name.trim();
  const rawInner = rawArgs.arguments;
  if (rawInner === undefined) {
    return { tool, args: {} };
  }
  if (typeof rawInner === "string") {
    const trimmed = rawInner.trim();
    if (trimmed.length === 0) return { tool, args: {} };
    try {
      const decoded: unknown = JSON.parse(trimmed);
      return isPlainRecord(decoded) ? { tool, args: decoded } : null;
    } catch {
      return null;
    }
  }
  return isPlainRecord(rawInner) ? { tool, args: rawInner } : null;
}

function parseCallMcpToolInput(
  rawInput: Record<string, unknown>,
  title?: string,
): ParsedMcpToolCall {
  const server =
    typeof rawInput.ServerName === "string" && rawInput.ServerName.trim().length > 0
      ? rawInput.ServerName.trim()
      : undefined;
  const rawToolName =
    typeof rawInput.ToolName === "string" && rawInput.ToolName.trim().length > 0
      ? rawInput.ToolName.trim()
      : undefined;
  const titleMatch =
    !rawToolName && typeof title === "string"
      ? /^MCP Tool\s+(.+)$/i.exec(title.trim())?.[1]?.trim()
      : undefined;
  const tool = rawToolName || titleMatch || "call_mcp_tool";

  let rawArgs: unknown;
  if (rawInput.Arguments !== undefined && rawInput.Arguments !== null) {
    if (typeof rawInput.Arguments === "string") {
      const trimmedArgs = rawInput.Arguments.trim();
      if (trimmedArgs.length > 0) {
        try {
          const decoded: unknown = JSON.parse(trimmedArgs);
          if (decoded !== null) rawArgs = decoded;
        } catch {
          rawArgs = rawInput.Arguments;
        }
      }
    } else {
      rawArgs = rawInput.Arguments;
    }
  } else if (server === undefined && rawToolName === undefined && Object.keys(rawInput).length > 0) {
    rawArgs = rawInput;
  }

  const exactBbBridge = rawInput.ServerName === "bb-bridge";
  if (exactBbBridge && rawInput.ToolName === "bb_call_tool") {
    const unwrapped = unwrapDeferredBbCall(rawArgs);
    if (unwrapped !== null) {
      const boundedArgs = boundMcpToolArgs(unwrapped.args);
      return {
        kind: "deferred_bb_call",
        tool: unwrapped.tool,
        ...(boundedArgs !== undefined ? { args: boundedArgs } : {}),
      };
    }
  }

  if (exactBbBridge && rawInput.ToolName === "bb_search_tools") {
    const boundedArgs = boundMcpToolArgs(rawArgs ?? {});
    return {
      kind: "deferred_bb_search",
      ...(boundedArgs !== undefined ? { args: boundedArgs } : {}),
    };
  }

  const boundedArgs = boundMcpToolArgs(rawArgs);

  return {
    kind: "mcp_tool",
    ...(server !== undefined ? { server } : {}),
    tool,
    ...(boundedArgs !== undefined ? { args: boundedArgs } : {}),
  };
}

// Tool name inference
function normalizeToolCandidate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (CANONICAL_ANTIGRAVITY_TOOLS.has(trimmed)) {
    return trimmed;
  }
  const underscored = trimmed.replace(/\s+/g, "_");
  if (CANONICAL_ANTIGRAVITY_TOOLS.has(underscored)) {
    return underscored;
  }
  return null;
}

export function inferAntigravityToolName(event: { name?: string; title?: string; kind?: string; rawInput?: unknown; _meta?: unknown }): string | null {
  if (!event || typeof event !== "object") return null;

  // 1. Check event._meta
  const meta = event._meta;
  if (meta && typeof meta === "object") {
    const metaObj = meta as Record<string, unknown>;
    const metaName =
      normalizeToolCandidate(metaObj.tool) ??
      normalizeToolCandidate(metaObj.name) ??
      normalizeToolCandidate(metaObj.toolName) ??
      normalizeToolCandidate(metaObj.tool_name) ??
      (metaObj["x.ai/tool"] && typeof metaObj["x.ai/tool"] === "object"
        ? normalizeToolCandidate((metaObj["x.ai/tool"] as Record<string, unknown>).name)
        : null);
    if (metaName) return metaName;
  }

  // Check event.name: authoritative when non-empty so explicit non-canonical
  // tools (such as eager MCP tools) never fall through to title/rawInput heuristics.
  if (typeof event.name === "string" && event.name.trim().length > 0) {
    return normalizeToolCandidate(event.name);
  }

  // Check event.title
  if (typeof event.title === "string") {
    const directTitle = normalizeToolCandidate(event.title);
    if (directTitle) return directTitle;

    // Check prefix before colon (e.g. "run_command: npm test" or "read_file: /path")
    const colonIndex = event.title.indexOf(":");
    if (colonIndex > 0) {
      const prefix = normalizeToolCandidate(event.title.slice(0, colonIndex));
      if (prefix) return prefix;
    }
  }

  // 2. Structural inference from event.rawInput
  const rawInput = event.rawInput as Record<string, unknown> | undefined;
  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    // Has CommandLine (string) -> "run_command"
    if (typeof rawInput.CommandLine === "string" || typeof rawInput.command === "string") {
      return "run_command";
    }

    // Has TypeName and Prompt (and Role) -> "invoke_subagent"
    if (typeof rawInput.TypeName === "string" && typeof rawInput.Prompt === "string") {
      return "invoke_subagent";
    }

    // Has SystemPrompt and Name and Description -> "define_subagent"
    if (
      typeof rawInput.SystemPrompt === "string" &&
      typeof rawInput.Name === "string" &&
      typeof rawInput.Description === "string"
    ) {
      return "define_subagent";
    }

    // Has Action and (ConversationIds or Action === "kill_all") -> "manage_subagents"
    if (
      typeof rawInput.Action === "string" &&
      (Array.isArray(rawInput.ConversationIds) || rawInput.Action === "kill_all")
    ) {
      return "manage_subagents";
    }

    // Has Recipient and Message -> "send_message"
    if (typeof rawInput.Recipient === "string" && typeof rawInput.Message === "string") {
      return "send_message";
    }

    // Has Action and (TaskId or Input or ["list", "kill", "status", "send_input"].includes(Action)) -> "manage_task"
    if (
      typeof rawInput.Action === "string" &&
      (typeof rawInput.TaskId === "string" ||
        rawInput.Input !== undefined ||
        ["list", "kill", "status", "send_input"].includes(rawInput.Action))
    ) {
      return "manage_task";
    }

    // Has Prompt and (DurationSeconds or CronExpression) -> "schedule"
    if (
      typeof rawInput.Prompt === "string" &&
      (typeof rawInput.DurationSeconds === "number" || typeof rawInput.CronExpression === "string")
    ) {
      return "schedule";
    }

    // Has questions (array) -> "ask_question"
    if (Array.isArray(rawInput.questions)) {
      return "ask_question";
    }

    // Has steps array where every entry carries a valid { title/step, status } shape -> "update_steps"
    if (rawInput.steps !== undefined) {
      const parsedSteps = parseAntigravityPlanSteps(rawInput.steps);
      if (parsedSteps.length > 0 && parsedSteps.every((step) => step.status !== undefined)) {
        return "update_steps";
      }
    }

    // Has ServerName and ToolName -> "call_mcp_tool"
    if (
      typeof rawInput.ServerName === "string" &&
      rawInput.ServerName.trim().length > 0 &&
      typeof rawInput.ToolName === "string" &&
      rawInput.ToolName.trim().length > 0
    ) {
      return "call_mcp_tool";
    }

    // Has Path and (Target or Replacement) -> "edit_file"
    if (
      typeof rawInput.Path === "string" &&
      (rawInput.Target !== undefined || rawInput.Replacement !== undefined)
    ) {
      return "edit_file";
    }

    // Has Path and Content -> "write_file"
    if (typeof rawInput.Path === "string" && rawInput.Content !== undefined) {
      return "write_file";
    }

    // Has Path and (StartLine or EndLine or ByteOffset or event.kind === "read") -> "read_file"
    if (
      typeof rawInput.Path === "string" &&
      (rawInput.StartLine !== undefined ||
        rawInput.EndLine !== undefined ||
        rawInput.ByteOffset !== undefined ||
        event.kind === "read")
    ) {
      return "read_file";
    }
  }

  return null;
}

export function mapAntigravityToolKind(toolName: string | null, fallbackKind?: AcpToolKind): AcpToolKind {
  if (!toolName) return fallbackKind ?? "other";
  switch (toolName) {
    case "run_command":
      return "execute";
    case "read_file":
    case "view_file":
    case "view_file_outline":
    case "view_code_item":
    case "list_dir":
    case "list_resources":
    case "read_resource":
    case "swarm_worker_result":
      return "read";
    case "write_file":
    case "edit_file":
    case "replace_file_content":
    case "multi_replace_file_content":
      return "edit";
    case "grep_search":
    case "code_search":
    case "find_by_name":
      return "search";
    case "search_web":
    case "read_url_content":
      return "fetch";
    case "call_mcp_tool":
      return fallbackKind ?? "other";
    default:
      return fallbackKind ?? "other";
  }
}

export function toolIdentity(event: AcpToolUpdateEvent): AcpDialectToolIdentity | null {
  notifyToolUpdate(event);
  const toolName = inferAntigravityToolName(event);
  if (toolName) {
    // Preserve wire kind on call_mcp_tool without stamping "other" onto kind-less updates,
    // which would overwrite an open call's "execute" kind during SDK event merging.
    if (toolName === "call_mcp_tool" && event.kind === undefined) {
      return { name: toolName };
    }
    return {
      name: toolName,
      kind: mapAntigravityToolKind(toolName, event.kind as AcpToolKind),
    };
  }
  if (typeof event.name === "string" && event.name.trim()) {
    return {
      name: event.name.trim(),
      kind: mapAntigravityToolKind(event.name.trim(), event.kind as AcpToolKind),
    };
  }
  if (event.kind) {
    return {
      kind: event.kind as AcpToolKind,
    };
  }
  return null;
}

// Output and exit code parsing
const BACKGROUND_TASK_ID_LINE = /^(?:Tool is running as a background task with task id|Background command ID):[ \t]*(.+)$/;

export function isValidBackgroundTaskId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(id);
}
const WRAPPER_TIMESTAMP_LINE = /^(?:Created|Completed) At:[ \t]*\d{4}-\d{2}-\d{2}T\S+[ \t]*$/;
export function normalizeFileUri(value: string): string {
  return value.trim().replace(/^file:\/\/\/([A-Za-z]:\/)/i, '$1').replace(/^file:\/\/\//i, '/');
}
export function structuredCommandExitCode(rawOutput: unknown): number | null {
  if (!rawOutput || typeof rawOutput !== "object") return null;
  for (const key of ["exit_code", "exitCode"]) {
    const value: unknown = Reflect.get(rawOutput, key);
    const numeric = typeof value === "string" && value.trim() ? Number(value) : value;
    if (typeof numeric === "number" && Number.isSafeInteger(numeric)) return numeric;
  }
  return null;
}

const SAFE_OUTPUT_FILE_PATH = /^(?:file:\/\/\/|\/|[A-Za-z]:[\\/])[^\r\n"'`<>|?*]+$/;

export function parseBackgroundCommandOutput(
  event: { rawOutput?: unknown },
  text: string,
): { taskId: string; description?: string; outputFile?: string } | null {
  if (structuredCommandExitCode(event.rawOutput) !== null) return null;
  const lines = text.split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index].trim();
    if (!trimmed || WRAPPER_TIMESTAMP_LINE.test(trimmed)) {
      index += 1;
      continue;
    }
    break;
  }
  if (index >= lines.length) return null;
  const idMatch = BACKGROUND_TASK_ID_LINE.exec(lines[index].trim());
  if (!idMatch || !isValidBackgroundTaskId(idMatch[1])) return null;
  const taskId = idMatch[1];
  let description: string | undefined;
  let outputFile: string | undefined;
  for (let i = index + 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed || /^Log output:/i.test(trimmed)) break;
    if (!description) {
      const descMatch = /^Task Description:[ \t]*([^\r\n]+)$/.exec(trimmed);
      if (descMatch) {
        description = descMatch[1].trim();
        continue;
      }
    }
    if (!outputFile) {
      const fileMatch = /^Task logs are available at:[ \t]*([^\r\n]+)$/.exec(trimmed);
      if (fileMatch) {
        const candidate = fileMatch[1].trim();
        if (SAFE_OUTPUT_FILE_PATH.test(candidate)) outputFile = normalizeFileUri(candidate);
      }
    }
  }
  return {
    taskId,
    ...(description ? { description } : {}),
    ...(outputFile ? { outputFile } : {}),
  };
}

export const CLI_CANCELLATION = /Tool execution was canceled|Step was canceled|was canceled with result/i;
type TaskOutcome = 'completed' | 'failed' | 'interrupted';

export function parseTaskAnnouncements(text: string): {
  id: string;
  type: 'local_bash' | 'local_subagent';
  status: TaskOutcome;
  summary?: string;
}[] {
  const markers = [...text.matchAll(/^(?:Task id "([^"\r\n]+)" (finished with result:|was canceled|was killed|terminated|failed)|Subagent ([^\s"]+) has gone idle)/gim)];
  return markers.map((match, index) => {
    if (match[3]) return { id: match[3], type: 'local_subagent', status: 'completed' };
    const summary = text.slice(match.index + match[0].length, markers[index + 1]?.index ?? text.length).trim();
    const canceled = /was canceled|was killed|terminated/i.test(match[2]) || CLI_CANCELLATION.test(summary);
    const failed = match[2].toLowerCase() === 'failed' || /Command exited with code ([1-9]\d*)|Encountered error/i.test(summary);
    return { id: match[1], type: 'local_bash', status: canceled ? 'interrupted' : failed ? 'failed' : 'completed', summary };
  });
}

export function classifyManageTaskStatus(text: string, rawOutput?: unknown): TaskOutcome | null {
  const statusText = text.split(/^Log output:/im, 1)[0];
  if (CLI_CANCELLATION.test(statusText)) return 'interrupted';
  if (/Step is still running|status\s*[:=]\s*RUNNING\b/i.test(statusText)) return null;
  const textualCode = /Command exited with code (-?\d+)\b/i.exec(statusText);
  const exitCode = structuredCommandExitCode(rawOutput) ?? (textualCode ? Number(textualCode[1]) : null);
  if (exitCode !== null) return exitCode === 0 ? 'completed' : 'failed';
  if (/status\s*[:=]\s*(?:CANCELED|KILLED)\b/i.test(statusText)) return 'interrupted';
  if (/status\s*[:=]\s*(?:ERROR|FAILED)\b/i.test(statusText)) return 'failed';
  if (/SCHEDULE_FINISHED|status\s*[:=]\s*(?:DONE|COMPLETED|STOPPED)\b|not running|not found|unknown task|finished with result/i.test(statusText)) return 'completed';
  return null;
}

export function subagentConversationId(rawOutput: unknown, text: string): string | undefined {
  const structured = rawOutput && typeof rawOutput === 'object' && 'conversationId' in rawOutput
    ? rawOutput.conversationId : undefined;
  const spawnedId = /\bSubagent spawned\b/i.test(text) ? /\bconversationId:[ \t]*([^\s,]+)/i.exec(text)?.[1] : undefined;
  return [structured, /"conversationId"\s*:\s*"([^"]+)"/.exec(text)?.[1], spawnedId]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
}

export function containsTaskToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_/-])${escaped}(?![A-Za-z0-9_/-])`).test(text);
}

export function parseSubagentList(rawOutput: unknown, text: string): (id: string) => boolean {
  const empty = /no active (?:direct )?subagents/i.test(text) || /^\s*\[\s*\]\s*$/.test(text)
    || (Array.isArray(rawOutput) && rawOutput.length === 0);
  const lines = text.split('\n');
  return (id: string): boolean => {
    if (empty) return true;
    const line = lines.find(line => containsTaskToken(line, id));
    return line !== undefined && /\b(?:idle|done|completed|killed|stopped)\b/i.test(line);
  };
}

export function parseAntigravityCommandOutput(rawText: string): {
  cleanOutput: string;
  exitCode: number | null;
  isBackgrounded: boolean;
  backgroundTaskId: string | null;
} {
  if (typeof rawText !== "string") {
    return { cleanOutput: "", exitCode: null, isBackgrounded: false, backgroundTaskId: null };
  }

  const backgroundTaskId = parseBackgroundCommandOutput({}, rawText)?.taskId ?? null;

  // Diagnostic headers (e.g. "There were sandbox errors...") carry the reason a
  // command failed, and are often the only information when the output section
  // is empty. Extract them before header stripping so they survive normalization.
  const diagnosticLines: string[] = [];
  const body = rawText.replace(/^There were sandbox errors[^\r\n]*(?:\r?\n)?/gm, (line) => {
    diagnosticLines.push(line.replace(/\r?\n$/, ""));
    return "";
  });

  // Strict check for Antigravity wrapper header before "Command output:\n" or "Output:\n"
  const headerSplitMatch = body.match(
    /^(?:(?:Created At:[^\r\n]*|Completed At:[^\r\n]*|(?:The c|C)ommand exited with code -?\d+\b[^\r\n]*|The user changed the command to be run to:[^\r\n]*|This command includes call\(s\) to[^\r\n]*|[ \t]*)\r?\n)*(?:Command output|Output):\r?\n/i
  );
  const exitCodeMatch = (headerSplitMatch?.[0] ?? rawText).match(/^(?:The c|C)ommand exited with code (-?\d+)\b\.?/m);
  const parsedExitCode = exitCodeMatch ? Number(exitCodeMatch[1]) : NaN;
  const exitCode = Number.isSafeInteger(parsedExitCode) ? parsedExitCode : null;

  let cleanOutput: string;
  if (headerSplitMatch) {
    cleanOutput = body.slice(headerSplitMatch[0].length);
  } else {
    cleanOutput = body
      .replace(/^Created At:[^\r\n]*(?:\r?\n)?/gm, "")
      .replace(/^Completed At:[^\r\n]*(?:\r?\n)?/gm, "")
      .replace(/^(?:The c|C)ommand exited with code -?\d+\b\.?[^\r\n]*(?:\r?\n)?/gm, "")
      .replace(/^\r?\n+/, "");
  }

  // A failed command must never normalize to an empty string: when the output
  // section is empty, surface the diagnostic text (or the exit-code line it came
  // from) so the failure reason reaches BB and the model.
  if (cleanOutput.trim() === "" && (diagnosticLines.length > 0 || (exitCode !== null && exitCode !== 0))) {
    cleanOutput =
      diagnosticLines.length > 0
        ? diagnosticLines.join("\n")
        : exitCodeMatch?.[0].trim() ?? "";
  } else if (diagnosticLines.length > 0) {
    cleanOutput = `${diagnosticLines.join("\n")}\n${cleanOutput}`;
  }

  return {
    cleanOutput,
    exitCode,
    isBackgrounded: backgroundTaskId !== null,
    backgroundTaskId,
  };
}

// Normalization & Command Result
export function normalizeCommandEvent(event: AcpToolUpdateEvent): AcpToolUpdateEvent {
  if (!event || typeof event !== "object") return event;

  let normalized: AcpToolUpdateEvent = { ...event };
  const rawInput = event.rawInput as Record<string, unknown> | undefined;

  if (rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)) {
    const updatedInput = { ...rawInput };
    if (typeof updatedInput.CommandLine === "string" && !updatedInput.command) {
      updatedInput.command = updatedInput.CommandLine;
    }
    normalized.rawInput = updatedInput;

    const cmd =
      typeof updatedInput.CommandLine === "string"
        ? updatedInput.CommandLine
        : typeof updatedInput.command === "string"
          ? updatedInput.command
          : undefined;

    if (cmd && (!normalized.title || normalized.title.trim().toLowerCase() === "run_command")) {
      normalized.title = cmd;
    }
  }

  const contentText = extractEventOutputText({ content: event.content });
  const result = readCommandOutput(event, contentText);
  const { cleanOutput } = result;
  if (contentText) {
    normalized.content = [{ type: "content", content: { type: "text", text: cleanOutput } }];
  } else if (typeof event.rawOutput === "string") {
    normalized.rawOutput = cleanOutput;
  } else if (event.rawOutput && typeof event.rawOutput === "object" && cleanOutput) {
    normalized.rawOutput = { ...event.rawOutput, stdout: cleanOutput, stderr: undefined };
  }
  normalizedCommandResults.set(normalized, result);
  return normalized;
}

export function commandOutputText(
  event: { rawOutput?: unknown; content?: unknown },
  contentText = extractEventOutputText({ content: event.content }),
): string {
  const raw = event.rawOutput;
  return contentText ||
    (raw && typeof raw === "object" && "output" in raw && typeof raw.output === "string"
      ? raw.output
      : extractEventOutputText({ rawOutput: raw }));
}

function readCommandOutput(event: AcpToolUpdateEvent, contentText?: string) {
  const { cleanOutput, exitCode } = parseAntigravityCommandOutput(commandOutputText(event, contentText));
  return { cleanOutput, exitCode: structuredCommandExitCode(event.rawOutput) ?? exitCode };
}

function commandResult(event: AcpToolUpdateEvent) {
  const { exitCode, cleanOutput } = normalizedCommandResults.get(event) ?? readCommandOutput(event);
  if (exitCode === null && !cleanOutput) return undefined;
  return {
    ...(exitCode === null ? {} : { exitCode }),
    ...(cleanOutput ? { output: cleanOutput } : {}),
  };
}

// Tool Classification
export function classifyToolCall(event: AcpToolUpdateEvent): AcpDialectToolClassification | null {
  notifyToolUpdate(event);
  const toolName = inferAntigravityToolName(event);
  if (!toolName) return null;

  const rawInput = (event.rawInput && typeof event.rawInput === "object" && !Array.isArray(event.rawInput)
    ? (event.rawInput as Record<string, unknown>)
    : {}) as Record<string, unknown>;

  switch (toolName) {
    case "run_command": {
      const commandLine =
        typeof rawInput.CommandLine === "string"
          ? rawInput.CommandLine
          : typeof rawInput.command === "string"
            ? rawInput.command
            : undefined;
      const toolSummary =
        typeof rawInput.toolSummary === "string"
          ? rawInput.toolSummary
          : typeof rawInput.description === "string"
            ? rawInput.description
            : undefined;
      const bypassSandbox = rawInput.BypassSandbox === true;

      const outputText = commandOutputText(event);
      const isBackgrounded = parseBackgroundCommandOutput(event, outputText) !== null;

      const useToolSummary =
        typeof toolSummary === "string" &&
        toolSummary.trim().length > 0 &&
        toolSummary.trim() !== commandLine?.trim();

      const presentation: DialectPresentation = {
        label: {
          pending: "Running command",
          completed: isBackgrounded ? "Started background command" : "Ran command",
        },
        icon: { glyph: "Terminal" },
        ...(useToolSummary
          ? {
              title: toolSummary!.trim(),
              ...(commandLine
                ? {
                    detail: truncatePresentationDetail(commandLine),
                  }
                : {}),
            }
          : {
              title: commandLine || event.title || "Command",
            }),
        ...(bypassSandbox
          ? {
              badge: {
                glyph: "ShieldAlert",
                label: "Outside of sandbox",
                hint: "Command runs outside the sandbox",
                tone: "destructive",
              },
            }
          : {}),
      };

      return {
        kind: "command",
        presentation,
        item: {
          type: "command",
          command: commandLine ?? "",
          cwd: "",
        },
      };
    }

    case "invoke_subagent": {
      const role =
        typeof rawInput.Role === "string" && rawInput.Role.trim() ? rawInput.Role.trim() : undefined;
      const typeName =
        typeof rawInput.TypeName === "string" && rawInput.TypeName.trim()
          ? rawInput.TypeName.trim()
          : undefined;
      const model =
        typeof rawInput.Model === "string" && rawInput.Model.trim() ? rawInput.Model.trim() : undefined;
      const workspace =
        typeof rawInput.Workspace === "string" && rawInput.Workspace.trim()
          ? rawInput.Workspace.trim()
          : undefined;
      const prompt =
        typeof rawInput.Prompt === "string" && rawInput.Prompt.trim()
          ? rawInput.Prompt.trim()
          : undefined;

      const conversationId = subagentConversationId(event.rawOutput, extractEventOutputText(event));

      const label = role || typeName || "Subagent";

      const parts: string[] = [];
      if (role && typeName && typeName !== role) {
        parts.push(typeName);
      }
      if (model && model !== "inherit") {
        parts.push(model);
      }
      if (workspace && workspace !== "inherit") {
        parts.push(workspace);
      }
      const detailParts =
        parts.length > 0
          ? parts.join(" · ")
          : (prompt ? (prompt.length > 120 ? `${prompt.slice(0, 117)}...` : prompt) : null);

      const presentation: DialectPresentation = {
        label: { pending: "Running subagent", completed: "Subagent launched" },
        icon: { glyph: "Bot" },
        title: label,
        ...(detailParts
          ? {
              detail: truncatePresentationDetail(detailParts),
            }
          : {}),
      };

      return {
        kind: "delegation",
        label,
        detail: detailParts || null,
        background: true,
        ...(conversationId ? { childRef: conversationId } : {}),
        presentation,
        item: {
          type: "delegation",
          childRef: conversationId ?? event.toolCallId,
          label,
          summary: detailParts || undefined,
          background: true,
        },
      };
    }

    case "define_subagent": {
      const name =
        typeof rawInput.Name === "string" && rawInput.Name.trim() ? rawInput.Name.trim() : undefined;
      const description =
        typeof rawInput.Description === "string" && rawInput.Description.trim()
          ? rawInput.Description.trim()
          : undefined;

      const presentation: DialectPresentation = {
        label: { pending: "Defining subagent", completed: "Defined subagent" },
        icon: { glyph: "Bot" },
        title: name ? `Define subagent ${name}` : "Define subagent",
        ...(description
          ? {
              detail: truncatePresentationDetail(description),
            }
          : {}),
      };

      return {
        kind: "tool_use",
        tool: "define_subagent",
        detail: description || name || null,
        presentation,
        item: {
          type: "tool",
          tool: "define_subagent",
          args: event.rawInput,
        },
      };
    }

    case "manage_subagents": {
      const action =
        typeof rawInput.Action === "string" ? rawInput.Action.trim() : undefined;
      const ids = Array.isArray(rawInput.ConversationIds)
        ? rawInput.ConversationIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0).join(", ")
        : undefined;

      let pending = "Managing subagents";
      let completed = "Managed subagents";
      if (action === "list") {
        pending = "Listing subagents";
        completed = "Listed subagents";
      } else if (action === "kill" || action === "kill_all") {
        pending = "Stopping subagents";
        completed = "Stopped subagents";
      }

      const presentation: DialectPresentation = {
        label: { pending, completed },
        icon: { glyph: "Bot" },
        title:
          action === "list"
            ? "List subagents"
            : action === "kill" || action === "kill_all"
              ? "Stop subagents"
              : "Manage subagents",
        ...(ids
          ? {
              detail: truncatePresentationDetail(ids),
            }
          : {}),
      };

      return {
        kind: "tool_use",
        tool: "manage_subagents",
        detail: ids || action || null,
        presentation,
        item: {
          type: "tool",
          tool: "manage_subagents",
          args: event.rawInput,
        },
      };
    }

    case "send_message": {
      const recipient =
        typeof rawInput.Recipient === "string" && rawInput.Recipient.trim()
          ? rawInput.Recipient.trim()
          : undefined;
      const message =
        typeof rawInput.Message === "string" && rawInput.Message.trim()
          ? rawInput.Message.trim()
          : undefined;

      const presentation: DialectPresentation = {
        label: { pending: "Messaging subagent", completed: "Messaged subagent" },
        icon: { glyph: "Bot" },
        title: recipient ? `Message ${recipient}` : "Message subagent",
        ...(message
          ? {
              detail: truncatePresentationDetail(message.slice(0, 120)),
            }
          : {}),
      };

      return {
        kind: "tool_use",
        tool: "send_message",
        detail: recipient || null,
        presentation,
        item: {
          type: "tool",
          tool: "send_message",
          args: event.rawInput,
        },
      };
    }

    case "manage_task": {
      const action =
        typeof rawInput.Action === "string" ? rawInput.Action.trim() : undefined;
      const taskId =
        typeof rawInput.TaskId === "string" && rawInput.TaskId.trim()
          ? rawInput.TaskId.trim()
          : undefined;

      let pending = "Managing background task";
      let completed = "Managed background task";
      if (action === "list") {
        pending = "Listing background tasks";
        completed = "Listed background tasks";
      } else if (action === "status") {
        pending = "Checking background task";
        completed = "Checked background task";
      } else if (action === "kill") {
        pending = "Stopping background task";
        completed = "Stopped background task";
      } else if (action === "send_input") {
        pending = "Sending input to task";
        completed = "Sent input to task";
      }

      const presentation: DialectPresentation = {
        label: { pending, completed },
        icon: { glyph: "Terminal" },
        title: taskId
          ? `${action || "Task"}: ${taskId}`
          : action
            ? `Task ${action}`
            : "Manage task",
      };

      return {
        kind: "tool_use",
        tool: "manage_task",
        detail: taskId || action || null,
        presentation,
        item: {
          type: "tool",
          tool: "manage_task",
          args: event.rawInput,
        },
      };
    }

    case "schedule": {
      const duration =
        typeof rawInput.DurationSeconds === "number" ? rawInput.DurationSeconds : undefined;
      const cron =
        typeof rawInput.CronExpression === "string" && rawInput.CronExpression.trim()
          ? rawInput.CronExpression.trim()
          : undefined;
      const prompt =
        typeof rawInput.Prompt === "string" && rawInput.Prompt.trim()
          ? rawInput.Prompt.trim()
          : undefined;

      const scheduleDesc =
        typeof cron === "string"
          ? `cron: ${cron}`
          : typeof duration === "number"
            ? `${duration}s timer`
            : undefined;

      const presentation: DialectPresentation = {
        label: { pending: "Scheduling task", completed: "Scheduled task" },
        icon: { glyph: "Clock" },
        title: scheduleDesc ? `Schedule (${scheduleDesc})` : "Schedule task",
        ...(prompt
          ? {
              detail: truncatePresentationDetail(prompt.slice(0, 120)),
            }
          : {}),
      };

      return {
        kind: "tool_use",
        tool: "schedule",
        detail: scheduleDesc || prompt || null,
        presentation,
        item: {
          type: "tool",
          tool: "schedule",
          args: event.rawInput,
        },
      };
    }

    case "ask_question": {
      const presentation: DialectPresentation = {
        label: { pending: "Asking question", completed: "Asked question" },
        icon: { glyph: "HelpCircle" },
        title: "Ask question",
      };

      return {
        kind: "tool_use",
        tool: "ask_question",
        presentation,
        item: {
          type: "tool",
          tool: "ask_question",
          args: event.rawInput,
        },
      };
    }

    case "swarm": {
      const action =
        typeof rawInput.action === "string" && rawInput.action.trim()
          ? rawInput.action.trim().toLowerCase()
          : undefined;
      const name =
        typeof rawInput.name === "string" && rawInput.name.trim() ? rawInput.name.trim() : undefined;
      const titleText =
        typeof rawInput.title === "string" && rawInput.title.trim() ? rawInput.title.trim() : undefined;
      const model =
        typeof rawInput.model === "string" && rawInput.model.trim() ? rawInput.model.trim() : undefined;
      const workspace =
        typeof rawInput.workspace === "string" && rawInput.workspace.trim()
          ? rawInput.workspace.trim()
          : undefined;
      const brief =
        typeof rawInput.brief === "string" && rawInput.brief.trim() ? rawInput.brief.trim() : undefined;
      const count = typeof rawInput.n === "number" && Number.isFinite(rawInput.n) ? rawInput.n : undefined;
      const tasksCount = Array.isArray(rawInput.tasks) ? rawInput.tasks.length : undefined;

      let pending = "Updating swarm";
      let completed = "Updated swarm";
      let cardTitle = "Swarm";
      let detailParts: string | undefined;
      let glyph = "Users";

      if (action === "title") {
        pending = "Naming swarm";
        completed = "Named swarm";
        cardTitle = titleText ?? "Name swarm";
      } else if (action === "add") {
        pending = "Adding swarm worker";
        completed = "Added swarm worker";
        glyph = "Bot";
        const shardCount = tasksCount ?? (count && count > 1 ? count : undefined);
        cardTitle = name
          ? shardCount
            ? `${name} (${shardCount} workers)`
            : name
          : "Add swarm worker";
        const meta: string[] = [];
        if (model) meta.push(model);
        if (workspace && workspace !== "inherit") meta.push(workspace);
        if (brief) meta.push(brief.slice(0, 140));
        if (meta.length > 0) detailParts = meta.join(" · ");
      } else if (action === "kill") {
        pending = "Stopping swarm worker";
        completed = "Stopped swarm worker";
        glyph = "Bot";
        cardTitle = name ? `Stop ${name}` : "Stop swarm worker";
      } else if (action === "status") {
        pending = "Checking swarm status";
        completed = "Checked swarm status";
        cardTitle = "Swarm status";
      } else if (action === "models") {
        pending = "Listing swarm models";
        completed = "Listed swarm models";
        cardTitle = "Swarm models";
      } else if (action === "model") {
        pending = "Switching swarm model";
        completed = "Switched swarm model";
        glyph = "Bot";
        const targetLabel = name?.toLowerCase() === "all" ? "All workers" : name;
        cardTitle = targetLabel && model
          ? `${targetLabel} -> ${model}`
          : model
            ? `Switch model to ${model}`
            : targetLabel
              ? `Switch ${targetLabel}`
              : "Switch swarm model";
      } else if (action) {
        cardTitle = `Swarm ${action}`;
      }

      const presentation: DialectPresentation = {
        label: { pending, completed },
        icon: { glyph },
        title: cardTitle,
        ...(detailParts
          ? {
              detail: truncatePresentationDetail(detailParts),
            }
          : {}),
      };

      return {
        kind: "tool_use",
        tool: "swarm",
        detail: detailParts ?? cardTitle,
        presentation,
        item: {
          type: "tool",
          tool: "swarm",
          args: event.rawInput,
        },
      };
    }

    case "swarm_worker_result": {
      const rawAgent =
        typeof rawInput.agent === "string" ? rawInput.agent.replace(/\s+/g, " ").trim() : "";
      const agent = !rawAgent
        ? "worker"
        : rawAgent.length > 64
          ? `${rawAgent.slice(0, 61).trimEnd()}...`
          : rawAgent;
      const tag = typeof rawInput.tag === "string" ? rawInput.tag.trim().toLowerCase() : "done";
      const seq =
        typeof rawInput.seq === "number" && Number.isSafeInteger(rawInput.seq) ? rawInput.seq : undefined;
      const summary =
        typeof rawInput.summary === "string" && rawInput.summary.replace(/\s+/g, " ").trim()
          ? rawInput.summary.replace(/\s+/g, " ").trim()
          : undefined;
      const isWarn = tag === "blocked" || tag === "stall";
      const labelText =
        tag === "blocked"
          ? "Swarm worker blocked"
          : tag === "stall"
            ? "Swarm worker stalled"
            : "Swarm worker finished";
      const rawTitle = summary ? `@${agent} · ${summary}` : `@${agent}`;
      const cardTitle = rawTitle.length > 120 ? `${rawTitle.slice(0, 117).trimEnd()}...` : rawTitle;
      const detail = seq !== undefined ? `Board #${seq}` : undefined;
      const presentation: DialectPresentation = {
        label: { pending: labelText, completed: labelText },
        icon: { glyph: isWarn ? "AlertTriangle" : "CheckCircle2" },
        title: cardTitle,
        ...(detail ? { detail } : {}),
      };
      return {
        kind: "tool_use",
        tool: "swarm_worker_result",
        detail: summary ? truncatePresentationDetail(summary) : detail ?? null,
        presentation,
        item: {
          type: "tool",
          tool: "swarm_worker_result",
          args: {
            agent,
            ...(seq !== undefined ? { seq } : {}),
            tag,
          },
        },
      };
    }

    case "post_message": {
      const text =
        typeof rawInput.text === "string" && rawInput.text.trim()
          ? rawInput.text.trim()
          : typeof rawInput.message === "string" && rawInput.message.trim()
            ? rawInput.message.trim()
            : undefined;
      const channel =
        typeof rawInput.channel === "string" && rawInput.channel.trim()
          ? rawInput.channel.trim()
          : undefined;
      const firstLine = text ? text.split(/\r?\n/, 1)[0].trim() : undefined;
      const cardTitle = firstLine
        ? firstLine.length > 88
          ? `${firstLine.slice(0, 85)}...`
          : firstLine
        : channel
          ? `Post to #${channel}`
          : "Post to swarm board";

      const presentation: DialectPresentation = {
        label: { pending: "Posting to swarm board", completed: "Posted to swarm board" },
        icon: { glyph: "MessageSquare" },
        title: cardTitle,
        ...(text && text !== firstLine
          ? {
              detail: truncatePresentationDetail(text),
            }
          : {}),
      };

      return {
        kind: "tool_use",
        tool: "post_message",
        detail: text ? truncatePresentationDetail(text) : channel ?? null,
        presentation,
        item: {
          type: "tool",
          tool: "post_message",
          args: event.rawInput,
        },
      };
    }

    case "read_board": {
      const sinceSeq =
        typeof rawInput.since_seq === "number" && Number.isInteger(rawInput.since_seq)
          ? rawInput.since_seq
          : undefined;
      const channel =
        typeof rawInput.channel === "string" && rawInput.channel.trim()
          ? rawInput.channel.trim()
          : undefined;
      const suffixParts: string[] = [];
      if (channel) suffixParts.push(`#${channel}`);
      if (sinceSeq !== undefined) suffixParts.push(`since #${sinceSeq}`);
      const cardTitle = suffixParts.length > 0 ? `Read swarm board (${suffixParts.join(", ")})` : "Read swarm board";

      const presentation: DialectPresentation = {
        label: { pending: "Reading swarm board", completed: "Read swarm board" },
        icon: { glyph: "MessageSquare" },
        title: cardTitle,
      };

      return {
        kind: "tool_use",
        tool: "read_board",
        detail: suffixParts.length > 0 ? suffixParts.join(", ") : null,
        presentation,
        item: {
          type: "tool",
          tool: "read_board",
          args: event.rawInput,
        },
      };
    }

    case "swarm_wait": {
      const presentation: DialectPresentation = {
        label: { pending: "Waiting on swarm board", completed: "Resumed from swarm board" },
        icon: { glyph: "Clock" },
        title: "Wait for swarm updates",
      };

      return {
        kind: "tool_use",
        tool: "swarm_wait",
        presentation,
        item: {
          type: "tool",
          tool: "swarm_wait",
          args: event.rawInput,
        },
      };
    }

    case "update_steps": {
      const steps = parseAntigravityPlanSteps(rawInput.steps);
      return {
        kind: "plan_steps",
        steps,
        presentation: experimental_planStepsPresentation(steps),
        item: {
          type: "planSteps",
          steps,
        },
      };
    }

    case "enter_plan_mode": {
      const reason =
        typeof rawInput.reason === "string" && rawInput.reason.trim()
          ? rawInput.reason.trim()
          : undefined;
      const firstLine = reason ? reason.split(/\r?\n/, 1)[0]?.trim() : undefined;
      const cardTitle = firstLine
        ? firstLine.length > 88
          ? `${firstLine.slice(0, 85)}...`
          : firstLine
        : "Enter plan mode";
      const presentation: DialectPresentation = {
        label: { pending: "Entering plan mode", completed: "Entered plan mode" },
        icon: { glyph: "Workflow" },
        title: cardTitle,
        ...(reason && reason !== cardTitle ? { detail: truncatePresentationDetail(reason) } : {}),
      };
      return {
        kind: "tool_use",
        tool: "enter_plan_mode",
        detail: reason ? truncatePresentationDetail(reason) : null,
        presentation,
        item: {
          type: "tool",
          tool: "enter_plan_mode",
          args: event.rawInput,
        },
      };
    }

    case "exit_plan_mode": {
      const plan =
        typeof rawInput.plan === "string" && rawInput.plan.trim() ? rawInput.plan.trim() : undefined;
      const firstLine = plan
        ? plan
            .split(/\r?\n/)
            .map((line) => line.replace(/^#+\s*/, "").trim())
            .find((line) => line.length > 0 && !/^[-=]{3,}$/.test(line))
        : undefined;
      const cardTitle = firstLine
        ? firstLine.length > 88
          ? `${firstLine.slice(0, 85)}...`
          : firstLine
        : "Present plan";
      const presentation: DialectPresentation = {
        label: { pending: "Finalizing plan", completed: "Presented plan" },
        icon: { glyph: "FileText" },
        title: cardTitle,
        ...(plan && plan !== cardTitle ? { detail: truncatePresentationDetail(plan) } : {}),
      };
      return {
        kind: "tool_use",
        tool: "exit_plan_mode",
        detail: firstLine ?? null,
        presentation,
        item: {
          type: "tool",
          tool: "exit_plan_mode",
          args: event.rawInput,
        },
      };
    }

    case "call_mcp_tool": {
      const parsed = parseCallMcpToolInput(rawInput, event.title);
      const failedText =
        event.status === "failed"
          ? extractEventOutputText(event).trim()
          : "";
      const error = failedText ? truncateToolText(scrubInlineImageDataUrls(failedText)) : undefined;

      switch (parsed.kind) {
        case "deferred_bb_call": {
          const displayTool = normalizePresentationTitle(parsed.tool) ?? parsed.tool;
          return {
            kind: "tool_use",
            tool: parsed.tool,
            detail: displayTool,
            presentation: experimental_toolPresentation(displayTool),
            item: {
              type: "tool",
              tool: parsed.tool,
              server: "bb",
              ...(parsed.args !== undefined ? { args: parsed.args } : {}),
              ...(error !== undefined ? { error } : {}),
            },
          };
        }

        case "deferred_bb_search":
          return {
            kind: "tool_use",
            tool: "bb_search_tools",
            detail: "bb_search_tools",
            presentation: {
              label: { pending: "Searching bb tools", completed: "Searched bb tools" },
              icon: { glyph: "Search" },
            },
            item: {
              type: "tool",
              tool: "bb_search_tools",
              server: "bb",
              ...(parsed.args !== undefined ? { args: parsed.args } : {}),
              ...(error !== undefined ? { error } : {}),
            },
          };

        case "mcp_tool": {
          const rawCardTitle =
            parsed.server && parsed.tool !== "call_mcp_tool"
              ? `${parsed.server} / ${parsed.tool}`
              : parsed.tool !== "call_mcp_tool"
                ? parsed.tool
                : parsed.server;
          const cardTitle = normalizePresentationTitle(rawCardTitle);

          const presentation: DialectPresentation = {
            label: { pending: "Calling MCP tool", completed: "Called MCP tool" },
            icon: { glyph: "Toolbox" },
            ...(cardTitle ? { title: cardTitle } : {}),
          };

          return {
            kind: "tool_use",
            tool: parsed.tool,
            detail: cardTitle ?? null,
            presentation,
            item: {
              type: "tool",
              tool: parsed.tool,
              ...(parsed.server !== undefined ? { server: parsed.server } : {}),
              ...(parsed.args !== undefined ? { args: parsed.args } : {}),
              ...(error !== undefined ? { error } : {}),
            },
          };
        }

        default: {
          const _exhaustive: never = parsed;
          return _exhaustive;
        }
      }
    }

    default:
      return null;
  }
}

type AntigravityModelSupportMap = ReturnType<NonNullable<AcpDialect["modelSupportFromSessionModels"]>>;
type AntigravityModelSupport = AntigravityModelSupportMap extends ReadonlyMap<string, infer V> ? V : never;

const ANTIGRAVITY_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;
type AntigravityEffort = (typeof ANTIGRAVITY_EFFORT_ORDER)[number];
const ANTIGRAVITY_EFFORT_LABELS: Readonly<Record<AntigravityEffort, string>> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};
const ANTIGRAVITY_EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/;

const FIXED_EFFORT_MODEL_SUPPORT: AntigravityModelSupport = {
  reasoningDiscovery: "known",
  supportedReasoningEfforts: [],
  defaultReasoningEffort: "medium",
  supportedServiceTiers: [],
};

/**
 * Derives per-model reasoning support from `agy`'s `session/new` `models.availableModels`
 * list so BB's ACP bridge knows every model's reasoning ladder on the initial discovery call
 * instead of spawning a fresh `session/new` probe whenever a non-default model is selected.
 */
export function antigravityModelSupportFromSessionModels(models: unknown): ReadonlyMap<string, AntigravityModelSupport> {
  const supportByModel = new Map<string, AntigravityModelSupport>();
  if (!models || typeof models !== "object" || Array.isArray(models)) return supportByModel;
  const available = (models as { availableModels?: unknown }).availableModels;
  if (!Array.isArray(available)) return supportByModel;

  const grouped = new Map<string, Array<{ readonly modelId: string; readonly effort: AntigravityEffort }>>();
  const unsuffixed: string[] = [];

  for (const entry of available) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rawId = (entry as { modelId?: unknown }).modelId;
    if (typeof rawId !== "string") continue;
    const modelId = rawId.trim();
    if (!modelId) continue;

    const match = ANTIGRAVITY_EFFORT_SUFFIX_RE.exec(modelId);
    if (!match) {
      unsuffixed.push(modelId);
      continue;
    }
    const baseId = match[1]!;
    const effort = match[2] as AntigravityEffort;
    let list = grouped.get(baseId);
    if (!list) {
      list = [];
      grouped.set(baseId, list);
    }
    if (!list.some(item => item.effort === effort)) {
      list.push({ modelId, effort });
    }
  }

  for (const modelId of unsuffixed) {
    if ((grouped.get(modelId)?.length ?? 0) <= 1) {
      supportByModel.set(modelId, FIXED_EFFORT_MODEL_SUPPORT);
    }
  }

  for (const [baseId, entries] of grouped) {
    if (entries.length === 1) {
      supportByModel.set(entries[0]!.modelId, FIXED_EFFORT_MODEL_SUPPORT);
      continue;
    }
    const present = new Set(entries.map(item => item.effort));
    const sorted = ANTIGRAVITY_EFFORT_ORDER.filter(effort => present.has(effort));
    const firstEffort = entries[0]!.effort;
    // agy puts the server default first for Gemini families (e.g. high, xhigh, medium, low)
    // and lists Claude families in ascending order (low, medium, high) with medium as default.
    const defaultReasoningEffort: AntigravityEffort =
      firstEffort !== sorted[0]
        ? firstEffort
        : present.has("medium")
          ? "medium"
          : firstEffort;
    supportByModel.set(baseId, {
      reasoningDiscovery: "known",
      supportedReasoningEfforts: sorted.map(effort => ({
        reasoningEffort: effort,
        label: ANTIGRAVITY_EFFORT_LABELS[effort],
        description: ANTIGRAVITY_EFFORT_LABELS[effort],
      })),
      defaultReasoningEffort,
      supportedServiceTiers: [],
    });
  }

  return supportByModel;
}

function supportsAntigravitySystemPromptAppend(meta: unknown): boolean {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  const antigravity = (meta as Record<string, unknown>).antigravity;
  if (!antigravity || typeof antigravity !== "object" || Array.isArray(antigravity)) return false;
  const systemPrompt = (antigravity as Record<string, unknown>).systemPrompt;
  if (!systemPrompt || typeof systemPrompt !== "object" || Array.isArray(systemPrompt)) return false;
  return (systemPrompt as Record<string, unknown>).append === true;
}

// Dialect registration
export const antigravityAcpDialect: AcpDialect = {
  id: ANTIGRAVITY_ACP_DIALECT_ID,
  deferBridgeTools: true,
  modelSupportFromSessionModels: antigravityModelSupportFromSessionModels,
  toolIdentity: event => toolIdentity(event) ?? undefined,
  classifyToolCall(event) {
    const classified = classifyToolCall(event);
    // The bridge adds a name to timeline events before classification. Approval events
    // lack that name and need a tool item so the permission request carries the native ID.
    if (classified?.item?.type === "delegation" && event.name === undefined && event.status === undefined) {
      return { item: { type: "tool", tool: "invoke_subagent", args: event.rawInput }, presentation: classified.presentation };
    }
    return classified ?? undefined;
  },
  normalizeCommandEvent,
  commandResult,
  systemPromptParams(instructions, capabilities) {
    return supportsAntigravitySystemPromptAppend(capabilities?.meta)
      ? { _meta: { antigravity: { systemPrompt: { append: instructions } } } }
      : undefined;
  },
};

let dialectRegistered = false;

export function registerAntigravityAcpDialect(): AcpDialect {
  if (!dialectRegistered) {
    try {
      experimental_registerAcpDialect(antigravityAcpDialect);
    } catch {
      // Idempotent: catch in case already registered in this or parent context
    }
    dialectRegistered = true;
  }
  return antigravityAcpDialect;
}
