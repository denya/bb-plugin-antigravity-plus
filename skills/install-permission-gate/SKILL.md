---
name: install-permission-gate
description: Install the hybrid permission gate for Antigravity Provider + (antigravity-plus) in BB — either from the denya/bb-plugin-antigravity-plus fork or by applying the patch to upstream tymshe/bb-plugin-antigravity-plus — and configure settings.json with active local Qwen 4 classification.
---

# Install Hybrid Permission Gate for `antigravity-plus`

Use this skill when the user wants BB's `antigravity-plus` provider to honor `~/.gemini/antigravity-cli/settings.json` (`permissions.{allow,ask,deny}`), per-project `<repo>/.agents/settings.json`, Layer 1 Hard Pre-Gate, task-bound consent and active local Qwen 4 classification in **Approve for me** (`auto`) mode.

## Path 1: Install the pre-patched fork (fastest)

```sh
# 1. Remove stock antigravity-plus (preserves threads; resets plugin settings to defaults)
bb plugin remove antigravity-plus

# 2. Install from GitHub fork branch
bb plugin install git:https://github.com/denya/bb-plugin-antigravity-plus.git@feat/settings-permissions --yes
```

Or clone locally so you can customize and rebuild:

```sh
git clone -b feat/settings-permissions https://github.com/denya/bb-plugin-antigravity-plus.git ~/code/bb-plugin-antigravity-plus
cd ~/code/bb-plugin-antigravity-plus
npm ci --no-audit --no-fund
npm run check && npm test && npm run build
bb plugin remove antigravity-plus
bb plugin install ~/code/bb-plugin-antigravity-plus --yes
```

## Path 2: Apply as a patch to upstream `tymshe/bb-plugin-antigravity-plus`

If you already maintain your own clone of `tymshe/bb-plugin-antigravity-plus`:

1. Fetch the fork branch and inspect the diff against `upstream/main`:
   ```sh
   git remote add gate-fork https://github.com/denya/bb-plugin-antigravity-plus.git
   git fetch gate-fork feat/settings-permissions
   git diff --stat main...gate-fork/feat/settings-permissions
   ```
2. Cherry-pick or copy the shared modules and tests:
   - `shell-command.ts` (structural quote-aware POSIX shell parser and privacy-safe command summarizer)
   - `settings-permissions.ts` (global + per-project `settings.json` parser, semantic MCP capability gating, trusted workspace script verifier, `CODE_FACTS` builder)
   - `permission-gate.ts` (Layer 1 Hard Pre-Gate, Layer 5 Qwen 4 classifier + redacted JSONL audit logger)
   - `acp-proxy.ts` (mode tracking + `session/request_permission` interception in `auto` mode)
   - `task-consent.ts`, `pi-permission-gate.ts`, `tests/permission-v2.test.mjs`, and `tests/permission-v3-regression.test.mjs`. Include runtime modules in the `package.json` files list.
   - `tests/settings-permissions.test.mjs` and `tests/permission-gate.test.mjs`
3. Verify and reload in BB:
   ```sh
   npm run check && npm test && npm run build
   bb plugin reload antigravity-plus
   ```

## Configure Permissions (`~/.gemini/antigravity-cli/settings.json`)

> **Important:** Antigravity protects `~/.gemini/antigravity-cli/settings.json` from direct agent edits. Generate a helper script or JSON snippet and ask the user to run it in their own terminal.

Minimum recommended starter structure:

```json
{
  "$schema": "https://antigravity.google/schemas/v1/settings.json",
  "permissions": {
    "allow": [
      "mcp(<server-name>/*)",
      "read_file(/absolute/path/to/code)",
      "command(bb)",
      "command(git status)",
      "command(git log)",
      "command(git diff)",
      "command(git add)",
      "command(git commit)",
      "command(npm ci)",
      "command(npm test)",
      "command(npm run)",
      "command(uv)"
    ],
    "ask": [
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

Per-project rules can be placed in `<git-repo>/.agents/settings.json` (only loaded inside real `.git` repos; global wildcards like `command(*)` and `mcp(*)` are stripped from project files).

## Optional Modules (Environment Variables via `bb machine env`)

- **Run WITHOUT Qwen 4 (static + PreGate only):**
  ```sh
  bb machine env set BB_AGY_CLASSIFIER_SHADOW 0
  ```
- **Use a custom OpenAI-compatible classifier endpoint:**
  ```sh
  bb machine env set BB_AGY_CLASSIFIER_URL http://127.0.0.1:8000/v1/chat/completions
  bb machine env set BB_AGY_CLASSIFIER_MODEL local/Qwen4-35B-A3B
  ```

Active Policy v3 is the default. Broad prefixes use the legacy matcher when Qwen is turned off. Cleanup requires confirmation in both providers.

## Verify Installation

1. Confirm BB runs the patched plugin:
   ```sh
   bb plugin list --json | grep -A 6 '"id": "antigravity-plus"'
   ```
2. Open a new BB thread on `antigravity-plus` in **Approve for me** (`auto`) mode and call an allowed MCP tool or `bb status` — it should complete with **0 approval prompts**.
3. Inspect the audit trail:
   ```sh
   tail -n 20 ~/.bb/plugins/antigravity-plus/logs/permission-gate.jsonl
   ```
