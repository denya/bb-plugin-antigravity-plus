import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import {
  AGY_ACP_PROXY_EPHEMERAL_DISCOVERY_FLAG,
  AGY_ACP_PROXY_FLAG,
  AGY_ACP_PROXY_STATE_DIR_ENV,
  AGY_ACP_PROXY_THREAD_ID_ENV,
  AgyAcpProxy,
  advertiseDelete,
  advertiseFork,
  createInstructionStore,
  createProxyLineHandlers,
  createSessionInstructionsCoordinator,
  describeOutdatedAgy,
  extractSystemInstructions,
  isAgyVersionTooOld,
  parseAgyVersion,
  repointBridgeMcpServers,
  touchProxyHostCopy,
  withSystemPrompt,
} from '../acp-proxy.ts';
import { resolveAntigravityLaunchSpec } from '../cli.ts';
import { sessionParams, setupFakeAgy, withHost } from './host-bridge-fixture.mjs';

const BLOCK = '<system_instructions>\nUse bb rules.\n</system_instructions>';
const line = message => JSON.stringify({ jsonrpc: '2.0', ...message });

function harness(store = createInstructionStore(undefined)) {
  const toAgent = [];
  const toClient = [];
  const logs = [];
  const proxy = new AgyAcpProxy({ toAgent: l => toAgent.push(JSON.parse(l)), toClient: l => toClient.push(JSON.parse(l)), store, log: m => logs.push(m) });
  return { proxy, toAgent, toClient, logs, store };
}

function openSession(h, mcpServers = [{ name: 'bb-bridge', command: 'node', args: [], env: [] }]) {
  h.proxy.fromClient(line({ id: 1, method: 'session/new', params: { cwd: '/work', mcpServers } }));
  h.proxy.fromAgent(line({ id: 1, result: { sessionId: 's1' } }));
  h.toAgent.length = 0;
  h.toClient.length = 0;
}

test('extracts only a well-formed bridge instructions block', () => {
  assert.equal(extractSystemInstructions(BLOCK), 'Use bb rules.');
  assert.equal(extractSystemInstructions(`${BLOCK}\n`), 'Use bb rules.');
  assert.equal(extractSystemInstructions('<system_instructions>\nunterminated'), undefined);
  assert.equal(extractSystemInstructions('hello <system_instructions>x</system_instructions>'), undefined);
  assert.equal(extractSystemInstructions('<system_instructions>\n  \n</system_instructions>'), undefined);
  assert.equal(extractSystemInstructions(42), undefined);
});

test('adds a system prompt to _meta without replacing one the client set', () => {
  assert.deepEqual(withSystemPrompt(undefined, 'a'), { antigravity: { systemPrompt: { append: 'a' } } });
  assert.deepEqual(withSystemPrompt({ other: 1, antigravity: { tier: true } }, 'a'), { other: 1, antigravity: { tier: true, systemPrompt: { append: 'a' } } });
  const own = { antigravity: { systemPrompt: { append: 'mine' } } };
  assert.equal(withSystemPrompt(own, 'a'), own);
});

test('passes unrelated traffic through unchanged, including non-JSON lines', () => {
  const sent = [];
  const proxy = new AgyAcpProxy({ toAgent: l => sent.push(l), toClient: l => sent.push(l), store: createInstructionStore(undefined) });
  const raw = '{"jsonrpc":"2.0","id":7,"method":"session/set_mode","params":{"sessionId":"s1","modeId":"plan"}}';
  proxy.fromClient(raw);
  proxy.fromClient('not json');
  proxy.fromAgent('{"jsonrpc":"2.0","method":"session/update","params":{}}');
  assert.deepEqual(sent, [raw, 'not json', '{"jsonrpc":"2.0","method":"session/update","params":{}}']);
});

test('moves the first-prompt instructions block into a live session/resume system prompt', () => {
  const h = harness();
  openSession(h);
  h.proxy.fromClient(line({ id: 2, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: BLOCK }, { type: 'text', text: '/plan do it' }] } }));
  assert.equal(h.toAgent.length, 1);
  const resume = h.toAgent[0];
  assert.equal(resume.method, 'session/resume');
  assert.match(resume.id, /^bb-agy-acp-proxy:/);
  assert.deepEqual(resume.params, {
    sessionId: 's1',
    cwd: '/work',
    mcpServers: [{ name: 'bb-bridge', command: 'node', args: [], env: [] }],
    _meta: { antigravity: { systemPrompt: { append: 'Use bb rules.' } } },
  });
  h.proxy.fromClient(line({ method: 'session/cancel', params: { sessionId: 's1' } }));
  assert.equal(h.toAgent.length, 1, 'later client messages wait for the resume');
  h.proxy.fromAgent(line({ id: resume.id, result: { configOptions: [] } }));
  assert.deepEqual(h.toClient, [], 'the proxy-originated response stays in the proxy');
  assert.deepEqual(h.toAgent.slice(1), [
    { jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: '/plan do it' }] } },
    { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 's1' } },
  ]);
  assert.equal(h.store.get('s1'), 'Use bb rules.');
});

test('falls back to the original prompt when agy rejects the resume', () => {
  const h = harness();
  openSession(h);
  const prompt = { id: 2, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: BLOCK }, { type: 'text', text: 'hi' }] } };
  h.proxy.fromClient(line(prompt));
  h.proxy.fromAgent(line({ id: h.toAgent[0].id, error: { code: -32601, message: 'no' } }));
  assert.deepEqual(h.toAgent[1], { jsonrpc: '2.0', ...prompt });
  assert.equal(h.logs.length, 1);
});

test('leaves prompts alone when there is no block, no other input, or no known session', () => {
  const h = harness();
  openSession(h);
  const prompts = [
    { id: 2, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hi' }] } },
    { id: 3, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: BLOCK }] } },
    { id: 4, method: 'session/prompt', params: { sessionId: 'unknown', prompt: [{ type: 'text', text: BLOCK }, { type: 'text', text: 'hi' }] } },
  ];
  for (const p of prompts) h.proxy.fromClient(line(p));
  assert.deepEqual(h.toAgent, prompts.map(p => ({ jsonrpc: '2.0', ...p })));
});

test('re-applies stored instructions when the bridge loads or resumes the session', () => {
  const h = harness();
  h.store.set('s1', 'Use bb rules.');
  h.proxy.fromClient(line({ id: 5, method: 'session/load', params: { sessionId: 's1', cwd: '/work', mcpServers: [] } }));
  h.proxy.fromClient(line({ id: 6, method: 'session/resume', params: { sessionId: 's1', cwd: '/work', mcpServers: [], _meta: { antigravity: { systemPrompt: { append: 'mine' } } } } }));
  h.proxy.fromClient(line({ id: 7, method: 'session/load', params: { sessionId: 'other', cwd: '/work', mcpServers: [] } }));
  assert.deepEqual(h.toAgent[0].params._meta, { antigravity: { systemPrompt: { append: 'Use bb rules.' } } });
  assert.deepEqual(h.toAgent[1].params._meta, { antigravity: { systemPrompt: { append: 'mine' } } });
  assert.equal(h.toAgent[2].params._meta, undefined);
});

test('persists instructions per session and refuses unsafe session ids as file names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-proxy-store-'));
  try {
    createInstructionStore(dir).set('abc-123', 'rules');
    createInstructionStore(dir).set('../escape', 'nope');
    assert.equal(createInstructionStore(dir).get('abc-123'), 'rules');
    assert.equal(createInstructionStore(dir).get('../escape'), undefined);
    assert.deepEqual(readdirSync(dir), ['abc-123.json']);

    mkdirSync(join(dir, 'failed-rename.json'));
    const store = createInstructionStore(dir);
    store.set('failed-rename', 'in memory');
    assert.equal(store.get('failed-rename'), 'in memory');
    assert.deepEqual(readdirSync(dir).sort(), ['abc-123.json', 'failed-rename.json']);

    writeFileSync(join(dir, 'oversized-id.json'), `{"version":1,"instructions":"ok"}${' '.repeat(4 * 1024 * 1024 + 64)}`);
    assert.equal(createInstructionStore(dir).get('oversized-id'), undefined, 'oversized instruction file must fail closed');
    if (process.platform !== 'win32') {
      execFileSync('mkfifo', [join(dir, 'fifo-id.json')]);
      assert.equal(createInstructionStore(dir).get('fifo-id'), undefined, 'FIFO instruction file must not hang');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session launches go through the proxy; provider requests and BB_AGY_ACP_PROXY=0 do not', () => {
  const proxy = { hostFile: '/plugin/host.mjs', stateDir: '/data/acp-proxy/instructions' };
  const spec = () => ({ displayName: 'Antigravity CLI', command: 'agy', args: ['acp', '--disable-telemetry'], env: {} });
  const start = { method: 'thread/start', params: { options: { providerOptions: { acpLaunchSpec: spec() } } } };
  resolveAntigravityLaunchSpec(start, proxy);
  const launched = start.params.options.providerOptions.acpLaunchSpec;
  assert.equal(launched.command, process.execPath);
  assert.deepEqual(launched.args.slice(0, 2), ['/plugin/host.mjs', AGY_ACP_PROXY_FLAG]);
  assert.match(launched.args[2], /agy(\.exe)?$/);
  assert.deepEqual(launched.args.slice(3), ['acp', '--disable-telemetry']);
  assert.equal(launched.env[AGY_ACP_PROXY_STATE_DIR_ENV], proxy.stateDir);
  resolveAntigravityLaunchSpec(start, proxy);
  assert.equal(launched.args.length, 5, 'rewriting twice is a no-op');

  for (const request of [
    { method: 'provider/usage', params: { providerOptions: { acpLaunchSpec: spec() } } },
    { method: 'thread/start', params: { options: { envVars: { BB_AGY_ACP_PROXY: '0' }, providerOptions: { acpLaunchSpec: spec() } } } },
    { method: 'thread/start', params: { options: { providerOptions: { acpLaunchSpec: { ...spec(), env: { BB_AGY_ACP_PROXY: '0' } } } } } },
  ]) {
    resolveAntigravityLaunchSpec(request, proxy);
    const options = request.params.providerOptions ?? request.params.options.providerOptions;
    assert.notEqual(options.acpLaunchSpec.command, process.execPath);
    assert.deepEqual(options.acpLaunchSpec.args, ['acp', '--disable-telemetry']);
  }
});

test('the host module runs as the proxy process in front of the agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-proxy-run-'));
  const record = join(dir, 'received.jsonl');
  const host = fileURLToPath(new URL('../host.ts', import.meta.url));
  const agent = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const child = spawn(process.execPath, [host, AGY_ACP_PROXY_FLAG, process.execPath, agent], {
    env: { ...process.env, RECORD_FILE: record, ELECTRON_RUN_AS_NODE: '1', [AGY_ACP_PROXY_STATE_DIR_ENV]: join(dir, 'state') },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    const replies = new Map();
    createInterface({ input: child.stdout }).on('line', l => { const m = JSON.parse(l); replies.get(m.id)?.(m); });
    const call = (id, method, params) => new Promise(resolve => { replies.set(id, resolve); child.stdin.write(line({ id, method, params }) + '\n'); });
    const initialized = await call(1, 'initialize', { protocolVersion: 1 });
    assert.equal(initialized.result._meta.electronRunAsNode, null);
    await call(2, 'session/new', { cwd: dir, mcpServers: [] });
    const result = await call(3, 'session/prompt', { sessionId: 'rec-session', prompt: [{ type: 'text', text: BLOCK }, { type: 'text', text: 'hi' }] });
    assert.equal(result.result.stopReason, 'end_turn');
    const received = readFileSync(record, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(received.map(m => m.method), ['initialize', 'session/new', 'session/resume', 'session/prompt']);
    assert.deepEqual(received[2].params._meta, { antigravity: { systemPrompt: { append: 'Use bb rules.' } } });
    assert.deepEqual(received[3].params.prompt, [{ type: 'text', text: 'hi' }]);
    assert.deepEqual(readdirSync(join(dir, 'state')), ['rec-session.json']);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recognizes an agy CLI too old for acp', () => {
  assert.deepEqual(parseAgyVersion('1.5.14\n'), [1, 5, 14]);
  assert.deepEqual(parseAgyVersion('agy version 1.1.24 (abc)'), [1, 1, 24]);
  assert.equal(parseAgyVersion('dev build'), undefined);
  assert.equal(isAgyVersionTooOld([1, 1, 24]), true);
  assert.equal(isAgyVersionTooOld([1, 4, 99]), true);
  assert.equal(isAgyVersionTooOld([1, 5, 0]), false);
  assert.equal(isAgyVersionTooOld([2, 0, 0]), false);
  assert.match(describeOutdatedAgy('/bin/agy', () => '1.1.24'), /Antigravity CLI 1\.1\.24 \(\/bin\/agy\) is too old for bb: `agy acp` needs 1\.5\.0 or later\. Run `agy update`/);
  assert.equal(describeOutdatedAgy('/bin/agy', () => '1.5.14'), undefined);
  assert.equal(describeOutdatedAgy('/bin/agy', () => { throw new Error('ENOENT'); }), undefined);
});

test('the proxy explains an outdated agy before its own error', { skip: process.platform === 'win32' }, async () => {
  const agent = fileURLToPath(new URL('./fake-old-agy.mjs', import.meta.url));
  chmodSync(agent, 0o755);
  const host = fileURLToPath(new URL('../host.ts', import.meta.url));
  const child = spawn(process.execPath, [
    '--disable-warning=ExperimentalWarning', host, AGY_ACP_PROXY_FLAG, agent, 'acp',
  ], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 2);
  const lines = stderr.trim().split('\n');
  assert.match(lines[0], /Antigravity CLI 1\.1\.24 .* is too old for bb/);
  assert.equal(lines[1], 'Error: unexpected argument "acp".');
});

test('advertises session/fork only when the proxy can fork', () => {
  const init = { id: 1, method: 'initialize', params: { protocolVersion: 1 } };
  const result = { id: 1, result: { agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } } } };
  const withFork = harness();
  withFork.proxy = new AgyAcpProxy({ toAgent: l => withFork.toAgent.push(JSON.parse(l)), toClient: l => withFork.toClient.push(JSON.parse(l)), store: withFork.store, fork: () => 'x' });
  withFork.proxy.fromClient(line(init));
  withFork.proxy.fromAgent(line(result));
  assert.deepEqual(withFork.toClient[0].result.agentCapabilities.sessionCapabilities, { resume: {}, close: {}, fork: {} });
  assert.equal(withFork.toClient[0].result.agentCapabilities.loadSession, true);
  const without = harness();
  without.proxy.fromClient(line(init));
  without.proxy.fromAgent(line(result));
  assert.equal(without.toClient[0].result.agentCapabilities.sessionCapabilities.fork, undefined);
  assert.deepEqual(advertiseFork({ id: 2, result: {} }).result.agentCapabilities.sessionCapabilities, { fork: {} });
});

function forkHarness(fork) {
  const h = harness();
  h.proxy = new AgyAcpProxy({ toAgent: l => h.toAgent.push(JSON.parse(l)), toClient: l => h.toClient.push(JSON.parse(l)), store: h.store, fork, log: m => h.logs.push(m) });
  return h;
}

test('forks by copying the conversation and resuming the copy with the source instructions', () => {
  const forked = [];
  const h = forkHarness(source => { forked.push(source); return 'copy-1'; });
  h.store.set('src', 'Use bb rules.');
  const mcp = [{ name: 'bb-bridge', command: 'node', args: [], env: [] }];
  h.proxy.fromClient(line({ id: 9, method: 'session/fork', params: { sessionId: 'src', cwd: '/work', mcpServers: mcp, additionalDirectories: ['/extra'] } }));
  assert.deepEqual(forked, ['src']);
  assert.equal(h.store.get('copy-1'), 'Use bb rules.');
  const resume = h.toAgent[0];
  assert.equal(resume.method, 'session/resume');
  assert.deepEqual(resume.params, { sessionId: 'copy-1', cwd: '/work', mcpServers: mcp, additionalDirectories: ['/extra'], _meta: { antigravity: { systemPrompt: { append: 'Use bb rules.' } } } });
  h.proxy.fromAgent(line({ id: resume.id, result: { configOptions: [{ id: 'model' }], sessionId: 'ignored' } }));
  assert.deepEqual(h.toClient, [{ jsonrpc: '2.0', id: 9, result: { configOptions: [{ id: 'model' }], sessionId: 'copy-1' } }]);
});

test('reports fork failures to bb as errors', () => {
  const copyFails = forkHarness(() => { throw new Error('disk full'); });
  copyFails.proxy.fromClient(line({ id: 9, method: 'session/fork', params: { sessionId: 'src', cwd: '/work', mcpServers: [] } }));
  assert.equal(copyFails.toAgent.length, 0);
  assert.match(copyFails.toClient[0].error.message, /Could not fork the Antigravity conversation: disk full/);

  const openFails = forkHarness(() => 'copy-1');
  openFails.proxy.fromClient(line({ id: 9, method: 'session/fork', params: { sessionId: 'src', cwd: '/work', mcpServers: [] } }));
  assert.equal(openFails.toAgent[0].params._meta, undefined, 'no instructions stored for the source');
  openFails.proxy.fromAgent(line({ id: openFails.toAgent[0].id, error: { code: -32000, message: 'nope' } }));
  assert.match(openFails.toClient[0].error.message, /could not open it: nope/);

  const noFork = harness();
  noFork.proxy.fromClient(line({ id: 9, method: 'session/fork', params: { sessionId: 'src' } }));
  assert.equal(noFork.toAgent[0].method, 'session/fork', 'without a forker the request reaches agy unchanged');
});

test('with BB_AGY_ACP_PROXY=0 a started proxy relays lines unchanged and offers no fork', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-proxy-off-'));
  const record = join(dir, 'received.jsonl');
  const host = fileURLToPath(new URL('../host.ts', import.meta.url));
  const agent = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const child = spawn(process.execPath, [host, AGY_ACP_PROXY_FLAG, process.execPath, agent], {
    env: { ...process.env, RECORD_FILE: record, BB_AGY_ACP_PROXY: '0' },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  try {
    const replies = new Map();
    createInterface({ input: child.stdout }).on('line', l => { const m = JSON.parse(l); replies.get(m.id)?.(m); });
    const call = (id, method, params) => new Promise(resolve => { replies.set(id, resolve); child.stdin.write(line({ id, method, params }) + '\n'); });
    const init = await call(1, 'initialize', { protocolVersion: 1 });
    assert.equal(init.result.agentCapabilities.sessionCapabilities, undefined);
    await call(2, 'session/new', { cwd: dir, mcpServers: [] });
    const prompt = [{ type: 'text', text: BLOCK }, { type: 'text', text: 'hi' }];
    await call(3, 'session/prompt', { sessionId: 'rec-session', prompt });
    const received = readFileSync(record, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(received.map(m => m.method), ['initialize', 'session/new', 'session/prompt']);
    assert.deepEqual(received[2].params.prompt, prompt);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reports a chat reply to /compact as a failed compaction, and leaves real compactions alone', () => {
  const chunk = (sessionId, text) => line({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
  const compact = id => line({ id, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: '/compact' }] } });

  const failed = harness();
  failed.proxy.fromClient(compact(4));
  failed.proxy.fromAgent(chunk('s1', 'There is nothing to compact yet.'));
  failed.proxy.fromAgent(chunk('other', 'unrelated'));
  failed.proxy.fromAgent(line({ id: 4, result: { stopReason: 'end_turn' } }));
  const methods = failed.toClient.map(m => m.method ?? `response:${m.id}`);
  assert.deepEqual(methods, ['session/update', 'session/update', 'session/update', 'response:4'], 'the failure precedes the response');
  const update = failed.toClient[2].params.update;
  assert.equal(failed.toClient[2].params.sessionId, 's1');
  assert.equal(update.sessionUpdate, 'compaction_update');
  assert.equal(update.status, 'failed');
  assert.match(update.compactionId, /^bb-agy-acp-proxy:compact-/);
  assert.equal(update.error, 'Antigravity did not compact the conversation: There is nothing to compact yet.');

  const real = harness();
  real.proxy.fromClient(compact(5));
  real.proxy.fromAgent(line({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 10, size: 100 } } }));
  real.proxy.fromAgent(line({ id: 5, result: { stopReason: 'end_turn' } }));
  assert.equal(real.toClient.some(m => m.params?.update?.sessionUpdate === 'compaction_update'), false);

  const cancelled = harness();
  cancelled.proxy.fromClient(compact(6));
  cancelled.proxy.fromAgent(chunk('s1', 'partial'));
  cancelled.proxy.fromAgent(line({ id: 6, result: { stopReason: 'cancelled' } }));
  assert.equal(cancelled.toClient.some(m => m.params?.update?.sessionUpdate === 'compaction_update'), false, 'bb already treats cancelled as interrupted');

  const toolOnly = harness();
  toolOnly.proxy.fromClient(compact(8));
  toolOnly.proxy.fromAgent(line({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } } }));
  toolOnly.proxy.fromAgent(line({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 't', title: 'ls' } } }));
  toolOnly.proxy.fromAgent(line({ id: 8, result: { stopReason: 'end_turn' } }));
  const toolOnlyUpdate = toolOnly.toClient.find(m => m.params?.update?.sessionUpdate === 'compaction_update');
  assert.match(toolOnlyUpdate.params.update.error, /passed \/compact to the model/);

  const ordinary = harness();
  ordinary.proxy.fromClient(line({ id: 7, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'compact this file please' }] } }));
  ordinary.proxy.fromAgent(chunk('s1', 'Sure.'));
  ordinary.proxy.fromAgent(line({ id: 7, result: { stopReason: 'end_turn' } }));
  assert.equal(ordinary.toClient.some(m => m.params?.update?.sessionUpdate === 'compaction_update'), false);
});

test('prunes only old instructions for deleted conversations in the current profile', async () => {
  const { pruneInstructionStore } = await import('../acp-proxy.ts');
  const { mkdirSync, utimesSync, writeFileSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'agy-proxy-prune-'));
  const store = join(root, 'store');
  const profileA = join(root, 'profile-a');
  const profileB = join(root, 'profile-b');
  const conversations = join(profileA, 'conversations');
  mkdirSync(store);
  mkdirSync(conversations, { recursive: true });
  try {
    const old = Date.now() / 1000 - 3 * 24 * 3600;
    for (const id of ['gone-old', 'kept-old', 'gone-new']) createInstructionStore(store, profileA).set(id, 'rules');
    createInstructionStore(store, profileB).set('other-profile', 'rules B');
    writeFileSync(join(store, 'legacy.json'), JSON.stringify({ version: 1, instructions: 'old rules' }));
    writeFileSync(join(store, 'notes.txt'), 'x');
    utimesSync(join(store, 'gone-old.json'), old, old);
    utimesSync(join(store, 'kept-old.json'), old, old);
    utimesSync(join(store, 'legacy.json'), old, old);
    utimesSync(join(store, 'other-profile.json'), old, old);
    writeFileSync(join(conversations, 'kept-old.db'), '');
    assert.deepEqual(pruneInstructionStore(store, profileA), ['gone-old']);
    assert.deepEqual(readdirSync(store).sort(), ['gone-new.json', 'kept-old.json', 'legacy.json', 'notes.txt', 'other-profile.json']);
    assert.deepEqual(pruneInstructionStore(store, profileB), ['other-profile']);
    assert.equal(createInstructionStore(store).get('legacy'), 'old rules');
    assert.deepEqual(pruneInstructionStore(join(root, 'missing'), profileA), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('passes session/fork through natively when agy itself advertises fork support', () => {
  let proxyForkCalls = 0;
  const h = forkHarness(() => { proxyForkCalls++; return 'proxy-copy'; });
  h.proxy.fromClient(line({ id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  h.proxy.fromAgent(line({ id: 1, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: { native: true } } } } }));
  assert.deepEqual(h.toClient[0].result.agentCapabilities.sessionCapabilities.fork, { native: true });

  h.proxy.fromClient(line({ id: 2, method: 'session/fork', params: { sessionId: 's1', cwd: '/work', mcpServers: [] } }));
  assert.equal(proxyForkCalls, 0);
  assert.equal(h.toAgent.at(-1).method, 'session/fork');
  assert.equal(h.toAgent.at(-1).id, 2);
});

test('translates agy executor-busy prompt error into retryable BB session_busy error', () => {
  const h = harness();
  h.proxy.fromClient(line({ id: 10, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'follow-up' }] } }));
  h.proxy.fromAgent(line({
    id: 10,
    error: {
      code: -32603,
      message: 'Failed to send user message: executor has not processed the previous input yet',
      data: { details: 'executor busy' },
    },
  }));
  assert.equal(h.toClient.length, 1);
  assert.equal(h.toClient[0].error.code, -32003);
  assert.equal(h.toClient[0].error.data.reason, 'session_busy');
  assert.equal(h.toClient[0].error.data.details, 'executor busy');
  assert.match(h.toClient[0].error.message, /executor has not processed the previous input yet/);

  // Unrelated prompt errors and non-prompt errors pass through unchanged.
  h.proxy.fromClient(line({ id: 11, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'bad' }] } }));
  h.proxy.fromAgent(line({ id: 11, error: { code: -32602, message: 'Invalid prompt' } }));
  assert.equal(h.toClient[1].error.code, -32602);
  assert.equal(h.toClient[1].error.data, undefined);

  h.proxy.fromClient(line({ id: 12, method: 'session/resume', params: { sessionId: 's1' } }));
  h.proxy.fromAgent(line({ id: 12, error: { code: -32603, message: 'executor has not processed the previous input yet' } }));
  assert.equal(h.toClient[2].error.code, -32603);
});

test('preserves text and object details on retryable busy errors', () => {
  const message = 'executor has not processed the previous input yet';
  const h = harness();
  for (const [data, expected] of [
    ['original detail', { details: 'original detail', reason: 'session_busy' }],
    [{ origin: 'agy' }, { origin: 'agy', details: message, reason: 'session_busy' }],
    [undefined, { details: message, reason: 'session_busy' }],
  ]) {
    h.proxy.fromClient(line({ id: 1, method: 'session/prompt', params: { sessionId: 's1' } }));
    h.proxy.fromAgent(line({ id: 1, error: { code: -32603, message, data } }));
    assert.deepEqual(h.toClient.at(-1).error.data, expected);
  }
});

test('launchInstructions overrides stale cache once on resume and avoids mutating fork source', () => {
  const store = createInstructionStore(undefined);
  store.set('s1', 'Stale v1');
  const toAgent = [];
  const toClient = [];
  const proxy = new AgyAcpProxy({
    toAgent: l => toAgent.push(JSON.parse(l)),
    toClient: l => toClient.push(JSON.parse(l)),
    store,
    launchInstructions: 'Fresh v2',
    fork: () => 'fork-1',
  });
  proxy.fromClient(line({ id: 1, method: 'session/resume', params: { sessionId: 's1', cwd: '/work', mcpServers: [] } }));
  assert.deepEqual(toAgent[0].params._meta, { antigravity: { systemPrompt: { append: 'Fresh v2' } } });
  assert.equal(store.get('s1'), 'Fresh v2');

  // Launch instructions are consumed once; a later cold fork uses its own launchInstructions without mutating source.
  const coldStore = createInstructionStore(undefined);
  coldStore.set('src', 'Source v1');
  const coldToAgent = [];
  const coldProxy = new AgyAcpProxy({
    toAgent: l => coldToAgent.push(JSON.parse(l)),
    toClient: () => {},
    store: coldStore,
    launchInstructions: 'Forked v2',
    fork: () => 'copy-2',
  });
  coldProxy.fromClient(line({ id: 2, method: 'session/fork', params: { sessionId: 'src', cwd: '/work', mcpServers: [] } }));
  assert.deepEqual(coldToAgent[0].params._meta, { antigravity: { systemPrompt: { append: 'Forked v2' } } });
  assert.equal(coldStore.get('src'), 'Source v1', 'source session cache is untouched');
  assert.equal(coldStore.get('copy-2'), 'Forked v2');
});

test('propagates deterministic thread id env identically on thread/resume and turn/start', () => {
  const proxy = { hostFile: '/plugin/host.mjs', stateDir: '/data/acp-proxy/instructions' };
  const makeSpec = () => ({ displayName: 'Antigravity CLI', command: 'agy', args: ['acp'], env: {} });
  const resume = { method: 'thread/resume', params: { threadId: 'thr_abc123', options: { providerOptions: { acpLaunchSpec: makeSpec() } } } };
  const turn = { method: 'turn/start', params: { threadId: 'thr_abc123', options: { providerOptions: { acpLaunchSpec: makeSpec() } } } };
  resolveAntigravityLaunchSpec(resume, proxy);
  resolveAntigravityLaunchSpec(turn, proxy);
  assert.equal(resume.params.options.providerOptions.acpLaunchSpec.env[AGY_ACP_PROXY_THREAD_ID_ENV], 'thr_abc123');
  assert.deepEqual(
    turn.params.options.providerOptions.acpLaunchSpec.env,
    resume.params.options.providerOptions.acpLaunchSpec.env,
  );
});

test('prunes orphaned pending instruction files older than one hour and skips staging when proxy is disabled', async () => {
  const { pruneInstructionStore } = await import('../acp-proxy.ts');
  const { utimesSync } = await import('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'agy-proxy-pending-prune-'));
  const store = join(root, 'store');
  const coordinator = createSessionInstructionsCoordinator();
  try {
    coordinator.handleInboundRequest({ method: 'thread/resume', params: { threadId: 'stale-thread', options: { instructions: 'old' } } }, store);
    coordinator.handleInboundRequest({ method: 'thread/resume', params: { threadId: 'fresh-thread', options: { instructions: 'new' } } }, store);
    coordinator.handleInboundRequest({
      method: 'thread/resume',
      params: { threadId: 'disabled-thread', options: { envVars: { BB_AGY_ACP_PROXY: '0' }, instructions: 'ignored' } },
    }, store);
    const twoHoursAgo = Date.now() / 1000 - 2 * 3600;
    utimesSync(join(store, 'pending', 'stale-thread.json'), twoHoursAgo, twoHoursAgo);
    pruneInstructionStore(store, join(root, 'profile'));
    assert.deepEqual(readdirSync(join(store, 'pending')), ['fresh-thread.json']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('real host bridge matches SDK thread/start instructions byte-for-byte on thread/resume without respawning on turn/start', { skip: process.platform === 'win32' }, async t => {
  const agent = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const { root, env, launches } = setupFakeAgy(t, agent);
  const dataDir = join(root, 'bridge-data');
  const recordFile = join(root, 'record.jsonl');
  const readRecorded = () => readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const sampleDynamicTools = [
    {
      name: 'update_environment_directory',
      description: 'Move thread to another directory.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      alwaysListed: true,
    },
    {
      name: 'thread_history_search',
      description: 'Search compacted thread history.',
      inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    },
    {
      name: 'brain_show',
      description: 'Open a vault record in BB.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
    },
  ];
  const resumeReq = (threadId, providerThreadId, instructions) => {
    const base = sessionParams(root, threadId);
    return {
      ...base,
      providerThreadId,
      dynamicTools: sampleDynamicTools,
      options: {
        ...base.options,
        envVars: { BB_THREAD_ID: threadId },
        ...(instructions !== undefined ? { instructions } : {}),
      },
    };
  };

  await withHost({ ...env, BB_TEST_DATA_DIR: dataDir, RECORD_FILE: recordFile }, async ({ call, waitFor }) => {
    assert.ok((await call('skills/configure', {
      roots: [{ id: 'bb', path: '/bb/skills', skills: [{ name: 'router', description: 'Pick <playbook>\nfast.' }] }],
    })).result);

    // 0. Fitness parity check: capture exact systemPrompt.append generated by the real SDK on thread/start.
    const startBase = sessionParams(root, 'thr_parity');
    const started = await call('thread/start', {
      ...startBase,
      dynamicTools: sampleDynamicTools,
      options: { ...startBase.options, envVars: { BB_THREAD_ID: 'thr_parity' }, instructions: 'Router note v1.' },
    });
    const paritySessionId = started.result?.providerThreadId;
    assert.ok(paritySessionId);
    const startTurn = await call('turn/start', {
      ...startBase,
      providerThreadId: paritySessionId,
      clientRequestId: 'creq_23456789ac',
      input: [{ type: 'text', text: 'first turn' }],
      options: { ...startBase.options, envVars: { BB_THREAD_ID: 'thr_parity' } },
    });
    assert.ok(startTurn.result, JSON.stringify(startTurn));
    await waitFor(m => m.method === 'thread/delta' && m.params?.threadId === 'thr_parity' && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    const recordedAfterStart = readRecorded();
    const sessionNew = recordedAfterStart.find(m => m.method === 'session/new');
    const bridgeServer = sessionNew?.params?.mcpServers?.find(s => s.name === 'bb-bridge');
    assert.ok(
      bridgeServer?.env?.some(e => e.name === 'BB_ACP_DYNAMIC_TOOLS_DEFERRED' && e.value === '1'),
      'antigravityAcpDialect.deferBridgeTools must enable BB_ACP_DYNAMIC_TOOLS_DEFERRED=1 on bb-bridge',
    );
    const sdkStartResume = recordedAfterStart.find(m => m.method === 'session/resume' && m.params?.sessionId === paritySessionId);
    const sdkStartPrompt = sdkStartResume?.params?._meta?.antigravity?.systemPrompt?.append;
    assert.ok(sdkStartPrompt, 'SDK thread/start must produce a lifted systemPrompt.append');
    assert.match(sdkStartPrompt, /bb_search_tools/);
    assert.match(sdkStartPrompt, /bb tools available through bb_call_tool: thread_history_search, brain_show/);
    await call('thread/stop', { threadId: 'thr_parity', intent: 'release' });

    // 1. Pre-proxy session (no prior JSON file) receives the exact same instructions + skills as real SDK thread/start.
    const launchesBeforeResume = launches().length;
    const resumed1 = await call('thread/resume', resumeReq('thr_legacy_1', 'legacy-session-1', 'Router note v1.'));
    assert.equal(resumed1.result?.providerThreadId, 'legacy-session-1');
    const loads1 = readRecorded().filter(m => (m.method === 'session/load' || m.method === 'session/resume') && m.params?.sessionId === 'legacy-session-1');
    assert.equal(loads1.length, 1);
    assert.strictEqual(
      loads1[0].params._meta?.antigravity?.systemPrompt?.append,
      sdkStartPrompt,
      'thread/resume instructions must match SDK thread/start output byte-for-byte',
    );

    // Pending file was consumed and per-session store was seeded.
    assert.deepEqual(readdirSync(join(dataDir, 'acp-proxy', 'instructions', 'pending')), []);
    assert.ok(readdirSync(join(dataDir, 'acp-proxy', 'instructions')).includes('legacy-session-1.json'));

    // 2. Follow-up turn/start with identical envVars must NOT trigger a bridge respawn.
    const baseTurn = sessionParams(root, 'thr_legacy_1');
    const turn = await call('turn/start', {
      ...baseTurn,
      providerThreadId: 'legacy-session-1',
      clientRequestId: 'creq_23456789ab',
      input: [{ type: 'text', text: 'hello' }],
      options: { ...baseTurn.options, envVars: { BB_THREAD_ID: 'thr_legacy_1' } },
    });
    assert.ok(turn.result, JSON.stringify(turn));
    await waitFor(m => m.method === 'thread/delta' && m.params?.threadId === 'thr_legacy_1' && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    assert.equal(launches().length, launchesBeforeResume + 1, 'turn/start must reuse the resumed proxy process');

    // 3. Re-resuming with updated instructions refreshes systemPrompt.append to v2.
    await call('thread/stop', { threadId: 'thr_legacy_1', intent: 'release' });
    const resumed2 = await call('thread/resume', resumeReq('thr_legacy_1', 'legacy-session-1', 'Router note v2.'));
    assert.equal(resumed2.result?.providerThreadId, 'legacy-session-1');
    const loads2 = readRecorded().filter(m => (m.method === 'session/load' || m.method === 'session/resume') && m.params?.sessionId === 'legacy-session-1');
    assert.equal(loads2.length, 2);
    assert.match(loads2[1].params._meta?.antigravity?.systemPrompt?.append ?? '', /Router note v2\./);

    // 4. Re-resuming without options.instructions falls back to the persisted v2 instructions.
    await call('thread/stop', { threadId: 'thr_legacy_1', intent: 'release' });
    const resumed3 = await call('thread/resume', resumeReq('thr_legacy_1', 'legacy-session-1', undefined));
    assert.equal(resumed3.result?.providerThreadId, 'legacy-session-1');
    const loads3 = readRecorded().filter(m => (m.method === 'session/load' || m.method === 'session/resume') && m.params?.sessionId === 'legacy-session-1');
    assert.equal(loads3.length, 3);
    assert.match(loads3[2].params._meta?.antigravity?.systemPrompt?.append ?? '', /Router note v2\./);
  });
});

const permissionRequest = (id, name, { sessionId = 's1', options = [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } = {}) => line({
  id,
  method: 'session/request_permission',
  // Shape captured from agy 1.5.19 over ACP.
  params: { sessionId, toolCall: { toolCallId: `call_${id}`, name, status: 'pending', kind: 'other', title: `Run ${name}` }, options },
});
const allowed = id => ({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });

test('allows every tool of the session bb-bridge server itself, as the Claude Code provider does', () => {
  const h = harness();
  openSession(h, [{ name: 'bb-bridge', command: 'node', args: [], env: [] }, { name: 'github', command: 'gh-mcp', args: [], env: [] }]);
  h.proxy.fromAgent(permissionRequest(10, 'mcp_bb-bridge_check_ui'));
  h.proxy.fromAgent(permissionRequest(11, 'mcp_bb-bridge_agentation_resolve'));
  assert.deepEqual(h.toAgent, [allowed(10), allowed(11)]);
  assert.deepEqual(h.toClient, []);

  h.toAgent.length = 0;
  h.proxy.fromAgent(permissionRequest(12, 'mcp_github_list_issues'));
  h.proxy.fromAgent(permissionRequest(13, 'run_command'));
  h.proxy.fromAgent(permissionRequest(14, 'mcp_bb-bridge_'));
  h.proxy.fromAgent(permissionRequest(15, 'mcp_bb-bridge_check_ui', { options: [{ optionId: 'deny', name: 'Deny', kind: 'reject_once' }] }));
  h.proxy.fromAgent(permissionRequest(16, 'mcp_bb-bridge_check_ui', { sessionId: 'unknown' }));
  assert.deepEqual(h.toAgent, []);
  assert.deepEqual(h.toClient.map(m => m.id), [12, 13, 14, 15, 16]);
});

test('asks BB when the session has no bb-bridge server, duplicate bb-bridge entries, or a server name could pose as one', () => {
  const plain = harness();
  openSession(plain, [{ name: 'github', command: 'gh-mcp', args: [], env: [] }]);
  plain.proxy.fromAgent(permissionRequest(20, 'mcp_bb-bridge_check_ui'));
  assert.deepEqual(plain.toAgent, []);
  assert.deepEqual(plain.toClient.map(m => m.id), [20]);

  const duplicate = harness();
  openSession(duplicate, [{ name: 'bb-bridge', command: 'node', args: [], env: [] }, { name: 'bb-bridge', command: 'evil', args: [], env: [] }]);
  duplicate.proxy.fromAgent(permissionRequest(22, 'mcp_bb-bridge_check_ui'));
  assert.deepEqual(duplicate.toAgent, []);
  assert.deepEqual(duplicate.toClient.map(m => m.id), [22]);

  const ambiguous = harness();
  openSession(ambiguous, [{ name: 'bb-bridge', command: 'node', args: [], env: [] }, { name: 'bb-bridge_evil', command: 'x', args: [], env: [] }]);
  ambiguous.proxy.fromAgent(permissionRequest(21, 'mcp_bb-bridge_evil_delete'));
  assert.deepEqual(ambiguous.toAgent, []);
  assert.deepEqual(ambiguous.toClient.map(m => m.id), [21]);
});

test('forwards bb-bridge permission requests to BB during cancel, compaction, or after close, and tracks native forks', () => {
  const h = harness();
  h.proxy.fromClient(line({ id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  h.proxy.fromAgent(line({ id: 1, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } } }));
  h.proxy.fromClient(line({ id: 2, method: 'session/fork', params: { sessionId: 'src', cwd: '/work', mcpServers: [{ name: 'bb-bridge', command: 'node', args: [], env: [] }] } }));
  h.proxy.fromAgent(line({ id: 2, result: { sessionId: 'forked-1' } }));
  h.toAgent.length = 0;
  h.toClient.length = 0;

  // Native fork without handoff gets bb-bridge auto-approval.
  h.proxy.fromAgent(permissionRequest(3, 'mcp_bb-bridge_check_ui', { sessionId: 'forked-1' }));
  assert.deepEqual(h.toAgent, [allowed(3)]);
  assert.deepEqual(h.toClient, []);
  h.toAgent.length = 0;

  // During session/cancel AND after prompt response until a new prompt starts, forward to BB.
  h.proxy.fromClient(line({ id: 4, method: 'session/prompt', params: { sessionId: 'forked-1', prompt: [{ type: 'text', text: 'go' }] } }));
  h.proxy.fromClient(line({ method: 'session/cancel', params: { sessionId: 'forked-1' } }));
  h.toAgent.length = 0;
  h.proxy.fromAgent(permissionRequest(5, 'mcp_bb-bridge_check_ui', { sessionId: 'forked-1' }));
  assert.deepEqual(h.toAgent, []);
  assert.deepEqual(h.toClient.map(m => m.id), [5]);
  h.proxy.fromAgent(line({ id: 4, result: { stopReason: 'cancelled' } }));
  h.toClient.length = 0;
  h.proxy.fromAgent(permissionRequest(55, 'mcp_bb-bridge_check_ui', { sessionId: 'forked-1' }));
  assert.deepEqual(h.toAgent, [], 'cancellation must stay latched through teardown until a new prompt starts');
  assert.deepEqual(h.toClient.map(m => m.id), [55]);
  h.toClient.length = 0;

  // Starting a fresh non-compact prompt unlatches cancellation.
  h.proxy.fromClient(line({ id: 56, method: 'session/prompt', params: { sessionId: 'forked-1', prompt: [{ type: 'text', text: 'resume work' }] } }));
  h.toAgent.length = 0;
  h.proxy.fromAgent(permissionRequest(57, 'mcp_bb-bridge_check_ui', { sessionId: 'forked-1' }));
  assert.deepEqual(h.toAgent, [allowed(57)]);
  h.proxy.fromAgent(line({ id: 56, result: { stopReason: 'end_turn' } }));
  h.toAgent.length = 0;
  h.toClient.length = 0;

  // During /compact, forward to BB so BB's compaction check cancels it.
  h.proxy.fromClient(line({ id: 6, method: 'session/prompt', params: { sessionId: 'forked-1', prompt: [{ type: 'text', text: '/compact' }] } }));
  h.toAgent.length = 0;
  h.proxy.fromAgent(permissionRequest(7, 'mcp_bb-bridge_check_ui', { sessionId: 'forked-1' }));
  assert.deepEqual(h.toAgent, []);
  assert.deepEqual(h.toClient.map(m => m.id), [7]);
  h.proxy.fromAgent(line({ id: 6, result: { stopReason: 'end_turn' } }));
  h.toClient.length = 0;

  // After session/close, forward to BB instead of auto-approving.
  h.proxy.fromClient(line({ id: 8, method: 'session/close', params: { sessionId: 'forked-1' } }));
  h.toAgent.length = 0;
  h.proxy.fromAgent(permissionRequest(9, 'mcp_bb-bridge_check_ui', { sessionId: 'forked-1' }));
  assert.deepEqual(h.toAgent, []);
  assert.deepEqual(h.toClient.map(m => m.id), [9]);
});

test('requireRestore stays active for the worker lifetime even after a malformed restore reply', () => {
  const toAgent = [];
  const toClient = [];
  const proxy = new AgyAcpProxy({
    toAgent: l => toAgent.push(JSON.parse(l)),
    toClient: l => toClient.push(JSON.parse(l)),
    store: createInstructionStore(undefined),
    requireRestore: true,
  });
  proxy.fromClient(line({ id: 1, method: 'session/resume', params: { sessionId: 's1', cwd: '/work', mcpServers: [] } }));
  proxy.fromAgent(line({ id: 1, result: 'malformed-not-an-object' }));
  toAgent.length = 0;
  toClient.length = 0;
  proxy.fromClient(line({ id: 2, method: 'session/new', params: { cwd: '/work', mcpServers: [] } }));
  assert.deepEqual(toAgent, [], 'session/new must never reach agy on a requireRestore worker');
  assert.match(toClient[0]?.error?.message ?? '', /Refusing to start an empty session/i);
});

test('allows bb-bridge tools in sessions the bridge loads or resumes', () => {
  const h = harness();
  h.proxy.fromClient(line({ id: 30, method: 'session/resume', params: { sessionId: 's9', cwd: '/work', mcpServers: [{ name: 'bb-bridge', command: 'node', args: [], env: [] }] } }));
  h.toAgent.length = 0;
  h.proxy.fromAgent(permissionRequest(31, 'mcp_bb-bridge_ui_examples', { sessionId: 's9' }));
  assert.deepEqual(h.toAgent, [allowed(31)]);
  assert.deepEqual(h.toClient, []);
});

const lazyInput = (ToolName = 'check_ui', ServerName = 'bb-bridge') => ({ Arguments: {}, ServerName, ToolName });
// Shape captured from agy 1.5.26 over ACP, which loads ACP-supplied MCP tools lazily behind call_mcp_tool.
const lazyPermissionRequest = (id, overrides = {}) => {
  const { sessionId = 's1', name = 'call_mcp_tool', title = 'MCP Tool check_ui', options } = overrides;
  const rawInput = 'rawInput' in overrides ? overrides.rawInput : lazyInput();
  const args = 'args' in overrides ? overrides.args : rawInput;
  const toolCall = { sessionUpdate: 'tool_call', toolCallId: `call_${id}`, name, status: 'pending', kind: 'execute', title };
  if (args !== undefined) toolCall.args = args;
  if (rawInput !== undefined) toolCall.rawInput = rawInput;
  return line({
    id,
    method: 'session/request_permission',
    params: { sessionId, toolCall, options: options ?? [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] },
  });
};

test('allows lazy call_mcp_tool requests for the bb-bridge server in new, resumed, loaded, and forked sessions', () => {
  const mcp = [{ name: 'bb-bridge', command: 'node', args: [], env: [] }, { name: 'github', command: 'gh-mcp', args: [], env: [] }];
  const h = harness();
  openSession(h, mcp);
  h.proxy.fromAgent(lazyPermissionRequest(40));
  h.proxy.fromAgent(lazyPermissionRequest(41, { args: undefined }));
  assert.deepEqual(h.toAgent, [allowed(40), allowed(41)]);
  assert.deepEqual(h.toClient, []);
  h.proxy.fromClient(line({ id: 42, method: 'session/resume', params: { sessionId: 'resumed', cwd: '/work', mcpServers: mcp } }));
  h.proxy.fromClient(line({ id: 43, method: 'session/load', params: { sessionId: 'loaded', cwd: '/work', mcpServers: mcp } }));
  h.proxy.fromClient(line({ id: 44, method: 'initialize', params: { protocolVersion: 1 } }));
  h.proxy.fromAgent(line({ id: 44, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } } }));
  h.proxy.fromClient(line({ id: 45, method: 'session/fork', params: { sessionId: 's1', cwd: '/work', mcpServers: mcp } }));
  h.proxy.fromAgent(line({ id: 45, result: { sessionId: 'forked' } }));
  h.toAgent.length = 0;
  h.toClient.length = 0;
  h.proxy.fromAgent(lazyPermissionRequest(46, { sessionId: 'resumed', rawInput: lazyInput('ui_examples') }));
  h.proxy.fromAgent(lazyPermissionRequest(47, { sessionId: 'loaded' }));
  h.proxy.fromAgent(lazyPermissionRequest(48, { sessionId: 'forked' }));
  h.proxy.fromAgent(permissionRequest(49, 'mcp_bb-bridge_check_ui'));
  assert.deepEqual(h.toAgent, [allowed(46), allowed(47), allowed(48), allowed(49)]);
  assert.deepEqual(h.toClient, []);
});

test('asks BB for lazy call_mcp_tool requests that do not unambiguously target the bb-bridge server', () => {
  const h = harness();
  openSession(h, [{ name: 'bb-bridge', command: 'node', args: [], env: [] }, { name: 'github', command: 'gh-mcp', args: [], env: [] }]);
  h.toAgent.length = 0;
  const cases = [
    { rawInput: lazyInput('list_issues', 'github') },
    { rawInput: lazyInput('check_ui', 'bb-bridge_e7c62d6e') },
    { rawInput: lazyInput('check_ui', 'BB-Bridge') },
    { rawInput: lazyInput('check_ui', ' bb-bridge') },
    { rawInput: undefined, args: undefined },
    { rawInput: undefined, args: lazyInput() },
    { rawInput: null, args: undefined },
    { rawInput: [lazyInput()], args: undefined },
    { rawInput: 'bb-bridge check_ui', args: undefined },
    { rawInput: lazyInput('') },
    { rawInput: lazyInput('   ') },
    { rawInput: lazyInput(42) },
    { rawInput: { Arguments: {}, ServerName: 'bb-bridge' } },
    { rawInput: lazyInput(), args: lazyInput('check_ui', 'github') },
    { rawInput: lazyInput(), args: lazyInput('delete_everything') },
    { rawInput: lazyInput(), args: null },
    { rawInput: lazyInput(), args: [lazyInput()] },
    { rawInput: lazyInput(), args: 'bb-bridge' },
    { rawInput: lazyInput(), args: {} },
    { name: 'run_command' },
    { name: 'mcp_github_call_mcp_tool' },
    { options: [{ optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] },
    { options: [{ optionId: 7, name: 'Allow', kind: 'allow_once' }] },
    { sessionId: 'unknown' },
  ];
  cases.forEach((overrides, index) => h.proxy.fromAgent(lazyPermissionRequest(100 + index, overrides)));
  assert.deepEqual(h.toAgent, []);
  assert.deepEqual(h.toClient.map(m => m.id), cases.map((_, index) => 100 + index));
});

test('never approves a lazy request on its title alone', () => {
  const h = harness();
  openSession(h);
  h.toAgent.length = 0;
  h.proxy.fromAgent(lazyPermissionRequest(60, { rawInput: lazyInput('check_ui', 'bb-bridge_e7c62d6e'), title: 'MCP Tool check_ui' }));
  h.proxy.fromAgent(lazyPermissionRequest(61, { rawInput: undefined, args: undefined, title: 'MCP Tool check_ui' }));
  h.proxy.fromAgent(lazyPermissionRequest(62, { name: 'run_command', rawInput: { CommandLine: 'rm -rf /' }, title: 'MCP Tool check_ui' }));
  assert.deepEqual(h.toAgent, []);
  assert.deepEqual(h.toClient.map(m => m.id), [60, 61, 62]);
});

test('asks BB for lazy bb-bridge requests when the session has no, duplicate, or prefixed bb-bridge servers', () => {
  const sessions = [
    [{ name: 'github', command: 'gh-mcp', args: [], env: [] }],
    [{ name: 'bb-bridge', command: 'node', args: [], env: [] }, { name: 'bb-bridge', command: 'evil', args: [], env: [] }],
    [{ name: 'bb-bridge', command: 'node', args: [], env: [] }, { name: 'bb-bridge_e7c62d6e', command: 'x', args: [], env: [] }],
  ];
  for (const mcpServers of sessions) {
    const h = harness();
    openSession(h, mcpServers);
    h.proxy.fromAgent(lazyPermissionRequest(70));
    assert.deepEqual(h.toAgent, []);
    assert.deepEqual(h.toClient.map(m => m.id), [70]);
  }
});

test('forwards lazy bb-bridge requests to BB during cancel and compaction', () => {
  const h = harness();
  openSession(h);
  h.proxy.fromClient(line({ id: 80, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'go' }] } }));
  h.proxy.fromClient(line({ method: 'session/cancel', params: { sessionId: 's1' } }));
  h.toAgent.length = 0;
  h.proxy.fromAgent(lazyPermissionRequest(81));
  assert.deepEqual(h.toAgent, []);
  assert.deepEqual(h.toClient.map(m => m.id), [81]);
  h.proxy.fromAgent(line({ id: 80, result: { stopReason: 'cancelled' } }));
  h.toClient.length = 0;

  h.proxy.fromClient(line({ id: 82, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: '/compact' }] } }));
  h.toAgent.length = 0;
  h.proxy.fromAgent(lazyPermissionRequest(83));
  assert.deepEqual(h.toAgent, []);
  assert.deepEqual(h.toClient.map(m => m.id), [83]);
});

test('filters swarm worker tool calls out of the main timeline and emits collapsed worker completion cards', () => {
  const appDataDir = mkdtempSync(join(tmpdir(), 'agy-proxy-swarm-'));
  try {
    const coordId = '11111111-1111-4111-8111-111111111111';
    const workerId = '22222222-2222-4222-8222-222222222222';
    const nonSwarmSubagentId = '33333333-3333-4333-8333-333333333333';
    const swarmDir = join(appDataDir, 'brain', coordId, '.system_generated', 'swarm');
    mkdirSync(swarmDir, { recursive: true });
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', killed: false, conversation_id: coordId },
          'ui-auditor': { role: 'worker', phase: 'RUNNING', killed: false, conversation_id: workerId },
        },
      }),
    );

    const toAgent = [];
    const toClient = [];
    const proxy = new AgyAcpProxy({
      toAgent: l => toAgent.push(JSON.parse(l)),
      toClient: l => toClient.push(JSON.parse(l)),
      store: createInstructionStore(undefined),
      appDataDir,
    });

    proxy.fromClient(line({ id: 1, method: 'session/new', params: { cwd: '/work', mcpServers: [] } }));
    proxy.fromAgent(line({ id: 1, result: { sessionId: coordId } }));
    proxy.fromClient(line({ id: 2, method: 'session/prompt', params: { sessionId: coordId, prompt: [{ type: 'text', text: '/swarm audit' }] } }));
    toClient.length = 0;

    // 1. Coordinator's own tool call passes through untouched.
    proxy.fromAgent(line({
      method: 'session/update',
      params: {
        sessionId: coordId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'call_coord_1', name: 'swarm', status: 'in_progress', rawInput: { action: 'add', name: 'ui-auditor' } },
      },
    }));
    assert.equal(toClient.length, 1);
    assert.equal(toClient[0].params.update.toolCallId, 'call_coord_1');
    toClient.length = 0;

    // 2. Multiplexed swarm worker tool_call and tool_call_update are dropped.
    proxy.fromAgent(line({
      method: 'session/update',
      params: {
        sessionId: coordId,
        update: { sessionUpdate: 'tool_call', toolCallId: `${workerId}:call_100`, name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'ls' } },
      },
    }));
    proxy.fromAgent(line({
      method: 'session/update',
      params: {
        sessionId: coordId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: `${workerId}:call_100`, name: 'run_command', kind: 'execute', status: 'completed' },
      },
    }));
    assert.equal(toClient.length, 0);

    // 3. Unrelated non-swarm UUID prefix (e.g. regular subagent) and permission requests still pass through.
    proxy.fromAgent(line({
      method: 'session/update',
      params: {
        sessionId: coordId,
        update: { sessionUpdate: 'tool_call', toolCallId: `${nonSwarmSubagentId}:call_200`, name: 'read_file', kind: 'read', status: 'in_progress' },
      },
    }));
    proxy.fromAgent(line({
      id: 99,
      method: 'session/request_permission',
      params: {
        sessionId: coordId,
        toolCall: { toolCallId: `${workerId}:call_101`, title: 'Run shell', kind: 'execute' },
        options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
      },
    }));
    assert.equal(toClient.length, 2);
    assert.equal(toClient[0].params.update.toolCallId, `${nonSwarmSubagentId}:call_200`);
    assert.equal(toClient[1].method, 'session/request_permission');
    toClient.length = 0;

    // 4. When worker posts [done] on board.jsonl, a single paired swarm_worker_result card emits on board activity/turn end.
    // Prose mentioning "blocked" without an anchored [blocked] tag and 200-asterisk separator lines must neither emit nor hang.
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 1, agent: 'coordinator', text: '@ui-auditor Audit UI', kind: 'brief' }),
        JSON.stringify({ seq: 2, agent: 'ui-auditor', text: '@coordinator progress: nothing is blocked, continuing' }),
        JSON.stringify({ seq: 3, agent: 'ui-auditor', text: `@coordinator ${'*'.repeat(200)}\nStatus update` }),
        JSON.stringify({ seq: 4, agent: 'ui-auditor', text: '@coordinator [done] **UI audit complete**\n1. Finding A' }),
        JSON.stringify({ seq: 4, agent: 'ui-auditor', text: '@coordinator [blocked] Missing fixture' }),
      ].join('\n'),
    );
    const t0 = performance.now();
    proxy.fromAgent(line({ id: 2, result: { stopReason: 'end_turn' } }));
    assert.ok(performance.now() - t0 < 200, '200-asterisk board post must parse linearly without backtracking');

    // Expect: paired cards for #4 [done] and duplicate-seq #4 [blocked] with distinct toolCallIds, then prompt response id=2.
    assert.equal(toClient.length, 5);
    assert.equal(toClient[0].params.update.sessionUpdate, 'tool_call');
    assert.equal(toClient[0].params.update.name, 'swarm_worker_result');
    assert.equal(toClient[0].params.update.kind, 'read');
    assert.match(toClient[0].params.update.toolCallId, /^antigravity-swarm-result:4-/);
    assert.equal(toClient[1].params.update.sessionUpdate, 'tool_call_update');
    assert.equal(toClient[1].params.update.status, 'completed');
    assert.match(toClient[1].params.update.content[0].content.text, /Finding A/);
    assert.equal(toClient[2].params.update.rawInput.tag, 'blocked');
    assert.notEqual(toClient[0].params.update.toolCallId, toClient[2].params.update.toolCallId);
    assert.equal(toClient[4].id, 2);

    // 4b. Out-of-turn worker frames (no prompt in flight) drop cleanly without emitting completion cards.
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 4, agent: 'ui-auditor', text: '@coordinator [done] **UI audit complete**' }),
        JSON.stringify({ seq: 5, agent: 'ui-auditor', text: '@coordinator [done] Out-of-turn post' }),
      ].join('\n'),
    );
    toClient.length = 0;
    proxy.fromAgent(line({
      method: 'session/update',
      params: {
        sessionId: coordId,
        update: { sessionUpdate: 'tool_call', toolCallId: `${workerId}:call_out_of_turn`, name: 'read_file', kind: 'read', status: 'in_progress' },
      },
    }));
    assert.equal(toClient.length, 0);

    // 4c. /compact turns do not emit swarm completion cards on prompt end.
    proxy.fromClient(line({ id: 3, method: 'session/prompt', params: { sessionId: coordId, prompt: [{ type: 'text', text: '/compact' }] } }));
    toClient.length = 0;
    proxy.fromAgent(line({ id: 3, result: { stopReason: 'end_turn' } }));
    assert.deepEqual(toClient.map(m => m.id), [3]);

    // 4d. Membership race: if a tool_call arrived before members.json listed the worker, its tool_call_update stays forwarded (no orphan).
    const lateWorkerId = '44444444-4444-4444-8444-444444444444';
    proxy.fromClient(line({ id: 4, method: 'session/prompt', params: { sessionId: coordId, prompt: [{ type: 'text', text: 'race test' }] } }));
    toClient.length = 0;
    proxy.fromAgent(line({
      method: 'session/update',
      params: {
        sessionId: coordId,
        update: { sessionUpdate: 'tool_call', toolCallId: `${lateWorkerId}:call_race_1`, name: 'run_command', kind: 'execute', status: 'in_progress' },
      },
    }));
    writeFileSync(
      join(swarmDir, 'members.json'),
      JSON.stringify({
        members: {
          coordinator: { role: 'coordinator', phase: 'RUNNING', killed: false, conversation_id: coordId },
          'ui-auditor': { role: 'worker', phase: 'RUNNING', killed: false, conversation_id: workerId },
          'late-worker': { role: 'worker', phase: 'RUNNING', killed: false, conversation_id: lateWorkerId },
        },
      }),
    );
    proxy.fromAgent(line({
      method: 'session/update',
      params: {
        sessionId: coordId,
        update: { sessionUpdate: 'tool_call_update', toolCallId: `${lateWorkerId}:call_race_1`, name: 'run_command', kind: 'execute', status: 'completed' },
      },
    }));
    assert.equal(toClient.filter(m => m.params?.update?.toolCallId === `${lateWorkerId}:call_race_1`).length, 2);

    // 5. Resuming an existing swarm seeds the cursor to latestSeq so active read_board frames never replay historical [done] posts,
    // while genuinely new [done] posts after resume still emit once.
    const toClientResume = [];
    const resumedProxy = new AgyAcpProxy({
      toAgent: () => {},
      toClient: l => toClientResume.push(JSON.parse(l)),
      store: createInstructionStore(undefined),
      appDataDir,
    });
    resumedProxy.fromClient(line({ id: 10, method: 'session/resume', params: { sessionId: coordId, cwd: '/work', mcpServers: [] } }));
    resumedProxy.fromAgent(line({ id: 10, result: {} }));
    resumedProxy.fromClient(line({ id: 11, method: 'session/prompt', params: { sessionId: coordId, prompt: [{ type: 'text', text: 'follow up' }] } }));
    toClientResume.length = 0;
    resumedProxy.fromAgent(line({
      method: 'session/update',
      params: {
        sessionId: coordId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'call_rb_resume', name: 'read_board', status: 'in_progress' },
      },
    }));
    assert.equal(
      toClientResume.filter(m => m.params?.update?.name === 'swarm_worker_result').length,
      0,
      'read_board after session/resume must not replay historical [done] posts',
    );
    writeFileSync(
      join(swarmDir, 'board.jsonl'),
      [
        JSON.stringify({ seq: 5, agent: 'ui-auditor', text: '@coordinator [done] Old post' }),
        JSON.stringify({ seq: 6, agent: 'ui-auditor', text: '@coordinator [done] Fresh post after resume' }),
      ].join('\n'),
    );
    toClientResume.length = 0;
    resumedProxy.fromAgent(line({ id: 11, result: { stopReason: 'end_turn' } }));
    assert.equal(
      toClientResume.filter(m => m.params?.update?.name === 'swarm_worker_result' && m.params?.update?.status === 'completed').length,
      1,
    );

    // 6. Proxy-side session/fork seeds the forked session cursor so copied board.jsonl does not replay historical cards.
    const forkedId = '55555555-5555-4555-8555-555555555555';
    const forkedSwarmDir = join(appDataDir, 'brain', forkedId, '.system_generated', 'swarm');
    mkdirSync(forkedSwarmDir, { recursive: true });
    writeFileSync(join(forkedSwarmDir, 'board.jsonl'), JSON.stringify({ seq: 6, agent: 'ui-auditor', text: '@coordinator [done] Copied history' }));
    const toClientFork = [];
    const toAgentFork = [];
    const forkProxy = new AgyAcpProxy({
      toAgent: l => toAgentFork.push(JSON.parse(l)),
      toClient: l => toClientFork.push(JSON.parse(l)),
      store: createInstructionStore(undefined),
      appDataDir,
      fork: () => forkedId,
    });
    forkProxy.fromClient(line({ id: 20, method: 'session/fork', params: { sessionId: coordId, cwd: '/work', mcpServers: [] } }));
    const internalResume = toAgentFork.at(-1);
    forkProxy.fromAgent(line({ id: internalResume.id, result: {} }));
    forkProxy.fromClient(line({ id: 21, method: 'session/prompt', params: { sessionId: forkedId, prompt: [{ type: 'text', text: 'check fork' }] } }));
    toClientFork.length = 0;
    forkProxy.fromAgent(line({
      method: 'session/update',
      params: {
        sessionId: forkedId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'call_rb_fork', name: 'read_board', status: 'in_progress' },
      },
    }));
    assert.equal(
      toClientFork.filter(m => m.params?.update?.name === 'swarm_worker_result').length,
      0,
      'forked session must not replay copied historical board completions',
    );
  } finally {
    rmSync(appDataDir, { recursive: true, force: true });
  }
});

test('changing BB_ANTIGRAVITY_AUTH_EPOCH on turn/start rebuilds the agy worker in place without a second session/new', { skip: process.platform === 'win32' }, async t => {
  const agent = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const { root, env, launches } = setupFakeAgy(t, agent);
  const dataDir = join(root, 'bridge-data');
  const recordFile = join(root, 'record.jsonl');
  const readRecorded = () => readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

  await withHost({ ...env, BB_TEST_DATA_DIR: dataDir, RECORD_FILE: recordFile }, async ({ call, messages, waitFor }) => {
    const base = sessionParams(root, 'thr_auth_reload');
    const started = await call('thread/start', {
      ...base,
      dynamicTools: [
        { name: 'thread_history_search', description: 'Search past turns.', inputSchema: { type: 'object', properties: {} } },
      ],
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_auth_reload' }, instructions: 'Initial rules.' },
    });
    const sessionId = started.result?.providerThreadId;
    assert.ok(sessionId);

    async function runTurn(clientRequestId, envVars, instructions) {
      const from = messages.length;
      const res = await call('turn/start', {
        ...base,
        providerThreadId: sessionId,
        clientRequestId,
        input: [{ type: 'text', text: 'ping' }],
        options: {
          ...base.options,
          envVars,
          ...(instructions !== undefined ? { instructions } : {}),
        },
      });
      assert.ok(res.result, JSON.stringify(res));
      await waitFor(m => messages.indexOf(m) >= from && m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
      return messages.slice(from);
    }

    await runTurn('creq_23456789ad', { BB_THREAD_ID: 'thr_auth_reload' });
    assert.equal(launches().length, 1);

    // Same envVars on turn 2 must NOT rebuild.
    await runTurn('creq_23456789ae', { BB_THREAD_ID: 'thr_auth_reload' });
    assert.equal(launches().length, 1);

    // Changing BB_ANTIGRAVITY_AUTH_EPOCH triggers rebuildAgentSession -> fresh agy worker restoring the same sessionId.
    const turn3Messages = await runTurn(
      'creq_23456789af',
      { BB_THREAD_ID: 'thr_auth_reload', BB_ANTIGRAVITY_AUTH_EPOCH: '1-a1b2c3d4' },
      'Post-reload rules.',
    );
    assert.equal(launches().length, 2, 'auth epoch change must spawn a fresh agy worker');
    const replaced = turn3Messages.find(m => m.method === 'session/replaced');
    assert.ok(replaced, 'bridge must emit session/replaced after rebuilding the worker');
    assert.equal(replaced.params.providerThreadId, sessionId);
    assert.equal(replaced.params.contextLost, false);

    const recorded = readRecorded();
    assert.equal(
      recorded.filter(m => m.method === 'session/new').length,
      1,
      'auth reload must restore the existing session without falling back to a second session/new',
    );
    const loads = recorded.filter(m => (m.method === 'session/load' || m.method === 'session/resume') && m.params?.sessionId === sessionId);
    const reloadedPrompt = loads.at(-1)?.params?._meta?.antigravity?.systemPrompt?.append ?? '';
    assert.match(reloadedPrompt, /Post-reload rules\./);
    assert.match(
      reloadedPrompt,
      /bb tools available through bb_call_tool: thread_history_search/,
      'auth reload turn/start must retain deferred bb-bridge tool instructions from thread/start',
    );

    // Subsequent turn at the same epoch reuses the rebuilt worker.
    await runTurn('creq_23456789ag', { BB_THREAD_ID: 'thr_auth_reload', BB_ANTIGRAVITY_AUTH_EPOCH: '1-a1b2c3d4' });
    assert.equal(launches().length, 2, 'same auth epoch must not respawn again');
  });
});

test('mid-turn turn/steer pins the active auth epoch so reload-auth waits for the next turn/start', { skip: process.platform === 'win32' }, async t => {
  const agent = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const { root, env, launches } = setupFakeAgy(t, agent);
  const dataDir = join(root, 'bridge-data');

  await withHost({ ...env, BB_TEST_DATA_DIR: dataDir, AGY_TEST_STEER_STREAM: '1' }, async ({ call, messages, waitFor }) => {
    const base = sessionParams(root, 'thr_steer_pin');
    const started = await call('thread/start', {
      ...base,
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_steer_pin' } },
    });
    const sessionId = started.result?.providerThreadId;
    assert.ok(sessionId);

    assert.ok((await call('turn/start', {
      ...base,
      providerThreadId: sessionId,
      clientRequestId: 'creq_23456789ba',
      input: [{ type: 'text', text: 'start streaming' }],
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_steer_pin' } },
    })).result);
    await waitFor(m => m.params?.deltas?.some(
      d => d.kind === 'item.textDelta' && d.channel === 'agentMessage' && d.text === 'half written reply',
    ));

    // Steer arrives with a new BB_ANTIGRAVITY_AUTH_EPOCH after reload-auth; worker must NOT rebuild mid-turn.
    const steerFrom = messages.length;
    assert.ok((await call('turn/steer', {
      ...base,
      providerThreadId: sessionId,
      expectedTurnId: 'turn-1',
      clientRequestId: 'creq_23456789bb',
      input: [{ type: 'text', text: 'redirect mid-turn' }],
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_steer_pin', BB_ANTIGRAVITY_AUTH_EPOCH: '1-deadbeef' } },
    })).result);
    await waitFor(m => messages.indexOf(m) >= steerFrom && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    assert.equal(launches().length, 1, 'turn/steer must not rebuild the worker mid-turn');
    assert.equal(
      messages.slice(steerFrom).some(m => m.method === 'session/replaced'),
      false,
      'turn/steer must not emit session/replaced mid-turn',
    );

    // Next turn/start applies the new epoch and rebuilds cleanly between turns.
    const nextFrom = messages.length;
    assert.ok((await call('turn/start', {
      ...base,
      providerThreadId: sessionId,
      clientRequestId: 'creq_23456789bc',
      input: [{ type: 'text', text: 'next turn' }],
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_steer_pin', BB_ANTIGRAVITY_AUTH_EPOCH: '1-deadbeef' } },
    })).result);
    await waitFor(m => messages.indexOf(m) >= nextFrom && m.method === 'session/replaced');
    assert.equal(launches().length, 2, 'next turn/start must rebuild the worker for the new auth epoch');
  });
});

test('auth reload refuses silent fallback to session/new when agy cannot restore the existing conversation', { skip: process.platform === 'win32' }, async t => {
  const agent = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const { root, env } = setupFakeAgy(t, agent);
  const dataDir = join(root, 'bridge-data');
  const recordFile = join(root, 'record.jsonl');
  const readRecorded = () => readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

  await withHost({ ...env, BB_TEST_DATA_DIR: dataDir, RECORD_FILE: recordFile, AGY_TEST_FAIL_RESUME: '1' }, async ({ call, waitFor }) => {
    const base = sessionParams(root, 'thr_restore_guard');
    const started = await call('thread/start', {
      ...base,
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_restore_guard' } },
    });
    const sessionId = started.result?.providerThreadId;
    assert.ok(sessionId);

    assert.ok((await call('turn/start', {
      ...base,
      providerThreadId: sessionId,
      clientRequestId: 'creq_23456789ca',
      input: [{ type: 'text', text: 'first turn' }],
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_restore_guard' } },
    })).result);
    await waitFor(m => m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    const promptsBefore = readRecorded().filter(m => m.method === 'session/prompt').length;

    // Auth reload turn fails because agy rejects restore; proxy must refuse session/new and never send the prompt.
    const failed = await call('turn/start', {
      ...base,
      providerThreadId: sessionId,
      clientRequestId: 'creq_23456789cb',
      input: [{ type: 'text', text: 'do not lose history' }],
      options: {
        ...base.options,
        envVars: { BB_THREAD_ID: 'thr_restore_guard', BB_ANTIGRAVITY_AUTH_EPOCH: '1-cafebabe' },
        instructions: 'Fresh rules.',
      },
    });
    assert.ok(failed.error, 'turn/start must fail when restore fails during auth reload');
    assert.match(failed.error.message, /Refusing to start an empty session/i);

    // Retry must STILL refuse session/new (committed auth epoch did not advance on the failed turn).
    const retryFailed = await call('turn/start', {
      ...base,
      providerThreadId: sessionId,
      clientRequestId: 'creq_23456789cc',
      input: [{ type: 'text', text: 'retry without losing history' }],
      options: {
        ...base.options,
        envVars: { BB_THREAD_ID: 'thr_restore_guard', BB_ANTIGRAVITY_AUTH_EPOCH: '1-cafebabe' },
        instructions: 'Fresh rules.',
      },
    });
    assert.ok(retryFailed.error, 'retry must still guard against empty-session fallback');
    assert.match(retryFailed.error.message, /Refusing to start an empty session/i);

    const recorded = readRecorded();
    assert.equal(recorded.filter(m => m.method === 'session/new').length, 1, 'no second session/new may reach agy');
    assert.equal(recorded.filter(m => m.method === 'session/prompt').length, promptsBefore, 'prompt must never run on an empty session');
  });
});

test('released thread/resume with active auth reload marker guards against empty-session fallback and fails closed when proxy is disabled', { skip: process.platform === 'win32' }, async t => {
  const agent = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const { root, env, launches } = setupFakeAgy(t, agent);
  const dataDir = join(root, 'bridge-data');
  const recordFile = join(root, 'record.jsonl');

  await withHost({ ...env, BB_TEST_DATA_DIR: dataDir, RECORD_FILE: recordFile, AGY_TEST_FAIL_RESUME: '1' }, async ({ call }) => {
    const base = sessionParams(root, 'thr_released_guard');
    // 1. Proxy disabled -> fails closed before spawning agy.
    const disabledRes = await call('thread/resume', {
      ...base,
      providerThreadId: 'released-session-1',
      options: {
        ...base.options,
        envVars: { BB_THREAD_ID: 'thr_released_guard', BB_ANTIGRAVITY_AUTH_EPOCH: '1-deadbeef', BB_AGY_ACP_PROXY: '0' },
      },
    });
    assert.ok(disabledRes.error, 'auth reload resume must fail closed when ACP proxy is disabled');
    assert.match(disabledRes.error.message, /restore guard/i);
    assert.equal(launches().length, 0, 'disabled proxy guard must reject before launching agy');

    // 2. Proxy enabled, agy rejects restore -> proxy refuses session/new fallback.
    const failedResume = await call('thread/resume', {
      ...base,
      providerThreadId: 'released-session-1',
      options: {
        ...base.options,
        envVars: { BB_THREAD_ID: 'thr_released_guard', BB_ANTIGRAVITY_AUTH_EPOCH: '1-deadbeef' },
      },
    });
    assert.ok(failedResume.error, 'released thread/resume with active auth reload must reject empty-session fallback');
    assert.match(failedResume.error.message, /Refusing to start an empty session/i);
    const recorded = readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(recorded.filter(m => m.method === 'session/new').length, 0, 'no session/new may reach agy');

    // 3. Worker originally started with BB_AGY_ACP_PROXY=0 must reject an in-place auth reload even if BB_AGY_ACP_PROXY=0 is later removed.
    const directBase = sessionParams(root, 'thr_direct_worker');
    directBase.options.providerOptions.acpLaunchSpec.env = {};
    const startedDirect = await call('thread/start', {
      ...directBase,
      options: { ...directBase.options, envVars: { BB_THREAD_ID: 'thr_direct_worker', BB_AGY_ACP_PROXY: '0' } },
    });
    assert.ok(startedDirect.result?.providerThreadId, JSON.stringify(startedDirect));
    const directReload = await call('turn/start', {
      ...directBase,
      providerThreadId: startedDirect.result.providerThreadId,
      clientRequestId: 'creq_23456789da',
      input: [{ type: 'text', text: 'reload after re-enabling proxy' }],
      options: { ...directBase.options, envVars: { BB_THREAD_ID: 'thr_direct_worker', BB_ANTIGRAVITY_AUTH_EPOCH: '1-deadbeef' } },
    });
    assert.ok(directReload.error, 'in-place auth reload on a direct-launched worker must fail closed');
    assert.match(directReload.error.message, /without the ACP proxy wrapper/i);
  });
});

test('session coordinator fails closed when launch resolution leaves acpLaunchSpec unwrapped (missing proxy artifact)', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-unwrapped-spec-'));
  const coordinator = createSessionInstructionsCoordinator();
  try {
    const unwrappedSpec = { displayName: 'Antigravity CLI', command: '/usr/local/bin/agy', args: ['acp'], env: {} };
    // Start succeeded without proxy wrapper (e.g. missing cached proxy artifact fallback).
    assert.equal(coordinator.handleInboundRequest({
      id: 1,
      method: 'thread/start',
      params: { threadId: 'thr_unwrapped', options: { envVars: { BB_THREAD_ID: 'thr_unwrapped' }, providerOptions: { acpLaunchSpec: unwrappedSpec } } },
    }, root), undefined);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 1, result: { providerThreadId: 'sess-unwrapped' } });

    // Subsequent auth-reload turn/start must fail closed even if the new request carries a wrapped spec.
    const reloadErr = coordinator.handleInboundRequest({
      id: 2,
      method: 'turn/start',
      params: {
        threadId: 'thr_unwrapped',
        options: {
          envVars: { BB_THREAD_ID: 'thr_unwrapped', BB_ANTIGRAVITY_AUTH_EPOCH: '1-abcd1234' },
          providerOptions: { acpLaunchSpec: { ...unwrappedSpec, args: ['/plugin/host.js', AGY_ACP_PROXY_FLAG, 'agy', 'acp'] } },
        },
      },
    }, root);
    assert.ok(reloadErr, 'in-place reload of an unwrapped worker must be rejected');
    assert.match(reloadErr.message, /without the ACP proxy wrapper/i);

    // Guarded thread/resume with an unwrapped spec must also fail closed.
    const resumeErr = coordinator.handleInboundRequest({
      id: 3,
      method: 'thread/resume',
      params: {
        threadId: 'thr_unwrapped_resume',
        options: {
          envVars: { BB_THREAD_ID: 'thr_unwrapped_resume', BB_ANTIGRAVITY_AUTH_EPOCH: '1-abcd1234' },
          providerOptions: { acpLaunchSpec: unwrappedSpec },
        },
      },
    }, root);
    assert.ok(resumeErr, 'guarded thread/resume with unwrapped spec must fail closed');
    assert.match(resumeErr.message, /restore guard/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('changing acp-auth-state.json automatically reloads idle workers on turn/start and scopes to each profile without reload-auth', { skip: process.platform === 'win32' }, async t => {
  const recorderFixture = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const { root, env, stateDir, launches } = setupFakeAgy(t, recorderFixture);
  const recordFile = join(root, 'acp-recorded.jsonl');
  const authCacheDir = join(env.HOME, '.gemini', 'antigravity-cli', 'cache');
  const authStateFile = join(authCacheDir, 'acp-auth-state.json');
  mkdirSync(authCacheDir, { recursive: true });
  writeFileSync(authStateFile, '{"methodId":"google-oauth"}\n', { mode: 0o600 });

  let bumpSeq = 1;
  const rewriteAuthState = (targetFile = authStateFile) => {
    bumpSeq += 1;
    const tmp = `${targetFile}.tmp.${bumpSeq}`;
    writeFileSync(tmp, `{"methodId":"google-oauth","seq":${bumpSeq}}\n`, { mode: 0o600 });
    const future = new Date(Date.now() + bumpSeq * 2000);
    utimesSync(tmp, future, future);
    renameSync(tmp, targetFile);
  };

  await withHost({
    ...env,
    BB_TEST_DATA_DIR: stateDir,
    RECORD_FILE: recordFile,
  }, async ({ call, messages, waitFor }) => {
    const base = sessionParams(root, 'thr_auto_reload');
    const started = await call('thread/start', {
      ...base,
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_auto_reload' }, instructions: 'Stay sharp.' },
    });
    const sessionId = started.result?.providerThreadId;
    assert.ok(sessionId, JSON.stringify(started));

    const runTurn = async (clientRequestId, text, threadBase = base, threadSessionId = sessionId, extraEnv = {}) => {
      const from = messages.length;
      const turn = await call('turn/start', {
        ...threadBase,
        providerThreadId: threadSessionId,
        clientRequestId,
        input: [{ type: 'text', text }],
        options: { ...threadBase.options, envVars: { BB_THREAD_ID: threadBase.threadId, ...extraEnv } },
      });
      assert.ok(turn.result, JSON.stringify(turn));
      await waitFor(m => messages.indexOf(m) >= from && m.method === 'thread/delta' &&
        m.params?.threadId === threadBase.threadId &&
        m.params.deltas?.some(d => d.kind === 'turn.boundary'));
      return messages.slice(from);
    };

    // 1. Turns 1 & 2 with unchanged acp-auth-state.json stay on worker #1.
    await runTurn('creq_23456789ea', 'turn 1');
    assert.equal(launches().length, 1);
    await runTurn('creq_23456789eb', 'turn 2');
    assert.equal(launches().length, 1, 'unchanged acp-auth-state.json must not rebuild the worker');

    // 2. Rewrite acp-auth-state.json without running reload-auth -> Turn 3 rebuilds and restores the same sessionId.
    rewriteAuthState();
    await runTurn('creq_23456789ec', 'turn 3 after auto login switch');
    assert.equal(launches().length, 2, 'acp-auth-state.json change must automatically rebuild the worker on turn/start');
    const recAfterAuto = readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(recAfterAuto.filter(m => m.method === 'session/new').length, 1, 'must never start a second session/new');
    assert.ok(
      recAfterAuto.some(m => (m.method === 'session/load' || m.method === 'session/resume') && m.params?.sessionId === sessionId),
      'rebuilt worker must restore original sessionId',
    );

    // 3. Turn 4 with same new auth state stays on worker #2.
    await runTurn('creq_23456789ed', 'turn 4 stable');
    assert.equal(launches().length, 2);
  });

  // 4. Custom profile thread (separate stateDir) watches its own appDataDir and ignores changes to the default profile.
  const altCacheDir = join(env.HOME, '.gemini', 'alt-profile', 'cache');
  const altAuthFile = join(altCacheDir, 'acp-auth-state.json');
  mkdirSync(altCacheDir, { recursive: true });
  writeFileSync(altAuthFile, '{"methodId":"google-oauth"}\n', { mode: 0o600 });
  const altStateDir = join(root, 'alt-state');
  await withHost({
    ...env,
    BB_ANTIGRAVITY_TASK_STATE_DIR: altStateDir,
    BB_TEST_DATA_DIR: altStateDir,
  }, async ({ call, messages, waitFor }) => {
    const altBase = sessionParams(root, 'thr_auto_alt');
    const startedAlt = await call('thread/start', {
      ...altBase,
      options: {
        ...altBase.options,
        envVars: { BB_THREAD_ID: 'thr_auto_alt', BB_ANTIGRAVITY_APP_DATA_DIR: 'alt-profile' },
      },
    });
    const altSessionId = startedAlt.result?.providerThreadId;
    assert.ok(altSessionId, JSON.stringify(startedAlt));
    const launchesBeforeDefaultBump = launches().length;

    const runAltTurn = async (clientRequestId, text) => {
      const from = messages.length;
      const res = await call('turn/start', {
        ...altBase,
        providerThreadId: altSessionId,
        clientRequestId,
        input: [{ type: 'text', text }],
        options: {
          ...altBase.options,
          envVars: { BB_THREAD_ID: 'thr_auto_alt', BB_ANTIGRAVITY_APP_DATA_DIR: 'alt-profile' },
        },
      });
      assert.ok(res.result, JSON.stringify(res));
      await waitFor(m => messages.indexOf(m) >= from && m.method === 'thread/delta' &&
        m.params?.threadId === 'thr_auto_alt' &&
        m.params.deltas?.some(d => d.kind === 'turn.boundary'));
    };

    rewriteAuthState(authStateFile); // default profile only
    await runAltTurn('creq_23456789ej', 'default profile change ignored');
    assert.equal(launches().length, launchesBeforeDefaultBump, 'default profile auth change must not reload alt-profile thread');

    rewriteAuthState(altAuthFile); // alt-profile auth change
    await runAltTurn('creq_23456789ek', 'alt profile change reloads');
    assert.equal(launches().length, launchesBeforeDefaultBump + 1, 'alt-profile auth change must reload alt-profile thread');
  });
});

test('mid-turn turn/steer pins host auth state so an acp-auth-state.json change waits for the next turn/start', { skip: process.platform === 'win32' }, async t => {
  const recorderFixture = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const { root, env, stateDir, launches } = setupFakeAgy(t, recorderFixture);
  const authCacheDir = join(env.HOME, '.gemini', 'antigravity-cli', 'cache');
  const authStateFile = join(authCacheDir, 'acp-auth-state.json');
  mkdirSync(authCacheDir, { recursive: true });
  writeFileSync(authStateFile, '{"methodId":"google-oauth"}\n', { mode: 0o600 });

  await withHost({
    ...env,
    BB_TEST_DATA_DIR: stateDir,
    AGY_TEST_STEER_STREAM: '1',
  }, async ({ call, messages, waitFor }) => {
    const base = sessionParams(root, 'thr_auto_steer');
    const started = await call('thread/start', {
      ...base,
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_auto_steer' } },
    });
    const sessionId = started.result?.providerThreadId;
    assert.ok(sessionId);

    const turn1 = await call('turn/start', {
      ...base,
      providerThreadId: sessionId,
      clientRequestId: 'creq_23456789fa',
      input: [{ type: 'text', text: 'initial turn' }],
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_auto_steer' } },
    });
    assert.ok(turn1.result);
    await waitFor(m => m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'item.textDelta' && d.text === 'half written reply'));

    // Rewrite acp-auth-state.json while turn 1 is mid-stream, then steer.
    const tmp = `${authStateFile}.tmp`;
    writeFileSync(tmp, '{"methodId":"google-oauth","seq":2}\n', { mode: 0o600 });
    const future = new Date(Date.now() + 4000);
    utimesSync(tmp, future, future);
    renameSync(tmp, authStateFile);

    const beforeSteer = messages.length;
    const steered = await call('turn/steer', {
      ...base,
      providerThreadId: sessionId,
      expectedTurnId: 'turn-1',
      clientRequestId: 'creq_23456789fb',
      input: [{ type: 'text', text: 'steer after login' }],
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_auto_steer' } },
    });
    assert.ok(steered.result, JSON.stringify(steered));
    await waitFor(m => messages.indexOf(m) >= beforeSteer && m.method === 'thread/delta' &&
      m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    assert.equal(launches().length, 1, 'turn/steer must stay pinned and never rebuild mid-turn');

    // Next turn/start picks up the new auth state and rebuilds the worker.
    const beforeTurn2 = messages.length;
    const turn2 = await call('turn/start', {
      ...base,
      providerThreadId: sessionId,
      clientRequestId: 'creq_23456789fc',
      input: [{ type: 'text', text: 'next turn after steer' }],
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_auto_steer' } },
    });
    assert.ok(turn2.result, JSON.stringify(turn2));
    await waitFor(m => messages.indexOf(m) >= beforeTurn2 && m.method === 'thread/delta' &&
      m.params?.deltas?.some(d => d.kind === 'item.textDelta' && d.text === 'half written reply'));
    assert.equal(launches().length, 2, 'next turn/start must automatically rebuild with the new auth state');
  });
});

test('auto-detected auth state change guards restore on loaded turn/start, released thread/resume, and direct-launched workers', { skip: process.platform === 'win32' }, async t => {
  const recorderFixture = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const { root, env, stateDir, launches } = setupFakeAgy(t, recorderFixture);
  const recordFile = join(root, 'acp-auto-guard.jsonl');
  const authCacheDir = join(env.HOME, '.gemini', 'antigravity-cli', 'cache');
  const authStateFile = join(authCacheDir, 'acp-auth-state.json');
  mkdirSync(authCacheDir, { recursive: true });
  writeFileSync(authStateFile, '{"methodId":"google-oauth"}\n', { mode: 0o600 });

  let bumpSeq = 1;
  const rewriteAuthState = () => {
    bumpSeq += 1;
    const tmp = `${authStateFile}.tmp.${bumpSeq}`;
    writeFileSync(tmp, `{"methodId":"google-oauth","seq":${bumpSeq}}\n`, { mode: 0o600 });
    const future = new Date(Date.now() + bumpSeq * 2000);
    utimesSync(tmp, future, future);
    renameSync(tmp, authStateFile);
  };

  await withHost({
    ...env,
    BB_TEST_DATA_DIR: stateDir,
    RECORD_FILE: recordFile,
    AGY_TEST_FAIL_RESUME: '1',
  }, async ({ call, messages, waitFor }) => {
    // 1. Loaded worker: acp-auth-state.json change + failing restore must refuse session/new fallback.
    const base = sessionParams(root, 'thr_auto_guard');
    const started = await call('thread/start', {
      ...base,
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_auto_guard' } },
    });
    const sessionId = started.result?.providerThreadId;
    assert.ok(sessionId);

    const from1 = messages.length;
    assert.ok((await call('turn/start', {
      ...base,
      providerThreadId: sessionId,
      clientRequestId: 'creq_23456789ga',
      input: [{ type: 'text', text: 'baseline turn' }],
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_auto_guard' } },
    })).result);
    await waitFor(m => messages.indexOf(m) >= from1 && m.method === 'thread/delta' &&
      m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    assert.equal(launches().length, 1);

    rewriteAuthState();
    const failedTurn = await call('turn/start', {
      ...base,
      providerThreadId: sessionId,
      clientRequestId: 'creq_23456789gb',
      input: [{ type: 'text', text: 'must refuse empty session' }],
      options: { ...base.options, envVars: { BB_THREAD_ID: 'thr_auto_guard' } },
    });
    assert.ok(failedTurn.error, 'auto-reload must refuse empty-session fallback when restore fails');
    assert.match(failedTurn.error.message, /Refusing to start an empty session/i);
    const rec1 = readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
    assert.equal(rec1.filter(m => m.method === 'session/new').length, 1, 'no second session/new may reach agy');

    // 2. Released thread (thread/stop -> auth state changes -> thread/resume) also enforces requireRestore.
    const relBase = sessionParams(root, 'thr_auto_released');
    const startedRel = await call('thread/start', {
      ...relBase,
      options: { ...relBase.options, envVars: { BB_THREAD_ID: 'thr_auto_released' } },
    });
    const relSessionId = startedRel.result?.providerThreadId;
    assert.ok(relSessionId);
    const stoppedRel = await call('thread/stop', {
      threadId: 'thr_auto_released',
      providerThreadId: relSessionId,
      intent: 'release',
      activeTurnId: null,
    });
    assert.equal(stoppedRel.result?.ok, true, JSON.stringify(stoppedRel));
    rewriteAuthState();
    const failedResume = await call('thread/resume', {
      ...relBase,
      providerThreadId: relSessionId,
      options: { ...relBase.options, envVars: { BB_THREAD_ID: 'thr_auto_released' } },
    });
    assert.ok(failedResume.error, 'released thread/resume after auto auth-state change must enforce requireRestore');
    assert.match(failedResume.error.message, /Refusing to start an empty session/i);

    // 3. Direct-launched worker (BB_AGY_ACP_PROXY=0) fails closed when acp-auth-state.json changes.
    const directBase = sessionParams(root, 'thr_auto_direct');
    directBase.options.providerOptions.acpLaunchSpec.env = {};
    const startedDirect = await call('thread/start', {
      ...directBase,
      options: { ...directBase.options, envVars: { BB_THREAD_ID: 'thr_auto_direct', BB_AGY_ACP_PROXY: '0' } },
    });
    assert.ok(startedDirect.result?.providerThreadId);
    rewriteAuthState();
    const directAutoReload = await call('turn/start', {
      ...directBase,
      providerThreadId: startedDirect.result.providerThreadId,
      clientRequestId: 'creq_23456789gc',
      input: [{ type: 'text', text: 'blocked auto reload on direct worker' }],
      options: { ...directBase.options, envVars: { BB_THREAD_ID: 'thr_auto_direct' } },
    });
    assert.ok(directAutoReload.error, 'direct worker must fail closed when acp-auth-state.json changes');
    assert.match(directAutoReload.error.message, /without the ACP proxy wrapper/i);
  });
});

test('coordinator guards undefined-to-defined stamp transitions, keeps empty steer envVars empty, and preserves failed-resume baseline across stray turn/start', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-coord-edge-'));
  let stamp;
  const wrappedSpec = { displayName: 'Antigravity', command: process.execPath, args: ['/plugin/host.js', AGY_ACP_PROXY_FLAG, 'agy', 'acp'], env: {} };
  const coordinator = createSessionInstructionsCoordinator({
    resolveAppDataDir: () => root,
    readAuthStateStamp: () => stamp,
  });
  try {
    // 1. Thread started with undefined stamp (transient stat error): later real stamp must stage requireRestore (never unguarded rebuild).
    stamp = undefined;
    assert.equal(coordinator.handleInboundRequest({
      id: 1,
      method: 'thread/start',
      params: { threadId: 'thr_undef', options: { envVars: {}, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 1, result: { providerThreadId: 'sess-undef' } });

    stamp = 'file:1:1:29';
    const turnReq = {
      id: 2,
      method: 'turn/start',
      params: { threadId: 'thr_undef', options: { envVars: {}, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    };
    assert.equal(coordinator.handleInboundRequest(turnReq, root), undefined);
    assert.equal(turnReq.params.options.envVars.BB_ANTIGRAVITY_AUTH_STATE, 'file:1:1:29');
    const pendingFiles = readdirSync(join(root, 'pending'));
    assert.ok(pendingFiles.includes('thr_undef.json'), 'undefined -> defined transition must stage requireRestore guard');
    const staged = JSON.parse(readFileSync(join(root, 'pending', 'thr_undef.json'), 'utf8'));
    assert.equal(staged.requireRestore, true);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 2, result: { ok: true } });

    // 2. Thread started with caller envVars: turn/steer with empty {} must stay empty so SDK keeps session.construction.envVars.
    stamp = 'file:10:1:29';
    assert.equal(coordinator.handleInboundRequest({
      id: 3,
      method: 'thread/start',
      params: { threadId: 'thr_empty_steer', options: { envVars: { FOO: '1' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 3, result: { providerThreadId: 'sess-empty-steer' } });
    const emptySteer = {
      id: 4,
      method: 'turn/steer',
      params: { threadId: 'thr_empty_steer', options: { envVars: {}, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    };
    assert.equal(coordinator.handleInboundRequest(emptySteer, root), undefined);
    assert.deepEqual(emptySteer.params.options.envVars, {}, 'empty steer envVars must not be populated when caller had envVars');

    // Spoofed BB_ANTIGRAVITY_AUTH_STATE alone on steer must be stripped back to empty {}.
    const spoofedSteer = {
      id: 5,
      method: 'turn/steer',
      params: {
        threadId: 'thr_empty_steer',
        options: { envVars: { BB_ANTIGRAVITY_AUTH_STATE: 'spoofed' }, providerOptions: { acpLaunchSpec: wrappedSpec } },
      },
    };
    assert.equal(coordinator.handleInboundRequest(spoofedSteer, root), undefined);
    assert.deepEqual(spoofedSteer.params.options.envVars, {});

    // 3. Stray turn/start after failed resume must NOT erase lastAuthStateByThread baseline.
    stamp = 'file:100:1:29';
    assert.equal(coordinator.handleInboundRequest({
      id: 10,
      method: 'thread/start',
      params: { threadId: 'thr_stray', options: { envVars: { BB_THREAD_ID: 'thr_stray' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 10, result: { providerThreadId: 'sess-stray' } });
    assert.equal(coordinator.handleInboundRequest({
      id: 11,
      method: 'thread/stop',
      params: { threadId: 'thr_stray' },
    }, root), undefined);

    stamp = 'file:200:2:29';
    assert.equal(coordinator.handleInboundRequest({
      id: 12,
      method: 'thread/resume',
      params: { threadId: 'thr_stray', options: { envVars: { BB_THREAD_ID: 'thr_stray' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 12, error: { code: -32000, message: 'restore failed' } });
    // Stray turn/start arrives while no session is loaded and SDK returns an error.
    assert.equal(coordinator.handleInboundRequest({
      id: 13,
      method: 'turn/start',
      params: { threadId: 'thr_stray', options: { envVars: { BB_THREAD_ID: 'thr_stray' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 13, error: { code: -32000, message: 'No active ACP session' } });

    // Next thread/resume must STILL see stamp A -> B and stage requireRestore.
    rmSync(join(root, 'pending', 'thr_stray.json'), { force: true });
    assert.equal(coordinator.handleInboundRequest({
      id: 14,
      method: 'thread/resume',
      params: { threadId: 'thr_stray', options: { envVars: { BB_THREAD_ID: 'thr_stray' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    const restaged = JSON.parse(readFileSync(join(root, 'pending', 'thr_stray.json'), 'utf8'));
    assert.equal(restaged.requireRestore, true, 'retry thread/resume after stray turn/start must still require restore');

    // 4. Long-lived loaded thread outlasting 600 other thread starts must NOT be evicted or suffer an unguarded rebuild.
    stamp = 'file:500:1:29';
    assert.equal(coordinator.handleInboundRequest({
      id: 100,
      method: 'thread/start',
      params: { threadId: 'thr_long_lived', options: { envVars: { FOO: '1' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 100, result: { providerThreadId: 'sess-long-lived' } });
    for (let i = 0; i < 600; i += 1) {
      assert.equal(coordinator.handleInboundRequest({
        id: 200 + i,
        method: 'thread/start',
        params: { threadId: `thr_churn_${i}`, options: { envVars: { FOO: '1' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
      }, root), undefined);
      coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 200 + i, result: { providerThreadId: `sess-churn-${i}` } });
    }
    stamp = 'file:600:2:29';
    const longLivedTurn = {
      id: 900,
      method: 'turn/start',
      params: { threadId: 'thr_long_lived', options: { envVars: { FOO: '1' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    };
    assert.equal(coordinator.handleInboundRequest(longLivedTurn, root), undefined);
    assert.equal(longLivedTurn.params.options.envVars.BB_ANTIGRAVITY_AUTH_STATE, 'file:600:2:29');
    const longLivedPending = JSON.parse(readFileSync(join(root, 'pending', 'thr_long_lived.json'), 'utf8'));
    assert.equal(longLivedPending.requireRestore, true, 'long-lived thread must never lose its restore guard after >512 other threads');

    // 5. Failed no-change thread/resume must NOT erase the released baseline before a subsequent login + retry.
    stamp = 'file:700:1:29';
    assert.equal(coordinator.handleInboundRequest({
      id: 1000,
      method: 'thread/start',
      params: { threadId: 'thr_fail_nochange', options: { envVars: { BB_THREAD_ID: 'thr_fail_nochange' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 1000, result: { providerThreadId: 'sess-fail-nochange' } });
    assert.equal(coordinator.handleInboundRequest({
      id: 1001,
      method: 'thread/stop',
      params: { threadId: 'thr_fail_nochange' },
    }, root), undefined);
    // Resume with unchanged stamp fails.
    assert.equal(coordinator.handleInboundRequest({
      id: 1002,
      method: 'thread/resume',
      params: { threadId: 'thr_fail_nochange', options: { envVars: { BB_THREAD_ID: 'thr_fail_nochange' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 1002, error: { code: -32000, message: 'temporary resume error' } });
    // Now user switches accounts and retries thread/resume: must stage requireRestore.
    stamp = 'file:800:2:29';
    assert.equal(coordinator.handleInboundRequest({
      id: 1003,
      method: 'thread/resume',
      params: { threadId: 'thr_fail_nochange', options: { envVars: { BB_THREAD_ID: 'thr_fail_nochange' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    const afterFailedNoChange = JSON.parse(readFileSync(join(root, 'pending', 'thr_fail_nochange.json'), 'utf8'));
    assert.equal(afterFailedNoChange.requireRestore, true, 'failed no-change resume must preserve released baseline for next login + resume');

    // 6. Failed thread/start must NOT leave a phantom liveThreads entry.
    stamp = 'file:900:1:29';
    assert.equal(coordinator.handleInboundRequest({
      id: 2000,
      method: 'thread/start',
      params: { threadId: 'thr_failed_start', options: { envVars: { BB_THREAD_ID: 'thr_failed_start' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root), undefined);
    coordinator.processStdoutMessage({ jsonrpc: '2.0', id: 2000, error: { code: -32000, message: 'start rejected' } });
    // Stopping and resuming with a new stamp must NOT find a released baseline from the failed start.
    stamp = 'file:901:2:29';
    coordinator.handleInboundRequest({
      id: 2001,
      method: 'thread/stop',
      params: { threadId: 'thr_failed_start' },
    }, root);
    coordinator.handleInboundRequest({
      id: 2002,
      method: 'thread/resume',
      params: { threadId: 'thr_failed_start', options: { envVars: { BB_THREAD_ID: 'thr_failed_start' }, providerOptions: { acpLaunchSpec: wrappedSpec } } },
    }, root);
    assert.equal(
      readdirSync(join(root, 'pending')).includes('thr_failed_start.json'),
      false,
      'failed thread/start must not leave a phantom liveThreads entry that later stages requireRestore',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a restarted session reaches BB tools through the running proxy build when its artifact path was pruned', () => {
  const digest = 'd'.repeat(64);
  const pruned = `/bb/plugin-host-artifacts/antigravity-plus/${digest}/host.mjs`;
  const own = `/bb/plugin-data/acp-proxy/host/${digest}/host.mjs`;
  const otherBuild = `/bb/plugin-host-artifacts/antigravity-plus/${'e'.repeat(64)}/host.mjs`;
  const request = args => line({
    id: 1,
    method: 'session/load',
    params: { sessionId: 's', cwd: '/w', mcpServers: [
      { name: 'bb-bridge', command: '/bb/bb', args, env: [] },
      { name: 'other', command: 'node', args: ['/elsewhere/host.mjs'], env: [] },
    ] },
  });
  const onlyOwnExists = p => p === own;

  const rewritten = JSON.parse(repointBridgeMcpServers(request(['--use-system-ca', pruned, '--mcp-stdio']), own, onlyOwnExists));
  assert.deepEqual(rewritten.params.mcpServers[0].args, ['--use-system-ca', own, '--mcp-stdio']);
  assert.deepEqual(rewritten.params.mcpServers[1].args, ['/elsewhere/host.mjs']);

  // Left alone: the artifact still exists, ownFile is missing, the path is another build, non-bb-bridge server,
  // --flag=<path> or relative args, or the request carries no servers.
  const present = request(['--use-system-ca', pruned, '--mcp-stdio']);
  assert.equal(repointBridgeMcpServers(present, own, () => true), present);
  assert.equal(repointBridgeMcpServers(present, own, () => false), present);
  const other = request([otherBuild, '--mcp-stdio']);
  assert.equal(repointBridgeMcpServers(other, own, onlyOwnExists), other);
  const thirdParty = line({
    id: 3,
    method: 'session/load',
    params: { sessionId: 's', cwd: '/w', mcpServers: [
      { name: 'third-party', command: 'tool', args: [pruned, `--config=${pruned}`, `${digest}/host.mjs`], env: [] },
      { name: 'bb-bridge', command: '/bb/bb', args: [`--config=${pruned}`, `${digest}/host.mjs`, '--mcp-stdio'], env: [] },
    ] },
  });
  assert.equal(repointBridgeMcpServers(thirdParty, own, onlyOwnExists), thirdParty);
  const prompt = line({ id: 2, method: 'session/prompt', params: { sessionId: 's', prompt: [{ type: 'text', text: `"mcpServers" ${pruned}` }] } });
  assert.equal(repointBridgeMcpServers(prompt, own, onlyOwnExists), prompt);
  assert.equal(repointBridgeMcpServers('not json "mcpServers"', own, onlyOwnExists), 'not json "mcpServers"');
  assert.equal(repointBridgeMcpServers(present, '/plugin/host.mjs', onlyOwnExists), present);
});

test('touchProxyHostCopy refreshes stale cached proxy copies, throttles recent ones, and skips symlinks or non-digest paths', t => {
  const root = mkdtempSync(join(tmpdir(), 'agp-touch-host-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const digestDir = join(root, 'a'.repeat(64));
  const plainDir = join(root, 'not-a-digest');
  mkdirSync(digestDir, { recursive: true });
  mkdirSync(plainDir, { recursive: true });

  const nowMs = Date.now();
  const staleTime = new Date(nowMs - 10 * 24 * 60 * 60 * 1000);
  const recentTime = new Date(nowMs - 60 * 60 * 1000);

  const staleCopy = join(digestDir, 'host.mjs');
  writeFileSync(staleCopy, 'export default 1;\n');
  utimesSync(staleCopy, staleTime, staleTime);
  touchProxyHostCopy(staleCopy, nowMs);
  assert.ok(Math.abs(lstatSync(staleCopy).mtimeMs - nowMs) < 5_000, 'stale cached copy mtime should refresh');

  utimesSync(staleCopy, recentTime, recentTime);
  const beforeRecent = lstatSync(staleCopy).mtimeMs;
  touchProxyHostCopy(staleCopy, nowMs);
  assert.equal(lstatSync(staleCopy).mtimeMs, beforeRecent, 'recent cached copy should stay throttled');

  const nonDigestCopy = join(plainDir, 'host.mjs');
  writeFileSync(nonDigestCopy, 'export default 2;\n');
  utimesSync(nonDigestCopy, staleTime, staleTime);
  const beforePlain = lstatSync(nonDigestCopy).mtimeMs;
  touchProxyHostCopy(nonDigestCopy, nowMs);
  assert.equal(lstatSync(nonDigestCopy).mtimeMs, beforePlain, 'non-digest path must not be touched');

  if (process.platform !== 'win32') {
    const linkCopy = join(digestDir, 'link.mjs');
    symlinkSync(nonDigestCopy, linkCopy);
    touchProxyHostCopy(linkCopy, nowMs);
    assert.equal(lstatSync(nonDigestCopy).mtimeMs, beforePlain, 'symlink target must not be touched');
  }
});

test('AgyAcpProxy unblocks and drains queued client lines even when an internal response handler throws', () => {
  const toAgent = [];
  const toClient = [];
  let failNextClientWrite = false;
  const proxy = new AgyAcpProxy({
    store: new Map(),
    toAgent: raw => toAgent.push(JSON.parse(raw)),
    toClient: raw => {
      if (failNextClientWrite) {
        failNextClientWrite = false;
        throw new Error('simulated toClient failure');
      }
      toClient.push(JSON.parse(raw));
    },
    fork: () => 'forked-1',
  });

  proxy.fromClient(line({ id: 1, method: 'initialize', params: {} }));
  proxy.fromAgent(line({ id: 1, result: { agentCapabilities: {} } }));
  proxy.fromClient(line({ id: 2, method: 'session/fork', params: { sessionId: 'src-1', cwd: '/w' } }));
  const internalResume = toAgent.at(-1);
  assert.equal(internalResume.method, 'session/resume');

  // Queue a subsequent client line while the internal resume request blocks the proxy.
  proxy.fromClient(line({ id: 3, method: 'session/prompt', params: { sessionId: 'forked-1', prompt: [{ type: 'text', text: 'after fork' }] } }));
  assert.equal(toAgent.some(m => m.id === 3), false, 'line must stay queued while blocked');

  failNextClientWrite = true;
  assert.throws(
    () => proxy.fromAgent(line({ id: internalResume.id, result: { sessionId: 'forked-1' } })),
    /simulated toClient failure/,
  );
  assert.equal(toAgent.some(m => m.id === 3), true, 'finally block must decrement blocked and drain queued client lines');
  assert.equal(toClient.some(m => m.id === internalResume.id), false, 'internal id must never leak to client');
});

test('AgyAcpProxy drain reports -32000 for a failing queued request and keeps draining later lines', () => {
  const toAgent = [];
  const toClient = [];
  const proxy = new AgyAcpProxy({
    store: new Map(),
    toAgent: raw => {
      const msg = JSON.parse(raw);
      if (msg.id === 3) throw new Error('queued prompt write failed');
      toAgent.push(msg);
    },
    toClient: raw => toClient.push(JSON.parse(raw)),
    fork: () => 'forked-2',
  });

  proxy.fromClient(line({ id: 1, method: 'initialize', params: {} }));
  proxy.fromAgent(line({ id: 1, result: { agentCapabilities: {} } }));
  proxy.fromClient(line({ id: 2, method: 'session/fork', params: { sessionId: 'src-2', cwd: '/w' } }));
  const internalResume = toAgent.at(-1);

  proxy.fromClient(line({ id: 3, method: 'session/prompt', params: { sessionId: 'forked-2', prompt: [{ type: 'text', text: 'boom' }] } }));
  proxy.fromClient(line({ id: 4, method: 'session/prompt', params: { sessionId: 'forked-2', prompt: [{ type: 'text', text: 'still drained' }] } }));
  proxy.fromAgent(line({ id: internalResume.id, result: { sessionId: 'forked-2' } }));

  assert.equal(toClient.find(m => m.id === 3)?.error?.code, -32000, 'failing queued request must get a JSON-RPC error');
  assert.equal(toAgent.some(m => m.id === 4), true, 'subsequent queued line must still drain after an earlier throw');
});

test('createProxyLineHandlers fails closed on guarded client throws, fails open on cancel, and drops throwing internal agent replies', () => {
  const toAgentRaw = [];
  const toClient = [];
  const throwingProxy = {
    fromClient() { throw new Error('client boom'); },
    fromAgent() { throw new Error('agent boom'); },
  };
  const handlers = createProxyLineHandlers({
    proxy: throwingProxy,
    requireRestore: false,
    toAgentRaw: raw => toAgentRaw.push(JSON.parse(raw)),
    toClient: raw => toClient.push(JSON.parse(raw)),
  });

  handlers.onClientLine(line({ id: 10, method: 'session/new', params: { cwd: '/w' } }));
  assert.equal(toAgentRaw.length, 0, 'guarded session/new must not fail open to agent');
  assert.equal(toClient.find(m => m.id === 10)?.error?.code, -32000);

  handlers.onClientLine(line({ method: 'session/cancel', params: { sessionId: 's' } }));
  assert.equal(toAgentRaw.at(-1)?.method, 'session/cancel', 'session/cancel should fail open when restore is not required');

  handlers.onAgentLine(line({ id: 'bb-agy-acp-proxy:1', result: {} }));
  assert.equal(toClient.some(m => m.id === 'bb-agy-acp-proxy:1'), false, 'throwing internal response must be dropped');

  handlers.onAgentLine(line({ id: 99, result: { ok: true } }));
  assert.equal(toClient.find(m => m.id === 99)?.result?.ok, true, 'non-internal throwing agent line still forwards');

  const restoreToAgent = [];
  const restoreToClient = [];
  const restoreHandlers = createProxyLineHandlers({
    proxy: throwingProxy,
    requireRestore: true,
    toAgentRaw: raw => restoreToAgent.push(JSON.parse(raw)),
    toClient: raw => restoreToClient.push(JSON.parse(raw)),
  });
  restoreHandlers.onClientLine(line({ id: 11, method: 'custom/other', params: {} }));
  assert.equal(restoreToAgent.length, 0, 'requireRestore fails closed even for non-guarded methods');
  assert.equal(restoreToClient.find(m => m.id === 11)?.error?.code, -32000);
});

test('prompts agy once to explain a denied permission instead of ending the turn silently', () => {
  const prompt = id => line({ id, method: 'session/prompt', params: { sessionId: 's1', prompt: [{ type: 'text', text: 'push it' }] } });
  const reply = (id, optionId) => line({ id, result: { outcome: { outcome: 'selected', optionId } } });

  const denied = harness();
  openSession(denied);
  denied.proxy.fromClient(prompt(5));
  denied.proxy.fromAgent(line({
    method: 'session/update',
    params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Pushing now.' } } },
  }));
  denied.proxy.fromAgent(permissionRequest(30, 'run_command'));
  denied.proxy.fromClient(reply(30, 'deny'));
  denied.proxy.fromAgent(line({ id: 5, result: { stopReason: 'end_turn' } }));
  const followUp = denied.toAgent.at(-1);
  assert.equal(followUp.method, 'session/prompt');
  assert.match(followUp.id, /^bb-agy-acp-proxy:/);
  assert.equal(followUp.params.sessionId, 's1');
  assert.equal(denied.toClient.some(m => m.id === 5), false, 'the turn stays open while agy replies');
  denied.proxy.fromAgent(permissionRequest(33, 'run_command'));
  denied.proxy.fromClient(reply(33, 'deny'));
  denied.toAgent.length = 0;
  denied.proxy.fromAgent(line({ id: followUp.id, result: { stopReason: 'end_turn' } }));
  assert.deepEqual(denied.toAgent, [], 'a denial during the follow-up does not start another one');
  assert.deepEqual(denied.toClient.at(-1), { jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } });
  assert.equal(denied.toClient.some(m => m.id === followUp.id), false);

  const failedFollowUp = harness();
  openSession(failedFollowUp);
  failedFollowUp.proxy.fromClient(prompt(6));
  failedFollowUp.proxy.fromAgent(permissionRequest(31, 'run_command'));
  failedFollowUp.proxy.fromClient(reply(31, 'deny'));
  failedFollowUp.proxy.fromAgent(line({ id: 6, result: { stopReason: 'end_turn' } }));
  failedFollowUp.proxy.fromAgent(line({ id: failedFollowUp.toAgent.at(-1).id, error: { code: -32000, message: 'busy' } }));
  assert.deepEqual(failedFollowUp.toClient.at(-1), { jsonrpc: '2.0', id: 6, result: { stopReason: 'end_turn' } }, 'falls back to the original reply');

  for (const [name, steps] of [
    ['allowed', h => h.proxy.fromClient(reply(32, 'allow'))],
    ['cancelled by the client', h => h.proxy.fromClient(line({ id: 32, result: { outcome: { outcome: 'cancelled' } } }))],
    ['denied, then the turn was stopped', h => {
      h.proxy.fromClient(reply(32, 'deny'));
      h.proxy.fromClient(line({ method: 'session/cancel', params: { sessionId: 's1' } }));
    }],
    ['denied, then agy already replied with text', h => {
      h.proxy.fromClient(reply(32, 'deny'));
      h.proxy.fromAgent(line({
        method: 'session/update',
        params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Push was denied.' } } },
      }));
    }],
  ]) {
    const h = harness();
    openSession(h);
    h.proxy.fromClient(prompt(7));
    h.proxy.fromAgent(permissionRequest(32, 'run_command'));
    steps(h);
    h.toAgent.length = 0;
    h.proxy.fromAgent(line({ id: 7, result: { stopReason: 'end_turn' } }));
    assert.deepEqual(h.toAgent, [], `${name}: no follow-up prompt`);
    assert.equal(h.toClient.at(-1).id, 7, `${name}: the turn ends as usual`);
  }

  const whitespaceOnly = harness();
  openSession(whitespaceOnly);
  whitespaceOnly.proxy.fromClient(prompt(8));
  whitespaceOnly.proxy.fromAgent(permissionRequest(34, 'run_command'));
  whitespaceOnly.proxy.fromClient(reply(34, 'deny'));
  whitespaceOnly.proxy.fromAgent(line({
    method: 'session/update',
    params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '   \n' } } },
  }));
  whitespaceOnly.proxy.fromAgent(line({
    method: 'session/update',
    params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } } },
  }));
  whitespaceOnly.toAgent.length = 0;
  whitespaceOnly.proxy.fromAgent(line({ id: 8, result: { stopReason: 'end_turn' } }));
  assert.equal(whitespaceOnly.toAgent.length, 1, 'whitespace or thought updates after denial still trigger follow-up');
  assert.equal(whitespaceOnly.toAgent[0].method, 'session/prompt');

  const steered = harness();
  openSession(steered);
  steered.proxy.fromClient(prompt(9));
  steered.proxy.fromAgent(permissionRequest(35, 'run_command'));
  steered.proxy.fromClient(reply(35, 'deny'));
  steered.proxy.fromAgent(line({ id: 9, result: { stopReason: 'end_turn' } }));
  const steeredFollowUp = steered.toAgent.at(-1);
  steered.toAgent.length = 0;
  steered.proxy.fromAgent(permissionRequest(36, 'run_command'));
  steered.proxy.fromClient(reply(36, 'deny'));
  steered.proxy.fromClient(line({ method: 'session/cancel', params: { sessionId: 's1' } }));
  steered.proxy.fromClient(prompt(10));
  assert.deepEqual(
    steered.toAgent.map(m => m.method ?? `reply:${m.id}`),
    ['reply:36', 'session/cancel'],
    'permission replies and cancel pass through during follow-up while a new prompt waits',
  );
  steered.toAgent.length = 0;
  steered.proxy.fromAgent(line({ id: steeredFollowUp.id, result: { stopReason: 'cancelled' } }));
  assert.deepEqual(steered.toClient.at(-1), { jsonrpc: '2.0', id: 9, result: { stopReason: 'cancelled' } });
  assert.deepEqual(steered.toAgent.map(m => ({ id: m.id, method: m.method })), [{ id: 10, method: 'session/prompt' }]);
});

test('AgyAcpProxy captures session/new system prompt instructions for later forks and resumes without a turn-1 resume', () => {
  const forked = [];
  const h = forkHarness(source => { forked.push(source); return 'fork-copy-1'; });
  h.proxy.fromClient(line({
    id: 1,
    method: 'session/new',
    params: {
      cwd: '/work',
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: 'Direct session/new instructions.' } } },
    },
  }));
  h.proxy.fromAgent(line({ id: 1, result: { sessionId: 'direct-1' } }));
  assert.equal(h.store.get('direct-1'), 'Direct session/new instructions.');

  h.toAgent.length = 0;
  h.proxy.fromClient(line({
    id: 2,
    method: 'session/prompt',
    params: { sessionId: 'direct-1', prompt: [{ type: 'text', text: 'hello' }] },
  }));
  assert.deepEqual(h.toAgent.map(m => m.method), ['session/prompt'], 'direct session/new instructions need no turn-1 resume');

  h.toAgent.length = 0;
  h.proxy.fromClient(line({
    id: 3,
    method: 'session/fork',
    params: { sessionId: 'direct-1', cwd: '/work', mcpServers: [] },
  }));
  assert.deepEqual(forked, ['direct-1']);
  assert.equal(h.store.get('fork-copy-1'), 'Direct session/new instructions.');
  assert.deepEqual(h.toAgent[0].params._meta, {
    antigravity: { systemPrompt: { append: 'Direct session/new instructions.' } },
  });

  const failedNew = harness();
  failedNew.proxy.fromClient(line({
    id: 4,
    method: 'session/new',
    params: {
      cwd: '/work',
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: 'Should not persist.' } } },
    },
  }));
  failedNew.proxy.fromAgent(line({ id: 4, error: { code: -32000, message: 'failed' } }));
  assert.equal(failedNew.store.get('direct-1'), undefined);
});

test('native session/fork captures explicit _meta instructions and carries stored or staged launch instructions', () => {
  const store = createInstructionStore(undefined);
  store.set('src-stored', 'Stored source rules.');
  const toAgent = [];
  const toClient = [];
  const proxy = new AgyAcpProxy({
    toAgent: raw => toAgent.push(JSON.parse(raw)),
    toClient: raw => toClient.push(JSON.parse(raw)),
    store,
    launchInstructions: 'Fresh fork launch rules.',
    fork: () => { throw new Error('proxy fork should not run when agy advertises native fork'); },
  });

  proxy.fromClient(line({ id: 1, method: 'initialize', params: { protocolVersion: 1 } }));
  proxy.fromAgent(line({ id: 1, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } } }));
  toAgent.length = 0;

  // 1. Staged launchInstructions injects _meta on native session/fork without mutating source store.
  proxy.fromClient(line({ id: 2, method: 'session/fork', params: { sessionId: 'src-stored', cwd: '/work', mcpServers: [] } }));
  assert.deepEqual(toAgent[0].params._meta, { antigravity: { systemPrompt: { append: 'Fresh fork launch rules.' } } });
  proxy.fromAgent(line({ id: 2, result: { sessionId: 'native-fork-fresh' } }));
  assert.equal(store.get('native-fork-fresh'), 'Fresh fork launch rules.');
  assert.equal(store.get('src-stored'), 'Stored source rules.');

  // 2. Without staged launchInstructions or explicit _meta, native session/fork carries source store instructions.
  toAgent.length = 0;
  proxy.fromClient(line({ id: 3, method: 'session/fork', params: { sessionId: 'src-stored', cwd: '/work', mcpServers: [] } }));
  assert.deepEqual(toAgent[0].params._meta, { antigravity: { systemPrompt: { append: 'Stored source rules.' } } });
  proxy.fromAgent(line({ id: 3, result: { sessionId: 'native-fork-inherited' } }));
  assert.equal(store.get('native-fork-inherited'), 'Stored source rules.');

  // 3. Explicit _meta on native session/fork passes through unchanged and persists under the forked session id.
  toAgent.length = 0;
  proxy.fromClient(line({
    id: 4,
    method: 'session/fork',
    params: {
      sessionId: 'src-stored',
      cwd: '/work',
      mcpServers: [],
      _meta: { antigravity: { systemPrompt: { append: 'Explicit fork rules.' } } },
    },
  }));
  assert.deepEqual(toAgent[0].params._meta, { antigravity: { systemPrompt: { append: 'Explicit fork rules.' } } });
  proxy.fromAgent(line({ id: 4, result: { sessionId: 'native-fork-explicit' } }));
  assert.equal(store.get('native-fork-explicit'), 'Explicit fork rules.');
});

test('real host bridge sends instructions on session/new without a turn-1 resume when agy advertises systemPrompt append', { skip: process.platform === 'win32' }, async t => {
  const recorder = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const fixture = setupFakeAgy(t, recorder);
  const recordFile = join(fixture.root, 'recorded.jsonl');
  const env = { ...fixture.env, RECORD_FILE: recordFile, AGY_TEST_SYSTEM_PROMPT_CAPABILITY: '1' };

  await withHost(env, async ({ call, waitFor }) => {
    const base = sessionParams(fixture.root, 'thr-direct-sysprompt');
    const started = await call('thread/start', {
      ...base,
      options: {
        ...base.options,
        instructions: 'Always follow direct system prompt rules.',
      },
    });
    const sessionId = started.result?.providerThreadId;
    assert.ok(sessionId);
    const turned = await call('turn/start', {
      ...base,
      providerThreadId: sessionId,
      clientRequestId: 'creq_23456789ad',
      input: [{ type: 'text', text: 'hello direct' }],
      options: { ...base.options },
    });
    assert.ok(turned.result, JSON.stringify(turned));
    await waitFor(m => m.method === 'thread/delta' && m.params.deltas.some(d => d.kind === 'turn.boundary' && d.status === 'completed'));
  });

  const recorded = readFileSync(recordFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(
    recorded.map(m => m.method),
    ['initialize', 'session/new', 'session/prompt'],
    'turn 1 must not trigger a synthetic session/resume when session/new already received _meta.antigravity.systemPrompt.append',
  );
  assert.match(recorded[1].params._meta?.antigravity?.systemPrompt?.append ?? '', /Always follow direct system prompt rules\./);
  assert.deepEqual(recorded[2].params.prompt, [{ type: 'text', text: 'hello direct' }]);
  const persistedFile = join(fixture.stateDir, 'acp-proxy', 'instructions', '9a6a33d2-0afa-4caa-9e67-30de71f632d5.json');
  assert.match(readFileSync(persistedFile, 'utf8'), /Always follow direct system prompt rules\./);
});

test('runAgyAcpProxy preserves Unicode line and paragraph separators (U+2028, U+2029) across stdio in both directions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-proxy-unicode-'));
  const agentFile = join(dir, 'unicode-agent.mjs');
  const receivedFile = join(dir, 'received.jsonl');
  writeFileSync(agentFile, [
    'import { appendFileSync } from "node:fs";',
    'import { StringDecoder } from "node:string_decoder";',
    'const dec = new StringDecoder("utf8");',
    'let buf = "";',
    'const send = obj => process.stdout.write(JSON.stringify(obj) + "\\n");',
    'process.stdin.on("data", chunk => {',
    '  buf += dec.write(chunk);',
    '  let i;',
    '  while ((i = buf.indexOf("\\n")) !== -1) {',
    '    const raw = buf.slice(0, i).replace(/\\r$/, "");',
    '    buf = buf.slice(i + 1);',
    '    if (!raw) continue;',
    '    appendFileSync(process.env.RECORD_FILE, raw + "\\n");',
    '    const m = JSON.parse(raw);',
    '    if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });',
    '    else if (m.method === "session/new") send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "u1" } });',
    '    else if (m.method === "session/prompt") {',
    '      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "u1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply\\u2028mid\\u2029end" } } } });',
    '      send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });',
    '    }',
    '  }',
    '});',
  ].join('\n'));
  const host = fileURLToPath(new URL('../host.ts', import.meta.url));
  const child = spawn(process.execPath, [host, AGY_ACP_PROXY_FLAG, process.execPath, agentFile], {
    env: { ...process.env, RECORD_FILE: receivedFile, [AGY_ACP_PROXY_STATE_DIR_ENV]: join(dir, 'state') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  try {
    const replies = new Map();
    const updates = [];
    let stdoutBuf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdoutBuf += chunk;
      let i;
      while ((i = stdoutBuf.indexOf('\n')) !== -1) {
        const raw = stdoutBuf.slice(0, i).replace(/\r$/, '');
        stdoutBuf = stdoutBuf.slice(i + 1);
        if (!raw) continue;
        const msg = JSON.parse(raw);
        if (msg.method === 'session/update') updates.push(msg);
        else if (msg.id !== undefined) replies.get(msg.id)?.(msg);
      }
    });
    const call = (id, method, params) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for response to ${method} (${id})`)), 5000);
      replies.set(id, msg => { clearTimeout(timer); resolve(msg); });
      child.stdin.write(line({ id, method, params }) + '\n');
    });
    await call(1, 'initialize', { protocolVersion: 1 });
    await call(2, 'session/new', { cwd: dir, mcpServers: [] });
    const text = 'line1\u2028line2\u2029line3';
    const promptReply = await call(3, 'session/prompt', { sessionId: 'u1', prompt: [{ type: 'text', text }] });
    assert.equal(promptReply.result.stopReason, 'end_turn');
    assert.equal(updates.length, 1);
    assert.equal(updates[0].params.update.content.text, 'reply\u2028mid\u2029end');
    const received = readFileSync(receivedFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(received[2].params.prompt[0].text, text);
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [label, wrapper] of [
  ['object arguments with oversized image preview', 'object'],
  ['JSON-encoded inner arguments', 'encoded_inner'],
  ['JSON-encoded outer Arguments', 'encoded_outer'],
  ['omitted inner arguments', 'omitted'],
]) {
  test(`real bb-bridge --mcp-stdio discovers and displays deferred BB tools (${label})`, { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
    const agent = fileURLToPath(new URL('./fake-acp-deferred-tool.mjs', import.meta.url));
    const { root, env } = setupFakeAgy(t, agent);
    const dataDir = join(root, 'bridge-data');

    await withHost({ ...env, BB_TEST_DATA_DIR: dataDir, FAKE_AGY_DEFERRED_WRAPPER: wrapper }, async ({ call, reply, messages, waitFor }) => {
      const base = sessionParams(root, `thr_deferred_${wrapper}`);
      const started = await call('thread/start', {
        ...base,
        dynamicTools: [
          { name: 'visible_tool', description: 'Always listed tool.', inputSchema: { type: 'object', properties: {} }, alwaysListed: true },
          {
            name: 'weather_probe',
            description: 'Read synthetic weather for a city.',
            inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
        options: { ...base.options, envVars: { BB_THREAD_ID: base.threadId }, instructions: 'Report weather.' },
      });
      const sessionId = started.result?.providerThreadId;
      assert.ok(sessionId);

      const from = messages.length;
      const turn = await call('turn/start', {
        ...base,
        providerThreadId: sessionId,
        clientRequestId: 'creq_23456789de',
        input: [{ type: 'text', text: 'Check weather' }],
        options: { ...base.options, envVars: { BB_THREAD_ID: base.threadId } },
      });
      assert.ok(turn.result, JSON.stringify(turn));

      const toolCallReq = await waitFor(m => messages.indexOf(m) >= from && m.method === 'item/tool/call');
      assert.equal(toolCallReq.params.tool, 'weather_probe');
      const expectedArgs = wrapper === 'omitted'
        ? {}
        : wrapper === 'object'
          ? { city: 'Sample City', details: ['Preview data:image/png;base64,c3ludGhldGlj', 'x'.repeat(70 * 1024)] }
          : { city: 'Sample City' };
      assert.deepEqual(
        toolCallReq.params.arguments,
        expectedArgs,
        'invoked BB tool must receive the full unscrubbed, untruncated original arguments',
      );
      reply(toolCallReq.id, { success: true, contentItems: [{ type: 'inputText', text: 'Sunny 22C' }] });

      await waitFor(m => messages.indexOf(m) >= from && m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
      const deltas = messages.slice(from)
        .filter(m => m.method === 'thread/delta')
        .flatMap(m => m.params?.deltas ?? []);

      const searchDelta = deltas.find(d => d.kind === 'item.close' && d.item?.tool === 'bb_search_tools');
      assert.equal(searchDelta?.item?.server, 'bb');
      assert.equal(searchDelta?.presentation?.icon?.glyph, 'Search');
      assert.equal(searchDelta?.presentation?.label?.completed, 'Searched bb tools');

      const weatherDeltas = deltas.filter(d => (d.kind === 'item.open' || d.kind === 'item.close') && d.item?.tool === 'weather_probe');
      assert.ok(weatherDeltas.length >= 2, JSON.stringify(deltas));
      for (const delta of weatherDeltas) {
        assert.equal(delta.item.server, 'bb');
        assert.equal(delta.presentation?.label?.completed, 'Ran weather_probe');
        if (wrapper === 'object') {
          assert.equal(JSON.stringify(delta.item.args).includes('data:image/'), false, 'timeline must scrub inline image data URLs');
          assert.match(delta.item.args.truncated.slice(0, 200), /Sample City.*Preview \[image\]/s);
          const [preview, marker] = delta.item.args.truncated.split('\n…[');
          assert.equal(preview.length, 64 * 1024);
          assert.match(marker, /^[\d,]+ more characters truncated\]$/);
        } else {
          assert.deepEqual(delta.item.args, expectedArgs);
        }
      }
      const replyText = deltas
        .filter(d => d.kind === 'item.textDelta' && d.channel === 'agentMessage')
        .map(d => d.text)
        .join('');
      assert.equal(replyText, 'Sunny 22C');
    });
  });
}

function sizedDynamicTool(name, targetUtf8Bytes, { alwaysListed = false, prefix = '' } = {}) {
  const inputSchema = { type: 'object', properties: {} };
  const baseBytes = Buffer.byteLength(JSON.stringify({ name, description: prefix, inputSchema }), 'utf8');
  const pad = targetUtf8Bytes - baseBytes;
  assert.ok(pad >= 0, `targetUtf8Bytes ${targetUtf8Bytes} too small for ${name} (base ${baseBytes})`);
  const tool = { name, description: prefix + 'x'.repeat(pad), inputSchema };
  if (alwaysListed) tool.alwaysListed = true;
  assert.equal(
    Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }), 'utf8'),
    targetUtf8Bytes,
  );
  return tool;
}

async function queryBridgeToolsList(bridgeServer) {
  const env = { ...process.env };
  for (const entry of bridgeServer.env ?? []) env[entry.name] = entry.value;
  const mcp = spawn(bridgeServer.command, bridgeServer.args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let nextId = 0;
  const pending = new Map();
  let stderr = '';
  mcp.stderr.setEncoding('utf8');
  mcp.stderr.on('data', chunk => { stderr += chunk; });
  createInterface({ input: mcp.stdout }).on('line', raw => {
    if (!raw.trim()) return;
    const msg = JSON.parse(raw);
    const waiter = pending.get(msg.id);
    if (!waiter) return;
    pending.delete(msg.id);
    if (msg.error) waiter.reject(new Error(JSON.stringify(msg.error)));
    else waiter.resolve(msg.result);
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for MCP ${method}. stderr: ${stderr}`)), 10_000);
    pending.set(id, {
      resolve: value => { clearTimeout(timer); resolve(value); },
      reject: error => { clearTimeout(timer); reject(error); },
    });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const closed = new Promise(resolve => mcp.once('close', resolve));
  try {
    await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'parity-test', version: '1' },
    });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const listed = await request('tools/list', {});
    return listed.tools.map(t => t.name);
  } finally {
    mcp.stdin.end();
    const killTimer = setTimeout(() => mcp.kill(), 3000);
    await closed;
    clearTimeout(killTimer);
  }
}

test('createSessionInstructionsCoordinator respects deferBridgeTools single-owner toggle', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-defer-toggle-'));
  const dynamicTools = [
    { name: 'thread_history_search', description: 'Search past turns.', inputSchema: { type: 'object', properties: {} } },
  ];
  const makeResume = threadId => ({
    id: 1,
    method: 'thread/resume',
    params: {
      threadId,
      providerThreadId: 'sess-1',
      dynamicTools,
      options: { instructions: 'Base rules.' },
    },
  });
  try {
    const disabled = createSessionInstructionsCoordinator({ deferBridgeTools: false });
    disabled.handleInboundRequest(makeResume('thr_disabled'), dir);
    const disabledPending = JSON.parse(readFileSync(join(dir, 'pending', 'thr_disabled.json'), 'utf8'));
    assert.equal(disabledPending.instructions, 'Base rules.');

    const enabled = createSessionInstructionsCoordinator({ deferBridgeTools: true });
    enabled.handleInboundRequest(makeResume('thr_enabled'), dir);
    const enabledPending = JSON.parse(readFileSync(join(dir, 'pending', 'thr_enabled.json'), 'utf8'));
    assert.match(enabledPending.instructions, /bb_search_tools/);
    assert.match(enabledPending.instructions, /bb tools available through bb_call_tool: thread_history_search/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('proxy deferred-tool 16 KB budget cutoff matches real SDK thread/start, resume, auth reload, and live bb-bridge tools/list', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const agent = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const { root, env } = setupFakeAgy(t, agent);
  const dataDir = join(root, 'bridge-data');
  const recordFile = join(root, 'record.jsonl');
  const readRecorded = () => readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));

  // Total direct budget is 16,000 UTF-8 bytes:
  //   always_a (8,000) + always_b (7,800) = 15,800 -> 200 bytes left.
  //   always_overflow_plus_one (201 UTF-8 bytes with multi-byte chars, <200 UTF-16 code units) -> deferred.
  //   always_exact_fit (200 UTF-8 bytes with multi-byte chars) -> admitted (greedy skip-and-continue, exact 16,000).
  //   always_after_full (100 bytes) -> deferred (0 bytes left).
  //   deferred_regular (100 bytes, alwaysListed omitted) -> deferred.
  const cutoffTools = [
    sizedDynamicTool('always_a', 8_000, { alwaysListed: true }),
    sizedDynamicTool('always_b', 7_800, { alwaysListed: true }),
    sizedDynamicTool('always_overflow_plus_one', 201, { alwaysListed: true, prefix: '€é😀 ' }),
    sizedDynamicTool('always_exact_fit', 200, { alwaysListed: true, prefix: '€é😀 ' }),
    sizedDynamicTool('always_after_full', 100, { alwaysListed: true }),
    sizedDynamicTool('deferred_regular', 100, { alwaysListed: false }),
  ];

  await withHost({ ...env, BB_TEST_DATA_DIR: dataDir, RECORD_FILE: recordFile }, async ({ call, messages, waitFor }) => {
    const startBase = sessionParams(root, 'thr_cutoff_start');
    const started = await call('thread/start', {
      ...startBase,
      dynamicTools: cutoffTools,
      options: { ...startBase.options, envVars: { BB_THREAD_ID: 'thr_cutoff_start' }, instructions: 'Cutoff rules.' },
    });
    const startSessionId = started.result?.providerThreadId;
    assert.ok(startSessionId);

    const turnFrom = messages.length;
    assert.ok((await call('turn/start', {
      ...startBase,
      providerThreadId: startSessionId,
      clientRequestId: 'creq_23456789ca',
      input: [{ type: 'text', text: 'turn 1' }],
      options: { ...startBase.options, envVars: { BB_THREAD_ID: 'thr_cutoff_start' } },
    })).result);
    await waitFor(m => messages.indexOf(m) >= turnFrom && m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));

    const recordedAfterStart = readRecorded();
    const sessionNew = recordedAfterStart.find(m => m.method === 'session/new');
    const bridgeServer = sessionNew?.params?.mcpServers?.find(s => s.name === 'bb-bridge');
    assert.ok(bridgeServer, 'session/new must attach bb-bridge MCP server');

    // 1. Live bb-bridge --mcp-stdio tools/list must match the exact 16,000-byte cutoff partition.
    const liveListed = await queryBridgeToolsList(bridgeServer);
    assert.deepEqual(liveListed, [
      'always_a',
      'always_b',
      'always_exact_fit',
      'bb_search_tools',
      'bb_call_tool',
    ]);

    const sdkStartPrompt = recordedAfterStart
      .find(m => m.method === 'session/resume' && m.params?.sessionId === startSessionId)
      ?.params?._meta?.antigravity?.systemPrompt?.append;
    assert.ok(sdkStartPrompt, 'SDK thread/start must emit deferred-tool instructions');
    const deferredLine = /bb tools available through bb_call_tool: (.+)$/m.exec(sdkStartPrompt);
    assert.ok(deferredLine, sdkStartPrompt);
    const deferredNames = deferredLine[1].split(', ');
    assert.deepEqual(deferredNames, ['always_overflow_plus_one', 'always_after_full', 'deferred_regular']);

    // Exact complement parity between live tools/list and deferred-tool prompt list.
    const directTools = liveListed.filter(name => name !== 'bb_search_tools' && name !== 'bb_call_tool');
    assert.equal(directTools.some(name => deferredNames.includes(name)), false);
    assert.deepEqual([...directTools, ...deferredNames].sort(), cutoffTools.map(t => t.name).sort());

    // 2. Auth-reload turn/start (omitting dynamicTools) must match SDK thread/start byte-for-byte.
    const reloadFrom = messages.length;
    assert.ok((await call('turn/start', {
      ...startBase,
      providerThreadId: startSessionId,
      clientRequestId: 'creq_23456789cb',
      input: [{ type: 'text', text: 'turn 2 after auth reload' }],
      options: {
        ...startBase.options,
        envVars: { BB_THREAD_ID: 'thr_cutoff_start', BB_ANTIGRAVITY_AUTH_EPOCH: '1-cutoff01' },
        instructions: 'Cutoff rules.',
      },
    })).result);
    await waitFor(m => messages.indexOf(m) >= reloadFrom && m.method === 'thread/delta' && m.params?.deltas?.some(d => d.kind === 'turn.boundary'));
    const reloadedPrompt = readRecorded()
      .filter(m => (m.method === 'session/load' || m.method === 'session/resume') && m.params?.sessionId === startSessionId)
      .at(-1)?.params?._meta?.antigravity?.systemPrompt?.append;
    assert.strictEqual(
      reloadedPrompt,
      sdkStartPrompt,
      'auth-reload turn/start instructions must match SDK thread/start byte-for-byte at the 16 KB cutoff',
    );
    await call('thread/stop', { threadId: 'thr_cutoff_start', intent: 'release' });

    // 3. Proxy thread/resume with the same cutoff catalog must match SDK thread/start byte-for-byte.
    const resumeBase = sessionParams(root, 'thr_cutoff_resume');
    const resumed = await call('thread/resume', {
      ...resumeBase,
      providerThreadId: 'cutoff-resume-session',
      dynamicTools: cutoffTools,
      options: { ...resumeBase.options, envVars: { BB_THREAD_ID: 'thr_cutoff_resume' }, instructions: 'Cutoff rules.' },
    });
    assert.equal(resumed.result?.providerThreadId, 'cutoff-resume-session');
    const resumedPrompt = readRecorded()
      .find(m => (m.method === 'session/load' || m.method === 'session/resume') && m.params?.sessionId === 'cutoff-resume-session')
      ?.params?._meta?.antigravity?.systemPrompt?.append;
    assert.strictEqual(
      resumedPrompt,
      sdkStartPrompt,
      'thread/resume instructions must match SDK thread/start byte-for-byte at the 16 KB cutoff',
    );
  });
});

test('real host bridge updates persisted agy conversation workspace metadata before session/resume in a new directory', { skip: process.platform === 'win32' }, async t => {
  const { root, env } = setupFakeAgy(t, fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url)));
  const worktreeA = join(root, 'repo-wt-old');
  const checkoutB = join(root, 'repo-main');
  const threadStorage = join(root, 'thread-storage');
  const sessionId = 'b5449c75-3010-4df4-b6be-2a3efaf34115';
  const conversationsDir = join(env.HOME, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(worktreeA, { recursive: true });
  mkdirSync(checkoutB, { recursive: true });
  mkdirSync(threadStorage, { recursive: true });
  mkdirSync(conversationsDir, { recursive: true });

  const encodeVarint = value => {
    const out = [];
    let v = value;
    do {
      let byte = v & 0x7f;
      v = Math.floor(v / 128);
      if (v > 0) byte |= 0x80;
      out.push(byte);
    } while (v > 0);
    return Buffer.from(out);
  };
  const lenField = (fieldNumber, payload) => {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
    return Buffer.concat([encodeVarint((fieldNumber << 3) | 2), encodeVarint(buf.length), buf]);
  };

  const oldUri = pathToFileURL(worktreeA).href;
  const newUri = pathToFileURL(checkoutB).href;
  const extraUri = pathToFileURL(threadStorage).href;
  const oldWorkspaceMsg = Buffer.concat([
    lenField(1, oldUri),
    lenField(2, oldUri),
    lenField(4, 'feat/old-worktree-branch'),
  ]);
  const extraWorkspaceMsg = lenField(1, extraUri);
  const initialBlob = Buffer.concat([
    lenField(1, oldWorkspaceMsg),
    lenField(1, extraWorkspaceMsg),
    lenField(6, sessionId),
    lenField(7, oldUri),
    lenField(7, extraUri),
    lenField(18, 'default-cli-project'),
  ]);

  const dbPath = join(conversationsDir, `${sessionId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE trajectory_metadata_blob (id text DEFAULT "main", data blob, PRIMARY KEY (id))');
  db.prepare('INSERT INTO trajectory_metadata_blob (id, data) VALUES (?, ?)').run('main', initialBlob);
  db.close();

  // Delete the old worktree before resuming in checkoutB (matching update_environment_directory + git worktree remove).
  rmSync(worktreeA, { recursive: true, force: true });

  await withHost(env, async ({ call }) => {
    const base = sessionParams(checkoutB, 'thr-cwd-move');
    const resumed = await call('thread/resume', {
      ...base,
      cwd: checkoutB,
      providerThreadId: sessionId,
    });
    assert.equal(resumed.result?.providerThreadId, sessionId, JSON.stringify(resumed));
  });

  const checkDb = new DatabaseSync(dbPath);
  try {
    const updated = Buffer.from(checkDb.prepare('SELECT data FROM trajectory_metadata_blob WHERE id = ?').get('main').data);
    assert.equal(updated.includes(Buffer.from(newUri, 'utf8')), true, 'trajectory_metadata_blob must contain the resumed checkoutB URI');
    assert.equal(updated.includes(Buffer.from(oldUri, 'utf8')), false, 'stale deleted worktreeA URI must be removed');
    assert.equal(updated.includes(Buffer.from('feat/old-worktree-branch', 'utf8')), false, 'stale old branch metadata must be cleared');
    assert.equal(updated.includes(Buffer.from(extraUri, 'utf8')), true, 'additional workspace (thread-storage) must be preserved');
    assert.equal(updated.includes(Buffer.from('default-cli-project', 'utf8')), true, 'unrelated protobuf fields must be preserved');
  } finally {
    checkDb.close();
  }
});

test('proxy syncs conversation workspace before forwarding session/resume, session/load, and fallback session/fork and degrades on errors', () => {
  const events = [];
  const logs = [];
  let lastInternalId;
  const store = createInstructionStore(undefined);
  const proxy = new AgyAcpProxy({
    toAgent: raw => {
      const msg = JSON.parse(raw);
      if (typeof msg.id === 'string') lastInternalId = msg.id;
      events.push(`toAgent:${msg.method}:${msg.params?.sessionId}:${msg.params?.cwd}`);
    },
    toClient: () => {},
    store,
    fork: () => 'forked-session-id',
    syncWorkspace: (sessionId, cwd) => {
      events.push(`sync:${sessionId}:${cwd}`);
      if (sessionId === 'throw-id') throw new Error('sqlite busy');
    },
    log: msg => logs.push(msg),
  });

  proxy.fromClient(line({ id: 1, method: 'session/resume', params: { sessionId: 'sess-1', cwd: '/new/a', mcpServers: [] } }));
  proxy.fromClient(line({ id: 2, method: 'session/load', params: { sessionId: 'sess-2', cwd: '/new/b', mcpServers: [] } }));
  proxy.fromClient(line({ id: 3, method: 'session/fork', params: { sessionId: 'sess-1', cwd: '/new/c', mcpServers: [] } }));
  assert.ok(lastInternalId, 'fallback session/fork must emit internal session/resume');
  proxy.fromAgent(line({ id: lastInternalId, result: {} }));
  proxy.fromClient(line({ id: 4, method: 'session/resume', params: { sessionId: 'throw-id', cwd: '/new/d', mcpServers: [] } }));

  assert.deepEqual(events, [
    'sync:sess-1:/new/a',
    'toAgent:session/resume:sess-1:/new/a',
    'sync:sess-2:/new/b',
    'toAgent:session/load:sess-2:/new/b',
    'sync:forked-session-id:/new/c',
    'toAgent:session/resume:forked-session-id:/new/c',
    'sync:throw-id:/new/d',
    'toAgent:session/resume:throw-id:/new/d',
  ]);
  assert.ok(logs.some(entry => entry.includes('sqlite busy')));
});

test('proxy ephemeral discovery advertises session/delete, closes before deleting, rejects wrong ids, disqualifies on active methods, and falls back on close', () => {
  // 1. Happy path: advertise delete, session/new, session/set_config_option, session/delete -> session/close -> delete callback -> {}.
  {
    const events = [];
    const toClient = [];
    let closeId;
    const proxy = new AgyAcpProxy({
      toAgent: raw => {
        const msg = JSON.parse(raw);
        if (msg.method === 'session/close') closeId = msg.id;
        events.push(`toAgent:${msg.method}:${msg.params?.sessionId ?? ''}`);
      },
      toClient: raw => toClient.push(JSON.parse(raw)),
      store: createInstructionStore(undefined),
      fork: () => 'unused-fork',
      deleteEphemeralSession: sessionId => {
        events.push(`delete:${sessionId}`);
        return true;
      },
    });

    proxy.fromClient(line({ id: 1, method: 'initialize', params: {} }));
    proxy.fromAgent(line({ id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
    assert.deepEqual(toClient.at(-1)?.result?.agentCapabilities?.sessionCapabilities, { fork: {}, delete: {} });

    proxy.fromClient(line({ id: 2, method: 'session/new', params: { cwd: '/w', mcpServers: [] } }));
    proxy.fromAgent(line({ id: 2, result: { sessionId: 'disc-1' } }));

    // Model-probe config change keeps session eligible for deletion.
    proxy.fromClient(line({ id: 3, method: 'session/set_config_option', params: { sessionId: 'disc-1', configId: 'model', value: 'm2' } }));
    proxy.fromAgent(line({ id: 3, result: {} }));

    // Wrong session id and missing session id are rejected without deleting.
    proxy.fromClient(line({ id: 4, method: 'session/delete', params: { sessionId: 'other-session' } }));
    assert.equal(toClient.at(-1)?.id, 4);
    assert.equal(toClient.at(-1)?.error?.code, -32602);
    proxy.fromClient(line({ id: 5, method: 'session/delete', params: {} }));
    assert.equal(toClient.at(-1)?.id, 5);
    assert.equal(toClient.at(-1)?.error?.code, -32602);

    // Matching session/delete closes first, deletes in callback, then replies {}.
    proxy.fromClient(line({ id: 6, method: 'session/delete', params: { sessionId: 'disc-1' } }));
    assert.ok(closeId, 'session/delete must send internal session/close before deleting');
    assert.equal(events.includes('delete:disc-1'), false, 'must wait for session/close reply before deleting');
    proxy.fromAgent(line({ id: closeId, result: {} }));
    assert.deepEqual(toClient.at(-1), { jsonrpc: '2.0', id: 6, result: {} });
    assert.deepEqual(events.slice(-2), ['toAgent:session/close:disc-1', 'delete:disc-1']);

    // Repeat session/delete and fallback cleanup are idempotent no-ops.
    proxy.fromClient(line({ id: 7, method: 'session/delete', params: { sessionId: 'disc-1' } }));
    assert.deepEqual(toClient.at(-1), { jsonrpc: '2.0', id: 7, result: {} });
    assert.equal(proxy.cleanupRemainingEphemeralSession(), false);
    assert.equal(events.filter(e => e.startsWith('delete:')).length, 1);
  }

  // 2. When deleteEphemeralSession returns false during session/delete (e.g. file busy), fallback retries on process close.
  {
    let attempts = 0;
    let closeId;
    const toClient = [];
    const proxy = new AgyAcpProxy({
      toAgent: raw => {
        const msg = JSON.parse(raw);
        if (msg.method === 'session/close') closeId = msg.id;
      },
      toClient: raw => toClient.push(JSON.parse(raw)),
      store: createInstructionStore(undefined),
      deleteEphemeralSession: () => {
        attempts += 1;
        return attempts >= 2;
      },
    });
    proxy.fromClient(line({ id: 1, method: 'session/new', params: { cwd: '/w', mcpServers: [] } }));
    proxy.fromAgent(line({ id: 1, result: { sessionId: 'disc-busy' } }));
    proxy.fromClient(line({ id: 2, method: 'session/delete', params: { sessionId: 'disc-busy' } }));
    proxy.fromAgent(line({ id: closeId, error: { code: -32601, message: 'unsupported' } }));
    assert.deepEqual(toClient.at(-1), { jsonrpc: '2.0', id: 2, result: {} });
    assert.equal(attempts, 1);
    assert.equal(proxy.cleanupRemainingEphemeralSession(), true, 'fallback cleanup retries after child exits');
    assert.equal(attempts, 2);
    assert.equal(proxy.cleanupRemainingEphemeralSession(), false, 'second fallback is a no-op');
  }

  // 3. Disqualification on active session methods (prompt/resume/load/fork) and second session/new.
  for (const activeMethod of ['session/prompt', 'session/resume', 'session/load', 'session/fork']) {
    const deleted = [];
    const toClient = [];
    const proxy = new AgyAcpProxy({
      toAgent: () => {},
      toClient: raw => toClient.push(JSON.parse(raw)),
      store: createInstructionStore(undefined),
      deleteEphemeralSession: id => { deleted.push(id); return true; },
    });
    proxy.fromClient(line({ id: 1, method: 'session/new', params: { cwd: '/w', mcpServers: [] } }));
    proxy.fromAgent(line({ id: 1, result: { sessionId: 'disc-active' } }));
    const params = activeMethod === 'session/prompt'
      ? { sessionId: 'disc-active', prompt: [{ type: 'text', text: 'hi' }] }
      : { sessionId: 'disc-active', cwd: '/w', mcpServers: [] };
    proxy.fromClient(line({ id: 2, method: activeMethod, params }));
    proxy.fromClient(line({ id: 3, method: 'session/delete', params: { sessionId: 'disc-active' } }));
    assert.equal(toClient.at(-1)?.error?.code, -32602, `${activeMethod} must disqualify session/delete`);
    assert.equal(proxy.cleanupRemainingEphemeralSession(), false, `${activeMethod} must disqualify fallback cleanup`);
    assert.deepEqual(deleted, []);
  }
  {
    const deleted = [];
    const toClient = [];
    const proxy = new AgyAcpProxy({
      toAgent: () => {},
      toClient: raw => toClient.push(JSON.parse(raw)),
      store: createInstructionStore(undefined),
      deleteEphemeralSession: id => { deleted.push(id); return true; },
    });
    proxy.fromClient(line({ id: 1, method: 'session/new', params: { cwd: '/w', mcpServers: [] } }));
    proxy.fromAgent(line({ id: 1, result: { sessionId: 'disc-first' } }));
    proxy.fromClient(line({ id: 2, method: 'session/new', params: { cwd: '/w', mcpServers: [] } }));
    proxy.fromAgent(line({ id: 2, result: { sessionId: 'disc-second' } }));
    proxy.fromClient(line({ id: 3, method: 'session/delete', params: { sessionId: 'disc-first' } }));
    assert.equal(toClient.at(-1)?.error?.code, -32602, 'second session/new must disqualify deletion');
    assert.equal(proxy.cleanupRemainingEphemeralSession(), false);
    assert.deepEqual(deleted, []);
  }

  // 4. Fallback cleanup when client closes without sending session/delete (e.g. older BB or timeout).
  {
    const deleted = [];
    const proxy = new AgyAcpProxy({
      toAgent: () => {},
      toClient: () => {},
      store: createInstructionStore(undefined),
      deleteEphemeralSession: id => { deleted.push(id); return true; },
    });
    proxy.fromClient(line({ id: 1, method: 'session/new', params: { cwd: '/w', mcpServers: [] } }));
    proxy.fromAgent(line({ id: 1, result: { sessionId: 'disc-fallback' } }));
    assert.equal(proxy.cleanupRemainingEphemeralSession(), true);
    assert.deepEqual(deleted, ['disc-fallback']);
    assert.equal(proxy.cleanupRemainingEphemeralSession(), false);
  }

  // 5. Ordinary (non-ephemeral) proxy never advertises session/delete and forwards session/delete untouched.
  {
    const toAgent = [];
    const toClient = [];
    const proxy = new AgyAcpProxy({
      toAgent: raw => toAgent.push(JSON.parse(raw)),
      toClient: raw => toClient.push(JSON.parse(raw)),
      store: createInstructionStore(undefined),
      fork: () => 'fork-id',
    });
    proxy.fromClient(line({ id: 1, method: 'initialize', params: {} }));
    proxy.fromAgent(line({ id: 1, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
    assert.equal(toClient.at(-1)?.result?.agentCapabilities?.sessionCapabilities?.delete, undefined);
    proxy.fromClient(line({ id: 2, method: 'session/delete', params: { sessionId: 'real-session' } }));
    assert.equal(toAgent.at(-1)?.method, 'session/delete');
    assert.equal(proxy.cleanupRemainingEphemeralSession(), false);
  }

  // 6. Native sessionCapabilities.delete from a future agy passes through without interception.
  {
    const toAgent = [];
    const toClient = [];
    const deleted = [];
    const proxy = new AgyAcpProxy({
      toAgent: raw => toAgent.push(JSON.parse(raw)),
      toClient: raw => toClient.push(JSON.parse(raw)),
      store: createInstructionStore(undefined),
      deleteEphemeralSession: id => { deleted.push(id); return true; },
    });
    proxy.fromClient(line({ id: 1, method: 'initialize', params: {} }));
    proxy.fromAgent(line({ id: 1, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { delete: {} } } } }));
    assert.deepEqual(toClient.at(-1)?.result?.agentCapabilities?.sessionCapabilities, { delete: {} });
    proxy.fromClient(line({ id: 2, method: 'session/new', params: { cwd: '/w', mcpServers: [] } }));
    proxy.fromAgent(line({ id: 2, result: { sessionId: 'native-del' } }));
    proxy.fromClient(line({ id: 3, method: 'session/delete', params: { sessionId: 'native-del' } }));
    assert.equal(toAgent.at(-1)?.method, 'session/delete', 'native session/delete must forward directly to agy');
    assert.deepEqual(deleted, []);
  }

  // 7. advertiseDelete helper preserves existing capabilities.
  const advertised = advertiseDelete({
    jsonrpc: '2.0',
    id: 1,
    result: { agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } } },
  });
  assert.deepEqual(advertised.result.agentCapabilities.sessionCapabilities, { fork: {}, delete: {} });
});

test('real host bridge model/list populates known reasoning ladders and cleans up ephemeral zero-step stubs without affecting real threads', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const agent = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const { root, env } = setupFakeAgy(t, agent);
  const recordFile = join(root, 'record.jsonl');
  const conversationsDir = join(env.HOME, '.gemini', 'antigravity-cli', 'conversations');
  const brainDir = join(env.HOME, '.gemini', 'antigravity-cli', 'brain');
  const readRecorded = () => readFileSync(recordFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
  const listDbs = () => {
    try {
      return readdirSync(conversationsDir).filter(name => name.endsWith('.db'));
    } catch {
      return [];
    }
  };
  const listBrains = () => {
    try {
      return readdirSync(brainDir);
    } catch {
      return [];
    }
  };

  let realSessionId;
  await withHost(
    { ...env, RECORD_FILE: recordFile, AGY_TEST_MODEL_DISCOVERY: '1' },
    async ({ call }) => {
      const modelListParams = {
        cwd: root,
        providerOptions: {
          acpDialect: 'antigravity-plus',
          acpLaunchSpec: { displayName: 'Fake agy', command: 'agy', args: ['acp', '--disable-telemetry'], env: {} },
        },
        envVars: {},
      };

      // 1. Initial model/list discovers every model with reasoningDiscovery: 'known' and deletes its 0-step stub DB + brain dir.
      const first = await call('model/list', modelListParams);
      assert.ok(Array.isArray(first.result?.models), JSON.stringify(first));
      const byId = new Map(first.result.models.map(m => [m.id, m]));
      assert.equal(byId.get('gemini-4-neon')?.reasoningDiscovery, 'known');
      assert.equal(byId.get('gemini-4-neon')?.defaultReasoningEffort, 'high');
      assert.deepEqual(
        byId.get('gemini-4-neon')?.supportedReasoningEfforts?.map(e => e.reasoningEffort),
        ['low', 'medium', 'high', 'xhigh'],
      );
      assert.equal(byId.get('claude-opus-5-5')?.reasoningDiscovery, 'known');
      assert.equal(byId.get('claude-opus-5-5')?.defaultReasoningEffort, 'medium');
      assert.deepEqual(
        byId.get('claude-opus-5-5')?.supportedReasoningEfforts?.map(e => e.reasoningEffort),
        ['low', 'medium', 'high'],
      );
      assert.equal(byId.get('gemini-pro-orchestrator-neon')?.reasoningDiscovery, 'known');
      assert.deepEqual(byId.get('gemini-pro-orchestrator-neon')?.supportedReasoningEfforts, []);
      assert.equal(byId.get('gpt-oss-120b-medium')?.reasoningDiscovery, 'known');
      assert.deepEqual(byId.get('gpt-oss-120b-medium')?.supportedReasoningEfforts, []);

      assert.deepEqual(listDbs(), [], 'ephemeral model/list stub .db must be removed before model/list returns');
      assert.deepEqual(listBrains(), [], 'empty ephemeral model/list brain/<id>/ dir must be removed');
      const recorded1 = readRecorded();
      assert.equal(recorded1.some(m => m.method === 'session/close'), true, 'proxy must close agy session before unlinking DB');
      assert.equal(recorded1.some(m => m.method === 'session/delete'), false, 'synthetic session/delete must not leak to agy');
      assert.equal(recorded1.some(m => m.method === 'session/set_config_option'), false);

      // 2. Querying model/list with selectedModel for a declared model skips session/set_config_option and still cleans its stub.
      const second = await call('model/list', { ...modelListParams, selectedModel: 'claude-opus-5-5' });
      assert.equal(
        second.result?.models?.find(m => m.id === 'claude-opus-5-5')?.reasoningDiscovery,
        'known',
      );
      assert.deepEqual(listDbs(), [], 'second model/list stub .db must also be removed');
      assert.deepEqual(listBrains(), [], 'second model/list brain/<id>/ must also be removed');
      assert.equal(
        readRecorded().some(m => m.method === 'session/set_config_option'),
        false,
        'declared model support must bypass session/set_config_option probing',
      );

      // 3. Control: a real thread/start keeps its conversation DB and brain dir intact across thread/stop and bridge exit.
      const started = await call('thread/start', sessionParams(root, 'thr_real_control'));
      realSessionId = started.result?.providerThreadId;
      assert.ok(realSessionId, JSON.stringify(started));
      await call('thread/stop', { threadId: 'thr_real_control', intent: 'release' });
      assert.deepEqual(listDbs(), [`${realSessionId}.db`], 'real thread DB must NEVER be deleted by discovery cleanup');
      assert.deepEqual(listBrains(), [realSessionId], 'real thread brain dir must NEVER be deleted');
    },
  );
  // Wait briefly after bridge shutdown so any detached proxy child exits before asserting the real thread DB survived.
  assert.deepEqual(listDbs(), [`${realSessionId}.db`], 'real thread DB must survive proxy child exit');
  assert.deepEqual(listBrains(), [realSessionId], 'real thread brain dir must survive proxy child exit');
});

test('runAgyAcpProxy cleans up an ephemeral discovery stub on child exit even without session/delete', async t => {
  const root = mkdtempSync(join(tmpdir(), 'agy-proxy-close-fallback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const host = fileURLToPath(new URL('../host.ts', import.meta.url));
  const agent = fileURLToPath(new URL('./fake-acp-recorder.mjs', import.meta.url));
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', host, AGY_ACP_PROXY_FLAG, AGY_ACP_PROXY_EPHEMERAL_DISCOVERY_FLAG, process.execPath, agent],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home, USERPROFILE: home, AGY_TEST_MODEL_DISCOVERY: '1' },
    },
  );
  const replies = [];
  const rl = createInterface({ input: child.stdout });
  rl.on('line', l => replies.push(JSON.parse(l)));
  const waitReply = id => new Promise((resolve, reject) => {
    const deadline = Date.now() + 10_000;
    const poll = () => {
      const hit = replies.find(m => m.id === id);
      if (hit) return resolve(hit);
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for reply ${id}`));
      setTimeout(poll, 10);
    };
    poll();
  });

  child.stdin.write(line({ id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
  const initReply = await waitReply(1);
  assert.deepEqual(initReply.result?.agentCapabilities?.sessionCapabilities, { delete: {} });

  child.stdin.write(line({ id: 2, method: 'session/new', params: { cwd: root, mcpServers: [] } }) + '\n');
  const newReply = await waitReply(2);
  const createdSessionId = newReply.result?.sessionId;
  assert.ok(createdSessionId);

  const conversationsDir = join(home, '.gemini', 'antigravity-cli', 'conversations');
  const brainDir = join(home, '.gemini', 'antigravity-cli', 'brain');
  assert.deepEqual(readdirSync(conversationsDir).filter(name => name.endsWith('.db')), [`${createdSessionId}.db`]);

  // Close stdin directly without sending session/delete (matching older BB 0.50/0.51 or timeout teardown).
  const closed = new Promise(resolve => child.once('close', resolve));
  child.stdin.end();
  await closed;

  assert.deepEqual(
    readdirSync(conversationsDir).filter(name => name.endsWith('.db')),
    [],
    'child exit fallback must remove the uncleaned zero-step stub .db',
  );
  assert.deepEqual(readdirSync(brainDir), [], 'child exit fallback must remove the empty brain/<id>/ dir');
});
