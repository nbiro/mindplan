#!/usr/bin/env node
/**
 * MindPlan plugin launcher (if-claude-plugin): runs a hook through the project's own mindplan-mcp,
 * so the lockfile, not the plugin, picks the version (decision d-plugin-runs-project-copy).
 *
 * The project is the nearest folder at or above the hook payload's `cwd` that holds `mindplan/`
 * (so a session working in a git worktree checks that worktree), else CLAUDE_PROJECT_DIR, else cwd.
 * The package is resolved from that project, else from CLAUDE_PROJECT_DIR, else cwd (a worktree
 * often has no node_modules of its own); it always runs in the project with MINDPLAN_ROOT set to it.
 * With no installed copy it runs the published package through npx. When neither works, or the copy
 * is older than the first release that answers the hook, it says so (SPEC §11.1): the session-start
 * hook gets one sentence for the context, and a git push an allow that carries it.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

/** The first mindplan-mcp release that answers each hook. */
const MIN_HOOK_VERSION = {
  "pre-tool-use": "0.28.0",
  "session-start": "0.28.0",
  stop: "0.28.0",
};

/** -1, 0, or 1 comparing the numeric x.y.z of two versions (pre-release tags ignored). */
function compareVersions(a, b) {
  const parse = (v) => String(v).split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0) ? -1 : 1;
  }
  return 0;
}

/** The nearest folder at or above `start` holding `mindplan/`, or null. */
function graphRootAbove(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, "mindplan"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The project's installed mindplan-mcp: { version, bin } (absolute bin path), or null. */
function findInstalled(projectDir) {
  try {
    const require = createRequire(path.join(projectDir, "package.json"));
    const pkgPath = require.resolve("mindplan-mcp/package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["mindplan-mcp"];
    if (typeof pkg.version !== "string" || typeof bin !== "string") return null;
    return { version: pkg.version, bin: path.resolve(path.dirname(pkgPath), bin) };
  } catch {
    return null;
  }
}

function main(args) {
  let input = Buffer.alloc(0);
  try {
    input = fs.readFileSync(0);
  } catch {
    // no stdin: the handler sees empty input and prints nothing
  }
  let payloadCwd;
  try {
    const cwd = JSON.parse(input.toString("utf-8"))?.cwd;
    if (typeof cwd === "string" && cwd) payloadCwd = cwd;
  } catch {
    payloadCwd = undefined;
  }
  const projectDir =
    (payloadCwd && graphRootAbove(payloadCwd)) || process.env.CLAUDE_PROJECT_DIR || process.cwd();

  // A worktree often has no node_modules of its own: fall back to the session's project, then cwd.
  const installed =
    findInstalled(projectDir) ??
    (process.env.CLAUDE_PROJECT_DIR ? findInstalled(process.env.CLAUDE_PROJECT_DIR) : null) ??
    findInstalled(process.cwd());
  const env = { ...process.env, MINDPLAN_ROOT: projectDir };
  const hook = args[0] === "hook" ? args[1] : undefined;
  if (installed) {
    const minimum = hook ? MIN_HOOK_VERSION[hook] : undefined;
    if (hook && (!minimum || compareVersions(installed.version, minimum) < 0)) {
      return cannotRun(hook, input, `the installed mindplan-mcp ${installed.version} is too old for the ${hook} hook`);
    }
    const child = spawnSync(process.execPath, [installed.bin, ...args], { cwd: projectDir, input, env, stdio: ["pipe", "inherit", "inherit"] });
    return child.status ?? 0;
  }
  // No installed copy: run the published package through npx (SPEC §11.1).
  if (!graphRootAbove(projectDir)) return 0;
  // npx is slow: a shell command that is not a push has nothing for the pre-tool-use hook to do.
  if (hook === "pre-tool-use" && !needsPreToolUse(input)) return 0;
  const npx = spawnSync(process.platform === "win32" ? "npx.cmd" : "npx", ["-y", "mindplan-mcp", ...args], {
    cwd: projectDir,
    input,
    env,
    stdio: ["pipe", "pipe", "inherit"],
    shell: process.platform === "win32",
    // Below the Stop hook's 60 s limit, so the notice still reaches the session.
    timeout: 45_000,
  });
  if (npx.error || npx.status !== 0) {
    return hook ? cannotRun(hook, input, "mindplan-mcp is not installed in this project and npx could not run it") : npx.status ?? 1;
  }
  if (npx.stdout?.length) process.stdout.write(npx.stdout);
  return 0;
}

/** `git push` as a command word; quoted text is blanked first so a message mentioning it does not match. */
function isGitPush(command) {
  const bare = String(command).replace(/"[^"]*"|'[^']*'/g, '""');
  return /(^|[\s;&|(`$])git(\s+-[^\s]+(\s+[^\s-][^\s]*)?)*\s+push\b/.test(bare);
}

/** Whether a pre-tool-use payload is one the hook acts on: a host write tool, or a shell `git push`. */
function needsPreToolUse(input) {
  try {
    const payload = JSON.parse(input.toString("utf-8"));
    if (payload?.tool_name === "Bash" || payload?.tool_name === "PowerShell") return isGitPush(payload?.tool_input?.command ?? "");
    return true;
  } catch {
    return true;
  }
}

/** The sentence a hook that cannot run leaves (SPEC §11.1): the session start and a push hear it. */
function cannotRun(hook, input, reason) {
  const sentence = `MindPlan hooks are not running: ${reason}. Fix: npm install -D mindplan-mcp in this project.`;
  if (hook === "session-start") {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: sentence } }));
  } else if (hook === "pre-tool-use") {
    let command = "";
    try {
      command = JSON.parse(input.toString("utf-8"))?.tool_input?.command ?? "";
    } catch {
      command = "";
    }
    // A notice, no permission decision: the push still goes through the user's usual permission flow.
    if (isGitPush(command)) {
      process.stdout.write(JSON.stringify({ systemMessage: sentence, hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: sentence } }));
    }
  }
  return 0;
}

process.exit(main(process.argv.slice(2)));
