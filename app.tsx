import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Markdown,
  definePluginApp,
  experimental_ImageLightbox,
  experimental_useAppPanel,
  experimental_useProviders,
  experimental_useRpcMutation,
  experimental_useRpcQuery,
  experimental_useSidebarThreads,
  experimental_useTabVisible,
  useBbNavigate,
  useRpc,
  useSdk,
  useSettings,
  type ExperimentalPanelController,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
  type ExperimentalThreadHeaderRowProps,
  type ExperimentalThreadTabProps,
} from "@get-bb/plugin-sdk/app";
import {
  BUILTIN_ANTIGRAVITY_PROVIDER_ID,
  builtinProviderNoticeMode,
  builtinProviderRpcContract,
  shouldShowBuiltinProviderNotice,
} from "./builtin-provider.ts";
import {
  swarmRpcContract,
  swarmMentionPattern,
  type SwarmBoardSnapshot,
  type SwarmMember,
  type SwarmMessage,
  type SwarmScreenshot,
  type SwarmScreenshotData,
} from "./swarm-contract.ts";
import {
  buildBoardTickets,
  buildSwarmTreeModel,
  classifyBoardTicketStatus,
  classifyMessageTag,
  computeSwarmProgress,
  createSwarmAutoOpenController,
  extractMessageDateKey,
  extractMessageRecipients,
  extractMessageSummaryLine,
  formatBoardTime,
  formatDateDividerLabel,
  formatDurationCompact,
  formatMemberStatusLabel,
  formatStepCount,
  formatSwarmHeaderSummary,
  hasMultipleDates,
  isDoneStatusMessage,
  isSwarmLive,
  resolveSwarmMemberState,
  stripLeadingDoneTag,
  stripLeadingTargetMention,
  swarmSnapshotSignature,
  type SwarmBoardTicket,
  type SwarmMemberDisplayState,
  type SwarmMessageTagKind,
  type SwarmTicketStatus,
  type SwarmTreeBranch,
  type SwarmTreeModel,
  type SwarmTreeWorkerNode,
  type SwarmWaterfallBar,
} from "./swarm-view.ts";
import {
  ANTIGRAVITY_PROVIDER_ID,
  createThreadErrorRowStatusController,
} from "./thread-error-status.ts";
import packageJson from "./package.json" with { type: "json" };

const ImageLightbox = experimental_ImageLightbox;

const errorRowStatusController = createThreadErrorRowStatusController(ANTIGRAVITY_PROVIDER_ID);

const LIVE_POLL_MS = 1500;
const IDLE_POLL_MS = 4000;
const BOARD_RPC_TIMEOUT_MS = 15_000;
const BRIEF_COLLAPSED_MAX_PX = 72;
const REPLY_COLLAPSED_MAX_PX = 68;
const MAX_SCREENSHOT_CACHE_ENTRIES = 48;
const MAX_CONCURRENT_SCREENSHOT_LOADS = 4;
const MAX_TRACKED_THREAD_SET = 256;
const RECENT_SWARM_AUTO_OPEN_WINDOW_MS = 2 * 60 * 1000;
const SWARM_MD_WRAPPER_CLASS = [
  "min-w-0 max-w-none break-words text-[12px] leading-[1.45]",
  "[&_[data-markdown-preview]]:text-[12px]! [&_[data-markdown-preview]]:leading-[1.45]!",
  "[&_[data-markdown-preview]>:first-child]:mt-0! [&_[data-markdown-preview]>:last-child]:mb-0!",
  "[&_[data-markdown-preview]_p]:my-1! [&_[data-markdown-preview]_p]:text-[12px]! [&_[data-markdown-preview]_p]:leading-[1.45]!",
  "[&_[data-markdown-preview]_li]:text-[12px]! [&_[data-markdown-preview]_li]:leading-[1.45]!",
  "[&_[data-markdown-preview]_ul]:my-1! [&_[data-markdown-preview]_ol]:my-1!",
  "[&_[data-markdown-preview]_blockquote]:my-1! [&_[data-markdown-preview]_blockquote]:text-[12px]!",
  "[&_[data-markdown-preview]_h1]:my-1! [&_[data-markdown-preview]_h1]:text-[13px]!",
  "[&_[data-markdown-preview]_h2]:my-1! [&_[data-markdown-preview]_h2]:text-[12.5px]!",
  "[&_[data-markdown-preview]_h3]:my-1! [&_[data-markdown-preview]_h3]:text-[12px]!",
  "[&_[data-markdown-preview]_code]:text-[11px]! [&_[data-markdown-preview]_code]:leading-[1.35]!",
  "[&_[data-markdown-preview]_pre]:my-1.5! [&_[data-markdown-preview]_pre]:max-w-full! [&_[data-markdown-preview]_pre]:overflow-x-auto! [&_[data-markdown-preview]_pre]:text-[11px]!",
  "[&_[data-markdown-preview]_table]:block! [&_[data-markdown-preview]_table]:max-w-full! [&_[data-markdown-preview]_table]:overflow-x-auto!",
  "[&_[data-markdown-preview]_a]:break-all",
].join(" ");
const SWARM_TAB_TARGET = {
  tab: { id: "swarm", context: { kind: "thread" as const }, availability: "action" as const },
  params: null,
  title: "Swarm",
};

const swarmAutoOpenController = createSwarmAutoOpenController({
  recentWindowMs: RECENT_SWARM_AUTO_OPEN_WINDOW_MS,
  maxEntries: MAX_TRACKED_THREAD_SET,
});
const manuallyOpenedSwarmThreads = new Set<string>();
const pendingSwarmOpenThreads = new Set<string>();
const knownOtherProviderThreads = new Set<string>();
const swarmVisibilityListeners = new Set<() => void>();

function addBoundedSetEntry(set: Set<string>, value: string, maxEntries = MAX_TRACKED_THREAD_SET): void {
  if (set.has(value)) return;
  if (set.size >= maxEntries) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(value);
}

function isAntigravityThreadEligible(threadId: string): boolean {
  return !knownOtherProviderThreads.has(threadId);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function notifySwarmVisibility(): void {
  for (const listener of swarmVisibilityListeners) listener();
}

function useSwarmVisibilityTick(): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((value) => value + 1);
    swarmVisibilityListeners.add(listener);
    return () => {
      swarmVisibilityListeners.delete(listener);
    };
  }, []);
  return tick;
}

function openSwarmTabForThread(threadId: string, panel: ExperimentalPanelController): void {
  addBoundedSetEntry(manuallyOpenedSwarmThreads, threadId);
  try {
    const opened = panel.openTab(SWARM_TAB_TARGET);
    if (!opened) addBoundedSetEntry(pendingSwarmOpenThreads, threadId);
  } catch {
    addBoundedSetEntry(pendingSwarmOpenThreads, threadId);
  }
  notifySwarmVisibility();
}

function toggleSwarmTabForThread(threadId: string, panel: ExperimentalPanelController): void {
  addBoundedSetEntry(manuallyOpenedSwarmThreads, threadId);
  try {
    const toggled = panel.toggleTab(SWARM_TAB_TARGET);
    if (!toggled) addBoundedSetEntry(pendingSwarmOpenThreads, threadId);
  } catch {
    addBoundedSetEntry(pendingSwarmOpenThreads, threadId);
  }
  notifySwarmVisibility();
}

function SwarmGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <circle cx="8" cy="3.5" r="2" />
      <circle cx="3.5" cy="12" r="2" />
      <circle cx="12.5" cy="12" r="2" />
      <path d="M6.9 5.2 4.6 10.2M9.1 5.2l2.3 5M5.5 12h5" />
    </svg>
  );
}

function RefreshGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
      <path d="M13.5 3v2.8h-2.8" />
    </svg>
  );
}

function useSwarmTabVisible({ threadId }: ExperimentalThreadTabProps): boolean {
  const visibilityTick = useSwarmVisibilityTick();
  const { values } = useSettings();
  const panel = experimental_useAppPanel();
  const query = experimental_useRpcQuery({
    contract: swarmRpcContract,
    method: "getSwarmBoard",
    input: { threadId },
  });

  const hasData = query.data !== undefined;
  const exists = Boolean(query.data?.exists);
  const swarmId = query.data?.swarmId ?? query.data?.providerThreadId ?? null;
  const createdAt = query.data?.createdAt ?? null;
  const autoOpenEnabled = values?.autoOpenSwarmBoard !== false;
  const manuallyOpened = manuallyOpenedSwarmThreads.has(threadId);

  useEffect(() => {
    if (pendingSwarmOpenThreads.has(threadId)) {
      try {
        const opened = panel.openTab(SWARM_TAB_TARGET);
        if (opened) pendingSwarmOpenThreads.delete(threadId);
      } catch {
        // Ignore surfaces without a side panel.
      }
    }

    if (!hasData) return;

    swarmAutoOpenController.observeAndAutoOpen(
      { threadId, exists, swarmId, createdAt, autoOpenEnabled },
      () => panel.openTab(SWARM_TAB_TARGET),
    );
  }, [autoOpenEnabled, createdAt, exists, hasData, panel, swarmId, threadId, visibilityTick]);

  return exists || manuallyOpened;
}

function memberStateDotClass(state: SwarmMemberDisplayState): string {
  switch (state) {
    case "working":
      return "bg-emerald-500 animate-pulse";
    case "thinking":
      return "bg-amber-400 animate-pulse";
    case "done":
      return "bg-emerald-500";
    case "waiting":
      return "bg-amber-500/85";
    case "error":
      return "bg-destructive";
    case "stopped":
      return "bg-muted-foreground/40";
  }
}

function messageTagTone(kind: SwarmMessageTagKind): string {
  switch (kind) {
    case "brief":
      return "bg-accent text-accent-foreground border-border";
    case "done":
      return "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30";
    case "stall":
      return "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30";
    case "blocked":
      return "bg-destructive/15 text-destructive border-destructive/30";
  }
}

function workstreamStateTone(state: string): string {
  const lower = state.toLowerCase();
  if (lower === "done" || lower === "completed") {
    return "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30";
  }
  if (lower === "blocked" || lower === "error" || lower === "failed") {
    return "bg-destructive/15 text-destructive border-destructive/30";
  }
  return "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30";
}

function BoardMessageMeta({
  msg,
  selectedAgent,
  onSelectAgent,
  recipients = [],
  rightExtra = null,
}: {
  msg: SwarmMessage;
  selectedAgent: string | null;
  onSelectAgent: (agent: string | null) => void;
  recipients?: readonly string[];
  rightExtra?: React.ReactNode;
}) {
  const tag = classifyMessageTag(msg);
  const shortTime = formatBoardTime(msg.time);

  return (
    <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="font-mono text-[10px] text-muted-foreground">#{msg.seq}</span>
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onSelectAgent(selectedAgent === msg.agent ? null : msg.agent);
          }}
          className="font-medium text-foreground hover:underline"
        >
          @{msg.agent}
        </button>
        {recipients.length > 0 && (
          <span className="inline-flex flex-wrap items-center gap-1 text-[11px] text-muted-foreground">
            <span aria-hidden="true">→</span>
            {recipients.map((recipient, idx) => (
              <span key={`${recipient}-${idx}`} className="inline-flex items-center">
                {recipient === "all" ? (
                  <span className="font-medium text-muted-foreground">@all</span>
                ) : (
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      onSelectAgent(selectedAgent === recipient ? null : recipient);
                    }}
                    className="font-medium text-foreground/90 hover:underline"
                  >
                    @{recipient}
                  </button>
                )}
                {idx < recipients.length - 1 ? <span className="mr-0.5">,</span> : null}
              </span>
            ))}
          </span>
        )}
        {tag && (
          <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${messageTagTone(tag)}`}>
            {tag}
          </span>
        )}
        {msg.channel && (
          <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
            #{msg.channel}
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {shortTime && <span className="font-mono text-[10px] text-muted-foreground">{shortTime}</span>}
        {rightExtra}
      </div>
    </div>
  );
}

interface ExpandAllSignal {
  epoch: number;
  expanded: boolean;
}

function CollapsibleMessageBody({
  content,
  maxHeightPx,
  toneClass = "text-foreground",
  fadeFromClass = "from-card via-card/80",
  expandLabel = "Read full ▾",
  collapseLabel = "Collapse ▴",
  expandAllSignal,
  header,
}: {
  content: string;
  maxHeightPx: number;
  toneClass?: string;
  fadeFromClass?: string;
  expandLabel?: string;
  collapseLabel?: string;
  expandAllSignal: ExpandAllSignal;
  header: (toggleButton: React.ReactNode) => React.ReactNode;
}) {
  const [expanded, setExpanded] = useState(expandAllSignal.expanded);
  const [overflows, setOverflows] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (expandAllSignal.epoch > 0) {
      setExpanded(expandAllSignal.expanded);
    }
  }, [expandAllSignal.epoch, expandAllSignal.expanded]);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const measure = () => {
      setOverflows(el.scrollHeight > maxHeightPx + 8);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [content, maxHeightPx]);

  const isClamped = overflows && !expanded;
  const toggleButton = overflows ? (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={() => setExpanded((value) => !value)}
      className="rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
    >
      {expanded ? collapseLabel : expandLabel}
    </button>
  ) : null;

  return (
    <>
      {header(toggleButton)}
      <div
        ref={bodyRef}
        onClick={
          overflows && !expanded
            ? (event) => {
                if (event.target instanceof Element && event.target.closest("a")) return;
                if (typeof window !== "undefined" && window.getSelection()?.toString()) return;
                setExpanded(true);
              }
            : undefined
        }
        style={isClamped ? { maxHeight: `${maxHeightPx}px` } : undefined}
        className={`${SWARM_MD_WRAPPER_CLASS} ${toneClass} ${
          isClamped ? "relative cursor-pointer overflow-hidden" : ""
        }`}
        title={isClamped ? "Click to read full message" : undefined}
      >
        <Markdown content={content} className="text-[12px]! leading-[1.45]!" />
        {isClamped && (
          <div
            className={`pointer-events-none absolute inset-x-0 bottom-0 h-7 bg-gradient-to-t ${fadeFromClass} to-transparent`}
            aria-hidden="true"
          />
        )}
      </div>
    </>
  );
}

function SwarmBoardTicketCard({
  ticket,
  status,
  membersByName,
  knownNames,
  selectedAgent,
  onSelectAgent,
  expandAllSignal,
}: {
  ticket: SwarmBoardTicket;
  status: SwarmTicketStatus;
  membersByName: ReadonlyMap<string, SwarmMember>;
  knownNames: readonly string[];
  selectedAgent: string | null;
  onSelectAgent: (agent: string | null) => void;
  expandAllSignal: ExpandAllSignal;
}) {
  const [briefShown, setBriefShown] = useState(false);

  useEffect(() => {
    if (expandAllSignal.epoch > 0) {
      setBriefShown(expandAllSignal.expanded);
    }
  }, [expandAllSignal.epoch, expandAllSignal.expanded]);

  if (!ticket.task) {
    const standalone = ticket.replies[0];
    if (!standalone) return null;
    const recipients = extractMessageRecipients(standalone.text, standalone.agent, knownNames);
    return (
      <article className="min-w-0 overflow-x-hidden rounded-md border border-border bg-card p-2.5 text-xs">
        <CollapsibleMessageBody
          content={standalone.text}
          maxHeightPx={REPLY_COLLAPSED_MAX_PX}
          expandAllSignal={expandAllSignal}
          header={(toggle) => (
            <BoardMessageMeta
              msg={standalone}
              selectedAgent={selectedAgent}
              onSelectAgent={onSelectAgent}
              recipients={recipients}
              rightExtra={toggle}
            />
          )}
        />
      </article>
    );
  }

  const task = ticket.task;
  const targetMember = ticket.targetAgent ? membersByName.get(ticket.targetAgent) : undefined;
  const targetState = targetMember ? resolveSwarmMemberState(targetMember) : null;
  const hasReplies = ticket.replies.length > 0;
  const briefContent = stripLeadingTargetMention(task.text, ticket.targetAgent);
  const briefSummary = extractMessageSummaryLine(task.text, {
    stripTarget: ticket.targetAgent,
    maxLen: 120,
  });
  const doneReply = ticket.replies.find((reply) => isDoneStatusMessage(reply)) ?? null;
  const primaryReply =
    hasReplies
      ? doneReply &&
        (!ticket.targetAgent || doneReply.agent.toLowerCase() === ticket.targetAgent.toLowerCase())
        ? doneReply
        : ticket.replies[0]!
      : null;
  const extraReplies = primaryReply ? ticket.replies.filter((reply) => reply !== primaryReply) : [];
  const durationLabel = formatDurationCompact(task.timeMs, (doneReply ?? primaryReply)?.timeMs ?? null);
  const formattedTargetSteps = formatStepCount(targetMember?.steps ?? null);
  const isPeerTask = task.agent.toLowerCase() !== "coordinator";
  const shortBriefTime = formatBoardTime(task.time);

  const cardBorder =
    targetState === "error"
      ? "border-destructive/45 bg-destructive/[0.03]"
      : status === "done"
        ? "border-emerald-500/25 bg-card"
        : status === "active" && (targetState === "working" || targetState === "thinking")
          ? "border-emerald-500/40 bg-card"
          : "border-border bg-card";

  const statusBadge =
    status === "done" ? (
      <span className="inline-flex items-center gap-1 rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
        <span>✓</span>
        <span>Done</span>
      </span>
    ) : targetState === "error" ? (
      <span className="inline-flex items-center gap-1 rounded border border-destructive/35 bg-destructive/15 px-1.5 py-0.5 text-[10px] font-medium text-destructive">
        <span>!</span>
        <span>Error</span>
      </span>
    ) : (
      <span className="inline-flex items-center gap-1 rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
        <span
          className={`h-1.5 w-1.5 rounded-full ${
            targetState ? memberStateDotClass(targetState) : "bg-amber-500/85"
          }`}
        />
        <span>{targetState === "working" || targetState === "thinking" ? "Working" : "Active"}</span>
      </span>
    );

  if (primaryReply) {
    const primaryRecipients = extractMessageRecipients(primaryReply.text, primaryReply.agent, knownNames);
    const nonCoordRecipients = primaryRecipients.filter((r) => r.toLowerCase() !== "coordinator");
    let cleanedPrimaryReply =
      primaryRecipients.length === 1
        ? stripLeadingTargetMention(primaryReply.text, primaryRecipients[0]!)
        : primaryReply.text;
    if (isDoneStatusMessage(primaryReply)) {
      cleanedPrimaryReply = stripLeadingDoneTag(cleanedPrimaryReply);
    }
    const primaryTag = classifyMessageTag(primaryReply);
    const showSecondaryTag = primaryTag === "stall" || primaryTag === "blocked";
    const shortReplyTime = formatBoardTime(primaryReply.time);
    const timeMeta = [durationLabel, shortReplyTime].filter(Boolean).join(" · ");
    const primaryByOther =
      ticket.targetAgent !== null && primaryReply.agent.toLowerCase() !== ticket.targetAgent.toLowerCase();

    return (
      <article className={`min-w-0 overflow-x-hidden rounded-md border p-2.5 text-xs ${cardBorder}`}>
        <CollapsibleMessageBody
          content={cleanedPrimaryReply}
          maxHeightPx={REPLY_COLLAPSED_MAX_PX}
          expandAllSignal={expandAllSignal}
          header={(toggle) => (
            <>
              {/* Single de-duplicated ticket header */}
              <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {statusBadge}
                  {ticket.targetAgent && (
                    <button
                      type="button"
                      onClick={() =>
                        onSelectAgent(selectedAgent === ticket.targetAgent ? null : ticket.targetAgent)
                      }
                      className="truncate font-semibold text-foreground hover:underline"
                    >
                      @{ticket.targetAgent}
                    </button>
                  )}
                  {isPeerTask && (
                    <span className="text-[10.5px] text-muted-foreground">
                      from @{task.agent}
                    </span>
                  )}
                  {primaryByOther && (
                    <span className="text-[10.5px] text-muted-foreground">
                      reply by @{primaryReply.agent}
                    </span>
                  )}
                  {nonCoordRecipients.length > 0 && (
                    <span className="inline-flex flex-wrap items-center gap-1 text-[10.5px] text-muted-foreground">
                      <span aria-hidden="true">→</span>
                      {nonCoordRecipients.map((recipient, idx) => (
                        <span key={`${recipient}-${idx}`} className="inline-flex items-center">
                          {recipient === "all" ? (
                            <span>@all</span>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onSelectAgent(selectedAgent === recipient ? null : recipient)}
                              className="font-medium text-foreground/85 hover:underline"
                            >
                              @{recipient}
                            </button>
                          )}
                          {idx < nonCoordRecipients.length - 1 ? <span className="mr-0.5">,</span> : null}
                        </span>
                      ))}
                    </span>
                  )}
                  {showSecondaryTag && (
                    <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${messageTagTone(primaryTag)}`}>
                      {primaryTag}
                    </span>
                  )}
                  {extraReplies.length > 0 && (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                      +{extraReplies.length} {extraReplies.length === 1 ? "follow-up" : "follow-ups"}
                    </span>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5 text-[10px] text-muted-foreground">
                  {timeMeta && <span className="font-mono">{timeMeta}</span>}
                  <button
                    type="button"
                    aria-expanded={briefShown}
                    onClick={() => setBriefShown((value) => !value)}
                    className="rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    title={briefSummary ? `Brief #${task.seq}: ${briefSummary}` : `Toggle brief #${task.seq}`}
                  >
                    {briefShown ? "Hide brief ▴" : "Brief ▾"}
                  </button>
                  {toggle}
                </div>
              </div>

              {briefShown && (
                <div className="mb-2 rounded border border-border/65 bg-muted/25 px-2.5 py-1.5">
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5 text-[10px] text-muted-foreground">
                    <div className="flex items-center gap-1.5">
                      <span className="font-mono">#{task.seq}</span>
                      <span className="font-medium text-foreground/85">@{task.agent}</span>
                      {ticket.targetAgent && (
                        <>
                          <span aria-hidden="true">→</span>
                          <span className="font-medium text-foreground/85">@{ticket.targetAgent}</span>
                        </>
                      )}
                      <span className="rounded border border-border bg-background/70 px-1 py-0.2 text-[9.5px]">
                        brief
                      </span>
                    </div>
                    {shortBriefTime && <span className="font-mono">{shortBriefTime}</span>}
                  </div>
                  <div className={`${SWARM_MD_WRAPPER_CLASS} text-foreground/85`}>
                    <Markdown content={briefContent} className="text-[12px]! leading-[1.45]!" />
                  </div>
                </div>
              )}
            </>
          )}
        />

        {extraReplies.length > 0 && (
          <div className="mt-2 space-y-2 border-t border-border/50 pt-2">
            {extraReplies.map((reply, idx) => {
              const recipients = extractMessageRecipients(reply.text, reply.agent, knownNames);
              let cleanedReply =
                recipients.length === 1
                  ? stripLeadingTargetMention(reply.text, recipients[0]!)
                  : reply.text;
              if (isDoneStatusMessage(reply)) {
                cleanedReply = stripLeadingDoneTag(cleanedReply);
              }
              return (
                <div
                  key={`${reply.seq}-${reply.agent}-${idx}`}
                  className={idx > 0 ? "border-t border-border/40 pt-2" : undefined}
                >
                  <CollapsibleMessageBody
                    content={cleanedReply}
                    maxHeightPx={REPLY_COLLAPSED_MAX_PX}
                    expandAllSignal={expandAllSignal}
                    header={(toggle) => (
                      <BoardMessageMeta
                        msg={reply}
                        selectedAgent={selectedAgent}
                        onSelectAgent={onSelectAgent}
                        recipients={recipients}
                        rightExtra={toggle}
                      />
                    )}
                  />
                </div>
              );
            })}
          </div>
        )}

        {status === "active" && ticket.targetAgent && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-1.5 text-[11px] text-muted-foreground">
            <div className="flex min-w-0 items-center gap-1.5">
              <span
                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                  targetState ? memberStateDotClass(targetState) : "bg-amber-500/80"
                }`}
              />
              <span className="truncate">
                {targetMember?.lastError && !targetMember.killed
                  ? `@${ticket.targetAgent} error (${targetMember.lastError})`
                  : targetMember?.activity
                    ? `@${ticket.targetAgent} · ${targetMember.activity}`
                    : targetState === "working" || targetState === "thinking"
                      ? `@${ticket.targetAgent} is working...`
                      : `Waiting for @${ticket.targetAgent}...`}
              </span>
            </div>
            {formattedTargetSteps && (
              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                {formattedTargetSteps} {targetMember?.steps === 1 ? "step" : "steps"}
              </span>
            )}
          </div>
        )}
      </article>
    );
  }

  // Active (unanswered) ticket: single header + collapsible brief + live activity footer
  return (
    <article className={`min-w-0 overflow-x-hidden rounded-md border p-2.5 text-xs ${cardBorder}`}>
      <CollapsibleMessageBody
        content={briefContent}
        maxHeightPx={BRIEF_COLLAPSED_MAX_PX}
        toneClass="text-foreground/85"
        expandLabel="Expand brief ▾"
        collapseLabel="Collapse ▴"
        expandAllSignal={expandAllSignal}
        header={(toggle) => (
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {statusBadge}
              {ticket.targetAgent && (
                <button
                  type="button"
                  onClick={() =>
                    onSelectAgent(selectedAgent === ticket.targetAgent ? null : ticket.targetAgent)
                  }
                  className="truncate font-semibold text-foreground hover:underline"
                >
                  @{ticket.targetAgent}
                </button>
              )}
              <span className="text-[10.5px] text-muted-foreground">from @{task.agent}</span>
              <span className="font-mono text-[10px] text-muted-foreground">#{task.seq}</span>
              <span className="rounded border border-border bg-muted/60 px-1 py-0.2 text-[9.5px] text-muted-foreground">
                brief
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5 text-[10px] text-muted-foreground">
              {shortBriefTime && <span className="font-mono">{shortBriefTime}</span>}
              {toggle}
            </div>
          </div>
        )}
      />

      {status === "active" && ticket.targetAgent && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/40 pt-1.5 text-[11px] text-muted-foreground">
          <div className="flex min-w-0 items-center gap-1.5">
            <span
              className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                targetState ? memberStateDotClass(targetState) : "bg-amber-500/80"
              }`}
            />
            <span className="truncate">
              {targetMember?.lastError && !targetMember.killed
                ? `@${ticket.targetAgent} error (${targetMember.lastError})`
                : targetMember?.activity
                  ? `@${ticket.targetAgent} · ${targetMember.activity}`
                  : targetState === "working" || targetState === "thinking"
                    ? `@${ticket.targetAgent} is working...`
                    : `Waiting for @${ticket.targetAgent}...`}
            </span>
          </div>
          {formattedTargetSteps && (
            <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
              {formattedTargetSteps} {targetMember?.steps === 1 ? "step" : "steps"}
            </span>
          )}
        </div>
      )}
    </article>
  );
}

function SwarmFeedMessageCard({
  msg,
  knownNames,
  selectedAgent,
  onSelectAgent,
  expandAllSignal,
}: {
  msg: SwarmMessage;
  knownNames: readonly string[];
  selectedAgent: string | null;
  onSelectAgent: (agent: string | null) => void;
  expandAllSignal: ExpandAllSignal;
}) {
  const [expanded, setExpanded] = useState(expandAllSignal.expanded);

  useEffect(() => {
    if (expandAllSignal.epoch > 0) {
      setExpanded(expandAllSignal.expanded);
    }
  }, [expandAllSignal.epoch, expandAllSignal.expanded]);

  const recipients = useMemo(
    () => extractMessageRecipients(msg.text, msg.agent, knownNames),
    [knownNames, msg.agent, msg.text],
  );
  const summary = useMemo(
    () => extractMessageSummaryLine(msg.text, { maxLen: 200 }),
    [msg.text],
  );
  const tag = classifyMessageTag(msg);
  const isBrief = tag === "brief";
  const isDone = tag === "done";

  return (
    <article
      className={`min-w-0 overflow-x-hidden rounded-md border px-2.5 py-2 text-xs transition-colors ${
        isDone
          ? "border-emerald-500/30 bg-card"
          : isBrief
            ? "border-border/75 bg-muted/20"
            : "border-border bg-card"
      }`}
    >
      <BoardMessageMeta
        msg={msg}
        selectedAgent={selectedAgent}
        onSelectAgent={onSelectAgent}
        recipients={recipients}
        rightExtra={
          <button
            type="button"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
            className="rounded px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            {expanded ? "Collapse ▴" : "Read ▾"}
          </button>
        }
      />
      {expanded ? (
        <div className={`mt-1 ${SWARM_MD_WRAPPER_CLASS} text-foreground`}>
          <Markdown content={msg.text} className="text-[12px]! leading-[1.45]!" />
        </div>
      ) : (
        <div
          onClick={() => setExpanded(true)}
          className="cursor-pointer line-clamp-2 text-[11.5px] leading-snug text-muted-foreground transition-colors hover:text-foreground"
          title="Click to read full message"
        >
          {summary || msg.text}
        </div>
      )}
    </article>
  );
}

function SwarmScreenshotCard({
  shot,
  loaded,
  loading,
  onOpenLightbox,
}: {
  shot: SwarmScreenshot;
  loaded: SwarmScreenshotData | undefined;
  loading: boolean;
  onOpenLightbox: () => void;
}) {
  const shortTime = formatBoardTime(shot.time);

  return (
    <article className="overflow-hidden rounded-md border border-border bg-card p-2.5 text-xs">
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px]">
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="font-mono text-[10px] text-muted-foreground">#{shot.seq}</span>
          <span className="font-medium text-foreground">@{shot.agent}</span>
          {shot.caption && <span className="truncate text-muted-foreground">· {shot.caption}</span>}
        </div>
        {shortTime && <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{shortTime}</span>}
      </div>
      {loading || !loaded ? (
        <div className="flex h-28 items-center justify-center rounded border border-border bg-muted/30 text-[11px] text-muted-foreground">
          Loading screenshot...
        </div>
      ) : loaded.found && loaded.dataUrl ? (
        <button
          type="button"
          onClick={onOpenLightbox}
          className="block w-full overflow-hidden rounded border border-border bg-muted/20 transition-opacity hover:opacity-90"
          title="Click to inspect full size"
        >
          <img
            src={loaded.dataUrl}
            alt={shot.caption ?? `${shot.fileName} by ${shot.agent}`}
            className="max-h-72 w-full object-contain"
          />
        </button>
      ) : (
        <div className="rounded border border-dashed border-border p-2 text-[11px] text-muted-foreground">
          {loaded?.error ?? "Screenshot unavailable"}
        </div>
      )}
    </article>
  );
}

function waterfallBarTone(state: SwarmWaterfallBar["state"]): string {
  switch (state) {
    case "done":
      return "bg-emerald-500/80 dark:bg-emerald-500/75";
    case "working":
      return "bg-emerald-500 animate-pulse";
    case "thinking":
      return "bg-amber-400 animate-pulse";
    case "waiting":
      return "bg-amber-500/70";
    case "error":
      return "bg-destructive";
  }
}

function collectTreeWorkerNames(nodes: readonly SwarmTreeWorkerNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    out.push(node.name);
    if (node.children.length > 0) collectTreeWorkerNames(node.children, out);
  }
  return out;
}

function TreeConnector({ isLast }: { isLast: boolean }) {
  return (
    <span className="relative mr-1 w-3.5 shrink-0 self-stretch" aria-hidden="true">
      <span className={`absolute left-1.5 top-0 w-px bg-border ${isLast ? "h-3" : "bottom-0"}`} />
      <span className="absolute left-1.5 top-3 h-px w-2 bg-border" />
    </span>
  );
}

function SwarmTreeWorkerRow({
  worker: node,
  isLast,
  hasWaterfall,
  selectedAgent,
  dimmed,
  onSelectAgent,
}: {
  worker: SwarmTreeWorkerNode;
  isLast: boolean;
  hasWaterfall: boolean;
  selectedAgent: string | null;
  dimmed: boolean;
  onSelectAgent: (agent: string | null) => void;
}) {
  const isSelected = selectedAgent === node.name;
  const isRunning = node.displayState === "working" || node.displayState === "thinking";
  const liveError = node.member && !node.member.killed ? node.member.lastError : null;
  const liveActivity = isRunning && node.member && !node.member.killed ? node.member.activity : null;
  const showLiveSubline = Boolean(liveError || liveActivity);
  const stepsText = node.member && !node.member.killed ? formatStepCount(node.member.steps) : null;
  const statusLabel = node.completedWithDone
    ? "done"
    : node.member
      ? formatMemberStatusLabel(node.member)
      : node.displayState;

  const tooltip = [
    `@${node.name}`,
    `status: ${statusLabel}`,
    node.member?.model ? `model: ${node.member.model}` : null,
    node.member?.steps !== null && node.member?.steps !== undefined ? `steps: ${node.member.steps}` : null,
    node.postCount > 1 ? `posts: ${node.postCount}` : null,
    node.planTaskNote ? `task: ${node.planTaskNote}` : null,
    node.doneSummary ? `result: ${node.doneSummary}` : null,
    liveActivity ? `activity: ${liveActivity}` : null,
    liveError ? `error: ${liveError}` : null,
    node.member?.workspaceMode && node.member.workspaceMode !== "inherit"
      ? `workspace: ${node.member.workspaceMode}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const durationText =
    node.durationLabel ?? (isRunning ? "live" : node.displayState === "waiting" ? "wait" : "");

  return (
    <div>
      <div className="flex items-stretch">
        <TreeConnector isLast={isLast} />
        <button
          type="button"
          aria-pressed={isSelected}
          onClick={() => onSelectAgent(isSelected ? null : node.name)}
          title={tooltip}
          className={`flex min-w-0 flex-1 flex-col rounded px-1.5 text-left transition-colors ${
            isSelected
              ? "bg-accent text-foreground"
              : liveError
                ? "bg-destructive/10 text-foreground hover:bg-destructive/15"
                : "hover:bg-accent/55"
          } ${dimmed && !isSelected ? "opacity-50 hover:opacity-95" : ""}`}
        >
          <div className="flex min-h-6 items-center gap-1.5">
            <span className="flex w-3 shrink-0 items-center justify-center">
              {node.completedWithDone ? (
                <span className="text-[10.5px] font-bold text-emerald-600 dark:text-emerald-400">✓</span>
              ) : node.displayState === "error" ? (
                <span className="text-[10.5px] font-bold text-destructive">!</span>
              ) : (
                <span className={`h-1.5 w-1.5 rounded-full ${memberStateDotClass(node.displayState)}`} />
              )}
            </span>
            <span
              className={`truncate text-[11px] ${
                isSelected ? "font-semibold text-foreground" : "font-medium text-foreground"
              }`}
            >
              @{node.name}
            </span>
            {node.postCount > 1 && (
              <span className="shrink-0 rounded bg-muted px-1 py-0.2 text-[9px] font-medium text-muted-foreground">
                {node.postCount} posts
              </span>
            )}
            {node.modelLabel && (
              <span className="hidden shrink-0 text-[9.5px] text-muted-foreground/75 @[460px]:inline">
                {node.modelLabel}
              </span>
            )}
            <span className="min-w-1 flex-1" />
            {hasWaterfall && (
              <span className="relative hidden h-2 w-[136px] shrink-0 overflow-visible rounded-sm bg-muted/70 @[430px]:block @[560px]:w-[172px]">
                {node.bars.map((bar) => (
                  <span key={bar.ticketId}>
                    <span
                      className={`absolute inset-y-0 rounded-sm ${waterfallBarTone(bar.state)}`}
                      style={{ left: `${bar.startPct}%`, width: `${bar.widthPct}%` }}
                    />
                    {bar.ticks.map((tick) => (
                      <span
                        key={`${bar.ticketId}-t-${tick.seq}`}
                        className="absolute inset-y-[-1px] w-1 -translate-x-1/2 rounded-full bg-foreground/80 ring-1 ring-card"
                        style={{ left: `${tick.pct}%` }}
                        title={`#${tick.seq}${tick.timeLabel ? ` (${tick.timeLabel})` : ""}: ${tick.label}`}
                      />
                    ))}
                  </span>
                ))}
              </span>
            )}
            <span
              className={`w-[44px] shrink-0 text-right font-mono text-[9.5px] ${
                isRunning && !node.durationLabel
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-muted-foreground"
              }`}
            >
              {durationText}
            </span>
          </div>

          {showLiveSubline && (
            <div
              className={`flex items-center justify-between gap-2 pb-1 pl-4 text-[10px] leading-tight ${
                liveError ? "text-destructive" : "text-muted-foreground"
              }`}
            >
              <span className="truncate">↳ {liveError ?? liveActivity}</span>
              {stepsText && <span className="shrink-0 font-mono text-[9.5px]">{stepsText} st</span>}
            </div>
          )}
        </button>
      </div>

      {node.children.length > 0 && (
        <div className="relative pl-3.5">
          {!isLast && (
            <span
              className="pointer-events-none absolute bottom-0 left-1.5 top-0 w-px bg-border"
              aria-hidden="true"
            />
          )}
          {node.children.map((child, idx) => (
            <SwarmTreeWorkerRow
              key={child.name}
              worker={child}
              isLast={idx === node.children.length - 1}
              hasWaterfall={hasWaterfall}
              selectedAgent={selectedAgent}
              dimmed={dimmed && selectedAgent !== child.name}
              onSelectAgent={onSelectAgent}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SwarmTreeOverview({
  tree,
  goalTitle,
  goalLine,
  headline,
  progress,
  treeExpanded,
  onToggleTreeExpanded,
  showBranchGoals,
  onToggleBranchGoals,
  archiveExpanded,
  onToggleArchiveExpanded,
  selectedBranchId,
  selectedAgent,
  onToggleBranch,
  onSelectAgent,
  erroredMembers,
}: {
  tree: SwarmTreeModel;
  goalTitle: string | null;
  goalLine: string | null;
  headline: string | null;
  progress: { done: number; total: number; percent: number };
  treeExpanded: boolean;
  onToggleTreeExpanded: () => void;
  showBranchGoals: boolean;
  onToggleBranchGoals: () => void;
  archiveExpanded: boolean;
  onToggleArchiveExpanded: () => void;
  selectedBranchId: string | null;
  selectedAgent: string | null;
  onToggleBranch: (branch: SwarmTreeBranch) => void;
  onSelectAgent: (agent: string | null) => void;
  erroredMembers: readonly SwarmMember[];
}) {
  const hasGoalStrip = Boolean(goalTitle || headline || progress.total > 0);
  const hasTreeBody =
    tree.coordinator !== null ||
    tree.branches.length > 0 ||
    tree.directWorkers.length > 0 ||
    tree.archivedWorkers.length > 0;
  const hasWaterfall = tree.waterfall !== null;
  const hasAnyFilter = Boolean(selectedBranchId || selectedAgent);
  const hasArchiveBranch = tree.archivedWorkers.length > 0;

  if (!hasGoalStrip && !hasTreeBody) return null;

  const coord = tree.coordinator;
  const coordState = coord ? resolveSwarmMemberState(coord) : null;
  const coordSelected = coord !== null && selectedAgent === coord.name;
  const coordStatusLabel = coord ? formatMemberStatusLabel(coord) : null;
  const coordSteps = coord && !coord.killed ? formatStepCount(coord.steps) : null;

  return (
    <section className="@container rounded-md border border-border bg-card">
      {hasGoalStrip && (
        <div className="px-2.5 py-2">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              {(goalTitle ?? headline) && (
                <div className="truncate text-xs font-semibold text-foreground">
                  {goalTitle ?? headline}
                </div>
              )}
              {goalLine && (
                <p className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">{goalLine}</p>
              )}
              {goalTitle && headline && headline !== goalTitle && (
                <p className="mt-0.5 line-clamp-1 text-[11px] text-muted-foreground">{headline}</p>
              )}
            </div>
            {progress.total > 0 && (
              <span className="shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-[10px] font-medium text-foreground">
                {progress.done}/{progress.total} ({progress.percent}%)
              </span>
            )}
          </div>
          {progress.total > 0 && (
            <div className="mt-1.5 h-1 w-full overflow-hidden rounded-full bg-muted">
              <div
                className={`h-full rounded-full transition-all duration-300 ${
                  progress.done >= progress.total ? "bg-emerald-500" : "bg-amber-500"
                }`}
                style={{ width: `${progress.percent}%` }}
              />
            </div>
          )}
        </div>
      )}

      {hasTreeBody && (
        <div className={hasGoalStrip ? "border-t border-border/60" : undefined}>
          {/* Tree header strip with aligned time axis */}
          <div className="flex items-center justify-between gap-2 px-2.5 py-1.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <button
                type="button"
                aria-expanded={treeExpanded}
                onClick={onToggleTreeExpanded}
                className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <span>{treeExpanded ? "▾" : "▸"}</span>
                <span>
                  {tree.totalWorkerCount > 0 ? `Swarm (${tree.totalWorkerCount})` : "Swarm"}
                </span>
              </button>
              {treeExpanded && tree.hasAnyBranchGoal && (
                <button
                  type="button"
                  aria-pressed={showBranchGoals}
                  onClick={onToggleBranchGoals}
                  className={`rounded px-1.5 py-0.5 text-[10px] transition-colors ${
                    showBranchGoals
                      ? "bg-accent font-medium text-foreground"
                      : "text-muted-foreground hover:bg-accent hover:text-foreground"
                  }`}
                  title="Show or hide workstream goal descriptions"
                >
                  Goals
                </button>
              )}
              {hasAnyFilter && (
                <button
                  type="button"
                  onClick={() => {
                    onSelectAgent(null);
                    if (selectedBranchId) {
                      const active = tree.branches.find((b) => b.id === selectedBranchId);
                      if (active) onToggleBranch(active);
                    }
                  }}
                  className="text-[10px] text-muted-foreground underline underline-offset-2 hover:text-foreground"
                >
                  Show all
                </button>
              )}
            </div>

            {treeExpanded && tree.waterfall && (
              <div className="flex shrink-0 items-center gap-1.5 pr-1.5 font-mono text-[9.5px] text-muted-foreground/85">
                <div className="hidden w-[136px] items-center justify-between @[430px]:flex @[560px]:w-[172px]">
                  <span>{tree.waterfall.startLabel ?? ""}</span>
                  <span
                    className={
                      tree.waterfall.hasLiveBar
                        ? "font-medium text-emerald-600 dark:text-emerald-400"
                        : undefined
                    }
                  >
                    {tree.waterfall.endLabel ?? ""}
                  </span>
                </div>
                <span className="w-[44px] text-right">
                  {tree.waterfall.totalDurationLabel ?? ""}
                </span>
              </div>
            )}
          </div>

          {treeExpanded && (
            <div className="px-2 pb-2">
              {/* Root coordinator node */}
              {coord && coordState && (
                <button
                  type="button"
                  aria-pressed={coordSelected}
                  onClick={() => onSelectAgent(coordSelected ? null : coord.name)}
                  className={`flex min-h-6 w-full items-center justify-between gap-2 rounded px-1.5 text-left text-[11px] transition-colors ${
                    coordSelected
                      ? "bg-accent text-foreground"
                      : coordState === "error"
                        ? "bg-destructive/10 text-foreground hover:bg-destructive/15"
                        : "hover:bg-accent/55"
                  } ${hasAnyFilter && !coordSelected ? "opacity-60 hover:opacity-95" : ""}`}
                  title={[
                    `@${coord.name} (${coord.role})`,
                    `status: ${coordStatusLabel}`,
                    coord.activity ? `activity: ${coord.activity}` : null,
                    coord.steps !== null ? `steps: ${coord.steps}` : null,
                    coord.lastError ? `error: ${coord.lastError}` : null,
                    coord.model ? `model: ${coord.model}` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${memberStateDotClass(coordState)}`} />
                    <span className="shrink-0 font-medium text-foreground">@{coord.name}</span>
                    <span className="shrink-0 rounded bg-muted px-1 py-0.2 text-[9px] text-muted-foreground">
                      coord
                    </span>
                    <span
                      className={`truncate text-[10.5px] ${
                        coord.lastError ? "text-destructive" : "text-muted-foreground"
                      }`}
                    >
                      {coord.lastError ?? coord.activity ?? coordStatusLabel}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-2 text-[9.5px] text-muted-foreground">
                    {tree.coordinatorModelLabel && (
                      <span className="hidden text-muted-foreground/75 @[420px]:inline">
                        {tree.coordinatorModelLabel}
                      </span>
                    )}
                    {coordSteps && <span className="font-mono">{coordSteps} st</span>}
                  </div>
                </button>
              )}

              {/* Branching children under coordinator */}
              <div className={coord ? "pl-1.5" : undefined}>
                {/* Plan / workstream grouped branches */}
                {tree.branches.map((branch, branchIdx) => {
                  const isLastTopItem =
                    branchIdx === tree.branches.length - 1 && !hasArchiveBranch;
                  const isSelectedBranch = selectedBranchId === branch.id;
                  const branchContainsSelectedAgent =
                    selectedAgent !== null && branch.agentSetLower.has(selectedAgent.toLowerCase());
                  const branchDimmed =
                    (selectedBranchId !== null && !isSelectedBranch) ||
                    (selectedAgent !== null && !branchContainsSelectedAgent);
                  const isDoneBranch = branch.total > 0 && branch.done >= branch.total;

                  return (
                    <div key={branch.id}>
                      <div className="flex items-stretch">
                        <TreeConnector isLast={isLastTopItem} />
                        <button
                          type="button"
                          aria-pressed={isSelectedBranch}
                          onClick={() => onToggleBranch(branch)}
                          title={
                            branch.goal
                              ? `${branch.title} · ${branch.goal}`
                              : `Filter board by ${branch.title}`
                          }
                          className={`flex min-h-6 min-w-0 flex-1 flex-col justify-center rounded px-1.5 text-left transition-colors ${
                            isSelectedBranch
                              ? "bg-accent text-foreground"
                              : "hover:bg-accent/55"
                          } ${branchDimmed ? "opacity-50 hover:opacity-95" : ""}`}
                        >
                          <div className="flex min-w-0 items-center gap-1.5">
                            <span
                              className={`truncate text-[11px] ${
                                isSelectedBranch
                                  ? "font-semibold text-foreground"
                                  : "font-medium text-foreground/90"
                              }`}
                            >
                              {branch.title}
                            </span>
                            {branch.total > 0 ? (
                              <span
                                className={`shrink-0 rounded px-1 py-0.2 font-mono text-[9.5px] font-medium ${
                                  isDoneBranch
                                    ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                                    : "bg-muted text-muted-foreground"
                                }`}
                              >
                                {branch.done}/{branch.total}
                              </span>
                            ) : branch.state ? (
                              <span
                                className={`shrink-0 rounded border px-1 py-0.2 text-[9.5px] font-medium ${workstreamStateTone(branch.state)}`}
                              >
                                {branch.state}
                              </span>
                            ) : null}
                          </div>
                          {showBranchGoals && branch.goal && (
                            <span className="pb-0.5 text-[10px] leading-snug text-muted-foreground">
                              {branch.goal}
                            </span>
                          )}
                        </button>
                      </div>

                      {branch.workers.length > 0 && (
                        <div className="relative pl-3.5">
                          {!isLastTopItem && (
                            <span
                              className="pointer-events-none absolute bottom-0 left-1.5 top-0 w-px bg-border"
                              aria-hidden="true"
                            />
                          )}
                          {branch.workers.map((worker, wIdx) => (
                            <SwarmTreeWorkerRow
                              key={worker.name}
                              worker={worker}
                              isLast={wIdx === branch.workers.length - 1}
                              hasWaterfall={hasWaterfall}
                              selectedAgent={selectedAgent}
                              dimmed={
                                (selectedBranchId !== null && !isSelectedBranch) ||
                                (selectedAgent !== null && selectedAgent !== worker.name)
                              }
                              onSelectAgent={onSelectAgent}
                            />
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}

                {/* Flat ad-hoc swarm workers (no plan.json / workstreams) */}
                {tree.directWorkers.map((worker, idx) => (
                  <SwarmTreeWorkerRow
                    key={worker.name}
                    worker={worker}
                    isLast={idx === tree.directWorkers.length - 1 && !hasArchiveBranch}
                    hasWaterfall={hasWaterfall}
                    selectedAgent={selectedAgent}
                    dimmed={selectedAgent !== null && selectedAgent !== worker.name}
                    onSelectAgent={onSelectAgent}
                  />
                ))}

                {/* Optional Archive branch for older unplanned killed workers while live */}
                {hasArchiveBranch && (
                  <div>
                    <div className="flex items-stretch">
                      <TreeConnector isLast />
                      <button
                        type="button"
                        aria-expanded={archiveExpanded}
                        onClick={onToggleArchiveExpanded}
                        className="flex min-h-6 min-w-0 flex-1 items-center gap-1 rounded px-1.5 text-left text-[10.5px] font-medium text-muted-foreground transition-colors hover:bg-accent/55 hover:text-foreground"
                      >
                        <span>{archiveExpanded ? "▾" : "▸"}</span>
                        <span>Archive (+{tree.archivedWorkers.length})</span>
                      </button>
                    </div>
                    {archiveExpanded && (
                      <div className="pl-3.5">
                        {tree.archivedWorkers.map((worker, idx) => (
                          <SwarmTreeWorkerRow
                            key={worker.name}
                            worker={worker}
                            isLast={idx === tree.archivedWorkers.length - 1}
                            hasWaterfall={hasWaterfall}
                            selectedAgent={selectedAgent}
                            dimmed={selectedAgent !== null && selectedAgent !== worker.name}
                            onSelectAgent={onSelectAgent}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Keep live errors visible even if the user collapses the tree */}
          {!treeExpanded && erroredMembers.length > 0 && (
            <div
              role="alert"
              className="mx-2.5 mb-2 rounded border border-destructive/35 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
            >
              {erroredMembers.map((member) => (
                <div key={member.name} className="truncate">
                  <span className="font-medium">@{member.name}</span> · {member.lastError}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function SwarmBoardTab({ threadId }: ExperimentalThreadTabProps) {
  const isVisible = experimental_useTabVisible();
  const rpc = useRpc<typeof swarmRpcContract>();
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
  const [selectedWorkstreamId, setSelectedWorkstreamId] = useState<string | null>(null);
  const [boardMode, setBoardMode] = useState<"tasks" | "feed">("tasks");
  const [ticketFilter, setTicketFilter] = useState<"all" | "active" | "done">("all");
  const [activeView, setActiveView] = useState<"board" | "timeline">("board");
  const [newestFirst, setNewestFirst] = useState(false);
  const [treeExpanded, setTreeExpanded] = useState(true);
  const [showBranchGoals, setShowBranchGoals] = useState(false);
  const [archiveExpanded, setArchiveExpanded] = useState(false);
  const [expandAllSignal, setExpandAllSignal] = useState<ExpandAllSignal>({ epoch: 0, expanded: false });
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);

  const [data, setData] = useState<SwarmBoardSnapshot | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isFetching, setIsFetching] = useState(false);
  const [error, setError] = useState<Error | null>(null);

  const [screenshotVersion, setScreenshotVersion] = useState(0);
  const [manualRefreshEpoch, setManualRefreshEpoch] = useState(0);
  const screenshotCacheRef = useRef(new Map<string, SwarmScreenshotData>());
  const screenshotInFlightRef = useRef(new Set<string>());
  const screenshotQueueRef = useRef<Array<{ tid: string; screenshotId: string }>>([]);
  const screenshotQueuedKeysRef = useRef(new Set<string>());

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const sigRef = useRef("null");
  const isLiveRef = useRef(true);
  const inFlightThreadRef = useRef<string | null>(null);
  const reqSeqRef = useRef(0);
  const threadRef = useRef(threadId);
  threadRef.current = threadId;

  const fetchBoard = useCallback(
    async (opts?: { manual?: boolean }) => {
      const tid = threadRef.current;
      if (!tid || inFlightThreadRef.current === tid) return;
      inFlightThreadRef.current = tid;
      const seq = ++reqSeqRef.current;
      if (opts?.manual) {
        setIsFetching(true);
        // Clear cached failed screenshot lookups on manual refresh so newly flushed files retry.
        const prefix = `${tid}:`;
        let clearedFailed = false;
        for (const [key, entry] of screenshotCacheRef.current) {
          if (key.startsWith(prefix) && !entry.found) {
            screenshotCacheRef.current.delete(key);
            clearedFailed = true;
          }
        }
        if (clearedFailed) {
          setScreenshotVersion((value) => value + 1);
          setManualRefreshEpoch((value) => value + 1);
        }
      }
      try {
        const snap = await withTimeout(
          rpc.call("getSwarmBoard", { threadId: tid }),
          BOARD_RPC_TIMEOUT_MS,
          "Swarm board request timed out",
        );
        if (threadRef.current !== tid || reqSeqRef.current !== seq) return;
        isLiveRef.current = isSwarmLive(snap);
        const nextSig = swarmSnapshotSignature(snap);
        if (nextSig !== sigRef.current || opts?.manual) {
          sigRef.current = nextSig;
          setData(snap);
        }
        setError(null);
      } catch (err) {
        if (threadRef.current !== tid || reqSeqRef.current !== seq) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      } finally {
        if (inFlightThreadRef.current === tid && reqSeqRef.current === seq) {
          inFlightThreadRef.current = null;
        }
        if (threadRef.current === tid && reqSeqRef.current === seq) {
          setIsLoading(false);
          if (opts?.manual) setIsFetching(false);
        }
      }
    },
    [rpc],
  );

  const pumpScreenshotQueue = useCallback(() => {
    while (
      screenshotInFlightRef.current.size < MAX_CONCURRENT_SCREENSHOT_LOADS &&
      screenshotQueueRef.current.length > 0
    ) {
      const next = screenshotQueueRef.current.shift()!;
      const cacheKey = `${next.tid}:${next.screenshotId}`;
      screenshotQueuedKeysRef.current.delete(cacheKey);
      if (
        screenshotCacheRef.current.has(cacheKey) ||
        screenshotInFlightRef.current.has(cacheKey) ||
        threadRef.current !== next.tid
      ) {
        continue;
      }
      screenshotInFlightRef.current.add(cacheKey);
      if (mountedRef.current) setScreenshotVersion((value) => value + 1);
      void withTimeout(
        rpc.call("getSwarmScreenshot", { threadId: next.tid, screenshotId: next.screenshotId }),
        BOARD_RPC_TIMEOUT_MS,
        "Screenshot request timed out",
      )
        .then((result) => {
          if (screenshotCacheRef.current.size >= MAX_SCREENSHOT_CACHE_ENTRIES) {
            const oldestKey = screenshotCacheRef.current.keys().next().value;
            if (oldestKey !== undefined) screenshotCacheRef.current.delete(oldestKey);
          }
          screenshotCacheRef.current.set(cacheKey, result);
        })
        .catch((err: unknown) => {
          screenshotCacheRef.current.set(cacheKey, {
            found: false,
            dataUrl: null,
            error: err instanceof Error ? err.message : "Failed to load screenshot",
          });
        })
        .finally(() => {
          screenshotInFlightRef.current.delete(cacheKey);
          if (mountedRef.current) setScreenshotVersion((value) => value + 1);
          pumpScreenshotQueue();
        });
    }
  }, [rpc]);

  const loadScreenshot = useCallback(
    (tid: string, screenshotId: string, priority = false) => {
      const cacheKey = `${tid}:${screenshotId}`;
      if (
        screenshotCacheRef.current.has(cacheKey) ||
        screenshotInFlightRef.current.has(cacheKey) ||
        screenshotQueuedKeysRef.current.has(cacheKey)
      ) {
        return;
      }
      screenshotQueuedKeysRef.current.add(cacheKey);
      if (priority) {
        screenshotQueueRef.current.unshift({ tid, screenshotId });
      } else {
        screenshotQueueRef.current.push({ tid, screenshotId });
      }
      pumpScreenshotQueue();
    },
    [pumpScreenshotQueue],
  );

  useEffect(() => {
    reqSeqRef.current += 1;
    screenshotQueueRef.current = [];
    screenshotQueuedKeysRef.current.clear();
    setSelectedAgent(null);
    setSelectedWorkstreamId(null);
    setBoardMode("tasks");
    setTicketFilter("all");
    setActiveView("board");
    setTreeExpanded(true);
    setShowBranchGoals(false);
    setArchiveExpanded(false);
    setExpandAllSignal({ epoch: 0, expanded: false });
    setLightboxIndex(null);
    setData(null);
    setIsLoading(true);
    setIsFetching(false);
    setError(null);
    sigRef.current = "null";
    inFlightThreadRef.current = null;
  }, [threadId]);

  // Adaptive non-overlapping poll loop (1.5s while active, 4s while idle), paused when hidden.
  useEffect(() => {
    if (!isVisible) return;
    let disposed = false;
    let timerId: number | null = null;

    const scheduleNext = () => {
      if (disposed) return;
      const delay = isLiveRef.current ? LIVE_POLL_MS : IDLE_POLL_MS;
      timerId = window.setTimeout(async () => {
        if (disposed) return;
        if (typeof document === "undefined" || !document.hidden) {
          await fetchBoard();
        }
        scheduleNext();
      }, delay);
    };

    void fetchBoard().then(() => scheduleNext());

    const onResume = () => {
      if (disposed) return;
      if (typeof document === "undefined" || !document.hidden) {
        void fetchBoard();
      }
    };
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);

    return () => {
      disposed = true;
      if (timerId !== null) window.clearTimeout(timerId);
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [fetchBoard, isVisible, threadId]);

  const screenshots = data?.screenshots ?? [];

  useEffect(() => {
    if (screenshots.length === 0) {
      if (activeView === "timeline") setActiveView("board");
      if (lightboxIndex !== null) setLightboxIndex(null);
      return;
    }
    if (lightboxIndex !== null && lightboxIndex >= screenshots.length) {
      setLightboxIndex(screenshots.length - 1);
    }
  }, [activeView, lightboxIndex, screenshots.length]);

  useEffect(() => {
    if (!isVisible || activeView !== "timeline" || screenshots.length === 0) return;
    for (const shot of screenshots) {
      loadScreenshot(threadId, shot.id);
    }
  }, [activeView, isVisible, loadScreenshot, manualRefreshEpoch, screenshots, threadId]);

  useEffect(() => {
    if (lightboxIndex === null) return;
    const shot = screenshots[lightboxIndex];
    if (shot) loadScreenshot(threadId, shot.id, true);
  }, [lightboxIndex, loadScreenshot, screenshots, threadId]);

  const membersByName = useMemo(
    () => new Map((data?.members ?? []).map((member) => [member.name, member])),
    [data?.members],
  );

  const allTickets = useMemo(
    () => buildBoardTickets(data?.messages ?? [], data?.members ?? []),
    [data?.messages, data?.members],
  );

  const knownNames = useMemo(() => {
    const names = new Set<string>();
    for (const member of data?.members ?? []) names.add(member.name);
    for (const msg of data?.messages ?? []) names.add(msg.agent);
    return [...names];
  }, [data?.members, data?.messages]);

  const treeModel = useMemo(
    () =>
      buildSwarmTreeModel({
        members: data?.members ?? [],
        messages: data?.messages ?? [],
        tickets: allTickets,
        plan: data?.plan ?? null,
        workstreams: data?.workstreams ?? [],
      }),
    [allTickets, data?.members, data?.messages, data?.plan, data?.workstreams],
  );

  const activeFilterGroup = useMemo(
    () => (selectedWorkstreamId ? treeModel.branches.find((b) => b.id === selectedWorkstreamId) ?? null : null),
    [selectedWorkstreamId, treeModel.branches],
  );

  const activeGroupMentionPatterns = useMemo(
    () =>
      activeFilterGroup
        ? collectTreeWorkerNames(activeFilterGroup.workers).map((name) => swarmMentionPattern(name))
        : [],
    [activeFilterGroup],
  );

  const handleToggleBranch = useCallback(
    (branch: SwarmTreeBranch) => {
      setSelectedWorkstreamId((prev) => {
        if (prev === branch.id) return null;
        if (selectedAgent && !branch.agentSetLower.has(selectedAgent.toLowerCase())) {
          setSelectedAgent(null);
        }
        return branch.id;
      });
    },
    [selectedAgent],
  );

  const handleSelectAgent = useCallback(
    (agent: string | null) => {
      setSelectedAgent(agent);
      if (agent && activeFilterGroup && !activeFilterGroup.agentSetLower.has(agent.toLowerCase())) {
        setSelectedWorkstreamId(null);
      }
    },
    [activeFilterGroup],
  );

  const headerSummary = useMemo(
    () =>
      formatSwarmHeaderSummary({
        members: data?.members ?? [],
        tickets: allTickets,
        totalMessages: data?.totalMessages ?? 0,
        screenshotCount: screenshots.length,
      }),
    [allTickets, data?.members, data?.totalMessages, screenshots.length],
  );

  const erroredMembers = useMemo(
    () => (data?.members ?? []).filter((member) => !member.killed && Boolean(member.lastError)),
    [data?.members],
  );

  const visibleFeedMessages = useMemo(() => {
    const base = data?.messages ?? [];
    const byGroup = activeFilterGroup
      ? base.filter(
          (msg) =>
            activeFilterGroup.agentSetLower.has(msg.agent.toLowerCase()) ||
            activeGroupMentionPatterns.some((re) => re.test(msg.text)),
        )
      : base;
    const mention = selectedAgent ? swarmMentionPattern(selectedAgent) : null;
    const filtered = selectedAgent
      ? byGroup.filter((msg) => msg.agent === selectedAgent || (mention !== null && mention.test(msg.text)))
      : byGroup;
    return [...filtered].sort((a, b) => (newestFirst ? b.seq - a.seq : a.seq - b.seq));
  }, [activeFilterGroup, activeGroupMentionPatterns, data?.messages, newestFirst, selectedAgent]);

  const progress = useMemo(
    () => computeSwarmProgress(allTickets, membersByName),
    [allTickets, membersByName],
  );

  const workstreamFilteredTickets = useMemo(() => {
    if (!activeFilterGroup) return allTickets;
    return allTickets.filter((ticket) => {
      if (ticket.targetAgent && activeFilterGroup.agentSetLower.has(ticket.targetAgent.toLowerCase())) {
        return true;
      }
      if (!ticket.task) {
        return ticket.replies.some(
          (reply) =>
            activeFilterGroup.agentSetLower.has(reply.agent.toLowerCase()) ||
            activeGroupMentionPatterns.some((re) => re.test(reply.text)),
        );
      }
      return ticket.replies.some((reply) => activeFilterGroup.agentSetLower.has(reply.agent.toLowerCase()));
    });
  }, [activeFilterGroup, activeGroupMentionPatterns, allTickets]);

  const agentFilteredTickets = useMemo(() => {
    const mention = selectedAgent ? swarmMentionPattern(selectedAgent) : null;
    const filtered = selectedAgent
      ? workstreamFilteredTickets.filter((ticket) => {
          if (ticket.targetAgent === selectedAgent) return true;
          if (
            ticket.task &&
            (ticket.task.agent === selectedAgent || (mention !== null && mention.test(ticket.task.text)))
          ) {
            return true;
          }
          return ticket.replies.some(
            (reply) => reply.agent === selectedAgent || (mention !== null && mention.test(reply.text)),
          );
        })
      : workstreamFilteredTickets;
    return filtered.map((ticket) => ({
      ticket,
      status: classifyBoardTicketStatus(ticket, membersByName),
    }));
  }, [membersByName, selectedAgent, workstreamFilteredTickets]);

  const ticketCounts = useMemo(() => {
    let active = 0;
    let done = 0;
    for (const item of agentFilteredTickets) {
      if (item.status === "active") active += 1;
      else if (item.status === "done") done += 1;
    }
    return { all: agentFilteredTickets.length, active, done };
  }, [agentFilteredTickets]);

  const visibleTickets = useMemo(() => {
    const byStatus =
      ticketFilter === "all"
        ? agentFilteredTickets
        : agentFilteredTickets.filter((item) => item.status === ticketFilter);
    return newestFirst ? [...byStatus].reverse() : byStatus;
  }, [agentFilteredTickets, ticketFilter, newestFirst]);

  const showFeedDateDividers = useMemo(
    () => hasMultipleDates(visibleFeedMessages.map((m) => m.time)),
    [visibleFeedMessages],
  );

  const showTicketDateDividers = useMemo(
    () => hasMultipleDates(visibleTickets.map(({ ticket }) => (ticket.task ?? ticket.replies[0])?.time ?? null)),
    [visibleTickets],
  );

  if (isLoading && !data) {
    return (
      <div className="flex h-full items-center justify-center p-6 text-xs text-muted-foreground">
        Loading swarm board...
      </div>
    );
  }

  if (error && !data) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <SwarmGlyph className="h-5 w-5 opacity-60" />
        <p className="font-medium text-foreground">Failed to load swarm board</p>
        <p className="max-w-xs text-destructive">{error.message}</p>
        <button
          type="button"
          onClick={() => void fetchBoard({ manual: true })}
          className="rounded border border-border bg-card px-2.5 py-1 text-[11px] text-foreground hover:bg-accent"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!data || !data.exists) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-xs text-muted-foreground">
        <SwarmGlyph className="h-5 w-5 opacity-60" />
        <p className="font-medium text-foreground">No active swarm on this thread</p>
        <p className="max-w-xs">
          Start a swarm with <code className="rounded bg-muted px-1 py-0.5 text-[11px]">/swarm</code> to inspect its live roster, ticketized board, and screenshots here.
        </p>
      </div>
    );
  }

  const live = isSwarmLive(data);
  const lightboxShot = lightboxIndex !== null ? screenshots[lightboxIndex] ?? null : null;
  const lightboxLoaded =
    lightboxShot !== null ? screenshotCacheRef.current.get(`${threadId}:${lightboxShot.id}`) : undefined;
  void screenshotVersion;

  let lastDateKey: string | null = null;

  return (
    <div className="flex h-full flex-col bg-background text-foreground">
      {/* Slim Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <SwarmGlyph className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <h2 className="truncate text-xs font-semibold text-foreground">
              {data.title ?? "Swarm Board"}
            </h2>
          </div>
          <div className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {headerSummary}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1">
          {screenshots.length > 0 && (
            <div className="inline-flex rounded border border-border bg-card p-0.5 text-[11px]">
              <button
                type="button"
                aria-pressed={activeView === "board"}
                onClick={() => setActiveView("board")}
                className={`rounded px-2 py-0.5 transition-colors ${
                  activeView === "board"
                    ? "bg-accent font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Board
              </button>
              <button
                type="button"
                aria-pressed={activeView === "timeline"}
                onClick={() => setActiveView("timeline")}
                className={`rounded px-2 py-0.5 transition-colors ${
                  activeView === "timeline"
                    ? "bg-accent font-medium text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Timeline ({screenshots.length})
              </button>
            </div>
          )}
          <button
            type="button"
            onClick={() => void fetchBoard({ manual: true })}
            disabled={isFetching}
            className="inline-flex items-center gap-1.5 rounded border border-border bg-card px-2 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            title={live ? "Auto-updating while live (click to refresh now)" : "Refresh swarm board"}
          >
            {live && <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" aria-hidden="true" />}
            <RefreshGlyph className={`h-3 w-3 ${isFetching ? "animate-spin" : ""}`} />
            <span>{live ? "Live" : "Refresh"}</span>
          </button>
        </div>
      </div>

      {/* Scrollable body */}
      <div className="flex-1 space-y-2.5 overflow-y-auto p-3">
        {/* Unified Goal, Progress, Plan Hierarchy, Workers, and Inline Wave Timing Tree */}
        <SwarmTreeOverview
          tree={treeModel}
          goalTitle={data.plan?.goalTitle ?? null}
          goalLine={data.plan?.goalLine ?? null}
          headline={data.headline}
          progress={progress}
          treeExpanded={treeExpanded}
          onToggleTreeExpanded={() => setTreeExpanded((prev) => !prev)}
          showBranchGoals={showBranchGoals}
          onToggleBranchGoals={() => setShowBranchGoals((prev) => !prev)}
          archiveExpanded={archiveExpanded}
          onToggleArchiveExpanded={() => setArchiveExpanded((prev) => !prev)}
          selectedBranchId={activeFilterGroup?.id ?? null}
          selectedAgent={selectedAgent}
          onToggleBranch={handleToggleBranch}
          onSelectAgent={handleSelectAgent}
          erroredMembers={erroredMembers}
        />

        {/* Active View: Board or Screenshot Timeline */}
        {activeView === "timeline" && screenshots.length > 0 ? (
          <section className="space-y-2">
            <div className="flex items-center justify-between text-[11px] font-medium text-muted-foreground">
              <span>Screenshot Timeline</span>
              <span className="text-[10px]">{screenshots.length} captured</span>
            </div>
            <div className="space-y-2">
              {screenshots.map((shot, idx) => {
                const cacheKey = `${threadId}:${shot.id}`;
                return (
                  <SwarmScreenshotCard
                    key={shot.id}
                    shot={shot}
                    loaded={screenshotCacheRef.current.get(cacheKey)}
                    loading={screenshotInFlightRef.current.has(cacheKey)}
                    onOpenLightbox={() => setLightboxIndex(idx)}
                  />
                );
              })}
            </div>
          </section>
        ) : (
          <section className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] font-medium text-muted-foreground">
              <div className="flex flex-wrap items-center gap-1.5">
                <div className="inline-flex rounded border border-border bg-card p-0.5 text-[10px] font-normal">
                  <button
                    type="button"
                    aria-pressed={boardMode === "tasks"}
                    onClick={() => setBoardMode("tasks")}
                    className={`rounded px-1.5 py-0.5 transition-colors ${
                      boardMode === "tasks"
                        ? "bg-accent font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Tasks ({ticketCounts.all})
                  </button>
                  <button
                    type="button"
                    aria-pressed={boardMode === "feed"}
                    onClick={() => setBoardMode("feed")}
                    className={`rounded px-1.5 py-0.5 transition-colors ${
                      boardMode === "feed"
                        ? "bg-accent font-medium text-foreground"
                        : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    Feed ({visibleFeedMessages.length})
                  </button>
                </div>
                {activeFilterGroup && (
                  <button
                    type="button"
                    onClick={() => setSelectedWorkstreamId(null)}
                    className="inline-flex max-w-[180px] items-center gap-1 rounded-full border border-border bg-accent px-1.5 py-0.5 text-[10px] font-normal text-foreground hover:bg-muted"
                    title="Clear workstream filter"
                  >
                    <span className="truncate">{activeFilterGroup.title}</span>
                    <span aria-hidden="true">×</span>
                  </button>
                )}
                {selectedAgent && (
                  <button
                    type="button"
                    onClick={() => setSelectedAgent(null)}
                    className="inline-flex items-center gap-1 rounded-full border border-border bg-accent px-1.5 py-0.5 text-[10px] font-normal text-foreground hover:bg-muted"
                    title="Clear agent filter"
                  >
                    <span>@{selectedAgent}</span>
                    <span aria-hidden="true">×</span>
                  </button>
                )}
                {data.truncated && (
                  <span className="text-[10px] font-normal">
                    (latest {data.messages.length}/{data.totalMessages})
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {boardMode === "tasks" && (
                  <div className="inline-flex rounded border border-border bg-card p-0.5 text-[10px] font-normal">
                    {(
                      [
                        ["all", `All (${ticketCounts.all})`],
                        ["active", `Active (${ticketCounts.active})`],
                        ["done", `Done (${ticketCounts.done})`],
                      ] as const
                    ).map(([filterKey, label]) => (
                      <button
                        key={filterKey}
                        type="button"
                        aria-pressed={ticketFilter === filterKey}
                        onClick={() => setTicketFilter(filterKey)}
                        className={`rounded px-1.5 py-0.5 transition-colors ${
                          ticketFilter === filterKey
                            ? "bg-accent font-medium text-foreground"
                            : "text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                )}
                <button
                  type="button"
                  onClick={() =>
                    setExpandAllSignal((prev) => ({ epoch: prev.epoch + 1, expanded: !prev.expanded }))
                  }
                  className="rounded px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  title={expandAllSignal.expanded ? "Collapse all posts" : "Expand all posts"}
                >
                  {expandAllSignal.expanded ? "Collapse all" : "Expand all"}
                </button>
                <button
                  type="button"
                  onClick={() => setNewestFirst((prev) => !prev)}
                  className="rounded px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  title={newestFirst ? "Sorted newest first (click for oldest first)" : "Sorted oldest first (click for newest first)"}
                >
                  {newestFirst ? "Newest ↓" : "Oldest ↑"}
                </button>
              </div>
            </div>

            {boardMode === "feed" ? (
              visibleFeedMessages.length === 0 ? (
                <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                  {selectedAgent
                    ? `No posts involving @${selectedAgent} yet.`
                    : activeFilterGroup
                      ? `No posts in ${activeFilterGroup.title} yet.`
                      : "No board posts yet."}
                </div>
              ) : (
                <div className="space-y-1.5">
                  {visibleFeedMessages.map((msg, idx) => {
                    const dateKey = extractMessageDateKey(msg.time);
                    const showDivider = showFeedDateDividers && dateKey !== null && dateKey !== lastDateKey;
                    if (dateKey !== null) lastDateKey = dateKey;
                    return (
                      <div key={`${msg.seq}-${msg.agent}-${idx}`} className="space-y-1.5">
                        {showDivider && (
                          <div className="flex items-center gap-2 py-0.5 text-[10px] text-muted-foreground">
                            <span className="h-px flex-1 bg-border/70" />
                            <span>{formatDateDividerLabel(dateKey)}</span>
                            <span className="h-px flex-1 bg-border/70" />
                          </div>
                        )}
                        <SwarmFeedMessageCard
                          msg={msg}
                          knownNames={knownNames}
                          selectedAgent={selectedAgent}
                          onSelectAgent={handleSelectAgent}
                          expandAllSignal={expandAllSignal}
                        />
                      </div>
                    );
                  })}
                </div>
              )
            ) : visibleTickets.length === 0 ? (
              <div className="rounded-md border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                {selectedAgent
                  ? `No tickets involving @${selectedAgent} yet.`
                  : activeFilterGroup
                    ? `No tickets in ${activeFilterGroup.title}.`
                    : ticketFilter !== "all"
                      ? `No ${ticketFilter} tickets.`
                      : "No board posts yet."}
              </div>
            ) : (
              <div className="space-y-2">
                {visibleTickets.map(({ ticket, status }, idx) => {
                  const leadMsg = ticket.task ?? ticket.replies[0] ?? null;
                  const dateKey = leadMsg ? extractMessageDateKey(leadMsg.time) : null;
                  const showDivider = showTicketDateDividers && dateKey !== null && dateKey !== lastDateKey;
                  if (dateKey !== null) lastDateKey = dateKey;
                  return (
                    <div key={`${ticket.id}-${idx}`} className="space-y-2">
                      {showDivider && (
                        <div className="flex items-center gap-2 py-0.5 text-[10px] text-muted-foreground">
                          <span className="h-px flex-1 bg-border/70" />
                          <span>{formatDateDividerLabel(dateKey)}</span>
                          <span className="h-px flex-1 bg-border/70" />
                        </div>
                      )}
                      <SwarmBoardTicketCard
                        ticket={ticket}
                        status={status}
                        membersByName={membersByName}
                        knownNames={knownNames}
                        selectedAgent={selectedAgent}
                        onSelectAgent={handleSelectAgent}
                        expandAllSignal={expandAllSignal}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>

      {lightboxShot && (
        <ImageLightbox
          isOpen
          onClose={() => setLightboxIndex(null)}
          imageSrc={lightboxLoaded?.found ? lightboxLoaded.dataUrl : null}
          imageAlt={lightboxShot.caption ?? `${lightboxShot.fileName} by ${lightboxShot.agent}`}
          title={
            lightboxLoaded && !lightboxLoaded.found
              ? `@${lightboxShot.agent} · Unavailable (${lightboxLoaded.error ?? "Screenshot unavailable"})`
              : lightboxShot.caption
                ? `@${lightboxShot.agent} · ${lightboxShot.caption}`
                : `@${lightboxShot.agent} · ${lightboxShot.fileName}`
          }
          hasMultipleImages={screenshots.length > 1}
          previousDisabled={lightboxIndex === null || lightboxIndex <= 0}
          nextDisabled={lightboxIndex === null || lightboxIndex >= screenshots.length - 1}
          navigationStatus={
            lightboxIndex !== null ? `${lightboxIndex + 1} of ${screenshots.length}` : undefined
          }
          onPrevious={() => setLightboxIndex((idx) => (idx !== null && idx > 0 ? idx - 1 : idx))}
          onNext={() =>
            setLightboxIndex((idx) =>
              idx !== null && idx < screenshots.length - 1 ? idx + 1 : idx,
            )
          }
        />
      )}
    </div>
  );
}

function useSwarmContextSegmentVisible({ threadId }: ExperimentalThreadContextSegmentInput): boolean {
  const query = experimental_useRpcQuery({
    contract: swarmRpcContract,
    method: "getSwarmBoard",
    input: { threadId },
  });
  const exists = Boolean(query.data?.exists);
  useEffect(() => {
    if (query.data !== undefined && !exists) {
      swarmAutoOpenController.recordAbsent(threadId);
    }
  }, [exists, query.data, threadId]);
  return exists;
}

function SwarmContextSummary({ threadId }: ExperimentalThreadContextSegmentProps) {
  const { values } = useSettings();
  const panel = experimental_useAppPanel();
  const query = experimental_useRpcQuery({
    contract: swarmRpcContract,
    method: "getSwarmBoard",
    input: { threadId },
  });

  const data = query.data;
  const exists = Boolean(data?.exists);
  const swarmId = data?.swarmId ?? data?.providerThreadId ?? null;
  const createdAt = data?.createdAt ?? null;
  const autoOpenEnabled = values?.autoOpenSwarmBoard !== false;

  // Auto-open the closable Swarm tab once when a new swarm starts on this thread.
  useEffect(() => {
    if (!data || !exists) return;
    swarmAutoOpenController.observeAndAutoOpen(
      { threadId, exists, swarmId, createdAt, autoOpenEnabled },
      () => panel.openTab(SWARM_TAB_TARGET),
    );
  }, [autoOpenEnabled, createdAt, data, exists, panel, swarmId, threadId]);

  const summaryText = useMemo(() => {
    if (!data?.exists) return null;
    const tickets = buildBoardTickets(data.messages, data.members);
    return formatSwarmHeaderSummary({
      members: data.members,
      tickets,
      totalMessages: data.totalMessages,
      screenshotCount: data.screenshots.length,
    });
  }, [data]);

  if (!data?.exists || !summaryText) return null;

  const live = isSwarmLive(data);

  return (
    <button
      type="button"
      onClick={() => toggleSwarmTabForThread(threadId, panel)}
      className="inline-flex min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      title={data.title ? `Toggle Swarm board: ${data.title}` : "Toggle Swarm board"}
    >
      {live && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500 animate-pulse" aria-hidden="true" />}
      <SwarmGlyph className="h-3.5 w-3.5 shrink-0" />
      <span className="truncate font-medium text-foreground">
        {data.title ?? "Swarm"}
      </span>
      <span className="shrink-0 text-muted-foreground">
        · {summaryText}
      </span>
    </button>
  );
}

function CloseGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

function formatOpenThreads(count: number): string {
  return `${count} open ${count === 1 ? "thread" : "threads"}`;
}

function useBuiltinProviderCoexistence() {
  const query = experimental_useRpcQuery({
    contract: builtinProviderRpcContract,
    method: "getBuiltinProviderStatus",
    input: {},
  });
  const setEnabledMutation = experimental_useRpcMutation({
    contract: builtinProviderRpcContract,
    method: "setBuiltinProviderEnabled",
  });
  const dismissMutation = experimental_useRpcMutation({
    contract: builtinProviderRpcContract,
    method: "dismissBuiltinProviderNotice",
    optimistic(_input, cache) {
      cache.update("getBuiltinProviderStatus", {}, (current) =>
        current.kind === "present" ? { ...current, dismissed: true } : current,
      );
    },
  });
  const [toggling, setToggling] = useState(false);
  const providerRoster = experimental_useProviders();
  const builtinInRoster =
    providerRoster.status === "ready"
      ? providerRoster.providers.some((provider) => provider.id === BUILTIN_ANTIGRAVITY_PROVIDER_ID)
      : null;

  const refetchRef = useRef(query.refetch);
  refetchRef.current = query.refetch;
  const previousRosterPresenceRef = useRef<boolean | null>(null);

  useEffect(() => {
    if (builtinInRoster === null) return;
    if (
      previousRosterPresenceRef.current !== null &&
      previousRosterPresenceRef.current !== builtinInRoster
    ) {
      void refetchRef.current();
    }
    previousRosterPresenceRef.current = builtinInRoster;
  }, [builtinInRoster]);

  const isToggling = toggling || setEnabledMutation.isPending;
  const isPending = isToggling || dismissMutation.isPending;
  const mutationError = setEnabledMutation.error ?? dismissMutation.error;

  async function setEnabled(enabled: boolean): Promise<void> {
    setEnabledMutation.reset();
    dismissMutation.reset();
    setToggling(true);
    try {
      await setEnabledMutation.mutate({ enabled });
      await refetchRef.current();
    } catch {
      // Surface through mutationError.
    } finally {
      setToggling(false);
    }
  }

  async function dismiss(): Promise<void> {
    setEnabledMutation.reset();
    dismissMutation.reset();
    try {
      await dismissMutation.mutate({});
    } catch {
      // Surface through mutationError.
    }
  }

  return {
    query,
    status: query.data,
    isPending,
    isToggling,
    isDismissing: dismissMutation.isPending,
    mutationError,
    setEnabled,
    dismiss,
  };
}

function BuiltinProviderNoticeOverlay() {
  const { status, isPending, isToggling, mutationError, setEnabled, dismiss } =
    useBuiltinProviderCoexistence();

  if (!shouldShowBuiltinProviderNotice(status)) return null;

  const mode = builtinProviderNoticeMode(status);
  const openCount = status.openThreadCount;

  let body: string;
  switch (mode) {
    case "clean-hide":
      body =
        "BB's built-in Antigravity and Antigravity Provider + are both enabled. You have no open threads on the built-in provider, so hiding it leaves one Antigravity option in your picker.";
      break;
    case "active-threads": {
      const count = openCount ?? 0;
      const subject = count === 1 ? "that thread keeps" : "those threads keep";
      const target = count === 1 ? "it" : "them";
      body = `You have ${formatOpenThreads(count)} on BB's built-in Antigravity. Both providers stay enabled so ${subject} working. Hiding the built-in provider pauses replies on ${target} until re-enabled.`;
      break;
    }
    case "unknown-threads":
      body =
        "BB's built-in Antigravity and Antigravity Provider + are both enabled. Hiding the built-in provider leaves one Antigravity option in your picker and pauses replies on any open built-in threads until re-enabled.";
      break;
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }

  return (
    <aside
      role="region"
      aria-label="Antigravity provider coexistence"
      style={{ width: 360, maxWidth: "calc(100vw - 2rem)" }}
      className="fixed bottom-4 right-4 z-40 rounded-lg border border-border bg-popover p-3.5 text-xs text-popover-foreground shadow-lg"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="font-semibold text-foreground">Two Antigravity providers are active</div>
        <button
          type="button"
          disabled={isPending}
          onClick={() => void dismiss()}
          aria-label="Keep both and dismiss"
          className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
        >
          <CloseGlyph className="h-3.5 w-3.5" />
        </button>
      </div>
      <p className="mt-1.5 leading-relaxed text-muted-foreground">{body}</p>
      {mutationError && (
        <div
          role="alert"
          className="mt-2 rounded border border-destructive/30 bg-destructive/15 px-2 py-1 text-[11px] text-destructive"
        >
          {mutationError.message}
        </div>
      )}
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {mode === "clean-hide" ? (
          <>
            <button
              type="button"
              disabled={isPending}
              onClick={() => void setEnabled(false)}
              className="rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {isToggling ? "Hiding..." : "Hide built-in Antigravity"}
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => void dismiss()}
              className="rounded-md border border-border bg-card px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              Keep both
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              disabled={isPending}
              onClick={() => void dismiss()}
              className="rounded-md bg-primary px-2.5 py-1 text-[11px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              Keep both for now
            </button>
            <button
              type="button"
              disabled={isPending}
              onClick={() => void setEnabled(false)}
              className="rounded-md border border-border bg-card px-2.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
            >
              {isToggling ? "Hiding..." : "Hide built-in anyway"}
            </button>
          </>
        )}
      </div>
      <p className="mt-2 text-[11px] text-muted-foreground">
        Change anytime in Settings -&gt; Installed plugins -&gt; Antigravity Provider + or Settings -&gt; Providers.
      </p>
    </aside>
  );
}

const AUTO_COMPACT_OVERRIDE_ENV = "AGY_CLI_AUTO_COMPACT_OVERRIDE";

interface AutoCompactMachineEnvOverride {
  readonly note: string | null;
}

function findAutoCompactMachineEnvOverride(
  variables: readonly { name: string; note: string | null }[] | undefined,
): AutoCompactMachineEnvOverride | null {
  if (!Array.isArray(variables)) return null;
  const entry = variables.find((item) => item.name === AUTO_COMPACT_OVERRIDE_ENV);
  if (!entry) return null;
  const trimmedNote = typeof entry.note === "string" ? entry.note.trim() : "";
  return { note: trimmedNote.length > 0 ? trimmedNote : null };
}

function AutoCompactEnvOverrideNotice() {
  const sdk = useSdk();
  const { values } = useSettings();
  const [override, setOverride] = useState<AutoCompactMachineEnvOverride | null>(null);

  useEffect(() => {
    let active = true;
    let requestSeq = 0;
    const load = async () => {
      const seq = ++requestSeq;
      try {
        const list = await sdk.system?.machineEnvironment?.();
        if (!active || seq !== requestSeq) return;
        setOverride(findAutoCompactMachineEnvOverride(list?.variables));
      } catch {
        if (!active || seq !== requestSeq) return;
        setOverride(null);
      }
    };
    void load();
    const onFocus = () => {
      void load();
    };
    if (typeof window !== "undefined") {
      window.addEventListener("focus", onFocus);
    }
    return () => {
      active = false;
      if (typeof window !== "undefined") {
        window.removeEventListener("focus", onFocus);
      }
    };
  }, [sdk]);

  if (!override) return null;

  const rawSetting = typeof values?.autoCompactOverride === "string" ? values.autoCompactOverride.trim() : "";
  const shadowedPreset = rawSetting.length > 0 && rawSetting !== "default" ? rawSetting : null;

  const containerClass = shadowedPreset
    ? "space-y-1.5 rounded-md border border-amber-500/35 bg-amber-500/[0.06] p-3 text-xs text-foreground dark:border-amber-400/30 dark:bg-amber-400/[0.07]"
    : "space-y-1.5 rounded-md border border-border bg-card p-3 text-xs text-foreground";
  const badgeClass = shadowedPreset
    ? "rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300"
    : "rounded border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground";

  return (
    <div className={containerClass} role={shadowedPreset ? "status" : undefined}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground">
          <code className="rounded bg-muted px-1 py-0.5 text-[11px]">{AUTO_COMPACT_OVERRIDE_ENV}</code>{" "}
          is set in BB machine env
        </span>
        <span className={badgeClass}>
          {shadowedPreset ? `Overrides ${shadowedPreset}` : "Active"}
        </span>
      </div>
      <p className="leading-relaxed text-muted-foreground">
        {shadowedPreset
          ? `Your global BB machine env entry takes precedence over the ${shadowedPreset} dropdown selection. BB stores machine env values as secrets and does not expose the raw value here.`
          : "With Auto-compaction threshold on Default, threads inherit your global BB machine env entry. BB stores machine env values as secrets and does not expose the raw value here."}
      </p>
      {override.note && (
        <p className="text-[11px] text-foreground/85">
          Note: {override.note}
        </p>
      )}
      <p className="text-[11px] text-muted-foreground">
        {shadowedPreset
          ? "To let the dropdown take effect, remove it in BB's Machine Environment settings or run "
          : "To clear it, remove it in BB's Machine Environment settings or run "}
        <code className="rounded bg-muted px-1 py-0.5 text-[10px]">
          bb machine env unset {AUTO_COMPACT_OVERRIDE_ENV}
        </code>
        .
      </p>
    </div>
  );
}

function BuiltinProviderSettingsSection() {
  const { query, status, isPending, isToggling, mutationError, setEnabled } =
    useBuiltinProviderCoexistence();

  if (query.isLoading && !status) {
    return (
      <div className="rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">
        Checking built-in Antigravity provider status...
      </div>
    );
  }

  if (query.error && !status) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/15 p-3 text-xs text-destructive">
        <span>Could not load built-in Antigravity status: {query.error.message}</span>
        <button
          type="button"
          onClick={() => void query.refetch()}
          className="rounded border border-border bg-card px-2 py-1 text-[11px] text-foreground transition-colors hover:bg-accent"
        >
          Retry
        </button>
      </div>
    );
  }

  if (!status || status.kind === "absent") {
    return (
      <div className="rounded-md border border-border bg-card p-3 text-xs text-muted-foreground">
        BB&apos;s built-in Antigravity provider (<code className="rounded bg-muted px-1 py-0.5 text-[11px]">{BUILTIN_ANTIGRAVITY_PROVIDER_ID}</code>) is not registered on this server, so only Antigravity Provider + appears in the picker.
      </div>
    );
  }

  const nextEnabled = !status.enabled;
  const statusTone = status.enabled
    ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30"
    : "bg-muted text-muted-foreground border-border";

  let detailCopy: string;
  if (!status.enabled) {
    detailCopy =
      "Built-in Antigravity is hidden from the new-thread picker, leaving only Antigravity Provider +. Re-enable it anytime to reply to older built-in threads.";
  } else if (status.openThreadCount === 0) {
    detailCopy =
      "Both built-in Antigravity and Antigravity Provider + appear in the new-thread picker. You have no open built-in threads.";
  } else if (status.openThreadCount !== null) {
    detailCopy = `Disabling built-in Antigravity removes it from the new-thread picker and pauses replies on your ${formatOpenThreads(status.openThreadCount)} until you re-enable it.`;
  } else {
    detailCopy =
      "Disabling built-in Antigravity removes it from the new-thread picker and pauses replies on any open built-in threads until you re-enable it.";
  }

  return (
    <div className="space-y-2.5 rounded-md border border-border bg-card p-3 text-xs text-foreground">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">
            {status.displayName} (
            <code className="rounded bg-muted px-1 py-0.5 text-[11px]">{status.providerId}</code>)
          </span>
          <span className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${statusTone}`}>
            {status.enabled ? "Enabled" : "Disabled"}
          </span>
          {status.openThreadCount !== null && (
            <span className="text-[11px] text-muted-foreground">
              · {formatOpenThreads(status.openThreadCount)}
            </span>
          )}
        </div>
        <button
          type="button"
          disabled={isPending}
          onClick={() => void setEnabled(nextEnabled)}
          className="rounded-md border border-border bg-background px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-accent disabled:opacity-50"
        >
          {isToggling
            ? "Updating..."
            : status.enabled
              ? "Disable built-in"
              : "Re-enable built-in"}
        </button>
      </div>
      <p className="leading-relaxed text-muted-foreground">{detailCopy}</p>
      {mutationError && (
        <div
          role="alert"
          className="rounded border border-destructive/30 bg-destructive/15 px-2 py-1 text-[11px] text-destructive"
        >
          {mutationError.message}
        </div>
      )}
      <p className="text-[11px] text-muted-foreground">
        Controls the same built-in provider toggle as BB&apos;s Settings -&gt; Providers.
      </p>
    </div>
  );
}

const REPO_URL = "https://github.com/tymshe/bb-plugin-antigravity-plus";
const REPO_ISSUES_URL = `${REPO_URL}/issues`;
const PLUGIN_VERSION = packageJson.version;
const PLUGIN_RELEASED_AT = packageJson.releasedAt;
const REPO_RELEASE_URL = `${REPO_URL}/releases/tag/v${PLUGIN_VERSION}`;
const RELEASE_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function formatPluginReleaseDate(isoDate: unknown): string | null {
  if (typeof isoDate !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return `${RELEASE_MONTH_NAMES[month - 1]} ${day}, ${year}`;
}

function ProjectLinksSettingsSection() {
  const navigate = useBbNavigate();
  const releaseDateLabel = formatPluginReleaseDate(PLUGIN_RELEASED_AT);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-amber-500/30 bg-amber-500/[0.04] px-3 py-2.5 text-xs dark:border-amber-400/25 dark:bg-amber-400/[0.05]">
        <div className="min-w-0 space-y-0.5">
          <div className="text-foreground/90">
            Finding <strong className="font-bold text-foreground">Antigravity Provider +</strong> useful?
          </div>
          <p className="text-[11px] text-muted-foreground">
            A star on GitHub helps others find it, or let us know if something breaks.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            title={REPO_ISSUES_URL}
            onClick={() => navigate.openUrl(REPO_ISSUES_URL)}
            className="cursor-pointer rounded-md px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            Report issue
          </button>
          <button
            type="button"
            title={REPO_URL}
            onClick={() => navigate.openUrl(REPO_URL)}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-amber-500/35 bg-background px-2.5 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-amber-500/10 dark:border-amber-400/30 dark:hover:bg-amber-400/10"
          >
            <svg
              viewBox="0 0 16 16"
              width="12"
              height="12"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
              className="text-amber-500 dark:text-amber-400"
            >
              <path d="M8 1.6l1.95 3.95 4.36.63-3.16 3.08.75 4.34L8 11.55l-3.9 2.05.75-4.34L1.69 6.18l4.36-.63L8 1.6z" />
            </svg>
            <span>Star on GitHub</span>
          </button>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-1.5 px-0.5 text-[11px] tabular-nums text-muted-foreground/75">
        <button
          type="button"
          title={REPO_RELEASE_URL}
          onClick={() => navigate.openUrl(REPO_RELEASE_URL)}
          className="cursor-pointer transition-colors hover:text-foreground hover:underline"
        >
          Version {PLUGIN_VERSION}
          {releaseDateLabel ? ` · Released ${releaseDateLabel}` : ""}
        </button>
      </div>
    </div>
  );
}

function BackgroundDeniedContinueRow({ threadId }: ExperimentalThreadHeaderRowProps) {
  const sdk = useSdk();
  const [sending, setSending] = useState(false);
  const [dismissedTs, setDismissedTs] = useState<number | null>(null);
  const eligible = isAntigravityThreadEligible(threadId);
  const query = experimental_useRpcQuery({
    contract: swarmRpcContract,
    method: "getBackgroundDenied",
    input: { threadId },
    enabled: eligible,
  });

  const data = query.data;
  if (!eligible || !data?.pending || (data.ts !== null && dismissedTs === data.ts)) {
    return null;
  }

  const handleContinue = async () => {
    if (sending) return;
    setSending(true);
    try {
      await sdk.threads.send({
        threadId,
        mode: "auto",
        input: [{ type: "text", text: "Продолжай", mentions: [] }],
      });
      setDismissedTs(data.ts ?? Date.now());
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-amber-500/30 bg-amber-500/[0.08] px-3 py-1.5 text-xs dark:border-amber-400/25 dark:bg-amber-400/[0.08]">
      <div className="min-w-0 text-foreground/90">
        <span>Фоновый ход остановился без карточки подтверждения</span>
        {data.commandHead ? (
          <code className="ml-1.5 rounded bg-background/80 px-1 py-0.5 font-mono text-[11px] text-foreground">
            {data.commandHead}
          </code>
        ) : null}
        <span className="ml-1.5 text-muted-foreground">
          — нажмите «Продолжить», чтобы открыть карточку аппрува здесь.
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          disabled={sending}
          onClick={() => void handleContinue()}
          className="cursor-pointer rounded-md border border-amber-500/40 bg-amber-500/20 px-2.5 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-amber-500/30 disabled:opacity-50"
        >
          {sending ? "Отправка…" : "Продолжить"}
        </button>
        <button
          type="button"
          onClick={() => setDismissedTs(data.ts ?? Date.now())}
          className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          Скрыть
        </button>
      </div>
    </div>
  );
}

function AntigravityErrorStatusOverlay() {
  const sidebar = experimental_useSidebarThreads();

  useEffect(() => {
    if (sidebar.status !== "ready") return;
    errorRowStatusController.syncThreads(sidebar.threads);
    knownOtherProviderThreads.clear();
    for (const thread of sidebar.threads) {
      if (thread.providerId !== ANTIGRAVITY_PROVIDER_ID) {
        addBoundedSetEntry(knownOtherProviderThreads, thread.id, 512);
      }
    }
  }, [sidebar.status, sidebar.threads]);

  useEffect(() => () => errorRowStatusController.clear(), []);

  return null;
}

export default definePluginApp((app) => {
  app.contentScripts?.register({
    id: "error-status",
    mount({ signal, experimental_setThreadRowStatus }) {
      if (!experimental_setThreadRowStatus) return;
      const detach = errorRowStatusController.attachSetter(experimental_setThreadRowStatus);
      const onAbort = () => detach();
      signal.addEventListener("abort", onAbort, { once: true });
      return () => {
        signal.removeEventListener("abort", onAbort);
        detach();
      };
    },
  });

  app.slots.experimental_appOverlay?.({
    id: "error-status-sync",
    component: AntigravityErrorStatusOverlay,
  });

  app.slots.experimental_appOverlay?.({
    id: "builtin-provider-notice",
    component: BuiltinProviderNoticeOverlay,
  });

  app.slots.experimental_threadHeaderRow?.({
    id: "background-denied-continue",
    component: BackgroundDeniedContinueRow,
  });

  app.slots.settingsSection?.({
    id: "auto-compact-env-override",
    component: AutoCompactEnvOverrideNotice,
  });

  app.slots.settingsSection?.({
    id: "builtin-provider",
    title: "Built-in Antigravity coexistence",
    description:
      "Control whether BB's built-in Antigravity provider stays visible alongside Antigravity Provider +.",
    component: BuiltinProviderSettingsSection,
  });

  app.slots.settingsSection?.({
    id: "project-links",
    component: ProjectLinksSettingsSection,
  });

  app.slots.experimental_tab({
    id: "swarm",
    title: "Swarm",
    icon: "Users",
    tooltip: "Antigravity Swarm Board",
    layout: "flush",
    context: { kind: "thread" },
    availability: "action",
    params: null,
    useVisible: useSwarmTabVisible,
    component: SwarmBoardTab,
  });

  app.slots.experimental_threadContextSegment({
    id: "swarm",
    title: "Antigravity Swarm",
    group: "2_swarm",
    useVisible: useSwarmContextSegmentVisible,
    summary: SwarmContextSummary,
  });

  app.composer?.customize({
    id: "antigravity-swarm",
    scopes: ["thread"],
    plusMenu: [
      {
        id: "open-swarm-board",
        label: "Antigravity: Open Swarm Board",
        icon: "Users",
        description: "Inspect the live Antigravity /swarm roster, ticketized board, and screenshots",
        disabled: (composer) =>
          composer.scope.kind !== "thread" || !isAntigravityThreadEligible(composer.scope.threadId),
        run: ({ composer, panel }) => {
          if (composer.scope.kind === "thread" && isAntigravityThreadEligible(composer.scope.threadId)) {
            openSwarmTabForThread(composer.scope.threadId, panel);
          }
        },
      },
    ],
  });

  app.commands?.register({
    id: "toggle-swarm-board",
    title: "Antigravity: Toggle Swarm Board",
    isAvailable: ({ threadId }) => threadId !== null && isAntigravityThreadEligible(threadId),
    run: ({ threadId, panel }) => {
      if (threadId && isAntigravityThreadEligible(threadId)) toggleSwarmTabForThread(threadId, panel);
    },
  });
});
