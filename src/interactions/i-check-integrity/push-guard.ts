/**
 * The push guard (SPEC §11.2) — owned by i-check-integrity: a Claude Code PreToolUse answer for
 * shell commands. A command that contains `git push` runs the check, in the folder the push runs in
 * (`git -C`, else a leading `cd`), against the default base; when
 * it fails, the push is denied with the `Blocked:` lines. When the check itself cannot run, the
 * push is allowed with a notice. It binds the agent; a person pushing by hand is not checked.
 */

import * as fs from "fs";
import * as path from "path";
import { runIntegrityCheck } from "./check.js";
import { failureReason } from "./stop-hook.js";

/** The shell tools whose commands the guard reads. */
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

/** `git push` as a command word, also inside a chain (`a && git push`), not inside another word. */
const GIT_PUSH = /(^|[\s;&|(`$])git(\s+-[^\s]+(\s+[^\s-][^\s]*)?)*\s+push\b/;

export const PUSH_GUARD_LEAD = "MindPlan check failed: the push is refused until these are fixed.";

/** The nearest directory at or above `start` holding `mindplan/`; null when none does. */
function graphRoot(start: string): string | null {
  let dir = path.resolve(start);
  for (let i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(dir, "mindplan"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

function deny(reason: string): string {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
  });
}

/** A notice with no permission decision: the push goes through the user's usual permission flow. */
function notice(text: string): string {
  return JSON.stringify({ systemMessage: text, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: text } });
}

/** True when `command` runs `git push`; quoted arguments are blanked first so their text never matches. */
export function isGitPush(command: string): boolean {
  return GIT_PUSH.test(command.replace(/"[^"]*"|'[^']*'/g, '""'));
}

/** Words that change the shell's directory (bash, cmd, PowerShell). */
const CD_WORDS = new Set(["cd", "chdir", "pushd", "set-location", "sl", "push-location"]);
/** Words that return to the folder before the last `pushd`. */
const POPD_WORDS = new Set(["popd", "pop-location"]);
/** Shell keywords that can stand before a command (`then git push`, `if ($?) { git push }`). */
const LEAD_WORDS = new Set(["then", "do", "else", "elif", "if", "!"]);

/**
 * The command split into simple commands (on `&&`, `||`, `;`, `|`, `&`, newlines), each a list of
 * words; quotes are removed, and a quoted part joins the word around it (`X="a b"`, `"D:\My Repos"\x`).
 */
function simpleCommands(command: string): string[][] {
  const out: string[][] = [[]];
  let word: string | null = null;
  const flush = (): void => {
    if (word !== null) out[out.length - 1].push(word);
    word = null;
  };
  for (let i = 0; i < command.length; ) {
    const c = command[i];
    if (c === '"' || c === "'") {
      const close = command.indexOf(c, i + 1);
      const end = close < 0 ? command.length : close;
      word = (word ?? "") + command.slice(i + 1, end);
      i = end + 1;
    } else if (c === "\n" || c === ";" || c === "|" || c === "&") {
      flush();
      out.push([]);
      i += (c === "&" || c === "|") && command[i + 1] === c ? 2 : 1;
    } else if (/\s/.test(c)) {
      flush();
      i++;
    } else {
      word = (word ?? "") + c;
      i++;
    }
  }
  flush();
  return out.filter((words) => words.length > 0);
}

/** A folder argument the guard can follow: not named through a variable or `~`. */
function followable(arg: string | undefined): arg is string {
  return typeof arg === "string" && arg !== "" && !/[$%~]/.test(arg);
}

/** `arg` resolved against `dir`; Git Bash drive paths (`/d/x`) are understood on Windows. */
function resolveDir(dir: string, arg: string): string {
  const win = process.platform === "win32";
  const p = win && /^\/[a-zA-Z](\/|$)/.test(arg) ? `${arg[1]}:/${arg.slice(3)}` : arg;
  return path.resolve(dir, p);
}

/**
 * The folder a `git push` in `command` runs in: a `git -C` folder, else the folder earlier `cd`,
 * `pushd`, `popd`, or `Set-Location` commands moved to, else `cwd`. A folder named through a
 * variable or `~` is not followed.
 */
export function pushFolder(command: string, cwd: string): string {
  let dir = cwd;
  let previous = cwd;
  const stack: string[] = [];
  for (const raw of simpleCommands(command)) {
    // Parentheses and braces of subshells and blocks, and an `if` condition such as `($?)`, are not the command.
    const words = raw.map((w) => w.replace(/^[({]+|[)}]+$/g, "")).filter((w) => w !== "");
    while (words.length && (LEAD_WORDS.has(words[0].toLowerCase()) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
      const lead = words.shift()!.toLowerCase();
      if (lead === "if") while (words.length && /^[$-]/.test(words[0])) words.shift();
    }
    const head = words[0]?.toLowerCase();
    if (!head) continue;
    if (POPD_WORDS.has(head)) {
      if (stack.length) [previous, dir] = [dir, stack.pop()!];
      continue;
    }
    if (CD_WORDS.has(head)) {
      const arg = words.slice(1).find((w) => (w === "-" || !w.startsWith("-")) && w.toLowerCase() !== "/d");
      if (arg === "-") {
        [previous, dir] = [dir, previous];
      } else if (followable(arg)) {
        if (head === "pushd" || head === "push-location") stack.push(dir);
        [previous, dir] = [dir, resolveDir(dir, arg)];
      }
      continue;
    }
    if (head !== "git" && head !== "git.exe") continue;
    let gitDir = dir;
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) {
      if ((words[i] === "-C" || words[i] === "-c") && i + 1 < words.length) {
        if (words[i] === "-C" && followable(words[i + 1])) gitDir = resolveDir(gitDir, words[i + 1]);
        i += 2;
      } else {
        i++;
      }
    }
    if (words[i] === "push") return gitDir;
  }
  return cwd;
}

/** The PreToolUse answer for a shell command that pushes, or null (allow, nothing to say). */
export function pushGuardDecision(input: unknown, fallbackCwd: string = process.cwd()): string | null {
  if (!input || typeof input !== "object") return null;
  const { tool_name, tool_input, cwd } = input as { tool_name?: unknown; tool_input?: unknown; cwd?: unknown };
  if (typeof tool_name !== "string" || !SHELL_TOOLS.has(tool_name)) return null;
  const command = (tool_input as { command?: unknown } | undefined)?.command;
  if (typeof command !== "string" || !isGitPush(command)) return null;
  const from = typeof cwd === "string" && cwd ? cwd : fallbackCwd;
  // The plugin launcher has already put the push's folder in `cwd` when it sets `push_folder`.
  const resolved = (input as { push_folder?: unknown }).push_folder === true;
  // A folder outside any graph (say, a subshell `cd` the parse took to last) falls back to the session's.
  const root = resolved ? graphRoot(from) : graphRoot(pushFolder(command, from)) ?? graphRoot(from);
  if (!root) return null;
  try {
    const result = runIntegrityCheck({ cwd: root });
    if (result.ok) return null;
    return deny(failureReason(PUSH_GUARD_LEAD, result.failures));
  } catch (err) {
    return notice(`MindPlan could not run the check before this push (${err instanceof Error ? err.message : String(err)}).`);
  }
}
