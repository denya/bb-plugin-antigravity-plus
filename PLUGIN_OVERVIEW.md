As of BB 0.52 (and `agy` 1.5.29), BB's built-in Antigravity ACP handles basic chat, `/compact`, `low` through `xhigh` reasoning, basic quotas, and forking, then leaves gaps in daily work. Token counts, quota/5xx retries, Auto, `/plan`, live checklists, `max` reasoning, and question cards are missing, instructions go stale on reload, and `/swarm` prints a dead `alt+s` hint.

Antigravity Provider + closes those gaps on your existing `agy` login, with no extra API keys. It installs side by side under `antigravity-plus` without touching existing threads, lets you hide built-in Antigravity in Plugin Settings, and never reads your credentials or keychain.

## Stop flying blind

- **See 5h and 7d quotas.** Track `Gemini` and `Claude/GPT` windows and reset times in Usage.
- **Track token and cache usage.** Feed per-step input, prompt-cache, and output tokens to BB's context ring.
- **Recover from quota limits and 5xx outages.** Provider Retry resumes turns after resets or server errors automatically.

## Use BB's native workflow

- **Work in Auto, `/plan`, and `max` reasoning.** Unlock native approvals, planning, and `ask_question` cards.
- **Follow progress in a live checklist.** Turn `update_steps` into BB's collapsible checklist and readable plan cards.
- **Watch `/swarm` live.** Follow a branching **Swarm** tree with models, reasoning, live activity, aligned wave bars, workstream filters, **Tasks** / **Feed** views, and board screenshots while keeping worker noise out of your thread.

## Keep threads, commands, and accounts intact

- **Fork, compact, and switch accounts.** Tip-fork threads, verify `/compact`, show auto-compaction cards, sync workspace moves, refresh instructions on resume/fork, and reload on `agy acp --login` (or `bb antigravity-plus reload-auth`).
- **Trust what commands are doing.** Show command summaries, **Outside of sandbox** badges, sandbox-only approval, background banners, and flat completed turns.
- **Manage `agy` inside BB.** Check sign-in without spending tokens, install or run `agy update`, and load enabled `agy` plugin skills in `/`.

## Permissions, requirements, and limits

**Accept edits** asks on non-edit requests, **Auto** escalates edge cases, **Full access** approves all requests, and `/plan` is guidance only. New threads inherit your [Antigravity CLI sandbox](https://antigravity.google/docs/sandbox/?tab=cli) unless toggled on.

Requires BB 0.50+, Node.js 22+, and signed-in `agy` 1.5.0+ on macOS, Linux, or Windows (verified up to BB 0.52 and `agy` 1.5.29; `1.5.4+` for Auto, `1.5.14+` for `/compact`, `1.5.18+` for `ask_question`, `1.5.23+` for native `session/fork`). Forks at the latest message only. Mid-thread rewind, message editing, service tiers, and archive or rename sync are unavailable.
