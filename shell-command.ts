import { basename } from "node:path";

/**
 * Pure, zero-I/O, quote-aware POSIX/zsh shell parser shared by static rules,
 * Layer 1 Hard Pre-Gate, and Layer 5 CODE_FACTS extraction.
 */

export interface ShellToken {
  raw: string;
  value: string;
  quoted: "none" | "single" | "double" | "mixed";
}

export interface ShellRedirection {
  fd?: string;
  op: ">" | ">>" | "<" | "<<" | "<<-" | ">&" | "<&" | "<>" | ">|";
  target: string;
  safeNullOrStdErr: boolean;
}

export interface ShellEnvAssignment {
  name: string;
  value: string;
  safe: boolean;
}

export type SegmentConnector = "start" | "and" | "or" | "semi" | "pipe" | "newline";

export interface ParsedShellSegment {
  raw: string;
  connectorBefore: SegmentConnector;
  envAssignments: ShellEnvAssignment[];
  tokens: ShellToken[];
  executable: string;
  rawExecutable: string;
  args: ShellToken[];
  redirections: ShellRedirection[];
  hasUnsafeExpansion: boolean;
  hasUnsafeMeta: boolean;
  hasUnsafeEnv: boolean;
  hasHeredoc: boolean;
  isInterpreter: boolean;
}

export interface ParsedShellCommand {
  ok: boolean;
  raw: string;
  shellPart: string;
  hasLiteralHeredoc: boolean;
  hasInterpreterHeredoc: boolean;
  isLiteralReviewComment: boolean;
  segments: ParsedShellSegment[];
}

export const SAFE_ENV_VAR_NAMES = new Set([
  "NOTION_API_VERSION",
  "CI",
  "TZ",
  "LANG",
  "NO_COLOR",
  "FORCE_COLOR",
  "TERM",
  "DEBUG",
  "PORT",
  "NODE_ENV",
  "XDG_CACHE_HOME",
  "UV_CACHE_DIR",
  "WAIT_MIN",
  "BETA_DIR",
]);

const INTERPRETER_BASENAME_RE = /^(?:python\d*(?:\.\d+)*|node|bun|deno|bash|sh|zsh|dash|ksh|ruby|perl|osascript|php)$/i;
const LEADING_ENV_ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(?:'[^']*'|"[^"$`\\]*"|[^\s'"`$\\]+)\s+/;
const ENV_TOKEN_RE = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

export function isSafeEnvVarName(name: string): boolean {
  return SAFE_ENV_VAR_NAMES.has(name) || name.startsWith("LC_");
}

export function isInterpreterExecutable(name: string): boolean {
  return INTERPRETER_BASENAME_RE.test(name);
}

/**
 * Quote-aware detector for active POSIX/zsh shell expansions and glob qualifiers:
 * - Inside single quotes ('...'): nothing expands (even backslashes are literal).
 * - Inside double quotes ("..."): unescaped `...`, $(...), ${...} expand; backslash
 *   escapes the next character (so \` and \$ are literal, while \\` is an escaped
 *   backslash followed by an active unescaped backtick).
 * - Outside quotes: unescaped `, $(, ${, $', <(, >(, =(, *( are unsafe.
 * - Unbalanced quotes or trailing dangling backslash fail closed (return true).
 */
export function hasUnsafeShellExpansion(text: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "`") return true;
      if (ch === "$" && (next === "(" || next === "{")) return true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "`") return true;
    if (ch === "$" && (next === "(" || next === "{" || next === "'")) return true;
    if ((ch === "<" || ch === ">" || ch === "=" || ch === "*") && next === "(") return true;
  }
  return quote !== null || escaped;
}

export function stripLeadingEnvAssignments(command: string): string {
  let rest = command.trimStart();
  for (let i = 0; i < 16; i++) {
    const match = LEADING_ENV_ASSIGN_RE.exec(rest);
    if (!match || !isSafeEnvVarName(match[1])) break;
    rest = rest.slice(match[0].length).trimStart();
  }
  return rest;
}

/**
 * Finds an unquoted single-quoted heredoc operator `<<'DELIM'` or `<<-'DELIM'`
 * outside single quotes, double quotes, and `#` comments.
 */
function findUnquotedSingleQuotedHeredoc(line: string): { delim: string; stripTabs: boolean } | undefined {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "#") break;
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "<" && line[i + 1] === "<") {
      const match = /^<<(-?)\s*'([A-Za-z_][A-Za-z0-9_]*)'/.exec(line.slice(i));
      if (match) {
        return { stripTabs: match[1] === "-", delim: match[2] };
      }
      // Unquoted or double-quoted heredoc (<<EOF or <<"EOF") is NOT literal — bail out.
      return undefined;
    }
  }
  return undefined;
}

/**
 * Strips literal bodies of valid single-quoted heredocs (`<<'EOF'` / `<<-'EOF'`).
 * Returns `undefined` if a heredoc is unclosed (fail-closed).
 */
export function stripSingleQuotedHeredocBodies(command: string): string | undefined {
  const lines = command.split("\n");
  if (lines.length <= 1) return command;
  const out: string[] = [];
  let active: { delim: string; stripTabs: boolean } | null = null;
  for (const line of lines) {
    if (active !== null) {
      const candidate = active.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate === active.delim) active = null;
      continue;
    }
    out.push(line);
    const found = findUnquotedSingleQuotedHeredoc(line);
    if (found) active = found;
  }
  if (active !== null) return undefined;
  return out.join("\n");
}

/**
 * Checks whether a command is strictly a literal `bb tasks comment KEY ...` review comment
 * with either a single-quoted/safe-double-quoted `--body`, a single-quoted `--body-file - <<'EOF'`,
 * or `--body "$(cat <<'EOF'\n...\nEOF\n)"` and zero trailing commands.
 */
export function literalReviewComment(command: string): boolean {
  const lines = command.split("\n");
  const header = /^bb tasks comment [A-Za-z]+-\d+ (--body-file - |--body "\$\(cat )<<'([A-Za-z_][A-Za-z0-9_]*)'$/.exec(lines[0]);
  if (header) {
    const wrapped = header[1].startsWith("--body ");
    const end = lines.length - (wrapped ? 2 : 1);
    return end > 0 && lines.indexOf(header[2]) === end && (!wrapped || lines[end + 1] === ')"');
  }
  const m = /^bb tasks comment [A-Za-z]+-\d+ --body (.+)$/s.exec(command);
  return !!m && (/^'[^']*'$/.test(m[1]) || /^"(?:[^"`$\\]|\\[`"\\$])*"$/.test(m[1]));
}

/**
 * Splits a shell command line on top-level `&&`, `||`, `;`, `|`, and `\n` outside quotes.
 * Preserves the connector before each segment.
 * Returns `undefined` on unbalanced quotes, trailing backslash, or ANSI-C `$'...'` quoting.
 */
export function splitShellSegmentsWithConnectors(
  commandLine: string,
): Array<{ raw: string; connectorBefore: SegmentConnector }> | undefined {
  const segments: Array<{ raw: string; connectorBefore: SegmentConnector }> = [];
  let current = "";
  let connectorBefore: SegmentConnector = "start";
  let quote: "'" | '"' | null = null;
  let escaped = false;

  const flush = (nextConnector: SegmentConnector) => {
    const trimmed = current.trim();
    if (trimmed) {
      segments.push({ raw: trimmed, connectorBefore });
      connectorBefore = nextConnector;
    } else if (nextConnector !== "newline") {
      // Preserve explicit connector if skipping blank/comment segment
      connectorBefore = nextConnector;
    }
    current = "";
  };

  for (let i = 0; i < commandLine.length; i++) {
    const ch = commandLine[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      // POSIX line continuation: `\<newline>` outside single quotes joins lines transparently.
      if (commandLine[i + 1] === "\n") {
        i++;
        continue;
      }
      if (commandLine[i + 1] === "\r" && commandLine[i + 2] === "\n") {
        i += 2;
        continue;
      }
      current += ch;
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "$" && commandLine[i + 1] === "'") return undefined;
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = commandLine[i + 1];
    // Preserve `2>&1` / `>&1` / `<&0` so `&` isn't misread
    if (ch === "&" && next === "&") {
      flush("and");
      i++;
      continue;
    }
    if (ch === "|" && next === "|") {
      flush("or");
      i++;
      continue;
    }
    if (ch === ";") {
      flush("semi");
      continue;
    }
    if (ch === "|") {
      flush("pipe");
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      flush("newline");
      continue;
    }
    current += ch;
  }
  if (quote !== null || escaped) return undefined;
  if (current.trim()) segments.push({ raw: current.trim(), connectorBefore });
  return segments;
}

export function splitShellSegments(commandLine: string): string[] | undefined {
  const parts = splitShellSegmentsWithConnectors(commandLine);
  return parts ? parts.map(p => p.raw) : undefined;
}

/**
 * Quote-aware POSIX tokenizer for a single segment. Extracts tokens, leading env assignments,
 * redirections, and shell metacharacter flags cleanly.
 */
function tokenizeSegment(raw: string, connectorBefore: SegmentConnector): ParsedShellSegment {
  const tokens: ShellToken[] = [];
  const redirections: ShellRedirection[] = [];
  let hasUnsafeMeta = false;
  let hasHeredoc = false;

  const hasUnsafeExpansion = hasUnsafeShellExpansion(raw);

  // Strip trailing unquoted `# comment` only at token boundary (whitespace before `#`)
  let i = 0;
  const len = raw.length;

  const skipWs = () => {
    while (i < len && (raw[i] === " " || raw[i] === "\t")) i++;
  };

  const readWord = (): ShellToken | undefined => {
    skipWs();
    if (i >= len) return undefined;
    const start = i;
    let value = "";
    let sawSingle = false;
    let sawDouble = false;
    let sawUnquoted = false;
    let quote: "'" | '"' | null = null;
    let escaped = false;

    while (i < len) {
      const ch = raw[i];
      if (escaped) {
        value += ch;
        escaped = false;
        i++;
        continue;
      }
      if (quote === "'") {
        if (ch === "'") {
          quote = null;
        } else {
          value += ch;
        }
        i++;
        continue;
      }
      if (ch === "\\") {
        if (quote === '"') {
          const next = raw[i + 1];
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            escaped = true;
            i++;
            continue;
          }
          value += ch;
          i++;
          continue;
        }
        escaped = true;
        sawUnquoted = true;
        i++;
        continue;
      }
      if (quote === '"') {
        if (ch === '"') {
          quote = null;
        } else {
          value += ch;
        }
        i++;
        continue;
      }
      // Unquoted
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") break;
      if (ch === ">" || ch === "<" || ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === "&") break;
      if (ch === "'" || ch === '"') {
        quote = ch;
        if (ch === "'") sawSingle = true;
        else sawDouble = true;
        i++;
        continue;
      }
      if (ch === "$" && raw[i + 1] === "'") {
        hasUnsafeMeta = true;
      }
      sawUnquoted = true;
      value += ch;
      i++;
    }

    if (quote !== null || escaped) {
      hasUnsafeMeta = true;
    }
    const rawSlice = raw.slice(start, i);
    if (!rawSlice) return undefined;
    let quoted: ShellToken["quoted"] = "none";
    if (sawSingle && !sawDouble && !sawUnquoted) quoted = "single";
    else if (sawDouble && !sawSingle && !sawUnquoted) quoted = "double";
    else if (sawSingle || sawDouble) quoted = "mixed";
    return { raw: rawSlice, value, quoted };
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = raw[i];

    // Unquoted `#` at start of word starts a shell comment to end of line
    if (ch === "#") {
      break;
    }

    // Subshell / brace group / backgrounding -> unsafe meta
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === "&" || ch === "\n" || ch === "\r") {
      hasUnsafeMeta = true;
      i++;
      continue;
    }

    // Check optional numeric fd prefix before redirection (e.g., `2>/dev/null`, `2>&1`, `1>&2`)
    let fd: string | undefined;
    const fdMatch = /^(\d+)(?=[<>])/.exec(raw.slice(i));
    if (fdMatch) {
      fd = fdMatch[1];
      i += fd.length;
    }

    if (raw[i] === ">" || raw[i] === "<") {
      const rest = raw.slice(i);
      let op: ShellRedirection["op"];
      if (rest.startsWith("<<-")) {
        op = "<<-";
        i += 3;
      } else if (rest.startsWith("<<")) {
        op = "<<";
        i += 2;
      } else if (rest.startsWith(">>")) {
        op = ">>";
        i += 2;
      } else if (rest.startsWith(">&")) {
        op = ">&";
        i += 2;
      } else if (rest.startsWith("<&")) {
        op = "<&";
        i += 2;
      } else if (rest.startsWith("<>")) {
        op = "<>";
        i += 2;
      } else if (rest.startsWith(">|")) {
        op = ">|";
        i += 2;
      } else if (rest[0] === ">") {
        op = ">";
        i += 1;
      } else {
        op = "<";
        i += 1;
      }

      const targetTok = readWord();
      const target = targetTok?.value ?? "";

      let safeNullOrStdErr = false;
      if (op === ">" && fd === "2" && target === "/dev/null") {
        safeNullOrStdErr = true;
      } else if (op === ">&" && fd === "2" && target === "1") {
        safeNullOrStdErr = true;
      } else if (op === "<" && !fd && target === "/dev/null") {
        safeNullOrStdErr = true;
      } else if ((op === "<<" || op === "<<-") && !fd && targetTok?.quoted === "single" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(target)) {
        safeNullOrStdErr = true;
        hasHeredoc = true;
      } else {
        hasUnsafeMeta = true;
      }

      redirections.push({ ...(fd ? { fd } : {}), op, target, safeNullOrStdErr });
      continue;
    }

    const tok = readWord();
    if (tok) tokens.push(tok);
    else i++;
  }

  // Peel leading env assignments (`KEY=VALUE cmd ...`)
  const envAssignments: ShellEnvAssignment[] = [];
  let cmdStart = 0;
  while (cmdStart < tokens.length) {
    const tok = tokens[cmdStart];
    if (tok.quoted === "single" || tok.quoted === "double") break;
    const m = ENV_TOKEN_RE.exec(tok.value);
    if (!m) break;
    const name = m[1];
    const value = m[2];
    const safe = isSafeEnvVarName(name) && !hasUnsafeShellExpansion(tok.raw);
    envAssignments.push({ name, value, safe });
    cmdStart++;
  }

  const cmdTokens = tokens.slice(cmdStart);
  const rawExecutable = cmdTokens[0]?.value ?? "";
  const executable = rawExecutable ? basename(rawExecutable) : "";
  const args = cmdTokens.slice(1);
  const hasUnsafeEnv = envAssignments.some(e => !e.safe);

  return {
    raw,
    connectorBefore,
    envAssignments,
    tokens: cmdTokens,
    executable,
    rawExecutable,
    args,
    redirections,
    hasUnsafeExpansion,
    hasUnsafeMeta,
    hasUnsafeEnv,
    hasHeredoc,
    isInterpreter: isInterpreterExecutable(executable),
  };
}

export function parseShellCommand(commandLine: string): ParsedShellCommand {
  const raw = commandLine.trim();
  if (!raw) {
    return {
      ok: false,
      raw,
      shellPart: "",
      hasLiteralHeredoc: false,
      hasInterpreterHeredoc: false,
      isLiteralReviewComment: false,
      segments: [],
    };
  }

  const isLiteralReview = literalReviewComment(raw);
  const stripped = stripSingleQuotedHeredocBodies(raw);
  if (stripped === undefined) {
    return {
      ok: false,
      raw,
      shellPart: raw,
      hasLiteralHeredoc: false,
      hasInterpreterHeredoc: false,
      isLiteralReviewComment: isLiteralReview,
      segments: [],
    };
  }

  const hasLiteralHeredoc = stripped !== raw;
  const rawSegments = splitShellSegmentsWithConnectors(stripped);
  if (!rawSegments || rawSegments.length === 0) {
    return {
      ok: false,
      raw,
      shellPart: stripped,
      hasLiteralHeredoc,
      hasInterpreterHeredoc: false,
      isLiteralReviewComment: isLiteralReview,
      segments: [],
    };
  }
  const segments = rawSegments.map(s => tokenizeSegment(s.raw, s.connectorBefore));
  const hasInterpreterHeredoc =
    hasLiteralHeredoc &&
    segments.some(seg => {
      if (!seg.hasHeredoc) return false;
      if (seg.isInterpreter) return true;
      if (seg.executable === "env") {
        return seg.args.some(a => !a.value.startsWith("-") && !a.value.includes("=") && isInterpreterExecutable(basename(a.value)));
      }
      if (seg.executable === "uv" && seg.args[0]?.value === "run") {
        return seg.args.slice(1).some(a => a.quoted === "none" && isInterpreterExecutable(basename(a.value)));
      }
      return false;
    });

  return {
    ok: true,
    raw,
    shellPart: stripped,
    hasLiteralHeredoc,
    hasInterpreterHeredoc,
    isLiteralReviewComment: isLiteralReview,
    segments,
  };
}

/**
 * Produces a strictly privacy-safe short command head for audit logs (ONLY executable/subcommand
 * names like "uv run", "git push", "bb tasks comment" — NEVER arguments, paths, or data).
 */
export function summarizeCommandHead(commandLine: string): string {
  const parsed = parseShellCommand(commandLine);
  if (!parsed.segments.length) return "unparsed";
  const heads: string[] = [];
  for (const seg of parsed.segments.slice(0, 3)) {
    const exe = seg.executable;
    if (!exe || !/^[A-Za-z0-9._+-]{1,32}$/.test(exe)) {
      heads.push("cmd");
      continue;
    }
    const parts = [exe];
    // Include at most 2 safe subcommand words for multi-level CLIs (bb/uv/gh), 1 for git/others
    const maxParts = exe === "bb" || exe === "uv" || exe === "gh" ? 3 : 2;
    for (let idx = 0; idx < seg.args.length && parts.length < maxParts; idx++) {
      const arg = seg.args[idx];
      const v = arg.value;
      // Skip `git -C <dir>` or `git --no-pager` to reach the subcommand
      if (exe === "git" && (v === "-C" || v === "-c")) {
        idx++;
        continue;
      }
      if (exe === "git" && v === "--no-pager") {
        continue;
      }
      if (arg.quoted !== "none" || v.startsWith("-") || v.includes("/") || v.includes(".") || /\d/.test(v)) {
        break;
      }
      if (/^[a-z][a-z0-9-]{1,20}$/.test(v)) {
        parts.push(v);
      } else {
        break;
      }
    }
    heads.push(parts.join(" "));
  }
  return heads.join(" && ").slice(0, 48);
}

/** `cd` target the shell cannot resolve elsewhere (no `~`, `$`, `..`, globs, flags), else undefined. */
export function literalCdTarget(seg: ParsedShellSegment): string | undefined {
  if (seg.executable !== "cd" || seg.args.length !== 1 || seg.envAssignments.length > 0) return undefined;
  if (seg.hasUnsafeExpansion || seg.hasUnsafeMeta) return undefined;
  const target = seg.args[0].value;
  if (!target || /^[-+=]|[~$`*?[\]{}<>()]|(?:^|\/)\.\.(?:\/|$)/.test(target)) return undefined;
  return target;
}

const CWD_OPAQUE_RE = /^(?:[({]|(?:pushd|popd|chdir|builtin|command|source|eval|exec|noglob|time|if|then|else|elif|while|until|do|for|!|\.)$)/;

/**
 * Returns the cwd each successive segment is known to run in, or `undefined` once a
 * directory change is non-literal, conditional, or not joined to it purely by `&&`.
 */
export function createCwdTracker(
  initial: string | undefined,
  join: (target: string, base: string | undefined) => string | undefined,
): (seg: ParsedShellSegment) => string | undefined {
  let cwd = initial;
  let moved = false;
  return seg => {
    if (moved && seg.connectorBefore !== "and") cwd = undefined;
    const at = cwd;
    if (seg.executable === "cd" || CWD_OPAQUE_RE.test(seg.executable)) {
      moved = true;
      const conditional = seg.connectorBefore === "or" || seg.connectorBefore === "pipe";
      const target = conditional ? undefined : literalCdTarget(seg);
      cwd = target === undefined ? undefined : join(target, cwd);
    }
    return at;
  };
}
