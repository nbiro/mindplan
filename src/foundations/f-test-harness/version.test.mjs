/**
 * Tools, setup, and the version gate (SPEC §1.3, §9.1, §9.2, §10, §12): tools/list holds exactly the
 * sixteen tools with short descriptions and the right annotations; the server instructions are a
 * pointer; without mindplan/ every gated tool is Blocked naming setup_project, which creates the
 * graph and stamps it at level 5; a graph ahead of the server or below level 4 is Blocked; the
 * check fails in the same states; get_project says restart once the package is replaced under a
 * running server; startup answers initialize before any graph work and logs early exits and
 * crashes; the CLI answers help, --version, doctor, and unknown commands.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { cleanEnv, cli, pkgVersion, reporter, rmTree, serverEntry, session, tmpProject, toolRoot } from "./harness.mjs";

const { check, done } = reporter();
const { compareVersions } = await import(pathToFileURL(path.join(toolRoot, "dist/foundations/f-territory-store/version.js")).href);
const { MIGRATION_LEVEL } = await import(pathToFileURL(path.join(toolRoot, "dist/foundations/f-graph-migrations/migrations.js")).href);

const TOOLS = [
  "get_project",
  "get_spec",
  "orient_for_work",
  "get_mindplan_graph",
  "search_graph",
  "get_blast_radius",
  "run_check",
  "create_node",
  "patch_node_territory",
  "link_nodes",
  "set_implementation_files",
  "record_decision",
  "open_next",
  "update_node_status",
  "patch_project",
  "setup_project",
];
const READ_TOOLS = TOOLS.slice(0, 7);

check("the server migrates to level 5", MIGRATION_LEVEL === 5, String(MIGRATION_LEVEL));

// --- tools/list and instructions ---
{
  const root = tmpProject("tools", { git: false });
  const s = await session(root, { rules: false });
  const { tools } = await s.client.listTools();
  const names = tools.map((t) => t.name);
  check("tools/list holds exactly the sixteen tools, in order", JSON.stringify(names) === JSON.stringify(TOOLS), names.join(","));
  const long = tools.filter((t) => (t.description ?? "").length > 300).map((t) => `${t.name}=${t.description.length}`);
  check("every tool description is at most 300 characters", long.length === 0, long.join(", "));
  check("every tool has a title", tools.every((t) => t.title || t.annotations?.title), names.join(","));
  const readOk = tools
    .filter((t) => READ_TOOLS.includes(t.name))
    .every((t) => t.annotations?.readOnlyHint === true && t.annotations?.idempotentHint === true);
  check("the read tools are annotated readOnlyHint and idempotentHint", readOk, JSON.stringify(tools.map((t) => [t.name, t.annotations])));
  const writes = tools.filter((t) => !READ_TOOLS.includes(t.name));
  check("no write tool is annotated read-only", writes.every((t) => t.annotations?.readOnlyHint === false));
  const destructive = tools.filter((t) => t.annotations?.destructiveHint === true).map((t) => t.name).sort();
  check("link_nodes and update_node_status carry destructiveHint", JSON.stringify(destructive) === JSON.stringify(["link_nodes", "update_node_status"]), destructive.join(","));
  check("openWorldHint is always false", tools.every((t) => t.annotations?.openWorldHint === false));
  const noRoot = tools.filter((t) => !t.inputSchema?.properties?.root).map((t) => t.name);
  check("every tool takes root", noRoot.length === 0, noRoot.join(","));
  const instructions = s.client.getInstructions() ?? "";
  check(
    "the server instructions are a short pointer to get_project",
    instructions.includes("get_project") && instructions.includes("run_check") && instructions.length < 1200,
    instructions
  );
  await s.close();
  check("listing tools created no mindplan/", !fs.existsSync(path.join(root, "mindplan")));
  rmTree(root);
}

// --- no graph, then setup ---
{
  const root = tmpProject("setup");
  fs.writeFileSync(path.join(root, "CLAUDE.md"), "# Mine\n");
  const s = await session(root, { rules: false });
  check("the server creates no mindplan/ at boot", !fs.existsSync(path.join(root, "mindplan")));
  const project = await s.raw("get_project");
  check("get_project answers without a graph and names setup_project", !project.error && /setup_project/.test(project.json?.version ?? ""), project.text);
  const blocked = await s.raw("orient_for_work");
  check("a gated tool is Blocked: Version naming setup_project", blocked.error && blocked.text.startsWith("Blocked: Version") && blocked.text.includes("setup_project"), blocked.text);
  const write = await s.raw("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does x." });
  check("a gated write is Blocked: Version too", write.error && write.text.startsWith("Blocked: Version"), write.text);
  const spec = await s.raw("get_spec", { topic: "revisions" });
  check("get_spec answers without a graph", !spec.error && spec.json?.text?.includes("Reopen"), spec.text.slice(0, 200));
  const skill = await s.raw("get_spec", { topic: "skill:plan-project" });
  check("get_spec serves a skill", !skill.error && (skill.json?.text ?? "").length > 200, skill.text.slice(0, 200));
  const runCheck = await s.raw("run_check");
  check(
    "run_check without a graph fails with Blocked: Version",
    (runCheck.error && runCheck.text.includes("Blocked: Version")) || (runCheck.json?.ok === false && JSON.stringify(runCheck.json).includes("Blocked: Version")),
    runCheck.text
  );
  const noCheck = cli(root, ["check"]);
  check("the CLI check fails without a graph, naming setup_project", noCheck.status === 1 && noCheck.stderr.includes("Blocked: Version") && noCheck.stderr.includes("setup_project"), noCheck.stderr);

  const setup = await s.raw("setup_project");
  check("setup_project creates the graph", !setup.error && setup.json?.created === true, setup.text);
  const stamp = JSON.parse(fs.readFileSync(path.join(root, "mindplan", "version.json"), "utf-8"));
  check("setup stamps the package, graph 1, and level 5", stamp.package === pkgVersion && stamp.graph === 1 && stamp.migrations === 5, JSON.stringify(stamp));
  check(
    "setup lists the files it wrote",
    ["mindplan/config.json", "mindplan/project.md", "mindplan/version.json", "mindplan/.gitignore"].every((p) => setup.json.changed_files.includes(p)),
    JSON.stringify(setup.json.changed_files)
  );
  check("setup starts with git ignoring map.md", fs.readFileSync(path.join(root, "mindplan", ".gitignore"), "utf-8").split(/\r?\n/).includes("map.md"));
  const config = JSON.parse(fs.readFileSync(path.join(root, "mindplan", "config.json"), "utf-8"));
  check("setup writes the default config", JSON.stringify(config.sources) === '["src/**"]' && JSON.stringify(config.exclude) === "[]", JSON.stringify(config));
  check(
    "setup returns the MINDPLAN.md pointer and the guide",
    setup.json.pointer.includes("get_project") && setup.json.guide.includes("MINDPLAN.md"),
    setup.text.slice(0, 300)
  );
  check(
    "setup writes no file the user owns",
    fs.readFileSync(path.join(root, "CLAUDE.md"), "utf-8") === "# Mine\n" && !["AGENTS.md", "MINDPLAN.md", ".claude"].some((f) => fs.existsSync(path.join(root, f))),
    fs.readdirSync(root).join(",")
  );
  check("setup in a Claude Code project offers the hook", setup.json.hook?.installed === false && /install_hook/.test(setup.json.hook?.offer ?? ""), JSON.stringify(setup.json.hook));
  const after = await s.raw("orient_for_work");
  check("after setup the gated tools answer", !after.error, after.text);
  const again = await s.raw("setup_project");
  check("a second setup writes nothing", !again.error && again.json.created === false && again.json.changed_files.length === 0, again.text.slice(0, 300));
  const project2 = await s.raw("get_project");
  check("get_project carries no version once current", !project2.error && project2.json.version === undefined, project2.text.slice(0, 200));
  check(
    "get_project returns path, description, rules, rules_version, playbook, check",
    ["path", "description", "rules", "rules_version", "playbook", "check"].every((k) => k in project2.json) && /^[0-9a-f]{12}$/.test(project2.json.rules_version),
    Object.keys(project2.json).join(",")
  );
  const rulesOnly = await s.call("get_project", { rules_only: true });
  check("get_project rules_only returns path, rules, rules_version", JSON.stringify(Object.keys(rulesOnly).sort()) === JSON.stringify(["path", "rules", "rules_version"]), JSON.stringify(rulesOnly));
  const okCheck = cli(root, ["check"]);
  check("the CLI check passes after setup", okCheck.status === 0 && okCheck.stdout.includes("mindplan-mcp check: ok"), okCheck.stderr + okCheck.stdout);
  const hooked = await s.raw("setup_project", { install_hook: true });
  const settings = JSON.parse(fs.readFileSync(path.join(root, ".claude", "settings.json"), "utf-8"));
  check(
    "setup_project install_hook merges the pre-tool-use hook into .claude/settings.json",
    !hooked.error && hooked.json.changed_files.includes(".claude/settings.json") && /hook pre-tool-use/.test(JSON.stringify(settings.hooks?.PreToolUse)),
    hooked.text.slice(0, 300)
  );
  const hookedAgain = await s.raw("setup_project", { install_hook: true });
  const settingsAgain = JSON.parse(fs.readFileSync(path.join(root, ".claude", "settings.json"), "utf-8"));
  check("an installed hook is never added twice", !hookedAgain.error && settingsAgain.hooks.PreToolUse.length === 1, JSON.stringify(settingsAgain));
  await s.close();
  rmTree(root);
}

// --- empty folders without a stamp or node: still setup ---
{
  const root = tmpProject("setup-empty", { git: false });
  for (const dir of ["capabilities", "foundations"]) fs.mkdirSync(path.join(root, "mindplan", dir), { recursive: true });
  const s = await session(root, { rules: false });
  const blocked = await s.raw("orient_for_work");
  check("empty folders without a stamp are Blocked naming setup_project", blocked.error && blocked.text.includes("setup_project"), blocked.text);
  const setup = await s.raw("setup_project");
  check("setup_project finishes a graph that has folders but no stamp", !setup.error && setup.json.created === true, setup.text.slice(0, 300));
  await s.close();
  rmTree(root);
}

/** A set-up project whose stamp is then rewritten. */
async function stamped(label, patch) {
  const root = tmpProject(label, { git: false });
  const s = await session(root, { rules: false });
  await s.call("setup_project");
  await s.close();
  const file = path.join(root, "mindplan", "version.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf-8")), ...patch }) + "\n");
  return root;
}

// --- a graph below level 4 predates this release ---
{
  const root = await stamped("level3", { migrations: 3 });
  const s = await session(root, { rules: false });
  const project = await s.call("get_project");
  check("get_project names mindplan-mcp 0.27 for a level-3 graph", /0\.27/.test(project.version ?? ""), JSON.stringify(project.version));
  const gated = await s.raw("orient_for_work");
  check("a gated tool on a level-3 graph is Blocked: Version naming 0.27", gated.error && gated.text.startsWith("Blocked: Version") && gated.text.includes("0.27"), gated.text);
  const setup = await s.raw("setup_project");
  check("setup_project on a level-3 graph is Blocked", setup.error && setup.text.startsWith("Blocked:") && setup.text.includes("0.27"), setup.text);
  const stamp = JSON.parse(fs.readFileSync(path.join(root, "mindplan", "version.json"), "utf-8"));
  check("a refused setup leaves the level-3 stamp", stamp.migrations === 3, JSON.stringify(stamp));
  const cliCheck = cli(root, ["check"]);
  check("the CLI check fails on a level-3 graph", cliCheck.status === 1 && cliCheck.stderr.includes("Blocked: Version"), cliCheck.stderr);
  await s.close();
  rmTree(root);
}

// --- a missing stamp beside nodes: Blocked, not migratable ---
{
  const root = await stamped("nostamp", {});
  fs.mkdirSync(path.join(root, "mindplan", "capabilities", "c-x"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "mindplan", "capabilities", "c-x", "c-x.mdx"),
    "---\nid: c-x\ntype: Capability\ntitle: X\ndescription: X.\nstate: draft\ncreated_at: 2026-01-01T00:00:00.000Z\nupdated_at: 2026-01-01T00:00:00.000Z\n---\n\n# X\n"
  );
  fs.rmSync(path.join(root, "mindplan", "version.json"));
  const s = await session(root, { rules: false });
  const gated = await s.raw("orient_for_work");
  check("a graph with nodes and no stamp is Blocked: Version", gated.error && gated.text.startsWith("Blocked: Version") && gated.text.includes("version.json"), gated.text);
  await s.close();
  rmTree(root);
}

// --- graph ahead of the server ---
{
  const root = await stamped("ahead", { package: "99.0.0", migrations: MIGRATION_LEVEL + 1 });
  const s = await session(root, { rules: false });
  const project = await s.call("get_project");
  check("get_project names the package for a graph ahead of the server", (project.version ?? "").includes("mindplan-mcp@99.0.0"), JSON.stringify(project.version));
  const blocked = await s.raw("orient_for_work");
  const setup = await s.raw("setup_project");
  check("gated tools and setup are Blocked on a graph ahead of the server", blocked.error && blocked.text.includes("99.0.0") && setup.error, [blocked.text, setup.text].join(" | "));
  const stamp = JSON.parse(fs.readFileSync(path.join(root, "mindplan", "version.json"), "utf-8"));
  check("a refused setup leaves the newer stamp", stamp.package === "99.0.0");
  await s.close();
  rmTree(root);
}

// --- MINDPLAN_VERSION_GATE=off lets a fixture without a stamp through ---
{
  const root = tmpProject("gate-off", { git: false });
  fs.mkdirSync(path.join(root, "mindplan"), { recursive: true });
  fs.writeFileSync(path.join(root, "mindplan", "config.json"), JSON.stringify({ sources: ["src/**"], exclude: [] }) + "\n");
  fs.mkdirSync(path.join(root, "mindplan", "capabilities", "c-x"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "mindplan", "capabilities", "c-x", "c-x.mdx"),
    "---\nid: c-x\ntype: Capability\ntitle: X\ndescription: X.\nstate: draft\ncreated_at: 2026-01-01T00:00:00.000Z\nupdated_at: 2026-01-01T00:00:00.000Z\n---\n\n# X\n"
  );
  const s = await session(root, { env: { MINDPLAN_VERSION_GATE: "off" } });
  const res = await s.raw("orient_for_work", { node_id: "c-x" });
  check("MINDPLAN_VERSION_GATE=off turns the gate off", !res.error, res.text.slice(0, 200));
  await s.close();
  rmTree(root);
}

// --- a package replaced under the running server: get_project says restart ---
{
  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "mindplan-pkg-"));
  const root = tmpProject("restart", { git: false });
  let s;
  try {
    fs.copyFileSync(path.join(toolRoot, "package.json"), path.join(pkg, "package.json"));
    fs.cpSync(path.join(toolRoot, "dist"), path.join(pkg, "dist"), { recursive: true });
    fs.cpSync(path.join(toolRoot, "templates"), path.join(pkg, "templates"), { recursive: true });
    fs.symlinkSync(path.join(toolRoot, "node_modules"), path.join(pkg, "node_modules"), "junction");
    s = await session(root, { entry: path.join(pkg, "dist", "index.js"), rules: false });
    const before = await s.call("get_project");
    check("get_project has no restart while the booted package is installed", before.restart === undefined, JSON.stringify(before.restart));
    const manifest = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf-8"));
    fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ ...manifest, version: "99.0.0" }, null, 2) + "\n");
    const after = await s.call("get_project");
    check(
      "get_project names the installed and running versions after the package is replaced",
      typeof after.restart === "string" && after.restart.includes("99.0.0") && after.restart.includes(pkgVersion),
      JSON.stringify(after.restart)
    );
    await s.call("setup_project");
    const current = await s.call("get_project");
    check("restart stays on a current graph, with no version", typeof current.restart === "string" && current.version === undefined, JSON.stringify(current).slice(0, 300));
    const gated = await s.raw("orient_for_work");
    check("restart gates no tool", !gated.error, gated.text);
  } finally {
    await s?.close();
    rmTree(root);
    try {
      fs.unlinkSync(path.join(pkg, "node_modules"));
    } catch {}
    rmTree(pkg);
  }
}

// --- startup: initialize first; early exits and crashes are logged ---
function rawServer(root, env = {}) {
  const child = spawn(process.execPath, [serverEntry], { env: cleanEnv({ MINDPLAN_ROOT: root, ...env }), stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise((resolve) => child.on("exit", (code) => resolve(code)));
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  const until = (pred, ms) =>
    new Promise((resolve) => {
      const start = Date.now();
      const tick = () => (pred() ? resolve(true) : Date.now() - start > ms ? resolve(false) : setTimeout(tick, 20));
      tick();
    });
  return { child, exited, send, until, out: () => stdout, err: () => stderr };
}
const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "startup-test", version: "1" } },
};
{
  const root = tmpProject("big", { git: false });
  for (let i = 0; i < 800; i++) {
    const id = `c-${String(i).padStart(4, "0")}`;
    const dir = path.join(root, "mindplan", "capabilities", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, `${id}.mdx`),
      `---\nid: ${id}\ntype: Capability\ntitle: C ${i}\ndescription: A capability.\nstate: draft\ncreated_at: 2026-01-01T00:00:00.000Z\nupdated_at: 2026-01-01T00:00:00.000Z\n---\n\n# C ${i}\n`
    );
  }
  const server = rawServer(root);
  try {
    server.send(INITIALIZE);
    const answered = await server.until(() => server.out().includes("\n"), 15000);
    let reply = null;
    try {
      reply = JSON.parse(server.out().split("\n")[0]);
    } catch {}
    check("an 800-node graph: initialize is answered", answered && reply?.id === 1 && !!reply.result?.serverInfo, server.out().slice(0, 200));
    check("stdout carries only JSON-RPC", server.out().split("\n").filter(Boolean).every((l) => l.startsWith("{")), server.out().slice(0, 300));
  } finally {
    server.child.kill();
    await server.exited;
    rmTree(root);
  }
}
{
  const root = tmpProject("early-exit", { git: false });
  const server = rawServer(root);
  server.child.stdin.end();
  const code = await Promise.race([server.exited, new Promise((r) => setTimeout(() => r("timeout"), 10000))]);
  if (code === "timeout") {
    server.child.kill();
    await server.exited;
  }
  check(
    "stdin closed before initialize: the server logs why and exits 0",
    code === 0 && server.err().includes("mindplan-mcp: exiting (stdin closed before initialize)"),
    `${code} ${server.err()}`
  );
  check("an early exit writes nothing to stdout", server.out() === "", server.out());
  rmTree(root);
}
for (const [mode, label] of [["boot", "an uncaught exception"], ["rejection", "an unhandled rejection"]]) {
  const root = tmpProject("crash", { git: false });
  const server = rawServer(root, { MINDPLAN_TEST_CRASH: mode });
  server.send(INITIALIZE);
  await server.until(() => server.out().includes("\n"), 10000);
  server.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const code = await Promise.race([server.exited, new Promise((r) => setTimeout(() => r("timeout"), 10000))]);
  if (code === "timeout") {
    server.child.kill();
    await server.exited;
  }
  check(`${label} logs mindplan-mcp: fatal: and exits 1`, code === 1 && /mindplan-mcp: fatal: .*MINDPLAN_TEST_CRASH/.test(server.err()), `${code} ${server.err()}`);
  rmTree(root);
}

// --- CLI ---
{
  const root = tmpProject("cli", { git: false });
  const help = cli(root, ["help"]);
  check(
    "help lists check, view, doctor, force-unship, hook",
    help.status === 0 && ["check", "view", "doctor", "force-unship", "hook"].every((c) => help.stdout.includes(`mindplan-mcp ${c}`)),
    help.stdout
  );
  check("--version prints the package version", cli(root, ["--version"]).stdout.trim() === pkgVersion);
  const unknown = cli(root, ["init"]);
  check("an unknown command (init) exits 1 and writes nothing", unknown.status === 1 && fs.readdirSync(root).length === 0, unknown.stderr);
  const doctor = cli(root, ["doctor"]);
  let report = null;
  try {
    report = JSON.parse(doctor.stdout);
  } catch {}
  check(
    "doctor reports versions, root, and a setup status without a graph",
    doctor.status === 0 && report?.version === pkgVersion && report?.node === process.version && report?.graph?.status === "setup",
    doctor.stdout.slice(0, 400)
  );
  check("doctor on a missing graph creates no mindplan/", !fs.existsSync(path.join(root, "mindplan")));
  rmTree(root);
}

// --- SemVer comparison ---
check("1.2.3 < 1.10.0", compareVersions("1.2.3", "1.10.0") < 0);
check("a pre-release sorts before its release", compareVersions("1.0.0-rc.1", "1.0.0") < 0);
check("build metadata is ignored", compareVersions("1.0.0+abc", "1.0.0") === 0);

done("version.test.mjs");
