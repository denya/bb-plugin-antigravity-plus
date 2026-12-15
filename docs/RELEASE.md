# Release and CI/CD playbook

This document defines the repeatable validation, release, and marketplace update workflow for **Antigravity Provider +** (`antigravity-plus`). Every check that caught drift during development is automated in `scripts/check-release.mjs` and runs on every PR and push to `main`.

## 1. Automated CI checks (every PR and push)

[`.github/workflows/checks.yml`](../.github/workflows/checks.yml) runs read-only checks in three jobs.

1. **Typecheck, tests, and release gate** (`ubuntu-latest` on Node 22 and 24, `macos-latest` on Node 24, and `windows-latest` on Node 24):
   - `npm ci --ignore-scripts`
   - `npm run check` (`tsc --noEmit`)
   - Isolated `npm test` runs with `BB_ANTIGRAVITY_TASK_STATE_DIR` unset and a fresh temporary `HOME` and `USERPROFILE`. CI fails if the tests create `.bb` there.
   - Committed-change whitespace check (`git diff --check <base>..HEAD` on PRs, `git show --check --format="" HEAD` on pushes).
   - `npm run check:release` (`scripts/check-release.mjs`), which enforces:
     - The SDK's `validatePluginProviderDeclaration` and `registerSettingDescriptors` accept the runtime provider declaration and settings.
     - Runtime setting keys in `server.ts` match `README.md`, `SECURITY.md`, and `skills/antigravity-plus/SKILL.md`, with no retired setting names left behind.
     - Display name, provider ID, version (`package.json` and `scripts/smoke.mjs`), repository URL, `LICENSE` author, `bb.description`, `keywords`, `bbMarketplace` (`category`, `secondaryCategories`, `screenshots`), and `assets/icon.svg` SHA-256 hash are valid and match `docs/marketplace-entry.template.json`.
     - `PLUGIN_OVERVIEW.md` leads with an outcome paragraph (no leading `#`/`##` heading), stays at or under 2,800 characters (hard marketplace max 4,000), has no `# ` H1 title, no raw HTML, no tables, no images, HTTPS links only, zero em dashes, and zero banned marketplace buzzwords. `package.json` `bb.description` stays at or under 140 characters.
     - Every screenshot in `package.json` `bbMarketplace.screenshots` exists in `assets/screenshots/`, is embedded in `README.md`, is at most 2 MiB, and is at least 1200 px wide (with no unreferenced leftover screenshots).
     - Zero local home paths (`/Users/...`, `/home/...`), personal email addresses, or stale upstream references in tracked files.
     - Every runtime `.ts` module reachable from `server.ts` and `host.ts` imports cleanly in a fresh Node process without creating `.bb` in an isolated home or leaving active timers or handles.
     - Plugin `.ts` and `.tsx` runtime files pass `scripts/subprocess-policy.mjs` (no shell-enabled subprocess calls such as `shell: true`, `exec`/`execSync`, dynamic `child_process` imports, or shell `-c`/`/c` flags, and explicit top-level `windowsHide: true` on every subprocess call), pass `scripts/file-read-policy.mjs` (no raw `readFileSync`/`readFile`/`openSync`/`open`/`openAsBlob`/`createReadStream` from `node:fs*` outside `runtime-primitives.ts` and `cli.ts`'s narrow `readFileSync` allowlist), contain no `node:readline` imports (which split JSON-RPC lines on `U+2028`/`U+2029`), derive the Settings footer version and `releasedAt` date in `app.tsx` and `dist/app.js` from `package.json`, pin `dependencies["@get-bb/plugin-sdk"]` cleanly against `engines.bbPluginSdk`, and keep `dist/` untracked in Git.
     - `npm pack --dry-run --ignore-scripts` contains all required entrypoints and excludes `.map`, `.env`, and scratch files.
   - `npm pack --dry-run --ignore-scripts`
2. **Dependency audit** (`ubuntu-latest` on Node 24):
   - `npm ci --ignore-scripts`
   - `npm audit --audit-level=low`
3. **Secret scan** (`ubuntu-latest`):
   - Pinned Gitleaks binary (`v8.30.1`, SHA-256 verified) scanning full Git history (`--redact`).

## 2. Local pre-release checklist (before tagging `vX.Y.Z`)

Run these steps on a machine with BB. The live checks also require a signed-in `agy` CLI.

1. **Sync BB SDK types and bump version (when cutting a new release):**
   ```sh
   bb plugin types .
   ```
   Update `version` and `releasedAt` (`YYYY-MM-DD`, verified by `scripts/check-release.mjs` and `scripts/release.mjs`) in `package.json` (`scripts/smoke.mjs` reads `manifest.version` automatically), and update `range` in `docs/marketplace-entry.template.json` if crossing a major/minor floor.
2. Run `npm run release:check` from a clean checkout to run the local preflight without changing Git or publishing. Add `-- --smoke` to include the signed-in CLI smoke check. To run the individual checks:
   ```sh
   bb plugin types --check .
   npm run check
   ISO_HOME=$(mktemp -d) && env -u BB_ANTIGRAVITY_TASK_STATE_DIR HOME="$ISO_HOME" USERPROFILE="$ISO_HOME" npm test && test ! -e "$ISO_HOME/.bb" && find "$ISO_HOME" -depth -delete
   npm run build
   npm run check:release
   npm run smoke -- --modes --usage
   git diff --check
   ```
   The live `--usage` check parses `agy --version`, validates the quota response with the SDK schema, and requires an `ok` result with at least one window. It uses the signed-in profile on the agent host.
3. **Install locally into BB and verify live surfaces:**
   ```sh
   bb plugin install --yes .
   bb provider models antigravity-plus --json
   ```
   Verify in BB Desktop:
   - Streaming reply, the `/plan` composer action, and reasoning levels (`low` through `max`).
   - Tip fork (`Fork`) and manual `/compact`.
   - `/swarm` run: Swarm side-panel tab auto-opens, composer pill toggles it, and swarm timeline cards render cleanly.
   - Provider maintenance (`health`, `usage`, `installation`) and Settings panel.
4. **Refresh screenshots whenever UI or Settings change:**
   - Capture tightly framed Retina images (`>= 1200px` wide, `<= 2 MiB` each) in a clean non-private workspace with empty margins, sidebars, and floating overlays removed so text stays readable inside BB's compact marketplace drawer.
   - Visually inspect every PNG before committing to confirm zero personal emails, local home paths, tokens, or unrelated thread titles.
   - Re-run `npm run check:release` to verify dimensions, file sizes, and `README.md` + `marketplace-entry.template.json` references.
5. **Check commit identity, tag immutably, and publish the GitHub Release:**
   ```sh
   git var GIT_AUTHOR_IDENT
   git status -s
   git tag -a vX.Y.Z -m "Release vX.Y.Z"
   git push origin main vX.Y.Z
   gh release create vX.Y.Z --title "vX.Y.Z" --latest --notes "<release notes>"
   ```
   Never move a published tag. Cut a patch version for follow-up fixes. Push the explicit `vX.Y.Z` tag (rather than `--follow-tags`) so older ancestor tags are not pushed unintentionally. When publishing releases that users on `v0.2.11` or earlier may upgrade to directly, include a one-line upgrade note reminding them to stop and resume pre-`v0.2.12` active threads (or restart BB once) if they hit `Cannot find module .../plugin-host-artifacts/antigravity-plus/.../host.mjs`.

## 3. Updating the BB Community marketplace

`antigravity-plus` is self-published through the automated [get-bb/marketplace](https://github.com/get-bb/marketplace) crawler because this repository is public, is not a GitHub fork, and carries the `bb-plugin` GitHub topic and `package.json` keyword.

When you push a new semver tag (`vX.Y.Z`), the marketplace crawler reads the new tag within about 30 minutes and verifies it in `index/v1/report.json`:

- `package.json` `bb.name` -> display name
- `package.json` `bb.description` -> card description (`<= 140` chars)
- `package.json` `bb.branding.icon` -> icon (`<= 256 KiB`)
- `package.json` `keywords` -> search tags (up to 10 kebab-case tags after `bb-plugin` is stripped)
- `package.json` `bbMarketplace` (`category`, `secondaryCategories`, `screenshots`) -> categories and screenshot gallery (first entry is the hero image; any unknown key or invalid screenshot skips the release update)
- `PLUGIN_OVERVIEW.md` -> long-form listing overview (`<= 2800` chars locally, hard marketplace max `4000`)

`get-bb/marketplace` runs live self-publishing, so the crawled listing replaces the legacy `entries/antigravity-plus.json` record automatically and no pull request to `get-bb/marketplace` is needed. Run `bb plugin publish --check .` before tagging to verify the release metadata and latest crawl status, and keep `docs/marketplace-entry.template.json` synced as a checked reference snapshot.
