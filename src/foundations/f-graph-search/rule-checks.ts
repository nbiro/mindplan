/**
 * Machine checks on rules (SPEC §3.5) — owned by Foundation f-graph-search. Pure parsing and
 * validation, no file I/O. A rule bullet (project rules or a node's `## Rules`) may carry indented
 * continuation lines `check: {"command": "<cmd>", "expect_exit": <integer, default 0>}`. The
 * `check:` lines stay in the rule text the agent reads; the check runs them.
 */

export type RuleCheck = { form: "command"; command: string; expect_exit: number; raw: string };

/** One rule bullet and its checks. `rule` is the bullet's first line without the marker. */
export type CheckedRule = { rule: string; checks: RuleCheck[] };

/** A `check:` line that does not parse: the rule it sits under and why. */
export type RuleCheckProblem = { rule: string; line: string; problem: string };

/** An indented continuation line `check: {…}`; prose such as `check: the docs` is not a check. */
const CHECK_LINE = /^\s+check:\s*(\{.*)$/;
const BULLET = /^[-*] /;

/** Parse one `check:` JSON body; a string is the problem. */
export function parseRuleCheck(body: string): RuleCheck | string {
  const raw = body.trim();
  if (raw === "") return "empty check (expected a JSON object after `check:`)";
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return `not valid JSON (${err instanceof Error ? err.message : String(err)})`;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "a check must be a JSON object";
  const obj = parsed as Record<string, unknown>;
  const extra = Object.keys(obj).filter((k) => k !== "command" && k !== "expect_exit");
  if (extra.length > 0) {
    return `a check takes only "command" and "expect_exit" (got ${extra.map((k) => `"${k}"`).join(", ")})`;
  }
  if (typeof obj.command !== "string" || obj.command.trim() === "") return "command must be a non-empty string";
  const exit = obj.expect_exit ?? 0;
  if (typeof exit !== "number" || !Number.isInteger(exit)) return "expect_exit must be an integer";
  return { form: "command", command: obj.command, expect_exit: exit, raw };
}

/**
 * Every rule bullet that carries `check:` lines, with its parsed checks, plus each line that does
 * not parse. A `check:` line before the first bullet is a problem (it belongs to no rule).
 */
export function parseRuleChecks(text: string): { rules: CheckedRule[]; problems: RuleCheckProblem[] } {
  const rules: CheckedRule[] = [];
  const problems: RuleCheckProblem[] = [];
  let current: CheckedRule | null = null;
  for (const line of (text ?? "").replace(/\r\n/g, "\n").split("\n")) {
    if (BULLET.test(line)) {
      current = { rule: line.slice(2).trim(), checks: [] };
      rules.push(current);
      continue;
    }
    const m = CHECK_LINE.exec(line);
    if (!m) {
      if (/^check:\s*\{/.test(line)) {
        problems.push({ rule: current?.rule ?? "(none)", line: line.trim(), problem: "indent the check: line under its rule bullet" });
      }
      continue;
    }
    if (!current) {
      problems.push({ rule: "(none)", line: line.trim(), problem: "a check: line must sit under a rule bullet" });
      continue;
    }
    const parsed = parseRuleCheck(m[1]);
    if (typeof parsed === "string") problems.push({ rule: current.rule, line: line.trim(), problem: parsed });
    else current.checks.push(parsed);
  }
  return { rules: rules.filter((r) => r.checks.length > 0), problems };
}

/** One line per invalid `check:` line, naming its rule; empty when every check parses. */
export function ruleCheckProblems(text: string): string[] {
  return parseRuleChecks(text).problems.map((p) => `rule "${p.rule}": ${p.problem} — in \`${p.line}\``);
}
