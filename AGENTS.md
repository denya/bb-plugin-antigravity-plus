# Antigravity Provider +

This plugin connects BB's provider protocol to the Antigravity CLI over ACP.
Preserve the user's conversation and approval policy when a worker starts,
resumes, forks, changes accounts, or shuts down.

## Runtime rules

- Read auth metadata through `auth-state.ts`. Never read credentials, token
  files, or OS Keychain entries. Use synthetic data in tests and screenshots.
- Use `execFile` or an argument-vector `spawn` with the shell disabled and
  `windowsHide: true`. Strip `ELECTRON_RUN_AS_NODE` before launching agy or
  probing its CLI.
- Preserve BB's permission policy, including sandbox-escape prompts and
  disabled native subagents. Keep the existing BB bridge tool policy scoped
  to its unambiguous server.
- Refuse a fresh session when a restore guard requires the existing session.
  Treat corrupt pending launch state as a restore guard.
- Importing a runtime module must leave the user's home untouched and allow a
  fresh Node process to exit. Put persistent state behind runtime entry points.

## Code ownership

- `runtime-primitives.ts` owns atomic writes, non-blocking regular-file opens
  and bounded reads (`openRegularFileReadOnly` and `readBoundedRegularFile`,
  rejecting FIFOs, directories, and by default symlinks without blocking),
  locks, subprocess environment sanitization, newline-only stream framing
  (`readNewlineLines`, preserving `U+2028`/`U+2029`), and bounded collections.
  It imports only Node modules. Root runtime modules outside
  `runtime-primitives.ts` (except `cli.ts`'s narrow `readFileSync` allowlist for
  bundle copying) must not call raw `readFileSync`, `readFile`, `openSync`,
  `open` (from `node:fs*`), `openAsBlob`, or `createReadStream` (enforced by
  `scripts/file-read-policy.mjs`).
- `subagents.ts` owns the unified per-thread approval and subagent policy
  state (`ApprovalMode` discriminated union including `restricted-full` for
  Full access with `subagentsDisabled`, and `wireDowngradedFromFull` so any
  Full-access request downgraded to `accept-edits` on the wire commits host
  `auto-all` instead of `ask` when `subagentsEnabled` is true until an
  accepted un-downgraded `permissionMode: "full"` restores native Full mode),
  rejects queued `turn/steer` policy changes so active turns keep their
  approval rules, and stays free of `fs`, subprocesses, and `as any`.
- `host.ts` rejects empty (0-byte) `localImage` attachments before admission,
  admits the original request, enriches options and instructions strictly
  against accepted thread state (`subagents.ts` and
  `extractHostThreadMetadataInput`), then stages the launch and
  `pendingPolicyRequestsByThread` before forwarding to the SDK. Live accepted
  `ThreadPolicy`, `releasedDisabledThreads`, `threadCwds`, and
  `commandDescriptionsThreads` stay untouched until a non-error SDK reply
  arrives (with `decideApproval` falling back to an opening pending request
  only when no accepted policy exists yet), and `mapPromptMode` receives
  `nativeAutoAvailable: false` directly on `thread/start|resume|fork` while
  `thread/identity` clears stale `nativeAutoOffered` before the new worker's
  snapshot arrives. Discard pending admission, auth state, and pending policy
  entries if forwarding throws.
- Keep outbound order as `profileBindings`, pending policy settlement
  (`commitPendingPolicyRequest` pruning superseded older entries and applying
  only the accepted request's inputs on top of accepted state, or
  `discardPendingPolicyRequest` on error), `pendingThreadTeardowns`,
  `sessionInstructions`, `recordNativeModes`/`presentModeControlMessage`, then
  `backgroundTasks`, `closeOpenAssistantStream`, `quotaLimits`, and
  `autoCompactionTracker`. Running `profileBindings` before settling pending
  policy and `sessionInstructions` ensures a reply rewritten into `STATE_ERROR`
  or `MISMATCH` discards pending policy and does not commit `liveThreads` or
  drop `releasedThreads` before BB retries. Request-form `thread/stop` and
  `thread/discard` defer coordinator teardown until a non-error SDK reply
  arrives (notification-form messages with no `id` release immediately, and
  accepted teardown clears pending policy requests for that thread). Opening
  `thread/identity` markers are tracked per thread in `openingIdentityThreads`
  so interleaved multi-thread stdout frames never trigger premature
  `onSessionEnded` teardown. The `ThreadLifecycle` registry handles teardown.
  The SDK pairs worker identity and reset when it opens a session, so the
  staged settings belong to that new worker.
- `background-tasks.ts` bounds `background-tasks.json` reads and writes to
  1 MiB through `readBoundedRegularFile`, bounds queued `pendingWrites` to 512
  entries (`BoundedMap`, evicting the oldest write if disk stays persistently
  unreadable or oversized), and preserves oversized, non-regular, or
  non-`ENOENT` unreadable state files instead of overwriting other hosts'
  tasks on flush or startup GC. `closeThread` is the single closing teardown
  path for `thread/stop`, `thread/discard`, `session.ended`, and non-opening
  `session.reset`, emitting `interrupted` `item.close` deltas for active and
  persisted tasks before removing them from disk.
- `dialect.ts` uses SDK types for items and presentations, sets
  `deferBridgeTools: true` (matching BB's built-in `antigravity` dialect so
  `bb-bridge` stays within `agy`'s MCP tool budget via `bb_search_tools` and
  `bb_call_tool`), exports `antigravityModelSupportFromSessionModels` as
  `modelSupportFromSessionModels` so `session/new` `models.availableModels`
  populates every model's reasoning ladder (`reasoningDiscovery: "known"`) on
  the initial discovery call without per-model cache-bypass probes, unwraps
  deferred `bb-bridge` `bb_call_tool` and
  `bb_search_tools` calls into native BB tool cards with surrogate-safe 64 KiB
  preview truncation and `data:image` scrubbing, exposes `systemPromptParams`
  for direct `session/new` system prompt delivery when `agy` advertises
  `_meta.antigravity.systemPrompt.append`, classifies `update_steps` directly
  into BB's native suppressed `planSteps` item shape
  (`experimental_planStepsPresentation`), formats `enter_plan_mode` and
  `exit_plan_mode` cards, and treats explicit non-empty `event.name` values as
  authoritative in `inferAntigravityToolName` so eager MCP tools never fall
  through to title or `rawInput` heuristics. Use `detail` and `badge` for tool
  cards. Let the
  compiler check `dialect.ts`, `builtin-provider.ts`, and `auto-compaction.ts`
  without `as any`.
- `auto-compaction.ts` owns the single incremental `transcript.jsonl` reader
  and the per-thread `UsageSource` state machine (`probing -> native | transcript`,
  reset on `session.reset` and `bindProviderThread`), emitting automatic
  compaction cards (`CHECKPOINT`) always while deferring `kind: "usage"` deltas
  to native BB SDK `emitPromptTokenUsage` (`agy 1.5.31+` `result.usage`) when
  observed and falling back to completed `PLANNER_RESPONSE` token counts on
  older BB or CLI releases without double-reading the file.
- `acp-proxy.ts` owns restore, fork, instruction persistence and refresh
  (capturing `session/new` `_meta` instructions and falling back to
  `<system_instructions>` lifting), workspace directory sync via
  `agy-fork.ts` (`syncAgyConversationWorkspace` updates `trajectory_metadata_blob`
  before `session/resume`, `session/load`, and fallback `session/fork` when a
  thread moves directories), guarded ephemeral `model/list` discovery cleanup
  (`cli.ts` passes `--ephemeral-discovery` strictly on `model/list` ACP
  launches; the proxy advertises `sessionCapabilities.delete`, answers
  `session/delete` by sending `session/close` before calling
  `cleanupEphemeralDiscoverySession` in `agy-fork.ts`, retries on child exit if
  still uncleaned, and permanently disqualifies deletion on any prompt, resume,
  load, fork, or second `session/new`), and denied-permission follow-up on the ACP
  wire. Route proxy-originated requests through `request()` and session
  teardown through `clearSession()`. `profile-bindings.ts` binds the BB thread
  and sessions to their local profile.
- `agy-plugins.ts` owns the `agy` plugin layout (manifest locations, `skills` entries,
  `config.json` enablement, and `.git`/`.jj` repository-root discovery) and answers `resolveNativeRoots` through `host.ts`. Keep
  the native roots contract out of `swarm-contract.ts`: `app.tsx` bundles it for the
  browser.
- `builtin-provider.ts` is browser-safe (no `node:*` imports) and owns the
  `acp-antigravity` coexistence RPC contract, KV dismissal flag, open
  non-archived thread count query, and notice visibility predicate. Never call
  `bb.sdk.providers.setEnabled` automatically on startup.
- `thread-error-status.ts` and `app.tsx` keep a quiet persistent `CircleX`
  sidebar row status on visible failed `antigravity-plus` threads after BB
  clears its unread-error icon. Any future fast-failure notification hooks onto
  `bb.events.on("thread.failed", ...)` in `server.ts` using the same provider
  filter. `server.ts` declares `completedTurnDisplay: "flat"` so mid-turn
  assistant messages stay inline.

## Enforcement

| Rule | Enforced by | Level |
| --- | --- | --- |
| Auth metadata only and no subprocesses in auth, quota, or policy modules | Release gate and auth tests | Static and behavioral |
| Browser-reachable `app.tsx` modules stay free of `node:*` and `/host`; startup never calls `providers.setEnabled` or duplicates RPC methods | Release gate and coexistence tests | Static and runtime |
| Argument-vector subprocesses (`windowsHide: true`, no shell), sanitized probes, and newline-only framing (no `node:readline`) | Release gate (`scripts/subprocess-policy.mjs`) and host/proxy/probe tests | Static and behavioral |
| Pinned `@get-bb/plugin-sdk` satisfies `engines.bbPluginSdk` | Release gate and `bb plugin types --check .` | Static |
| Approval and restore policy | Real SDK bridge tests | Protocol |
| Canonical presentation, host RPC schemas, and no `as any` in `dialect.ts`/`builtin-provider.ts`/`auto-compaction.ts`/`subagents.ts`/`quota-limit.ts`/`runtime-primitives.ts`/`swarm-*.ts` | TypeScript, release gate, and SDK schema tests | Type, static, and protocol |
| No home writes or hanging import handles | Isolated suite (Ubuntu, macOS, Windows) and derived fresh-process release gate | Process |
| Runtime sources ship and build outputs stay out of Git | Release gate | Packaging |

## Where to make changes

| Requested change | Start here | Check or update |
| --- | --- | --- |
| Resume, fork, or auth reload | `host.ts`, `acp-proxy.ts`, `profile-bindings.ts` | Proxy and host contracts, security docs |
| Model discovery or discovery stub cleanup | `dialect.ts`, `cli.ts`, `acp-proxy.ts`, `agy-fork.ts` | Dialect, CLI, fork, and real SDK bridge `model/list` tests; `SECURITY.md` |
| Tool cards, approvals, or mode | `dialect.ts`, `host.ts`, `subagents.ts` | SDK bridge tests, `docs/FEATURES.md`, `docs/REVIEW.md` |
| Background tasks, quotas, transient 5xx/API error notices, or compaction | The matching tracker | Tracker tests and outbound order |
| Provider settings, usage, or installation | `server.ts`, `maintenance.ts`, `usage.ts` | Release parity, host usage caches keyed on `auth-state.ts`, `docs/FEATURES.md`, `docs/REVIEW.md` |
| Sidebar error status, built-in coexistence UI, or failure alerts | `thread-error-status.ts`, `builtin-provider.ts`, `app.tsx`, `server.ts` | Error-status and coexistence tests, `npm run build`, `npm run check:release`, `docs/FEATURES.md`, `SECURITY.md` |
| Native skill roots or `agy` plugin skills | `server.ts`, `agy-plugins.ts`, `host.ts` | `tests/agy-plugins.test.mjs`, `docs/FEATURES.md`, `SECURITY.md` |
| Package or marketplace metadata | `package.json`, `docs/marketplace-entry.template.json` | Release gate and overview budget |

## Verification

Run `bb plugin types --check .`, `npm run check`, and the isolated test loop in
[CONTRIBUTING.md](CONTRIBUTING.md). Run `npm run build`,
`npm run check:release`, and `git diff --check`. Check that `git ls-files dist/`
is empty and review the staged diff for private data.

Use `npm run release:check` from a clean checkout before release. See
[docs/RELEASE.md](docs/RELEASE.md) for live smoke checks and publishing steps,
and [SECURITY.md](SECURITY.md) for data and permission boundaries. Find BB's
`bb-plugin-authoring` skill in its bundled plugins for SDK and packaging guidance.
