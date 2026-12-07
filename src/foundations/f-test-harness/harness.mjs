/**
 * Shared helpers for the suites in this folder (not a suite itself): scratch projects in git, an
 * MCP session over stdio against dist/index.js, the CLI and its hooks, scaffold-free node bodies,
 * and a pass/fail reporter. Every session starts with the gates on (no MINDPLAN_ORIENT_GATE or
 * MINDPLAN_VERSION_GATE switch) and reads get_project first, as an agent does.
 */
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const toolRoot = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
export const serverEntry = path.join(toolRoot, "dist", "index.js");
export const pkgVersion = JSON.parse(fs.readFileSync(path.join(toolRoot, "package.json"), "utf-8")).version;

/** The environment every spawned server and CLI gets: gates on, not in CI. */
export function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of ["CI", "MINDPLAN_ORIENT_GATE", "MINDPLAN_VERSION_GATE", "MINDPLAN_ROOT", "GITHUB_ACTIONS"]) delete env[key];
  return { ...env, ...extra };
}

/** A pass/fail reporter: `check(label, cond, detail)`, then `done(name)` exits 1 on any failure. */
export function reporter() {
  let failures = 0;
  const check = (label, condition, detail = "") => {
    if (condition) console.log(`ok   ${label}`);
    else {
      failures++;
      const d = typeof detail === "string" ? detail : JSON.stringify(detail);
      console.log(`FAIL ${label}${d ? `: ${d.slice(0, 1200)}` : ""}`);
    }
    return Boolean(condition);
  };
  const done = (name) => {
    if (failures > 0) {
      console.log(`\n${name}: ${failures} check(s) failed.`);
      process.exit(1);
    }
    console.log(`\n${name}: all ok`);
    process.exit(0);
  };
  return { check, done, failures: () => failures };
}

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A scratch directory; with `git`, a repository on `main` with one commit of `files`. */
export function tmpProject(label, { git: useGit = true, files = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `mindplan-${label}-`));
  for (const [rel, text] of Object.entries(files)) writeFile(root, rel, text);
  if (useGit) {
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "user.name", "Test");
    git(root, "config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(root, ".gitignore"), ".mindplan-cache/\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "init", "--allow-empty");
  }
  return root;
}

export function writeFile(root, rel, text) {
  const abs = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, text);
  return abs;
}

export function readFile(root, rel) {
  return fs.readFileSync(path.join(root, ...rel.split("/")), "utf-8");
}

export function exists(root, rel) {
  return fs.existsSync(path.join(root, ...rel.split("/")));
}

export function commitAll(root, message = "commit") {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message, "--allow-empty");
}

export function rmTree(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Windows may hold a file a moment longer; a temp folder left behind is harmless.
  }
}

/**
 * One MCP session on `root`. `raw` returns { error, text, json }; `call` throws on a tool error and
 * returns the parsed JSON; `blocked` asserts nothing, it returns the error text ("" when the call
 * succeeded). Unless `rules: false`, get_project is called first.
 */
export async function session(root, { env = {}, rules = true, entry = serverEntry } = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: cleanEnv({ MINDPLAN_ROOT: root, ...env }),
    stderr: "ignore",
  });
  const client = new Client({ name: "mindplan-test", version: "0.1.0" });
  await client.connect(transport);
  const raw = async (tool, args = {}) => {
    const res = await client.callTool({ name: tool, arguments: args });
    const text = res.content?.[0]?.text ?? "";
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { error: Boolean(res.isError), text, json };
  };
  const call = async (tool, args = {}) => {
    const r = await raw(tool, args);
    if (r.error) throw new Error(`${tool} ${JSON.stringify(args).slice(0, 200)}: ${r.text}`);
    return r.json ?? r.text;
  };
  const blocked = async (tool, args = {}) => {
    const r = await raw(tool, args);
    return r.error ? r.text : "";
  };
  if (rules) await raw("get_project");
  return { client, raw, call, blocked, close: () => client.close() };
}

/** Runs the CLI (`node dist/index.js ...args`) in `root`. */
export function cli(root, args, { input = "", env = {} } = {}) {
  const res = spawnSync(process.execPath, [serverEntry, ...args], {
    cwd: root,
    input,
    env: cleanEnv({ MINDPLAN_ROOT: root, ...env }),
    encoding: "utf-8",
    timeout: 120_000,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

/** Runs `mindplan-mcp hook <name>` with the payload on stdin; `json` is the parsed answer or null. */
export function hook(root, name, payload, env = {}) {
  const res = cli(root, ["hook", name], { input: payload === undefined ? "" : JSON.stringify(payload), env });
  let json = null;
  try {
    json = JSON.parse(res.stdout.trim());
  } catch {
    json = null;
  }
  return { ...res, stdout: res.stdout.trim(), json };
}

// ---------------------------------------------------------------------------------------------
// Node text that passes the shape gates (SPEC §3.2, §3.3)
// ---------------------------------------------------------------------------------------------

export const BODY = {
  Foundation: (title) =>
    `# ${title}\n\nShared substrate for its dependents.\n\n## Purpose\n\nOne place for the shared data.\n\n## Contract\n\nDependents read and write records; a write is atomic.\n\n## Acceptance Criteria\n\n- A record written is read back unchanged.\n`,
  Interaction: (title) =>
    `# ${title}\n\nAn actor does one thing.\n\n## Purpose\n\nLet the actor reach the goal without help.\n\n## Actor & Trigger\n\nA diner asks for it.\n\n## Inputs & Outputs\n\nIn: an order. Out: a result.\n\n## Behavior\n\nThe diner picks an option and the result is shown.\n\n## Acceptance Criteria\n\n- The diner sees the result.\n`,
  Interface: (title) =>
    `# ${title}\n\nHow diners enter.\n\n## Purpose\n\nGive diners one entry point.\n\n## Kind\n\nA phone app.\n\n## Spec\n\nIt lists the behaviors it exposes and routes to them.\n\n## Acceptance Criteria\n\n- Every exposed behavior is reachable.\n`,
};

/** Creates a node and writes a body that passes the gates (Capabilities and Bugs keep the scaffold). */
export async function makeNode(s, { id, type, title = id, description, role, edges, change, files, tests }) {
  const args = { id, type, title, description: description ?? `The ${id} node does its one job.` };
  if (type === "Foundation") args.role = role ?? "infra";
  if (edges) args.edges = edges;
  if (change) args.change = change;
  await s.call("create_node", args);
  if (BODY[type]) await s.call("patch_node_territory", { node_id: id, body: BODY[type](title) });
  if (files) await s.call("set_implementation_files", { node_id: id, add: files });
  if (tests) await s.call("set_implementation_files", { node_id: id, tests_add: tests });
}

/** Walks one slot ready → in-progress → ship. */
export async function ship(s, id, change) {
  for (const new_status of ["ready", "in-progress", "ship"]) {
    await s.call("update_node_status", change ? { node_id: id, change, new_status } : { node_id: id, new_status });
  }
}

/** Opens a revision through the refusal and force (SPEC §4.5). */
export async function reopen(s, id, change, why = `The ${id} node must change for ${change}.`) {
  await s.raw("open_next", { node_id: id, change });
  return s.call("open_next", { node_id: id, change, force: true, why });
}

/** Path of a node's live file, by type. */
export function nodePath(type, id) {
  const folder = { Capability: "capabilities", Foundation: "foundations", Interaction: "interactions", Interface: "interfaces", Bug: "bugs" }[type];
  return `mindplan/${folder}/${id}/${id}.mdx`;
}
