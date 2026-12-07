/**
 * The Claude Code SessionStart hook — owned by i-read-brief: puts the get_project payload into the
 * session's context at startup, after /clear, and after compaction (`mindplan-mcp hook session-start`,
 * wired by the Claude Code plugin). It does not record the rules as served: the hook runs in its own
 * process with no MCP session, so the server's write gate still needs get_project or get_rules
 * (decision d-hook-brief-not-gate).
 */

import * as fs from "fs";
import { mindplanRoot } from "../../foundations/f-territory-store/store.js";
import { projectPayload } from "./handlers.js";

/** Sources that start a context without the brief; resume and fork keep the one they had. */
const BRIEF_SOURCES = new Set(["startup", "clear", "compact"]);

export interface SessionStartOutput {
  hookSpecificOutput: { hookEventName: "SessionStart"; additionalContext: string };
}

/** Claude Code caps a hook's context at 10,000 characters: the brief stays under this budget (SPEC §11.3). */
export const BRIEF_BUDGET = 9500;

/** The top-level rules of a rules text: each bullet with its continuation lines. */
function splitRules(rules: string): string[] {
  const out: string[] = [];
  for (const line of rules.replace(/\r\n/g, "\n").split("\n")) {
    if (/^[-*] /.test(line) || out.length === 0) out.push(line);
    else out[out.length - 1] += `\n${line}`;
  }
  return out.map((r) => r.replace(/\s+$/, "")).filter((r) => r.trim() !== "");
}

/**
 * The get_project payload as Markdown, most binding first (SPEC §11.3): the get_project line, the
 * version and restart notices, the project rules, the description, the check sentence, then the
 * playbook. Past `BRIEF_BUDGET` it is cut from the end: the playbook, then the check sentence and
 * the description, then rules from the last one backwards, whole rules only. Each cut leaves one
 * line naming what is missing and the call that returns it.
 */
export function renderBrief(payload: Record<string, unknown>): string {
  const text = (key: string): string => (typeof payload[key] === "string" ? (payload[key] as string).trim() : "");
  const head = [
    "# MindPlan brief (from the SessionStart hook)",
    "The MindPlan server has not served this brief to this session yet: call get_project once before the first MindPlan write.",
  ];
  if (text("version")) head.push(`## Graph version\n\n${text("version")}`);
  if (text("restart")) head.push(`## Server restart\n\n${text("restart")}`);
  const rulesTitle = `## Project rules (rules_version ${text("rules_version")}) — mandatory`;
  const rules = splitRules(text("rules"));
  let keptRules = rules.length;
  let description = true;
  let check = true;
  let playbook = true;
  const render = (): string => {
    const parts = [...head];
    const cut = rules.length - keptRules;
    const rulesText =
      rules.length === 0 ? "_None._" : [...rules.slice(0, keptRules), ...(cut > 0 ? [`+${cut} more rule(s): call get_project.`] : [])].join("\n");
    parts.push(`${rulesTitle}\n\n${rulesText}`);
    parts.push(description ? `## Product description\n\n${text("description") || "_None yet._"}` : "Product description left out to fit: call get_project.");
    parts.push(check ? `## Check\n\n${text("check")}` : "Check sentence left out to fit: call get_project.");
    parts.push(playbook ? text("playbook") : "Playbook left out to fit: call get_project.");
    return parts.join("\n\n");
  };
  let out = render();
  if (out.length <= BRIEF_BUDGET) return out;
  playbook = false;
  out = render();
  if (out.length <= BRIEF_BUDGET) return out;
  check = false;
  description = false;
  out = render();
  while (out.length > BRIEF_BUDGET && keptRules > 0) {
    keptRules--;
    out = render();
  }
  return out;
}

/**
 * The SessionStart answer for a hook payload, or null when the hook should print nothing
 * (another source, no mindplan/ under the root, malformed input, an unreadable brief).
 */
export function sessionStartContext(input: unknown): SessionStartOutput | null {
  if (!input || typeof input !== "object") return null;
  const source = (input as { source?: unknown }).source;
  if (typeof source !== "string" || !BRIEF_SOURCES.has(source)) return null;
  try {
    if (!fs.existsSync(mindplanRoot())) return null;
    return {
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: renderBrief(projectPayload()),
      },
    };
  } catch {
    return null;
  }
}
