import test from 'node:test';
import assert from 'node:assert/strict';
import {
  deltaItemShapeSchema,
  deltaPresentationSchema,
} from '@get-bb/plugin-sdk/provider-bridge';
import {
  ANTIGRAVITY_ACP_DIALECT_ID,
  CANONICAL_ANTIGRAVITY_TOOLS,
  antigravityAcpDialect,
  antigravityModelSupportFromSessionModels,
  structuredCommandExitCode,
  registerAntigravityAcpDialect,
  inferAntigravityToolName,
  mapAntigravityToolKind,
  toolIdentity,
  parseAntigravityCommandOutput,
  parseBackgroundCommandOutput,
  normalizeCommandEvent,
  classifyToolCall,
  onToolUpdate,
  applyThreadCommandDescriptionMessage,
} from '../dialect.ts';

test('registers the Antigravity dialect idempotently with command classification', () => {
  assert.equal(ANTIGRAVITY_ACP_DIALECT_ID, 'antigravity-plus');
  const command = {
    toolCallId: 'registered-command',
    sessionUpdate: 'tool_call',
    rawInput: { CommandLine: 'git status', toolSummary: 'Check git status' },
  };
  for (const dialect of [registerAntigravityAcpDialect(), registerAntigravityAcpDialect()]) {
    assert.equal(dialect.id, ANTIGRAVITY_ACP_DIALECT_ID);
    assert.deepEqual(dialect.toolIdentity(command), { name: 'run_command', kind: 'execute' });
    const classification = dialect.classifyToolCall(command);
    assert.deepEqual(classification.item, { type: 'command', command: 'git status', cwd: '' });
    assert.equal(classification.presentation.title, 'Check git status');
    assert.equal(classification.presentation.detail, 'git status');
  }
});

test('canonical tools set contains expected Antigravity tools', () => {
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('run_command'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('read_file'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('write_file'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('edit_file'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('grep_search'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('search_web'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('invoke_subagent'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('define_subagent'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('manage_subagents'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('send_message'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('manage_task'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('schedule'));
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('ask_question'));
});

test('infers tool name from _meta, name, and title', () => {
  // From _meta
  assert.equal(
    inferAntigravityToolName({ toolCallId: 't1', sessionUpdate: 'tool_call', _meta: { tool: 'run_command' } }),
    'run_command'
  );
  assert.equal(
    inferAntigravityToolName({ toolCallId: 't2', sessionUpdate: 'tool_call', _meta: { name: 'read_file' } }),
    'read_file'
  );
  assert.equal(
    inferAntigravityToolName({ toolCallId: 't3', sessionUpdate: 'tool_call', _meta: { toolName: 'write_file' } }),
    'write_file'
  );
  assert.equal(
    inferAntigravityToolName({ toolCallId: 't4', sessionUpdate: 'tool_call', _meta: { 'x.ai/tool': { name: 'grep_search' } } }),
    'grep_search'
  );

  // From direct name
  assert.equal(
    inferAntigravityToolName({ toolCallId: 't5', sessionUpdate: 'tool_call', name: 'search_web' }),
    'search_web'
  );
  assert.equal(
    inferAntigravityToolName({ toolCallId: 't6', sessionUpdate: 'tool_call', name: 'Ask Question' }),
    'ask_question'
  );

  // From title
  assert.equal(
    inferAntigravityToolName({ toolCallId: 't7', sessionUpdate: 'tool_call', title: 'run_command' }),
    'run_command'
  );
  assert.equal(
    inferAntigravityToolName({ toolCallId: 't8', sessionUpdate: 'tool_call', title: 'run_command: npm test' }),
    'run_command'
  );
  assert.equal(
    inferAntigravityToolName({ toolCallId: 't9', sessionUpdate: 'tool_call', title: 'read_file: /path/to/file.ts' }),
    'read_file'
  );
  assert.equal(
    inferAntigravityToolName({ toolCallId: 't10', sessionUpdate: 'tool_call', title: 'Define Subagent' }),
    'define_subagent'
  );
});

test('infers tool name from rawInput structural shapes', () => {
  // run_command
  assert.equal(
    inferAntigravityToolName({ toolCallId: 'r1', sessionUpdate: 'tool_call', rawInput: { CommandLine: 'npm test' } }),
    'run_command'
  );
  assert.equal(
    inferAntigravityToolName({ toolCallId: 'r2', sessionUpdate: 'tool_call', rawInput: { command: 'ls -la' } }),
    'run_command'
  );

  // invoke_subagent
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r3',
      sessionUpdate: 'tool_call',
      rawInput: { TypeName: 'reviewer', Prompt: 'Check code' },
    }),
    'invoke_subagent'
  );

  // define_subagent
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r4',
      sessionUpdate: 'tool_call',
      rawInput: { SystemPrompt: 'sys', Name: 'worker', Description: 'desc' },
    }),
    'define_subagent'
  );

  // manage_subagents
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r5',
      sessionUpdate: 'tool_call',
      rawInput: { Action: 'kill_all' },
    }),
    'manage_subagents'
  );
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r6',
      sessionUpdate: 'tool_call',
      rawInput: { Action: 'kill', ConversationIds: ['c1', 'c2'] },
    }),
    'manage_subagents'
  );

  // send_message
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r7',
      sessionUpdate: 'tool_call',
      rawInput: { Recipient: 'agent_1', Message: 'status update' },
    }),
    'send_message'
  );

  // manage_task
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r8',
      sessionUpdate: 'tool_call',
      rawInput: { Action: 'status', TaskId: 'task-1' },
    }),
    'manage_task'
  );
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r9',
      sessionUpdate: 'tool_call',
      rawInput: { Action: 'list' },
    }),
    'manage_task'
  );
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r10',
      sessionUpdate: 'tool_call',
      rawInput: { Action: 'send_input', Input: 'q\n' },
    }),
    'manage_task'
  );

  // schedule
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r11',
      sessionUpdate: 'tool_call',
      rawInput: { Prompt: 'check build', DurationSeconds: 60 },
    }),
    'schedule'
  );
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r12',
      sessionUpdate: 'tool_call',
      rawInput: { Prompt: 'nightly run', CronExpression: '0 0 * * *' },
    }),
    'schedule'
  );

  // ask_question
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r13',
      sessionUpdate: 'tool_call',
      rawInput: { questions: [{ question: 'Are you sure?', options: ['Yes', 'No'] }] },
    }),
    'ask_question'
  );

  // edit_file
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r14',
      sessionUpdate: 'tool_call',
      rawInput: { Path: 'app.ts', Target: 'old', Replacement: 'new' },
    }),
    'edit_file'
  );

  // write_file
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r15',
      sessionUpdate: 'tool_call',
      rawInput: { Path: 'app.ts', Content: 'hello' },
    }),
    'write_file'
  );

  // read_file
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r16',
      sessionUpdate: 'tool_call',
      rawInput: { Path: 'app.ts', StartLine: 1, EndLine: 20 },
    }),
    'read_file'
  );
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r17',
      sessionUpdate: 'tool_call',
      rawInput: { Path: 'app.ts', ByteOffset: 50 },
    }),
    'read_file'
  );
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r18',
      sessionUpdate: 'tool_call',
      kind: 'read',
      rawInput: { Path: 'app.ts' },
    }),
    'read_file'
  );

  // Unknown returns null
  assert.equal(
    inferAntigravityToolName({
      toolCallId: 'r19',
      sessionUpdate: 'tool_call',
      rawInput: { foo: 'bar' },
    }),
    null
  );
});

test('maps canonical tool names to correct AcpToolKind', () => {
  assert.equal(mapAntigravityToolKind('run_command'), 'execute');
  assert.equal(mapAntigravityToolKind('read_file'), 'read');
  assert.equal(mapAntigravityToolKind('view_file'), 'read');
  assert.equal(mapAntigravityToolKind('list_dir'), 'read');
  assert.equal(mapAntigravityToolKind('write_file'), 'edit');
  assert.equal(mapAntigravityToolKind('edit_file'), 'edit');
  assert.equal(mapAntigravityToolKind('grep_search'), 'search');
  assert.equal(mapAntigravityToolKind('code_search'), 'search');
  assert.equal(mapAntigravityToolKind('search_web'), 'fetch');
  assert.equal(mapAntigravityToolKind('read_url_content'), 'fetch');
  assert.equal(mapAntigravityToolKind('unknown_tool', 'other'), 'other');
});

test('toolIdentity identifies tools and sets canonical kind', () => {
  const result1 = toolIdentity({
    toolCallId: 'c1',
    sessionUpdate: 'tool_call',
    title: 'run_command: npm test',
  });
  assert.deepEqual(result1, { name: 'run_command', kind: 'execute' });

  const result2 = toolIdentity({
    toolCallId: 'c2',
    sessionUpdate: 'tool_call',
    title: 'read_file: /path/to/foo.txt',
  });
  assert.deepEqual(result2, { name: 'read_file', kind: 'read' });

  const result3 = toolIdentity({
    toolCallId: 'c3',
    sessionUpdate: 'tool_call',
    title: 'custom_tool',
    kind: 'other',
  });
  assert.deepEqual(result3, { kind: 'other' });
});

test('onToolUpdate registers listener and deduplicates same step', () => {
  const delivered = [];
  const unsubscribe = onToolUpdate(event => {
    delivered.push({ id: event.toolCallId, status: event.status });
  });

  const event1 = {
    toolCallId: 'dedup_1',
    sessionUpdate: 'tool_call',
    status: 'in_progress',
    title: 'run_command',
  };

  // Calling toolIdentity should notify
  toolIdentity(event1);
  assert.equal(delivered.length, 1);
  assert.deepEqual(delivered[0], { id: 'dedup_1', status: 'in_progress' });

  // Calling classifyToolCall for the same (toolCallId, status) should be deduplicated
  classifyToolCall(event1);
  assert.equal(delivered.length, 1);

  // An update with a new status (e.g. completed) should notify
  const event1Completed = { ...event1, status: 'completed' };
  toolIdentity(event1Completed);
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered[1], { id: 'dedup_1', status: 'completed' });

  // A different tool call id should notify
  const event2 = {
    toolCallId: 'dedup_2',
    sessionUpdate: 'tool_call',
    status: 'in_progress',
    title: 'read_file',
  };
  toolIdentity(event2);
  assert.equal(delivered.length, 3);
  assert.deepEqual(delivered[2], { id: 'dedup_2', status: 'in_progress' });

  // Unsubscribe should stop delivery
  unsubscribe();
  toolIdentity({ toolCallId: 'dedup_3', sessionUpdate: 'tool_call', status: 'in_progress' });
  assert.equal(delivered.length, 3);
});

test('parseAntigravityCommandOutput extracts clean output, exit code, and background status', () => {
  // Successful command with wrapper
  const raw1 = `Created At: 2026-11-09T00:39:55+02:00
Completed At: 2026-11-09T00:40:06+02:00
Command exited with code 0.

Command output:
Hello World!
line 2
`;
  const parsed1 = parseAntigravityCommandOutput(raw1);
  assert.equal(parsed1.exitCode, 0);
  assert.equal(parsed1.isBackgrounded, false);
  assert.equal(parsed1.backgroundTaskId, null);
  assert.equal(parsed1.cleanOutput, 'Hello World!\nline 2\n');

  // Failed command with alternate wrapper format
  const raw2 = `The command exited with code 1.
Output:
syntax error on line 42
`;
  const parsed2 = parseAntigravityCommandOutput(raw2);
  assert.equal(parsed2.exitCode, 1);
  assert.equal(parsed2.isBackgrounded, false);
  assert.equal(parsed2.cleanOutput, 'syntax error on line 42\n');

  // Backgrounded command
  const raw3 = `Created At: 2026-11-09T00:51:03+02:00
Tool is running as a background task with task id: 7590ed26/task-72
Task logs are available at: file:///logs/task-72.log
`;
  const parsed3 = parseAntigravityCommandOutput(raw3);
  assert.equal(parsed3.exitCode, null);
  assert.equal(parsed3.isBackgrounded, true);
  assert.equal(parsed3.backgroundTaskId, '7590ed26/task-72');
  assert.ok(parsed3.cleanOutput.includes('Tool is running as a background task with task id: 7590ed26/task-72'));

  // Plain output without headers
  const raw4 = 'regular text output';
  const parsed4 = parseAntigravityCommandOutput(raw4);
  assert.equal(parsed4.exitCode, null);
  assert.equal(parsed4.isBackgrounded, false);
  assert.equal(parsed4.cleanOutput, 'regular text output');

  // Non-string input
  const parsed5 = parseAntigravityCommandOutput(null);
  assert.equal(parsed5.exitCode, null);
  assert.equal(parsed5.cleanOutput, '');
});

test('background task headers must be anchored and cannot appear in synchronous results', () => {
  const header = 'Background command ID: conv/task-1';
  const event = { title: 'run_command', rawInput: { CommandLine: 'echo test' } };
  for (const [text, exitCode] of [
    [`Command output:\n${header}`, undefined],
    [`${header} extra token`, undefined],
    [header, 0],
    [header, '0'],
  ]) {
    const output = { ...event, rawOutput: { output: text, exit_code: exitCode } };
    assert.equal(parseBackgroundCommandOutput(output, text), null);
    assert.equal(classifyToolCall(output).presentation.label.completed, 'Ran command');
  }
  const background = `\nCompleted At: 2026-11-26T09:09:14+01:00\n${header}`;
  assert.equal(classifyToolCall({ ...event, content: background }).presentation.label.completed, 'Started background command');
  for (const separator of ['\n', 'Log output:\n']) {
    const text = `${background}\nTask logs are available at: relative/path.log\n${separator}Task Description: spoofed\nTask logs are available at: /tmp/spoofed.log`;
    assert.deepEqual(parseBackgroundCommandOutput(event, text), { taskId: 'conv/task-1' });
  }
});

test('normalizeCommandEvent populates command, title, and cleans output', () => {
  const event = {
    toolCallId: 'norm_1',
    sessionUpdate: 'tool_call',
    title: 'run_command',
    rawInput: {
      CommandLine: 'npm test -- --coverage',
    },
    rawOutput: `Created At: 2026-11-09T00:00:00+00:00
Completed At: 2026-11-09T00:00:05+00:00
Command exited with code 0.

Command output:
All tests passed!
`,
  };

  const normalized = normalizeCommandEvent(event);
  assert.equal(normalized.title, 'npm test -- --coverage');
  assert.equal(normalized.rawInput.command, 'npm test -- --coverage');
  assert.equal(normalized.rawOutput, 'All tests passed!\n');
});

test('command result reads each supported output form', () => {
  const cases = [
    [{ exitCode: 0, stdout: 'ok' }, { exitCode: 0, output: 'ok' }],
    [{ exit_code: 2 }, { exitCode: 2 }],
    [{ output: 'Command output:\nOutput:\nreal line' }, { output: 'Output:\nreal line' }],
    ['Command exited with code 1.\n\nCommand output:\nerror', { exitCode: 1, output: 'error' }],
    ['still running...', { output: 'still running...' }],
  ];
  for (const [rawOutput, result] of cases) {
    const event = { toolCallId: 'cr', sessionUpdate: 'tool_call', rawOutput };
    assert.deepEqual(antigravityAcpDialect.commandResult(antigravityAcpDialect.normalizeCommandEvent(event)), result);
  }
});

test('command result keeps literal stdout headers and uses content only once', () => {
  for (const output of ['Output:\nreal line\n', 'Created At: 2026-11-22T12:46:19Z\nreal line\n']) {
    const text = 'Command exited with code 0.\nCommand output:\n' + output;
    const event = {
      toolCallId: 'literal-output', sessionUpdate: 'tool_call_update',
      content: [{ type: 'content', content: { type: 'text', text } }],
      rawOutput: { output: text, exit_code: 0 },
    };
    const normalized = antigravityAcpDialect.normalizeCommandEvent(event);
    assert.deepEqual(antigravityAcpDialect.commandResult(normalized), { exitCode: 0, output });
  }
});

test('classifyToolCall: run_command with descriptions', () => {
  const event1 = {
    toolCallId: 'cmd_1',
    sessionUpdate: 'tool_call',
    title: 'run_command',
    rawInput: {
      CommandLine: 'git status',
      toolSummary: 'Check git status',
      BypassSandbox: false,
    },
    rawOutput: 'Command exited with code 0.\nCommand output:\nClean',
  };

  const classified1 = classifyToolCall(event1);
  assert.equal(classified1.kind, 'command');
  assert.equal(classified1.presentation.icon.glyph, 'Terminal');
  assert.equal(classified1.presentation.label.pending, 'Running command');
  assert.equal(classified1.presentation.label.completed, 'Ran command');
  assert.equal(classified1.presentation.title, 'Check git status');
  assert.equal(classified1.presentation.detail, 'git status');
  assert.equal(classified1.presentation.badge, undefined);

  // With BypassSandbox: true
  const event2 = {
    toolCallId: 'cmd_2',
    sessionUpdate: 'tool_call',
    rawInput: {
      CommandLine: 'curl https://example.com',
      toolSummary: 'Fetch example',
      BypassSandbox: true,
    },
  };
  const classified2 = classifyToolCall(event2);
  assert.deepEqual(classified2.presentation.badge, {
    glyph: 'ShieldAlert',
    label: 'Outside of sandbox',
    hint: 'Command runs outside the sandbox',
    tone: 'destructive',
  });

  // When toolSummary duplicates the exact command line, do not repeat it as detail
  const eventDup = {
    toolCallId: 'cmd_dup',
    sessionUpdate: 'tool_call',
    rawInput: {
      CommandLine: 'git status',
      toolSummary: ' git status ',
    },
  };
  const classifiedDup = classifyToolCall(eventDup);
  assert.equal(classifiedDup.presentation.title, 'git status');
  assert.equal(classifiedDup.presentation.detail, undefined);

  // Backgrounded command
  const event4 = {
    toolCallId: 'cmd_4',
    sessionUpdate: 'tool_call',
    rawInput: {
      CommandLine: 'pnpm dev',
    },
    rawOutput: 'Tool is running as a background task with task id: bg-1',
  };
  const classified4 = classifyToolCall(event4);
  assert.equal(classified4.presentation.label.completed, 'Started background command');
});

test('classifyToolCall: invoke_subagent builds delegation card', () => {
  const event = {
    toolCallId: 'sub_1',
    sessionUpdate: 'tool_call',
    rawInput: {
      Role: 'Code Reviewer',
      TypeName: 'reviewer',
      Model: 'gemini-1.5-pro',
      Workspace: 'branch',
      Prompt: 'Please review recent changes in auth module',
    },
    rawOutput: '{"conversationId": "conv_999888"}',
  };

  const classified = classifyToolCall(event);
  assert.equal(classified.kind, 'delegation');
  assert.equal(classified.label, 'Code Reviewer');
  assert.equal(classified.childRef, 'conv_999888');
  assert.equal(classified.background, true);
  assert.equal(classified.detail, 'reviewer · gemini-1.5-pro · branch');
  assert.equal(classified.presentation.icon.glyph, 'Bot');
  assert.equal(classified.presentation.label.pending, 'Running subagent');
  assert.equal(classified.presentation.label.completed, 'Subagent launched');
  assert.equal(classified.presentation.title, 'Code Reviewer');
  assert.equal(classified.presentation.detail, 'reviewer · gemini-1.5-pro · branch');

  // Fallback when Role is empty, Model/Workspace inherit
  const eventSimple = {
    toolCallId: 'sub_2',
    sessionUpdate: 'tool_call',
    rawInput: {
      TypeName: 'helper',
      Model: 'inherit',
      Workspace: 'inherit',
      Prompt: 'Do some quick research',
    },
  };
  const classifiedSimple = classifyToolCall(eventSimple);
  assert.equal(classifiedSimple.label, 'helper');
  assert.equal(classifiedSimple.detail, 'Do some quick research');
  assert.equal(classifiedSimple.childRef, undefined);
});

test('classifyToolCall: define_subagent', () => {
  const event = {
    toolCallId: 'def_1',
    sessionUpdate: 'tool_call',
    rawInput: {
      Name: 'test-runner',
      Description: 'Runs tests and collects failure reports',
      SystemPrompt: 'You are a test runner',
    },
  };

  const classified = classifyToolCall(event);
  assert.equal(classified.kind, 'tool_use');
  assert.equal(classified.tool, 'define_subagent');
  assert.equal(classified.detail, 'Runs tests and collects failure reports');
  assert.equal(classified.presentation.title, 'Define subagent test-runner');
  assert.equal(classified.presentation.detail, 'Runs tests and collects failure reports');
  assert.equal(classified.presentation.label.pending, 'Defining subagent');
  assert.equal(classified.presentation.label.completed, 'Defined subagent');
  assert.equal(classified.presentation.icon.glyph, 'Bot');
});

test('classifyToolCall: manage_subagents for list, kill, and kill_all', () => {
  // list
  const listEvent = {
    toolCallId: 'mng_1',
    sessionUpdate: 'tool_call',
    rawInput: { Action: 'list' },
    title: 'manage_subagents',
  };
  const listClassified = classifyToolCall(listEvent);
  assert.equal(listClassified.kind, 'tool_use');
  assert.equal(listClassified.tool, 'manage_subagents');
  assert.equal(listClassified.presentation.label.pending, 'Listing subagents');
  assert.equal(listClassified.presentation.label.completed, 'Listed subagents');
  assert.equal(listClassified.presentation.title, 'List subagents');

  // kill
  const killEvent = {
    toolCallId: 'mng_2',
    sessionUpdate: 'tool_call',
    rawInput: { Action: 'kill', ConversationIds: ['c1', 'c2'] },
  };
  const killClassified = classifyToolCall(killEvent);
  assert.equal(killClassified.presentation.label.pending, 'Stopping subagents');
  assert.equal(killClassified.presentation.label.completed, 'Stopped subagents');
  assert.equal(killClassified.presentation.title, 'Stop subagents');
  assert.equal(killClassified.presentation.detail, 'c1, c2');

  // kill_all
  const killAllEvent = {
    toolCallId: 'mng_3',
    sessionUpdate: 'tool_call',
    rawInput: { Action: 'kill_all' },
  };
  const killAllClassified = classifyToolCall(killAllEvent);
  assert.equal(killAllClassified.presentation.label.pending, 'Stopping subagents');
  assert.equal(killAllClassified.presentation.label.completed, 'Stopped subagents');
  assert.equal(killAllClassified.presentation.title, 'Stop subagents');
});

test('classifyToolCall: send_message', () => {
  const event = {
    toolCallId: 'msg_1',
    sessionUpdate: 'tool_call',
    rawInput: {
      Recipient: 'subagent_42',
      Message: 'Please stop execution and report findings.',
    },
  };

  const classified = classifyToolCall(event);
  assert.equal(classified.kind, 'tool_use');
  assert.equal(classified.tool, 'send_message');
  assert.equal(classified.detail, 'subagent_42');
  assert.equal(classified.presentation.title, 'Message subagent_42');
  assert.equal(classified.presentation.detail, 'Please stop execution and report findings.');
  assert.equal(classified.presentation.label.pending, 'Messaging subagent');
  assert.equal(classified.presentation.label.completed, 'Messaged subagent');
  assert.equal(classified.presentation.icon.glyph, 'Bot');
});

test('classifyToolCall: manage_task for all actions', () => {
  for (const [action, pending, completed] of [
    ['list', 'Listing background tasks', 'Listed background tasks'],
    ['status', 'Checking background task', 'Checked background task'],
    ['kill', 'Stopping background task', 'Stopped background task'],
    ['send_input', 'Sending input to task', 'Sent input to task'],
  ]) {
    const event = {
      toolCallId: `task_${action}`,
      sessionUpdate: 'tool_call',
      rawInput: { Action: action, TaskId: 'bg-task-99' },
    };
    const classified = classifyToolCall(event);
    assert.equal(classified.kind, 'tool_use');
    assert.equal(classified.tool, 'manage_task');
    assert.equal(classified.presentation.label.pending, pending);
    assert.equal(classified.presentation.label.completed, completed);
    assert.equal(classified.presentation.title, `${action}: bg-task-99`);
    assert.equal(classified.presentation.icon.glyph, 'Terminal');
  }
});

test('classifyToolCall: schedule duration and cron', () => {
  // Timer
  const timerEvent = {
    toolCallId: 'sched_1',
    sessionUpdate: 'tool_call',
    rawInput: { DurationSeconds: 45, Prompt: 'Check build status' },
  };
  const timerClassified = classifyToolCall(timerEvent);
  assert.equal(timerClassified.kind, 'tool_use');
  assert.equal(timerClassified.tool, 'schedule');
  assert.equal(timerClassified.detail, '45s timer');
  assert.equal(timerClassified.presentation.title, 'Schedule (45s timer)');
  assert.equal(timerClassified.presentation.detail, 'Check build status');
  assert.equal(timerClassified.presentation.icon.glyph, 'Clock');

  // Cron
  const cronEvent = {
    toolCallId: 'sched_2',
    sessionUpdate: 'tool_call',
    rawInput: { CronExpression: '*/10 * * * *', Prompt: 'Poll queue' },
  };
  const cronClassified = classifyToolCall(cronEvent);
  assert.equal(cronClassified.presentation.title, 'Schedule (cron: */10 * * * *)');
});

test('classifyToolCall: ask_question', () => {
  const event = {
    toolCallId: 'ask_1',
    sessionUpdate: 'tool_call',
    rawInput: {
      questions: [{ question: 'Deploy to staging?', options: ['Yes', 'No'] }],
    },
  };

  const classified = classifyToolCall(event);
  assert.equal(classified.kind, 'tool_use');
  assert.equal(classified.tool, 'ask_question');
  assert.equal(classified.presentation.title, 'Ask question');
  assert.equal(classified.presentation.label.pending, 'Asking question');
  assert.equal(classified.presentation.label.completed, 'Asked question');
  assert.equal(classified.presentation.icon.glyph, 'HelpCircle');
});

test('classifyToolCall: returns null for other tools (read_file, edit_file, unknown)', () => {
  assert.equal(
    classifyToolCall({
      toolCallId: 'read_1',
      sessionUpdate: 'tool_call',
      title: 'read_file: /path/to/foo.txt',
      rawInput: { Path: '/path/to/foo.txt' },
    }),
    null
  );

  assert.equal(
    classifyToolCall({
      toolCallId: 'edit_1',
      sessionUpdate: 'tool_call',
      title: 'edit_file: /path/to/foo.txt',
      rawInput: { Path: '/path/to/foo.txt', Target: 'a', Replacement: 'b' },
    }),
    null
  );

  assert.equal(
    classifyToolCall({
      toolCallId: 'unk_1',
      sessionUpdate: 'tool_call',
      title: 'unknown_custom_tool',
    }),
    null
  );
});

test('parseAntigravityCommandOutput preserves ordinary output containing Output: without headers', () => {
  const raw = 'first line\nOutput:\nsecond line\n';
  const parsed = parseAntigravityCommandOutput(raw);
  assert.equal(parsed.cleanOutput, 'first line\nOutput:\nsecond line\n');
  assert.equal(parsed.exitCode, null);
});

test('parseAntigravityCommandOutput extracts exit code with optional period', () => {
  const rawWithPeriod = 'Command exited with code 0.\nCommand output:\nok';
  assert.equal(parseAntigravityCommandOutput(rawWithPeriod).exitCode, 0);

  const rawWithoutPeriod = 'Command exited with code 2\nCommand output:\nfailed';
  const parsed = parseAntigravityCommandOutput(rawWithoutPeriod);
  assert.equal(parsed.exitCode, 2);
  assert.equal(parsed.cleanOutput, 'failed');
});

test('parseAntigravityCommandOutput preserves sandbox error diagnostics', () => {
  // Sandbox error header with an empty output section: the diagnostic must
  // become the cleaned output instead of being stripped down to an empty string.
  const rawEmpty = `Created At: 2026-11-09T00:39:55+02:00
There were sandbox errors: Access is denied (os error 5)
Command exited with code 1.

Command output:
`;
  const parsedEmpty = parseAntigravityCommandOutput(rawEmpty);
  assert.equal(parsedEmpty.exitCode, 1);
  assert.equal(parsedEmpty.cleanOutput, 'There were sandbox errors: Access is denied (os error 5)');

  // Sandbox error header with a non-empty output section: the diagnostic is
  // prepended to the output.
  const rawWithOutput = `There were sandbox errors: writing to /workspace/project requires approval
Command exited with code 1.

Command output:
partial output before denial
`;
  const parsedWithOutput = parseAntigravityCommandOutput(rawWithOutput);
  assert.equal(parsedWithOutput.exitCode, 1);
  assert.equal(
    parsedWithOutput.cleanOutput,
    'There were sandbox errors: writing to /workspace/project requires approval\npartial output before denial\n'
  );

  // Non-zero exit code with no output and no diagnostic headers: normalize to
  // the exit-code line instead of an empty string.
  const parsedExitOnly = parseAntigravityCommandOutput('The command exited with code 1.');
  assert.equal(parsedExitOnly.exitCode, 1);
  assert.equal(parsedExitOnly.cleanOutput, 'The command exited with code 1.');

  // Cosmetic headers are still stripped: a successful command with an empty
  // output section still normalizes to an empty string.
  const rawSuccess = 'Created At: 2026-11-09T00:00:00+00:00\nCommand exited with code 0.\n\nCommand output:\n';
  const parsedSuccess = parseAntigravityCommandOutput(rawSuccess);
  assert.equal(parsedSuccess.exitCode, 0);
  assert.equal(parsedSuccess.cleanOutput, '');
});

test('normalizeCommandEvent keeps diagnostic output for sandbox-denied commands', () => {
  const event = {
    toolCallId: 'norm_sandbox',
    sessionUpdate: 'tool_call',
    rawInput: { command: 'npm run build' },
    rawOutput: `There were sandbox errors: Access is denied (os error 5)
Command exited with code 1.

Command output:
`,
  };
  const normalized = normalizeCommandEvent(event);
  assert.equal(normalized.rawOutput, 'There were sandbox errors: Access is denied (os error 5)');
});

test('onToolUpdate notifies when a second completed update arrives with new output text', () => {
  const delivered = [];
  const unsubscribe = onToolUpdate(event => {
    delivered.push({ id: event.toolCallId, status: event.status, content: event.content });
  });

  const eventInitial = {
    toolCallId: 'update_out_1',
    sessionUpdate: 'tool_call',
    status: 'completed',
    title: 'run_command',
  };
  toolIdentity(eventInitial);
  assert.equal(delivered.length, 1);

  // Identical without new output -> skipped
  classifyToolCall(eventInitial);
  assert.equal(delivered.length, 1);

  // Second completed update arrives with output text -> notified!
  const eventWithOutput = {
    toolCallId: 'update_out_1',
    sessionUpdate: 'tool_call',
    status: 'completed',
    title: 'run_command',
    content: [{ type: 'text', text: 'Command finished successfully' }],
  };
  toolIdentity(eventWithOutput);
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].content[0].text, 'Command finished successfully');

  unsubscribe();
});

test('classifyToolCall: invoke_subagent extracts childRef from plain-text conversationId banner', () => {
  const event = {
    toolCallId: 'sub_plain_1',
    sessionUpdate: 'tool_call',
    rawInput: {
      Role: 'Explorer',
      TypeName: 'research',
      Prompt: 'Explore codebase',
    },
    content: [{ type: 'text', text: 'Subagent spawned with conversationId: conv_plain_1' }],
  };

  const classified = classifyToolCall(event);
  assert.equal(classified.kind, 'delegation');
  assert.equal(classified.childRef, 'conv_plain_1');
  assert.equal(classified.label, 'Explorer');
});

test('command descriptions follow each thread setting', () => {
  const settings = new Map([['thread-enabled', true], ['thread-disabled', false]]);
  for (const threadId of ['thread-enabled', 'thread-disabled', 'thread-unknown']) {
    const command = 'git status';
    const presentation = { title: 'Check git status', detail: command };
    const message = {
      method: 'thread/delta',
      params: { threadId, deltas: [{ kind: 'item.open', item: { type: 'command', command }, presentation }] },
    };
    const disabled = threadId === 'thread-disabled';
    assert.equal(applyThreadCommandDescriptionMessage(message, settings), disabled);
    assert.deepEqual(presentation, disabled
      ? { title: command }
      : { title: 'Check git status', detail: command });
  }
  assert.equal(applyThreadCommandDescriptionMessage({ method: 'session/update' }, settings), false);
});

test('classifyToolCall formats Antigravity swarm tools cleanly', () => {
  const titleCard = classifyToolCall({
    toolCallId: 'swarm_1',
    sessionUpdate: 'tool_call',
    title: 'swarm',
    rawInput: { action: 'title', title: 'Audit plugin build' },
  });
  assert.equal(titleCard.kind, 'tool_use');
  assert.equal(titleCard.presentation.label.completed, 'Named swarm');
  assert.equal(titleCard.presentation.title, 'Audit plugin build');

  const addCard = classifyToolCall({
    toolCallId: 'swarm_2',
    sessionUpdate: 'tool_call',
    title: 'swarm',
    rawInput: {
      action: 'add',
      name: 'worker-a',
      workspace: 'share',
      brief: 'Inspect package.json and report the version.',
    },
  });
  assert.equal(addCard.presentation.label.completed, 'Added swarm worker');
  assert.equal(addCard.presentation.title, 'worker-a');
  assert.match(addCard.presentation.detail, /share/);

  const postCard = classifyToolCall({
    toolCallId: 'swarm_3',
    sessionUpdate: 'tool_call',
    title: 'post_message',
    rawInput: { text: '@coordinator [done] Verified package.json' },
  });
  assert.equal(postCard.presentation.label.completed, 'Posted to swarm board');
  assert.equal(postCard.presentation.title, '@coordinator [done] Verified package.json');

  const readCard = classifyToolCall({
    toolCallId: 'swarm_4',
    sessionUpdate: 'tool_call',
    title: 'read_board',
    rawInput: { since_seq: 3 },
  });
  assert.equal(readCard.presentation.label.completed, 'Read swarm board');
  assert.equal(readCard.presentation.title, 'Read swarm board (since #3)');

  const waitCard = classifyToolCall({
    toolCallId: 'swarm_5',
    sessionUpdate: 'tool_call',
    title: 'swarm_wait',
    rawInput: {},
  });
  assert.equal(waitCard.presentation.label.completed, 'Resumed from swarm board');
  assert.equal(waitCard.presentation.title, 'Wait for swarm updates');

  const modelAllCard = classifyToolCall({
    toolCallId: 'swarm_6',
    sessionUpdate: 'tool_call',
    title: 'swarm',
    rawInput: { action: 'model', name: 'all', model: 'gemini-4-hydrogen-high' },
  });
  assert.equal(modelAllCard.presentation.label.completed, 'Switched swarm model');
  assert.equal(modelAllCard.presentation.title, 'All workers -> gemini-4-hydrogen-high');

  const modelGroupCard = classifyToolCall({
    toolCallId: 'swarm_7',
    sessionUpdate: 'tool_call',
    title: 'swarm',
    rawInput: { action: 'model', name: 'audit', model: 'claude-sonnet-5-5-high' },
  });
  assert.equal(modelGroupCard.presentation.title, 'audit -> claude-sonnet-5-5-high');

  const modelSelfCard = classifyToolCall({
    toolCallId: 'swarm_8',
    sessionUpdate: 'tool_call',
    title: 'swarm',
    rawInput: { action: 'model', model: 'gemini-4-neon-xhigh' },
  });
  assert.equal(modelSelfCard.presentation.title, 'Switch model to gemini-4-neon-xhigh');

  const modelTargetOnlyCard = classifyToolCall({
    toolCallId: 'swarm_9',
    sessionUpdate: 'tool_call',
    title: 'swarm',
    rawInput: { action: 'model', name: 'all' },
  });
  assert.equal(modelTargetOnlyCard.presentation.title, 'Switch All workers');
});

test('only safe integers are accepted as command exit codes', () => {
  assert.equal(structuredCommandExitCode({ exit_code: 2.5 }), null);
  assert.equal(structuredCommandExitCode({ exit_code: '9007199254740993' }), null);
  assert.equal(structuredCommandExitCode({ exit_code: '-1' }), -1);
  assert.equal(parseAntigravityCommandOutput('Command exited with code 9007199254740993').exitCode, null);
});

test('update_steps classifies into native BB planSteps with suppressed timeline presentation', () => {
  const fullEvent = {
    toolCallId: 'plan_1',
    sessionUpdate: 'tool_call',
    title: 'update_steps',
    rawInput: {
      steps: [
        { title: 'Ground in schemas', status: 'done' },
        { title: 'Write failing tests', status: 'in_progress' },
        { title: 'Optional cleanup', status: 'skipped' },
        { title: 'Broken step', status: 'failed' },
        { title: 'Verify live', status: 'pending' },
      ],
    },
  };
  const classified = classifyToolCall(fullEvent);
  assert.ok(classified, 'update_steps must be classified');
  assert.equal(classified.kind, 'plan_steps');
  assert.deepEqual(deltaItemShapeSchema.parse(classified.item), {
    type: 'planSteps',
    steps: [
      { step: 'Ground in schemas', status: 'completed' },
      { step: 'Write failing tests', status: 'active' },
      { step: 'Optional cleanup', status: 'completed' },
      { step: 'Broken step', status: 'failed' },
      { step: 'Verify live', status: 'pending' },
    ],
  });
  const presentation = deltaPresentationSchema.parse(classified.presentation);
  assert.equal(presentation.suppress, true);
  assert.equal(presentation.icon.glyph, 'ListTodo');
  assert.equal(presentation.title, 'Write failing tests');

  // Structural inference works when title is absent, and ignores unrelated steps arrays.
  assert.equal(
    inferAntigravityToolName({
      rawInput: { steps: [{ title: 'Step A', status: 'pending' }] },
    }),
    'update_steps',
  );
  assert.equal(
    inferAntigravityToolName({
      rawInput: { steps: [1, 2, 3] },
    }),
    null,
    'non-step arrays must not trigger update_steps inference',
  );
  assert.equal(
    inferAntigravityToolName({
      rawInput: { steps: [{ title: 'No status field' }] },
    }),
    null,
    'step objects without valid status must not trigger structural update_steps inference',
  );

  // JSON-encoded steps string and empty initial tool_call still produce valid planSteps shape.
  const jsonStringEvent = classifyToolCall({
    toolCallId: 'plan_2',
    sessionUpdate: 'tool_call',
    title: 'update_steps',
    rawInput: {
      steps: JSON.stringify([{ title: 'Ship v0.2.20', status: 'in_progress' }]),
    },
  });
  assert.deepEqual(jsonStringEvent.item, {
    type: 'planSteps',
    steps: [{ step: 'Ship v0.2.20', status: 'active' }],
  });

  const earlyOpen = antigravityAcpDialect.classifyToolCall({
    toolCallId: 'plan_3',
    sessionUpdate: 'tool_call',
    title: 'update_steps',
    status: 'in_progress',
    rawInput: {},
  });
  const settledClose = antigravityAcpDialect.classifyToolCall({
    toolCallId: 'plan_3',
    sessionUpdate: 'tool_call_update',
    title: 'update_steps',
    status: 'completed',
    rawInput: { steps: [{ title: 'Ship v0.2.20', status: 'done' }] },
  });
  assert.deepEqual(deltaItemShapeSchema.parse(earlyOpen.item), {
    type: 'planSteps',
    steps: [],
  });
  assert.equal(earlyOpen.item.type, settledClose.item.type, 'open and close must keep planSteps shape so BB does not emit a duplicate toolCall');
  assert.equal(deltaPresentationSchema.parse(earlyOpen.presentation).suppress, true);
  assert.equal(deltaPresentationSchema.parse(settledClose.presentation).suppress, true);
});

test('enter_plan_mode and exit_plan_mode render concise schema-valid tool cards', () => {
  const enter = classifyToolCall({
    toolCallId: 'plan_enter',
    sessionUpdate: 'tool_call',
    title: 'enter_plan_mode',
    rawInput: { reason: 'Explore architecture before modifying files\nSecond line of context' },
  });
  assert.ok(enter);
  assert.equal(enter.kind, 'tool_use');
  assert.equal(enter.tool, 'enter_plan_mode');
  const enterPres = deltaPresentationSchema.parse(enter.presentation);
  assert.equal(enterPres.icon.glyph, 'Workflow');
  assert.equal(enterPres.label.completed, 'Entered plan mode');
  assert.equal(enterPres.title, 'Explore architecture before modifying files');
  assert.match(enterPres.detail, /Second line of context/);

  const exit = classifyToolCall({
    toolCallId: 'plan_exit',
    sessionUpdate: 'tool_call',
    title: 'exit_plan_mode',
    rawInput: { plan: '# Rollout Plan\n\n---\n1. Run tests\n2. Deploy' },
  });
  assert.ok(exit);
  assert.equal(exit.kind, 'tool_use');
  assert.equal(exit.tool, 'exit_plan_mode');
  const exitPres = deltaPresentationSchema.parse(exit.presentation);
  assert.equal(exitPres.icon.glyph, 'FileText');
  assert.equal(exitPres.label.completed, 'Presented plan');
  assert.equal(exitPres.title, 'Rollout Plan');
  assert.match(exitPres.detail, /1\. Run tests/);
  assert.ok(exitPres.detail.length <= 280);

  // Long single-line enter_plan_mode reason keeps full text in detail; short one-line exit_plan_mode omits duplicate detail.
  const longReason = 'Investigate the entire host-bridge startup lifecycle and verify rollback invariants across reconnects';
  const enterLong = classifyToolCall({
    toolCallId: 'plan_enter_long',
    sessionUpdate: 'tool_call',
    title: 'enter_plan_mode',
    rawInput: { reason: longReason },
  });
  assert.equal(enterLong.presentation.title.endsWith('...'), true);
  assert.equal(enterLong.presentation.detail, longReason);

  const exitShort = classifyToolCall({
    toolCallId: 'plan_exit_short',
    sessionUpdate: 'tool_call',
    title: 'exit_plan_mode',
    rawInput: { plan: 'Ship hotfix' },
  });
  assert.equal(exitShort.presentation.title, 'Ship hotfix');
  assert.equal(exitShort.presentation.detail, undefined);

  // Unrelated tools with reason/plan fields must NOT be inferred as plan mode tools.
  assert.equal(inferAntigravityToolName({ rawInput: { reason: 'timeout' } }), null);
  assert.equal(inferAntigravityToolName({ rawInput: { plan: 'pro' } }), null);
});

test('call_mcp_tool maps to native BB tool cards instead of command executions', () => {
  assert.ok(CANONICAL_ANTIGRAVITY_TOOLS.has('call_mcp_tool'));
  assert.equal(mapAntigravityToolKind('call_mcp_tool', 'execute'), 'execute');
  assert.equal(mapAntigravityToolKind('call_mcp_tool'), 'other');

  const wireEvent = {
    toolCallId: 'mcp_1',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    status: 'in_progress',
    title: 'MCP Tool ping_demo',
    rawInput: {
      ServerName: 'demo-srv',
      ToolName: 'ping_demo',
      Arguments: { msg: 'hello' },
    },
  };
  assert.deepEqual(toolIdentity(wireEvent), { name: 'call_mcp_tool', kind: 'execute' });
  assert.deepEqual(
    toolIdentity({ toolCallId: 'mcp_1', sessionUpdate: 'tool_call_update', name: 'call_mcp_tool', status: 'completed' }),
    { name: 'call_mcp_tool' },
    'kind-less call_mcp_tool updates must not stamp kind "other" onto an open call during merge',
  );
  const classified = classifyToolCall(wireEvent);
  assert.ok(classified, 'call_mcp_tool must be classified');
  assert.equal(classified.kind, 'tool_use');
  assert.equal(classified.tool, 'ping_demo');
  assert.deepEqual(deltaItemShapeSchema.parse(classified.item), {
    type: 'tool',
    server: 'demo-srv',
    tool: 'ping_demo',
    args: { msg: 'hello' },
  });
  const pres = deltaPresentationSchema.parse(classified.presentation);
  assert.equal(pres.icon.glyph, 'Toolbox');
  assert.deepEqual(pres.label, { pending: 'Calling MCP tool', completed: 'Called MCP tool' });
  assert.equal(pres.title, 'demo-srv / ping_demo');

  // JSON-encoded Arguments string unwraps cleanly; malformed JSON falls back to the raw string.
  const jsonArgs = classifyToolCall({
    toolCallId: 'mcp_2',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    title: 'MCP Tool thread_history_search',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'thread_history_search',
      Arguments: '{"query":"test","limit":1}',
    },
  });
  assert.deepEqual(deltaItemShapeSchema.parse(jsonArgs.item), {
    type: 'tool',
    server: 'bb-bridge',
    tool: 'thread_history_search',
    args: { query: 'test', limit: 1 },
  });
  assert.equal(deltaPresentationSchema.parse(jsonArgs.presentation).title, 'bb-bridge / thread_history_search');

  const malformedArgs = classifyToolCall({
    toolCallId: 'mcp_3',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: {
      ServerName: 'demo-srv',
      ToolName: 'raw_tool',
      Arguments: '{not-json',
    },
  });
  assert.deepEqual(deltaItemShapeSchema.parse(malformedArgs.item), {
    type: 'tool',
    server: 'demo-srv',
    tool: 'raw_tool',
    args: '{not-json',
  });

  // Missing Arguments omits args; empty Arguments preserves {}.
  const noArgs = classifyToolCall({
    toolCallId: 'mcp_4',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    rawInput: { ServerName: 'vitals', ToolName: 'system_status' },
  });
  assert.deepEqual(deltaItemShapeSchema.parse(noArgs.item), {
    type: 'tool',
    server: 'vitals',
    tool: 'system_status',
  });
  const emptyArgs = classifyToolCall({
    toolCallId: 'mcp_5',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    rawInput: { ServerName: 'vitals', ToolName: 'system_status', Arguments: {} },
  });
  assert.deepEqual(deltaItemShapeSchema.parse(emptyArgs.item), {
    type: 'tool',
    server: 'vitals',
    tool: 'system_status',
    args: {},
  });

  // Early partial open before rawInput arrives and bare fallback keep type: "tool" without redundant title.
  const partialOpen = antigravityAcpDialect.classifyToolCall({
    toolCallId: 'mcp_6',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    title: 'MCP Tool ping_demo',
    status: 'in_progress',
    rawInput: {},
  });
  const settledClose = antigravityAcpDialect.classifyToolCall({
    toolCallId: 'mcp_6',
    sessionUpdate: 'tool_call_update',
    name: 'call_mcp_tool',
    kind: 'execute',
    title: 'MCP Tool ping_demo',
    status: 'completed',
    rawInput: { ServerName: 'demo-srv', ToolName: 'ping_demo', Arguments: { msg: 'hi' } },
  });
  assert.equal(partialOpen.item.type, 'tool');
  assert.equal(settledClose.item.type, 'tool');
  assert.equal(deltaPresentationSchema.parse(partialOpen.presentation).title, 'ping_demo');
  assert.equal(deltaPresentationSchema.parse(settledClose.presentation).title, 'demo-srv / ping_demo');

  const bare = classifyToolCall({
    toolCallId: 'mcp_7',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    title: 'call_mcp_tool',
    rawInput: {},
  });
  assert.deepEqual(deltaItemShapeSchema.parse(bare.item), {
    type: 'tool',
    tool: 'call_mcp_tool',
  });
  assert.equal(deltaPresentationSchema.parse(bare.presentation).title, undefined);

  // Overlong or multiline server/tool names stay single-line and bounded.
  const longName = classifyToolCall({
    toolCallId: 'mcp_8',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    rawInput: {
      ServerName: 'server\nwith\tbreaks',
      ToolName: 'x'.repeat(200),
    },
  });
  const longPres = deltaPresentationSchema.parse(longName.presentation);
  assert.ok(longPres.title.length <= 160);
  assert.equal(/\r|\n/.test(longPres.title), false);
  assert.equal(longPres.title.endsWith('...'), true);

  // Structural inference handles unnamed lazy events, never hijacks explicit other tool names or title-only events.
  assert.equal(
    inferAntigravityToolName({
      rawInput: { ServerName: 'github', ToolName: 'list_issues', Arguments: {} },
    }),
    'call_mcp_tool',
  );
  assert.equal(
    inferAntigravityToolName({
      name: 'mcp_github_list_issues',
      rawInput: { ServerName: 'prod', ToolName: 'lint' },
    }),
    null,
  );
  assert.equal(
    inferAntigravityToolName({
      kind: 'execute',
      title: 'MCP Tool ping_demo',
    }),
    null,
  );
  assert.equal(
    inferAntigravityToolName({
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'echo MCP Tool', ServerName: 's', ToolName: 't' },
    }),
    'run_command',
  );

  // Inline image data URLs are scrubbed and oversized Arguments payloads are bounded to 64K.
  const scrubbed = classifyToolCall({
    toolCallId: 'mcp_9',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    rawInput: {
      ServerName: 'paper',
      ToolName: 'upload',
      Arguments: { nested: [{ img: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' }] },
    },
  });
  assert.deepEqual(deltaItemShapeSchema.parse(scrubbed.item).args, {
    nested: [{ img: '[image]' }],
  });

  const oversized = classifyToolCall({
    toolCallId: 'mcp_10',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    rawInput: {
      ServerName: 'paper',
      ToolName: 'write_html',
      Arguments: { html: 'a'.repeat(100_000) },
    },
  });
  const oversizedArgs = deltaItemShapeSchema.parse(oversized.item).args;
  assert.equal(typeof oversizedArgs?.truncated, 'string');
  assert.ok(oversizedArgs.truncated.length < 66_000);
  assert.match(oversizedArgs.truncated, /more characters truncated/);

  // Failed call_mcp_tool populates item.error cleanly.
  const failed = classifyToolCall({
    toolCallId: 'mcp_11',
    sessionUpdate: 'tool_call_update',
    name: 'call_mcp_tool',
    status: 'failed',
    rawInput: { ServerName: 'demo-srv', ToolName: 'ping_demo', Arguments: { msg: 'bad' } },
    content: [{ type: 'content', content: { type: 'text', text: 'MCP server timed out' } }],
  });
  assert.equal(deltaItemShapeSchema.parse(failed.item).error, 'MCP server timed out');
});

test('swarm_worker_result classifies into collapsed native tool cards with read kind and full resultText', () => {
  assert.equal(mapAntigravityToolKind('swarm_worker_result'), 'read');

  const done = classifyToolCall({
    toolCallId: 'antigravity-swarm-result:8',
    sessionUpdate: 'tool_call_update',
    name: 'swarm_worker_result',
    kind: 'read',
    status: 'completed',
    rawInput: { agent: 'ui-ux-auditor', seq: 8, tag: 'done', summary: 'W1 UI audit complete' },
    content: [{ type: 'content', content: { type: 'text', text: '@coordinator [done] W1 UI audit complete\n1. Hole A' } }],
  });
  assert.deepEqual(deltaItemShapeSchema.parse(done.item), {
    type: 'tool',
    tool: 'swarm_worker_result',
    args: { agent: 'ui-ux-auditor', seq: 8, tag: 'done' },
  });
  const donePres = deltaPresentationSchema.parse(done.presentation);
  assert.equal(donePres.label?.completed, 'Swarm worker finished');
  assert.equal(donePres.icon?.glyph, 'CheckCircle2');
  assert.equal(donePres.title, '@ui-ux-auditor · W1 UI audit complete');
  assert.equal(donePres.detail, 'Board #8');

  const blocked = classifyToolCall({
    toolCallId: 'antigravity-swarm-result:9',
    sessionUpdate: 'tool_call_update',
    name: 'swarm_worker_result',
    kind: 'read',
    status: 'completed',
    rawInput: { agent: 'harness', seq: 9, tag: 'blocked', summary: 'Missing fixture' },
  });
  const blockedPres = deltaPresentationSchema.parse(blocked.presentation);
  assert.equal(blockedPres.label?.completed, 'Swarm worker blocked');
  assert.equal(blockedPres.icon?.glyph, 'AlertTriangle');

  // Overlong agent names are capped cleanly in both args and title.
  const longAgent = classifyToolCall({
    toolCallId: 'antigravity-swarm-result:10',
    sessionUpdate: 'tool_call_update',
    name: 'swarm_worker_result',
    kind: 'read',
    status: 'completed',
    rawInput: { agent: 'a'.repeat(500), seq: 10, tag: 'done', summary: 'ok' },
  });
  assert.ok(longAgent.item.args.agent.length <= 64);
  assert.ok(deltaPresentationSchema.parse(longAgent.presentation).title.length <= 120);

  // toolIdentity preserves kind: "read" even when wire kind is omitted, preventing injected-tool binding.
  assert.deepEqual(
    toolIdentity({
      toolCallId: 'antigravity-swarm-result:8',
      sessionUpdate: 'tool_call_update',
      name: 'swarm_worker_result',
    }),
    { name: 'swarm_worker_result', kind: 'read' },
  );
  assert.equal(CANONICAL_ANTIGRAVITY_TOOLS.has('swarm_worker_result'), true);
});

test('antigravityAcpDialect enables deferBridgeTools to stay within agy MCP tool budgets', () => {
  assert.equal(antigravityAcpDialect.deferBridgeTools, true);
});

test('call_mcp_tool unwraps deferred bb-bridge bb_call_tool and bb_search_tools calls with surrogate-safe preview sanitization', () => {
  const objectCall = classifyToolCall({
    toolCallId: 'bb_1',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    title: 'MCP Tool bb_call_tool',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'bb_call_tool',
      Arguments: { name: 'thread_history_search', arguments: { query: 'test', limit: 2 } },
    },
  });
  assert.equal(objectCall.tool, 'thread_history_search');
  assert.deepEqual(deltaItemShapeSchema.parse(objectCall.item), {
    type: 'tool',
    server: 'bb',
    tool: 'thread_history_search',
    args: { query: 'test', limit: 2 },
  });
  const objectPres = deltaPresentationSchema.parse(objectCall.presentation);
  assert.deepEqual(objectPres.label, {
    pending: 'Running thread_history_search',
    completed: 'Ran thread_history_search',
  });
  assert.equal(objectPres.icon.glyph, 'Toolbox');

  // Encoded inner `arguments` JSON string and encoded outer `Arguments` JSON string both unwrap cleanly.
  const encodedInner = classifyToolCall({
    toolCallId: 'bb_2',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'bb_call_tool',
      Arguments: { name: 'brain_show', arguments: '{"path":"projects/demo/project.md"}' },
    },
  });
  assert.deepEqual(deltaItemShapeSchema.parse(encodedInner.item), {
    type: 'tool',
    server: 'bb',
    tool: 'brain_show',
    args: { path: 'projects/demo/project.md' },
  });

  const encodedOuter = classifyToolCall({
    toolCallId: 'bb_3',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'bb_call_tool',
      Arguments: JSON.stringify({ name: 'brain_show', arguments: { path: 'notes/a.md' } }),
    },
  });
  assert.deepEqual(deltaItemShapeSchema.parse(encodedOuter.item), {
    type: 'tool',
    server: 'bb',
    tool: 'brain_show',
    args: { path: 'notes/a.md' },
  });

  // Omitted inner `arguments` defaults to {}.
  const omittedArgs = classifyToolCall({
    toolCallId: 'bb_4',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'bb_call_tool',
      Arguments: { name: 'list_hosts' },
    },
  });
  assert.deepEqual(deltaItemShapeSchema.parse(omittedArgs.item), {
    type: 'tool',
    server: 'bb',
    tool: 'list_hosts',
    args: {},
  });

  // Oversized inner arguments still unwrap to the actual tool, scrub deeply nested data:image URLs,
  // and never split a UTF-16 surrogate pair across the 64 KiB boundary.
  let deep = { img: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' };
  for (let i = 0; i < 20; i++) deep = { nested: deep };
  const deepScrubbed = classifyToolCall({
    toolCallId: 'bb_5',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'bb_call_tool',
      Arguments: { name: 'upload_note', arguments: deep },
    },
  });
  assert.equal(JSON.stringify(deltaItemShapeSchema.parse(deepScrubbed.item).args).includes('data:image/'), false);
  assert.match(JSON.stringify(deltaItemShapeSchema.parse(deepScrubbed.item).args), /\[image\]/);

  const prefixLen = 64 * 1024 - '{"text":"'.length - 1;
  const surrogatePayload = `${'a'.repeat(prefixLen)}😀${'b'.repeat(40)}`;
  const surrogateCall = classifyToolCall({
    toolCallId: 'bb_6',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'bb_call_tool',
      Arguments: {
        name: 'upload_note',
        arguments: { text: surrogatePayload },
      },
    },
  });
  const surrogateItem = deltaItemShapeSchema.parse(surrogateCall.item);
  assert.equal(surrogateItem.server, 'bb');
  assert.equal(surrogateItem.tool, 'upload_note');
  const [head, suffix] = surrogateItem.args.truncated.split('\n…[');
  assert.equal(head.length, 64 * 1024 - 1, 'trailing high surrogate at the 64 KiB boundary must be dropped');
  assert.equal(/[\uD800-\uDBFF]$/.test(head), false);
  assert.match(suffix, /^44 more characters truncated\]$/);

  // Failed deferred bb_call_tool retains item.error on the unwrapped card.
  const failedDeferred = classifyToolCall({
    toolCallId: 'bb_7',
    sessionUpdate: 'tool_call_update',
    name: 'call_mcp_tool',
    kind: 'execute',
    status: 'failed',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'bb_call_tool',
      Arguments: { name: 'brain_show', arguments: { path: 'missing.md' } },
    },
    content: [{ type: 'content', content: { type: 'text', text: 'Record not found' } }],
  });
  assert.deepEqual(deltaItemShapeSchema.parse(failedDeferred.item), {
    type: 'tool',
    server: 'bb',
    tool: 'brain_show',
    args: { path: 'missing.md' },
    error: 'Record not found',
  });

  // Malformed inner arguments, blank name, or non-exact bb-bridge server stay generic MCP cards.
  for (const [rawInput, expectedServer] of [
    [{ ServerName: 'bb-bridge', ToolName: 'bb_call_tool', Arguments: { name: 'brain_show', arguments: 42 } }, 'bb-bridge'],
    [{ ServerName: 'bb-bridge', ToolName: 'bb_call_tool', Arguments: { name: 'brain_show', arguments: '{bad' } }, 'bb-bridge'],
    [{ ServerName: 'bb-bridge', ToolName: 'bb_call_tool', Arguments: { name: '   ', arguments: {} } }, 'bb-bridge'],
    [{ ServerName: 'other-srv', ToolName: 'bb_call_tool', Arguments: { name: 'brain_show', arguments: {} } }, 'other-srv'],
    [{ ServerName: 'bb-bridge_evil', ToolName: 'bb_call_tool', Arguments: { name: 'brain_show', arguments: {} } }, 'bb-bridge_evil'],
    [{ ServerName: 'bb-bridge ', ToolName: 'bb_call_tool', Arguments: { name: 'brain_show', arguments: {} } }, 'bb-bridge'],
  ]) {
    const generic = classifyToolCall({
      toolCallId: 'bb_invalid',
      sessionUpdate: 'tool_call',
      name: 'call_mcp_tool',
      kind: 'execute',
      rawInput,
    });
    const item = deltaItemShapeSchema.parse(generic.item);
    assert.equal(item.tool, 'bb_call_tool');
    assert.equal(item.server, expectedServer);
  }

  // Overlong or multiline deferred tool names stay single-line and bounded in detail and presentation labels.
  const messyDeferred = classifyToolCall({
    toolCallId: 'bb_messy',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'bb_call_tool',
      Arguments: { name: `tool\nwith\t${'x'.repeat(200)}`, arguments: {} },
    },
  });
  const messyPres = deltaPresentationSchema.parse(messyDeferred.presentation);
  assert.ok(messyDeferred.detail.length <= 160);
  assert.equal(/\r|\n/.test(messyDeferred.detail), false);
  assert.equal(messyDeferred.detail.endsWith('...'), true);
  assert.equal(messyPres.label.completed, `Ran ${messyDeferred.detail}`);
  assert.equal(/\r|\n/.test(messyPres.label.completed), false);

  // Repeated malformed data:image prefixes scrub in linear time without catastrophic regex backtracking.
  const startedMs = performance.now();
  const adversarial = classifyToolCall({
    toolCallId: 'bb_perf',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'bb_call_tool',
      Arguments: { name: 'upload_note', arguments: { text: 'data:image/a;'.repeat(10_000) } },
    },
  });
  assert.ok(performance.now() - startedMs < 250, 'image data URL scrubbing must run in linear time');
  assert.equal(deltaItemShapeSchema.parse(adversarial.item).tool, 'upload_note');

  // bb_search_tools on bb-bridge renders with Search icon and Searching bb tools label.
  const searchCall = classifyToolCall({
    toolCallId: 'bb_8',
    sessionUpdate: 'tool_call',
    name: 'call_mcp_tool',
    kind: 'execute',
    title: 'MCP Tool bb_search_tools',
    rawInput: {
      ServerName: 'bb-bridge',
      ToolName: 'bb_search_tools',
      Arguments: { query: 'brain' },
    },
  });
  assert.deepEqual(deltaItemShapeSchema.parse(searchCall.item), {
    type: 'tool',
    server: 'bb',
    tool: 'bb_search_tools',
    args: { query: 'brain' },
  });
  const searchPres = deltaPresentationSchema.parse(searchCall.presentation);
  assert.deepEqual(searchPres.label, { pending: 'Searching bb tools', completed: 'Searched bb tools' });
  assert.equal(searchPres.icon.glyph, 'Search');
});

test('explicit non-canonical event.name is never hijacked by title or rawInput heuristics', () => {
  const collidingCases = [
    {
      label: 'MCP messaging tool with Send message title and Recipient/Message input',
      event: {
        toolCallId: 'mcp_msg_1',
        sessionUpdate: 'tool_call',
        name: 'mcp_slack_send',
        kind: 'other',
        title: 'Send message',
        rawInput: { Recipient: '#ops', Message: 'deploy finished' },
      },
      expectedWithoutName: 'send_message',
    },
    {
      label: 'MCP shell wrapper with command input and run_command title prefix',
      event: {
        toolCallId: 'mcp_cmd_1',
        sessionUpdate: 'tool_call',
        name: 'mcp_ssh_exec',
        kind: 'execute',
        title: 'run_command: uptime',
        rawInput: { command: 'uptime' },
      },
      expectedWithoutName: 'run_command',
    },
    {
      label: 'MCP task tracker with Action=list input',
      event: {
        toolCallId: 'mcp_task_1',
        sessionUpdate: 'tool_call',
        name: 'mcp_jira_tasks',
        kind: 'other',
        rawInput: { Action: 'list' },
      },
      expectedWithoutName: 'manage_task',
    },
    {
      label: 'MCP workflow tool with steps array',
      event: {
        toolCallId: 'mcp_plan_1',
        sessionUpdate: 'tool_call',
        name: 'mcp_workflow_update',
        kind: 'other',
        rawInput: { steps: [{ title: 'Stage 1', status: 'in_progress' }] },
      },
      expectedWithoutName: 'update_steps',
    },
    {
      label: 'MCP document tool with Path and Content',
      event: {
        toolCallId: 'mcp_doc_1',
        sessionUpdate: 'tool_call',
        name: 'mcp_wiki_write',
        kind: 'edit',
        rawInput: { Path: '/docs/guide.md', Content: 'hello' },
      },
      expectedWithoutName: 'write_file',
    },
    {
      label: 'MCP form tool with questions array',
      event: {
        toolCallId: 'mcp_q_1',
        sessionUpdate: 'tool_call',
        name: 'mcp_survey_ask',
        kind: 'other',
        rawInput: { questions: [{ question: 'Ready?' }] },
      },
      expectedWithoutName: 'ask_question',
    },
    {
      label: 'MCP proxy tool with ServerName and ToolName',
      event: {
        toolCallId: 'mcp_proxy_1',
        sessionUpdate: 'tool_call',
        name: 'mcp_router_dispatch',
        kind: 'other',
        rawInput: { ServerName: 'ops', ToolName: 'restart' },
      },
      expectedWithoutName: 'call_mcp_tool',
    },
  ];

  for (const { label, event, expectedWithoutName } of collidingCases) {
    assert.equal(inferAntigravityToolName(event), null, `${label}: inferAntigravityToolName must return null`);
    assert.deepEqual(
      toolIdentity(event),
      { name: event.name, kind: event.kind },
      `${label}: toolIdentity must preserve explicit tool name`,
    );
    assert.equal(
      classifyToolCall(event),
      null,
      `${label}: classifyToolCall must not rewrite explicit MCP tool into native card`,
    );

    // Paired positive control: unnamed or whitespace-only events still fall back to title/rawInput inference.
    const { name: _ignored, ...unnamed } = event;
    assert.equal(inferAntigravityToolName(unnamed), expectedWithoutName, `${label}: unnamed control`);
    assert.equal(
      inferAntigravityToolName({ ...unnamed, name: '   ' }),
      expectedWithoutName,
      `${label}: whitespace-only name control`,
    );
  }

  // Canonical spaced/capitalized names still normalize directly.
  assert.equal(
    inferAntigravityToolName({ toolCallId: 'spaced_1', sessionUpdate: 'tool_call', name: 'Ask Question' }),
    'ask_question',
  );
});

test('antigravityModelSupportFromSessionModels declares per-model reasoning support from session/new availableModels', () => {
  assert.equal(antigravityAcpDialect.modelSupportFromSessionModels, antigravityModelSupportFromSessionModels);

  const support = antigravityModelSupportFromSessionModels({
    currentModelId: 'gemini-4-neon-high',
    availableModels: [
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
      { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
      { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
      { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
      { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
      { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
      { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
      { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
      { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
      { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
      { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
      { modelId: 'future-pro-high', name: 'Future Pro (High)' },
      { modelId: 'future-pro-max', name: 'Future Pro (Max)' },
      { modelId: 'future-pro-low', name: 'Future Pro (Low)' },
    ],
  });

  assert.deepEqual(support.get('gemini-4-neon'), {
    reasoningDiscovery: 'known',
    defaultReasoningEffort: 'high',
    supportedServiceTiers: [],
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', label: 'Low', description: 'Low' },
      { reasoningEffort: 'medium', label: 'Medium', description: 'Medium' },
      { reasoningEffort: 'high', label: 'High', description: 'High' },
      { reasoningEffort: 'xhigh', label: 'Extra', description: 'Extra' },
    ],
  });

  assert.deepEqual(support.get('gemini-4-carbon'), {
    reasoningDiscovery: 'known',
    defaultReasoningEffort: 'medium',
    supportedServiceTiers: [],
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', label: 'Low', description: 'Low' },
      { reasoningEffort: 'medium', label: 'Medium', description: 'Medium' },
      { reasoningEffort: 'high', label: 'High', description: 'High' },
    ],
  });

  assert.deepEqual(support.get('claude-opus-5-5'), {
    reasoningDiscovery: 'known',
    defaultReasoningEffort: 'medium',
    supportedServiceTiers: [],
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', label: 'Low', description: 'Low' },
      { reasoningEffort: 'medium', label: 'Medium', description: 'Medium' },
      { reasoningEffort: 'high', label: 'High', description: 'High' },
    ],
  });

  assert.deepEqual(support.get('future-pro'), {
    reasoningDiscovery: 'known',
    defaultReasoningEffort: 'high',
    supportedServiceTiers: [],
    supportedReasoningEfforts: [
      { reasoningEffort: 'low', label: 'Low', description: 'Low' },
      { reasoningEffort: 'high', label: 'High', description: 'High' },
      { reasoningEffort: 'max', label: 'Max', description: 'Max' },
    ],
  });

  for (const fixedId of ['gemini-pro-orchestrator-neon', 'gemini-pro-orchestrator', 'gpt-oss-120b-medium']) {
    assert.deepEqual(support.get(fixedId), {
      reasoningDiscovery: 'known',
      defaultReasoningEffort: 'medium',
      supportedServiceTiers: [],
      supportedReasoningEfforts: [],
    }, fixedId);
  }
  assert.equal(support.has('gpt-oss-120b'), false, 'singleton suffixed model must not be split into a synthetic family');

  // An unsuffixed model sharing a prefix with a singleton suffixed model still registers as fixed-effort.
  const coexisting = antigravityModelSupportFromSessionModels({
    availableModels: [
      { modelId: 'alpha-mini' },
      { modelId: 'alpha-mini-medium' },
    ],
  });
  assert.deepEqual(coexisting.get('alpha-mini'), {
    reasoningDiscovery: 'known',
    defaultReasoningEffort: 'medium',
    supportedServiceTiers: [],
    supportedReasoningEfforts: [],
  });
  assert.deepEqual(coexisting.get('alpha-mini-medium'), {
    reasoningDiscovery: 'known',
    defaultReasoningEffort: 'medium',
    supportedServiceTiers: [],
    supportedReasoningEfforts: [],
  });

  // Malformed or empty inputs fail closed to an empty map.
  assert.equal(antigravityModelSupportFromSessionModels(null).size, 0);
  assert.equal(antigravityModelSupportFromSessionModels({}).size, 0);
  assert.equal(antigravityModelSupportFromSessionModels({ availableModels: [{ modelId: '' }, null] }).size, 0);
});
