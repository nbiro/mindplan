/**
 * Rules and their gates (SPEC §1.2, §3.5, §9.2): a write before the project rules reached the
 * session is Blocked: Rules, cleared by get_project and again needed after the rules change; an
 * orient_for_work reply that carries project_rules counts as delivery; a write on a node with rules
 * of its own is Blocked: Orientation until orient_for_work delivered them, a node with none is
 * never gated, and nothing is inherited (a Foundation's rules do not reach a dependent's reply or
 * gate it); MINDPLAN_ORIENT_GATE=off lifts both gates; command checks on rules run as config
 * rule_checks.commands allows, fail the check with the rule and exit code, and an invalid check line
 * is refused when written and fails the check when it reaches the graph another way.
 */
import { cli, makeNode, nodePath, readFile, reporter, rmTree, session, tmpProject, writeFile } from "./harness.mjs";

const { check, done } = reporter();

const root = tmpProject("rules", {
  files: {
    "src/db/db.ts": "export const db = 1;\n",
    "src/split/split.ts": 'import { db } from "../db/db.js";\nexport const split = db;\n',
  },
});
const a = await session(root, { rules: false });
await a.call("setup_project");

// --- the project rules gate ---
{
  const early = await a.blocked("create_node", { id: "c-ordering", type: "Capability", title: "Ordering", description: "Diners order and pay." });
  check("a write before get_project is Blocked: Rules naming get_project", early.startsWith("Blocked: Rules: create_node acts before the project rules reached you") && early.includes("get_project"), early);
  await a.call("get_project");
  await a.call("create_node", { id: "c-ordering", type: "Capability", title: "Ordering", description: "Diners order and pay." });
  const added = await a.call("patch_project", { rules: { add: ["Every money amount is in cents."] } });
  check("patch_project returns the new rules_version", /^[0-9a-f]{12}$/.test(added.rules_version ?? ""), JSON.stringify(added));
  const own = await a.raw("create_node", { id: "c-admin", type: "Capability", title: "Admin", description: "Staff run the place." });
  check("writing the rules delivers them to the author's session", !own.error, own.text);

  const b = await session(root, { rules: false });
  await b.call("get_project");
  await a.call("patch_project", { rules: { add: ["Never log a card number."] } });
  const stale = await b.blocked("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does x." });
  check("after the rules change, another session's write is Blocked: Rules again", stale.startsWith("Blocked: Rules"), stale);
  const oriented = await b.call("orient_for_work");
  check("an orient_for_work reply carries project_rules when they changed", JSON.stringify(oriented).includes("Never log a card number."), JSON.stringify(oriented).slice(0, 400));
  const after = await b.raw("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does x." });
  check("that delivery counts: the write goes through", !after.error, after.text);
  const again = await b.call("orient_for_work");
  check("project_rules are not repeated once delivered", !("project_rules" in again), JSON.stringify(again).slice(0, 300));
  const read = await b.raw("orient_for_work", { node_id: "c-x" });
  check("reads are never gated", !read.error);
  const removed = await a.call("patch_project", { rules: { remove: ["card number"] } });
  check("a rule is removed by a fragment matching exactly one", !readFile(root, "mindplan/project.md").includes("card number"), JSON.stringify(removed));
  await b.close();
}

// --- the orientation gate and no inheritance ---
await makeNode(a, { id: "f-db", type: "Foundation", title: "Database", description: "Stores orders for the behaviors that need them.", files: ["src/db/db.ts"] });
await a.call("patch_node_territory", { node_id: "f-db", rules: "- Every write goes through one transaction.\n- Never store a card number." });
check("node rules are a ## Rules section on the live file", readFile(root, nodePath("Foundation", "f-db")).includes("## Rules\n\n- Every write goes through one transaction."));
await makeNode(a, {
  id: "i-split",
  type: "Interaction",
  title: "Split the check",
  description: "A diner splits the bill and pays their own share.",
  edges: [{ edge_type: "belongs_to", target_id: "c-ordering" }, { edge_type: "depends_on", target_id: "f-db" }],
  files: ["src/split/split.ts"],
});
{
  const c = await session(root);
  const gated = await c.blocked("patch_node_territory", { node_id: "f-db", section: "## Purpose", text: "One place for orders." });
  check(
    "a write on a node with rules is Blocked: Orientation naming orient_for_work",
    gated.startsWith('Blocked: Orientation: patch_node_territory acts on "f-db" before its rules reached you') && gated.includes('orient_for_work({ node_ids: ["f-db"], sections: ["rules"] })'),
    gated
  );
  const claim = await c.blocked("set_implementation_files", { node_id: "f-db", tests_add: ["src/db/"] });
  check("every write tool on that node is gated", claim.startsWith("Blocked: Orientation"), claim);
  const free = await c.raw("patch_node_territory", { node_id: "i-split", section: "## Purpose", text: "Pay without waiting." });
  check("a node with no rules of its own is never gated, even if it depends on one that has", !free.error, free.text);
  const create = await c.raw("create_node", { id: "i-tip", type: "Interaction", title: "Leave a tip", description: "A diner adds a tip.", edges: [{ edge_type: "depends_on", target_id: "f-db" }] });
  check("create_node is never gated", !create.error, create.text);

  const reply = await c.call("orient_for_work", { node_id: "i-split" });
  check("a dependent's node reply has no rules of its own and none inherited", reply.rules === "" && !JSON.stringify(reply).includes("one transaction"), JSON.stringify(reply).slice(0, 600));
  const link = (reply.links ?? []).find((l) => l.id === "f-db");
  check("the reply lists the linked node with its rule count", link?.edge === "depends_on" && link.rules === 2 && link.type === "Foundation" && typeof link.title === "string", JSON.stringify(reply.links));
  const still = await c.blocked("patch_node_territory", { node_id: "f-db", section: "## Purpose", text: "One place for orders." });
  check("reading a dependent does not unlock the Foundation", still.startsWith("Blocked: Orientation"), still);

  const db = await c.call("orient_for_work", { node_id: "f-db" });
  check("the node reply carries the node's own rules", db.rules.includes("one transaction") && !db.body.includes("## Rules"), JSON.stringify(db).slice(0, 400));
  const ok = await c.raw("patch_node_territory", { node_id: "f-db", section: "## Purpose", text: "One place for orders." });
  check("after orient_for_work the write goes through", !ok.error, ok.text);
  await a.call("patch_node_territory", { node_id: "f-db", rules: "- Every write goes through one transaction.\n- Reads never lock." });
  const changed = await c.blocked("patch_node_territory", { node_id: "f-db", section: "## Purpose", text: "One place for order data." });
  check("a rules change gates the node again", changed.startsWith("Blocked: Orientation"), changed);
  await c.call("orient_for_work", { node_ids: ["f-db"], sections: ["rules"] });
  const lean = await c.raw("patch_node_territory", { node_id: "f-db", section: "## Purpose", text: "One place for order data." });
  check("orient_for_work node_ids with sections rules delivers them too", !lean.error, lean.text);
  await c.close();

  const off = await session(root, { rules: false, env: { MINDPLAN_ORIENT_GATE: "off" } });
  const ungated = await off.raw("patch_node_territory", { node_id: "f-db", section: "## Purpose", text: "One place for orders." });
  check("MINDPLAN_ORIENT_GATE=off lifts the rules and orientation gates", !ungated.error, ungated.text);
  await off.close();
}

// --- command checks ---
{
  const bad = await a.blocked("patch_project", { rules: { add: ['Docs stay current.\n  check: {"grep": "TODO"}'] } });
  check("a rule with an invalid check line is refused when written", bad.startsWith("Blocked:") && bad.includes("command"), bad);
  const badNode = await a.blocked("patch_node_territory", { node_id: "f-db", rules: '- Reads never lock.\n  check: {not json}' });
  check("a node rule with a check line that is not JSON is refused", badNode.startsWith("Blocked:"), badNode);

  await a.call("patch_project", { rules: { add: ['The build stays green.\n  check: {"command": "node -e \\"process.exit(3)\\""}'] } });
  await a.call("get_project");
  const off = await a.call("run_check");
  check("with rule_checks.commands off (the default) commands are skipped with one info line", off.info.some((i) => i.startsWith("rule checks:")) && !JSON.stringify(off.failures).includes("Rule check"), JSON.stringify(off));
  await a.call("patch_project", { config: { rule_checks: { commands: "local" } } });
  const local = await a.call("run_check");
  const line = local.failures.find((f) => f.startsWith("Blocked: Rule check"));
  check('a failing command fails the check naming the rule and its exit code', line?.includes("project") && line.includes("The build stays green.") && line.includes("exit 3"), JSON.stringify(local.failures));
  const ci = cli(root, ["check"], { env: { CI: "true" } });
  check("local skips commands in CI", !ci.stderr.includes("Rule check") && (ci.stdout + ci.stderr).includes("rule checks"), ci.stdout + ci.stderr);
  await a.call("patch_project", { rules: { remove: ["The build stays green."] } });
  await a.call("get_project");
  await a.call("orient_for_work", { node_id: "f-db" });
  await a.call("patch_node_territory", { node_id: "f-db", rules: '- Reads never lock.\n  check: {"command": "node -e \\"process.exit(2)\\"", "expect_exit": 2}' });
  const pass = await a.call("run_check");
  check("a node rule's command that exits as expected passes", !JSON.stringify(pass.failures).includes("Rule check"), JSON.stringify(pass.failures));
  await a.call("orient_for_work", { node_id: "f-db" });
  await a.call("patch_node_territory", { node_id: "f-db", rules: '- Reads never lock.\n  check: {"command": "node -e \\"process.exit(1)\\""}' });
  const nodeFail = await a.call("run_check");
  check("a failing node rule command names the node", nodeFail.failures.some((f) => f.startsWith("Blocked: Rule check: f-db") && f.includes("Reads never lock.")), JSON.stringify(nodeFail.failures));

  // An invalid check line that reaches the graph by hand (a merge) fails the check.
  const file = nodePath("Foundation", "f-db");
  writeFile(root, file, readFile(root, file).replace(/check: \{"command"[^\n]*/, 'check: {"grep": "x"}'));
  const invalid = await a.call("run_check");
  check("an invalid check line in the graph fails the check", invalid.failures.some((f) => f.startsWith("Blocked: Rule check") && f.includes("f-db")), JSON.stringify(invalid.failures));
}

await a.close();
rmTree(root);
done("rules.test.mjs");
