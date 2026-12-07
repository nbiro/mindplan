/**
 * Hooks and the Claude Code plugin (SPEC §11): `mindplan-mcp hook pre-tool-use` denies a host write
 * under mindplan/ and lets reads and other paths through, and denies a `git push` while the check
 * fails (up to 10 Blocked lines, then +N more) and allows it once the check passes;
 * `hook session-start` puts the brief in context for startup / clear / compact, capped at 9,500
 * characters and cut at whole rules with a pointer line, without clearing the rules gate; `hook stop`
 * blocks once on a failing check after the branch changed (Changed files left out) and stays quiet
 * otherwise; a push is checked in the folder it runs in (`git -C`, `cd`); an unknown hook
 * exits 0 with a stderr notice; the plugin wires the three hooks through its launcher, which finds
 * the project from the payload's cwd, runs the project's install, and says so when it cannot run.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { cleanEnv, commitAll, git, hook, makeNode, reporter, rmTree, session, ship, tmpProject, toolRoot, writeFile } from "./harness.mjs";

const { check, done } = reporter();
const launcher = path.join(toolRoot, "plugin", "scripts", "mindplan.mjs");

const root = tmpProject("plugin", { files: { "src/db/db.ts": "export const db = 1;\n" } });
{
  const s = await session(root);
  await s.call("setup_project");
  await s.call("get_project");
  await s.call("patch_project", { rules: { add: ["Plugin-test rule: keep hooks quiet."] } });
  await makeNode(s, { id: "f-db", type: "Foundation", title: "Database", description: "Stores orders for the behaviors that need them.", files: ["src/db/db.ts"], tests: ["src/db/"] });
  await ship(s, "f-db");
  await s.close();
}
commitAll(root, "graph");

// --- pre-tool-use: the write guard ---
{
  const deny = hook(root, "pre-tool-use", { tool_name: "Edit", tool_input: { file_path: path.join(root, "mindplan", "project.md") }, cwd: root });
  check(
    "an Edit under mindplan/ is denied naming the MindPlan tools",
    deny.status === 0 && deny.json?.hookSpecificOutput?.permissionDecision === "deny" && /patch_node_territory|patch_project/.test(deny.json.hookSpecificOutput.permissionDecisionReason),
    deny.stdout
  );
  for (const tool of ["Write", "MultiEdit", "NotebookEdit"]) {
    const input = tool === "NotebookEdit" ? { notebook_path: "mindplan/x.ipynb" } : { file_path: "mindplan/foundations/f-db/f-db.mdx" };
    check(`${tool} under mindplan/ (relative path) is denied`, hook(root, "pre-tool-use", { tool_name: tool, tool_input: input, cwd: root }).json?.hookSpecificOutput?.permissionDecision === "deny");
  }
  check("a Read under mindplan/ prints nothing", hook(root, "pre-tool-use", { tool_name: "Read", tool_input: { file_path: "mindplan/project.md" }, cwd: root }).stdout === "");
  check("an Edit outside mindplan/ prints nothing", hook(root, "pre-tool-use", { tool_name: "Edit", tool_input: { file_path: "src/db/db.ts" }, cwd: root }).stdout === "");
  check("malformed input prints nothing", hook(root, "pre-tool-use", undefined).stdout === "");
  check("a shell command that does not push prints nothing", hook(root, "pre-tool-use", { tool_name: "Bash", tool_input: { command: "git status" }, cwd: root }).stdout === "");
}

// --- pre-tool-use: the push guard ---
{
  const passing = hook(root, "pre-tool-use", { tool_name: "Bash", tool_input: { command: "git push origin main" }, cwd: root });
  check("a push while the check passes is allowed (nothing printed)", passing.status === 0 && passing.stdout === "", passing.stdout);
  for (let i = 0; i < 12; i++) writeFile(root, `src/orphan/o${String(i).padStart(2, "0")}.ts`, "export const o = 1;\n");
  for (const [tool, command] of [["Bash", "git add -A && git push origin main"], ["PowerShell", "git push"]]) {
    const res = hook(root, "pre-tool-use", { tool_name: tool, tool_input: { command }, cwd: root });
    const reason = res.json?.hookSpecificOutput?.permissionDecisionReason ?? "";
    check(`${tool}: a push while the check fails is denied`, res.json?.hookSpecificOutput?.permissionDecision === "deny", res.stdout);
    const blocked = reason.split("\n").filter((l) => l.startsWith("Blocked:"));
    check(`${tool}: the reason has a lead sentence, at most 10 Blocked lines, then +N more`, /^MindPlan check failed/.test(reason) && blocked.length === 10 && /\+2 more/.test(reason), reason);
  }
  check("a word containing push is not a push", hook(root, "pre-tool-use", { tool_name: "Bash", tool_input: { command: "echo git-pusher" }, cwd: root }).stdout === "");

  // The push is checked in the folder it runs in, not the session's.
  const clean = tmpProject("plugin-clean");
  {
    const s = await session(clean);
    await s.call("setup_project");
    await s.close();
  }
  commitAll(clean, "graph");
  for (const command of [`git -C "${clean}" push`, `cd "${clean}" && git push origin main`, `Set-Location -Path '${clean}'; git push`]) {
    const res = hook(root, "pre-tool-use", { tool_name: "Bash", tool_input: { command }, cwd: root });
    check(`a push into a passing checkout from a failing session folder is allowed: ${command.split(" ")[0]}`, res.stdout === "", res.stdout);
  }
  const { pushFolder } = await import(pathToFileURL(path.join(toolRoot, "dist/interactions/i-check-integrity/push-guard.js")).href);
  const from = path.join(os.tmpdir(), "session");
  const other = path.join(os.tmpdir(), "other repo");
  for (const [command, want] of [
    [`Set-Location '${other}'; if ($?) { git push }`, other],
    [`cd "${other}"; if git push; then echo ok; fi`, other],
    [`(cd "${other}" && git push)`, other],
    [`cd "${other}" && GIT_SSH_COMMAND="ssh -i k" git push`, other],
    [`git -c user.name="A B" -C "${other}" push`, other],
    [`cd "${path.dirname(other)}"/"other repo" && git push`, other],
    [`pushd "${other}" && git pull && popd && git push`, from],
    [`cd "${other}" && cd - && git push`, from],
    [`cd $HOME && git push`, from],
  ]) {
    check(`push folder: ${command}`, path.resolve(pushFolder(command, from)) === path.resolve(want), pushFolder(command, from));
  }
  const outside = hook(root, "pre-tool-use", { tool_name: "Bash", tool_input: { command: `(cd ${JSON.stringify(os.tmpdir())} && npm pack); git push` }, cwd: root });
  check("a push whose folder has no graph is checked in the session folder", outside.json?.hookSpecificOutput?.permissionDecision === "deny", outside.stdout);
  const intoFailing = hook(clean, "pre-tool-use", { tool_name: "Bash", tool_input: { command: `cd ${JSON.stringify(root)} && git push` }, cwd: clean });
  check("a push into a failing checkout from a passing session folder is denied", intoFailing.json?.hookSpecificOutput?.permissionDecision === "deny", intoFailing.stdout);
  rmTree(clean);
}

// --- stop ---
{
  const res = hook(root, "stop", { stop_hook_active: false });
  check("stop blocks a failing check after the branch changed", res.status === 0 && res.json?.decision === "block" && res.json.reason.includes("Blocked: Coverage"), res.stdout);
  check("stop leaves warnings and info out", !res.json?.reason?.includes("Warning:") && !res.json?.reason?.includes("Info:"), res.json?.reason);
  check("a second stop passes", hook(root, "stop", { stop_hook_active: true }).stdout === "");
  fs.rmSync(path.join(root, "src", "orphan"), { recursive: true });
  check("stop with nothing changed prints nothing", hook(root, "stop", {}).stdout === "");
  writeFile(root, "README.md", "outside the universe\n");
  // A change outside the source universe and mindplan/ does not run the check even when it would fail.
  writeFile(root, "mindplan/version.json.bak", "x");
  fs.rmSync(path.join(root, "mindplan", "version.json.bak"));
  check("a change outside the universe prints nothing", hook(root, "stop", {}).stdout === "");
  // Committed work counts too: a branch commit that leaves the check failing is sent back.
  git(root, "checkout", "-q", "-b", "feature");
  writeFile(root, "src/db/db.ts", "export const db = 2;\n");
  commitAll(root, "unrecorded change");
  const committed = hook(root, "stop", {});
  check("stop lets the turn end when Changed files is the only failure", committed.stdout === "", committed.stdout);
  const pushed = hook(root, "pre-tool-use", { tool_name: "Bash", tool_input: { command: "git push" }, cwd: root });
  check("the push guard still denies an unrecorded change", pushed.json?.hookSpecificOutput?.permissionDecision === "deny" && /Changed files/.test(pushed.stdout), pushed.stdout);
  writeFile(root, "src/stray/s.ts", "export const s = 1;\n");
  commitAll(root, "stray file");
  const mixed = hook(root, "stop", {});
  check(
    "stop checks committed branch work and sends back the other failures without Changed files",
    mixed.json?.decision === "block" && mixed.json.reason.includes("Blocked: Coverage") && !mixed.json.reason.includes("Changed files"),
    mixed.stdout
  );
  git(root, "checkout", "-q", "main");
  check("stop without mindplan/ prints nothing", hook(tmpProject("plugin-bare", { git: false }), "stop", {}).stdout === "");
}

// --- session-start ---
{
  const res = hook(root, "session-start", { source: "startup" });
  const ctx = res.json?.hookSpecificOutput?.additionalContext ?? "";
  check("session-start answers SessionStart with context", res.status === 0 && res.json?.hookSpecificOutput?.hookEventName === "SessionStart", res.stdout.slice(0, 200));
  check("the brief names get_project first, then the rules under their rules_version", ctx.indexOf("get_project") < ctx.indexOf("## Project rules") && /rules_version [0-9a-f]{12}/.test(ctx), ctx.slice(0, 400));
  check("the brief carries the project rule, the check sentence, and the playbook", ctx.includes("Plugin-test rule: keep hooks quiet.") && ctx.includes("run_check") && ctx.length > 1000, ctx.slice(0, 300));
  for (const source of ["clear", "compact"]) check(`session-start answers ${source}`, hook(root, "session-start", { source }).stdout.length > 0);
  check("resume prints nothing", hook(root, "session-start", { source: "resume" }).stdout === "");
  check("malformed input prints nothing", hook(root, "session-start").stdout === "");
  check("no graph prints nothing", hook(tmpProject("plugin-nograph", { git: false }), "session-start", { source: "startup" }).stdout === "");

  const s = await session(root, { rules: false });
  const gated = await s.blocked("create_node", { id: "c-probe", type: "Capability", title: "Probe", description: "Probes the gate." });
  check("the hook does not clear the rules gate", gated.startsWith("Blocked: Rules"), gated);
  await s.close();
}
{
  const big = tmpProject("plugin-big", { git: false });
  const s = await session(big);
  await s.call("setup_project");
  await s.call("get_project");
  await s.call("patch_project", { description: "A long product description. ".repeat(20) });
  const long = Array.from({ length: 60 }, (_, i) => `Long rule ${String(i).padStart(2, "0")}: ${"keep every rule in the brief ".repeat(6)}\n  continued detail of rule ${i}`);
  await s.call("patch_project", { rules: { add: long } });
  await s.close();
  const ctx = hook(big, "session-start", { source: "startup" }).json?.hookSpecificOutput?.additionalContext ?? "";
  check("a long brief stays at or under 9,500 characters", ctx.length > 0 && ctx.length <= 9500, String(ctx.length));
  check("the playbook, description, and check go before any rule", ctx.includes("Playbook left out") && ctx.includes("description left out") && ctx.includes("Long rule 00"), ctx.slice(-400));
  const kept = [...ctx.matchAll(/^- Long rule (\d\d):/gm)].map((m) => Number(m[1]));
  const more = /\+(\d+) more rule/.exec(ctx);
  check("rules are cut from the last backwards, at whole rules, with a pointer to get_project", kept.length > 0 && kept.every((n, i) => n === i) && more && Number(more[1]) === 60 - kept.length && /call get_project/.test(ctx.slice(more.index)), ctx.slice(-600));
  check("a kept rule keeps its continuation line", ctx.includes(`continued detail of rule ${kept[kept.length - 1]}`));
  rmTree(big);
}

// --- unknown hook ---
{
  const res = hook(root, "no-such-hook", {});
  check("an unknown hook exits 0 with a stderr notice and no stdout", res.status === 0 && res.stderr.includes('has no hook "no-such-hook"') && res.stdout === "", JSON.stringify(res));
}

// --- plugin config ---
{
  const marketplace = JSON.parse(fs.readFileSync(path.join(toolRoot, ".claude-plugin", "marketplace.json"), "utf-8"));
  const entry = marketplace.plugins?.find((p) => p.name === "mindplan");
  check("the marketplace lists the mindplan plugin", Boolean(entry));
  const pluginDir = path.join(toolRoot, entry?.source ?? "plugin");
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, ".claude-plugin", "plugin.json"), "utf-8"));
  check("the plugin pins no version and registers no MCP server", manifest.version === undefined && manifest.mcpServers === undefined && !fs.existsSync(path.join(pluginDir, ".mcp.json")));
  const hooks = JSON.parse(fs.readFileSync(path.join(pluginDir, "hooks", "hooks.json"), "utf-8")).hooks;
  check("pre-tool-use matches the write and shell tools", hooks.PreToolUse?.[0]?.matcher === "Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell", JSON.stringify(hooks.PreToolUse));
  check("session-start matches startup, clear, and compact", hooks.SessionStart?.[0]?.matcher === "startup|clear|compact", JSON.stringify(hooks.SessionStart));
  const names = Object.values(hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h) => /scripts\/mindplan\.mjs" hook (\S+)$/.exec(h.command)?.[1])));
  check("every hook runs the launcher", JSON.stringify(names.sort()) === JSON.stringify(["pre-tool-use", "session-start", "stop"]), JSON.stringify(names));
}

// --- the launcher ---
function runLauncher(projectDir, args, input = "{}") {
  const res = spawnSync(process.execPath, [launcher, ...args], { cwd: os.tmpdir(), input, env: cleanEnv({ CLAUDE_PROJECT_DIR: projectDir }), encoding: "utf-8" });
  let json = null;
  try {
    json = JSON.parse(res.stdout.trim());
  } catch {}
  return { status: res.status, stdout: res.stdout.trim(), stderr: res.stderr, json };
}
function fakeInstall(version, exitCode = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mindplan-launcher-"));
  const pkg = path.join(dir, "node_modules", "mindplan-mcp");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: "mindplan-mcp", version, bin: { "mindplan-mcp": "cli.js" } }));
  fs.writeFileSync(
    path.join(pkg, "cli.js"),
    `const input = require("fs").readFileSync(0, "utf-8");\n` +
      `process.stdout.write(JSON.stringify({ args: process.argv.slice(2), input, cwd: process.cwd(), root: process.env.MINDPLAN_ROOT }));\n` +
      `process.exit(${exitCode});\n`
  );
  return dir;
}
{
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "mindplan-launcher-none-"));
  const none = runLauncher(empty, ["hook", "stop"]);
  check("no install and no graph: the launcher exits 0 silently", none.status === 0 && none.stdout === "" && none.stderr === "", JSON.stringify(none));

  const old = fakeInstall("0.27.0");
  const oldStart = runLauncher(old, ["hook", "session-start"]);
  check(
    "a copy too old for session-start says so in one context sentence naming the fix",
    oldStart.json?.hookSpecificOutput?.hookEventName === "SessionStart" && /too old/.test(oldStart.json.hookSpecificOutput.additionalContext) && /npm install -D mindplan-mcp/.test(oldStart.json.hookSpecificOutput.additionalContext),
    oldStart.stdout
  );
  const oldPush = runLauncher(old, ["hook", "pre-tool-use"], JSON.stringify({ tool_name: "Bash", tool_input: { command: "git push" } }));
  check("a copy too old for pre-tool-use notes the push with the same sentence and no decision", oldPush.json?.hookSpecificOutput?.permissionDecision === undefined && /npm install -D mindplan-mcp/.test(oldPush.json?.hookSpecificOutput?.additionalContext ?? "") && /npm install -D mindplan-mcp/.test(oldPush.json?.systemMessage ?? ""), oldPush.stdout);
  check("a quoted \"git push\" in a commit message is not a push", runLauncher(old, ["hook", "pre-tool-use"], JSON.stringify({ tool_name: "Bash", tool_input: { command: 'git commit -m "make git push safe"' } })).stdout === "");
  check("a copy too old prints nothing for an edit", runLauncher(old, ["hook", "pre-tool-use"], '{"tool_name":"Edit"}').stdout === "");
  check("a copy too old prints nothing on stop", runLauncher(old, ["hook", "stop"]).stdout === "");

  const current = fakeInstall("0.28.0", 3);
  const res = runLauncher(current, ["hook", "stop"], '{"stop_hook_active":false}');
  check("the launcher passes the arguments", JSON.stringify(res.json?.args) === JSON.stringify(["hook", "stop"]), res.stdout);
  check("the launcher passes stdin", res.json?.input === '{"stop_hook_active":false}');
  check("the launcher runs in the project and sets MINDPLAN_ROOT", path.resolve(res.json?.cwd ?? "").toLowerCase() === path.resolve(current).toLowerCase() && res.json?.root === current, res.stdout);
  check("the launcher returns the CLI's exit code", res.status === 3, String(res.status));
  check("an unknown hook name is answered as too old (nothing for stop-like hooks)", runLauncher(current, ["hook", "no-such-hook"]).stdout === "");

  const worktree = fakeInstall("0.28.0");
  fs.mkdirSync(path.join(worktree, "mindplan"));
  const nested = path.join(worktree, "src", "deep");
  fs.mkdirSync(nested, { recursive: true });
  const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "mindplan-launcher-elsewhere-"));
  const viaCwd = runLauncher(elsewhere, ["hook", "stop"], JSON.stringify({ cwd: nested }));
  check("the payload cwd's graph root wins over CLAUDE_PROJECT_DIR", viaCwd.json?.root === worktree, viaCwd.stdout);
  for (const command of [`git -C ${JSON.stringify(nested)} push`, `cd ${JSON.stringify(worktree)} && git push`]) {
    const push = runLauncher(elsewhere, ["hook", "pre-tool-use"], JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: elsewhere }));
    check(`a push runs the copy and graph of the checkout it pushes: ${command.split(" ")[0]}`, push.json?.root === worktree, push.stdout);
    let forwarded = {};
    try {
      forwarded = JSON.parse(push.json?.input ?? "{}");
    } catch {}
    check(`the copy gets the push's folder as cwd, so an older copy checks it too: ${command.split(" ")[0]}`, typeof forwarded.cwd === "string" && path.resolve(forwarded.cwd).startsWith(path.resolve(worktree)) && forwarded.push_folder === true, push.json?.input);
  }

  const bareWorktree = fs.mkdtempSync(path.join(os.tmpdir(), "mindplan-launcher-wt-"));
  fs.mkdirSync(path.join(bareWorktree, "mindplan"));
  const fallback = runLauncher(current, ["hook", "stop"], JSON.stringify({ cwd: bareWorktree }));
  check("a worktree without an install uses the project's, rooted in the worktree", fallback.json?.root === bareWorktree, fallback.stdout);
}

rmTree(root);
done("claude-plugin.test.mjs");
