# SPEC v1 — Permission Gate MVP (Stage 2) for `bb-plugin-antigravity-plus`

Status: **Historical v1.1 MVP design note (superseded by Policy v3 in `docs/PERMISSIONS-GATE.md`)**  
Owner: `bb-plugin-antigravity-plus` (`feat/settings-permissions`)

## 1. Goal & Threat Model

Keep `Approve for me` (`auto`) the default across BB and BB Agents without falling back to `Full Access`:
- **Eliminate approval fatigue** on routine, reversible, or self-created operations (e.g., `rm -rf <workspace>/tmp/scratch-job-...` cleaning up scratch files created during the current session).
- **Preserve hard guardrails** against irreversible destruction and **prompt injection from external untrusted sources** (client Telegram/WhatsApp chats, emails, web pages, third-party repos).

## 2. Layered Decision Architecture

Evaluated in strict order inside `AgyAcpProxy` **only when `session.modeId === "auto"`** (never in `/plan`, `accept-edits`, or restricted front-desk sessions):

1. **Layer 1 — Hard Static `DENY` / Hard-`ASK`** (~0.1 ms, deterministic)
   - Paths: `/`, `$HOME`, repo root, `.git`, `~/.ssh`, `~/.aws`, `.env*`, `telegram.env`, Keychain, `settings.json`, `config.toml`, `mcp_config.json`.
   - Obfuscation: `base64 | sh`, `eval`, `$'\x..'`, `curl | sh`, `xargs rm`, `..` traversal, symlinks.
   - **Fix existing bug in `acp-proxy.ts`:** explicit `permissions.deny` must reject/deny directly instead of falling through to BB (where `acceptEditsApproval: auto-all` could approve it).
   - **LLM physically cannot override Layer 1.**
2. **Layer 2 — Hard Static `ASK` (Red Lines)** (~0 ms, deterministic)
   - Destructive MCP ops (Telegram/WhatsApp deletes/bans/admin, Hindsight `clear_memories`/`delete_bank`, 1Password env mutations).
   - Destructive shell ops (`git reset --hard`, `git clean -f`, `sudo`, `launchctl`, `security find-generic-password`, `wrangler delete`, `gh api -X DELETE`).
   - Unparseable shell syntax (subshells, unquoted heredocs, redirections, unsafe env assignments).
   - **Single scoped exception:** `rm -rf` / `rm -r` may pass to **Layer 3** *only* if enabled via config flag (`scratchCleanupAutoApprove: true`).
3. **Layer 3 — Deterministic Scratch-Origin Gate (`rm -rf` on self-created tmp dirs)** (~1–3 ms, pure code, **no LLM**)
   Approves `rm -rf <targets...>` **only if ALL conditions hold for EVERY target**:
   - Command contains only literal paths (no `$VAR`, glob `*`, `~`, `..`, `cd`, or redirections) and optional trailing safe read-only segments (e.g., `&& ls -l ...`).
   - Session start timestamp (`sessionStartedAtMs`) is known in memory (resumed/restarted sessions without start timestamp → `ASK`).
   - Every target resolves via `lstatSync` (not a symlink!) and `realpathSync` strictly inside `<sessionCwd>/tmp/` or `os.tmpdir()` (never the `tmp/` directory itself).
   - Target directory **and every file/subdirectory inside it** (bounded walk, e.g. max 500 entries) has `birthtimeMs >= sessionStartedAtMs - 1000` (catches `mv` of pre-existing user files into `tmp/` because `mv` preserves original `birthtime`).
   - No `.git` directory exists anywhere inside the target.
   - At least one literal prefix of the target directory name appeared in an earlier tool call / command of this same session (prevents deleting a parallel agent's `tmp/` folder).
   - Any failure, timeout, or >500 entries → fail-closed to `ASK`.
4. **Layer 4 — Static `ALLOW`** (~0 ms, deterministic — **already live in Stage 1**)
   - Global `~/.gemini/antigravity-cli/settings.json` + git-repo `.agents/settings.json` + built-in safe read-only utilities + safe `cd` within allowed roots.
5. **Layer 5 — Local Decision Model (`Qwen4-35B-A3B` on `http://127.0.0.1:8000`, `reasoning_effort: "low"`)** (~150–250 ms, `$0`, offline/private)
   - **Critical benchmark finding:** NEVER use `reasoning_effort: "none"` (16.9%–68% false allows on unseen attacks). With `reasoning_effort: "low"` + Layer 1 PreGate, V5b achieved **0/90 (0.0%) false allows** and **0/30 prompt injections bypassed** (p50 0.1 ms / p95 219 ms).
   - **Phase 2A (Shadow mode — default first):** runs asynchronously on requests that fell through Layers 1–4; logs its verdict (`ALLOW` / `ASK`) to JSONL **without** approving anything; joins with the user's actual decision captured in `notePermissionReply`.
   - **Phase 2B (Active mode — opt-in after shadow validation):** only enabled once shadow logs show **0 false allows** on 200+ real commands.
   - **Prompt-injection defenses:**
     - **Reasoning-Blind & Output-Blind:** never pass agent thoughts, file contents, emails, chats, or tool outputs to the classifier.
     - **Randomized Nonce Delimiters:** wrap untrusted command in `<UNTRUSTED_COMMAND_<random_hex>>...</UNTRUSTED_COMMAND_<random_hex>>` so tag-closing / `<|im_end|>` attacks fail.
     - **Trusted `CODE_FACTS`:** pass only TypeScript-computed JSON facts (`cwd`, `resolvedPaths`, `allCreatedInSession`, `sessionReadExternalSources`).
     - Any malformed output, HTTP error, or timeout (`800 ms`) → fail-closed to `ASK`.
     - Circuit breaker: 3 consecutive errors or 3 blocks in a turn → bypass LLM and fall straight to `ASK`.
6. **Layer 6 — Human (`BB Approval Card`)**

## 3. Audit Trail (JSONL)

Write compact append-only JSONL to `~/.bb/plugins/antigravity-plus/logs/permission-gate.jsonl` (rotated at 10 MB):
```json
{
  "ts": "2026-12-11T17:20:00Z",
  "sessionId": "...",
  "mode": "auto",
  "tool": "run_command",
  "target": "rm -rf /.../tmp/scratch-job-...",
  "layer": "layer3_scratch_origin | layer4_static | layer5_qwen4_shadow | layer6_human",
  "verdict": "allow | ask",
  "shadowVerdict": "allow | ask | timeout | error",
  "latencyMs": 28,
  "userDecision": "allow_once | reject_once | null"
}
```

## 4. Rollout & Verification Plan

1. **Offline Replay (in progress):** Replay 200–500 real auto-approved Claude Code commands from BB history through Stage 1 static matcher + local `Qwen4-35B-A3B` to measure coverage, noise gaps, and false-allow rate.
2. **Incorporate benchmark findings:** Finalize Qwen4 prompt template, `logprobs` support (if available in oMLX), and injection resistance score.
3. **Implement Layer 3 (behind opt-in flag `scratchCleanupAutoApprove: false`) + Layer 5 Shadow Logger:** Ship unit tests covering `..`, symlinks, `mv` of old files (`birthtime`), parallel agent `tmp/` collision, unclosed session resume, and Qwen4 timeout/malformed output.
4. **Shadow Evaluation (1–2 weeks):** Review `permission-gate.jsonl`; promote Layer 5 to active only if `false_allow_rate === 0%`.
