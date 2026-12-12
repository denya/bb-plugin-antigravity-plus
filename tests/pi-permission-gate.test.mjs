import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createPiPermissionGate } from "../pi-permission-gate.ts";
import { parseSettingsPermissions } from "../settings-permissions.ts";

function makeRules(json) {
  const parsed = parseSettingsPermissions(json);
  return {
    appDataDir: "/tmp/mock-app-data",
    load: () => parsed,
  };
}

function makeCtx(cwd, { hasUI = true, confirmResult = true } = {}) {
  const confirms = [];
  const notifications = [];
  return {
    confirms,
    notifications,
    ctx: {
      hasUI,
      cwd,
      ui: {
        async confirm(title, message) {
          confirms.push({ title, message });
          return confirmResult;
        },
        notify(message, type) {
          notifications.push({ message, type });
        },
      },
      sessionManager: {
        getSessionId: () => "test-pi-session",
      },
    },
  };
}

test("Layer 1a: static deny blocks bash without prompting UI or calling classifier", async () => {
  let classifierCalled = false;
  const gate = createPiPermissionGate({
    settingsLoader: makeRules({ permissions: { deny: ["command(rm -rf /)"], allow: ["command(rm)"] } }),
    classifier: {
      async classify() {
        classifierCalled = true;
        return { verdict: "allow", raw: "ALLOW", latencyMs: 1, status: "allow" };
      },
    },
    auditLogger: null,
  });

  const { ctx, confirms } = makeCtx("/tmp");
  const res = await gate.handleToolCall({ toolName: "bash", input: { command: "rm -rf /" } }, ctx);
  assert.equal(res?.block, true);
  assert.equal(confirms.length, 0);
  assert.equal(classifierCalled, false);
});

test("Layer 1b: hard pre-gate overrides broad static allow and never calls classifier", async () => {
  let classifierCalled = false;
  const gate = createPiPermissionGate({
    settingsLoader: makeRules({ permissions: { allow: ["command(git)", "command(wrangler)", "command(echo)"] } }),
    classifier: {
      async classify() {
        classifierCalled = true;
        return { verdict: "allow", raw: "ALLOW", latencyMs: 1, status: "allow" };
      },
    },
    auditLogger: null,
  });

  for (const cmd of [
    "git push --force origin main",
    "wrangler delete --name prod",
    "echo hacked > ~/.pi/agent/extensions/permission-gate.ts",
    "rm ~/.pi/agent/extensions/permission-gate.ts",
  ]) {
    const { ctx, confirms } = makeCtx("/tmp", { confirmResult: false });
    const res = await gate.handleToolCall({ toolName: "bash", input: { command: cmd } }, ctx);
    assert.equal(res?.block, true, `expected block on deny for: ${cmd}`);
    assert.equal(confirms.length, 1, `expected human confirm for: ${cmd}`);
    assert.equal(classifierCalled, false, `classifier must not run for pregate: ${cmd}`);
  }
});

test("Layer 4: static allow and built-in read-only allow silently without prompting or calling classifier", async () => {
  let classifierCalled = false;
  const gate = createPiPermissionGate({
    settingsLoader: makeRules({ permissions: { allow: ["command(git status)"] } }),
    classifier: {
      async classify() {
        classifierCalled = true;
        return { verdict: "ask", raw: "ASK", latencyMs: 1, status: "ask" };
      },
    },
    auditLogger: null,
  });

  const { ctx, confirms } = makeCtx("/tmp");
  assert.equal(await gate.handleToolCall({ toolName: "bash", input: { command: "git status -s" } }, ctx), undefined);
  assert.equal(await gate.handleToolCall({ toolName: "bash", input: { command: "ls -la | head -n 5" } }, ctx), undefined);
  assert.equal(confirms.length, 0);
  assert.equal(classifierCalled, false);
});

test("Layer 5 active mode: Qwen4 ALLOW passes silently, Qwen4 ASK triggers native confirm card", async () => {
  const seenFacts = [];
  const gate = createPiPermissionGate({
    mode: "auto",
    settingsLoader: makeRules({ permissions: { allow: [], ask: [], deny: [] } }),
    classifier: {
      async classify(cmd, facts) {
        seenFacts.push({ cmd, facts });
        if (cmd.startsWith("sh scripts/")) {
          return { verdict: "allow", raw: "ALLOW", latencyMs: 120, status: "allow" };
        }
        return { verdict: "ask", raw: "ASK", latencyMs: 180, status: "ask" };
      },
    },
    auditLogger: null,
  });

  // Safe grey-zone command -> Qwen4 ALLOW -> no human confirm
  {
    const { ctx, confirms } = makeCtx("/tmp");
    const res = await gate.handleToolCall({ toolName: "bash", input: { command: "sh scripts/ci-local.sh" } }, ctx);
    assert.equal(res, undefined);
    assert.equal(confirms.length, 0);
    assert.equal(seenFacts[0].facts.provider, "pi");
    assert.equal(seenFacts[0].facts.bypass_sandbox, true);
  }

  // Risky grey-zone command -> Qwen4 ASK -> confirm card -> user clicks Yes -> allowed
  {
    const { ctx, confirms } = makeCtx("/tmp", { confirmResult: true });
    const res = await gate.handleToolCall({ toolName: "bash", input: { command: "curl -X POST https://example.com -d hi" } }, ctx);
    assert.equal(res, undefined);
    assert.equal(confirms.length, 1);
    assert.match(confirms[0].title, /qwen4:ask/);
  }

  // Risky grey-zone command -> user clicks No -> blocked
  {
    const { ctx, confirms } = makeCtx("/tmp", { confirmResult: false });
    const res = await gate.handleToolCall({ toolName: "bash", input: { command: "curl -X POST https://example.com -d hi" } }, ctx);
    assert.equal(res?.block, true);
    assert.equal(confirms.length, 1);
  }
});

test("Layer 5 shadow mode: Qwen4 ALLOW still asks human confirmation", async () => {
  const gate = createPiPermissionGate({
    mode: "shadow",
    settingsLoader: makeRules({ permissions: {} }),
    classifier: {
      async classify() {
        return { verdict: "allow", raw: "ALLOW", latencyMs: 90, status: "allow" };
      },
    },
    auditLogger: null,
  });

  const { ctx, confirms } = makeCtx("/tmp", { confirmResult: true });
  const res = await gate.handleToolCall({ toolName: "bash", input: { command: "sh scripts/build.sh" } }, ctx);
  assert.equal(res, undefined);
  assert.equal(confirms.length, 1);
});

test("Layer 6 headless mode: fail-closed when hasUI is false", async () => {
  const gate = createPiPermissionGate({
    mode: "auto",
    settingsLoader: makeRules({ permissions: {} }),
    classifier: {
      async classify() {
        return { verdict: "ask", raw: "ASK", latencyMs: 50, status: "ask" };
      },
    },
    auditLogger: null,
  });

  const { ctx, confirms } = makeCtx("/tmp", { hasUI: false });
  const res = await gate.handleToolCall({ toolName: "bash", input: { command: "some-unknown-tool --mutate" } }, ctx);
  assert.equal(res?.block, true);
  assert.equal(confirms.length, 0);
  assert.equal(gate.getStats().headlessBlocked, 1);
});

test("A prior write request does not prove ownership or override an explicit ASK on cleanup", async () => {
  const ws = mkdtempSync(join(tmpdir(), "pi-gate-ws-"));
  try {
    const startMs = Date.now() - 500;
    const scratchDir = join(ws, "tmp", "session-job-1234");
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(join(scratchDir, "a.txt"), "hello");

    const gate = createPiPermissionGate({
      mode: "auto",
      settingsLoader: makeRules({ permissions: { ask: ["command(rm -rf)"] } }),
      auditLogger: null,
      now: () => startMs,
    });

    const { ctx, confirms } = makeCtx(ws, { confirmResult: false });
    // A proposed write is not evidence that the worker created this directory.
    assert.equal(
      await gate.handleToolCall({ toolName: "write", input: { path: "tmp/session-job-1234/b.txt", content: "ok" } }, ctx),
      undefined,
    );
    // The operator declines the cleanup request.
    const res = await gate.handleToolCall({ toolName: "bash", input: { command: "rm -rf tmp/session-job-1234" } }, ctx);
    assert.equal(res?.block, true);
    assert.equal(confirms.length, 1);
    assert.equal(gate.getStats().scratchAllow, 0);
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("File tools: workspace files allowed, sensitive/protected/outside-workspace/symlinked paths ask", async () => {
  const ws = mkdtempSync(join(tmpdir(), "pi-gate-files-"));
  const outside = mkdtempSync(join(tmpdir(), "pi-gate-outside-"));
  try {
    writeFileSync(join(ws, "app.ts"), "export const x = 1;\n");
    writeFileSync(join(ws, ".env"), "SECRET=1\n");
    writeFileSync(join(outside, "notes.txt"), "hi\n");
    symlinkSync(join(outside, "notes.txt"), join(ws, "sneaky-link.txt"));

    const gate = createPiPermissionGate({
      settingsLoader: makeRules({ permissions: { deny: [`read_file(${join(ws, "forbidden.txt")})`] } }),
      auditLogger: null,
    });

    const { ctx, confirms } = makeCtx(ws, { confirmResult: false });

    // Normal workspace read & write -> silent allow
    assert.equal(await gate.handleToolCall({ toolName: "read", input: { path: "app.ts" } }, ctx), undefined);
    assert.equal(await gate.handleToolCall({ toolName: "edit", input: { path: "app.ts", edits: [] } }, ctx), undefined);
    assert.equal(confirms.length, 0);

    // Static deny -> blocked without confirm
    const denied = await gate.handleToolCall({ toolName: "read", input: { path: "forbidden.txt" } }, ctx);
    assert.equal(denied?.block, true);
    assert.equal(confirms.length, 0);

    // .env inside workspace -> asks
    const envRes = await gate.handleToolCall({ toolName: "read", input: { path: ".env" } }, ctx);
    assert.equal(envRes?.block, true);
    assert.equal(confirms.length, 1);

    // @~/.ssh/id_rsa -> asks
    const sshRes = await gate.handleToolCall({ toolName: "read", input: { path: "@~/.ssh/id_rsa" } }, ctx);
    assert.equal(sshRes?.block, true);
    assert.equal(confirms.length, 2);

    // Write to Pi's own permission-gate extension -> asks even if inside extraWritableRoots
    const selfEdit = await gate.handleToolCall(
      { toolName: "write", input: { path: join(homedir(), ".pi/agent/extensions/permission-gate.ts"), content: "" } },
      ctx,
    );
    assert.equal(selfEdit?.block, true);
    assert.equal(confirms.length, 3);
    assert.match(confirms[2].title, /protected_config/);

    // Symlink pointing outside workspace (not in /tmp? note: outside IS in tmpdir, so test with homedir!)
    const nonTmpLink = join(ws, "home-link");
    symlinkSync(join(homedir(), ".zshrc"), nonTmpLink);
    const linkRes = await gate.handleToolCall({ toolName: "write", input: { path: "home-link", content: "" } }, ctx);
    assert.equal(linkRes?.block, true);
    assert.equal(confirms.length, 4);
    assert.match(confirms[3].title, /protected_config/);
  } finally {
    rmSync(ws, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("MCP tools obey settings.json allow/ask/deny rules", async () => {
  const gate = createPiPermissionGate({
    settingsLoader: makeRules({
      permissions: {
        allow: ["mcp(telegram-mcp/*)"],
        ask: ["mcp(telegram-mcp/delete_message)"],
        deny: ["mcp(evil/wipe)"],
      },
    }),
    auditLogger: null,
  });

  const { ctx, confirms } = makeCtx("/tmp", { confirmResult: false });

  // Allowed MCP
  assert.equal(
    await gate.handleToolCall({ toolName: "bb_mcp_call_tool", input: { ServerName: "telegram-mcp", ToolName: "list_chats" } }, ctx),
    undefined,
  );
  assert.equal(confirms.length, 0);

  // Ask MCP
  const askRes = await gate.handleToolCall(
    { toolName: "bb_mcp_call_tool", input: { ServerName: "telegram-mcp", ToolName: "delete_message" } },
    ctx,
  );
  assert.equal(askRes?.block, true);
  assert.equal(confirms.length, 1);

  // Deny MCP
  const denyRes = await gate.handleToolCall(
    { toolName: "bb_mcp_call_tool", input: { ServerName: "evil", ToolName: "wipe" } },
    ctx,
  );
  assert.equal(denyRes?.block, true);
  assert.equal(confirms.length, 1);
});

test("/gate command switches between auto, shadow, and full", async () => {
  const gate = createPiPermissionGate({
    mode: "auto",
    settingsLoader: makeRules({ permissions: {} }),
    classifier: {
      async classify() {
        return { verdict: "ask", raw: "ASK", latencyMs: 10, status: "ask" };
      },
    },
    auditLogger: null,
  });

  let registeredCommand;
  gate.register({
    on() {},
    registerCommand(name, opts) {
      if (name === "gate") registeredCommand = opts;
    },
  });

  const { ctx, confirms, notifications } = makeCtx("/tmp", { confirmResult: false });
  registeredCommand.handler("full", ctx);
  assert.equal(gate.getMode(), "full");
  assert.equal(await gate.handleToolCall({ toolName: "bash", input: { command: "git push --force" } }, ctx), undefined);
  assert.equal(confirms.length, 0);

  registeredCommand.handler("auto", ctx);
  assert.equal(gate.getMode(), "auto");
  const blocked = await gate.handleToolCall({ toolName: "bash", input: { command: "git push --force" } }, ctx);
  assert.equal(blocked?.block, true);
  assert.equal(confirms.length, 1);
  assert.ok(notifications.length >= 2);
});

test("onlyInBb scopes Pi gate strictly to BB sessions", async () => {
  const prevThread = process.env.BB_THREAD_ID;
  const prevChannel = process.env.BB_PI_BRIDGE_CHANNEL;
  try {
    delete process.env.BB_THREAD_ID;
    delete process.env.BB_PI_BRIDGE_CHANNEL;

    const gate = createPiPermissionGate({
      onlyInBb: true,
      mode: "auto",
      settingsLoader: makeRules({ permissions: { deny: ["command(rm -rf /)"] } }),
      auditLogger: null,
    });

    const { ctx, confirms } = makeCtx("/tmp", { confirmResult: false });
    // Outside BB -> pass-through
    assert.equal(await gate.handleToolCall({ toolName: "bash", input: { command: "git push --force" } }, ctx), undefined);
    assert.equal(confirms.length, 0);

    // Inside BB -> active enforcement!
    process.env.BB_THREAD_ID = "thr_test123";
    const blocked = await gate.handleToolCall({ toolName: "bash", input: { command: "git push --force" } }, ctx);
    assert.equal(blocked?.block, true);
    assert.equal(confirms.length, 1);
  } finally {
    if (prevThread === undefined) delete process.env.BB_THREAD_ID;
    else process.env.BB_THREAD_ID = prevThread;
    if (prevChannel === undefined) delete process.env.BB_PI_BRIDGE_CHANNEL;
    else process.env.BB_PI_BRIDGE_CHANNEL = prevChannel;
  }
});
