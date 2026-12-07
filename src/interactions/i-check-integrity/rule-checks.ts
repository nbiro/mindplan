/**
 * Rule checks in the check (SPEC §3.5) — owned by Interaction i-check-integrity. Runs the command
 * checks of the project rules and of every active node's own rules, in the project root. Each
 * failed or invalid check is one `Blocked: Rule check:` failure; commands run only when
 * `rule_checks.commands` allows it, else one info line counts them.
 */

import { spawnSync } from "child_process";
import type { MindPlanGraph } from "../../foundations/f-domain-model/types.js";
import { isInactiveNode } from "../../foundations/f-domain-model/types.js";
import { parseRuleChecks, type RuleCheck } from "../../foundations/f-graph-search/rule-checks.js";
import { ruleChecksSettings, type MindPlanProjectConfig } from "../../foundations/f-source-index/config.js";

const COMMAND_TIMEOUT_MS = 120_000;
const COMMAND_TAIL_LINES = 20;

type Job = { source: string; rule: string; check: RuleCheck };

function runCommand(job: Job, root: string): string | null {
  const { command, expect_exit } = job.check;
  const res = spawnSync(command, {
    cwd: root,
    shell: true,
    encoding: "utf-8",
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  });
  const output = `${res.stdout ?? ""}${res.stderr ?? ""}`.replace(/\s+$/, "");
  const tail = output === "" ? [] : output.split(/\r?\n/).slice(-COMMAND_TAIL_LINES).map((l) => `| ${l}`);
  const head = `Blocked: Rule check: ${job.source} — "${job.rule}" check ${job.check.raw}`;
  const timedOut = (res.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT" || res.signal === "SIGTERM";
  if (timedOut) return `${head}: timed out after ${COMMAND_TIMEOUT_MS / 1000} s`;
  if (res.error) return `${head}: could not run (${res.error.message})`;
  if (res.status === expect_exit) return null;
  return `${head}: exit ${res.status ?? "none"}, expected ${expect_exit}` + (tail.length ? `\n  ${tail.join("\n  ")}` : "");
}

/** Whether command checks run now: `always`, or `local` outside CI. */
function commandsRun(mode: string): boolean {
  if (mode === "always") return true;
  return mode === "local" && !process.env.CI;
}

/** Every rule-check failure and info line for the graph. Empty when no rule carries a `check:` line. */
export function ruleCheckFindings(
  graph: MindPlanGraph,
  root: string,
  projectRules: string,
  config: MindPlanProjectConfig
): { failures: string[]; info: string[] } {
  const failures: string[] = [];
  const jobs = new Map<string, Job>();
  const addJobs = (source: string, text: string) => {
    const parsed = parseRuleChecks(text);
    for (const p of parsed.problems) {
      const line = `Blocked: Rule check: ${source} — "${p.rule}" has an invalid check (${p.problem}): ${p.line}`;
      if (!failures.includes(line)) failures.push(line);
    }
    for (const { rule, checks } of parsed.rules) {
      for (const check of checks) jobs.set(JSON.stringify([check.raw]), jobs.get(JSON.stringify([check.raw])) ?? { source, rule, check });
    }
  };
  addJobs("project", projectRules);
  for (const node of graph.nodes) {
    if (node.rules && !isInactiveNode(node)) addJobs(node.id, node.rules);
  }
  const mode = ruleChecksSettings(config).commands;
  let skipped = 0;
  for (const job of jobs.values()) {
    if (!commandsRun(mode)) {
      skipped++;
      continue;
    }
    const line = runCommand(job, root);
    if (line) failures.push(line);
  }
  const why = mode === "local" ? `"local" and CI is set` : `"${mode}"`;
  const info = skipped > 0 ? [`rule checks: ${skipped} command check(s) skipped (rule_checks.commands is ${why})`] : [];
  return { failures, info };
}
