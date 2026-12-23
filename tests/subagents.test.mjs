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

  // Steer that re-enables subagents or changes permissionMode is allowed without error,
  // transforms outbound with the target policy, and leaves active policy intact until committed on input.accepted.
  const changedSteer = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 3,
    method: 'turn/steer',
    params: {
      threadId: 'full-t',
      clientRequestId: 'creq-steer-1',
      options: {
        permissionMode: 'full',
        permissionScope: 'full',
        approvalReviewer: null,
        permissionEscalation: null,
        providerOptions: { subagentsDisabled: false },
      },
    },
  }));
  assert.equal(changedSteer.policyError, undefined);
  assert.equal(changedSteer.parsed.params.options.permissionMode, 'full');
  assert.equal(changedSteer.policyInput?.method, 'turn/steer');
  assert.equal(changedSteer.policyInput?.clientRequestId, 'creq-steer-1');
  changedSteer.commit();
  assert.equal(c.isSubagentsDisabled('full-t'), true);
  assert.equal(c.usesRestrictedFullAccess('full-t'), true);
  // Once input.accepted fires in host.ts, committing policyInput activates the steered policy.
  c.commitPolicyInput(changedSteer.policyInput);
  assert.equal(c.isSubagentsDisabled('full-t'), false);
  assert.equal(c.usesRestrictedFullAccess('full-t'), false);

  // Restore restricted-full for the id-less steer check.
  c.rememberAndTransformRequest(fullStart);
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
  assert.equal(c.usesRestrictedFullAccess('full-t'), true);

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

  // Changing permissionMode or subagentsDisabled during user steer on an unattended turn
  // is allowed (staged as deferred policyInput) without mutating the active turn's policy.
  const modeChangeSteer = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 12,
    method: 'turn/steer',
    params: {
      threadId: 'auto-unattended',
      clientRequestId: 'creq-mode-change',
      options: {
        permissionMode: 'accept-edits',
        permissionScope: 'workspace',
        approvalReviewer: 'user',
        permissionEscalation: 'ask',
        providerOptions: { autoApprove: false, subagentsDisabled: false },
      },
    },
  }));
  assert.equal(modeChangeSteer.policyError, undefined);
  assert.equal(modeChangeSteer.policyInput?.clientRequestId, 'creq-mode-change');
  assert.equal(c.getThreadPolicy('auto-unattended')?.permissionMode, 'auto');

  const subagentChangeSteer = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 13,
    method: 'turn/steer',
    params: {
      threadId: 'auto-unattended',
      clientRequestId: 'creq-subagent-change',
      options: {
        permissionMode: 'auto',
        permissionScope: 'workspace',
        approvalReviewer: 'automatic',
        permissionEscalation: 'ask',
        providerOptions: { autoApprove: false, subagentsDisabled: true },
      },
    },
  }));
  assert.equal(subagentChangeSteer.policyError, undefined);
  assert.equal(subagentChangeSteer.policyInput?.clientRequestId, 'creq-subagent-change');
  assert.equal(c.isSubagentsDisabled('auto-unattended'), false);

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


test('allows user turn/steer (permissionEscalation deny -> ask) on unattended turns without mutating active policy (#27)', () => {
  for (const mode of ['accept-edits', 'auto']) {
    for (const autoApprove of [false, true]) {
      for (const subagentsDisabled of [false, true]) {
        const c = createSubagentController();
        const threadId = `unattended-${mode}-${autoApprove}-${subagentsDisabled}`;
        const unattendedStart = c.rememberAndTransformRequest(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'turn/start',
          params: {
            threadId,
            options: {
              permissionMode: mode,
              permissionScope: 'workspace',
              approvalReviewer: 'user',
              permissionEscalation: 'deny',
              providerOptions: { autoApprove, promptOnSandboxEscape: true, subagentsDisabled },
            },
          },
        }));
        assert.equal(unattendedStart.policyError, undefined);
        const policyBefore = c.getThreadPolicy(threadId);
        assert.equal(policyBefore?.permissionEscalation, 'deny');
        assert.equal(policyBefore?.approvalMode.kind, 'ask');

        // Normal user steer (permissionEscalation: "ask") with unchanged permissionMode and subagentsDisabled must succeed.
        const userSteer = c.prepareRequest(JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'turn/steer',
          params: {
            threadId,
            options: {
              permissionMode: mode,
              permissionScope: 'workspace',
              approvalReviewer: 'user',
              permissionEscalation: 'ask',
              providerOptions: { autoApprove, promptOnSandboxEscape: true, subagentsDisabled },
            },
          },
        }));
        assert.equal(userSteer.policyError, undefined, `${threadId}: user steer on unattended turn must be allowed`);
        userSteer.commit();
        // Active unattended policy must stay immutable until the next turn/start.
        assert.deepEqual(c.getThreadPolicy(threadId), policyBefore);
        if (subagentsDisabled) {
          assert.match(userSteer.parsed.params.options.instructions, /Native Antigravity subagent tools/);
        }

        // Fork: a permissionMode change on a steer is staged (deferred policyInput), not rejected, and the active policy stays untouched.
        const modeFlipSteer = c.prepareRequest(JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'turn/steer',
          params: {
            threadId,
            options: {
              permissionMode: 'full',
              permissionScope: 'full',
              approvalReviewer: null,
              permissionEscalation: 'ask',
              providerOptions: { autoApprove, promptOnSandboxEscape: true, subagentsDisabled },
            },
          },
        }));
        assert.equal(modeFlipSteer.policyError, undefined, `${threadId}: fork stages a mode change on steer instead of rejecting it`);
        assert.equal(c.getThreadPolicy(threadId)?.permissionMode, mode, `${threadId}: active policy must not be mutated by a steer`);

        // Fork: a subagentsDisabled flip on a steer is staged too.
        const subagentFlipSteer = c.prepareRequest(JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'turn/steer',
          params: {
            threadId,
            options: {
              permissionMode: mode,
              permissionScope: 'workspace',
              approvalReviewer: 'user',
              permissionEscalation: 'ask',
              providerOptions: { autoApprove, promptOnSandboxEscape: true, subagentsDisabled: !subagentsDisabled },
            },
          },
        }));
        assert.equal(subagentFlipSteer.policyError, undefined, `${threadId}: fork stages a subagentsDisabled flip on steer instead of rejecting it`);
      }
    }
  }

  // Reverse direction (ask -> deny) is staged by the fork as well.
  const c = createSubagentController();
  c.rememberAndTransformRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 10,
    method: 'turn/start',
    params: {
      threadId: 'user-turn',
      options: {
        permissionMode: 'accept-edits',
        permissionScope: 'workspace',
        approvalReviewer: 'user',
        permissionEscalation: 'ask',
        providerOptions: { autoApprove: false, promptOnSandboxEscape: true, subagentsDisabled: false },
      },
    },
  }));
  const reverseSteer = c.prepareRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 11,
    method: 'turn/steer',
    params: {
      threadId: 'user-turn',
      options: {
        permissionMode: 'accept-edits',
        permissionScope: 'workspace',
        approvalReviewer: 'user',
        permissionEscalation: 'deny',
        providerOptions: { autoApprove: false, promptOnSandboxEscape: true, subagentsDisabled: false },
      },
    },
  }));
  assert.equal(reverseSteer.policyError, undefined, 'fork stages an ask -> deny escalation change on turn/steer');
  assert.equal(c.getThreadPolicy('user-turn')?.permissionEscalation, 'ask', 'active policy must not be mutated by a steer');
});

test('session grants offer allow_for_session on MCP/command approvals, auto-allow matching calls, and clear on stop', () => {
  const c = createSubagentController();
  c.rememberAndTransformRequest(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'thread/start',
    params: {
      threadId: 'sess-t',
      options: { permissionMode: 'accept-edits', permissionEscalation: 'ask', providerOptions: { autoApprove: false, subagentsDisabled: true } },
    },
  }));

  const mcpApproval = (id, itemId, tool, title, decisions = ['allow_once', 'deny']) => ({
    jsonrpc: '2.0',
    id,
    method: 'interaction/request',
    params: {
      threadId: 'sess-t',
      payload: {
        kind: 'approval',
        subject: {
          kind: 'tool_use',
          itemId,
          tool,
          presentation: {
            icon: { glyph: 'Toolbox' },
            label: { pending: 'Calling MCP tool', completed: 'Called MCP tool' },
            title,
          },
        },
        reason: null,
        availableDecisions: decisions,
      },
    },
  });

  const scopedTitle = (tool) => `MCP Tool telegram-mcp/${tool} [server=telegram-mcp, chat_id=1001]`;

  // 1. First telegram-mcp/delete_messages_bulk call gets allow_for_session injected.
  const first = mcpApproval(101, 'call-16', 'delete_messages_bulk', scopedTitle('delete_messages_bulk'));
  assert.deepEqual(c.decideApproval(first), { kind: 'forward' });
  assert.equal(c.prepareApprovalForClient(first), true);
  assert.deepEqual(first.params.payload.availableDecisions, ['allow_once', 'allow_for_session', 'deny']);

  // 2. User clicks Allow for the session -> response rewrites to allow_once for SDK and records grant.
  const rawReply = JSON.stringify({ jsonrpc: '2.0', id: 101, result: { decision: 'allow_for_session', grantedPermissions: null } });
  const forwarded = JSON.parse(c.handleApprovalResponse(JSON.parse(rawReply), rawReply));
  assert.equal(forwarded.result.decision, 'allow_once');

  // 3. Subsequent calls to the same MCP tool and chat (different itemId) auto-approve!
  const second = mcpApproval(102, 'call-17', 'delete_messages_bulk', scopedTitle('delete_messages_bulk'));
  assert.deepEqual(c.decideApproval(second), { kind: 'allow', decision: 'allow_once' });

  // 4. A different MCP tool on the same server still prompts.
  const otherTool = mcpApproval(103, 'call-18', 'delete_chat_history', scopedTitle('delete_chat_history'));
  assert.deepEqual(c.decideApproval(otherTool), { kind: 'forward' });

  // 5. Generic wrapper tools (e.g. bb_mcp_call_tool) do NOT get synthetic allow_for_session.
  const genericWrapper = mcpApproval(104, 'call-19', 'bb_mcp_call_tool', 'bb_mcp_call_tool');
  assert.equal(c.prepareApprovalForClient(genericWrapper), false);
  assert.deepEqual(genericWrapper.params.payload.availableDecisions, ['allow_once', 'deny']);

  // 6. Sandbox escapes do NOT get synthetic allow_for_session.
  const cmdApproval = {
    jsonrpc: '2.0',
    id: 105,
    method: 'interaction/request',
    params: {
      threadId: 'sess-t',
      payload: {
        kind: 'approval',
        subject: { kind: 'command', itemId: 'cmd-1', command: 'echo hi', cwd: '/tmp', actions: [{ type: 'unknown', command: 'echo hi' }], sessionGrant: null },
        reason: null,
        availableDecisions: ['allow_once', 'deny'],
      },
    },
  };
  assert.equal(c.prepareApprovalForClient(cmdApproval, () => true), false);
  assert.deepEqual(cmdApproval.params.payload.availableDecisions, ['allow_once', 'deny']);
  // Non-sandbox-escape command DOES get allow_for_session and only matches the exact command.
  assert.equal(c.prepareApprovalForClient(cmdApproval, () => false), true);
  assert.deepEqual(cmdApproval.params.payload.availableDecisions, ['allow_once', 'allow_for_session', 'deny']);
  const cmdReply = JSON.stringify({ jsonrpc: '2.0', id: 105, result: { decision: 'allow_for_session', grantedPermissions: null } });
  c.handleApprovalResponse(JSON.parse(cmdReply), cmdReply);
  assert.deepEqual(c.decideApproval({ ...cmdApproval, id: 106 }), { kind: 'allow', decision: 'allow_once' });
  const differentCmd = {
    ...cmdApproval,
    id: 107,
    params: {
      ...cmdApproval.params,
      payload: {
        ...cmdApproval.params.payload,
        subject: { ...cmdApproval.params.payload.subject, itemId: 'cmd-2', command: 'rm -rf /tmp/x' },
      },
    },
  };
  assert.deepEqual(c.decideApproval(differentCmd), { kind: 'forward' });

  // 7. Native subagent tools remain denied when subagentsDisabled=true.
  assert.deepEqual(c.decideApproval(approval('sess-t', { kind: 'tool_use', tool: 'invoke_subagent' }, ['allow_once', 'deny'])), { kind: 'deny' });

  // 8. thread/stop clears all session grants.
  c.onThreadStop('sess-t');
  assert.deepEqual(c.decideApproval(mcpApproval(108, 'call-20', 'delete_messages_bulk', scopedTitle('delete_messages_bulk'))), { kind: 'forward' });
});

// Shape the SDK bridge emits for agy MCP calls (ACP kind "execute").
const mcpCommandCard = (id, command, availableDecisions = ['allow_once', 'deny']) => ({
  jsonrpc: '2.0',
  id,
  method: 'interaction/request',
  params: {
    threadId: 't-scope',
    payload: {
      kind: 'approval',
      subject: { kind: 'command', itemId: `item-${id}`, command, cwd: null, actions: [{ type: 'unknown', command }], sessionGrant: null },
      reason: null,
      availableDecisions: [...availableDecisions],
    },
  },
});

test('destructive MCP session grants scope to server/account/target and expire after 15 minutes', () => {
  let fakeNow = 1_000_000;
  const c = createSubagentController({ now: () => fakeNow });
  c.commitPolicyInput({ method: 'thread/start', threadId: 't-scope', requestOptions: { permissionMode: 'auto' }, wireDowngradedFromFull: false });
  const card = (id, scope, decisions) => mcpCommandCard(id, `MCP Tool telegram-mcp/delete_messages_bulk [${scope}]`, decisions);
  const grant = (message) => {
    c.prepareApprovalForClient(message);
    const reply = JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { decision: 'allow_for_session', grantedPermissions: null } });
    return JSON.parse(c.handleApprovalResponse(JSON.parse(reply), reply)).result.decision;
  };
  const base = 'server=telegram-mcp, account=main, chat_id=1001';

  // Even when the CLI offers allow_for_session itself, it must not receive it.
  assert.equal(grant(card(201, `${base}, messages=5`, ['allow_once', 'allow_for_session', 'deny'])), 'allow_once');
  assert.deepEqual(c.decideApproval(card(202, `${base}, messages=2`)), { kind: 'allow', decision: 'allow_once' });
  for (const other of [
    'server=telegram-mcp, account=main, chat_id=2002',
    'server=telegram-mcp, account=work, chat_id=1001',
    'server=other, account=main, chat_id=1001',
    `${base}, user_id=7`,
  ]) {
    assert.deepEqual(c.decideApproval(card(203, other)), { kind: 'forward' }, other);
  }
  fakeNow += 15 * 60_000 + 1;
  assert.deepEqual(c.decideApproval(card(204, base)), { kind: 'forward' });

  // No determinable chat scope: no session grant, and an upstream offer is removed.
  for (const command of [
    'MCP Tool delete_messages_bulk',
    'MCP Tool telegram-mcp/delete_messages_bulk [server=telegram-mcp, account=main]',
    'MCP Tool telegram-mcp/delete_messages_bulk [server=telegram-mcp, chat_id=1001, unscoped=1]',
    'MCP Tool telegram-mcp/delete_messages_bulk [chat_id=a] [chat_id=b]',
    'MCP Tool bb-bridge/bb_call_tool [server=bb-bridge, unscoped=1]',
  ]) {
    const message = mcpCommandCard(205, command, ['allow_once', 'allow_for_session', 'deny']);
    c.prepareApprovalForClient(message);
    assert.deepEqual(message.params.payload.availableDecisions, ['allow_once', 'deny'], command);
  }
});
