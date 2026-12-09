/**
 * The read tools (SPEC §9.3): orient_for_work with no argument lists the Capabilities, with query
 * ranks rows (an exact id first), with node_id returns a node reply holding only that node (links
 * one line each with rule counts, no inherited rules or decisions, files with exists, tests,
 * dependents, revisions, shape), with node_ids lean rows, with change the members; search_graph finds
 * lines (with node_id each match carries a unique snippet usable as replace.find) and a file's
 * owner; get_blast_radius lists dependents and the linked tests of everything reached, by node and
 * by change; get_mindplan_graph pages and filters; get_spec lists and serves topics.
 */
import { makeNode, reopen, reporter, rmTree, session, ship, tmpProject } from "./harness.mjs";

const { check, done } = reporter();

const root = tmpProject("read", {
  files: {
    "src/db/db.ts": "export const db = 1;\n",
    "src/db/db.test.ts": "export const t = 1;\n",
    "src/split/split.ts": 'import { db } from "../db/db.js";\nexport const split = db;\n',
    "src/split/split.test.ts": "export const t = 1;\n",
    "src/web/web.ts": 'import { split } from "../split/split.js";\nexport const web = split;\n',
    "src/web/web.test.ts": "export const t = 1;\n",
  },
});
const s = await session(root);
await s.call("setup_project");
await s.call("get_project");
await s.call("create_node", { id: "c-ordering", type: "Capability", title: "Ordering", description: "Diners order and pay." });
await makeNode(s, { id: "f-db", type: "Foundation", title: "Database", description: "Stores orders for the behaviors that need them.", files: ["src/db/db.ts", "src/db/db.test.ts"], tests: ["src/db/db.test.ts"] });
await s.call("patch_node_territory", { node_id: "f-db", rules: "- Every write is one transaction." });
await s.call("orient_for_work", { node_id: "f-db" });
await s.call("record_decision", { node_id: "f-db", decision: "One table per record.", alternatives: ["A document store (no joins)"], why: "Joins.", id: "d-tables" });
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
await ship(s, "i-split");
await makeNode(s, {
  id: "if-app",
  type: "Interface",
  title: "Diner app",
  description: "The diner phone app.",
  edges: [{ edge_type: "exposes", target_id: "i-split" }, { edge_type: "depends_on", target_id: "f-db" }],
  files: ["src/web/"],
  tests: ["src/web/web.test.ts"],
});
await ship(s, "if-app");

// --- orient_for_work ---
{
  const caps = await s.call("orient_for_work");
  check("no argument lists the active Capabilities as rows", JSON.stringify(caps).includes("c-ordering") && JSON.stringify(caps).includes("Ordering"), JSON.stringify(caps).slice(0, 400));

  const ranked = await s.call("orient_for_work", { query: "split bill share" });
  const rows = ranked.rows ?? ranked.results ?? ranked.nodes ?? (ranked.node ? [ranked.node] : ranked);
  check("query ranks the matching node first (or focuses it)", JSON.stringify(rows).indexOf("i-split") >= 0 && (ranked.auto_focus === true || (Array.isArray(rows) && rows[0]?.id === "i-split")), JSON.stringify(ranked).slice(0, 400));
  const exact = await s.call("orient_for_work", { query: "if-app" });
  check("an exact id ranks first", exact.node?.id === "if-app" || (exact.rows ?? exact.results ?? [])[0]?.id === "if-app", JSON.stringify(exact).slice(0, 300));
  const area = await s.call("orient_for_work", { query: "orders", area: "c-ordering" });
  check("area ranks only a Capability's members, their Interfaces, and their Foundations", (area.matches ?? []).every((m) => ["c-ordering", "i-split", "if-app", "f-db"].includes(m.id)) && (area.matches ?? []).length > 0, JSON.stringify(area).slice(0, 300));

  const reply = await s.call("orient_for_work", { node_id: "i-split" });
  check(
    "a node reply holds node, body, rules, files, tests, decisions, links, dependents",
    ["node", "body", "rules", "files", "tests", "decisions", "links", "dependents"].every((k) => k in reply),
    Object.keys(reply).join(",")
  );
  check("node carries id, type, state, title, description", reply.node.id === "i-split" && reply.node.type === "Interaction" && reply.node.state === "stable" && reply.node.title === "Split the check", JSON.stringify(reply.node));
  check("the body has no frontmatter and no ## Rules", reply.body.includes("## Behavior") && !reply.body.startsWith("---"), reply.body.slice(0, 200));
  check("files list each claim with exists", reply.files.some((f) => f.path.startsWith("src/split/") && f.exists === true), JSON.stringify(reply.files));
  check("tests list the node's own linked tests", JSON.stringify(reply.tests) === JSON.stringify(["src/split/split.test.ts"]), JSON.stringify(reply.tests));
  const links = reply.links;
  check(
    "links are one line per outgoing edge with the linked node's rule count",
    links.length === 2 && links.some((l) => l.edge === "depends_on" && l.id === "f-db" && l.rules === 1 && l.state === "stable") && links.some((l) => l.edge === "belongs_to" && l.id === "c-ordering" && l.rules === 0),
    JSON.stringify(links)
  );
  check("nothing is inherited: no rules and no decisions of f-db", reply.rules === "" && reply.decisions.length === 0 && !JSON.stringify(reply).includes("one transaction"), JSON.stringify(reply).slice(0, 500));
  check("dependents counts the nodes that depend on it", reply.dependents === 1, String(reply.dependents));
  const db = await s.call("orient_for_work", { node_id: "f-db" });
  check("the Foundation's reply has its own rules and decision", db.rules.includes("one transaction") && db.decisions.some((d) => d.id === "d-tables" && d.why === "Joins."), JSON.stringify(db).slice(0, 500));
  check("f-db's dependents count is transitive", db.dependents === 2, String(db.dependents));
  const section = await s.call("orient_for_work", { node_id: "i-split", section: "## Behavior" });
  check("section returns that section only", section.body.includes("The diner picks an option") && !section.body.includes("## Purpose"), section.body);
  const lean = await s.call("orient_for_work", { node_ids: ["i-split", "f-db"] });
  const leanRows = lean.nodes ?? lean;
  check("node_ids returns each node lean with a decision count", Array.isArray(leanRows) && leanRows.some((n) => n.id === "f-db" && n.decisions === 1 && n.rules.includes("transaction")), JSON.stringify(lean).slice(0, 400));
  check("node_ids rows carry each node's description", leanRows.every((n) => typeof n.description === "string" && n.description.length > 0), JSON.stringify(lean).slice(0, 400));
  const behaviors = await s.call("orient_for_work", { node_ids: ["i-split", "f-db"], section: "## Behavior" });
  const split = behaviors.nodes.find((n) => n.id === "i-split");
  const dbRow = behaviors.nodes.find((n) => n.id === "f-db");
  check(
    "node_ids with section returns that section of each node, null where a node has none",
    behaviors.section === "## Behavior" && split.section.includes("The diner picks an option") && !split.section.includes("## Purpose") && dbRow.section === null,
    JSON.stringify(behaviors).slice(0, 600)
  );
  const both = await s.blocked("orient_for_work", { node_ids: ["i-split"], section: "## Behavior", sections: ["rules"] });
  check("node_ids with section and sections rules together is Blocked", both.startsWith("Blocked:"), both);
  const unknown = await s.blocked("orient_for_work", { node_id: "i-nope" });
  check("an unknown node is Blocked", unknown.startsWith("Blocked:"), unknown);
}

// --- search_graph ---
{
  const hits = await s.call("search_graph", { text: "picks an option" });
  const matches = hits.matches ?? hits;
  check("text finds matching lines with node, type, section, line", Array.isArray(matches) && matches.some((m) => m.node_id === "i-split" && m.type === "Interaction" && typeof m.line === "number" && "section" in m), JSON.stringify(hits).slice(0, 400));
  const scoped = await s.call("search_graph", { text: "the diner", node_id: "i-split" });
  const scopedMatches = scoped.matches ?? scoped;
  const snippet = scopedMatches.find((m) => m.snippet)?.snippet;
  check("with node_id each match carries a snippet", typeof snippet === "string" && snippet.length > 0, JSON.stringify(scoped).slice(0, 400));
  await reopen(s, "i-split", "wording", "Behavior wording changes.");
  const replaced = await s.raw("patch_node_territory", { node_id: "i-split", change: "wording", replace: { find: snippet, with: snippet.replace(/diner/i, "guest") } });
  check("the snippet works as replace.find", !replaced.error, replaced.text);
  const inRevision = await s.call("search_graph", { text: "guest" });
  check("text search covers open revisions with their change", JSON.stringify(inRevision).includes('"change":"wording"'), JSON.stringify(inRevision).slice(0, 300));
  await s.call("update_node_status", { node_id: "i-split", change: "wording", new_status: "discard" });
  const regex = await s.call("search_graph", { text: "^## (Kind|Spec)$", regex: true });
  check("regex search works", JSON.stringify(regex).includes("if-app"), JSON.stringify(regex).slice(0, 300));

  const owner = await s.call("search_graph", { path: "src/split/split.ts" });
  check("path returns the owner, its state, and the claim", owner.owner_id === "i-split" && owner.owner_state === "stable" && owner.claim === "src/split/", JSON.stringify(owner));
  const orphan = await s.call("search_graph", { path: "src/none.ts" });
  check("a file no node owns has owner_id null", orphan.owner_id === null, JSON.stringify(orphan));
}

// --- get_blast_radius ---
{
  const r = await s.call("get_blast_radius", { node_id: "f-db" });
  check("summary holds focus, counts, capabilities_at_risk, top_dependents, tests, decisions", ["focus", "counts", "capabilities_at_risk", "top_dependents", "tests", "decisions"].every((k) => k in r), Object.keys(r).join(","));
  check("dependents are counted by type, transitively", r.counts.by_type?.Interaction === 1 && r.counts.by_type?.Interface === 1, JSON.stringify(r.counts));
  check(
    "tests lists the linked tests of the node and everything it reaches",
    ["src/db/db.test.ts", "src/split/split.test.ts", "src/web/web.test.ts"].every((t) => r.tests.includes(t)),
    JSON.stringify(r.tests)
  );
  check("decisions lists the decision ids", JSON.stringify(r.decisions).includes("d-tables"), JSON.stringify(r.decisions));
  check("capabilities at risk include the member's Capability", JSON.stringify(r.capabilities_at_risk).includes("c-ordering"), JSON.stringify(r.capabilities_at_risk));
  const full = await s.call("get_blast_radius", { node_id: "f-db", detail: "full" });
  check("full adds every dependent with its distance and affected files", JSON.stringify(full).includes("if-app") && "affected_files" in full, JSON.stringify(full).slice(0, 400));

  await makeNode(s, { id: "f-tips", type: "Foundation", title: "Tips", description: "Stores tips.", change: "tips" });
  await reopen(s, "i-split", "tips", "Shares can include a tip.");
  const byChange = await s.call("get_blast_radius", { change: "tips" });
  check("with change it merges the members' reach and lists new_nodes and revised", JSON.stringify(byChange.new_nodes).includes("f-tips") && JSON.stringify(byChange.revised).includes("i-split") && byChange.tests.includes("src/web/web.test.ts"), JSON.stringify(byChange).slice(0, 500));
  const members = await s.call("orient_for_work", { change: "tips" });
  check("orient_for_work change lists the members with revision state", members.members.some((m) => m.id === "f-tips" && m.state === "draft") && members.members.some((m) => m.id === "i-split" && m.revision_state === "draft"), JSON.stringify(members));
  const empty = await s.blocked("get_blast_radius", { change: "nothing-here" });
  check("a change-wide call on a change with no members is Blocked", empty.startsWith("Blocked:"), empty);
}

// --- get_mindplan_graph and get_spec ---
{
  const g = await s.call("get_mindplan_graph");
  check("the graph has version 1, nodes sorted by id, and edges", g.version === 1 && g.total_nodes === g.nodes.length && g.nodes.map((n) => n.id).join() === [...g.nodes.map((n) => n.id)].sort().join() && g.edges.some((e) => e.source === "i-split" && e.target === "f-db" && e.type === "depends_on"), JSON.stringify(g).slice(0, 300));
  const page = await s.call("get_mindplan_graph", { limit: 2, fields: ["id", "state"] });
  check("a page carries next_offset while nodes remain", page.nodes.length === 2 && page.next_offset === 2 && Object.keys(page.nodes[0]).every((k) => ["id", "state"].includes(k)), JSON.stringify(page));
  const typed = await s.call("get_mindplan_graph", { type: ["Interaction", "Interface"], edges: false });
  check("type filters and edges: false", typed.nodes.every((n) => n.type === "Interaction" || n.type === "Interface") && typed.nodes.length === 2 && (typed.edges ?? []).length === 0, JSON.stringify(typed).slice(0, 300));
  const withDecisions = await s.call("get_mindplan_graph", { fields: ["decisions"] });
  check("fields decisions lists each node's decisions", JSON.stringify(withDecisions).includes("d-tables"), JSON.stringify(withDecisions).slice(0, 300));
  const topics = await s.call("get_spec");
  check("get_spec with no topic lists topics", JSON.stringify(topics).includes("revisions") && JSON.stringify(topics).includes("check"), JSON.stringify(topics).slice(0, 300));
  const tool = await s.call("get_spec", { topic: "open_next" });
  check("get_spec serves a tool's entry by name", tool.text.includes("force"), JSON.stringify(tool).slice(0, 300));
}

// --- the reach stops at a node reached through mounts (SPEC §2.4) ---
{
  await makeNode(s, { id: "f-shell", type: "Foundation", role: "assembler", title: "App shell", description: "Composes the app into something that runs.", edges: [{ edge_type: "mounts", target_id: "if-app" }] });
  await makeNode(s, { id: "i-pay", type: "Interaction", title: "Pay the bill", description: "A diner pays the whole bill.", edges: [{ edge_type: "belongs_to", target_id: "c-ordering" }, { edge_type: "depends_on", target_id: "f-shell" }] });
  const ids = (r) => r.affected.map((a) => a.id);
  const split = await s.call("get_blast_radius", { node_id: "i-split", detail: "full" });
  check(
    "the reach counts the Foundation that mounts an exposing Interface and does not go on to what depends on it",
    ids(split).includes("if-app") && ids(split).includes("f-shell") && !ids(split).includes("i-pay"),
    JSON.stringify(split.affected)
  );
  const shell = await s.call("get_blast_radius", { node_id: "f-shell", detail: "full" });
  check("the mounting Foundation's own dependents are its reach", ids(shell).includes("i-pay") && !ids(shell).includes("i-split"), JSON.stringify(shell.affected));
  await s.call("link_nodes", { source_id: "f-shell", target_id: "f-db", edge_type: "depends_on" });
  const db = await s.call("get_blast_radius", { node_id: "f-db", detail: "full" });
  check("a mounting Foundation that also depends on the focus is walked on from", ids(db).includes("f-shell") && ids(db).includes("i-pay"), JSON.stringify(db.affected));
  const refusal = await s.blocked("open_next", { node_id: "i-split", change: "reach" });
  check("the Reopen refusal gives the reach and the direct dependents", refusal.includes('"i-split" is shipped and 2 node(s) depend on it, 1 directly.'), refusal);
}

await s.close();
rmTree(root);
done("read-tools.test.mjs");
