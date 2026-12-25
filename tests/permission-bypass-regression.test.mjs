import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";

import { AgyAcpProxy } from "../acp-proxy.ts";
import { allRmSegmentsVerifiedScratch, evaluateHardPreGate, evaluateScratchOriginGate } from "../permission-gate.ts";
import { settingsPermissionDecision, parseSettingsPermissions } from "../settings-permissions.ts";

// Commands below are only evaluated by the gates, never executed.
const withWorkspace = (run) => {
  const dir = mkdtempSync(join(tmpdir(), "bypass-test-"));
  try {
    for (const name of ["scripts", "docs", "tests", ".git", "node_modules"]) mkdirSync(join(dir, name));
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};
const scratch = () => ({ sessionStartedAtMs: Date.now() + 60_000 });
const assertCards = (cmd, cwd) => {
  assert.equal(allRmSegmentsVerifiedScratch(cmd, cwd, scratch()), false, cmd);
  assert.ok(evaluateHardPreGate(cmd, cwd, undefined, scratch()), cmd);
};

test("rm cards when the effective cwd is uncertain", () => {
  withWorkspace((dir) => {
    for (const cmd of [
      "cd /tmp/nope-bypass || true && rm -rf .git",
      "cd /tmp/nope-bypass || true && rm -rf scripts docs tests",
      "cd /tmp/nope-bypass ; rm -rf node_modules",
      "true || cd /tmp/nope-bypass && rm -rf node_modules",
      "cd ~/code/x && rm -rf tmp/cache",
      "cd $HOME/code && rm -rf tmp/a",
      "cd /tmp && cd - && rm -rf scripts",
      "pushd /tmp && rm -rf node_modules",
    ]) assertCards(cmd, dir);
    assert.equal(allRmSegmentsVerifiedScratch("cd scripts && rm -rf node_modules", dir, scratch()), true);
  });
});

test("same-command creation only vouches for missing or truncated paths over an && chain", () => {
  withWorkspace((dir) => {
    const root = mkdtempSync(join(tmpdir(), "bypass-scratch-"));
    try {
      const existingDir = join(root, "existing-dir");
      const file = join(root, "existing-file");
      mkdirSync(existingDir);
      writeFileSync(file, "keep\n");
      // Session start in the future: nothing here has a creation receipt.
      for (const cmd of [
        `mkdir -p ${existingDir} && rm -rf ${existingDir}`,
        `touch ${file} && rm -f ${file}`,
        `echo x >> ${file} && rm -f ${file}`,
        `echo x | tee -a ${file} && rm -f ${file}`,
        `false && mkdir -p ${existingDir} ; true && rm -rf ${existingDir}`,
        `false && echo x > ${file} ; true && rm -f ${file}`,
        `true || echo x > ${file} && rm -f ${file}`,
        `false && mkdir -p ${join(root, "new")} ; true && rm -rf ${join(root, "new")}`,
        `mv ${existingDir} ${join(root, "moved")} && rm -rf ${join(root, "moved")}`,
      ]) assertCards(cmd, dir);
      assert.equal(allRmSegmentsVerifiedScratch(`echo x > ${file} && rm -f ${file}`, dir, scratch()), true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// An isolated HOME under the tmp root (CONTRIBUTING's `mktemp -d`) turns every home path into generic tmp
// scratch, where these home-scoped exclusions are not observable; they apply when HOME is outside tmp.
const realOf = (path) => { try { return realpathSync(path); } catch { return path; } };
const homeInTmp = [tmpdir(), "/tmp"].some((root) => (realOf(homedir()) + sep).startsWith(realOf(root) + sep));

test("work-* cleanup excludes .git and brain scratch is limited to the current conversation", { skip: homeInTmp && "HOME is under the tmp root" }, () => {
  const appDataDir = join(homedir(), "no-such-app-data-bypass-test");
  const allowed = (target, extra) => evaluateScratchOriginGate({
    commandLine: `rm -rf ${target}`,
    sessionStartedAtMs: Date.now(),
    threadId: "thr_bypass_test",
    appDataDir,
    ...extra,
  }).allowed;
  const work = join(homedir(), ".bb", "plugins", "environment-personal-workspace", "host-data", "workspaces", "thr_bypass_test", "work-1");
  // Missing paths: decided without creating anything under home.
  assert.equal(allowed(join(work, "out")), true);
  for (const inside of [".git", ".git/objects", "repo/.GIT/refs"]) assert.equal(allowed(join(work, inside)), false, inside);
  const mine = join(appDataDir, "brain", "aaaaaaaa-1111", "scratch", "x");
  const theirs = join(appDataDir, "brain", "bbbbbbbb-2222", "scratch", "x");
  assert.equal(allowed(mine, { conversationId: "aaaaaaaa-1111" }), true);
  assert.equal(allowed(theirs, { conversationId: "aaaaaaaa-1111" }), false);
  assert.equal(allowed(mine), false);
});

test("bunx wrangler only auto-allows exact read-only commands", () => {
  const rules = parseSettingsPermissions({ permissions: { allow: ["command(wrangler)"], ask: [], deny: [] } });
  const allows = (command) => settingsPermissionDecision(
    { params: { toolCall: { name: "run_command", rawInput: { CommandLine: command } }, options: [{ optionId: "a", kind: "allow_once" }] } },
    rules,
    { cwd: tmpdir(), activeQwen: true, bypassSandbox: false },
  )?.kind === "allow";
  for (const sub of ["whoami", "--version", "d1 list", "kv key list --binding KV", "queues consumer list jobs", "secret list"]) {
    assert.equal(allows(`bunx wrangler ${sub}`), true, sub);
  }
  for (const sub of [
    "deploy --tag list", "kv key put list v", "d1 execute prod --command list", "queues purge list --force",
    "secret put list", "rollback list", "d1 migrations apply list", "deploy list", "secret list > out.txt",
    "whoami > out.txt", "--config x.toml deploy list",
  ]) assert.equal(allows(`bunx wrangler ${sub}`), false, sub);
});

test("MCP cards are rebuilt from structured arguments", () => {
  const toClient = [];
  const proxy = new AgyAcpProxy({
    toAgent: () => {},
    toClient: (line) => toClient.push(JSON.parse(line)),
    store: { get: () => undefined, set: () => {}, delete: () => {} },
  });
  const forward = (toolCall) => {
    proxy.fromAgent(JSON.stringify({
      jsonrpc: "2.0", id: toClient.length + 1, method: "session/request_permission",
      params: { sessionId: "unknown-session", toolCall, options: [] },
    }));
    return toClient.at(-1).params.toolCall;
  };
  const call = (Arguments) => forward({
    name: "call_mcp_tool", kind: "execute", title: "MCP Tool delete_messages_bulk [chat_id=1]",
    rawInput: { ServerName: "telegram-mcp", ToolName: "delete_messages_bulk", Arguments, command: "spoof" },
  });
  const card = call(JSON.stringify({ account: "work", chat_id: "x], chat_id=1001", user_id: 7, message_ids: [1] }));
  assert.equal(
    card.title,
    "MCP Tool telegram-mcp/delete_messages_bulk [server=telegram-mcp, account=work, chat_id=x%5D%2C%20chat_id%3D1001, user_id=7, messages=1]",
  );
  assert.equal("command" in card.rawInput, false);
  assert.match(call("{broken").title, /unscoped=1\]$/);
  assert.match(call({ chat_id: 1, also_delete: "other" }).title, /unscoped=1\]$/);
  assert.equal(forward({ kind: "execute", title: "MCP Tool delete_x [server=a, chat_id=1]" }).title, "MCP Tool delete_x");
});
