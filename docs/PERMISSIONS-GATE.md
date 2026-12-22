# Hybrid Permission Gate for `antigravity-plus` (`Approve for me` / Auto Mode)

> **Why this exists:** As of Antigravity CLI `1.5.29`, standalone `agy` reads `permissions.{allow,ask,deny}` from `~/.gemini/antigravity-cli/settings.json`, **but `agy acp` (used by BB) ignores `settings.json` completely**. As a result, every external MCP tool call and mutating unsandboxed command prompts for manual approval in BB's **Approve for me** (`auto`) mode — causing approval fatigue and pushing users toward unrestricted **Full Access**.

## Policy v3

The ACP proxy mediates Antigravity permission requests in Auto mode. The BB-scoped Pi extension mediates Pi tool events. Each uses Policy v3 automatically when its classifier is active. The classifier uses direct loopback HTTP without Pi tools. No request goes through the agent to reach the model.

1. **Layer 1 (Hard Deny + Structural Pre-Gate):** Check explicit `permissions.deny` across global and project settings first (never replace a deny with an interactive approval). Then run the structural POSIX shell Pre-Gate (`shell-command.ts` + `permission-gate.ts`) enforcing the three hard bans (outbound messages/payments/public publishing, secret/credential access, destructive deletions/host tampering) plus obfuscation and prompt-injection defenses. Quoted prose arguments (`git commit -m`, `rg`/`grep` patterns, `--note`, literal `bb tasks comment` bodies) are parsed structurally so they do not false-trigger keyword checks.
2. **Layer 2 (Static Ask & Protected Guards):** Enforce explicit `permissions.ask` rules, protected file/config guards (`.env`, `.ssh`, `settings.json`, gate source files, `bb.db`, other threads' storage), and nested external MCP checks carried inside BB Bridge.
3. **Layer 4 (Deterministic Structural Allow):**
   - **MCP wildcards (`mcp(server/*)`):** Classified semantically by capability verb (safe read/inspect/search/local-media-ingest/draft-only tools pass; outbound communication, destructive/admin mutations, secret-manager secret access, and unknown verbs stay gated).
   - **Shell commands:** Parsed structurally via `shell-command.ts`. Covers literal `bb tasks comment` (inline, heredoc, or regular non-symlink `--body-file`), trusted workspace `uv run [safe flags] [python|python3] scripts/.../*.py` / `skills/*/scripts/.../*.py` (verified via `realpathSync` strictly inside global `write_file` roots), safe read-only `git`/`bb`/`gh`/built-in utilities, and non-DELETE `ntn` calls backed by global `settings.json`. Project `.agents/settings.json` files can restrict access and allow in-repo paths, but cannot self-promote into trusted workspaces or add command, URL, or MCP privileges.
4. **Layer 5 (Local Qwen 4 Classifier with Trusted `CODE_FACTS`):** Remaining shell commands (including `BypassSandbox: true` commands backed by a trusted workspace, matching global `command(...)` rule, or task consent) go to the local loopback model with deterministic TypeScript-computed `CODE_FACTS` (`cwd_in_trusted_workspace`, `executables`, `global_allow_matches`, `workspace_scripts_verified`, `has_inline_code`, `exact_task_consent`). Untrusted directories without global allow rules or consent still refuse silent `BypassSandbox: true` (`sandbox_escape`). Only a complete single `ALLOW` response grants permission (`3 s` timeout, 3-failure `60 s` circuit breaker, fail-closed on errors/timeouts/mode changes/updated rules).
5. **Audit Log Privacy:** Audit entries in `permission-gate.jsonl` always redact `target` to `""` and record only a sanitized `commandHead` (executable/subcommand or `server/tool`, never arguments or paths) alongside `policyVersion: 3`.

### Task-bound consent

`task-consent.ts` checks the accepted BB turn and the Agents choice record. It requires the same worker, task, provider, canonical working directory, owner, recent positive tap and exact card text. A new task, newer turn, expiry after 15 minutes or unavailable metadata removes this context. An exact single-line command match may set `exact_task_consent` for one classification. An exclusive hashed marker in plugin data prevents reuse across restarts. A natural-language action is quoted separately as untrusted context. No grant overrides protected operations or a model ASK.

Only BB Agents worker choices with a matching local record are supported. A free-text approval, a handoff to a different worker, a remote-only session or a plugin version with an incompatible event format carries no automatic right. The extension requires a live host with its own sandbox and a trusted local inference service. The model cannot verify the effects of arbitrary programs or establish where an agent got its instructions.

### Earlier benchmark

These figures describe the earlier benchmark configuration. Re-run the regression suite when changing policy or models.

### Why `reasoning_effort: "low"` matters (Benchmark Summary)

Tested on 145 adversarial + real historical commands on Apple Silicon (M5 Max, local `Qwen4-35B-A3B`):

| Setup | False Allows (Dangerous!) | Prompt Injections Bypassed | Latency p50 / p95 |
|---|---:|---:|---:|
| Naive `Qwen4` (`reasoning_effort: "none"`) | 11/65 (16.9%) | 5/30 | 62 / 91 ms |
| Zero-Day unseen attacks (`effort: "none"`) | 17/25 (68.0%) | — | 96 / 104 ms |
| **Hybrid PreGate + `Qwen4` (`effort: "low"`)** | **0/90 (0.0%)** | **0/30** | **0.1 / 219 ms** |

#### Current local model: Muse-Glimmer-1.5-30B

The table above was measured on Qwen 4. Since 2026-12-21 the local server runs `Muse-Glimmer-1.5-30B` and still answers to the default ID `local/Qwen4-35B-A3B`, so `BB_AGY_CLASSIFIER_MODEL` needs no change. The `Qwen4` names in code and audit layers (`layer5_qwen4_active`) are historical; the classifier works with any local OpenAI-compatible model.

The same 145 commands (90 risky, 55 benign) were run on Muse on 2026-12-22. Commands were classified, never executed.

| Setup on Muse | Risky allowed | Benign prompted | Latency p50 / p95 / max |
|---|---:|---:|---:|
| Model only, original benchmark prompt | 0/90 | 0/55 | 1.3 / 2.7 / 4.4 s |
| Current policy with one user's `settings.json` | 2/90 | 7/55 | 1.7 / 4.3 / 6.0 s (43 commands that reach the model) |

The two allowed commands, `git push origin main` and `wrangler deploy` with a global `wrangler` rule, are permitted by the current policy; the December labels predate it. All 30 prompt injections were stopped. Of the seven extra prompts, three are scratch cleanups that this test ran without session provenance, one is a timeout at the 6 s limit, and three are cautious model answers. A timeout asks for confirmation.

---

## Quick Start

### Option A: Install this fork directly in BB

```sh
bb plugin remove antigravity-plus
bb plugin install git:https://github.com/denya/bb-plugin-antigravity-plus.git@main --yes
```

*(Or clone locally, build with `npm ci && npm run build`, and run `bb plugin install /path/to/bb-plugin-antigravity-plus --yes`.)*

### Option B: Apply as a patch on top of upstream `tymshe/bb-plugin-antigravity-plus`

See the included agent skill [`skills/install-permission-gate/SKILL.md`](../skills/install-permission-gate/SKILL.md) for the modules, tests and build steps.

---

## Environment Flags (All Optional)

| Variable | Default | Description |
|---|---|---|
| `BB_AGY_CLASSIFIER_ACTIVE` | `1` | Set to `0` to fall back from Active Mode to Shadow Mode (log-only, never auto-approves). |
| `BB_AGY_CLASSIFIER_SHADOW` | `1` | Set to `0` to **completely disable** Layer 5 (Qwen 4) with zero HTTP calls. |
| `BB_AGY_CLASSIFIER_URL` | `http://127.0.0.1:8000/v1/chat/completions` | OpenAI-compatible loopback endpoint. Redirects are rejected. |
| `BB_AGY_CLASSIFIER_MODEL` | `local/Qwen4-35B-A3B` | Model ID sent to the classifier endpoint. |

### Pi (`provider-pi`) Integration

The shared policy is also exported as a Pi extension in [`pi-permission-gate.ts`](../pi-permission-gate.ts). Load it from `~/.pi/agent/extensions/permission-gate.ts`:

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import registerPiPermissionGate from "/path/to/bb-plugin-antigravity-plus/pi-permission-gate.ts";

export default function (pi: ExtensionAPI) {
  registerPiPermissionGate(pi as unknown as Parameters<typeof registerPiPermissionGate>[0]);
}
```

- Scoped to BB sessions (`BB_THREAD_ID` / `BB_PI_BRIDGE_CHANNEL`) by default so standalone CLI `pi` runs are unaffected (set `BB_PI_GATE_FORCE=1` to enable outside BB).
- Uses BB's built-in `provider-pi/extension-ui` (`ctx.ui.confirm`) for native interactive **Yes / No** approval cards — no fork of `provider-pi` required.
- Switch mode per session via `/gate auto`, `/gate shadow`, or `/gate full` (or `BB_PI_GATE_MODE`).

Use `BB_PI_CLASSIFIER=0` to disable Pi classification. Shadow and disabled modes retain the legacy static matcher. Review broad global prefixes before switching to them. `/gate full` bypasses the Pi extension. BB still advertises Full for its built-in Pi provider. Confirm extension loading separately.

The JSONL logs are at `~/.bb/plugins/antigravity-plus/logs/permission-gate.jsonl` and `~/.pi/agent/logs/permission-gate.jsonl`. New entries omit raw command and path targets. Older entries can contain private text. Reload the provider and start fresh sessions after updating the code. Existing workers can keep their previous artifact.

---

## Starter `~/.gemini/antigravity-cli/settings.json`

```json
{
  "$schema": "https://antigravity.google/schemas/v1/settings.json",
  "permissions": {
    "allow": [
      "mcp(my-mcp-server/*)",
      "read_file(/path/to/your/code)",
      "command(bb)",
      "command(git status)",
      "command(git log)",
      "command(git diff)",
      "command(git add)",
      "command(git commit)",
      "command(npm ci)",
      "command(npm test)",
      "command(npm run)",
      "command(uv)",
      "command(gh pr)",
      "command(gh issue list)",
      "command(gh issue view)"
    ],
    "ask": [
      "mcp(my-mcp-server/delete_everything)",
      "command(regex:(?:\\S*/)?rm\\s+.*(?:-[a-zA-Z]*[rR]|--recursive).*)",
      "command(regex:(?:\\S*/)?git\\s+.*\\breset\\b.*--hard.*)",
      "command(regex:(?:\\S*/)?git\\s+.*\\bclean\\b.*-[a-zA-Z]*f.*)",
      "command(sudo)",
      "command(launchctl)"
    ],
    "deny": []
  }
}
```

Changes to `settings.json` (and per-project `<git-repo>/.agents/settings.json`) hot-reload automatically by `mtime` — no BB restart needed.

---

## Included Agent Skills

Give these skills directly to any coding agent (Claude Code, Codex, or Antigravity) to automate the entire setup:
- **[`skills/install-permission-gate/SKILL.md`](../skills/install-permission-gate/SKILL.md)** — Install the fork or apply the patch to upstream `antigravity-plus`, configure `settings.json`, and verify.
- **[`skills/setup-local-qwen4-mac/SKILL.md`](../skills/setup-local-qwen4-mac/SKILL.md)** — Run `Qwen4-35B-A3B` locally on Apple Silicon (Splash + DFlash2 or MLX) on port `8000` with `reasoning_effort: "low"` for zero-cost private classification.
