import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0" };

function git(...args) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

function run(command, args, commandEnv = env) {
  console.log(`$ ${[command, ...args].join(" ")}`);
  execFileSync(command, args, { cwd, env: commandEnv, stdio: "inherit" });
}

function verify() {
  const flags = new Set(process.argv.slice(2));
  for (const flag of flags) {
    if (flag !== "--allow-dirty" && flag !== "--smoke") throw new Error(`Unknown option ${flag}`);
  }
  if (git("status", "--porcelain=v1", "--untracked-files=all")) {
    if (!flags.has("--allow-dirty")) throw new Error("Working tree is dirty. Commit changes or pass --allow-dirty.");
    console.warn("Working tree is dirty. Preflight covers the current files.");
  }
  if (!/<(?:[^<>\s@]+@users\.noreply\.github\.com|noreply@[^<>\s@]+)>/i.test(git("var", "GIT_AUTHOR_IDENT"))) {
    throw new Error("Git author must use a noreply email.");
  }

  const { version, releasedAt } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(cwd, "package-lock.json"), "utf8"));
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) ||
      lock.version !== version || lock.packages?.[""]?.version !== version) {
    throw new Error("The package and both lockfile version fields must match a release version.");
  }
  const dateMatch = typeof releasedAt === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(releasedAt.trim()) : null;
  const dateCheck = dateMatch ? new Date(Date.UTC(Number(dateMatch[1]), Number(dateMatch[2]) - 1, Number(dateMatch[3]))) : null;
  if (
    !dateMatch || !dateCheck ||
    dateCheck.getUTCFullYear() !== Number(dateMatch[1]) ||
    dateCheck.getUTCMonth() !== Number(dateMatch[2]) - 1 ||
    dateCheck.getUTCDate() !== Number(dateMatch[3])
  ) {
    throw new Error(`package.json releasedAt must be a valid YYYY-MM-DD calendar date (got "${releasedAt}").`);
  }
  if (!git("tag", "--list", `v${version}`)) {
    const headDate = git("show", "-s", "--format=%cs", "HEAD");
    if (headDate && releasedAt < headDate) {
      throw new Error(`package.json releasedAt (${releasedAt}) is older than HEAD commit date (${headDate}); update releasedAt before tagging v${version}.`);
    }
  }
  if (git("ls-files", "dist/")) throw new Error("Git tracks files under dist/.");

  run("bb", ["plugin", "types", "--check", "."]);
  run("npm", ["run", "check"]);
  const isolatedHome = mkdtempSync(join(tmpdir(), "agy-release-test-"));
  try {
    const testEnv = { ...env, HOME: isolatedHome, USERPROFILE: isolatedHome };
    delete testEnv.BB_ANTIGRAVITY_TASK_STATE_DIR;
    run("npm", ["test"], testEnv);
    if (existsSync(join(isolatedHome, ".bb"))) throw new Error("Tests created .bb in the isolated home.");
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
  run("npm", ["run", "build"]);
  run("npm", ["run", "check:release"]);
  run("npm", ["audit", "--audit-level=low"]);
  run("git", ["diff", "--check"]);
  run("git", ["diff", "--cached", "--check"]);
  if (flags.has("--smoke")) run("npm", ["run", "smoke", "--", "--modes", "--usage"]);

  const tag = `v${version}`;
  console.log("Release preflight passed.");
  if (git("tag", "--list", tag)) {
    console.log(`Tag ${tag} already exists. Use a new version before running the release commands.`);
  }
  console.log([
    `git tag -a ${tag} -m "Release ${tag}"`,
    `git push origin main ${tag}`,
    `gh release create ${tag} --title "${tag}" --latest --notes "<release notes>"`,
    "bb plugin reload antigravity-plus",
  ].join("\n"));
}

try {
  verify();
} catch (error) {
  console.error(`Release preflight failed. ${error.message}`);
  process.exitCode = typeof error.status === "number" && error.status !== 0 ? error.status : 1;
}
