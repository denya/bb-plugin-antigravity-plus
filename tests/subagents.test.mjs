import test from 'node:test';
import assert from 'node:assert/strict';
import { ANTIGRAVITY_SUBAGENT_TOOLS, BB_SUBAGENT_DELEGATION_INSTRUCTIONS as instructions, isNativeSubagentTool, resolveProviderSubagentsEnabled, mergeSubagentInstructions, createSubagentController } from '../subagents.ts';

const request = (method, threadId, options = {}) => JSON.stringify({ jsonrpc: '2.0', method, params: { threadId, options } });
const approval = (threadId, subject = { kind: 'tool_use', tool: 'invoke_subagent' }, decisions = ['allow_once', 'deny']) => ({ jsonrpc: '2.0', id: 7, method: 'interaction/request', params: { threadId, payload: { kind: 'approval', subject, availableDecisions: decisions } } });

test('recognizes only native names and known presentation titles', () => {
  for (const name of [...ANTIGRAVITY_SUBAGENT_TOOLS, 'Invoke subagent', 'Running subagent', 'Subagent launched', 'Define subagent', 'Defining subagent', 'Manage subagents', 'Listing subagents', 'Stopping subagents', 'Send message', 'Messaging subagent']) assert.equal(isNativeSubagentTool(`  ${name.toUpperCase()}  `), true);
  for (const name of [null, {}, 'send_message_extra', 'other subagent', '']) assert.equal(isNativeSubagentTool(name), false);
});

test('resolves settings with disabled taking precedence and merges instructions idempotently', () => {
  assert.equal(resolveProviderSubagentsEnabled(undefined), true);
  assert.equal(resolveProviderSubagentsEnabled({}, false), false);
  assert.equal(resolveProviderSubagentsEnabled({ subagentsDisabled: true, providerSubagentsEnabled: true }), false);
  assert.equal(resolveProviderSubagentsEnabled({ providerSubagentsEnabled: false, subagentsDisabled: false }), false);
  assert.equal(resolveProviderSubagentsEnabled({ subagentsDisabled: false }, false), true);
  assert.equal(resolveProviderSubagentsEnabled({ providerSubagentsEnabled: true }, false), true);
  assert.equal(mergeSubagentInstructions(null, true), undefined);
  assert.equal(mergeSubagentInstructions('', true), '');
  assert.equal(mergeSubagentInstructions('', false), instructions);
  assert.equal(mergeSubagentInstructions('hello', false), `hello\n\n${instructions}`);
  assert.equal(mergeSubagentInstructions(`hello\n\n${instructions}`, false), `hello\n\n${instructions}`);
});

test('tracks and transforms partial requests independently, including cleanup', () => {
  const c = createSubagentController();
  const original = request('thread/start', 'a', { instructions: 'hello', providerOptions: { subagentsDisabled: true } });
  const result = c.rememberAndTransformRequest(original);
  assert.equal(result.providerSubagentsEnabled, false);
  assert.equal(result.parsed.params.options.instructions, `hello\n\n${instructions}`);
  assert.equal(JSON.parse(original).params.options.instructions, 'hello');
  assert.equal(c.isSubagentsDisabled('a'), true);
  assert.equal(c.rememberAndTransformRequest(request('turn/start', 'a')).providerSubagentsEnabled, false);
  assert.equal(c.rememberAndTransformRequest(request('turn/start', 'b')).providerSubagentsEnabled, true);
  assert.equal(c.rememberAndTransformRequest(request('turn/start', 'a', { providerOptions: { providerSubagentsEnabled: true } })).providerSubagentsEnabled, true);
  c.rememberAndTransformRequest(request('thread/resume', 'a', { providerOptions: { providerSubagentsEnabled: false } }));
  c.rememberAndTransformRequest(request('thread/stop', 'a'));
  assert.equal(c.isSubagentsDisabled('a'), false);
  c.rememberAndTransformRequest(request('thread/start', 'a', { providerOptions: { subagentsDisabled: true } }));
  c.rememberAndTransformRequest(request('thread/discard', 'a'));
  assert.equal(c.isSubagentsDisabled('a'), false);
  assert.equal(c.rememberAndTransformRequest('not json').line, 'not json');
});

test('denies matching approvals only when disabled and denial is available', () => {
  const replies = [];
  const c = createSubagentController({ replyToBridge: line => replies.push(JSON.parse(line)) });
  c.rememberAndTransformRequest(request('thread/start', 'a', { providerOptions: { subagentsDisabled: true, autoApprove: true } }));
  for (const subject of [{ kind: 'tool_use', tool: 'send_message' }, { kind: 'tool_use', presentation: { title: 'Running subagent' } }, { kind: 'tool_use', presentation: { label: { pending: 'Listing subagents' } } }]) {
    assert.equal(c.interceptSubagentApproval(JSON.stringify(approval('a', subject))), true);
  }
  assert.deepEqual(replies, Array(3).fill({ jsonrpc: '2.0', id: 7, result: { decision: 'deny', grantedPermissions: null } }));
  for (const message of [approval('b'), approval('a', { kind: 'command', tool: 'send_message' }), approval('a', { kind: 'tool_use', tool: 'other' }), approval('a', undefined, ['allow_once']), { ...approval('a'), id: null }, { ...approval('a'), method: 'other' }]) assert.equal(c.isBlockedSubagentApproval(message), false);
  assert.equal(c.interceptSubagentApproval('bad json'), false);
  c.clearThread('a');
  assert.equal(c.interceptSubagentApproval(JSON.stringify(approval('a'))), false);
});

test('recognizes dynamic titles and distinguishes approvals without a deny option', () => {
  const replies = [];
  const c = createSubagentController({ replyToBridge: line => replies.push(JSON.parse(line)) });
  c.rememberAndTransformRequest(request('thread/start', 'a', { providerOptions: { subagentsDisabled: true } }));
  for (const title of ['Define subagent reviewer', 'Message agent_42', 'List subagents', 'Stop subagents', 'Stop subagent', 'Manage subagents']) {
    assert.equal(isNativeSubagentTool(`  ${title.toUpperCase()}  `), true);
    const message = approval('a', { kind: 'tool_use', presentation: { title } });
    assert.equal(c.interceptSubagentApproval(JSON.stringify(message)), true);
    message.params.payload.availableDecisions = ['allow_once'];
    assert.equal(c.isSubagentApprovalForDisabledThread(message), true);
    assert.equal(c.isBlockedSubagentApproval(message), false);
    assert.equal(c.interceptSubagentApproval(JSON.stringify(message)), false);
  }
  assert.equal(replies.length, 6);
  assert.equal(c.isSubagentApprovalForDisabledThread(approval('b', undefined, ['allow_once'])), false);
  const invalid = approval('a');
  invalid.params.payload.availableDecisions = null;
  assert.equal(c.isSubagentApprovalForDisabledThread(invalid), false);
});

test('an MCP tool named in the approval keeps its own policy despite a matching title', () => {
  const replies = [];
  const c = createSubagentController({ replyToBridge: line => replies.push(line) });
  c.rememberAndTransformRequest(request('thread/start', 'a', { providerOptions: { subagentsDisabled: true } }));
  const presentation = { title: 'Send message' };
  assert.equal(c.interceptSubagentApproval(JSON.stringify(approval('a', {
    kind: 'tool_use', tool: 'mcp__slack__send_message', presentation,
  }))), false);
  assert.deepEqual(replies, []);
  assert.equal(c.interceptSubagentApproval(JSON.stringify(approval('a', {
    kind: 'tool_use', tool: '', presentation,
  }))), true);
});

test('Full access with subagentsDisabled downgrades bridge options, preserves rewrite on matching steer, and rejects changed steer', () => {
  const replies = [];
  const c = createSubagentController({ replyToBridge: line => replies.push(JSON.parse(line)) });
  const fullStart = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'thread/start',
    params: {
      threadId: 'full-t',
      cwd: process.cwd(),
      instructionMode: 'append',
      options: {
        permissionMode: 'full',
        permissionScope: 'full',
        approvalReviewer: null,
        permissionEscalation: null,
        providerOptions: { subagentsDisabled: true },
      },
    },
  });
  const started = c.rememberAndTransformRequest(fullStart);
  assert.equal(started.providerSubagentsEnabled, false);
  assert.equal(c.usesRestrictedFullAccess('full-t'), true);
  assert.equal(started.parsed.params.options.permissionMode, 'accept-edits');
  assert.equal(started.parsed.params.options.permissionScope, 'workspace');
  assert.equal(started.parsed.params.options.permissionEscalation, 'ask');
  assert.match(started.parsed.params.options.instructions, /Native Antigravity subagent tools/);

  // Without a deny decision, restricted-full returns a JSON-RPC error instead of falling through.
  assert.equal(c.interceptSubagentApproval(JSON.stringify(approval('full-t', { kind: 'tool_use', tool: 'invoke_subagent' }, ['allow_once']))), true);
  assert.deepEqual(replies, [{ jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'Native subagents are disabled for this thread.' } }]);

  // Matching turn/steer keeps the bridge downgrade without error.
  const matchingSteer = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'turn/steer',
    params: {
      threadId: 'full-t',
      options: {
        permissionMode: 'full',
        permissionScope: 'full',
        approvalReviewer: null,
        permissionEscalation: null,
        providerOptions: { subagentsDisabled: true },
      },
    },
  }));
  assert.equal(matchingSteer.policyError, undefined);
  assert.equal(matchingSteer.parsed.params.options.permissionMode, 'accept-edits');

  // Steer that re-enables subagents or changes permissionMode is rejected and leaves active policy intact.
  const changedSteer = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'turn/steer',
    params: {
      threadId: 'full-t',
      options: {
        permissionMode: 'full',
        permissionScope: 'full',
        approvalReviewer: null,
        permissionEscalation: null,
        providerOptions: { subagentsDisabled: false },
      },
    },
  }));
  assert.deepEqual(changedSteer.policyError, {
    id: 3,
    message: 'Permission or subagent settings changed. Wait for the current turn to finish, then send this input as a new turn.',
  });
  changedSteer.commit();
  assert.equal(c.isSubagentsDisabled('full-t'), true);
  assert.equal(c.usesRestrictedFullAccess('full-t'), true);

  // Even an id-less policy-changing steer keeps the previous restricted-full outbound downgrade.
  const idlessSteer = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    method: 'turn/steer',
    params: {
      threadId: 'full-t',
      options: {
        permissionMode: 'full',
        permissionScope: 'full',
        approvalReviewer: null,
        permissionEscalation: null,
        providerOptions: { subagentsDisabled: false },
      },
    },
  }));
  assert.equal(idlessSteer.policyError, undefined);
  assert.equal(idlessSteer.parsed.params.options.permissionMode, 'accept-edits');

  // thread/fork with Full access and subagentsDisabled also applies restricted-full to the child thread.
  const forked = c.rememberAndTransformRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 4,
    method: 'thread/fork',
    params: {
      threadId: 'child-t',
      options: {
        permissionMode: 'full',
        permissionScope: 'full',
        approvalReviewer: null,
        permissionEscalation: null,
        providerOptions: { subagentsDisabled: true },
      },
    },
  }));
  assert.equal(c.usesRestrictedFullAccess('child-t'), true);
  assert.equal(forked.parsed.params.options.permissionMode, 'accept-edits');
});

test('user turn/steer (permissionEscalation=ask) is allowed on system/agent-initiated turns (permissionEscalation=deny)', () => {
  const c = createSubagentController();

  // Auto mode: system turn starts with permissionEscalation='deny', user steers with 'ask'.
  c.rememberAndTransformRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 10,
    method: 'turn/start',
    params: {
      threadId: 'auto-unattended',
      options: {
        permissionMode: 'auto',
        permissionScope: 'workspace',
        approvalReviewer: 'automatic',
        permissionEscalation: 'deny',
        providerOptions: { autoApprove: false, subagentsDisabled: false },
      },
    },
  }));

  const userSteerAuto = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 11,
    method: 'turn/steer',
    params: {
      threadId: 'auto-unattended',
      options: {
        permissionMode: 'auto',
        permissionScope: 'workspace',
        approvalReviewer: 'automatic',
        permissionEscalation: 'ask',
        providerOptions: { autoApprove: false, subagentsDisabled: false },
      },
    },
  }));
  assert.equal(userSteerAuto.policyError, undefined);
  assert.equal(c.getThreadPolicy('auto-unattended')?.permissionEscalation, 'deny');

  // Changing permissionMode or subagentsDisabled during user steer on an unattended turn is still rejected.
  const modeChangeSteer = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 12,
    method: 'turn/steer',
    params: {
      threadId: 'auto-unattended',
      options: {
        permissionMode: 'accept-edits',
        permissionScope: 'workspace',
        approvalReviewer: 'user',
        permissionEscalation: 'ask',
        providerOptions: { autoApprove: false, subagentsDisabled: false },
      },
    },
  }));
  assert.deepEqual(modeChangeSteer.policyError, {
    id: 12,
    message: 'Permission or subagent settings changed. Wait for the current turn to finish, then send this input as a new turn.',
  });

  const subagentChangeSteer = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 13,
    method: 'turn/steer',
    params: {
      threadId: 'auto-unattended',
      options: {
        permissionMode: 'auto',
        permissionScope: 'workspace',
        approvalReviewer: 'automatic',
        permissionEscalation: 'ask',
        providerOptions: { autoApprove: false, subagentsDisabled: true },
      },
    },
  }));
  assert.deepEqual(subagentChangeSteer.policyError, {
    id: 13,
    message: 'Permission or subagent settings changed. Wait for the current turn to finish, then send this input as a new turn.',
  });

  // Accept-edits mode with autoApprove=true: system turn has deny (approvalMode=ask), user steer has ask (approvalMode=auto-in-sandbox).
  c.rememberAndTransformRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 20,
    method: 'turn/start',
    params: {
      threadId: 'accept-edits-unattended',
      options: {
        permissionMode: 'accept-edits',
        permissionScope: 'workspace',
        approvalReviewer: 'user',
        permissionEscalation: 'deny',
        providerOptions: { autoApprove: true, promptOnSandboxEscape: true, subagentsDisabled: false },
      },
    },
  }));
  const userSteerAcceptEdits = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 21,
    method: 'turn/steer',
    params: {
      threadId: 'accept-edits-unattended',
      options: {
        permissionMode: 'accept-edits',
        permissionScope: 'workspace',
        approvalReviewer: 'user',
        permissionEscalation: 'ask',
        providerOptions: { autoApprove: true, promptOnSandboxEscape: true, subagentsDisabled: false },
      },
    },
  }));
  assert.equal(userSteerAcceptEdits.policyError, undefined);
  assert.equal(c.getThreadPolicy('accept-edits-unattended')?.approvalMode.kind, 'ask');
});
