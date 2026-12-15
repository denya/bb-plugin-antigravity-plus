---
name: antigravity-plus
description: Spawn, configure, and troubleshoot Antigravity Provider + (antigravity-plus) threads in BB. Covers models, reasoning, /plan, Auto permissions, question cards, Swarm, quota windows, tip forking, compaction, and sign-in.
---

# Antigravity Provider +

Threads on `antigravity-plus` run the locally installed Antigravity CLI (`agy acp --disable-telemetry --process-per-session`) through BB's shared ACP bridge and the plugin's local ACP proxy.

## Models and reasoning levels

`antigravity-plus` caches CLI-discovered models per host (`models.scope: "host"`) and exposes per-model reasoning efforts (`low`, `medium`, `high`, `xhigh`, `max`, depending on the model). Initial discovery derives every model's reasoning ladder (`reasoningDiscovery: "known"`) from `session/new` `models.availableModels` upfront and cleans up its throwaway zero-step discovery stub database on teardown. Fixed-effort models (such as `gpt-oss-120b-medium`) report `supportedReasoningEfforts: []`.

- Pass `--json` to inspect per-model reasoning support:

```sh
bb provider models antigravity-plus --environment "$BB_ENVIRONMENT_ID" --json
```

- Pass reasoning level with `--reasoning-level` (not `--option`):

```sh
bb thread spawn --project "$BB_PROJECT_ID" --provider antigravity-plus --model gemini-4-neon --reasoning-level high --prompt "..."
```

## Work modes and permissions

- **Plan.** Use `/plan` in the composer or pass `--plan` to `bb thread spawn`. Native Plan takes precedence over Auto and guides the agent to research and outline before editing. Plan does not enforce read-only access.
- **Accept edits (`--permission-mode accept-edits`).** Workspace edits run natively. Other requests use `acceptEditsApproval`.
- **Auto (`--permission-mode auto`).** Antigravity reviews its own tool calls. You receive escalation prompts in BB. If the session lacks Auto, BB warns once per thread and uses Accept edits with user review.
- **Full access (`--permission-mode full`).** BB auto-approves ACP requests, including out-of-sandbox commands. When `subagentsDisabled` is on, native subagent tools are still denied while non-subagent tools remain auto-approved.
- **Questions.** BB shows `ask_question` as a card with choices and free text.
- **BB's own tools and MCP cards.** In every mode, the plugin approves calls to tools on BB's unambiguous `bb-bridge` MCP server (such as `check_ui` and enabled plugins' dynamic tools) without a prompt across both eager `mcp_bb-bridge_*` names and `agy 1.5.26+` lazy `call_mcp_tool` calls, as BB does for Claude Code. Lazy `call_mcp_tool` calls also render as native BB tool cards instead of shell command cards, and explicit non-canonical MCP tool names pass through intact without heuristic rewriting. Saved `settings.json` `permissions` rules are honored by `agy 1.5.30+` over ACP (older CLIs ignore them).

## Swarms in BB

Start a multi-agent swarm with `/swarm`. Antigravity supports pinning different models per worker (`swarm(action: "models", all: true)`, `swarm(action: "add", model: "...")`, `swarm(action: "model", ...)`).

- **Native Swarm UI.** Threads with an active swarm show a closable **Swarm** right-panel tab (auto-opened once on start via `autoOpenSwarmBoard`, closable from BB's tab strip, and reopenable from the composer pill, side-panel `+` menu, composer `+` menu, or Command Palette) and a clickable context pill above the composer. The tab renders a unified branching **Swarm Tree** (`@coordinator`, clickable `plan.json` or `view.json` workstream branches with optional inline `Goals`, compact 1-line worker rows with model and reasoning level labels, nested helpers, live tool or error sub-lines, multi-post badges, and aligned inline wave timing bars with follow-up ticks), single-header **Tasks** and chronological **Feed** views, and a capability-scoped **Timeline** lightbox for board `Screenshot:` posts. In the coordinator's main timeline, multiplexed worker tool calls are filtered out automatically while each worker completion post surfaces one collapsed **Swarm worker finished** (or blocked/stalled) card alongside readable `swarm`, `post_message`, `read_board`, and `swarm_wait` cards.
- **Workspace permission note.** In Accept edits mode, keep worker file targets inside the thread's active workspace. A worker trying to access files outside the workspace times out after 60 seconds because worker approval prompts do not route through the coordinator's ACP channel. Use in-workspace targets or Full access mode.
- **Board lifecycle.** Swarm files under `<appData>/brain/<conversationId>/.system_generated/swarm/` are read-only audit logs and stay on disk. The coordinator cleans up isolated worker worktrees with `swarm(action: "kill", ...)`.

## Requirements and settings

- Install `agy 1.5.0+` on the target host. Run `agy --version` to check it.
- Auto requires `agy 1.5.4+`, account rollout, and the OS terminal sandbox. Enable the CLI sandbox in plugin settings if needed.
- Manual `/compact` requires `agy 1.5.14+`. Native `ask_question` cards require `agy 1.5.18+`.
- Sign in on the target host with `agy acp --login`.
- Plugin settings (`Settings -> Installed plugins -> Antigravity Provider +`):
  - `autoOpenSwarmBoard` (default `true`): open the **Swarm** side-panel tab once when `/swarm` starts on a thread.
  - `commandDescriptionsEnabled` (default `true`): show Antigravity's `toolSummary` as each command card's title with the raw command underneath.
  - `subagentsDisabled` (default `false`): disable native CLI subagent tools in every permission mode (including Full access) so agents delegate via BB child threads (`bb thread spawn --parent-self`). Does not affect `/swarm`. Queued `turn/steer` inputs cannot change approval or subagent settings mid-turn.
  - `acceptEditsApproval` (default `"ask"`): Accept edits approval policy (`ask`, `auto-in-sandbox`, or `auto-all`).
  - `sandbox` (default `false`): pass `--sandbox` for new threads instead of inheriting CLI settings.
  - **Built-in Antigravity coexistence** (section below the 5 settings): shows live enabled status and open non-archived thread count for BB's built-in `acp-antigravity` provider with a one-click Disable / Re-enable toggle (synchronized with BB's **Settings -> Providers**; never disabled automatically on install).

## Capabilities, env passthrough, and limits

- **Native system prompts.** Sends BB thread and skill instructions directly on `session/new` via `_meta.antigravity.systemPrompt.append` when `agy` advertises that capability (falling back to lifting `<system_instructions>` otherwise), and refreshes current BB instructions and skills on every `thread/resume` and `thread/fork` (including older pre-proxy threads).
- **Tip forking (`fork: "tip"`).** Forks at the latest message natively via `session/fork` on `agy 1.5.23+`, falling back to the ACP proxy SQLite copy on earlier CLIs. Mid-thread rewind is unsupported.
- **Manual compaction, auto-compaction, checklists, and token/cache usage.** Runs native `/compact` (`agy 1.5.14+`) with failure detection if the CLI sends `/compact` to the model, surfaces automatic Antigravity compactions as native **Compacted context** items in BB's thread timeline, maps `update_steps` directly into BB's native suppressed `planSteps` checklist, and keeps BB native `usage` deltas accurate by deferring to BB `0.52+` and `agy 1.5.31+` native `result.usage` while falling back to completed `PLANNER_RESPONSE` steps in `transcript.jsonl` on older BB or CLI releases.
- **Environment passthrough.** `BB_ANTIGRAVITY_GEMINI_DIR` and `BB_ANTIGRAVITY_APP_DATA_DIR` forward as `--gemini_dir` and `--app_data_dir` (accepted by `agy acp`, `agy usage --json`, and `agy -p /usage`). `AGY_CLI_AUTO_COMPACT_OVERRIDE` (`agy 1.5.15+`, e.g. `80%` or `700K`) is forwarded via `bb machine env`; note that `agy acp` verified through `1.5.31` currently ignores this variable and compacts at its ~512k server default, while interactive `agy` and `agy -p` honor it. Set `BB_AGY_ACP_PROXY=0` to bypass the local ACP proxy for troubleshooting.
- **Native skills and workspace MCP servers.** Workspace `.agents/skills` and `.agent/skills` (both with ancestors); user `~/.gemini/antigravity-cli/skills`, `~/.gemini/skills`, `~/.gemini/config/skills`, and `~/.agents/skills`. Skills of enabled `agy` plugins (`agy plugin import`/`install`) also appear under their own names: user plugins in `<geminiDir>/config/plugins` and `<appDataDir>/plugins` (following `BB_ANTIGRAVITY_GEMINI_DIR`/`BB_ANTIGRAVITY_APP_DATA_DIR`), workspace plugins in `.agents/plugins` and `.agent/plugins` up to the `.git` or `.jj` repository root; `config.json` `plugins.<dir>.enabled` wins over `plugin.json` `disabled`. If a plugin skill is missing from `/`, check `agy plugin list` and `bb skill list --json`. CLI-internal builtin skills stay internal to `agy`. BB's shared ACP bridge also forwards workspace `.mcp.json` servers.
- **Turn layout, sidebar errors, and image guard.** Defaults to `completedTurnDisplay: "flat"` so mid-turn assistant replies stay inline (overridable via `bb settings completed-turns`), keeps a quiet persistent sidebar error icon on visible failed `antigravity-plus` threads until they recover, and rejects 0-byte `localImage` attachments fail-closed before calling `agy`.
- **Usage limits.** Exposed via `provider/usage` and `provider-usage.v1` (`bb settings usage --refresh --json`).
- **Switching Google accounts.** Pre-existing interactive `agy` logins work right away on first activation. When switching Google accounts later (`/logout` then `agy acp --login` in the same profile), the host automatically detects the `<appDataDir>/cache/acp-auth-state.json` metadata change (via `stat` only, without reading credentials), invalidates the usage cache, and rebuilds already-loaded `agy acp` workers on their next turn while restoring existing threads and pinning in-flight turns and steers. Restore failures refuse empty-session fallback. If you switch accounts through interactive `/login` without running `agy acp --login` (or want a manual reload), run `bb antigravity-plus reload-auth` (supports `--host <id-or-name>` and `--json`) and inspect with `bb antigravity-plus status`.
- **Quota, transient 5xx, and API error notices.** A turn that ends on agy's "⚠ … quota reached … Resets in …" notice fails as a rate limit (`errorInfo.category: "rate-limit"`, HTTP 429) with a blocked `Antigravity quota` window at the reported reset, so BB's Provider Retry queues "Please continue." after the reset when it falls within `maximumWait` (6 hours by default); farther resets and notices without a reset time are not retried automatically. A turn that ends on agy's transient `500`, `502`, `503`, or `504` server notice (such as `UNAVAILABLE (code 503)`) fails with `errorInfo.category: "internal"` and the reported HTTP status code without modifying `provider.rateLimits`, so Provider Retry schedules its doubling `Provider unavailable` backoff starting at 1-2 minutes (up to 4 retries). Structured `4xx`/`501` gRPC notices (such as `NOT_FOUND (code 404)`, `INVALID_ARGUMENT (code 400)`, `UNAUTHENTICATED (code 401)`, `PERMISSION_DENIED (code 403)`, `UNIMPLEMENTED (code 501)`) and `failed to construct executor:` notices fail the turn with non-retryable `errorInfo` (`bad-request`, `unauthorized`, `unknown`) without touching `provider.rateLimits`, while `RESOURCE_EXHAUSTED (code 429)` without quota text fails as `rate-limit` with no `provider.rateLimits` snapshot (`no-rate-limit-state` in Provider Retry), so BB marks the thread failed in chat, the sidebar, and parent notifications without unwanted retries. Check retry decisions with `bb provider-retry status|explain <thread-id>`. Leading structured gRPC headers take precedence over detail prose, while mid-sentence prose, exit-code lines, or a notice followed by more work leave the turn alone.
- **Plugin upgrades, directory switches, and reload-safe sessions.** Starting in `v0.2.12`, the host caches its own `host.mjs` copy under `acp-proxy/host/<digest>/` (kept for 30 days from last launch) and repoints BB's `bb-bridge` MCP server to that copy so live threads survive plugin reloads and upgrades. When BB moves a thread to another directory (such as via `update_environment_directory` out of a worktree), the ACP proxy updates the conversation's persisted primary workspace URI in `trajectory_metadata_blob` before `session/resume`, `session/load`, or fallback `session/fork` so `run_command` executes in the new directory even after the old worktree is deleted. If a thread started on `v0.2.11` or earlier (or sat idle for more than 30 days on an older build) fails with `Cannot find module .../plugin-host-artifacts/antigravity-plus/.../host.mjs`, stop and resume that thread (`bb thread stop <thread-id>`, then send a message) or restart BB. Conversation history stays intact, and threads started on `v0.2.12+` stay reload-safe across future updates.

## Reporting bugs and contributing

If you hit a reproducible `antigravity-plus` bug, ask the user for confirmation before filing an issue at `https://github.com/tymshe/bb-plugin-antigravity-plus/issues` or opening a pull request. Strip private logs, tokens, account emails, and local paths before sharing, and follow `CONTRIBUTING.md` in the repository for any code changes.
