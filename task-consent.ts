// Read BB's accepted input and the Agents consent record independently. No
// agent output, workspace file, prompt prefix or free-text claim grants access.
import { createHash } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { readBoundedRegularFile } from "./runtime-primitives.ts";

interface ConsentCheck {
  threadId?: string;
  cwd?: string;
  command: string;
  provider: "antigravity-plus" | "pi";
}

interface Choice {
  id: string;
  from: { kind: string; task: string };
  state: string;
  usedFor?: string;
  chosen?: { option: number; at: string };
  action?: string;
  options: { consent?: boolean; label: string }[];
  question: string;
}

const TTL_MS = 15 * 60_000;

// Synchronous lookup keeps approval and the dispatch of the classifier in
// one turn of the event loop. Missing SQLite, remote workers, older schemas,
// unbound tasks and malformed records all yield *no* consent.
export interface TaskConsent {
  exact: boolean;
  // Only for the untrusted portion of a loopback classification request.
  action: string;
}

export function claimTaskConsent(
  input: ConsentCheck,
  root = process.env.BB_DATA_DIR || join(homedir(), ".bb"),
  now = Date.now(),
): TaskConsent | undefined {
  const { threadId, cwd, command, provider } = input;
  if (!threadId || !/^thr_[a-z0-9_-]+$/i.test(threadId) || !cwd || !isAbsolute(cwd) ||
      !isAbsolute(root) || !command || command.length > 4096 || /[\r\n]/.test(command)) return undefined;
  let db: DatabaseSync | undefined;
  try {
    const sqlite = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite") | undefined;
    if (!sqlite) return undefined;
    db = new sqlite.DatabaseSync(join(root, "bb.db"), { readOnly: true });
    const row = db.prepare(`
      SELECT json_extract(m.metadata_json,'$.agent') AS agent,
             json_extract(m.metadata_json,'$.task') AS task, e.path AS cwd,
             r.created_at AS sent, json_extract(r.data,'$.input[0].text') AS answer
      FROM threads t JOIN environments e ON e.id=t.environment_id
      JOIN thread_plugin_metadata m ON m.thread_id=t.id AND m.plugin_id='agents'
      JOIN events r ON r.thread_id=t.id AND r.type='client/turn/requested'
      WHERE t.id=? AND t.provider_id=? AND t.origin_plugin_id='agents'
        AND t.deleted_at IS NULL AND t.archived_at IS NULL
        AND json_extract(m.metadata_json,'$.role')='worker'
        AND r.sequence=(SELECT max(sequence) FROM events WHERE thread_id=t.id AND type='client/turn/requested')
        AND r.created_at BETWEEN ? AND ?
        AND json_extract(r.data,'$.initiator')='user'
        AND json_extract(r.data,'$.originPluginId')='agents'
        AND json_extract(r.data,'$.senderUserId')=t.created_by_user_id
        AND json_extract(r.data,'$.senderThreadId') IS NULL
        AND EXISTS (SELECT 1 FROM events a WHERE a.thread_id=t.id AND a.type='turn/input/accepted'
          AND a.sequence>r.sequence AND json_extract(a.data,'$.clientRequestId')=json_extract(r.data,'$.requestId')
          AND NOT EXISTS (SELECT 1 FROM events f WHERE f.thread_id=t.id AND f.sequence>a.sequence
              AND f.type IN ('turn/completed','system/thread/interrupted','turn/started')))
    `).get(threadId, provider, now - TTL_MS, now);
    if (!row || typeof row.agent !== "string" || !/^[a-z0-9_-]+$/i.test(row.agent) ||
        typeof row.task !== "string" || !/^t_[a-z0-9_-]+$/i.test(row.task) ||
        typeof row.cwd !== "string" || realpathSync(row.cwd) !== realpathSync(cwd) ||
        typeof row.answer !== "string" || typeof row.sent !== "number") return undefined;
    const dir = join(root, "agents", row.agent);
    if (realpathSync(dir) !== join(realpathSync(root), "agents", row.agent)) return undefined;
    const file = readBoundedRegularFile(join(dir, "exchanges.json"), 4 * 1024 * 1024);
    if (!file.ok) return undefined;
    const choices: Choice[] = JSON.parse(file.content)?.choices;
    if (!Array.isArray(choices)) return undefined;
    const choice = choices.reverse().find(c => c.from?.kind === "task" && c.from.task === row.task);
    if (!choice || choice.state !== "chosen" || choice.usedFor || !choice.chosen ||
        !Number.isInteger(choice.chosen.option) || typeof choice.action !== "string" ||
        !choice.action.trim() || choice.action.length > 2000 ||
        !/^c_[a-z0-9_-]+$/i.test(choice.id)) return undefined;
    const option = choice.options[choice.chosen.option];
    const at = Date.parse(choice.chosen.at);
    if (option?.consent !== true || !Number.isFinite(at) || at > row.sent || row.sent - at > 60_000 || now - at > TTL_MS) return undefined;
    const tap = "«" + option.label + "» — tapped in the chat as the answer to: «" + choice.question +
      "»\nThis approves exactly: «" + choice.action + "»";
    const start = row.answer.indexOf("\n");
    if (start < 0 || !row.answer.startsWith("The user's answer, word for word (") ||
        !row.answer.slice(start + 1).startsWith(tap)) return undefined;
    // A natural-language scope can inform classification in this accepted
    // turn only. Never promote it to a reusable exact or blanket grant.
    if (choice.action !== command) {
      return { exact: false, action: choice.action };
    }
    // At most once even across process restarts. Store no text or identifiers.
    const key = createHash("sha256").update(JSON.stringify([row.agent, choice.id])).digest("hex");
    const claims = join(root, "plugin-data", "bb-plugin-antigravity-plus", "consent-claims");
    mkdirSync(claims, { recursive: true, mode: 0o700 });
    if (realpathSync(claims) !== join(realpathSync(root), "plugin-data", "bb-plugin-antigravity-plus", "consent-claims")) return undefined;
    writeFileSync(join(claims, key), "", { flag: "wx", mode: 0o600 });
    return { exact: true, action: choice.action };
  } catch {
    return undefined;
  } finally {
    db?.close();
  }
}
