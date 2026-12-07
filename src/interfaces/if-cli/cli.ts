/**
 * CLI Interface (SPEC §10) — argv parsing, help, stdout/stderr, and exit codes for check, view,
 * doctor, force-unship, hook, and --version. Setting up and migrating a project is the MCP tool
 * setup_project. Dispatches to Interaction entrypoints; owns no rules.
 */

import { renderCheckOutput, runIntegrityCheck } from "../../interactions/i-check-integrity/check.js";
import { doctor } from "../../interactions/i-doctor/handlers.js";
import { forceUnship } from "../../interactions/i-change-status/handlers.js";
import { runViewExport } from "../../interactions/i-export-map/handlers.js";
import * as fs from "fs";
import { preToolUseDecision } from "../../foundations/f-agent-hook/hook.js";
import { stopHookDecision } from "../../interactions/i-check-integrity/stop-hook.js";
import { pushGuardDecision } from "../../interactions/i-check-integrity/push-guard.js";
import { sessionStartContext } from "../../interactions/i-read-brief/session-start.js";
import { packageVersion } from "../../foundations/f-territory-store/version.js";

/** Claude Code hook handlers by name: each takes the stdin payload and returns its JSON, or null. */
const HOOKS: Record<string, (input: unknown) => string | object | null> = {
  "pre-tool-use": (input) => preToolUseDecision(input) ?? pushGuardDecision(input),
  "session-start": (input) => sessionStartContext(input),
  stop: (input) => stopHookDecision(input),
};

/**
 * `mindplan-mcp hook <name>`: reads the Claude Code hook payload from stdin and prints the handler's
 * JSON when it returns one. Always exits 0: malformed input prints nothing, and an unknown hook name
 * only notes it on stderr, so a newer plugin over an older package never breaks a session.
 */
function runHookCli(argv: string[]): void {
  const name = argv[0] ?? "";
  const handler = HOOKS[name];
  if (!handler) {
    console.error(`mindplan-mcp ${packageVersion()} has no hook "${name}"; update mindplan-mcp.`);
    return;
  }
  let input: unknown = null;
  try {
    input = JSON.parse(fs.readFileSync(0, "utf-8"));
  } catch {
    input = null;
  }
  const output = handler(input);
  if (output) process.stdout.write(`${typeof output === "string" ? output : JSON.stringify(output)}\n`);
}

function parseViewArgs(argv: string[]): {
  format: "mermaid" | "dot";
  focus?: string;
  include_retired: boolean;
  output?: string;
} {
  let format: "mermaid" | "dot" = "mermaid";
  let focus: string | undefined;
  let include_retired = false;
  let output: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--format" || arg === "-f") {
      const value = argv[++i];
      if (value !== "mermaid" && value !== "dot") {
        throw new Error(`Invalid --format "${value ?? ""}". Use mermaid or dot.`);
      }
      format = value;
    } else if (arg === "--focus") {
      focus = argv[++i];
      if (!focus) throw new Error("--focus requires a node id.");
    } else if (arg === "--include-retired") {
      include_retired = true;
    } else if (arg === "--output" || arg === "-o") {
      output = argv[++i];
      if (!output) throw new Error("--output requires a file path.");
    } else if (arg === "export") {
      // alias accepted as subcommand synonym — ignore
    } else {
      throw new Error(`Unknown view option: ${arg}`);
    }
  }

  return { format, focus, include_retired, output };
}

function runViewCli(argv: string[]): void {
  const opts = parseViewArgs(argv);
  const result = runViewExport(opts);
  if (result.written_to) {
    console.error(
      `Wrote ${result.format} view (${result.node_count} nodes, ${result.edge_count} edges) to ${result.written_to}`
    );
  } else {
    process.stdout.write(result.diagram);
  }
  for (const entry of result.removed_legacy_files) console.error(`Removed ${entry.from} (kept ${entry.to})`);
}

function parseCheckArgs(argv: string[]): { base?: string; root?: string } {
  let base: string | undefined;
  let root: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base") {
      const value = argv[++i];
      if (!value) throw new Error("Blocked: --base requires a branch or ref.");
      base = value;
    } else if (arg === "--root") {
      const value = argv[++i];
      if (!value) throw new Error("Blocked: --root requires a path (a checkout holding mindplan/).");
      root = value;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error("HELP");
    } else {
      throw new Error(`Blocked: unknown check option "${arg}".`);
    }
  }
  return { base, root };
}

function runCheckCli(argv: string[]): void {
  try {
    const opts = parseCheckArgs(argv);
    const result = runIntegrityCheck({ base: opts.base, ...(opts.root !== undefined ? { cwd: opts.root } : {}) });
    const output = renderCheckOutput(result);
    if (result.ok) {
      console.log(output);
      return;
    }
    console.error(output);
    process.exit(1);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "HELP") {
      console.log(`Usage:
  mindplan-mcp check [--base <ref>] [--root <path>]

Options:
  --base <ref>    The branch to compare with (default: the closest branch in config base, else main/master)
  --root <path>   Project root to check (default: MINDPLAN_ROOT, else cwd)
`);
      return;
    }
    console.error(message.startsWith("Blocked:") ? message : `Error: ${message}`);
    process.exit(1);
  }
}

/** `mindplan-mcp force-unship <id> --confirm unship:<id> [--to draft|ready|in-progress]` (SPEC §10). */
function runForceUnshipCli(argv: string[]): void {
  const id = argv[0];
  let confirm = "";
  let to: "draft" | "ready" | "in-progress" | undefined;
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === "--confirm") confirm = argv[++i] ?? "";
    else if (argv[i] === "--to") {
      const v = argv[++i];
      if (v !== "draft" && v !== "ready" && v !== "in-progress") throw new Error("Blocked: --to takes draft, ready, or in-progress.");
      to = v;
    } else throw new Error(`Blocked: unknown force-unship option "${argv[i]}".`);
  }
  if (!id) throw new Error("Blocked: force-unship needs a node id.");
  console.log(JSON.stringify(forceUnship({ node_id: id, confirm, new_status: to }), null, 2));
}


function printHelp(): void {
  console.log(`Usage:
  mindplan-mcp              Start the MCP server (stdio)
  mindplan-mcp view         Print a Mermaid/DOT projection of the territory graph
  mindplan-mcp export       Alias for view
  mindplan-mcp check        The integrity check (SPEC §8)
  mindplan-mcp doctor       Server, graph status, and load time
  mindplan-mcp force-unship <id> --confirm unship:<id> [--to draft|ready|in-progress]
                            Undo a mistaken ship (a person confirms it)
  mindplan-mcp hook pre-tool-use
                            Claude Code PreToolUse hook: deny host file writes on mindplan/
                            (stdin: the hook JSON; installed by setup_project install_hook)
  mindplan-mcp hook session-start
                            Claude Code SessionStart hook: print the MindPlan brief as context
  mindplan-mcp hook stop    Claude Code Stop hook: send the turn back once on a failed check
                            after files changed (both wired by the Claude Code plugin)
  mindplan-mcp help         Show this message
  mindplan-mcp --version    Print the installed version (also -v, version)

Set up or migrate a project:
  Register the MindPlan MCP server with your agent, then ask it to set up MindPlan (setup_project).

View options:
  --format, -f mermaid|dot  Diagram format (default: mermaid)
  --focus <node-id>         Focus node + 1-hop neighborhood only
  --include-retired         Include deprecated/cancelled nodes and closed bugs
  --output, -o <file>       Write diagram to a file instead of stdout

Check options:
  --base <ref>              The branch to compare with
  --root <path>             Check the checkout at <path> (default: MINDPLAN_ROOT, else cwd)

Environment:
  MINDPLAN_ROOT   Project root containing mindplan/ (default: cwd)`);
}

/**
 * Parse and dispatch CLI commands. When argv has no command (MCP mode),
 * returns without starting the server — caller decides MCP boot.
 * @returns true if a CLI command was handled (including unknown command exit).
 */
export function runCli(argv: string[] = process.argv): boolean {
  const cmd = argv[2];
  if (cmd === "doctor") {
    console.log(JSON.stringify(doctor(), null, 2));
    return true;
  }

  if (cmd === "force-unship") {
    try {
      runForceUnshipCli(argv.slice(3));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(message.startsWith("Blocked:") ? message : `Error: ${message}`);
      process.exit(1);
    }
    return true;
  }

  if (cmd === "view" || cmd === "export") {
    try {
      runViewCli(argv.slice(3));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(message.startsWith("Blocked:") ? message : `Error: ${message}`);
      process.exit(1);
    }
    return true;
  }

  if (cmd === "check") {
    runCheckCli(argv.slice(3));
    return true;
  }

  if (cmd === "hook") {
    runHookCli(argv.slice(3));
    return true;
  }

  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(packageVersion());
    return true;
  }

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printHelp();
    return true;
  }

  if (cmd) {
    console.error(`Unknown command: ${cmd}`);
    console.error("Run mindplan-mcp help for usage.");
    process.exit(1);
  }

  return false;
}
