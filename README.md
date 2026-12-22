<p align="center">
  <img src="assets/icon.svg" width="72" height="72" alt="Antigravity Provider + icon">
</p>

<h1 align="center">Antigravity Provider +</h1>

<p align="center">
  Upgrade BB's built-in Antigravity ACP into a full native provider with 5h/7d quotas, Auto and <code>/plan</code>, thread forking, and a live <code>/swarm</code> board.
</p>

<p align="center">
  <a href="https://github.com/tymshe/bb-plugin-antigravity-plus/actions/workflows/checks.yml"><img src="https://github.com/tymshe/bb-plugin-antigravity-plus/actions/workflows/checks.yml/badge.svg" alt="CI checks"></a>
  <a href="https://github.com/tymshe/bb-plugin-antigravity-plus/releases/latest"><img src="https://img.shields.io/github/v/release/tymshe/bb-plugin-antigravity-plus" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License"></a>
</p>

<p align="center">
  <a href="#quick-install">Quick install</a> &middot;
  <a href="#screenshots">Screenshots</a> &middot;
  <a href="#why-use-this-instead-of-bbs-built-in-acp">Comparison</a> &middot;
  <a href="#what-you-get">What you get</a> &middot;
  <a href="#modes-permissions-and-settings">Settings</a> &middot;
  <a href="docs/FEATURES.md">Capabilities</a> &middot;
  <a href="SECURITY.md">Security</a>
</p>

---

As of BB `0.52` and `agy 1.6.4`, BB's built-in Antigravity ACP provider includes basic chat, manual `/compact`, `low` through `xhigh` reasoning, basic quotas, turn-level token usage, and native tip forking, then leaves out the workflow you rely on every day. Automatic quota and 5xx retries, Auto mode, `/plan`, live checklists, `max` reasoning, question cards, account-switch reload, and lazy `bb-bridge` approvals are missing, instructions stop refreshing after reloads, and `/swarm` prints a dead `alt+s` terminal hint.

**Antigravity Provider +** (`antigravity-plus`) closes those gaps on your existing [Antigravity CLI](https://antigravity.google/docs/getting-started?tab=cli) (`agy`) subscription and login, with no extra API keys or custom ACP JSON. It installs side by side under `antigravity-plus` without touching existing threads and never reads your credentials or keychain. Verified on macOS (`agy 1.6.4`, BB Desktop `0.52.0`), Linux (`agy 1.5.14`), and Windows (`agy 1.5.1+`).

## Quick install

```sh
bb plugin install antigravity-plus
```

### Hybrid Permission Gate (`denya` fork)

Active Auto mode uses Policy v3 in the ACP proxy and the BB-scoped Pi extension. Common inspections, semantic read/draft MCP tools, trusted workspace scripts, and literal task comments pass locally. Remaining shell commands go to a local model (Muse-Glimmer-1.5-30B since 2026-12-21, Qwen 4 before) with trusted host-computed facts, with confirmation on ambiguity, timeout, or failure. Explicit restrictions, sensitive files, destructive operations, and untrusted sandbox escapes retain independent checks. See the guide for the scope of BB Agents consent and the legacy fallback.

- **Full architecture, benchmarks & config:** [docs/PERMISSIONS-GATE.md](docs/PERMISSIONS-GATE.md)
- **Installation skill** [skills/install-permission-gate/SKILL.md](skills/install-permission-gate/SKILL.md)
- **Local Qwen 4 setup on Apple Silicon** [skills/setup-local-qwen4-mac/SKILL.md](skills/setup-local-qwen4-mac/SKILL.md)

```sh
# Install this fork directly in BB
bb plugin remove antigravity-plus
bb plugin install git:https://github.com/denya/bb-plugin-antigravity-plus.git@main --yes
```

Requires BB `0.50+`, Node.js `22+`, and Antigravity CLI `1.5.0+` (`1.5.4+` for Auto, `1.5.14+` for `/compact`, `1.5.18+` for `ask_question` cards) signed in on the target host (`agy acp --login`). See [Getting started](#getting-started) for full setup and remote hosts.

## Screenshots

<p align="center">
  <img src="assets/screenshots/thread-workflow.png" width="520" alt="Antigravity Provider + thread workflow with native /compact status, open model and reasoning picker, Approve for me permissions, and context usage ring in BB">
  <br>
  <sub>Active Antigravity thread with native <code>/compact</code> status, the live model and reasoning picker, <strong>Approve for me</strong> (Auto) permissions, and context window usage.</sub>
</p>

<table>
  <tr>
    <td align="center" width="50%">
      <a href="assets/screenshots/live-checklist.png"><img src="assets/screenshots/live-checklist.png" alt="Live collapsible checklist from update_steps and flat mid-turn updates in BB"></a>
      <br><sub><strong>Live collapsible checklists (<code>update_steps</code>)</strong></sub>
    </td>
    <td align="center" width="50%">
      <a href="assets/screenshots/usage.png"><img src="assets/screenshots/usage.png" alt="Built-in 5-hour and 7-day quota tracking in BB"></a>
      <br><sub><strong>5h and 7d quota tracking</strong></sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <a href="assets/screenshots/swarm-board.png"><img src="assets/screenshots/swarm-board.png" alt="Unified Swarm tree with models, reasoning levels, inline wave timing, and single-header Tasks cards in BB"></a>
      <br><sub><strong>Live <code>/swarm</code> tree, wave timing, and tasks</strong></sub>
    </td>
    <td align="center" width="50%">
      <a href="assets/screenshots/settings.png"><img src="assets/screenshots/settings.png" alt="Plain-English Antigravity Provider + settings and built-in coexistence toggle in BB"></a>
      <br><sub><strong>Safety, sandbox, and coexistence settings</strong></sub>
    </td>
  </tr>
</table>

<p align="center"><sub>Click any screenshot to inspect full size.</sub></p>

## Why use this instead of BB's built-in ACP

_Comparison up to date as of BB `0.52.0` and Antigravity CLI `1.6.4`._

| Capability | Built-in ACP (BB `0.52`) | Antigravity Provider + |
| :--- | :--- | :--- |
| **Chat, skills, and workspace `.mcp.json`** | ✅ Streaming, host model cache, `.mcp.json`, user/workspace/plugin skills | ✅ Same, plus `.gemini/antigravity-cli/skills`, `.jj` repo roots, and custom profile paths |
| **Per-model reasoning** | ✅ `low` through `xhigh` | ✅ Full per-model ladder including `max` where supported |
| **5h and 7d quotas and token usage** | ⚠️ Basic quotas (`agy 1.5.22+` only) and `1.5.31+` turn usage; no login invalidation or older-CLI fallback | ✅ BB Usage dashboard (5h above 7d, `agy 1.5.0+`, API-key/region diagnostics, auto-invalidated on login) plus native `1.5.31+` turn usage and transcript fallback on older CLIs |
| **Automatic quota and 5xx retries** | ❌ Turns stop on quota limits or 5xx errors | ✅ Auto-resumes after quota resets and retries transient 5xx outages via Provider Retry |
| **Auto mode, `/plan`, and `ask_question`** | ❌ Accept edits and Full only | ✅ Native Auto, `/plan` composer action, and `ask_question` cards |
| **Live checklists and plan cards** | ❌ Raw JSON `update_steps` tool cards | ✅ Native collapsible checklist above the composer and readable plan-mode cards |
| **Live `/swarm` board** | ❌ Terminal-only `alt+s` hint | ✅ Native **Swarm** branching tree (models, reasoning, live activity, wave timing, **Tasks** / **Feed**, screenshots), composer pill, and noise-filtered coordinator timeline |
| **Thread forking** | ⚠️ Native `session/fork` on `agy 1.5.23+` only | ✅ Fork at latest message (native `session/fork` on `agy 1.5.23+`, SQLite fallback on earlier CLIs) |
| **Account switching** | ❌ Loaded workers keep old login | ✅ Automatic worker and quota reload on `agy acp --login` without losing history |
| **BB `bb-bridge` tools** | ⚠️ Deferred tool search and eager approval; still prompts on `agy 1.5.26+` lazy `call_mcp_tool` | ✅ Deferred tool search (`bb_search_tools` / `bb_call_tool`) plus auto-approval for eager and `agy 1.5.26+` lazy `call_mcp_tool` in every mode |
| **Instructions across reloads** | ⚠️ Initial `session/new` prompt only | ✅ Direct `session/new` prompt plus fresh refresh on resume, fork, and reload |
| **Manual and auto `/compact`** | ⚠️ Manual `/compact` only (no failure check) | ✅ Verified manual `/compact` plus automatic compaction timeline cards |
| **Command cards and safety** | ⚠️ Generic ACP cards, no sandbox-escape guard | ✅ Plain-English summaries, **Outside of sandbox** badges, sandbox-only approval, `--sandbox` toggle |
| **Background tasks, subagents, turns** | ⚠️ Silent background tasks, CLI-only subagents, collapsed turns | ✅ Persistent background banners across restarts, optional BB child-thread delegation, flat completed turns, sidebar error icon |
| **CLI sign-in, install, and updates** | ⚠️ Binary check only; manual install and updates | ✅ Zero-token sign-in check, **Settings -> Updates**, and one-click Install / Update |
| **Isolation, telemetry, and reliability** | ⚠️ Shared `agy acp` worker, telemetry on, no profile passthrough, steering cancels running turns | ✅ `--process-per-session`, `--disable-telemetry`, custom profiles with drift lock, existing Antigravity project rules, reload-safe sessions, native in-place turn steering, auto-recycling workers on CLI updates and executor errors, cached-model protection on transient discovery failures, directory-switch workspace sync, busy-prompt retry, denied-permission follow-up, 0-byte image guard |

## What you get

### Stop flying blind on quotas, reloads, and account switches

- **Instructions and workspace paths that survive reloads and directory switches.** Delivers BB instructions directly on `session/new` via Antigravity's native `_meta.antigravity.systemPrompt.append` channel (with automatic prompt-lift fallback on older CLIs), refreshes current BB instructions and skills on every `thread/resume`, `thread/fork`, and auth reload, and syncs the conversation's persisted primary workspace directory before resuming so shell commands keep running after BB moves a thread out of a deleted worktree.
- **Built-in 5-hour and 7-day quota tracking.** Reports `Gemini` and `Claude/GPT` usage windows and reset times directly in BB's Usage dashboard through `provider/usage` and `provider-usage.v1`.
- **Switch Google accounts without losing thread history.** After running `/logout` in `agy` and `agy acp --login` with another Google account in the same profile, the host automatically detects the `<appDataDir>/cache/acp-auth-state.json` metadata change (via `stat` only, without reading contents or credentials), invalidates the usage cache, and rebuilds already-loaded `agy acp` workers on their next turn while restoring existing conversations and pinning in-flight turns and steers. Restore failures refuse empty-session fallback. For non-ACP sign-ins or manual reloads, run `bb antigravity-plus reload-auth` (optionally `--host <id-or-name>`, inspect with `bb antigravity-plus status`).
- **Automatic retry when a quota runs out or servers return 5xx.** When `agy` ends a turn with its "⚠ … quota reached … Resets in 2h53m16s" notice, the thread fails as a rate limit with that reset time so BB's Provider Retry queues "Please continue." shortly after the window opens (within its `maximumWait`, 6 hours by default). When `agy` ends a turn with a transient `500`, `502`, `503`, or `504` server notice (such as high-traffic `UNAVAILABLE (code 503)`), the thread fails as `Provider unavailable` so Provider Retry retries on its doubling backoff starting at 1-2 minutes (up to 4 retries) without touching quota state. Structured `4xx`/`501` gRPC errors and executor notices (`failed to construct executor:` and `agent executor error:`) fail the turn clearly in chat and the sidebar without unwanted retries, with leading structured gRPC headers taking precedence over detail prose, and executor errors arm a one-shot guarded worker recycle on the next turn so wedged workers recover automatically without losing history.

### Watch `/swarm` live instead of a dead `alt+s` hint

In the terminal CLI, `/swarm` prints a terminal-only `alt+s` hint. Inside BB, Antigravity Provider + renders it natively:

- **Swarm side-panel tab.** Appears automatically when a swarm starts (`autoOpenSwarmBoard`, on by default) and can be toggled anytime from the composer pill, composer `+` menu (**Antigravity: Open Swarm Board**), or Command Palette (**Antigravity: Toggle Swarm Board**). Shows the swarm title, plain-language status counts, goal progress, and a unified branching **Swarm Tree** linking `@coordinator`, clickable `plan.json` or `view.json` workstream branches (with optional inline **Goals**), compact 1-line worker rows (plus nested worker-spawned helpers), model and reasoning level labels (such as `neon · xhigh` and `opus · high`), live tool or error sub-lines on active rows, multi-post badges, `Archive (+N)` folding for older unplanned killed workers, and aligned inline wave timing bars with follow-up reply ticks. Below the tree sit a **Tasks** / **Feed** switcher with single-header ticket cards, collapsed-by-default briefs and replies, explicit `@sender -> @recipient` routing, `All` / `Active` / `Done` filters, `Expand all` / `Collapse all`, adaptive polling, and a **Timeline** view with BB's lightbox carousel for board `Screenshot:` posts.
- **Swarm composer pill.** Shows `<title> · <status> · M posts` (for example `Coordinator working · 7/7 done · 15 posts`, plus screenshot count when present) above the composer so you can toggle the Swarm tab in one click.
- **Clean coordinator timeline.** Filters multiplexed swarm worker tool calls out of the main thread timeline automatically while surfacing one collapsed **Swarm worker finished** (or blocked/stalled) card per worker completion post, alongside readable `swarm`, `post_message`, `read_board`, and `swarm_wait` cards.
- **Works on local and remote hosts.** The host reads `<appData>/brain/<conversationId>/.system_generated/swarm/` from the session's bound profile. Older bindings fall back to the host profile until the session opens or resumes.

### Fork and compact long threads without losing context

- **Tip forking.** Branch any Antigravity thread at its latest message (`fork: "tip"`), passing through native `session/fork` automatically on `agy 1.5.23+` and falling back to consistent SQLite snapshots (`VACUUM INTO`), UUID rewriting, and `brain/` directory copy on earlier CLI releases.
- **Manual and automatic compaction plus token and cache accounting.** Wires BB's Compact action and `bb thread compact` to native `/compact` (`agy 1.5.14+`) with failure detection, surfaces automatic compactions as **Compacted context** cards in the thread timeline, and keeps BB native `usage` deltas accurate by deferring cleanly to BB `0.52+` and `agy 1.5.31+` native `result.usage` (preserving `reasoningOutputTokens` and `cacheWriteInputTokens`) while falling back to `PLANNER_RESPONSE` steps in `transcript.jsonl` on older BB or CLI releases.
- **Native live checklists and plan cards.** Maps `update_steps` directly into BB's native `planSteps` checklist (suppressing raw JSON checklist noise in the timeline) and formats `enter_plan_mode` and `exit_plan_mode` cards cleanly.

### See what commands are doing and manage the CLI in BB

- **Per-model reasoning and host-level model cache.** Discovers live models (`Gemini`, `Claude`, `GPT-OSS`) once per host (`models.scope: "host"`), exposes each model's reasoning ladder (`low` through `max` where supported), cleans up throwaway discovery stubs, and rejects empty or `acp-default`-only discovery responses so transient upstream errors never overwrite your cached model picker.
- **Readable command and MCP tool cards with sandbox-escape guard.** Shows Antigravity's `toolSummary` as the title and displays command output once with the exit code, classifies `agy 1.5.26+` lazy `call_mcp_tool` invocations into native BB tool cards, marks `BypassSandbox` calls with **Outside of sandbox**, and lets `acceptEditsApproval` auto-approve routine commands while still prompting on sandbox escapes.
- **Live background banners and BB delegation.** Tracks backgrounded commands, timers, and subagents in BB's background task banner across restarts, with an optional `subagentsDisabled` toggle to delegate via visible BB child threads instead.
- **User and workspace skills plus workspace MCP servers.** Indexes personal (`.gemini/antigravity-cli/skills`, `.gemini/skills`, `.gemini/config/skills`, `.agents/skills`) and ancestor workspace (`.agents/skills`, `.agent/skills`) skill roots, plus the skills of enabled `agy` plugins (`<geminiDir>/config/plugins`, `<appDataDir>/plugins`, workspace `.agents/plugins` and `.agent/plugins`), in BB's picker while leaving CLI-internal prompts inside `agy`, and forwards workspace `.mcp.json` servers plus expandable image read previews through BB's shared ACP bridge.
- **Built-in CLI install, update checks, and sign-in health.** Detects missing `agy` or versions below `1.5.0`, verifies sign-in without spending tokens, guides signed-out setups to `agy acp --login`, checks for newer CLI releases in **Settings -> Updates**, and wires BB's **Install** and **Update** (`agy update`) actions.
- **Isolated sessions and desktop reliability.** Passes `--process-per-session` and strips `ELECTRON_RUN_AS_NODE` from proxy-launched `agy` processes, automatically recycles idle proxied workers on their next turn after `agy` binary updates, executor errors, or compaction-threshold changes (preserving history with `requireRestore: true`), and retries prompts when Antigravity's executor is still busy. The plugin forwards `BB_ANTIGRAVITY_GEMINI_DIR`, `BB_ANTIGRAVITY_APP_DATA_DIR`, `BB_AGY_ACP_PROXY`, and `AGY_CLI_AUTO_COMPACT_OVERRIDE` (`agy 1.5.32+` honors `AGY_CLI_AUTO_COMPACT_OVERRIDE` per session over ACP up to the active model's context window while `usage_update.size` stays at raw model capacity; CLIs older than `1.5.32` ignore it over ACP and compact at their ~512k default).

## Getting started

### 1. Prepare the agent host

Install Antigravity CLI `1.5.0+` (`1.5.14+` recommended for `/compact`) on the machine where threads run, or click **Install** in BB's provider panel after installing the plugin:

- **macOS / Linux:** `curl -fsSL https://antigravity.google/cli/install.sh | bash`
- **Windows (PowerShell):** `irm https://antigravity.google/cli/install.ps1 | iex`

Verify your CLI and sign in:

```sh
agy --version
agy acp --help
agy acp --login
```

The plugin checks `PATH` first, then the default CLI location (`~/.local/bin/agy` on macOS and Linux, `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows). If `agy` is already signed in through interactive terminal login, threads work immediately without signing in again. When signing in fresh or switching Google accounts later, use `agy acp --login` so active BB workers and usage quotas refresh automatically (or run `bb antigravity-plus reload-auth` if you switched accounts through interactive `/login`). Remote agent hosts need their own `agy` install and login.

### 2. Install the plugin

From the BB Community marketplace:

```sh
bb plugin install antigravity-plus
```

Or directly from GitHub:

```sh
bb plugin install https://github.com/tymshe/bb-plugin-antigravity-plus
```

Review and accept BB's installation prompt. BB plugins run with full trust.

### 3. Start a thread

Pick **Antigravity Provider +** (`antigravity-plus`) in BB's provider selector, choose a model and reasoning effort, and send a prompt. Start a prompt with `/swarm` to run a multi-agent swarm and watch it live in the **Swarm** side-panel tab.

## Modes, permissions, and settings

| Control | Choice | Behavior |
| :--- | :--- | :--- |
| Composer action | **`/plan`** | Selects Antigravity's native Plan mode ahead of Auto. Plan guides the agent to research and outline before editing. The permission picker still controls approvals. |
| Permissions | **Accept edits** | Workspace edits run natively. Other ACP prompts follow your `acceptEditsApproval` setting (`Ask for each request` by default). |
| Permissions | **Auto** | Antigravity reviews its own tool calls and asks you to approve escalations in BB. Auto requires `agy 1.5.4+`, account rollout, and the OS terminal sandbox. If the session lacks Auto, BB warns once per thread and uses Accept edits with user review. |
| Permissions | **BB's own tools** | In every mode, calls to tools on BB's unambiguous `bb-bridge` MCP server (such as `check_ui` and enabled plugins' dynamic tools) run without a prompt, as in Claude Code threads. Other MCP tools still follow your permission mode (prompting in Accept edits and Auto, auto-approving in Full access). |
| Permissions | **Project rules** | When an existing Antigravity project matches the folder of the thread's BB project, the thread applies that project's `allow`, `ask`, and `deny` rules on top of your global rules (including in worktrees and after directory moves). Projects without a matching Antigravity project stay on `default-cli-project` with no extra files created. Create or edit a project with `agy --new-project` / `agy --project <name>` and `/permissions` (**Project** scope). |
| Permissions | **Full access** | Auto-approves ACP permission requests, including requests to run outside the CLI sandbox. When `subagentsDisabled` is on, native subagent tools are still denied while non-subagent tools stay auto-approved. |

Plan is behavioral guidance. It does not enforce read-only access. The plugin hides the CLI's raw mode picker.

Configure plugin settings under **Settings -> Installed plugins -> Antigravity Provider +**:

| Setting | Default | What it does |
| :--- | :--- | :--- |
| `autoOpenSwarmBoard` | `true` | Opens the **Swarm** tab in the thread side panel once when `/swarm` starts on a thread. |
| `commandDescriptionsEnabled` | `true` | Shows Antigravity's `toolSummary` as the command card title with the raw shell command underneath. |
| `subagentsDisabled` | `false` | Disables Antigravity's built-in subagent tools in every permission mode (including Full access) so agents delegate via visible BB child threads instead. Does not affect `/swarm`. |
| `acceptEditsApproval` | `"ask"` | Controls Accept edits approval prompts on new turns: `ask` (ask for each request), `auto-in-sandbox` (auto-approve in sandbox, still ask on sandbox escape), or `auto-all` (auto-approve all requests). |
| `sandbox` | `false` | Passes `--sandbox` on new threads instead of inheriting your CLI default. |
| `autoCompactOverride` | `"default"` | Sets `AGY_CLI_AUTO_COMPACT_OVERRIDE` as a percentage of the active model's context window (`30%` through `90%`; requires `agy 1.5.32+`, while older CLIs ignore it over ACP and use their default). `"default"` defers to `bb machine env`, shell env, or `agy`'s built-in threshold; an explicit `bb machine env` value still overrides this setting (supporting custom token counts such as `700K` or per-project overrides). Changing the effective threshold recycles idle proxied workers on the next turn with `requireRestore: true` without interrupting active turns or steers. |

Below those six settings, a read-only notice appears whenever `AGY_CLI_AUTO_COMPACT_OVERRIDE` is set in global `bb machine env` (showing its saved note without reading the secret value so you can spot when it overrides the dropdown), followed by the **Built-in Antigravity coexistence** section showing whether BB's built-in `acp-antigravity` provider is enabled alongside your open built-in thread count, with a one-click **Disable built-in** / **Re-enable built-in** button synchronized with BB's **Settings -> Providers**.

## Known limits and troubleshooting

See [docs/FEATURES.md](docs/FEATURES.md) for the complete capability table.

- **Mid-thread rewind and message editing** are disabled because `agy acp` does not expose `session/rewind`.
- **Interactive `ask_question` cards** require `agy 1.5.18+`. BB shows choices and a free-text field in the thread and returns your answer to Antigravity.
- **Swarm worker permissions in Accept edits mode.** Workers run inside the thread's active workspace. If a worker tries to read or write files outside the workspace in Accept edits mode, its approval prompt cannot route through the coordinator's ACP channel and will time out after 60 seconds. Keep worker targets inside the workspace or run the thread in Full access mode.
- **Service tiers and native thread archive or rename sync** are unavailable.
- **Side-by-side coexistence.** Registers under `antigravity-plus` with its own dialect ID and state directory (`~/.bb/plugin-data/bb-plugin-antigravity-plus`), so it coexists cleanly with BB `0.51+`'s built-in `acp-antigravity` provider and never disables it automatically on install. When both providers are active, a one-time dismissible notice checks your open non-archived `acp-antigravity` threads and offers a one-click option to hide the built-in provider (warning first if open built-in threads would pause replies until re-enabled). You can disable or re-enable built-in Antigravity anytime from **Settings -> Installed plugins -> Antigravity Provider +** (or BB's **Settings -> Providers**). If you previously enabled another plugin that wrote global `PreToolUse` entries into `~/.gemini/config/hooks.json` (for example `antigravity-pool`), remove those entries so they do not intercept tool calls in `antigravity-plus` threads.

| Problem | What to check |
| :--- | :--- |
| `agy` is missing or older than `1.5.0` | Click **Install** or **Update** in BB's provider panel, or run `agy update` on the host. |
| Sign-in missing or expired | Run `agy acp --login` on the agent host, then retry. |
| A quota or 5xx notice did not schedule a retry | Run `bb provider-retry explain <thread-id>`. Provider Retry skips quota resets beyond its `maximumWait` setting (6 hours by default), quota notices without a reset time, and threads that already exhausted 4 retries. Structured `4xx`/`501` and executor-init notices fail the turn in BB (`bad-request`, `unauthorized`, `unknown`, or `rate-limit` for `429` without a quota snapshot) so the error appears in chat and the sidebar while Provider Retry declines automatic retries (`not-retryable`, or `no-rate-limit-state` for `429` without a quota window). |
| Switched accounts via interactive `/login` | Run `bb antigravity-plus reload-auth` (or re-run `agy acp --login`) so loaded workers and usage caches pick up the new account. |
| `Cannot find module .../plugin-host-artifacts/antigravity-plus/.../host.mjs` after a plugin upgrade | Threads started on `v0.2.11` or earlier (or left idle for over 30 days on an older build) can still point at an artifact directory BB removed on upgrade. Stop and resume the affected thread (`bb thread stop <thread-id>`, then send a message) or restart BB to move it onto the reload-safe `v0.2.12+` bridge. Conversation history stays intact. |
| Need to isolate proxy behavior | Set `BB_AGY_ACP_PROXY=0` to connect directly to `agy acp` and compare. |

<details>
<summary><strong>Architecture and development</strong></summary>

### How it works

```text
BB thread -> Antigravity Provider + host -> BB shared ACP bridge -> ACP proxy -> agy acp
                                         \-> Host RPCs (readSwarmBoard, readSwarmScreenshot, readAuthStateStamp) -> Swarm tab & usage cache
```

On BB `0.51+`, `dialect.ts` sends initial `session/new` system prompts directly over `_meta.antigravity.systemPrompt.append`, and on `agy 1.5.23+` tip forking passes through native `session/fork`. The ACP proxy runs inside the plugin's host module to capture and refresh instructions across resumes and forks, sync persisted workspace directories in `trajectory_metadata_blob` when a thread moves directories, provide prompt-lift and SQLite fork fallbacks on older hosts or CLIs, detect `/compact` failures, retry busy prompts, and send one follow-up prompt after a denied permission request so the agent explains what it needed instead of ending the turn silently. It prunes stored instructions only for deleted conversations in the active app data directory. Set `BB_AGY_ACP_PROXY=0` in the host environment (`bb machine env`) to connect directly to `agy acp` for troubleshooting.

### Local development checks

Requires Node.js 22.18+ or Node.js 24.

```sh
npm ci --ignore-scripts
bb plugin types --check .
npm run check
npm test
npm run build
npm run check:release
npm run smoke -- --modes --usage --projects
npm pack --dry-run --ignore-scripts
```

CI runs the tests with an isolated home and checks that they never create `.bb` there. The release check runs the pinned SDK validators against the provider declaration and settings. The live `--usage` smoke check requires a signed-in `agy` and verifies the CLI version and at least one quota window.

</details>

## License

Licensed under the [MIT License](LICENSE). Independent of Google and BB. See [CONTRIBUTING.md](CONTRIBUTING.md) before opening issues or pull requests.
