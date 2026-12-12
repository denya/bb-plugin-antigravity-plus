---
name: setup-local-qwen4-mac
description: Set up and run Qwen4-35B-A3B locally on an Apple Silicon Mac (Splash + DFlash2 or MLX) on port 8000 as an OpenAI-compatible endpoint with reasoning_effort="low" for the optional Layer 5 permission classifier in antigravity-plus.
---

# Run Local `Qwen4-35B-A3B` on Apple Silicon Mac (Optional Layer 5 Classifier)

This skill explains how to serve **`Qwen4-35B-A3B`** locally on macOS (Apple Silicon, 64–128 GB unified memory recommended) at `http://127.0.0.1:8000/v1/chat/completions` so `bb-plugin-antigravity-plus` can run Layer 5 permission classification locally (~150–300 ms, `$0`, 100% private — no file paths or client names leave your Mac).

> **Completely optional:** If you do not want to run a local model, disable Layer 5 with `bb machine env set BB_AGY_CLASSIFIER_SHADOW 0` — review the broader legacy allow rules before reverting.

## Hardware & Model Notes

- **Recommended model:** `Qwen4-35B-A3B` (35B MoE, 3B active parameters — runs at 100–200 tok/s on Apple Silicon M3/M4/M5 Max).
- **Critical finding:** Always call the classifier with **`reasoning_effort: "low"`** (already hardcoded in `permission-gate.ts`). Single-token `reasoning_effort: "none"` drops accuracy sharply on prompt injections and unseen attacks (16.9%–68% false allows vs **0.0% false allows** with `effort: "low"`).
- **RAM footprint:** ~20–28 GB for Q4/Q6 GGUF or 4-bit MLX (fits comfortably alongside BB and dev tools on 64–128 GB Macs).

## Option A: Splash + DFlash2 Speculative Decoding (GGUF, fastest)

1. Download `Qwen4-35B-A3B` (`UD-Q4_K_XL` or `UD-Q6_K` GGUF) and its optional `DFlash2` draft model into `~/llm-models/models/Qwen4-35B-A3B/`.
2. Launch Splash on `127.0.0.1:8000` (local-only, no web UI, `idle-release off` so there is no cold-start latency):
   ```sh
   export SPLASH_DATA_DIR="$HOME/llm-models/models/Qwen4-35B-A3B/.splash"
   export HF_HUB_OFFLINE=1

   python3 -m install.launcher serve \
     --model local/Qwen4-35B-A3B \
     --model-dir "$HOME/llm-models/models/Qwen4-35B-A3B/Qwen4-35B-A3B-UD-Q6_K-00001-of-00002.gguf" \
     --draft-model "$HOME/llm-models/models/Qwen4-35B-A3B/DFlash2" \
     --host 127.0.0.1 \
     --port 8000 \
     --offline \
     --language-only \
     --no-webui \
     --default-reasoning-effort none \
     --max-memory 48G \
     --max-context 128K \
     --max-concurrent-requests 3 \
     --max-cache-disk 0 \
     --idle-release off
   ```
   *(Passing `--default-reasoning-effort none` keeps regular dictation / chat calls ultra-fast while `permission-gate.ts` explicitly overrides `reasoning_effort: "low"` per request.)*

## Option B: `rapid-mlx` / `oMLX` / `llama-server` (Any OpenAI-Compatible Server)

Any local server exposing `POST /v1/chat/completions` on `127.0.0.1:8000` works:

```sh
# Example with rapid-mlx (4-bit MLX)
rapid-mlx serve qwen4-35b-a3b-4bit --host 127.0.0.1 --port 8000 --yes
```

If your server runs on another port or exposes a different model name, point `antigravity-plus` at it via BB machine env:

```sh
bb machine env set BB_AGY_CLASSIFIER_URL http://127.0.0.1:8000/v1/chat/completions
bb machine env set BB_AGY_CLASSIFIER_MODEL local/Qwen4-35B-A3B
```

## Optional: Keep It Running on Boot (macOS LaunchAgent)

Create `~/Library/LaunchAgents/com.user.qwen4-server.plist` pointing `ProgramArguments` at your launcher script with `RunAtLoad = true` and `KeepAlive = true`, then load it:

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.user.qwen4-server.plist
```

## Verify the Local Endpoint

```sh
curl -s http://127.0.0.1:8000/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{
    "model": "local/Qwen4-35B-A3B",
    "messages": [{"role": "user", "content": "Reply with one word: ALLOW or ASK. Command: git status"}],
    "reasoning_effort": "low",
    "max_tokens": 256,
    "temperature": 0
  }'
```

Expected: HTTP 200 with `"content": "ALLOW"` in ~150–300 ms.

## Verify active classification in BB

1. Ensure `BB_AGY_CLASSIFIER_SHADOW` is not set to `0`.
2. Reload the plugin: `bb plugin reload antigravity-plus`.
3. Trigger a gray-zone command in an `Approve for me` (`auto`) thread and inspect:
   ```sh
   tail -n 5 ~/.bb/plugins/antigravity-plus/logs/permission-gate.jsonl
   ```
   You should see `"layer":"layer5_qwen4_active"`, `"shadowVerdict":"allow"|"ask"`, `"shadowLatencyMs"`, and the BB resolution when confirmation was needed.
