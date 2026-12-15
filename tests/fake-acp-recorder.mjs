// What: a minimal fake ACP agent that records every message it receives, for the proxy process test.
// Why: proves the proxy, run as a separate process, rewrites what agy receives.
// Design notes: appends each received line to the file named in RECORD_FILE; answers only what the test needs.
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';

const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const bridgeTest = Boolean(process.env.AGY_TEST_SPAWNS);
const sessionId = process.env.AGY_TEST_MODEL_DISCOVERY === '1'
  ? randomUUID()
  : bridgeTest
    ? '9a6a33d2-0afa-4caa-9e67-30de71f632d5'
    : 'rec-session';
function flag(names, fallback) {
  for (const name of names) {
    const index = process.argv.indexOf(name, 2);
    if (index >= 0 && process.argv[index + 1] !== undefined) return process.argv[index + 1];
  }
  return fallback;
}
const geminiDir = resolve(homedir(), flag(['--gemini_dir', '--gemini-dir'], '.gemini'));
const appData = flag(['--app_data_dir', '--app-data-dir'], 'antigravity-cli');
const appDataDir = isAbsolute(appData) ? appData : join(geminiDir, appData);
let stepIndex = 0;
let prompts = 0;
let pendingSteerPromptId = null;
if (bridgeTest) appendFileSync(process.env.AGY_TEST_SPAWNS, appDataDir + '\n');
if (process.env.AGY_TEST_BOOTSTRAP_RECORD) {
  appendFileSync(process.env.AGY_TEST_BOOTSTRAP_RECORD, JSON.stringify({
    args: process.argv.slice(2), cwd: process.cwd(),
    electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null,
  }) + '\n');
}

createInterface({ input: process.stdin }).on('line', line => {
  if (process.env.RECORD_FILE) appendFileSync(process.env.RECORD_FILE, line + '\n');
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      ...(process.env.AGY_TEST_SYSTEM_PROMPT_CAPABILITY === '1'
        ? { _meta: { antigravity: { systemPrompt: { append: true } } } }
        : {}),
    },
    ...(process.env.AGY_TEST_BOOTSTRAP_RECORD
      ? { authMethods: ['oauth-personal', 'oauth-business', 'gemini-api-key', 'agent-platform'].map(id => ({ id, name: id })) }
      : {}),
    _meta: { electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null },
  } });
  if (m.method === 'authenticate') send({ jsonrpc: '2.0', id: m.id, result: {} });
  if (m.method === 'session/new') {
    if (process.env.AGY_TEST_MODEL_DISCOVERY === '1') {
      mkdirSync(join(appDataDir, 'conversations'), { recursive: true });
      mkdirSync(join(appDataDir, 'brain', sessionId, '.user_uploaded'), { recursive: true });
      mkdirSync(join(appDataDir, 'brain', sessionId, 'scratch'), { recursive: true });
      const db = new DatabaseSync(join(appDataDir, 'conversations', `${sessionId}.db`));
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('CREATE TABLE trajectory_meta (trajectory_id text, cascade_id text)');
      db.exec('CREATE TABLE steps (idx integer PRIMARY KEY)');
      db.close();
      send({
        jsonrpc: '2.0',
        id: m.id,
        result: {
          sessionId,
          models: {
            currentModelId: 'gemini-4-neon-high',
            availableModels: [
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
              { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
              { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
              { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
              { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
              { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
              { modelId: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
              { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
            ],
          },
          configOptions: [
            {
              id: 'model',
              category: 'model',
              name: 'Model',
              type: 'select',
              currentValue: 'gemini-4-neon',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
                { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
                { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
                { value: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
              ],
            },
            {
              id: 'thought_level',
              category: 'thought_level',
              name: 'Thought Level',
              type: 'select',
              currentValue: 'high',
              options: [
                { value: 'low', name: 'Low' },
                { value: 'medium', name: 'Medium' },
                { value: 'high', name: 'High' },
                { value: 'xhigh', name: 'Extra' },
              ],
            },
          ],
        },
      });
    } else {
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId } });
    }
  }
  if (['session/resume', 'session/load'].includes(m.method)) {
    if (process.env.AGY_TEST_FAIL_RESUME === '1') {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32002, message: 'trajectory not found' } });
    } else {
      send({ jsonrpc: '2.0', id: m.id, result: {} });
    }
  }
  if (m.method === 'session/close') send({ jsonrpc: '2.0', id: m.id, result: {} });
  if (m.method === 'session/cancel' && pendingSteerPromptId !== null) {
    const id = pendingSteerPromptId;
    pendingSteerPromptId = null;
    send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    return;
  }
  if (m.method === 'session/prompt') {
    if (process.env.AGY_TEST_STEER_STREAM === '1') {
      if (++prompts === 1) {
        pendingSteerPromptId = m.id;
        send({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'half written reply' } },
        } });
      } else {
        send({ jsonrpc: '2.0', method: 'session/update', params: {
          sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fresh reply after steer' } },
        } });
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      }
      return;
    }
    if (process.env.AGY_TEST_LAZY_MCP === '1') {
      const rawInput = { Arguments: { msg: 'hello' }, ServerName: 'demo-srv', ToolName: 'ping_demo' };
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_lazy_mcp_1',
          name: 'call_mcp_tool',
          args: rawInput,
          status: 'in_progress',
          kind: 'execute',
          title: 'MCP Tool ping_demo',
          rawInput,
        },
      } });
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_lazy_mcp_1',
          name: 'call_mcp_tool',
          status: 'completed',
          title: 'MCP Tool ping_demo',
          content: [{ type: 'content', content: { type: 'text', text: '{"pong":"hello"}' } }],
        },
      } });
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (process.env.AGY_TEST_BUSY_ONCE === '1') {
      if (++prompts === 1) {
        send({ jsonrpc: '2.0', id: m.id, error: {
          code: -32603, message: 'executor has not processed the previous input yet',
        } });
      } else {
        send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
      }
      return;
    }
    if (bridgeTest && (++stepIndex === 1 || m.params.prompt.some(block => block.text === 'auto-checkpoint'))) {
      const path = join(appDataDir, 'brain', sessionId, '.system_generated', 'logs', 'transcript.jsonl');
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, JSON.stringify({
        type: 'CHECKPOINT', status: 'DONE', step_index: stepIndex, input_tokens: 50000, output_tokens: 2000,
      }) + '\n');
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId, update: { sessionUpdate: 'usage_update', used: 20000, size: 100000 },
      } });
    }
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
  }
});
