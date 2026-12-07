/**
 * The check (SPEC §8): plans are invisible (a draft's claim owns nothing, so Coverage names starting
 * the plan); a file no node claims leads with the planning duty; Exclusivity, Presence (claims and
 * linked tests), and Imports (with the link_nodes fix or "not allowed") fail; the Changed files rule
 * fails a shipped node whose claimed file changed against the base with nothing recorded, and passes
 * on a text fix, a revision in progress, a confirmation, or a Bug that affects it — not on a draft
 * revision; the base is the explicit one, else the closest config `base` branch, and on the base
 * branch itself only the working tree counts; `tests` lists the linked tests of touched nodes; graph
 * file findings (conflict markers, duplicate ids, a decision id in two files) fail; the CLI prints
 * one line per failure and exits 0 or 1.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { cli, commitAll, git, makeNode, nodePath, readFile, reopen, reporter, rmTree, session, ship, tmpProject, writeFile } from "./harness.mjs";

const { check, done } = reporter();

const root = tmpProject("check", {
  files: {
    "src/db/db.ts": "export const db = 1;\n",
    "src/split/split.ts": 'import { db } from "../db/db.js";\nexport const split = db;\n',
    "src/split/split.test.ts": 'import { split } from "./split.js";\nexport const t = split;\n',
    "src/tip/tip.ts": "export const tip = 1;\n",
  },
});
const s = await session(root);
await s.call("setup_project");
await s.call("get_project");
await s.call("create_node", { id: "c-ordering", type: "Capability", title: "Ordering", description: "Diners order and pay." });
await makeNode(s, { id: "f-db", type: "Foundation", title: "Database", description: "Stores orders for the behaviors that need them.", files: ["src/db/db.ts"] });

const fails = (r) => JSON.stringify(r.failures);

// --- plans are invisible ---
{
  const r = await s.call("run_check");
  const db = r.failures.find((f) => f.includes('"src/db/db.ts"'));
  check("a file only a draft claims fails Coverage naming the plan and how to start it", db?.startsWith("Blocked: Coverage") && db.includes("f-db") && db.includes("draft") && db.includes("ready"), fails(r));
  check("a plan produces no warning", !r.warnings.some((w) => w.includes("f-db")), JSON.stringify(r.warnings));
  const none = r.failures.find((f) => f.includes('"src/tip/tip.ts"'));
  check("a file no node claims leads with the planning duty", none?.startsWith("Blocked: Coverage") && none.includes("A new behavior is a new node"), fails(r));
  check("run_check returns ok, base, failures, warnings, info, tests", ["ok", "base", "failures", "warnings", "info", "tests"].every((k) => k in r) && r.ok === false, Object.keys(r).join(","));
}

await ship(s, "f-db");
await makeNode(s, {
  id: "i-split",
  type: "Interaction",
  title: "Split the check",
  description: "A diner splits the bill and pays their own share.",
  edges: [{ edge_type: "belongs_to", target_id: "c-ordering" }, { edge_type: "depends_on", target_id: "f-db" }],
  files: ["src/split/"],
  tests: ["src/split/split.test.ts"],
});
await s.call("update_node_status", { node_id: "i-split", new_status: "ready" });
await s.call("update_node_status", { node_id: "i-split", new_status: "in-progress" });
{
  const r = await s.call("run_check");
  check("a slot being built owns its claims", !fails(r).includes("src/split/"), fails(r));
  check("a slot being built with no tests warns; one with tests does not", r.warnings.some((w) => w.startsWith("tests:") && w.includes("f-db")) === false && !r.warnings.some((w) => w.includes("i-split") && w.startsWith("tests:")), JSON.stringify(r.warnings));
}
await s.call("update_node_status", { node_id: "i-split", new_status: "ship" });
await makeNode(s, {
  id: "i-tip",
  type: "Interaction",
  title: "Leave a tip",
  description: "A diner adds a tip to their share.",
  edges: [{ edge_type: "belongs_to", target_id: "c-ordering" }, { edge_type: "depends_on", target_id: "f-db" }],
  files: ["src/tip/tip.ts"],
  tests: ["src/tip/"],
});
await ship(s, "i-tip");
commitAll(root, "shipped");
{
  const r = await s.call("run_check");
  check("a clean shipped graph passes on main", r.ok === true && r.base === "main", JSON.stringify(r));
  check("info names the base", r.info.some((i) => i.startsWith("base:") && i.includes("main")), JSON.stringify(r.info));
  const out = cli(root, ["check"]);
  check("the CLI prints ok and exits 0", out.status === 0 && out.stdout.includes("mindplan-mcp check: ok"), out.stdout + out.stderr);
}

// --- imports ---
{
  writeFile(root, "src/tip/tip.ts", 'import { split } from "../split/split.js";\nexport const tip = split;\n');
  const r = await s.call("run_check");
  const line = r.failures.find((f) => f.startsWith("Blocked: Imports"));
  check("an Interaction importing another Interaction fails Imports with not allowed", line?.includes("src/tip/tip.ts") && /not allowed/.test(line), fails(r));
  writeFile(root, "src/tip/tip.ts", "export const tip = 1;\n");
  await makeNode(s, { id: "f-money", type: "Foundation", title: "Money", description: "Rounds amounts to the cent.", files: ["src/money/money.ts"] });
  writeFile(root, "src/money/money.ts", "export const cent = 1;\n");
  await s.call("update_node_status", { node_id: "f-money", new_status: "ready" });
  await s.call("update_node_status", { node_id: "f-money", new_status: "in-progress" });
  writeFile(root, "src/tip/tip.ts", 'import { cent } from "../money/money.js";\nexport const tip = cent;\n');
  const r2 = await s.call("run_check");
  const fix = r2.failures.find((f) => f.startsWith("Blocked: Imports"));
  check("an import without its edge fails Imports with the link_nodes fix", fix?.includes("link_nodes") && fix.includes("f-money"), fails(r2));
  writeFile(root, "src/tip/tip.ts", "export const tip = 1;\n");
}

// --- exclusivity and presence (made out of band, as a merge could) ---
{
  const tipFile = path.join(root, ...nodePath("Interaction", "i-tip").split("/"));
  const before = fs.readFileSync(tipFile, "utf-8");
  fs.writeFileSync(tipFile, before.replace("  - src/tip/tip.ts", "  - src/tip/tip.ts\n  - src/db/db.ts"));
  const r = await s.call("run_check");
  check("two shipped owners of one file fail Exclusivity", r.failures.some((f) => f.startsWith("Blocked: Exclusivity") && f.includes("src/db/db.ts") && f.includes("f-db") && f.includes("i-tip")), fails(r));
  fs.writeFileSync(tipFile, before.replace("  - src/tip/tip.ts", "  - src/tip/tip.ts\n  - src/tip/gone.ts"));
  const r2 = await s.call("run_check");
  check("a shipped claim missing on disk fails Presence", r2.failures.some((f) => f.startsWith("Blocked: Presence") && f.includes("src/tip/gone.ts")), fails(r2));
  fs.writeFileSync(tipFile, before);
  await s.call("set_implementation_files", { node_id: "i-tip", tests_add: ["test/tip/*.spec.ts"] });
  const r3 = await s.call("run_check");
  check("a linked test of a shipped node that matches no file fails Presence", r3.failures.some((f) => f.startsWith("Blocked: Presence") && f.includes("test/tip/*.spec.ts")), fails(r3));
  await s.call("set_implementation_files", { node_id: "i-tip", tests_remove: ["test/tip/*.spec.ts"] });
  const claim = await s.blocked("set_implementation_files", { node_id: "f-money", add: ["src/db/db.ts"] });
  check("a claim on a file a shipped node owns is rejected", claim.startsWith("Blocked:") && claim.includes("f-db"), claim);
  await s.call("update_node_status", { node_id: "f-money", new_status: "cancelled" });
  fs.rmSync(path.join(root, "src", "money"), { recursive: true });
}
commitAll(root, "clean");
check("the graph is clean again", (await s.call("run_check")).ok === true);

// --- the Changed files rule, on a branch ---
git(root, "checkout", "-q", "-b", "feature");
const restoreGraph = () => {
  git(root, "checkout", "-q", "HEAD", "--", "mindplan");
  git(root, "clean", "-fdq", "--", "mindplan");
};
writeFile(root, "src/split/split.ts", 'import { db } from "../db/db.js";\nexport const split = db + 0;\n');
{
  const r = await s.call("run_check");
  const line = r.failures.find((f) => f.startsWith("Blocked: Changed files"));
  check(
    "a shipped node's claimed file changed against the base with nothing recorded fails",
    line?.includes('"i-split" (Interaction)') && line.includes("src/split/split.ts") && line.includes("against main") && line.includes("open_next") && line.includes("confirm"),
    fails(r)
  );
  check("the reply names the base", r.base === "main", r.base);
  check("tests lists the linked tests of the touched node", JSON.stringify(r.tests) === JSON.stringify(["src/split/split.test.ts"]), JSON.stringify(r.tests));
  check("an untouched node records nothing and is not named", !fails(r).includes('"f-db" (Foundation)') && !fails(r).includes('"i-tip"'), fails(r));
  const out = cli(root, ["check"]);
  check("the CLI prints one Blocked line per failure and exits 1", out.status === 1 && out.stderr.split("\n").filter((l) => l.startsWith("Blocked:")).length === r.failures.length, out.stderr);
}
{
  await s.call("patch_node_territory", { node_id: "i-split", reason: "text", replace: { find: "A diner asks for it.", with: "A diner asks for it at the table." } });
  const r = await s.call("run_check");
  check("a text fix in place records the change", r.ok === true, fails(r));
  restoreGraph();
}
{
  await reopen(s, "i-split", "round", "Shares round up to the cent.");
  const draft = await s.call("run_check");
  check("a draft revision does not count", fails(draft).includes("Changed files"), fails(draft));
  await s.call("update_node_status", { node_id: "i-split", change: "round", new_status: "ready" });
  await s.call("update_node_status", { node_id: "i-split", change: "round", new_status: "in-progress" });
  const building = await s.call("run_check");
  check("a revision in progress records the change", building.ok === true, fails(building));
  restoreGraph();
}
{
  await s.call("patch_node_territory", { node_id: "i-split", confirm: { change: "rename", note: "Renamed a constant; behavior unchanged." } });
  const r = await s.call("run_check");
  check("a confirmation records the change", r.ok === true, fails(r));
  restoreGraph();
}
{
  await s.call("create_node", { id: "bug-zero", type: "Bug", title: "Zero split", description: "A zero share breaks the split.", edges: [{ edge_type: "affects", target_id: "i-split" }] });
  const r = await s.call("run_check");
  check("a Bug changed on the branch that affects the node records the change", r.ok === true, fails(r));
  restoreGraph();
}
check("with the graph restored the rule fails again", fails(await s.call("run_check")).includes("Changed files"));

// --- base selection ---
{
  commitAll(root, "feature work");
  const self = await s.call("run_check", { base: "feature" });
  check("an explicit base is used and named", self.base === "feature" && self.ok === true, JSON.stringify(self));
  const cliBase = cli(root, ["check", "--base", "feature"]);
  check("the CLI takes --base", cliBase.status === 0, cliBase.stdout + cliBase.stderr);
  const vsMain = await s.call("run_check", { base: "main" });
  check("committed work counts against the base", fails(vsMain).includes("Changed files"), fails(vsMain));

  // develop is main plus a commit; feature-2 branches from develop: config base picks the closest.
  git(root, "checkout", "-q", "main");
  git(root, "checkout", "-q", "-b", "develop");
  writeFile(root, "src/tip/tip.ts", "export const tip = 2;\n");
  await s.call("patch_node_territory", { node_id: "i-tip", confirm: { change: "tip-two", note: "Constant bump." } });
  commitAll(root, "develop work");
  git(root, "checkout", "-q", "-b", "feature-2");
  await s.call("patch_project", { config: { base: ["main", "develop"] } });
  commitAll(root, "config");
  const closest = await s.call("run_check");
  check("config base picks the listed branch with the most recent merge base", closest.base === "develop" && closest.ok === true, JSON.stringify(closest));

  git(root, "checkout", "-q", "main");
  const onMain = await s.call("run_check");
  check("on the base branch with a clean tree the check passes", onMain.ok === true && onMain.base === "main", JSON.stringify(onMain));
  writeFile(root, "src/db/db.ts", "export const db = 2;\n");
  const dirty = await s.call("run_check");
  check("on the base branch the working tree counts", dirty.failures.some((f) => f.startsWith("Blocked: Changed files") && f.includes("f-db")), fails(dirty));
  git(root, "checkout", "-q", "--", "src/db/db.ts");

  // On a configured base branch, the check compares with the other listed base.
  git(root, "checkout", "-q", "develop");
  await s.call("patch_project", { config: { base: ["main", "develop"] } });
  const onDevelop = await s.call("run_check");
  check("on a base branch with another base listed, the check compares with it", onDevelop.base === "main", JSON.stringify(onDevelop));
  git(root, "checkout", "-q", "--", ".");
  git(root, "clean", "-fdq", "--", "mindplan");

  // A node merged unshipped and first shipped on a branch needs nothing more recorded.
  git(root, "checkout", "-q", "main");
  await makeNode(s, { id: "f-late", type: "Foundation", title: "Late", description: "Keeps late orders for the behaviors that need them.", files: ["src/late/late.ts"], tests: ["src/late/late.test.ts"] });
  writeFile(root, "src/late/late.ts", "export const late = 1;\n");
  writeFile(root, "src/late/late.test.ts", "export {};\n");
  await s.call("update_node_status", { node_id: "f-late", new_status: "ready" });
  await s.call("update_node_status", { node_id: "f-late", new_status: "in-progress" });
  commitAll(root, "f-late in progress");
  git(root, "checkout", "-q", "-b", "late");
  writeFile(root, "src/late/late.ts", "export const late = 2;\n");
  await s.call("update_node_status", { node_id: "f-late", new_status: "ship" });
  const firstShip = await s.call("run_check");
  check("a node first shipped on the branch needs no confirmation", !fails(firstShip).includes('"f-late"'), fails(firstShip));
}

// --- graph file findings ---
{
  const project = path.join(root, "mindplan", "project.md");
  const before = fs.readFileSync(project, "utf-8");
  fs.writeFileSync(project, `${before}<<<<<<< HEAD\n- One rule.\n=======\n- Another rule.\n>>>>>>> feature\n`);
  const r = await s.call("run_check");
  check("conflict markers under mindplan/ fail Graph naming the file", r.failures.some((f) => f.startsWith("Blocked: Graph") && f.includes("mindplan/project.md")), fails(r));
  fs.writeFileSync(project, before);

  const dup = path.join(root, "mindplan", "foundations", "i-tip");
  fs.cpSync(path.join(root, "mindplan", "interactions", "i-tip"), dup, { recursive: true });
  const r2 = await s.call("run_check");
  check("a node id in two folders fails Graph", r2.failures.some((f) => f.startsWith("Blocked: Graph") && f.includes("i-tip")), fails(r2));
  fs.rmSync(dup, { recursive: true });

  const rec = await s.call("record_decision", { node_id: "f-db", decision: "One table per record.", alternatives: ["A document store (no joins)"], why: "Joins." });
  const id = rec.id;
  writeFile(root, `mindplan/interactions/i-tip/decisions/${id}.md`, readFile(root, `mindplan/foundations/f-db/decisions/${id}.md`));
  const r3 = await s.call("run_check");
  check("a decision id recorded in two files fails Graph", r3.failures.some((f) => f.startsWith("Blocked: Graph") && f.includes(id)), fails(r3));
  fs.rmSync(path.join(root, "mindplan", "interactions", "i-tip", "decisions"), { recursive: true });
}

// --- outside git the Changed files rule is skipped with an info line ---
{
  const bare = tmpProject("check-nogit", { git: false, files: { "src/a.ts": "export const a = 1;\n" } });
  const b = await session(bare);
  await b.call("setup_project");
  await b.call("get_project");
  await makeNode(b, { id: "f-a", type: "Foundation", title: "A", description: "Provides a for others.", files: ["src/a.ts"], tests: ["src/"] });
  await ship(b, "f-a");
  const r = await b.call("run_check");
  check("outside git the check runs and says the Changed files rule was skipped", r.ok === true && r.info.some((i) => /git/i.test(i)), JSON.stringify(r));
  await b.close();
  rmTree(bare);
}

await s.close();
rmTree(root);
done("check.test.mjs");
