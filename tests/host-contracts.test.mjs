import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  providerHealthResultSchema,
  providerInstallationRunResultSchema,
  providerInstallationStatusSchema,
} from '@get-bb/plugin-sdk/provider-bridge';
import { findEmptyLocalImageError, isSyntheticDefaultOnlyModelList } from '../host.ts';
import { BB_SUBAGENT_DELEGATION_INSTRUCTIONS } from '../subagents.ts';
import { sessionParams, setupFakeAgy, withHost } from './host-bridge-fixture.mjs';

const recorder = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
const fakeAcp = fileURLToPath(new URL('./fake-acp.mjs', import.meta.url));
const hostFile = fileURLToPath(new URL('../host.ts', import.meta.url));
const posix = { skip: process.platform === 'win32' };

function readRestores(path) {
  return readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    .filter(message => ['session/load', 'session/resume'].includes(message.method));
}

test('resume and auth reload forward enriched subagent instructions to the proxy worker', posix, async t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const recordPath = join(root, 'acp.jsonl');
  const base = sessionParams(root, 'subagent-resume');
  const pending = join(stateDir, 'acp-proxy', 'instructions', 'pending', 'subagent-resume.json');
  await withHost({ ...env, RECORD_FILE: recordPath }, async ({ call, waitFor }) => {
    const started = await call('thread/start', {
      ...base,
      options: {
        ...base.options,
        providerOptions: { ...base.options.providerOptions, subagentsDisabled: true },
      },
    });
    const providerThreadId = started.result?.providerThreadId;
    assert.ok(providerThreadId, JSON.stringify(started));
    assert.equal((await call('thread/stop', { threadId: base.threadId, providerThreadId: started.result.providerThreadId, intent: 'release', activeTurnId: null })).result?.ok, true);
    const restored = { ...base, providerThreadId };
    const resumed = await call('thread/resume', restored);
    assert.equal(resumed.result?.providerThreadId, providerThreadId, JSON.stringify(resumed));
    const instructionsAtResume = readRestores(recordPath).at(-1)?.params._meta?.antigravity?.systemPrompt?.append;
    assert.equal(instructionsAtResume, BB_SUBAGENT_DELEGATION_INSTRUCTIONS);
    assert.equal(existsSync(pending), false, 'proxy consumes the pending file');

    const turn = await call('turn/start', {
      ...restored,
      options: { ...base.options, envVars: { BB_ANTIGRAVITY_AUTH_EPOCH: 'test-auth-reload' } },
      clientRequestId: 'creq_23456789ab',
      input: [{ type: 'text', text: 'Continue' }],
    });
    assert.ok(turn.result, JSON.stringify(turn));
    await waitFor(message => message.params?.deltas?.some(delta => delta.kind === 'turn.boundary'));
    const restores = readRestores(recordPath);
    assert.equal(restores.length, 2);
    assert.equal(restores[1].params._meta?.antigravity?.systemPrompt?.append, BB_SUBAGENT_DELEGATION_INSTRUCTIONS);
    assert.equal(existsSync(pending), false);
  });
});

test('a throw after staging rolls back profile and auth state and allows the same thread to retry', posix, async t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const params = { ...sessionParams(root, 'retriable'), providerThreadId: 'legacy-session' };
  params.options.instructions = 'Keep this instruction.';
  const pending = join(stateDir, 'acp-proxy', 'instructions', 'pending', 'retriable.json');
  await withHost({ ...env, BB_TEST_THROW_AFTER_STAGING: '1' }, async ({ call }) => {
    const failed = await call('thread/resume', params);
    assert.deepEqual(failed.error, { code: -32000, message: 'Test forwarding failure after staging' });
    assert.equal(existsSync(pending), false, 'failed request leaves no staged launch record');
    const retry = await call('thread/resume', params);
    assert.equal(retry.result?.providerThreadId, params.providerThreadId, JSON.stringify(retry));
  });
});

test('unreadable and corrupt pending launches reject session/new and remove the file', posix, t => {
  const { root, env } = setupFakeAgy(t, recorder);
  const stateDir = join(root, 'instructions');
  const pendingDir = join(stateDir, 'pending');
  mkdirSync(pendingDir, { recursive: true });
  const file = join(pendingDir, 'retriable.json');

  function requestNewSession() {
    const result = spawnSync(process.execPath,
      ['--experimental-strip-types', hostFile, '--agy-acp-proxy', process.execPath, recorder], {
        env: { ...env, BB_AGY_ACP_PROXY_THREAD_ID: 'retriable', BB_AGY_ACP_PROXY_STATE_DIR: stateDir },
        input: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'session/new', params: { cwd: root, mcpServers: [] } }) + '\n',
        encoding: 'utf8',
        timeout: 15_000,
      });
    assert.equal(result.status, 0, result.stderr);
    return { reply: JSON.parse(result.stdout), stderr: result.stderr };
  }

  for (const createFile of [
    () => writeFileSync(file, '{bad JSON'),
    () => writeFileSync(file, JSON.stringify({ version: 1, requireRestore: 'true' })),
    () => symlinkSync(join(root, 'missing'), file),
  ]) {
    createFile();
    const { reply, stderr } = requestNewSession();
    assert.equal(reply.id, 9);
    assert.match(reply.error?.message, /Refusing to start an empty session/);
    assert.match(stderr, /requiring session restore/);
    assert.throws(() => lstatSync(file), { code: 'ENOENT' });
  }
  // Forward-compatible extra keys on version 1 do not lock out an older proxy.
  writeFileSync(file, JSON.stringify({ version: 1, instructions: 'Keep.', futureField: 123 }));
  assert.ok(requestNewSession().reply.result?.sessionId);
  assert.throws(() => lstatSync(file), { code: 'ENOENT' });
  assert.ok(requestNewSession().reply.result?.sessionId);
});

test('refused or throwing host requests do not stage approval or subagent policy', posix, t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const script = `
import assert from 'node:assert/strict';
import { experimental_providerBridge as bridge, interceptApproval } from './host.ts';
import { experimental_acpProviderBridge as sdkBridge } from '@get-bb/plugin-sdk/provider-bridge/acp';

const cwd = process.argv[1];
const dataDir = process.argv[2];
const out = [];
const replies = [];
const origWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = chunk => {
  for (const line of String(chunk).split('\\n').filter(Boolean)) out.push(JSON.parse(line));
  return true;
};

const approval = (threadId, id) => JSON.stringify({
  jsonrpc: '2.0', id, method: 'interaction/request',
  params: {
    threadId,
    payload: {
      kind: 'approval',
      reason: 'Run ls',
      availableDecisions: ['allow_once', 'deny'],
      subject: { kind: 'command', itemId: 'cmd-1', command: 'ls', actions: [], cwd, sessionGrant: null },
    },
  },
});
const subagentApproval = (threadId, id) => JSON.stringify({
  jsonrpc: '2.0', id, method: 'interaction/request',
  params: {
    threadId,
    payload: {
      kind: 'approval',
      reason: 'Spawn helper',
      availableDecisions: ['allow_once', 'deny'],
      subject: {
        kind: 'tool_use', itemId: 'sub-1', tool: 'invoke_subagent',
        presentation: { icon: { glyph: 'Bot' }, label: { pending: 'Running subagent', completed: 'Ran subagent' } },
      },
    },
  },
});

bridge.start({ dataDir });
const origForward = sdkBridge.handleLine;
sdkBridge.handleLine = line => replies.push(JSON.parse(line));

// 1. Refused request (BB_AGY_ACP_PROXY=0 with auth-epoch marker) must not turn on autoApprove or subagentsDisabled.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'thread/resume',
  params: {
    threadId: 'thr-refused', providerThreadId: 'sess-refused', cwd, instructionMode: 'append',
    options: {
      permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      envVars: { BB_AGY_ACP_PROXY: '0', BB_ANTIGRAVITY_AUTH_EPOCH: 'epoch-1' },
      providerOptions: {
        autoApprove: true, subagentsDisabled: true,
        acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] },
      },
    },
  },
}));
assert.ok(out.some(m => m.id === 1 && m.error), 'refused resume must emit JSON-RPC error');
assert.equal(interceptApproval(approval('thr-refused', 101)), false, 'refused resume must not enable autoApprove');
assert.equal(interceptApproval(subagentApproval('thr-refused', 102)), false, 'refused resume must not disable subagents');

// 2. Throw after commit during SDK forwarding must roll back approval and subagent policy.
sdkBridge.handleLine = () => { throw new Error('Simulated forward throw'); };
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 2, method: 'thread/resume',
  params: {
    threadId: 'thr-throw', providerThreadId: 'sess-throw', cwd, instructionMode: 'append',
    options: {
      permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: {
        autoApprove: true, subagentsDisabled: true,
        acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] },
      },
    },
  },
}));
sdkBridge.handleLine = line => replies.push(JSON.parse(line));
assert.ok(out.some(m => m.id === 2 && m.error?.message === 'Simulated forward throw'));
assert.equal(interceptApproval(approval('thr-throw', 201)), false, 'throwing resume must roll back autoApprove');
assert.equal(interceptApproval(subagentApproval('thr-throw', 202)), false, 'throwing resume must roll back subagentsDisabled');

// 3. Accepted thread/start enables policy; a later throwing turn/start restores prior policy; session.ended clears it.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 3, method: 'thread/start',
  params: {
    threadId: 'thr-live', cwd, instructionMode: 'append',
    options: {
      permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: {
        autoApprove: true, subagentsDisabled: true,
        acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] },
      },
    },
  },
}));
replies.length = 0;
assert.equal(interceptApproval(approval('thr-live', 301)), true, 'accepted thread/start enables autoApprove');
assert.equal(interceptApproval(subagentApproval('thr-live', 302)), true, 'accepted thread/start disables subagents');
await Promise.resolve();
assert.equal(replies.find(m => m.id === 301)?.result?.decision, 'allow_once');
assert.equal(replies.find(m => m.id === 302)?.result?.decision, 'deny');

sdkBridge.handleLine = () => { throw new Error('Turn forward throw'); };
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 31, method: 'turn/start',
  params: {
    threadId: 'thr-live', providerThreadId: 'sess-live', clientRequestId: 'creq_throw_1',
    input: [{ type: 'text', text: 'hi' }],
    options: {
      permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: { autoApprove: false, subagentsDisabled: false },
    },
  },
}));
sdkBridge.handleLine = line => replies.push(JSON.parse(line));
replies.length = 0;
assert.equal(interceptApproval(approval('thr-live', 303)), true, 'throwing turn/start preserves prior autoApprove');
assert.equal(interceptApproval(subagentApproval('thr-live', 304)), true, 'throwing turn/start preserves prior subagentsDisabled');
await Promise.resolve();
assert.equal(replies.find(m => m.id === 304)?.result?.decision, 'deny');

process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: { threadId: 'thr-live', deltas: [{ kind: 'session.ended' }] },
}) + '\\n');
assert.equal(interceptApproval(approval('thr-live', 305)), false, 'session.ended clears autoApprove');
assert.equal(interceptApproval(subagentApproval('thr-live', 306)), false, 'session.ended clears active subagent thread state');

bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 4, method: 'thread/start',
  params: {
    threadId: 'thr-close', cwd, instructionMode: 'append',
    options: {
      permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: {
        autoApprove: true,
        acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] },
      },
    },
  },
}));
assert.equal(interceptApproval(approval('thr-close', 401)), true);
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: {
    threadId: 'thr-close',
    deltas: [
      { kind: 'turn.open' },
      { kind: 'item.textDelta', key: { channel: 'assistant' }, channel: 'agentMessage', text: '⚠ Individual quota reached. Resets in 2h.' },
      { kind: 'item.textClose', key: { channel: 'assistant' }, channel: 'agentMessage' },
      { kind: 'turn.boundary', status: 'completed', claimIfIdle: true },
    ],
  },
}) + '\\n');
bridge.onClose();
assert.equal(interceptApproval(approval('thr-close', 402)), false, 'onClose disposes thread policy state');
const beforeAfterClose = out.length;
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: {
    threadId: 'thr-close',
    deltas: [
      { kind: 'turn.open' },
      { kind: 'item.textDelta', key: { channel: 'assistant' }, channel: 'agentMessage', text: 'Recovered.' },
      { kind: 'item.textClose', key: { channel: 'assistant' }, channel: 'agentMessage' },
      { kind: 'turn.boundary', status: 'completed', claimIfIdle: true },
    ],
  },
}) + '\\n');
const afterCloseDeltas = out.slice(beforeAfterClose).flatMap(m => m.params?.deltas ?? []);
assert.equal(afterCloseDeltas.some(d => d.kind === 'provider.rateLimits'), false, 'onClose must dispose quotaLimits tracker');
sdkBridge.handleLine = origForward;
origWrite('OK\\n');
`;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, root, stateDir], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test('thread/resume clears stale nativeAutoOffered before mapping permissionMode auto', posix, t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const script = `
import assert from 'node:assert/strict';
import { experimental_providerBridge as bridge } from './host.ts';
import { experimental_acpProviderBridge as sdkBridge } from '@get-bb/plugin-sdk/provider-bridge/acp';

const cwd = process.argv[1];
const dataDir = process.argv[2];
const forwarded = [];
const origWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = () => true;

bridge.start({ dataDir });
const origForward = sdkBridge.handleLine;
sdkBridge.handleLine = line => forwarded.push(JSON.parse(line));

// 1. Open thr-auto and emit its start reply + native auto capability delta.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'thread/start',
  params: {
    threadId: 'thr-auto', cwd, instructionMode: 'append',
    options: {
      permissionMode: 'auto', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: { acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] } },
    },
  },
}));
assert.equal(forwarded.at(-1).params.options.sessionOptions.mode, 'accept-edits', 'initial start falls back before auto is offered');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { providerThreadId: 'sess-auto' } }) + '\\n');
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: {
    threadId: 'thr-auto',
    deltas: [{
      kind: 'extension.state', extensionKind: 'bb/session-options',
      payload: { options: [{ id: 'mode', type: 'select', values: [{ id: 'accept-edits' }, { id: 'auto' }] }] },
    }],
  },
}) + '\\n');

// 2. turn/start on the active worker uses native auto once offered.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 2, method: 'turn/start',
  params: {
    threadId: 'thr-auto', providerThreadId: 'sess-auto', clientRequestId: 'creq_auto_1',
    input: [{ type: 'text', text: 'hello' }],
    options: {
      permissionMode: 'auto', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: {},
    },
  },
}));
assert.equal(forwarded.at(-1).params.options.sessionOptions.mode, 'auto', 'turn/start uses native auto while offered');

// 3. thread/resume without a prior thread/stop clears stale nativeAutoOffered before mapping mode.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 3, method: 'thread/resume',
  params: {
    threadId: 'thr-auto', providerThreadId: 'sess-auto', cwd, instructionMode: 'append',
    options: {
      permissionMode: 'auto', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: { acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] } },
    },
  },
}));
assert.equal(forwarded.at(-1).params.options.sessionOptions.mode, 'accept-edits', 'thread/resume must not reuse stale nativeAutoOffered');

// 4. If that thread/resume fails, the surviving active session still keeps its nativeAutoOffered capability.
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: -32000, message: 'resume failed' } }) + '\\n');
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 4, method: 'turn/start',
  params: {
    threadId: 'thr-auto', providerThreadId: 'sess-auto', clientRequestId: 'creq_auto_2',
    input: [{ type: 'text', text: 'after failed resume' }],
    options: {
      permissionMode: 'auto', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: {},
    },
  },
}));
assert.equal(forwarded.at(-1).params.options.sessionOptions.mode, 'auto', 'failed thread/resume must not clear surviving worker nativeAutoOffered');
sdkBridge.handleLine = origForward;
origWrite('OK\\n');
`;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, root, stateDir], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test('maintenance RPCs use the configured agy without ELECTRON_RUN_AS_NODE and only plan updates', posix, async t => {
  const { root, env } = setupFakeAgy(t, recorder);
  const logPath = join(root, 'probes.jsonl');
  const command = join(root, 'agy');
  writeFileSync(command, `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, electron: process.env.ELECTRON_RUN_AS_NODE ?? null }) + '\\n');
console.log(args[0] === '--version' ? 'agy 1.5.20' : 'not signed in');
`, { mode: 0o755 });
  const params = {
    cwd: root,
    envVars: { ELECTRON_RUN_AS_NODE: '1' },
    providerOptions: { acpLaunchSpec: { command: 'agy', displayName: 'Fake agy', args: ['acp'] } },
    checkUpdates: false,
  };
  await withHost({ ...env, ELECTRON_RUN_AS_NODE: '1' }, async ({ call }) => {
    const health = providerHealthResultSchema.parse((await call('provider/health', params)).result);
    assert.equal(health.health?.status, 'unauthenticated');
    const status = providerInstallationStatusSchema.parse((await call('provider/installation/status', params)).result);
    assert.equal(status.currentVersion, '1.5.20');
    const plan = providerInstallationRunResultSchema.parse((await call('provider/installation/run', { ...params, action: 'update' })).result);
    assert.equal(plan.available, true);
    assert.deepEqual(plan.command.args, ['update']);
  });
  const probes = readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(probes.map(probe => probe.args[0]), ['--version', 'usage', '--version', '--version']);
  assert.ok(probes.every(probe => probe.electron === null));
});

test('the registered SDK dialect preserves long command cards and honors the thread description setting', posix, async t => {
  const { root, env } = setupFakeAgy(t, fakeAcp);
  const expected = 'printf ' + 'a'.repeat(300);
  await withHost({ ...env, FAKE_ACP_SESSION_ID: 'command-wire-session' }, async ({ call, waitFor, messages }) => {
    for (const enabled of [true, false]) {
      const base = sessionParams(root);
      base.options.providerOptions.commandDescriptionsEnabled = enabled;
      const started = await call('thread/start', base);
      assert.equal(started.result?.providerThreadId, 'command-wire-session', JSON.stringify(started));
      const from = messages.length;
      const turn = await call('turn/start', {
        ...base,
        providerThreadId: started.result.providerThreadId,
        clientRequestId: enabled ? 'creq_23456789ab' : 'creq_3456789abc',
        input: [{ type: 'text', text: 'phantom-stdout-test long-command-test' }],
      });
      assert.ok(turn.result, JSON.stringify(turn));
      await waitFor(message => messages.indexOf(message) >= from &&
        message.params?.deltas?.some(delta => delta.kind === 'turn.boundary'));
      const close = messages.slice(from).flatMap(message => message.params?.deltas ?? [])
        .find(delta => delta.kind === 'item.close' && delta.item?.type === 'command');
      assert.equal(close?.item.command, expected);
      assert.equal(close.presentation.title, enabled ? 'Read upstream PR #31' : expected);
      assert.equal(close.presentation.detail, enabled ? expected.slice(0, 277) + '...' : undefined);
      assert.equal((await call('thread/stop', { threadId: base.threadId, providerThreadId: started.result.providerThreadId, intent: 'release', activeTurnId: null })).result?.ok, true);
    }
  });
});

test('host rejects 0-byte localImage attachments fail-closed with a clear filename error and allows recovery', posix, async t => {
  const { root, env } = setupFakeAgy(t, recorder);
  const recordPath = join(root, 'acp.jsonl');
  const emptyPng = join(root, 'IMG_0902-empty.PNG');
  const secondEmptyPng = join(root, 'IMG_0903-empty.png');
  const validPng = join(root, 'valid.png');
  const missingPng = join(root, 'missing.png');
  writeFileSync(emptyPng, Buffer.alloc(0));
  writeFileSync(secondEmptyPng, Buffer.alloc(0));
  writeFileSync(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const base = sessionParams(root, 'empty-image-guard');
  await withHost({ ...env, RECORD_FILE: recordPath }, async ({ call, waitFor, messages }) => {
    const startRejected = await call('thread/start', {
      ...base,
      input: [
        { type: 'text', text: 'Inspect these screenshots' },
        { type: 'localImage', path: validPng },
        { type: 'localImage', path: emptyPng },
      ],
    });
    assert.equal(startRejected.error?.code, -32000, JSON.stringify(startRejected));
    assert.match(startRejected.error.message, /IMG_0902-empty\.PNG/);
    assert.match(startRejected.error.message, /0 bytes/);
    assert.ok(!startRejected.error.message.includes(root), 'must not leak full local directory path');
    assert.equal(existsSync(recordPath), false, 'must fail before launching agy');

    const started = await call('thread/start', base);
    const providerThreadId = started.result?.providerThreadId;
    assert.ok(providerThreadId, JSON.stringify(started));

    const turnRejected = await call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789cd',
      input: [
        { type: 'localImage', path: emptyPng },
        { type: 'localImage', path: secondEmptyPng },
        { type: 'localImage', path: emptyPng },
      ],
    });
    assert.equal(turnRejected.error?.code, -32000, JSON.stringify(turnRejected));
    assert.match(turnRejected.error.message, /"IMG_0902-empty\.PNG", "IMG_0903-empty\.png"/);

    const steerRejected = await call('turn/steer', {
      ...base,
      providerThreadId,
      expectedTurnId: 'turn-1',
      clientRequestId: 'creq_23456789ef',
      input: [{ type: 'localImage', path: emptyPng }],
    });
    assert.equal(steerRejected.error?.code, -32000, JSON.stringify(steerRejected));
    assert.match(steerRejected.error.message, /IMG_0902-empty\.PNG/);

    const from = messages.length;
    const recovered = await call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789gh',
      input: [
        { type: 'text', text: 'Continue with valid and missing images' },
        { type: 'localImage', path: validPng },
        { type: 'localImage', path: missingPng },
      ],
    });
    assert.ok(recovered.result, JSON.stringify(recovered));
    await waitFor(message => messages.indexOf(message) >= from &&
      message.params?.deltas?.some(delta => delta.kind === 'turn.boundary'));
  });
});

test('findEmptyLocalImageError validates 0-byte localImage files across platforms without rejecting missing paths or directories', t => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-empty-img-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const emptyFile = join(dir, 'empty.PNG');
  const validFile = join(dir, 'valid.png');
  writeFileSync(emptyFile, Buffer.alloc(0));
  writeFileSync(validFile, Buffer.from([1, 2, 3, 4]));

  assert.equal(findEmptyLocalImageError({ id: 1, method: 'turn/start', params: { input: [{ type: 'localImage', path: validFile }] } }), null);
  assert.equal(findEmptyLocalImageError({ id: 2, method: 'turn/start', params: { input: [{ type: 'localImage', path: join(dir, 'missing.png') }] } }), null);
  assert.equal(findEmptyLocalImageError({ id: 3, method: 'turn/start', params: { input: [{ type: 'localImage', path: dir }] } }), null);
  assert.equal(findEmptyLocalImageError({ id: 4, method: 'thread/resume', params: { input: [{ type: 'localImage', path: emptyFile }] } }), null);

  const err = findEmptyLocalImageError({
    id: 'req-5',
    method: 'turn/start',
    params: { input: [{ type: 'text', text: 'hi' }, { type: 'localImage', path: emptyFile }] },
  });
  assert.deepEqual(err, {
    id: 'req-5',
    message: 'Attached image "empty.PNG" is empty (0 bytes) on disk, so Antigravity cannot read it. Re-attach the image or send a fresh copy.',
  });
});

test('thread/resume reply rewritten to STATE_ERROR by profileBindings preserves releasedThreads baseline for retry', posix, t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const script = `
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { experimental_providerBridge as bridge, interceptApproval } from './host.ts';
import { experimental_acpProviderBridge as sdkBridge } from '@get-bb/plugin-sdk/provider-bridge/acp';

const cwd = process.argv[1];
const dataDir = process.argv[2];
const appDataDir = join(process.env.HOME, '.gemini', 'antigravity-cli');
const authStateFile = join(appDataDir, 'cache', 'acp-auth-state.json');
const bindingsFile = join(dataDir, 'profile-bindings.json');
const pendingFile = join(dataDir, 'acp-proxy', 'instructions', 'pending', 'thr-order.json');

mkdirSync(join(appDataDir, 'cache'), { recursive: true });
writeFileSync(authStateFile, JSON.stringify({ state: 'v1' }));

const out = [];
const origWrite = process.stdout.write.bind(process.stdout);
process.stdout.write = chunk => {
  for (const line of String(chunk).split(/\\r?\\n/)) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return true;
};

bridge.start({ dataDir });
const origForward = sdkBridge.handleLine;
sdkBridge.handleLine = () => {};

const baseOptions = {
  permissionMode: 'accept-edits',
  permissionScope: 'workspace',
  approvalReviewer: 'user',
  permissionEscalation: 'ask',
  providerOptions: {
    acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] },
  },
};

// 1. Start and stop thr-order so sessionInstructions captures its initial auth baseline in releasedThreads.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'thread/start',
  params: { threadId: 'thr-order', cwd, instructionMode: 'append', options: baseOptions },
}));
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { providerThreadId: 'sess-order' } }) + '\\n');
assert.equal(existsSync(bindingsFile), true, 'thread/start must persist initial profile binding');
const savedBindings = readFileSync(bindingsFile, 'utf8');

bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 2, method: 'thread/stop',
  params: { threadId: 'thr-order' },
}));
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { ok: true } }) + '\\n');

// 2. Advance the auth state file so the resumed worker requires restore guard against releasedThreads.
writeFileSync(authStateFile, JSON.stringify({ state: 'v2-refreshed-longer-stamp' }));

// 3. First thread/resume stages requireRestore: true, then profile-bindings.json fails before the reply arrives.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 3, method: 'thread/resume',
  params: {
    threadId: 'thr-order',
    providerThreadId: 'sess-order',
    cwd,
    instructionMode: 'append',
    options: {
      ...baseOptions,
      providerOptions: { ...baseOptions.providerOptions, autoApprove: true, subagentsDisabled: true },
    },
  },
}));
assert.equal(JSON.parse(readFileSync(pendingFile, 'utf8')).requireRestore, true, 'first resume must stage requireRestore');

writeFileSync(bindingsFile, '{corrupt-json');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 3, result: { providerThreadId: 'sess-order' } }) + '\\n');
const failedReply = out.find(m => m.id === 3);
assert.ok(failedReply?.error, 'corrupt profile-bindings.json must rewrite resume reply into STATE_ERROR');
assert.equal(
  interceptApproval(JSON.stringify({
    jsonrpc: '2.0', id: 301, method: 'interaction/request',
    params: {
      threadId: 'thr-order',
      payload: {
        kind: 'approval', reason: null, availableDecisions: ['allow_once', 'deny'],
        subject: { kind: 'command', itemId: 'cmd-order', command: 'ls', actions: [], cwd, sessionGrant: null },
      },
    },
  })),
  false,
  'reply rewritten into STATE_ERROR by profileBindings must roll back committed ThreadPolicy',
);

// 4. Repair profile-bindings.json and retry thread/resume: releasedThreads must still trigger requireRestore: true.
writeFileSync(bindingsFile, savedBindings);
writeFileSync(pendingFile, JSON.stringify({ version: 1 }));
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 4, method: 'thread/resume',
  params: { threadId: 'thr-order', providerThreadId: 'sess-order', cwd, instructionMode: 'append', options: baseOptions },
}));
assert.equal(existsSync(pendingFile), true, 'retry resume must still write pending launch state');
assert.equal(
  JSON.parse(readFileSync(pendingFile, 'utf8')).requireRestore,
  true,
  'retry after STATE_ERROR must preserve releasedThreads baseline and stage requireRestore: true',
);

sdkBridge.handleLine = origForward;
origWrite('OK\\n');
`;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, root, stateDir], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test('lazy call_mcp_tool updates with kind execute emit native BB tool deltas through the ACP bridge', posix, async t => {
  const { root, env } = setupFakeAgy(t, recorder);
  const base = sessionParams(root, 'lazy-mcp-card');
  const seenDeltas = [];
  await withHost({ ...env, AGY_TEST_LAZY_MCP: '1' }, async ({ call, waitFor }) => {
    const started = await call('thread/start', base);
    const providerThreadId = started.result?.providerThreadId;
    assert.ok(providerThreadId, JSON.stringify(started));

    const turn = await call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789cd',
      input: [{ type: 'text', text: 'Call ping_demo' }],
    });
    assert.ok(turn.result, JSON.stringify(turn));

    await waitFor(message => {
      if (message.method === 'thread/delta' && Array.isArray(message.params?.deltas)) {
        seenDeltas.push(...message.params.deltas);
      }
      return message.params?.deltas?.some(delta => delta.kind === 'turn.boundary');
    });

    const opened = seenDeltas.find(delta => delta.kind === 'item.open' && delta.key?.providerItemId === 'call_lazy_mcp_1');
    const closed = seenDeltas.find(delta => delta.kind === 'item.close' && delta.key?.providerItemId === 'call_lazy_mcp_1');
    assert.ok(opened, `expected item.open delta, saw: ${JSON.stringify(seenDeltas)}`);
    assert.ok(closed, `expected item.close delta, saw: ${JSON.stringify(seenDeltas)}`);
    assert.deepEqual(opened.item, {
      type: 'tool',
      server: 'demo-srv',
      tool: 'ping_demo',
      args: { msg: 'hello' },
    });
    assert.equal(opened.presentation?.icon?.glyph, 'Toolbox');
    assert.equal(opened.presentation?.title, 'demo-srv / ping_demo');
    assert.deepEqual(closed.item, opened.item);
    assert.equal(closed.status, 'completed');
    assert.equal(closed.resultText, '{"pong":"hello"}');
  });
});

test('interleaved stdout frames from another thread do not trigger premature onSessionEnded on opening session.reset', posix, async t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const script = `
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { experimental_providerBridge as bridge } from './host.ts';
import { experimental_acpProviderBridge as sdkBridge } from '@get-bb/plugin-sdk/provider-bridge/acp';

const [cwd, dataDir] = process.argv.slice(1);
const bindingsFile = join(dataDir, 'profile-bindings.json');
const origWrite = process.stdout.write.bind(process.stdout);
const emitted = [];
const sdkReceived = [];
process.stdout.write = (chunk, ...rest) => {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  for (const line of text.split('\\n')) {
    if (line.trim()) emitted.push(JSON.parse(line));
  }
  return true;
};
const origForward = sdkBridge.handleLine;
sdkBridge.handleLine = line => { sdkReceived.push(JSON.parse(line)); };

bridge.start({ dataDir });
const baseOptions = {
  permissionMode: 'accept-edits',
  permissionScope: 'workspace',
  approvalReviewer: 'user',
  permissionEscalation: 'ask',
  providerOptions: {
    autoApprove: true,
    promptOnSandboxEscape: true,
    providerSubagentsEnabled: false,
    acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] },
  },
};

// Open thread B first so it has an active subagent policy.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'thread/start',
  params: { threadId: 'thr-b', cwd, instructionMode: 'append', options: baseOptions },
}));
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/identity', params: { threadId: 'thr-b', providerThreadId: 'sess-b' } }) + '\\n');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr-b', deltas: [{ kind: 'session.reset' }] } }) + '\\n');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { providerThreadId: 'sess-b' } }) + '\\n');

const subagentApproval = (id, threadId) => JSON.stringify({
  jsonrpc: '2.0',
  id,
  method: 'interaction/request',
  params: {
    threadId,
    payload: {
      kind: 'approval',
      availableDecisions: ['approve', 'deny'],
      subject: { kind: 'tool_use', tool: 'invoke_subagent' },
    },
  },
}) + '\\n';

// Start thread A, then interleave another thread's delta and an intercepted interaction/request
// between thread A's thread/identity and its opening session.reset.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 2, method: 'thread/start',
  params: { threadId: 'thr-a', cwd, instructionMode: 'append', options: baseOptions },
}));
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/identity', params: { threadId: 'thr-a', providerThreadId: 'sess-a' } }) + '\\n');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr-b', deltas: [{ kind: 'item.textDelta', channel: 'agentMessage', text: 'concurrent' }] } }) + '\\n');
const repliesBeforeInterleaved = sdkReceived.length;
process.stdout.write(subagentApproval(900, 'thr-b'));
await Promise.resolve();
assert.equal(sdkReceived.length, repliesBeforeInterleaved + 1, 'interleaved thread B subagent approval must take the interceptApprovalMessage early return');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr-a', deltas: [{ kind: 'session.reset' }] } }) + '\\n');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, result: { providerThreadId: 'sess-a' } }) + '\\n');

// Thread A must have persisted its profile binding and retained its disabled-subagent policy.
assert.equal(existsSync(bindingsFile), true, 'profile-bindings.json must exist');
const bindings = JSON.parse(readFileSync(bindingsFile, 'utf8')).bindings;
assert.ok(bindings.some(b => b.threadId === 'thr-a' && b.sessionIds.includes('sess-a')), 'thread A profile binding must survive interleaved frames');

const repliesBefore = sdkReceived.length;
const emittedBefore = emitted.length;
process.stdout.write(subagentApproval(901, 'thr-a'));
await Promise.resolve();
assert.equal(sdkReceived.length, repliesBefore + 1, 'thread A subagent request must still be intercepted and denied');
assert.equal(sdkReceived.at(-1).result?.decision, 'deny');
assert.equal(emitted.length, emittedBefore, 'intercepted thread A subagent request must not reach BB');

// A subsequent real session.reset on thread A MUST still fire onSessionEnded (marker was consumed).
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr-a', deltas: [{ kind: 'session.reset' }] } }) + '\\n');
const emittedAfterReset = emitted.length;
process.stdout.write(subagentApproval(902, 'thr-a'));
await Promise.resolve();
assert.equal(emitted.length, emittedAfterReset + 1, 'real session.reset must release active policy so later requests are no longer auto-handled');

sdkBridge.handleLine = origForward;
origWrite('OK\\n');
`;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, root, stateDir], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test('rejected thread/stop, thread/discard, and thread/start leave sibling coordinators and disk state intact until accepted', posix, async t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const script = `
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { experimental_providerBridge as bridge } from './host.ts';
import { experimental_acpProviderBridge as sdkBridge } from '@get-bb/plugin-sdk/provider-bridge/acp';

const [cwd, dataDir] = process.argv.slice(1);
const geminiDir = join(cwd, 'home', '.gemini');
const appDataDir = join(geminiDir, 'antigravity-cli');
const authStateFile = join(appDataDir, 'cache', 'acp-auth-state.json');
const sessionUuid = '11111111-2222-4333-8444-555555555555';
const transcriptFile = join(appDataDir, 'brain', sessionUuid, '.system_generated', 'logs', 'transcript.jsonl');
const bindingsFile = join(dataDir, 'profile-bindings.json');
const tasksFile = join(dataDir, 'background-tasks.json');
mkdirSync(join(appDataDir, 'cache'), { recursive: true });
mkdirSync(join(appDataDir, 'brain', sessionUuid, '.system_generated', 'logs'), { recursive: true });
writeFileSync(authStateFile, JSON.stringify({ state: 'v1' }));
writeFileSync(transcriptFile, JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 1, input_tokens: 100, output_tokens: 20 }) + '\\n');

const origWrite = process.stdout.write.bind(process.stdout);
const emitted = [];
const sdkReceived = [];
process.stdout.write = chunk => {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  for (const line of text.split('\\n')) {
    if (line.trim()) emitted.push(JSON.parse(line));
  }
  return true;
};
const origForward = sdkBridge.handleLine;
sdkBridge.handleLine = line => { sdkReceived.push(JSON.parse(line)); };

bridge.start({ dataDir });
const baseOptions = {
  permissionMode: 'accept-edits',
  permissionScope: 'workspace',
  approvalReviewer: 'user',
  permissionEscalation: 'ask',
  envVars: { BB_THREAD_ID: 'thr-live' },
  providerOptions: {
    autoApprove: true,
    promptOnSandboxEscape: true,
    providerSubagentsEnabled: false,
    acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] },
  },
};

// 1. Open thr-live, register an active background task, record a sandbox escape, and advance transcript usage.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 1, method: 'thread/start',
  params: { threadId: 'thr-live', cwd, instructionMode: 'append', options: baseOptions },
}));
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/identity', params: { threadId: 'thr-live', providerThreadId: sessionUuid } }) + '\\n');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr-live', deltas: [{ kind: 'session.reset' }] } }) + '\\n');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { providerThreadId: sessionUuid } }) + '\\n');

// Register an active background command via the real stdout pipeline and record a sandbox-escape command item.
const bgToolEvent = {
  toolCallId: 'cmd_bg_1',
  sessionUpdate: 'tool_call_update',
  name: 'run_command',
  title: 'run_command',
  status: 'completed',
  rawInput: { CommandLine: 'sleep 30', BypassSandbox: true },
  content: [{ type: 'content', content: { type: 'text', text: 'Tool is running as a background task with task id: task-live-1\\nTask Description: build\\n' } }],
};
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: {
    threadId: 'thr-live',
    deltas: [
      { kind: 'item.open', key: { providerItemId: 'cmd_esc_1' }, item: { type: 'command', command: 'curl example.com' }, presentation: { badge: { label: 'Outside of sandbox' } } },
      { kind: 'item.close', key: { providerItemId: 'cmd_bg_1' }, status: 'completed', item: { type: 'command', command: 'sleep 30' }, resultText: 'Tool is running as a background task with task id: task-live-1', noTurnFallback: { raw: { params: { update: bgToolEvent } } } },
    ],
  },
}) + '\\n');
assert.equal(existsSync(bindingsFile), true);
assert.equal(existsSync(tasksFile), true);
assert.ok(JSON.parse(readFileSync(tasksFile, 'utf8')).tasks.some(task => task.taskId === 'task-live-1'));

const commandApproval = (id, itemId, command) => JSON.stringify({
  jsonrpc: '2.0', id, method: 'interaction/request',
  params: {
    threadId: 'thr-live',
    payload: {
      kind: 'approval', reason: null, availableDecisions: ['allow_once', 'deny'],
      subject: { kind: 'command', itemId, command, actions: [], cwd, sessionGrant: null },
    },
  },
}) + '\\n';

// 2. Rejected request-form thread/stop (-32602) must NOT emit interrupted close deltas or wipe any coordinator state.
const emittedBeforeRejectedStop = emitted.length;
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 2, method: 'thread/stop',
  params: { threadId: 'thr-live' },
}));
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 2, error: { code: -32602, message: 'Invalid params' } }) + '\\n');
const stopErrorDeltas = emitted.slice(emittedBeforeRejectedStop).filter(m => m.method === 'thread/delta');
assert.equal(stopErrorDeltas.length, 0, 'rejected thread/stop must emit zero interrupted background-task deltas');
assert.ok(JSON.parse(readFileSync(tasksFile, 'utf8')).tasks.some(task => task.taskId === 'task-live-1'), 'rejected thread/stop must preserve persisted background task');

// 3. Rejected request-form thread/discard (-32602) must NOT delete profile-bindings.json or any coordinator state.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 3, method: 'thread/discard',
  params: { threadId: 'thr-live' },
}));
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 3, error: { code: -32602, message: 'Invalid params' } }) + '\\n');
assert.ok(JSON.parse(readFileSync(bindingsFile, 'utf8')).bindings.some(b => b.threadId === 'thr-live'), 'rejected thread/discard must keep profile-bindings.json intact');
assert.ok(JSON.parse(readFileSync(tasksFile, 'utf8')).tasks.some(task => task.taskId === 'task-live-1'), 'rejected thread/discard must preserve persisted background task');

// Verify live state survived both rejections:
// (a) Positive control: plain command auto-approves under auto-in-sandbox, while escaped cmd_esc_1 prompts BB.
const sdkBeforePlain = sdkReceived.length;
const emittedBeforePlain = emitted.length;
process.stdout.write(commandApproval(909, 'cmd_plain_1', 'ls'));
await Promise.resolve();
assert.equal(sdkReceived.length, sdkBeforePlain + 1, 'plain command must auto-approve in auto-in-sandbox after rejected stop/discard');
assert.equal(sdkReceived.at(-1).result?.decision, 'allow_once');
assert.equal(emitted.length, emittedBeforePlain, 'auto-approved plain command must not prompt BB');

const sdkBeforeEscape = sdkReceived.length;
const emittedBeforeEscape = emitted.length;
process.stdout.write(commandApproval(910, 'cmd_esc_1', 'curl example.com'));
await Promise.resolve();
assert.equal(sdkReceived.length, sdkBeforeEscape, 'escaped command must NOT be auto-approved');
assert.equal(emitted.length, emittedBeforeEscape + 1, 'sandboxEscapeByThread must survive rejected stop/discard and prompt user');

// (a2) A failed in-flight turn/start must NOT roll back a sandbox escape recorded from stdout deltas while it was in flight.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 40, method: 'turn/start',
  params: { threadId: 'thr-live', providerThreadId: sessionUuid, clientRequestId: 'creq_23456789aa', input: [{ type: 'text', text: 'concurrent' }], options: baseOptions },
}));
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: {
    threadId: 'thr-live',
    deltas: [
      { kind: 'item.open', key: { providerItemId: 'cmd_esc_inflight' }, item: { type: 'command', command: 'rm -rf /tmp/x' }, presentation: { badge: { label: 'Outside of sandbox' } } },
    ],
  },
}) + '\\n');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 40, error: { code: -32000, message: 'A turn is already active' } }) + '\\n');
const sdkBeforeInflightEsc = sdkReceived.length;
const emittedBeforeInflightEsc = emitted.length;
process.stdout.write(commandApproval(911, 'cmd_esc_inflight', 'rm -rf /tmp/x'));
await Promise.resolve();
assert.equal(sdkReceived.length, sdkBeforeInflightEsc, 'failed turn/start must NOT wipe in-flight sandboxEscapeByThread records');
assert.equal(emitted.length, emittedBeforeInflightEsc + 1, 'in-flight sandbox escape must still prompt BB after failed turn/start');

// (b) sessionInstructions still holds thr-live in liveThreads, so a new auth stamp triggers requireRestore on turn/start.
writeFileSync(authStateFile, JSON.stringify({ state: 'v2-changed-stamp' }));
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 4, method: 'turn/start',
  params: { threadId: 'thr-live', providerThreadId: sessionUuid, clientRequestId: 'creq_23456789ab', input: [{ type: 'text', text: 'hi' }], options: baseOptions },
}));
const pendingFile = join(dataDir, 'acp-proxy', 'instructions', 'pending', 'thr-live.json');
assert.equal(existsSync(pendingFile), true, 'liveThreads must survive rejected stop/discard and stage requireRestore on auth change');
assert.equal(JSON.parse(readFileSync(pendingFile, 'utf8')).requireRestore, true);
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 4, result: { ok: true } }) + '\\n');

// (c) autoCompactionTracker still tracks thr-live's transcript offset and emits incremental usage deltas.
writeFileSync(transcriptFile, JSON.stringify({ type: 'PLANNER_RESPONSE', status: 'DONE', step_index: 2, input_tokens: 50, output_tokens: 10 }) + '\\n', { flag: 'a' });
const emittedBeforeUsage = emitted.length;
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: { threadId: 'thr-live', deltas: [{ kind: 'turn.boundary', status: 'completed' }] },
}) + '\\n');
const usageDelta = emitted.slice(emittedBeforeUsage).flatMap(m => m.params?.deltas ?? []).find(d => d.kind === 'usage');
assert.ok(usageDelta, 'autoCompactionTracker must survive rejected stop/discard and keep emitting incremental usage deltas');
assert.equal(usageDelta.last.inputTokens, 50);

// 4. Failed thread/start must NOT leave a phantom liveThreads entry in sessionInstructions.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 5, method: 'thread/start',
  params: { threadId: 'thr-failed-start', cwd, instructionMode: 'append', options: { ...baseOptions, envVars: { BB_THREAD_ID: 'thr-failed-start' } } },
}));
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 5, error: { code: -32000, message: 'spawn failed' } }) + '\\n');
writeFileSync(authStateFile, JSON.stringify({ state: 'v3-changed-again' }));
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 6, method: 'turn/start',
  params: { threadId: 'thr-failed-start', providerThreadId: sessionUuid, clientRequestId: 'creq_23456789ac', input: [{ type: 'text', text: 'stray' }], options: { ...baseOptions, envVars: { BB_THREAD_ID: 'thr-failed-start' } } },
}));
assert.equal(
  existsSync(join(dataDir, 'acp-proxy', 'instructions', 'pending', 'thr-failed-start.json')),
  false,
  'failed thread/start must not leave a phantom liveThreads entry that triggers requireRestore',
);
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 6, error: { code: -32000, message: 'no session' } }) + '\\n');

// 5. Accepted thread/discard MUST emit interrupted background-task deltas BEFORE the reply, clear pending policy commits, and clean up profile-bindings.json.
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 70, method: 'turn/start',
  params: { threadId: 'thr-live', providerThreadId: sessionUuid, clientRequestId: 'creq_23456789ad', input: [{ type: 'text', text: 'late' }], options: baseOptions },
}));
const emittedBeforeDiscard = emitted.length;
bridge.handleLine(JSON.stringify({
  jsonrpc: '2.0', id: 7, method: 'thread/discard',
  params: { threadId: 'thr-live' },
}));
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 7, result: { ok: true } }) + '\\n');
const afterDiscard = emitted.slice(emittedBeforeDiscard);
assert.equal(afterDiscard.length, 2, 'accepted thread/discard must emit close delta followed by result');
assert.equal(afterDiscard[0].method, 'thread/delta');
assert.equal(afterDiscard[0].params.deltas[0].status, 'interrupted');
assert.equal(afterDiscard[1].id, 7);
assert.equal(JSON.parse(readFileSync(bindingsFile, 'utf8')).bindings.some(b => b.threadId === 'thr-live'), false, 'accepted thread/discard must remove profile-bindings.json entry');
assert.equal(JSON.parse(readFileSync(tasksFile, 'utf8')).tasks.some(task => task.taskId === 'task-live-1'), false, 'accepted thread/discard must remove persisted task');

// A late failed turn/start after accepted discard must NOT resurrect thr-live's cleared policy.
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 70, error: { code: -32000, message: 'discarded' } }) + '\\n');
const sdkAfterLateFail = sdkReceived.length;
const emittedAfterLateFail = emitted.length;
process.stdout.write(commandApproval(912, 'cmd_after_discard', 'ls'));
await Promise.resolve();
assert.equal(sdkReceived.length, sdkAfterLateFail, 'late failed turn/start after accepted discard must not resurrect auto-approve policy');
assert.equal(emitted.length, emittedAfterLateFail + 1, 'cleared thread must forward approval to BB');

sdkBridge.handleLine = origForward;
origWrite('OK\\n');
`;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, root, stateDir], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test('out-of-order policy settlement across 2- and 3-request queues and synchronous throws matches latest accepted policy', posix, async t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const script = `
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { experimental_providerBridge as bridge } from './host.ts';
import { experimental_acpProviderBridge as sdkBridge } from '@get-bb/plugin-sdk/provider-bridge/acp';

const [cwdRoot, dataDir] = process.argv.slice(1);
const ws = [0, 1, 2, 3].map(n => {
  const dir = join(cwdRoot, 'ws-' + n);
  mkdirSync(dir, { recursive: true });
  return dir;
});

const origWrite = process.stdout.write.bind(process.stdout);
const emitted = [];
const sdkReceived = [];
let throwOnNextForward = false;
process.stdout.write = chunk => {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  for (const line of text.split('\\n')) {
    if (line.trim()) emitted.push(JSON.parse(line));
  }
  return true;
};
const origForward = sdkBridge.handleLine;
sdkBridge.handleLine = line => {
  if (throwOnNextForward) {
    throwOnNextForward = false;
    throw new Error('simulated forward throw');
  }
  sdkReceived.push(JSON.parse(line));
};

bridge.start({ dataDir });

const policySpecs = [
  { autoApprove: true, promptOnSandboxEscape: false, subagentsDisabled: false, cwd: ws[0], sig: ['allow', 'allow', 'allow', 'allow'] },
  { autoApprove: true, promptOnSandboxEscape: true, subagentsDisabled: false, cwd: ws[1], sig: ['allow', 'allow', 'prompt', 'allow'] },
  { autoApprove: true, promptOnSandboxEscape: true, subagentsDisabled: true, cwd: ws[2], sig: ['allow', 'prompt', 'allow', 'deny'] },
  { autoApprove: false, promptOnSandboxEscape: true, subagentsDisabled: true, cwd: ws[3], sig: ['prompt', 'prompt', 'prompt', 'deny'] },
];

function optionsFor(spec) {
  return {
    permissionMode: 'accept-edits',
    permissionScope: 'workspace',
    approvalReviewer: 'user',
    permissionEscalation: 'ask',
    providerOptions: {
      autoApprove: spec.autoApprove,
      promptOnSandboxEscape: spec.promptOnSandboxEscape,
      subagentsDisabled: spec.subagentsDisabled,
      acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] },
    },
  };
}

let nextId = 1;
const reqId = () => nextId++;

async function probeDecision(threadId, payload) {
  const sdkBefore = sdkReceived.length;
  const emittedBefore = emitted.length;
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    id: reqId(),
    method: 'interaction/request',
    params: { threadId, payload },
  }) + '\\n');
  await Promise.resolve();
  if (sdkReceived.length === sdkBefore + 1 && emitted.length === emittedBefore) {
    const decision = sdkReceived.at(-1).result?.decision;
    return decision === 'allow_once' ? 'allow' : decision;
  }
  assert.equal(emitted.length, emittedBefore + 1, 'unintercepted approval must forward to BB');
  return 'prompt';
}

async function measurePolicy(threadId) {
  const plain = await probeDecision(threadId, {
    kind: 'approval', reason: null, availableDecisions: ['allow_once', 'deny'],
    subject: { kind: 'command', itemId: 'cmd-' + nextId, command: 'ls', actions: [], cwd: ws[0], sessionGrant: null },
  });
  const fileWs1 = await probeDecision(threadId, {
    kind: 'approval', reason: null, availableDecisions: ['allow_once', 'deny'],
    subject: { kind: 'file_change', itemId: 'f1-' + nextId, writeScope: join(ws[1], 'a.txt'), changes: [], sessionGrant: null },
  });
  const fileWs2 = await probeDecision(threadId, {
    kind: 'approval', reason: null, availableDecisions: ['allow_once', 'deny'],
    subject: { kind: 'file_change', itemId: 'f2-' + nextId, writeScope: join(ws[2], 'b.txt'), changes: [], sessionGrant: null },
  });
  const subagent = await probeDecision(threadId, {
    kind: 'approval', reason: null, availableDecisions: ['allow_once', 'deny'],
    subject: {
      kind: 'tool_use',
      itemId: 'sub-' + nextId,
      tool: 'invoke_subagent',
      server: null,
      summary: null,
      presentation: { icon: { glyph: 'Bot' }, label: { pending: 'Running subagent', completed: 'Subagent finished' } },
    },
  });
  return [plain, fileWs1, fileWs2, subagent];
}

function startBaselineThread(threadId, sessionId) {
  const id = reqId();
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id, method: 'thread/start',
    params: { threadId, cwd: policySpecs[0].cwd, instructionMode: 'append', options: optionsFor(policySpecs[0]) },
  }));
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/identity', params: { threadId, providerThreadId: sessionId } }) + '\\n');
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId, deltas: [{ kind: 'session.reset' }] } }) + '\\n');
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { providerThreadId: sessionId } }) + '\\n');
}

function sendTurn(threadId, sessionId, specIndex) {
  const id = reqId();
  const spec = policySpecs[specIndex];
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id, method: 'turn/start',
    params: { threadId, providerThreadId: sessionId, cwd: spec.cwd, clientRequestId: 'creq_23456789ab', input: [{ type: 'text', text: 'go' }], options: optionsFor(spec) },
  }));
  return id;
}

function sendResume(threadId, sessionId, specIndex) {
  const id = reqId();
  const spec = policySpecs[specIndex];
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id, method: 'thread/resume',
    params: { threadId, providerThreadId: sessionId, cwd: spec.cwd, instructionMode: 'append', options: optionsFor(spec) },
  }));
  return id;
}

function settle(id, ok, sessionId, threadIdForIdentity) {
  if (ok) {
    if (threadIdForIdentity) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/identity', params: { threadId: threadIdForIdentity, providerThreadId: sessionId } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: threadIdForIdentity, deltas: [{ kind: 'session.reset' }] } }) + '\\n');
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: { providerThreadId: sessionId } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: 'failed' } }) + '\\n');
  }
}

function measureCommandDescriptionEnabled(threadId) {
  const before = emitted.length;
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0',
    method: 'thread/delta',
    params: {
      threadId,
      deltas: [{
        kind: 'item.close',
        key: { providerItemId: 'desc-' + reqId() },
        status: 'completed',
        item: { type: 'command', command: 'echo raw-cmd' },
        presentation: { title: 'Friendly summary', detail: 'echo raw-cmd' },
      }],
    },
  }) + '\\n');
  const outMsg = emitted.slice(before).find(m => m.method === 'thread/delta');
  return outMsg?.params?.deltas?.[0]?.presentation?.title === 'Friendly summary';
}

function permutations(items) {
  if (items.length <= 1) return [items];
  const out = [];
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)];
    for (const p of permutations(rest)) out.push([items[i], ...p]);
  }
  return out;
}

let caseIdx = 0;
for (const order of permutations([1, 2])) {
  for (const ok1 of [false, true]) {
    for (const ok2 of [false, true]) {
      const threadId = 'thr-2-' + (++caseIdx);
      const sessionId = 'sess-2-' + caseIdx;
      startBaselineThread(threadId, sessionId);
      const ids = { 1: sendTurn(threadId, sessionId, 1), 2: sendResume(threadId, sessionId, 2) };
      assert.deepEqual(await measurePolicy(threadId), policySpecs[0].sig, 'pending R1/R2 must not override accepted P0 while in flight');
      const outcomes = { 1: ok1, 2: ok2 };
      for (const k of order) settle(ids[k], outcomes[k], sessionId, k === 2 ? threadId : undefined);
      const expectedIdx = ok2 ? 2 : ok1 ? 1 : 0;
      assert.deepEqual(
        await measurePolicy(threadId),
        policySpecs[expectedIdx].sig,
        '2-req order=' + order.join(',') + ' outcomes=' + ok1 + ',' + ok2 + ' expected P' + expectedIdx,
      );
    }
  }
}

for (const order of permutations([1, 2, 3])) {
  for (const ok1 of [false, true]) {
    for (const ok2 of [false, true]) {
      for (const ok3 of [false, true]) {
        const threadId = 'thr-3-' + (++caseIdx);
        const sessionId = 'sess-3-' + caseIdx;
        startBaselineThread(threadId, sessionId);
        const ids = {
          1: sendTurn(threadId, sessionId, 1),
          2: sendTurn(threadId, sessionId, 2),
          3: sendTurn(threadId, sessionId, 3),
        };
        const outcomes = { 1: ok1, 2: ok2, 3: ok3 };
        for (const k of order) settle(ids[k], outcomes[k], sessionId);
        const expectedIdx = ok3 ? 3 : ok2 ? 2 : ok1 ? 1 : 0;
        assert.deepEqual(
          await measurePolicy(threadId),
          policySpecs[expectedIdx].sig,
          '3-req order=' + order.join(',') + ' outcomes=' + [ok1, ok2, ok3].join(',') + ' expected P' + expectedIdx,
        );
      }
    }
  }
}

for (const ok1 of [false, true]) {
  const threadId = 'thr-throw-' + (ok1 ? 'ok' : 'fail');
  const sessionId = 'sess-throw-' + (ok1 ? 'ok' : 'fail');
  startBaselineThread(threadId, sessionId);
  const id1 = sendTurn(threadId, sessionId, 1);
  throwOnNextForward = true;
  sendTurn(threadId, sessionId, 2);
  assert.deepEqual(await measurePolicy(threadId), policySpecs[0].sig, 'while R1 is pending and R2 throws, accepted P0 must govern');
  settle(id1, ok1, sessionId);
  const expectedIdx = ok1 ? 1 : 0;
  assert.deepEqual(
    await measurePolicy(threadId),
    policySpecs[expectedIdx].sig,
    'after sync throw on R2, settling R1 (' + ok1 + ') must yield P' + expectedIdx,
  );
}

// Partial overlapping turn/start must inherit accepted P0 (not unaccepted R1) across approval mode, subagentsDisabled, cwd, and commandDescriptionsEnabled.
for (const variant of [
  {
    label: 'ask-to-autoall',
    baseCwd: ws[2],
    baseOptions: {
      permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: { autoApprove: false, promptOnSandboxEscape: true, subagentsDisabled: true, commandDescriptionsEnabled: true, acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] } },
    },
    baseSig: ['prompt', 'prompt', 'prompt', 'deny'],
    r1Cwd: ws[0],
    r1Options: {
      permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: { autoApprove: true, promptOnSandboxEscape: false, subagentsDisabled: false, commandDescriptionsEnabled: false, acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] } },
    },
    r1Sig: ['allow', 'allow', 'allow', 'allow'],
  },
  {
    label: 'sandbox-cwd-ws2-to-ws1',
    baseCwd: ws[2],
    baseOptions: {
      permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: { autoApprove: true, promptOnSandboxEscape: true, subagentsDisabled: true, commandDescriptionsEnabled: true, acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] } },
    },
    baseSig: ['allow', 'prompt', 'allow', 'deny'],
    r1Cwd: ws[1],
    r1Options: {
      permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
      providerOptions: { autoApprove: true, promptOnSandboxEscape: true, subagentsDisabled: false, commandDescriptionsEnabled: false, acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] } },
    },
    r1Sig: ['allow', 'allow', 'prompt', 'allow'],
  },
]) {
  for (const scenario of [
    { name: 'R1-fail-then-R2-ok', order: [1, 2], ok1: false, ok2: true, expectAcceptedR1: false },
    { name: 'R2-ok-then-R1-fail', order: [2, 1], ok1: false, ok2: true, expectAcceptedR1: false },
    { name: 'R1-ok-then-R2-ok', order: [1, 2], ok1: true, ok2: true, expectAcceptedR1: true },
  ]) {
    const tag = variant.label + '-' + scenario.name;
    const threadId = 'thr-partial-' + tag;
    const sessionId = 'sess-partial-' + tag;
    const startId = reqId();
    bridge.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: startId, method: 'thread/start',
      params: { threadId, cwd: variant.baseCwd, instructionMode: 'append', options: variant.baseOptions },
    }));
    settle(startId, true, sessionId, threadId);
    assert.deepEqual(await measurePolicy(threadId), variant.baseSig);
    assert.equal(measureCommandDescriptionEnabled(threadId), true);

    // Escalated R1 is pending (not accepted yet).
    const id1 = reqId();
    bridge.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: id1, method: 'turn/start',
      params: { threadId, providerThreadId: sessionId, cwd: variant.r1Cwd, clientRequestId: 'creq_23456789ca', input: [{ type: 'text', text: 'escalated' }], options: variant.r1Options },
    }));

    // While R1 is pending, active approvals MUST enforce accepted P0, not R1.
    // A policy-changing turn/steer is forwarded (never rejected) and stays inactive until input.accepted.
    assert.deepEqual(await measurePolicy(threadId), variant.baseSig, tag + ': active approvals must ignore pending R1');
    const steerFlippedId = reqId();
    const sdkBeforeFlippedSteer = sdkReceived.length;
    bridge.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: steerFlippedId, method: 'turn/steer',
      params: { threadId, providerThreadId: sessionId, expectedTurnId: 'turn-1', clientRequestId: 'creq_23456789cb', input: [{ type: 'text', text: 'flip' }], options: variant.r1Options },
    }));
    assert.equal(sdkReceived.length, sdkBeforeFlippedSteer + 1, tag + ': policy-changing turn/steer must forward to SDK');
    assert.deepEqual(await measurePolicy(threadId), variant.baseSig, tag + ': active approvals must ignore queued steer before input.accepted');
    // If the SDK rejects the steer, it is discarded cleanly without touching accepted P0.
    settle(steerFlippedId, false, sessionId);
    const steerSameId = reqId();
    const sdkBeforeSameSteer = sdkReceived.length;
    bridge.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: steerSameId, method: 'turn/steer',
      params: { threadId, providerThreadId: sessionId, expectedTurnId: 'turn-1', clientRequestId: 'creq_23456789cc', input: [{ type: 'text', text: 'keep' }], options: variant.baseOptions },
    }));
    assert.equal(sdkReceived.length, sdkBeforeSameSteer + 1, tag + ': steer matching accepted P0 must forward');

    // Partial R2 omits permissionMode, permissionEscalation, autoApprove, subagentsDisabled, cwd, commandDescriptionsEnabled.
    const id2 = reqId();
    const sdkBeforeR2 = sdkReceived.length;
    bridge.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: id2, method: 'turn/start',
      params: { threadId, providerThreadId: sessionId, clientRequestId: 'creq_23456789cd', input: [{ type: 'text', text: 'partial' }], options: { providerOptions: {} } },
    }));
    const outboundR2 = sdkReceived[sdkBeforeR2];
    assert.match(
      outboundR2?.params?.options?.instructions ?? '',
      /bb thread spawn/,
      tag + ': partial R2 outbound request must keep subagent delegation instructions from accepted P0',
    );

    const ids = { 1: id1, 2: id2 };
    const outcomes = { 1: scenario.ok1, 2: scenario.ok2 };
    for (const k of scenario.order) settle(ids[k], outcomes[k], sessionId);

    if (scenario.expectAcceptedR1) {
      assert.deepEqual(await measurePolicy(threadId), variant.r1Sig, tag + ': accepted R1 then partial R2 inherits accepted P1');
      assert.equal(measureCommandDescriptionEnabled(threadId), false, tag + ': accepted R1 then partial R2 inherits commandDescriptionsEnabled=false');
    } else {
      assert.deepEqual(await measurePolicy(threadId), variant.baseSig, tag + ': rejected R1 must not leak policy or cwd into partial R2');
      assert.equal(measureCommandDescriptionEnabled(threadId), true, tag + ': rejected R1 must not leak commandDescriptionsEnabled into partial R2');
    }
  }
}

// Relaxing overlap: P0 is Full + subagentsDisabled, pending R1 sets subagentsDisabled=false, partial R2 is downgraded on the wire against P0.
// When R1 fails, R2 stays restricted-full; when R1 succeeds before R2, R2 was still downgraded on the wire so host MUST enforce auto-all (not ask) until an explicit un-downgraded Full request commits.
for (const r1Ok of [false, true]) {
  const threadId = 'thr-partial-full-' + (r1Ok ? 'relax-ok' : 'relax-fail');
  const sessionId = 'sess-partial-full-' + (r1Ok ? 'relax-ok' : 'relax-fail');
  const startId = reqId();
  const fullDisabled = {
    permissionMode: 'full',
    permissionScope: 'full',
    approvalReviewer: null,
    permissionEscalation: null,
    providerOptions: {
      autoApprove: false,
      subagentsDisabled: true,
      acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] },
    },
  };
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: startId, method: 'thread/start',
    params: { threadId, cwd: ws[0], instructionMode: 'append', options: fullDisabled },
  }));
  settle(startId, true, sessionId, threadId);

  const r1Id = reqId();
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: r1Id, method: 'turn/start',
    params: {
      threadId, providerThreadId: sessionId, clientRequestId: 'creq_23456789ce', input: [{ type: 'text', text: 're-enable' }],
      options: { ...fullDisabled, providerOptions: { ...fullDisabled.providerOptions, subagentsDisabled: false } },
    },
  }));
  const r2Id = reqId();
  const sdkBeforeR2 = sdkReceived.length;
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: r2Id, method: 'turn/start',
    params: { threadId, providerThreadId: sessionId, clientRequestId: 'creq_23456789cf', input: [{ type: 'text', text: 'partial-full' }], options: { providerOptions: {} } },
  }));
  assert.equal(sdkReceived[sdkBeforeR2]?.params?.options?.permissionMode, 'accept-edits', 'partial R2 must keep restricted-full downgrade from accepted P0');
  settle(r1Id, r1Ok, sessionId);
  settle(r2Id, true, sessionId);
  assert.deepEqual(
    await measurePolicy(threadId),
    r1Ok ? ['allow', 'allow', 'allow', 'allow'] : ['allow', 'allow', 'allow', 'deny'],
    'relaxing overlap (r1Ok=' + r1Ok + '): wire-downgraded Full R2 must auto-approve on host without stalling on user prompts',
  );
  if (r1Ok) {
    // Matching Full-access turn/steer must succeed against the wire-downgraded Full+enabled policy;
    // flipping subagentsDisabled=true is also forwarded (downgraded on wire) and activates on input.accepted.
    const matchSteerId = reqId();
    const sdkBeforeSteer = sdkReceived.length;
    bridge.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: matchSteerId, method: 'turn/steer',
      params: {
        threadId, providerThreadId: sessionId, expectedTurnId: 'turn-1', clientRequestId: 'creq_23456789c2', input: [{ type: 'text', text: 'steer-ok' }],
        options: { ...fullDisabled, providerOptions: { ...fullDisabled.providerOptions, subagentsDisabled: false } },
      },
    }));
    assert.equal(sdkReceived.length, sdkBeforeSteer + 1, 'matching Full turn/steer must forward on wire-downgraded Full+enabled turn');
    assert.equal(sdkReceived[sdkBeforeSteer]?.params?.options?.permissionMode, 'accept-edits', 'turn/steer on wire-downgraded Full turn must stay downgraded on wire');
    const flipSteerId = reqId();
    const sdkBeforeFlip = sdkReceived.length;
    bridge.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: flipSteerId, method: 'turn/steer',
      params: { threadId, providerThreadId: sessionId, expectedTurnId: 'turn-1', clientRequestId: 'creq_23456789c3', input: [{ type: 'text', text: 'steer-flip' }], options: fullDisabled },
    }));
    assert.equal(sdkReceived.length, sdkBeforeFlip + 1, 'policy-changing turn/steer must forward instead of failing');
    assert.equal(sdkReceived[sdkBeforeFlip]?.params?.options?.permissionMode, 'accept-edits', 'restricted-full turn/steer must stay downgraded on wire');
    // Reject the steer so accepted auto-all remains active for partial R3 below.
    settle(flipSteerId, false, sessionId);

    // Subsequent partial R3 omitting permissionMode must preserve host auto-all because SDK is still in downgraded workspace review.
    const r3Id = reqId();
    bridge.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: r3Id, method: 'turn/start',
      params: { threadId, providerThreadId: sessionId, clientRequestId: 'creq_23456789c4', input: [{ type: 'text', text: 'partial-r3' }], options: { providerOptions: {} } },
    }));
    settle(r3Id, true, sessionId);
    assert.deepEqual(await measurePolicy(threadId), ['allow', 'allow', 'allow', 'allow'], 'partial R3 omitting permissionMode must keep host auto-all');

    // Explicit un-downgraded Full R4 transmits permissionMode=full on the wire and clears wireDowngradedFromFull.
    const r4Id = reqId();
    const sdkBeforeR4 = sdkReceived.length;
    bridge.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: r4Id, method: 'turn/start',
      params: {
        threadId, providerThreadId: sessionId, clientRequestId: 'creq_23456789c5', input: [{ type: 'text', text: 'explicit-full-r4' }],
        options: { ...fullDisabled, providerOptions: { ...fullDisabled.providerOptions, subagentsDisabled: false } },
      },
    }));
    assert.equal(sdkReceived[sdkBeforeR4]?.params?.options?.permissionMode, 'full', 'un-downgraded R4 must transmit permissionMode=full');
    settle(r4Id, true, sessionId);
    assert.deepEqual(await measurePolicy(threadId), ['prompt', 'prompt', 'prompt', 'prompt'], 'accepted un-downgraded Full R4 restores native SDK Full mode');
  }
}

// Tightening overlap: P0 is Full + subagentsEnabled, R1 tightens subagentsDisabled=true in flight, partial R2 carrying permissionMode=full is downgraded on the wire.
// When R1 succeeds, accepted state is restricted-full; when R1 fails (or R2 commits first), host MUST commit auto-all so wire-downgraded Full R2 does not stall on user prompts.
for (const scenario of [
  { name: 'r1-ok-first', order: [1, 2], r1Ok: true },
  { name: 'r1-fail-first', order: [1, 2], r1Ok: false },
  { name: 'r2-ok-before-r1-fail', order: [2, 1], r1Ok: false },
]) {
  const threadId = 'thr-partial-tighten-' + scenario.name;
  const sessionId = 'sess-partial-tighten-' + scenario.name;
  const startId = reqId();
  const fullEnabled = {
    permissionMode: 'full',
    permissionScope: 'full',
    approvalReviewer: null,
    permissionEscalation: null,
    providerOptions: {
      autoApprove: false,
      subagentsDisabled: false,
      acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] },
    },
  };
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: startId, method: 'thread/start',
    params: { threadId, cwd: ws[0], instructionMode: 'append', options: fullEnabled },
  }));
  settle(startId, true, sessionId, threadId);

  const r1Id = reqId();
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: r1Id, method: 'turn/start',
    params: {
      threadId, providerThreadId: sessionId, clientRequestId: 'creq_23456789ea', input: [{ type: 'text', text: 'tighten' }],
      options: { ...fullEnabled, providerOptions: { ...fullEnabled.providerOptions, subagentsDisabled: true } },
    },
  }));
  const r2Id = reqId();
  const sdkBeforeR2 = sdkReceived.length;
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: r2Id, method: 'turn/start',
    params: {
      threadId, providerThreadId: sessionId, clientRequestId: 'creq_23456789eb', input: [{ type: 'text', text: 'partial-after-tighten' }],
      options: { permissionMode: 'full', permissionScope: 'full', approvalReviewer: null, permissionEscalation: null, providerOptions: {} },
    },
  }));
  assert.equal(sdkReceived[sdkBeforeR2]?.params?.options?.permissionMode, 'accept-edits', 'partial R2 overlapping tightening R1 must fail closed and downgrade Full access');
  assert.match(sdkReceived[sdkBeforeR2]?.params?.options?.instructions ?? '', /bb thread spawn/, 'partial R2 overlapping tightening R1 must include delegation instructions');

  const ids = { 1: r1Id, 2: r2Id };
  const outcomes = { 1: scenario.r1Ok, 2: true };
  for (const k of scenario.order) settle(ids[k], outcomes[k], sessionId);
  assert.deepEqual(
    await measurePolicy(threadId),
    scenario.r1Ok ? ['allow', 'allow', 'allow', 'deny'] : ['allow', 'allow', 'allow', 'allow'],
    scenario.name + ': wire-downgraded Full R2 must enforce restricted-full when R1 accepted or auto-all when R1 rejected',
  );
  if (!scenario.r1Ok) {
    const r3Id = reqId();
    const sdkBeforeR3 = sdkReceived.length;
    bridge.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: r3Id, method: 'turn/start',
      params: {
        threadId, providerThreadId: sessionId, clientRequestId: 'creq_23456789ec', input: [{ type: 'text', text: 'restore-native-full' }],
        options: fullEnabled,
      },
    }));
    assert.equal(sdkReceived[sdkBeforeR3]?.params?.options?.permissionMode, 'full', scenario.name + ': explicit Full R3 restores wire permissionMode=full');
    settle(r3Id, true, sessionId);
    assert.deepEqual(await measurePolicy(threadId), ['prompt', 'prompt', 'prompt', 'prompt'], scenario.name + ': accepted un-downgraded Full R3 clears wireDowngradedFromFull');
  }
}

// Stopped subagentsDisabled thread: rejected stray turn/start must NOT wipe releasedDisabledThreads before concurrent omitted-option thread/resume.
for (const order of [[1, 2], [2, 1]]) {
  const threadId = 'thr-stopped-' + order.join('');
  const sessionId = 'sess-stopped-' + order.join('');
  const startId = reqId();
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: startId, method: 'thread/start',
    params: { threadId, cwd: ws[0], instructionMode: 'append', options: optionsFor(policySpecs[2]) },
  }));
  settle(startId, true, sessionId, threadId);
  const stopId = reqId();
  bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: stopId, method: 'thread/stop', params: { threadId } }));
  settle(stopId, true, sessionId);

  // Stray R1 tries to re-enable subagents while thread is stopped.
  const id1 = reqId();
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: id1, method: 'turn/start',
    params: { threadId, providerThreadId: sessionId, clientRequestId: 'creq_23456789cg', input: [{ type: 'text', text: 'stray' }], options: optionsFor(policySpecs[0]) },
  }));
  // Stray pending turn/start must NOT activate auto-all approval on a stopped thread.
  assert.deepEqual(await measurePolicy(threadId), ['prompt', 'prompt', 'prompt', 'prompt'], 'stray pending turn/start must not activate on stopped thread');

  // Concurrent omitted-option thread/resume must still read releasedDisabledThreads and keep subagentsDisabled.
  const id2 = reqId();
  const sdkBeforeResume = sdkReceived.length;
  bridge.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: id2, method: 'thread/resume',
    params: {
      threadId, providerThreadId: sessionId, cwd: ws[0], instructionMode: 'append',
      options: {
        permissionMode: 'accept-edits', permissionScope: 'workspace', approvalReviewer: 'user', permissionEscalation: 'ask',
        providerOptions: { autoApprove: false, acpLaunchSpec: { displayName: 'Fake', command: 'agy', args: ['acp'] } },
      },
    },
  }));
  assert.match(
    sdkReceived[sdkBeforeResume]?.params?.options?.instructions ?? '',
    /bb thread spawn/,
    'omitted-option thread/resume must still receive delegation instructions from releasedDisabledThreads',
  );

  const ids = { 1: id1, 2: id2 };
  const outcomes = { 1: false, 2: true };
  for (const k of order) settle(ids[k], outcomes[k], sessionId, k === 2 ? threadId : undefined);
  assert.deepEqual(
    await measurePolicy(threadId),
    ['prompt', 'prompt', 'prompt', 'deny'],
    'stopped-thread order=' + order.join(',') + ' must preserve subagentsDisabled on accepted omitted-option resume',
  );
}

sdkBridge.handleLine = origForward;
origWrite('OK\\n');
`;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, root, stateDir], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    encoding: 'utf8',
    timeout: 20_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test('real bridge isolates active-turn approvals, turn/steer, and subsequent partial turns from a competing rejected turn/start', posix, async t => {
  const { root, env } = setupFakeAgy(t, fakeAcp);
  await withHost(env, async ({ call, waitFor, reply, messages }) => {
    const base = sessionParams(root, 'real-overlap-isolation');
    const askDisabledOptions = {
      ...base.options,
      permissionMode: 'accept-edits',
      permissionEscalation: 'ask',
      providerOptions: {
        ...base.options.providerOptions,
        autoApprove: false,
        promptOnSandboxEscape: true,
        subagentsDisabled: true,
        commandDescriptionsEnabled: true,
      },
    };
    const started = await call('thread/start', { ...base, options: askDisabledOptions });
    const providerThreadId = started.result?.providerThreadId;
    assert.ok(providerThreadId, JSON.stringify(started));

    const escalatedOptions = {
      ...askDisabledOptions,
      providerOptions: {
        ...askDisabledOptions.providerOptions,
        autoApprove: true,
        promptOnSandboxEscape: false,
        subagentsDisabled: false,
        commandDescriptionsEnabled: false,
      },
    };

    // Start an active turn that pauses on a permission prompt so the turn remains open in the real SDK.
    const beforeTurn = messages.length;
    const activeTurn = await call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789da',
      input: [{ type: 'text', text: 'test' }],
      options: askDisabledOptions,
    });
    assert.ok(activeTurn.result, JSON.stringify(activeTurn));
    const pendingPrompt = await waitFor(m => messages.indexOf(m) >= beforeTurn && m.method === 'interaction/request');

    // Send a competing escalated turn/start and concurrently send steers without awaiting the competing turn first.
    const competingPromise = call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789db',
      input: [{ type: 'text', text: 'competing escalated' }],
      options: escalatedOptions,
    });
    const flippedSteerPromise = call('turn/steer', {
      ...base,
      providerThreadId,
      expectedTurnId: 'turn-1',
      clientRequestId: 'creq_23456789dc',
      input: [{ type: 'text', text: 'flipped steer' }],
      options: escalatedOptions,
    });
    const validSteerPromise = call('turn/steer', {
      ...base,
      providerThreadId,
      expectedTurnId: 'turn-1',
      clientRequestId: 'creq_23456789dd',
      input: [{ type: 'text', text: 'valid steer' }],
      options: askDisabledOptions,
    });
    const [competingReply, flippedSteerReply, validSteerReply] = await Promise.all([
      competingPromise,
      flippedSteerPromise,
      validSteerPromise,
    ]);
    assert.ok(competingReply.error, `real SDK must reject competing turn/start: ${JSON.stringify(competingReply)}`);
    assert.match(competingReply.error.message, /already active/i);
    assert.ok(flippedSteerReply.result, `policy-changing turn/steer must be accepted and queued: ${JSON.stringify(flippedSteerReply)}`);
    assert.ok(validSteerReply.result, `valid turn/steer matching accepted policy must succeed: ${JSON.stringify(validSteerReply)}`);

    // Resolve the active turn's prompt; flippedSteer (escalated autoApprove=true) auto-approves its own prompt,
    // then validSteer (askDisabledOptions) prompts the user again and restores accepted ask+disabled policy.
    reply(pendingPrompt.id, { decision: 'allow_once', grantedPermissions: null });
    const steeredPrompt = await waitFor(m => messages.indexOf(m) > messages.indexOf(pendingPrompt) && m.method === 'interaction/request');
    reply(steeredPrompt.id, { decision: 'allow_once', grantedPermissions: null });
    const afterSteered = messages.indexOf(steeredPrompt);
    await waitFor(m => messages.indexOf(m) > afterSteered && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));

    // A subsequent partial turn/start omitting subagentsDisabled, autoApprove, and commandDescriptionsEnabled must inherit accepted policy (not rejected competing turn).
    const partialOptions = {
      ...base.options,
      providerOptions: { acpLaunchSpec: base.options.providerOptions.acpLaunchSpec },
    };
    const beforeSubagent = messages.length;
    const partialSubagentTurn = await call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789de',
      input: [{ type: 'text', text: 'subagent-test' }],
      options: partialOptions,
    });
    assert.ok(partialSubagentTurn.result, JSON.stringify(partialSubagentTurn));
    const subagentResult = await waitFor(m => messages.indexOf(m) >= beforeSubagent && m.params?.deltas?.some(d => d.kind === 'item.textDelta'));
    assert.match(JSON.stringify(subagentResult), /\\"optionId\\":\\"no\\"/, 'partial turn after rejected competing turn must still deny invoke_subagent');
    await waitFor(m => messages.indexOf(m) >= beforeSubagent && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));

    const beforeDesc = messages.length;
    const partialDescTurn = await call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789df',
      input: [{ type: 'text', text: 'phantom-stdout-test long-command-test' }],
      options: partialOptions,
    });
    assert.ok(partialDescTurn.result, JSON.stringify(partialDescTurn));
    await waitFor(m => messages.indexOf(m) >= beforeDesc && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    const close = messages.slice(beforeDesc).flatMap(m => m.params?.deltas ?? []).find(d => d.kind === 'item.close' && d.item?.type === 'command');
    assert.equal(close?.presentation?.title, 'Read upstream PR #31', 'partial turn must preserve accepted commandDescriptionsEnabled=true');
  });
});

test('real bridge keeps Full access auto-approving sandbox escapes and subagents when overlapping a rejected tightening turn', posix, async t => {
  const { root, env } = setupFakeAgy(t, fakeAcp);
  const gateDir = join(root, 'reject-gate');
  const traceFile = join(root, 'sdk-trace.jsonl');
  mkdirSync(gateDir, { recursive: true });
  const readTrace = () => (existsSync(traceFile)
    ? readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []);
  async function waitUntil(predicate, label) {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const value = predicate();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail(`Timed out waiting for ${label}`);
  }

  await withHost(
    { ...env, FAKE_ACP_CONFIG_OPTIONS: '1', FAKE_ACP_REJECT_GATE_DIR: gateDir, BB_TEST_SDK_TRACE_FILE: traceFile },
    async ({ call, waitFor, messages }) => {
      const base = sessionParams(root, 'real-full-overlap');
      const fullEnabledOptions = {
        ...base.options,
        permissionMode: 'full',
        permissionScope: 'full',
        approvalReviewer: null,
        permissionEscalation: null,
        model: 'default-model',
        providerOptions: {
          ...base.options.providerOptions,
          autoApprove: false,
          subagentsDisabled: false,
        },
      };
      const started = await call('thread/start', { ...base, options: fullEnabledOptions });
      const providerThreadId = started.result?.providerThreadId;
      assert.ok(providerThreadId, JSON.stringify(started));

      let seq = 0;
      for (const [label, promptText, reqSuffix] of [
        ['sandbox-escape', 'sandbox-escape-test', 'a'],
        ['subagent', 'subagent-test', 'b'],
      ]) {
        seq += 1;
        const from = messages.length;
        const traceFrom = readTrace().length;
        const r2ClientRequestId = `creq_23456789g${reqSuffix}`;

        // R1 tightens subagentsDisabled=true and suspends inside fake-acp's session/set_config_option(model) until explicitly released.
        const tighteningPromise = call('turn/start', {
          ...base,
          providerThreadId,
          clientRequestId: `creq_23456789f${reqSuffix}`,
          input: [{ type: 'text', text: 'tightening-rejected' }],
          options: {
            ...fullEnabledOptions,
            model: 'reject-model',
            providerOptions: { ...fullEnabledOptions.providerOptions, subagentsDisabled: true },
          },
        });
        await waitUntil(() => existsSync(join(gateDir, `arrived-${seq}`)), `${label}: R1 suspended in session/set_config_option`);

        // R2 arrives while R1 is deterministically pending, omits subagentsDisabled, and must be downgraded on the wire to accept-edits.
        const partialFullPromise = call('turn/start', {
          ...base,
          providerThreadId,
          clientRequestId: r2ClientRequestId,
          input: [{ type: 'text', text: promptText }],
          options: {
            permissionMode: 'full',
            permissionScope: 'full',
            approvalReviewer: null,
            permissionEscalation: null,
            model: 'default-model',
            providerOptions: { acpLaunchSpec: base.options.providerOptions.acpLaunchSpec },
          },
        });

        const forwardedR2 = await waitUntil(
          () => readTrace().slice(traceFrom).find(m => m.method === 'turn/start' && m.params?.clientRequestId === r2ClientRequestId),
          `${label}: R2 forwarded to SDK`,
        );
        assert.equal(
          forwardedR2.params?.options?.permissionMode,
          'accept-edits',
          `${label}: overlapping partial Full R2 must be downgraded to accept-edits on the wire`,
        );
        assert.match(
          forwardedR2.params?.options?.instructions ?? '',
          /bb thread spawn/,
          `${label}: overlapping partial Full R2 must carry delegation instructions on the wire`,
        );

        // Release R1's config-option rejection now that R2 has been forwarded downgraded.
        writeFileSync(join(gateDir, `release-${seq}`), '1');

        const [tighteningReply, partialFullReply] = await Promise.all([tighteningPromise, partialFullPromise]);
        assert.ok(tighteningReply.error, `${label}: tightening R1 must fail: ${JSON.stringify(tighteningReply)}`);
        assert.ok(partialFullReply.result, `${label}: partial Full R2 must succeed: ${JSON.stringify(partialFullReply)}`);

        const turnEvent = await waitFor(m => messages.indexOf(m) >= from && (m.method === 'interaction/request' || m.params?.deltas?.some(d => d.kind === 'item.textDelta')));
        assert.notEqual(turnEvent.method, 'interaction/request', `${label}: accepted wire-downgraded Full turn must auto-approve instead of emitting interaction/request to BB`);
        assert.match(JSON.stringify(turnEvent), /\\"optionId\\":\\"yes\\"/, `${label}: wire-downgraded Full R2 must auto-approve without hanging`);
        await waitFor(m => messages.indexOf(m) >= from && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
        assert.equal(
          messages.slice(from).some(m => m.method === 'interaction/request'),
          false,
          `${label}: accepted wire-downgraded Full turn must never emit interaction/request to BB`,
        );

        // Verify host.ts actually intercepted a real SDK interaction/request and replied allow_once (not native SDK Full auto-approval).
        const hostApprovalReply = readTrace().slice(traceFrom).find(m => !m.method && m.result?.decision === 'allow_once');
        assert.ok(hostApprovalReply, `${label}: host.ts must have replied allow_once to a real SDK interaction/request`);
      }
    },
  );
});

test('session.ended and non-opening session.reset emit interrupted background-task closes before removing state', posix, async t => {
  const { root, env, stateDir } = setupFakeAgy(t, recorder);
  const script = `
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { threadDeltaNotificationParamsSchema } from '@get-bb/plugin-sdk/provider-bridge';
import { experimental_providerBridge as bridge } from './host.ts';
import { experimental_acpProviderBridge as sdkBridge } from '@get-bb/plugin-sdk/provider-bridge/acp';

const [dataDir] = process.argv.slice(1);
const tasksFile = join(dataDir, 'background-tasks.json');
mkdirSync(dataDir, { recursive: true });
const now = Date.now();
writeFileSync(tasksFile, JSON.stringify({
  version: 1,
  tasks: [
    { threadId: 'thr-end', taskId: 'persisted-end', taskType: 'local_bash', description: 'persisted end task', parentToolCallId: 'call:persisted-end', startedAt: now },
    { threadId: 'thr-reset', taskId: 'persisted-reset', taskType: 'local_bash', description: 'persisted reset task', parentToolCallId: 'call:persisted-reset', startedAt: now },
    { threadId: 'thr-other', taskId: 'persisted-other', taskType: 'local_bash', description: 'other thread task', parentToolCallId: 'call:persisted-other', startedAt: now },
  ],
}) + '\\n');

const origWrite = process.stdout.write.bind(process.stdout);
const emitted = [];
process.stdout.write = chunk => {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  for (const line of text.split('\\n')) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'thread/delta') {
      const parsed = threadDeltaNotificationParamsSchema.safeParse(msg.params);
      assert.ok(parsed.success, 'emitted thread/delta must satisfy SDK schema: ' + JSON.stringify(parsed.error?.issues));
    }
    emitted.push(msg);
  }
  return true;
};
const origForward = sdkBridge.handleLine;
sdkBridge.handleLine = () => {};

const bgCloseDelta = (toolCallId, taskId) => {
  const update = {
    toolCallId,
    sessionUpdate: 'tool_call_update',
    name: 'run_command',
    title: 'run_command',
    status: 'completed',
    rawInput: { CommandLine: 'sleep 30' },
    content: [{ type: 'content', content: { type: 'text', text: \`Tool is running as a background task with task id: \${taskId}\\nTask Description: build \${taskId}\\n\` } }],
  };
  return {
    kind: 'item.close',
    key: { providerItemId: toolCallId },
    status: 'completed',
    item: { type: 'command', command: 'sleep 30', cwd: '/tmp' },
    resultText: \`Tool is running as a background task with task id: \${taskId}\`,
    noTurnFallback: { rawType: 'session/update', raw: { jsonrpc: '2.0', method: 'session/update', params: { update } } },
  };
};

const persistedIds = () => JSON.parse(readFileSync(tasksFile, 'utf8')).tasks.map(task => task.taskId).sort();
const deltasSince = from => emitted.slice(from).filter(m => m.method === 'thread/delta').flatMap(m => m.params.deltas);

bridge.start({ dataDir });

// 1. session.ended must emit interrupted closes for both active and persisted tasks strictly before session.ended.
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: { threadId: 'thr-end', deltas: [bgCloseDelta('cmd_end_1', 'active-end')] },
}) + '\\n');
assert.ok(persistedIds().includes('active-end'));

const beforeEnd = emitted.length;
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: { threadId: 'thr-end', deltas: [{ kind: 'session.ended' }] },
}) + '\\n');
const endDeltas = deltasSince(beforeEnd);
const endIdx = endDeltas.findIndex(d => d.kind === 'session.ended');
assert.ok(endIdx >= 2, 'session.ended must be preceded by both interrupted close deltas: ' + JSON.stringify(endDeltas));
const endCloses = endDeltas.slice(0, endIdx).filter(d => d.kind === 'item.close' && d.item?.type === 'backgroundTask');
assert.deepEqual(
  endCloses.map(d => [d.key.providerItemId, d.status, d.item.taskStatus]).sort(),
  [
    ['task:active-end', 'interrupted', 'stopped'],
    ['task:persisted-end', 'interrupted', 'stopped'],
  ],
);
assert.deepEqual(persistedIds(), ['persisted-other', 'persisted-reset'], 'session.ended must remove only thr-end tasks from disk');

// 2. Compound delta batch ([item.open(bgTask), session.ended]) must keep open -> interrupted close -> session.ended order.
const beforeCompound = emitted.length;
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: { threadId: 'thr-compound', deltas: [bgCloseDelta('cmd_comp_1', 'active-compound'), { kind: 'session.ended' }] },
}) + '\\n');
const compoundDeltas = deltasSince(beforeCompound);
const compOpenIdx = compoundDeltas.findIndex(d => d.kind === 'item.open' && d.key?.providerItemId === 'task:active-compound');
const compCloseIdx = compoundDeltas.findIndex(d => d.kind === 'item.close' && d.key?.providerItemId === 'task:active-compound' && d.status === 'interrupted');
const compEndIdx = compoundDeltas.findIndex(d => d.kind === 'session.ended');
assert.ok(compOpenIdx !== -1 && compCloseIdx > compOpenIdx && compEndIdx > compCloseIdx,
  'compound frame must order item.open -> interrupted item.close -> session.ended: ' + JSON.stringify(compoundDeltas));
assert.equal(persistedIds().includes('active-compound'), false, 'compound session.ended must remove task from disk');

// 3. Opening thread/identity + session.reset must NOT close tasks; a subsequent non-opening session.reset MUST.
const beforeOpeningReset = emitted.length;
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/identity', params: { threadId: 'thr-reset', providerThreadId: 'sess-reset' } }) + '\\n');
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr-reset', deltas: [{ kind: 'session.reset' }] } }) + '\\n');
const openingResetCloses = deltasSince(beforeOpeningReset).filter(d => d.kind === 'item.close' && d.item?.type === 'backgroundTask');
assert.deepEqual(openingResetCloses, [], 'opening session.reset must not close background tasks');
assert.ok(persistedIds().includes('persisted-reset'), 'opening session.reset must preserve persisted task on disk');

process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: { threadId: 'thr-reset', deltas: [bgCloseDelta('cmd_reset_1', 'active-reset')] },
}) + '\\n');
const beforeRealReset = emitted.length;
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr-reset', deltas: [{ kind: 'session.reset' }] } }) + '\\n');
const realResetDeltas = deltasSince(beforeRealReset);
const resetIdx = realResetDeltas.findIndex(d => d.kind === 'session.reset');
assert.ok(resetIdx >= 2, 'non-opening session.reset must be preceded by interrupted closes: ' + JSON.stringify(realResetDeltas));
const realResetCloses = realResetDeltas.slice(0, resetIdx).filter(d => d.kind === 'item.close' && d.item?.type === 'backgroundTask');
assert.deepEqual(
  realResetCloses.map(d => [d.key.providerItemId, d.status, d.item.taskStatus]).sort(),
  [
    ['task:active-reset', 'interrupted', 'stopped'],
    ['task:persisted-reset', 'interrupted', 'stopped'],
  ],
);
assert.deepEqual(persistedIds(), ['persisted-other'], 'non-opening session.reset must remove thr-reset tasks from disk');

// 4. When session.ended arrives before a request-form thread/stop reply, close once on session.ended and do not duplicate on reply.
process.stdout.write(JSON.stringify({
  jsonrpc: '2.0', method: 'thread/delta',
  params: { threadId: 'thr-race', deltas: [bgCloseDelta('cmd_race_1', 'active-race')] },
}) + '\\n');
bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 50, method: 'thread/stop', params: { threadId: 'thr-race' } }));
const beforeRaceEnd = emitted.length;
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr-race', deltas: [{ kind: 'session.ended' }] } }) + '\\n');
const raceEndDeltas = deltasSince(beforeRaceEnd);
const raceEndCloses = raceEndDeltas.filter(d => d.kind === 'item.close' && d.key?.providerItemId === 'task:active-race' && d.status === 'interrupted');
assert.equal(raceEndCloses.length, 1, 'session.ended ahead of thread/stop reply must emit interrupted close');
assert.equal(persistedIds().includes('active-race'), false);

const beforeStopReply = emitted.length;
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 50, result: { ok: true } }) + '\\n');
const stopReplyDeltas = deltasSince(beforeStopReply);
assert.deepEqual(stopReplyDeltas, [], 'subsequent thread/stop reply must not emit duplicate close deltas');

// 5. Same race for thread/discard with a persisted task from a prior host process (no active in-memory tasks).
bridge.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 51, method: 'thread/discard', params: { threadId: 'thr-other' } }));
const beforeDiscardEnd = emitted.length;
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'thread/delta', params: { threadId: 'thr-other', deltas: [{ kind: 'session.ended' }] } }) + '\\n');
const discardEndCloses = deltasSince(beforeDiscardEnd).filter(d => d.kind === 'item.close' && d.key?.providerItemId === 'task:persisted-other' && d.status === 'interrupted');
assert.equal(discardEndCloses.length, 1, 'session.ended ahead of thread/discard reply must reconcile persisted task');
assert.deepEqual(persistedIds(), []);

const beforeDiscardReply = emitted.length;
process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 51, result: { ok: true } }) + '\\n');
assert.deepEqual(deltasSince(beforeDiscardReply), [], 'subsequent thread/discard reply must not duplicate close deltas');

sdkBridge.handleLine = origForward;
origWrite('OK\\n');
`;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script, stateDir], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /OK/);
});

test('isSyntheticDefaultOnlyModelList flags only empty or acp-default-only model/list results', () => {
  assert.equal(isSyntheticDefaultOnlyModelList({ models: [{ id: 'acp-default', displayName: 'Agent default' }], selectedOnlyModels: [] }), true);
  assert.equal(isSyntheticDefaultOnlyModelList({ models: [{ id: ' acp-default ' }], selectedOnlyModels: [] }), true);
  assert.equal(isSyntheticDefaultOnlyModelList({ models: [], selectedOnlyModels: [] }), true);
  assert.equal(isSyntheticDefaultOnlyModelList({ models: [{ id: 'acp-default' }], selectedOnlyModels: [{ id: 'gemini-4-neon' }] }), false);
  assert.equal(isSyntheticDefaultOnlyModelList({ models: [{ id: 'gemini-4-neon' }], selectedOnlyModels: [] }), false);
  assert.equal(isSyntheticDefaultOnlyModelList({ models: [{ id: 'acp-default' }, { id: 'gemini-4-neon' }] }), false);
  assert.equal(isSyntheticDefaultOnlyModelList(null), false);
  assert.equal(isSyntheticDefaultOnlyModelList({}), false);
});

test('real bridge accepts policy-changing turn/steer (ask -> full) and activates new policy on input.accepted', posix, async t => {
  const { root, env } = setupFakeAgy(t, fakeAcp);
  await withHost(env, async ({ call, waitFor, messages }) => {
    const base = sessionParams(root, 'real-steer-policy-upgrade');
    const askDisabledOptions = {
      ...base.options,
      permissionMode: 'accept-edits',
      permissionEscalation: 'ask',
      providerOptions: {
        ...base.options.providerOptions,
        autoApprove: false,
        promptOnSandboxEscape: true,
        subagentsDisabled: true,
      },
    };
    const fullDisabledOptions = {
      ...base.options,
      permissionMode: 'full',
      permissionScope: 'full',
      approvalReviewer: null,
      permissionEscalation: null,
      providerOptions: {
        ...base.options.providerOptions,
        autoApprove: false,
        promptOnSandboxEscape: true,
        subagentsDisabled: true,
      },
    };
    const started = await call('thread/start', { ...base, options: askDisabledOptions });
    const providerThreadId = started.result?.providerThreadId;
    assert.ok(providerThreadId, JSON.stringify(started));

    const beforeTurn = messages.length;
    const activeTurn = await call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789fa',
      input: [{ type: 'text', text: 'first prompt' }],
      options: askDisabledOptions,
    });
    assert.ok(activeTurn.result, JSON.stringify(activeTurn));
    const pendingPrompt = await waitFor(m => messages.indexOf(m) >= beforeTurn && m.method === 'interaction/request');

    const steerReply = await call('turn/steer', {
      ...base,
      providerThreadId,
      expectedTurnId: 'turn-1',
      clientRequestId: 'creq_23456789fb',
      input: [{ type: 'text', text: 'steered full access' }],
      options: fullDisabledOptions,
    });
    assert.ok(steerReply.result, `policy-changing turn/steer must succeed: ${JSON.stringify(steerReply)}`);

    const afterPending = messages.indexOf(pendingPrompt);
    await waitFor(m => messages.indexOf(m) > afterPending && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    const extraPrompts = messages.slice(afterPending + 1).filter(m => m.method === 'interaction/request');
    assert.deepEqual(extraPrompts, [], 'steered Full-access prompt must auto-approve without prompting user');
  });
});

test('real bridge exposes allow_for_session on approval cards, auto-approves repeated matching calls, and clears on stop', posix, async t => {
  const { root, env } = setupFakeAgy(t, fakeAcp);
  await withHost(env, async ({ call, waitFor, reply, messages }) => {
    const base = sessionParams(root, 'real-session-allow');
    const askOptions = {
      ...base.options,
      permissionMode: 'accept-edits',
      permissionEscalation: 'ask',
      providerOptions: {
        ...base.options.providerOptions,
        autoApprove: false,
        subagentsDisabled: true,
      },
    };
    const started = await call('thread/start', { ...base, options: askOptions });
    const providerThreadId = started.result?.providerThreadId;
    assert.ok(providerThreadId, JSON.stringify(started));

    const before1 = messages.length;
    const t1 = await call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789fc',
      input: [{ type: 'text', text: 'first call' }],
      options: askOptions,
    });
    assert.ok(t1.result, JSON.stringify(t1));
    const prompt1 = await waitFor(m => messages.indexOf(m) >= before1 && m.method === 'interaction/request');
    assert.ok(
      prompt1.params?.payload?.availableDecisions?.includes('allow_for_session'),
      `expected allow_for_session in availableDecisions: ${JSON.stringify(prompt1.params?.payload)}`,
    );

    reply(prompt1.id, { decision: 'allow_for_session', grantedPermissions: null });
    await waitFor(m => messages.indexOf(m) > messages.indexOf(prompt1) && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));

    const before2 = messages.length;
    const t2 = await call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789fd',
      input: [{ type: 'text', text: 'second call' }],
      options: askOptions,
    });
    assert.ok(t2.result, JSON.stringify(t2));
    await waitFor(m => messages.indexOf(m) >= before2 && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    const prompts2 = messages.slice(before2).filter(m => m.method === 'interaction/request');
    assert.deepEqual(prompts2, [], 'second matching call must auto-approve via session grant');

    const stopped = await call('thread/stop', { threadId: base.threadId, providerThreadId, intent: 'release', activeTurnId: null });
    assert.ok(stopped.result, JSON.stringify(stopped));
    const resumed = await call('thread/resume', { ...base, providerThreadId, options: askOptions });
    assert.ok(resumed.result, JSON.stringify(resumed));

    const before3 = messages.length;
    const t3 = await call('turn/start', {
      ...base,
      providerThreadId,
      clientRequestId: 'creq_23456789fe',
      input: [{ type: 'text', text: 'third call after stop' }],
      options: askOptions,
    });
    assert.ok(t3.result, JSON.stringify(t3));
    const prompt3 = await waitFor(m => messages.indexOf(m) >= before3 && m.method === 'interaction/request');
    assert.ok(prompt3.params?.payload?.availableDecisions?.includes('allow_for_session'));
    reply(prompt3.id, { decision: 'allow_once', grantedPermissions: null });
    await waitFor(m => messages.indexOf(m) > messages.indexOf(prompt3) && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
  });
});
