import type { PluginRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const SWARM_SCREENSHOT_ID_PATTERN = /^\d+:\d+$/;

export const swarmMemberSchema = z
  .object({
    name: z.string(),
    role: z.string(),
    phase: z.string(),
    wakeMode: z.string().nullable(),
    model: z.string().nullable(),
    workspaceMode: z.string().nullable(),
    killed: z.boolean(),
    lastReadSeq: z.number().int().nullable(),
    activity: z.string().nullable(),
    activityKind: z.enum(["tool", "thinking"]).nullable(),
    steps: z.number().int().nonnegative().nullable(),
    turnEnded: z.boolean().nullable(),
    lastError: z.string().nullable(),
    lastActiveAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type SwarmMember = z.infer<typeof swarmMemberSchema>;

export const swarmMessageSchema = z
  .object({
    seq: z.number().int(),
    agent: z.string(),
    text: z.string(),
    time: z.string().nullable(),
    timeMs: z.number().int().nonnegative().nullable(),
    kind: z.string().nullable(),
    channel: z.string().nullable(),
  })
  .strict();

export type SwarmMessage = z.infer<typeof swarmMessageSchema>;

export const swarmScreenshotSchema = z
  .object({
    id: z.string().regex(SWARM_SCREENSHOT_ID_PATTERN),
    seq: z.number().int(),
    agent: z.string(),
    caption: z.string().nullable(),
    fileName: z.string(),
    time: z.string().nullable(),
  })
  .strict();

export type SwarmScreenshot = z.infer<typeof swarmScreenshotSchema>;

export const swarmScreenshotDataSchema = z
  .object({
    found: z.boolean(),
    dataUrl: z.string().nullable(),
    error: z.string().nullable(),
  })
  .strict();

export type SwarmScreenshotData = z.infer<typeof swarmScreenshotDataSchema>;

export function swarmMentionPattern(agent: string): RegExp {
  const escaped = agent.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  return new RegExp(String.raw`(?<![\p{L}\p{N}_@-])@${escaped}(?![\p{L}\p{N}_-])`, "u");
}

export const swarmPlanThreadSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    goal: z.string().nullable(),
    tasks: z.array(z.string()),
  })
  .strict();

export const swarmPlanSchema = z
  .object({
    goalTitle: z.string().nullable(),
    goalLine: z.string().nullable(),
    tasks: z.record(z.string(), z.string()),
    threads: z.array(swarmPlanThreadSchema),
  })
  .strict();

export type SwarmPlan = z.infer<typeof swarmPlanSchema>;

export const swarmWorkstreamSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    owners: z.array(z.string()),
    state: z.string(),
    note: z.string().nullable(),
  })
  .strict();

export type SwarmWorkstream = z.infer<typeof swarmWorkstreamSchema>;

export const swarmBoardSnapshotSchema = z
  .object({
    exists: z.boolean(),
    providerThreadId: z.string().nullable(),
    title: z.string().nullable(),
    swarmId: z.string().nullable(),
    createdAt: z.string().nullable(),
    headline: z.string().nullable(),
    plan: swarmPlanSchema.nullable(),
    workstreams: z.array(swarmWorkstreamSchema),
    members: z.array(swarmMemberSchema),
    messages: z.array(swarmMessageSchema),
    screenshots: z.array(swarmScreenshotSchema),
    totalMessages: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict();

export type SwarmBoardSnapshot = z.infer<typeof swarmBoardSnapshotSchema>;

export function emptySwarmBoardSnapshot(providerThreadId: string | null = null): SwarmBoardSnapshot {
  return {
    exists: false,
    providerThreadId,
    title: null,
    swarmId: null,
    createdAt: null,
    headline: null,
    plan: null,
    workstreams: [],
    members: [],
    messages: [],
    screenshots: [],
    totalMessages: 0,
    truncated: false,
  };
}

export const authStateStampSchema = z
  .object({
    stamp: z.string().min(1).nullable(),
  })
  .strict();

export type AuthStateStamp = z.infer<typeof authStateStampSchema>;

export const backgroundDeniedStateSchema = z
  .object({
    pending: z.boolean(),
    commandHead: z.string().nullable(),
    ts: z.number().int().nonnegative().nullable(),
  })
  .strict();

export type BackgroundDeniedState = z.infer<typeof backgroundDeniedStateSchema>;

export const swarmHostContract = {
  readSwarmBoard: {
    experimental_retryable: true,
    input: z
      .object({
        providerThreadId: z.string().min(1),
      })
      .strict(),
    output: swarmBoardSnapshotSchema,
  },
  readSwarmScreenshot: {
    experimental_retryable: true,
    input: z
      .object({
        providerThreadId: z.string().min(1),
        screenshotId: z.string().regex(SWARM_SCREENSHOT_ID_PATTERN),
      })
      .strict(),
    output: swarmScreenshotDataSchema,
  },
} as const satisfies PluginRpcContract;

export const hostContract = {
  ...swarmHostContract,
  readAuthStateStamp: {
    experimental_retryable: true,
    input: z.object({}).strict(),
    output: authStateStampSchema,
  },
  readBackgroundDenied: {
    experimental_retryable: true,
    input: z
      .object({
        threadId: z.string().min(1),
      })
      .strict(),
    output: backgroundDeniedStateSchema,
  },
} as const satisfies PluginRpcContract;

export const swarmRpcContract = {
  getSwarmBoard: {
    input: z
      .object({
        threadId: z.string().min(1),
      })
      .strict(),
    output: swarmBoardSnapshotSchema,
    tags: ({ threadId }: { threadId: string }) => [`swarm:${threadId}`],
  },
  getSwarmScreenshot: {
    input: z
      .object({
        threadId: z.string().min(1),
        screenshotId: z.string().regex(SWARM_SCREENSHOT_ID_PATTERN),
      })
      .strict(),
    output: swarmScreenshotDataSchema,
  },
  getBackgroundDenied: {
    input: z
      .object({
        threadId: z.string().min(1),
      })
      .strict(),
    output: backgroundDeniedStateSchema,
    tags: ({ threadId }: { threadId: string }) => [`swarm:${threadId}`],
  },
} as const satisfies PluginRpcContract;
