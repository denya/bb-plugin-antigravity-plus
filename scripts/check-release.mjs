import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { findSubprocessPolicyViolations } from "./subprocess-policy.mjs";
import { findFileReadPolicyViolations } from "./file-read-policy.mjs";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerSettingDescriptors, validatePluginProviderDeclaration } from "@get-bb/plugin-sdk/internal/host-policy";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BANNED_MARKETPLACE_WORDS =
  /\b(powerful|seamless|easy|simple|fast|best|modern|beautiful|robust|intuitive|first-class)\b/gi;

const failures = [];
function fail(message) {
  failures.push(message);
}

function readUtf8(relPath) {
  return readFileSync(join(ROOT, relPath), "utf8");
}

function collectRuntimeModules(entryModules, { onCycle } = {}) {
  const visited = new Set();
  const activeStack = [];
  function walk(mod) {
    if (!mod || !existsSync(join(ROOT, mod))) return;
    const cycleStart = activeStack.indexOf(mod);
    if (cycleStart !== -1) {
      onCycle?.([...activeStack.slice(cycleStart), mod]);
      return;
    }
    if (visited.has(mod)) return;
    visited.add(mod);
    activeStack.push(mod);
    const source = readUtf8(mod);
    for (const match of source.matchAll(/from\s+["']\.\/([^"']+\.tsx?)["']/g)) {
      if (match[1]) walk(match[1]);
    }
    activeStack.pop();
  }
  for (const entryMod of entryModules) walk(entryMod);
  return [...visited].sort();
}

const importHome = mkdtempSync(join(tmpdir(), "agy-import-check-"));
try {
  const env = { ...process.env, HOME: importHome, USERPROFILE: importHome };
  delete env.BB_ANTIGRAVITY_TASK_STATE_DIR;
  const runtimeModules = collectRuntimeModules(["server.ts", "host.ts"]).filter(mod => mod.endsWith(".ts"));
  execFileSync(process.execPath, [
    "--experimental-strip-types", "--input-type=module", "-e",
    `for (const mod of ${JSON.stringify(runtimeModules)}) await import("./" + mod);`,
  ], { cwd: ROOT, env, timeout: 5_000, killSignal: "SIGKILL", stdio: "pipe" });
  if (existsSync(join(importHome, ".bb"))) fail("Importing runtime modules created .bb in the isolated home");
} catch (error) {
  fail(`Runtime import subprocess must exit cleanly within 5s (${error.code ?? error.status ?? error.signal})`);
} finally {
  rmSync(importHome, { recursive: true, force: true });
}

if (failures.length) {
  for (const issue of failures) console.error(issue);
  process.exit(1);
}

const { default: plugin } = await import("../server.ts");

// 1. Runtime inspection of server.ts settings + provider registration + CLI + env contribution + RPC contracts
let definedSettings = {};
let registeredProvider = null;
let contributedEnvProviderId = null;
let contributedEnvResolver = null;
let registeredCli = null;
const registeredRpcMethods = new Set();
let startupCalledSetEnabled = false;
await plugin({
  settings: {
    define(descriptors) {
      definedSettings = descriptors;
      return { get: async () => ({}), onChange() {} };
    },
  },
  providers: {
    register(value) {
      registeredProvider = value;
      return { dispose() {} };
    },
    experimental_contributeEnv(providerId, resolver) {
      contributedEnvProviderId = providerId;
      contributedEnvResolver = resolver;
    },
  },
  cli: {
    register(registration) {
      registeredCli = registration;
    },
  },
  rpc: {
    register(contract, handlers) {
      for (const name of Object.keys(handlers)) {
        if (!(name in contract)) fail(`server.ts registered RPC handler "${name}" missing from its contract`);
        if (registeredRpcMethods.has(name)) fail(`server.ts registered duplicate RPC method "${name}"`);
        registeredRpcMethods.add(name);
      }
    },
    experimental_invalidate() {},
  },
  events: {
    on() {},
  },
  sdk: {
    providers: {
      async catalog() {
        return [];
      },
      async setEnabled() {
        startupCalledSetEnabled = true;
        return [];
      },
    },
  },
});

if (startupCalledSetEnabled) {
  fail("server.ts must never call bb.sdk.providers.setEnabled during startup");
}
for (const method of ["getBuiltinProviderStatus", "setBuiltinProviderEnabled", "dismissBuiltinProviderNotice"]) {
  if (!registeredRpcMethods.has(method)) {
    fail(`server.ts did not register coexistence RPC method "${method}"`);
  }
}

if (!registeredProvider) {
  fail("server.ts did not register a provider");
}
if (registeredProvider && (contributedEnvProviderId !== registeredProvider.id || typeof contributedEnvResolver !== "function")) {
  fail(`server.ts contributed env for "${contributedEnvProviderId}" with resolver ${typeof contributedEnvResolver}, expected "${registeredProvider.id}" and function`);
}
if (
  !registeredCli ||
  registeredCli.name !== registeredProvider?.id ||
  registeredCli.rendersHelp !== true ||
  !registeredCli.commands?.some((cmd) => cmd.name === "reload-auth") ||
  !registeredCli.commands?.some((cmd) => cmd.name === "status")
) {
  fail("server.ts did not register the antigravity-plus CLI with name, rendersHelp=true, reload-auth, and status");
}
try {
  if (registeredProvider) validatePluginProviderDeclaration(registeredProvider);
  registerSettingDescriptors({}, definedSettings);
} catch (error) {
  fail(`SDK rejected the provider declaration or settings: ${error.message}`);
}

const settingKeys = Object.keys(definedSettings);
const pkg = JSON.parse(readUtf8("package.json"));
const entry = JSON.parse(readUtf8("docs/marketplace-entry.template.json"));
const readme = readUtf8("README.md");
const overview = readUtf8("PLUGIN_OVERVIEW.md");
const security = readUtf8("SECURITY.md");
const review = readUtf8("docs/REVIEW.md");
const features = readUtf8("docs/FEATURES.md");
const release = readUtf8("docs/RELEASE.md");
const skill = readUtf8("skills/antigravity-plus/SKILL.md");
const usageSrc = readUtf8("usage.ts");
const smokeSrc = readUtf8("scripts/smoke.mjs");
const license = readUtf8("LICENSE");

// 2. Settings parity across code and docs
for (const key of settingKeys) {
  for (const [label, content] of [
    ["README.md", readme],
    ["SECURITY.md", security],
    ["skills/antigravity-plus/SKILL.md", skill],
  ]) {
    if (!content.includes(`\`${key}\``)) {
      fail(`Setting "${key}" from server.ts is not documented in ${label}`);
    }
  }
}

// Guard against removed/retired setting names lingering in user-facing docs
for (const retired of ["processPerSession", "autoApprove", "promptOnSandboxEscape"]) {
  if (!settingKeys.includes(retired)) {
    for (const [label, content] of [
      ["README.md", readme],
      ["PLUGIN_OVERVIEW.md", overview],
      ["docs/FEATURES.md", features],
      ["SECURITY.md", security],
      ["skills/antigravity-plus/SKILL.md", skill],
    ]) {
      if (content.includes(`\`${retired}\``)) {
        fail(`Retired setting "\`${retired}\`" still appears in ${label}`);
      }
    }
  }
}

// 3. Name, ID, version, repo, icon hash, and license checks
if (pkg.bb?.name !== registeredProvider?.displayName) {
  fail(`package.json bb.name (${pkg.bb?.name}) !== server.ts displayName (${registeredProvider?.displayName})`);
}
if (pkg.bb?.name !== entry.displayName) {
  fail(`package.json bb.name (${pkg.bb?.name}) !== marketplace entry displayName (${entry.displayName})`);
}
if (entry.id !== registeredProvider?.id) {
  fail(`marketplace entry id (${entry.id}) !== server.ts provider id (${registeredProvider?.id})`);
}
if (pkg.repository?.url !== entry.source?.git?.url) {
  fail(`package.json repository.url (${pkg.repository?.url}) !== marketplace source.git.url (${entry.source?.git?.url})`);
}
if (
  !smokeSrc.includes("version: manifest.version") &&
  !smokeSrc.includes(`version: '${pkg.version}'`) &&
  !smokeSrc.includes(`version: "${pkg.version}"`)
) {
  fail(`scripts/smoke.mjs clientInfo.version does not use manifest.version or match package.json version (${pkg.version})`);
}
if (!license.includes(pkg.author)) {
  fail(`LICENSE does not include package.json author "${pkg.author}"`);
}
function isValidIsoCalendarDate(value) {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === day;
}
if (!isValidIsoCalendarDate(pkg.releasedAt)) {
  fail(`package.json releasedAt must be a valid YYYY-MM-DD calendar date (got "${pkg.releasedAt}")`);
}

function parseSemverParts(raw) {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(String(raw ?? "").trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

function satisfiesRange(version, range) {
  const actual = parseSemverParts(version);
  if (!actual || typeof range !== "string" || !range.trim()) return false;
  const parts = range.trim().split(/\s+/);
  for (const part of parts) {
    const match = /^(>=|<=|>|<|=)?(\d+(?:\.\d+){0,2})$/.exec(part);
    if (!match) return false;
    const op = match[1] ?? "=";
    const bound = parseSemverParts(match[2]);
    if (!bound) return false;
    const cmp = compareSemver(actual, bound);
    if (op === ">=" && cmp < 0) return false;
    if (op === "<=" && cmp > 0) return false;
    if (op === ">" && cmp <= 0) return false;
    if (op === "<" && cmp >= 0) return false;
    if (op === "=" && cmp !== 0) return false;
  }
  return true;
}

const pinnedSdk = pkg.dependencies?.["@get-bb/plugin-sdk"];
const sdkEngineRange = pkg.engines?.bbPluginSdk;
if (typeof pinnedSdk !== "string" || !/^\d+\.\d+\.\d+$/.test(pinnedSdk)) {
  fail(`package.json dependencies["@get-bb/plugin-sdk"] must be an exact X.Y.Z pin (got "${pinnedSdk}")`);
} else if (!satisfiesRange(pinnedSdk, sdkEngineRange)) {
  fail(`Pinned @get-bb/plugin-sdk (${pinnedSdk}) does not satisfy engines.bbPluginSdk ("${sdkEngineRange}")`);
}
const installedSdkPkgPath = join(ROOT, "node_modules", "@get-bb", "plugin-sdk", "package.json");
if (typeof pinnedSdk === "string" && existsSync(installedSdkPkgPath)) {
  const installedSdk = JSON.parse(readFileSync(installedSdkPkgPath, "utf8")).version;
  if (installedSdk !== pinnedSdk) {
    fail(`Installed @get-bb/plugin-sdk (${installedSdk}) !== package.json pin (${pinnedSdk}); run npm install`);
  }
}

const iconHash = createHash("sha256").update(readFileSync(join(ROOT, "assets/icon.svg"))).digest("hex").slice(0, 8);
const expectedIconUrl = `./icons/${entry.id}-${iconHash}.svg`;
if (entry.icon?.url !== expectedIconUrl) {
  fail(`marketplace icon.url is "${entry.icon?.url}", expected "${expectedIconUrl}"`);
}

// 4. Marketplace overview, manifest metadata & description contract
if (overview.length > 2800) {
  fail(`PLUGIN_OVERVIEW.md is ${overview.length} chars (keep <= 2800 per bb-plugin-authoring; hard marketplace max is 4000)`);
}
if (/^#{1,2} /.test(overview.trimStart())) {
  fail("PLUGIN_OVERVIEW.md must lead with an outcome paragraph, not a '#' or '##' heading (BB renders '##' as a small uppercase section label)");
}
if (/^# /m.test(overview)) {
  fail("PLUGIN_OVERVIEW.md must not contain a level-1 '# ' heading");
}
if (/<[a-z][a-z0-9-]*[\s>]/i.test(overview)) {
  fail("PLUGIN_OVERVIEW.md must not contain raw HTML");
}
if (/^\|.+\|$/m.test(overview)) {
  fail("PLUGIN_OVERVIEW.md must not contain Markdown tables");
}
if (/!\[[^\]]*\]\([^)]+\)/.test(overview)) {
  fail("PLUGIN_OVERVIEW.md must not contain images");
}
if (/http:\/\//i.test(overview)) {
  fail("PLUGIN_OVERVIEW.md must use https:// links only");
}

for (const [label, content] of [
  ["package.json bb.description", String(pkg.bb?.description ?? "")],
  ["README.md", readme],
  ["PLUGIN_OVERVIEW.md", overview],
  ["docs/marketplace-entry.template.json", JSON.stringify(entry)],
]) {
  const banned = content.match(BANNED_MARKETPLACE_WORDS);
  if (banned?.length) {
    fail(`${label} contains banned buzzwords: ${[...new Set(banned)].join(", ")}`);
  }
  if (content.includes("—")) {
    fail(`${label} contains an em dash (—)`);
  }
}

const bbDesc = String(pkg.bb?.description ?? "").trim();
if (!bbDesc) {
  fail("package.json bb.description is required");
}
if (bbDesc !== String(entry.description ?? "").trim()) {
  fail("package.json bb.description does not match docs/marketplace-entry.template.json description");
}
const hook = `${bbDesc.split(". ")[0].replace(/\.$/, "")}.`;
if (bbDesc.length > 140) {
  fail(`package.json bb.description is ${bbDesc.length} chars (target <= 140)`);
}
if (hook.toLowerCase().startsWith("a plugin") || hook.toLowerCase().startsWith(entry.displayName.toLowerCase())) {
  fail(`marketplace description hook must start with a verb, not display name or "A plugin": "${hook}"`);
}

const DROPPED_KEYWORDS = new Set(["bb-plugin", "bb", "bb-plugins"]);
const pkgKeywords = Array.isArray(pkg.keywords) ? pkg.keywords : [];
if (!pkgKeywords.some((k) => typeof k === "string" && k.trim().toLowerCase() === "bb-plugin")) {
  fail('package.json keywords must include "bb-plugin" for marketplace self-publishing');
}
const derivedTags = [];
for (const kw of pkgKeywords) {
  if (typeof kw !== "string") continue;
  const tag = kw.trim().toLowerCase();
  if (DROPPED_KEYWORDS.has(tag)) continue;
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tag) || tag.length > 32) {
    fail(`invalid package.json keyword tag "${kw}"`);
    continue;
  }
  if (!derivedTags.includes(tag)) derivedTags.push(tag);
}
if (derivedTags.length === 0 || derivedTags.length > 10) {
  fail(`package.json derived marketplace tags must have 1 to 10 items (found ${derivedTags.length})`);
}
if (JSON.stringify(derivedTags) !== JSON.stringify(entry.tags ?? [])) {
  fail(`package.json derived tags (${derivedTags.join(", ")}) !== marketplace template tags (${(entry.tags ?? []).join(", ")})`);
}

// Validate bbMarketplace object against the get-bb/marketplace crawler schema
const ALLOWED_BB_MARKETPLACE_KEYS = new Set(["category", "secondaryCategories", "screenshots"]);
const market = pkg.bbMarketplace;
if (!market || typeof market !== "object" || Array.isArray(market)) {
  fail("package.json bbMarketplace object is required for self-published category and screenshots");
} else {
  const unknownKeys = Object.keys(market).filter((k) => !ALLOWED_BB_MARKETPLACE_KEYS.has(k));
  if (unknownKeys.length > 0) {
    fail(`package.json bbMarketplace has unknown keys: ${unknownKeys.join(", ")}`);
  }
  if (typeof market.category !== "string" || !market.category.trim()) {
    fail("package.json bbMarketplace.category is required");
  } else if (market.category !== entry.category) {
    fail(`package.json bbMarketplace.category (${market.category}) !== template category (${entry.category})`);
  }
  if (market.secondaryCategories !== undefined) {
    if (!Array.isArray(market.secondaryCategories) || market.secondaryCategories.length > 3) {
      fail("package.json bbMarketplace.secondaryCategories must be an array of at most 3 items");
    } else {
      if (new Set(market.secondaryCategories).size !== market.secondaryCategories.length || market.secondaryCategories.includes(market.category)) {
        fail("package.json bbMarketplace.secondaryCategories must be distinct from each other and from category");
      }
      if (JSON.stringify(market.secondaryCategories) !== JSON.stringify(entry.secondaryCategories ?? [])) {
        fail("package.json bbMarketplace.secondaryCategories does not match marketplace template");
      }
    }
  }
}

// 5. Screenshots validation (pure Node PNG header check, works on macOS/Linux/Windows)
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const marketScreenshots = Array.isArray(market?.screenshots) ? market.screenshots : [];
const declaredScreenshots = Array.isArray(entry.screenshots) ? entry.screenshots : [];
if (marketScreenshots.length === 0 || marketScreenshots.length > 6) {
  fail(`package.json bbMarketplace.screenshots must reference 1 to 6 screenshots (found ${marketScreenshots.length})`);
}
const invalidScreenshotEntries = marketScreenshots.filter((ref) => typeof ref !== "string" || !ref.trim());
if (invalidScreenshotEntries.length > 0) {
  fail("package.json bbMarketplace.screenshots entries must all be non-empty strings");
} else if (
  JSON.stringify(marketScreenshots.map((ref) => basename(ref))) !==
  JSON.stringify(declaredScreenshots.map((ref) => basename(String(ref))))
) {
  fail("package.json bbMarketplace.screenshots order/list does not match docs/marketplace-entry.template.json");
}

const screenshotDir = join(ROOT, "assets/screenshots");
const actualFiles = existsSync(screenshotDir)
  ? readdirSync(screenshotDir).filter((name) => !name.startsWith("."))
  : [];

for (const ref of marketScreenshots) {
  if (typeof ref !== "string") continue;
  if (!ref.startsWith("./assets/screenshots/") && !ref.startsWith("assets/screenshots/")) {
    fail(`bbMarketplace screenshot "${ref}" must be a relative path under assets/screenshots/`);
    continue;
  }
  const file = basename(ref);
  const abs = join(screenshotDir, file);
  if (!existsSync(abs)) {
    fail(`marketplace screenshot "${ref}" missing from assets/screenshots/${file}`);
    continue;
  }
  if (!readme.includes(`assets/screenshots/${file}`)) {
    fail(`screenshot assets/screenshots/${file} is not embedded in README.md`);
  }
  const stat = statSync(abs);
  if (stat.size > 2 * 1024 * 1024) {
    fail(`assets/screenshots/${file} is ${stat.size} bytes (max 2 MiB)`);
  }
  const buf = readFileSync(abs);
  if (file.endsWith(".png")) {
    if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
      fail(`assets/screenshots/${file} is not a valid PNG file`);
    } else {
      const width = buf.readUInt32BE(16);
      if (width < 1200) {
        fail(`assets/screenshots/${file} is ${width}px wide (marketplace requires >= 1200px)`);
      }
    }
  }
}

for (const file of actualFiles) {
  if (!marketScreenshots.some((ref) => basename(ref) === file)) {
    fail(`unreferenced screenshot file assets/screenshots/${file} (add to bbMarketplace.screenshots or delete)`);
  }
}

// 6. Stale upstream references and privacy leak scan on tracked docs/source
if (security.includes("ols-md/bb-plugin-antigravity") || security.includes("bb-plugin-antigravity/background-tasks.json")) {
  fail("SECURITY.md still contains stale upstream repo or state-dir reference");
}
if (release.includes("ols-md/bb-plugin-antigravity") || release.includes("antigravity-cli")) {
  fail("docs/RELEASE.md still contains stale upstream repo or antigravity-cli reference");
}
if (review.includes("antigravity-cli")) {
  fail("docs/REVIEW.md still references antigravity-cli");
}
if (usageSrc.includes("antigravity-cli")) {
  fail("usage.ts still contains stale antigravity-cli reference");
}

const trackedFiles = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" })
  .split(/\r?\n/)
  .filter(Boolean);

const agents = readUtf8("AGENTS.md");
if (agents.includes("—")) fail("AGENTS.md contains an em dash");
if (/(?:\/(?:Users|home)\/|[A-Za-z]:[\\/]Users[\\/])[^\s/\\]+/.test(agents)) {
  fail("AGENTS.md contains a local home path");
}

for (const rel of new Set([...trackedFiles, "AGENTS.md"])) {
  if (/\.(png|jpg|jpeg|webp|svg|ico)$/i.test(rel) || rel === "package-lock.json" || rel === "scripts/check-release.mjs") {
    continue;
  }
  const content = readUtf8(rel);
  const homeMatch = content.match(/(?:\/(?:Users|home)\/|[A-Za-z]:\\Users\\)([a-zA-Z0-9._-]+)/g) ?? [];
  for (const hit of homeMatch) {
    const parts = hit.split(/[\\/]/).filter(Boolean);
    const user = parts[parts.length - 1] ?? "";
    if (!["u", "user", "alice", "bob", "dev", "test", "example", "..."].includes(user.toLowerCase())) {
      fail(`Local home path "${hit}" found in ${rel}`);
    }
  }
  if (/[a-zA-Z0-9._%+-]+@(?!users\.noreply\.github\.com|example\.com)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/.test(content)) {
    fail(`Email address found in ${rel}`);
  }
}

if (execFileSync("git", ["ls-files", "dist/"], { cwd: ROOT, encoding: "utf8" }).trim()) {
  fail("Build outputs under dist/ must stay out of Git");
}

function stripComments(source) {
  return source.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
    (_, literal) => literal ?? " ");
}

for (const file of readdirSync(ROOT).filter(name => /\.(?:ts|tsx)$/.test(name))) {
  const rawSource = readUtf8(file);
  for (const violation of findSubprocessPolicyViolations(file, rawSource)) {
    fail(violation);
  }
  for (const violation of findFileReadPolicyViolations(file, rawSource)) {
    fail(violation);
  }
  const source = stripComments(rawSource);
  const readlineImport =
    /(?:\bfrom|\bimport)\s*["'](?:node:)?readline(?:\/promises)?["']|\b(?:import|require)\s*\(\s*["'](?:node:)?readline(?:\/promises)?["']\s*\)/.test(source);
  if (readlineImport) {
    fail(`${file} imports node:readline (splits JSON-RPC lines on U+2028/U+2029); use readNewlineLines from runtime-primitives.ts`);
  }
}

// 7. Package tarball hygiene
const npmCliPath = process.env.npm_execpath
  ?? (process.platform === "win32"
    ? [join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")].find(existsSync)
    : undefined);
const packJson = npmCliPath
  ? execFileSync(process.execPath, [npmCliPath, "pack", "--dry-run", "--ignore-scripts", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
    })
  : execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
      cwd: ROOT,
      encoding: "utf8",
    });
const packInfo = JSON.parse(packJson)[0];
const packedPaths = new Set((packInfo?.files ?? []).map((f) => f.path));

for (const required of ["LICENSE", "README.md", "PLUGIN_OVERVIEW.md", "SECURITY.md", "server.ts", "host.ts", "app.tsx"]) {
  if (!packedPaths.has(required)) {
    fail(`Required file "${required}" missing from npm pack output`);
  }
}
// Architectural fitness functions: every root .ts module imported by entrypoints must ship in npm pack,
// and the runtime module graph must stay acyclic.
const shippedModules = collectRuntimeModules(["server.ts", "host.ts", "app.tsx"], {
  onCycle(cycle) {
    fail(`Circular runtime module import detected: ${cycle.join(" -> ")}`);
  },
});
for (const mod of shippedModules) {
  if (!packedPaths.has(mod)) {
    fail(`Imported runtime module "${mod}" is missing from package.json "files" / npm pack output`);
  }
}
// Security boundary fitness check: pure auth, quota, and policy modules must never read file contents,
// spawn subprocesses, or touch OS keychains; pure no-I/O modules (quota-limit, subagents) must also
// stay completely free of node:fs imports.
const FORBIDDEN_AUTH_IMPORT_RE = /from\s+["'](?:node:)?child_process["']|["'](?:\/usr\/bin\/)?security["']/;
const FORBIDDEN_AUTH_CALL_RE = /\b(readFileSync|readFile|openSync|createReadStream|execFile|execFileSync|execSync|spawn|spawnSync)\s*\(/;
const FORBIDDEN_PURE_FS_IMPORT_RE = /(?:\bfrom|\bimport)\s*["'](?:node:)?fs(?:\/promises)?["']|\b(?:import|require)\s*\(\s*["'](?:node:)?fs(?:\/promises)?["']\s*\)/;
for (const authMod of ["auth-state.ts", "auth-reload.ts", "quota-limit.ts", "subagents.ts"]) {
  const srcNoComments = stripComments(readUtf8(authMod));
  const forbidden = srcNoComments.match(FORBIDDEN_AUTH_IMPORT_RE) ?? srcNoComments.match(FORBIDDEN_AUTH_CALL_RE);
  if (forbidden) {
    fail(`${authMod} violates zero-credential/no-subprocess boundary (matched "${forbidden[0]}")`);
  }
}
for (const pureMod of ["quota-limit.ts", "subagents.ts"]) {
  const srcNoComments = stripComments(readUtf8(pureMod));
  const fsImport = srcNoComments.match(FORBIDDEN_PURE_FS_IMPORT_RE);
  if (fsImport) {
    fail(`${pureMod} violates pure no-fs boundary (matched ${fsImport[0]})`);
  }
}
// Type-safety boundary fitness check (AGENTS.md): keep SDK-typed dialect, coexistence,
// transcript tracker, policy, quota, primitive, and Swarm board modules free of unchecked `as any` casts.
for (const typedMod of [
  "dialect.ts",
  "builtin-provider.ts",
  "auto-compaction.ts",
  "subagents.ts",
  "quota-limit.ts",
  "runtime-primitives.ts",
  "swarm-contract.ts",
  "swarm-board.ts",
  "swarm-view.ts",
]) {
  if (/\bas\s+any\b/.test(stripComments(readUtf8(typedMod)))) {
    fail(`${typedMod} contains unchecked "as any" cast; use SDK types or boundary validation`);
  }
}
// Browser bundle boundary fitness check: modules reachable from app.tsx must not import
// Node built-ins or host-only SDK entrypoints, and built dist/app.js must tree-shake server code.
const appModules = collectRuntimeModules(["app.tsx"]);
const FORBIDDEN_APP_IMPORT_RE =
  /(?:from\s+|import\s*\(?\s*)["'](?:node:[^"']+|(?:fs|fs\/promises|path|os|child_process|crypto|url|net|http|https|stream|readline|worker_threads|zlib|util)|@get-bb\/plugin-sdk\/host(?:\/[^"']+)?)["']/;
for (const mod of appModules) {
  const srcNoComments = stripComments(readUtf8(mod));
  const forbidden = srcNoComments.match(FORBIDDEN_APP_IMPORT_RE);
  if (forbidden) {
    fail(`Browser-reachable module ${mod} violates browser boundary (matched ${forbidden[0]})`);
  }
}
const appSource = stripComments(readUtf8("app.tsx"));
if (
  !/import\s+\w+\s+from\s+["']\.\/package\.json["']/.test(appSource) ||
  !/\bPLUGIN_VERSION\s*=\s*packageJson\.version\b/.test(appSource) ||
  !/\bPLUGIN_RELEASED_AT\s*=\s*packageJson\.releasedAt\b/.test(appSource)
) {
  fail("app.tsx must derive PLUGIN_VERSION and PLUGIN_RELEASED_AT from ./package.json instead of hardcoding");
}
const builtAppPath = join(ROOT, "dist/app.js");
if (existsSync(builtAppPath)) {
  const builtApp = readFileSync(builtAppPath, "utf8");
  if (/["']node:[a-z0-9_/-]+["']/.test(builtApp) || builtApp.includes("registerBuiltinProviderCoexistence")) {
    fail("Built dist/app.js leaked Node built-in references or server-only coexistence registration");
  }
  if (!builtApp.includes(`version:"${pkg.version}"`) && !builtApp.includes(`"${pkg.version}"`)) {
    fail(`Built dist/app.js does not contain package.json version "${pkg.version}"`);
  }
  if (
    typeof pkg.releasedAt === "string" &&
    !builtApp.includes(`releasedAt:"${pkg.releasedAt}"`) &&
    !builtApp.includes(`"${pkg.releasedAt}"`)
  ) {
    fail(`Built dist/app.js does not contain package.json releasedAt "${pkg.releasedAt}"`);
  }
}
// Host RPC contract fitness check: every method declared in hostContract must be implemented by host.ts.
const { hostContract } = await import("../swarm-contract.ts");
const { default: hostEntry } = await import("../host.ts");
for (const method of Object.keys(hostContract)) {
  if (typeof hostEntry?.handlers?.[method] !== "function") {
    fail(`host.ts is missing hostContract RPC handler "${method}"`);
  }
}
for (const path of packedPaths) {
  if (path.endsWith(".map") || path.startsWith(".env") || path.includes("scratch/") || path === "scripts/release.mjs") {
    fail(`Disallowed file "${path}" included in npm pack output`);
  }
}

if (failures.length > 0) {
  console.error(`Release check failed (${failures.length} issue${failures.length === 1 ? "" : "s"}):`);
  for (const issue of failures) {
    console.error(`  - ${issue}`);
  }
  process.exit(1);
}

console.log(
  `Release check passed: ${settingKeys.length} settings synced, ${declaredScreenshots.length} screenshots (>=1200px), icon ${iconHash}, overview ${overview.length}/4000 chars, ${packedPaths.size} tarball files.`,
);
