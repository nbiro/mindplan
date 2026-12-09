/**
 * Reopening shipped nodes and revisions (SPEC §3.7, §3.8, §4.5, §9.2, §9.4): open_next is refused
 * first with the node's dependents and history, force is accepted only after that refusal in the
 * same session and needs a why of at most 200 characters; a node holds several revisions; shipping
 * one, or a text fix in place, resets the others to draft with live_changed; a revision made stale
 * out of band cannot start until ready again; link_nodes on a shipped node needs change and opens an
 * edges-only draft revision until open_next force gives it a why; ship writes revised / linked log
 * entries and a confirmation writes touched, at most 10 kept; decisions follow their revision;
 * the decision gate holds a Foundation revision; discard drops one revision or a whole change.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { commitAll, exists, makeNode, nodePath, readFile, reopen, reporter, rmTree, session, ship, tmpProject, writeFile } from "./harness.mjs";

const { check, done } = reporter();

const root = tmpProject("revisions", {
  files: {
    "src/db/db.ts": "export const db = 1;\n",
    "src/split/split.ts": 'import { db } from "../db/db.js";\nexport const split = db;\n',
    "src/pay/pay.ts": "export const pay = 1;\n",
  },
});
let s = await session(root);
await s.call("setup_project");
await s.call("get_project");
await s.call("create_node", { id: "c-ordering", type: "Capability", title: "Ordering", description: "Diners order and pay." });
await makeNode(s, { id: "f-db", type: "Foundation", title: "Database", description: "Stores orders for the behaviors that need them.", files: ["src/db/db.ts"], tests: ["src/db/"] });
await ship(s, "f-db");
await makeNode(s, {
  id: "i-split",
  type: "Interaction",
  title: "Split the check",
  description: "A diner splits the bill and pays their own share.",
  edges: [{ edge_type: "belongs_to", target_id: "c-ordering" }, { edge_type: "depends_on", target_id: "f-db" }],
  files: ["src/split/split.ts"],
  tests: ["src/split/"],
});
await ship(s, "i-split");
commitAll(root, "shipped");
const splitLive = nodePath("Interaction", "i-split");
const splitDir = "mindplan/interactions/i-split";

// --- the refusal and force ---
{
  const first = await s.blocked("open_next", { node_id: "i-split", change: "tips" });
  check("open_next on a shipped node is Blocked: Reopen naming the dependents count", first.startsWith('Blocked: Reopen: "i-split" is shipped and 0 node(s) depend on it, 0 directly.'), first);
  check("the refusal gives the additive and refactor advice", first.includes("Can this be additive?") && first.includes('get_spec({ topic: "refactoring" })'), first);
  check("the refusal says there is no history yet", first.includes("none recorded yet"), first);
  check("the refusal names the retry with force and why", first.includes("force: true") && first.includes("why"), first);
  check("the refusal wrote nothing", !exists(root, `${splitDir}/revisions`));
  const dbRefusal = await s.blocked("open_next", { node_id: "f-db", change: "tips" });
  check("the dependents count is transitive", dbRefusal.includes('"f-db" is shipped and 1 node(s) depend on it'), dbRefusal);

  const eager = await s.blocked("open_next", { node_id: "i-split", change: "other", force: true, why: "Eager." });
  check("force on a first call is refused the same way", eager.startsWith("Blocked: Reopen"), eager);
  const noWhy = await s.blocked("open_next", { node_id: "i-split", change: "tips", force: true });
  check("force without why is Blocked", noWhy.startsWith("Blocked:") && /why/.test(noWhy), noWhy);
  const longWhy = await s.blocked("open_next", { node_id: "i-split", change: "tips", force: true, why: "x".repeat(201) });
  check("a why over 200 characters is Blocked", longWhy.startsWith("Blocked:") && longWhy.includes("200"), longWhy);
  const opened = await s.call("open_next", { node_id: "i-split", change: "tips", force: true, why: "Tips change how a share is computed." });
  check("force after the refusal opens a draft revision", opened.state === "draft" && opened.change === "tips" && Array.isArray(opened.changed_files), JSON.stringify(opened));
  const revText = readFile(root, `${splitDir}/revisions/tips/i-split.mdx`);
  check("the revision stores its why and a base", /^why: "Tips change how a share is computed\."$/m.test(revText) && /^base:/m.test(revText), revText.slice(0, 500));
  const twice = await s.blocked("open_next", { node_id: "i-split", change: "tips", force: true, why: "Again." });
  check("a second open_next of the same change is Blocked", twice.startsWith("Blocked:"), twice);

  // The refusal memory is per process: a new session must read the refusal again.
  await s.blocked("open_next", { node_id: "i-split", change: "even" });
  await s.close();
  s = await session(root);
  const fresh = await s.blocked("open_next", { node_id: "i-split", change: "even", force: true, why: "Even split rounds up." });
  check("a refusal seen by another session does not count", fresh.startsWith("Blocked: Reopen"), fresh);
  await s.call("open_next", { node_id: "i-split", change: "even", force: true, why: "Even split rounds up." });
}

// --- several nodes of one change: one refusal, one forced retry ---
{
  const both = ["i-split", "f-db"];
  const refusal = await s.blocked("open_next", { node_ids: both, change: "batch" });
  check(
    "open_next with node_ids is refused once, naming each node's dependents and history",
    refusal.startsWith('Blocked: Reopen: 2 shipped nodes ("i-split", "f-db")') && refusal.includes('"f-db" (1 node(s) depend on it, 1 directly)') &&
      refusal.split("Can this be additive?").length === 2 && refusal.includes("node_ids: [") && !exists(root, "mindplan/foundations/f-db/revisions"),
    refusal
  );
  await s.blocked("open_next", { node_id: "i-split", change: "partial" });
  const wider = await s.blocked("open_next", { node_ids: both, change: "partial", force: true, why: "Partial." });
  check(
    "force with a node the session was not refused for refuses the whole list again",
    wider.startsWith("Blocked: Reopen: 2 shipped nodes") && !exists(root, `${splitDir}/revisions/partial`),
    wider
  );
  const titled = await s.blocked("open_next", { node_ids: both, change: "batch", force: true, why: "Batch.", title: "X" });
  check("a per-node title with node_ids is Blocked", titled.startsWith("Blocked:") && titled.includes("title"), titled);
  const mixed = await s.blocked("open_next", { node_id: "i-split", node_ids: both, change: "batch" });
  check("node_id and node_ids together are Blocked", mixed.startsWith("Blocked:") && mixed.includes("not both"), mixed);
  const opened = await s.call("open_next", { node_ids: both, change: "batch", force: true, why: "One reason for both." });
  check(
    "the forced retry with the same list opens a draft revision on each with the one why",
    opened.state === "draft" && opened.opened?.length === 2 &&
      /^why: "One reason for both\."$/m.test(readFile(root, "mindplan/foundations/f-db/revisions/batch/f-db.mdx")) &&
      exists(root, `${splitDir}/revisions/batch/i-split.mdx`),
    JSON.stringify(opened)
  );
  await s.call("update_node_status", { scope: "change", change: "batch", new_status: "discard" });

  // A failure on a later node removes the revisions the call already wrote.
  writeFile(root, "mindplan/foundations/f-db/revisions/rollback/stray.txt", "left by hand\n");
  await s.blocked("open_next", { node_ids: both, change: "rollback" });
  const failed = await s.blocked("open_next", { node_ids: both, change: "rollback", force: true, why: "Roll back." });
  check(
    "when one opening of a batch fails, every revision the call wrote is removed and the error says so",
    failed.startsWith("Blocked: open_next opened none of") && failed.includes('opening "f-db" failed') && failed.includes("graph is as it was") &&
      !exists(root, `${splitDir}/revisions/rollback`) && exists(root, "mindplan/foundations/f-db/revisions/rollback/stray.txt"),
    failed
  );
  rmTree(path.join(root, "mindplan", "foundations", "f-db", "revisions", "rollback"));
}

// --- writes go to the revision; several open need change ---
{
  const ambiguous = await s.blocked("patch_node_territory", { node_id: "i-split", section: "## Behavior", text: "x" });
  check("a write with several revisions open and no change is Blocked listing them", ambiguous.startsWith("Blocked:") && ambiguous.includes("tips") && ambiguous.includes("even"), ambiguous);
  const liveBefore = readFile(root, splitLive);
  await s.call("patch_node_territory", { node_id: "i-split", change: "tips", section: "## Behavior", text: "The diner picks even or by item, and may add a tip." });
  await s.call("patch_node_territory", { node_id: "i-split", change: "even", section: "## Acceptance Criteria", text: "- Each payer pays only their share.\n- An even split rounds up to the cent." });
  check("a revision write leaves live alone", readFile(root, splitLive) === liveBefore);
  // Rules are live-only: a change id beside them names nothing to write, and replace never sees them.
  const ruled = await s.raw("patch_node_territory", { node_id: "i-split", change: "tips", rules: "- A share is never negative." });
  check("rules beside a change id are written to live, not refused", !ruled.error && readFile(root, splitLive).includes("- A share is never negative."), ruled.text);
  const inRules = await s.blocked("patch_node_territory", { node_id: "i-split", change: "tips", replace: { find: "A share is never negative.", with: "A share is positive." } });
  check("a replace whose text is in the node's rules says so and names rules", inRules.includes("text not found") && inRules.includes('rules of "i-split"') && inRules.includes("rules })"), inRules);
  const elsewhere = await s.blocked("patch_node_territory", { node_id: "i-split", change: "tips", replace: { find: "no such text anywhere", with: "x" } });
  check("a replace that misses for another reason gets no rules hint", elsewhere.includes("text not found") && !elsewhere.includes("rules of"), elsewhere);
  await s.call("patch_node_territory", { node_id: "i-split", rules: "" });
  check("clearing the rules removes the section from live", !readFile(root, splitLive).includes("## Rules"));
  const reply = await s.call("orient_for_work", { node_id: "i-split", change: "tips" });
  check("orient_for_work with change reads the revision's body", reply.body.includes("may add a tip") && (reply.revisions ?? []).length === 2, JSON.stringify(reply).slice(0, 600));
  const noRev = await s.blocked("patch_node_territory", { node_id: "f-db", section: "## Contract", text: "Changed." });
  check("a text write on a shipped node with no revision is Blocked naming open_next", noRev.startsWith("Blocked:") && noRev.includes("open_next"), noRev);

  await s.call("update_node_status", { node_id: "i-split", change: "even", new_status: "ready" });
  for (const st of ["ready", "in-progress"]) await s.call("update_node_status", { node_id: "i-split", change: "tips", new_status: st });
  const shipped = await s.call("update_node_status", { node_id: "i-split", change: "tips", new_status: "ship" });
  check("shipping one revision resets the other to draft, reported as reset", JSON.stringify(shipped.reset ?? []).includes('"even"'), JSON.stringify(shipped));
  check("the shipped revision's folder is deleted", !exists(root, `${splitDir}/revisions/tips`));
  check("live takes the shipped text", readFile(root, splitLive).includes("may add a tip"));
  const log = readFile(root, `${splitDir}/log/tips.md`);
  check("the ship writes a revised log entry with the why", log.includes("- Kind: revised") && log.includes("- Why: Tips change how a share is computed.") && /- Date: \d{4}-\d{2}-\d{2}/.test(log), log);
  const after = await s.call("orient_for_work", { node_id: "i-split" });
  const even = (after.revisions ?? []).find((r) => r.change === "even");
  check("the reset revision is draft with live_changed naming the moved section", even?.state === "draft" && (even.live_changed ?? []).includes("section:## Behavior"), JSON.stringify(after.revisions));
  const evenText = readFile(root, `${splitDir}/revisions/even/i-split.mdx`);
  check("parts the reset revision never touched take the new live text; its own change stays", evenText.includes("may add a tip") && evenText.includes("rounds up to the cent"), evenText);
  await s.call("update_node_status", { node_id: "i-split", change: "even", new_status: "ready" });
  const cleared = await s.call("orient_for_work", { node_id: "i-split" });
  check("moving to ready clears live_changed", (cleared.revisions ?? []).every((r) => !(r.live_changed ?? []).length), JSON.stringify(cleared.revisions));
}

// --- a text fix in place resets open revisions ---
{
  const fix = await s.call("patch_node_territory", { node_id: "i-split", reason: "text", replace: { find: "Let the actor reach the goal without help.", with: "Let the diner reach the goal without help." } });
  check("a text fix writes live in place", readFile(root, splitLive).includes("Let the diner reach"), JSON.stringify(fix));
  check("a text fix resets the open revision and reports it", JSON.stringify(fix.reset ?? []).includes('"even"') && JSON.stringify(fix.reset).includes("section:## Purpose"), JSON.stringify(fix));
  const rename = await s.blocked("patch_node_territory", { node_id: "i-split", reason: "text", replace: { find: "## Purpose", with: "## Goal" } });
  check("a text fix may not rename a heading", rename.startsWith("Blocked:"), rename);
  const skip = await s.blocked("update_node_status", { node_id: "i-split", change: "even", new_status: "in-progress" });
  check("a reset revision cannot start before it is ready again", skip.startsWith("Blocked:"), skip);
  await s.call("update_node_status", { node_id: "i-split", change: "even", new_status: "ready" });

  // Live changed out of band (a merge): the ready revision reads as stale and cannot start.
  const text = readFile(root, splitLive);
  writeFile(root, splitLive, text.replace("A diner asks for it.", "A diner asks for it at the table."));
  const stale = await s.call("orient_for_work", { node_id: "i-split" });
  check("a revision whose live changed outside the server reads as stale at once", (stale.revisions ?? []).some((r) => r.change === "even" && r.state === "draft" && (r.live_changed ?? []).includes("section:## Actor & Trigger")), JSON.stringify(stale.revisions));
  const start = await s.blocked("update_node_status", { node_id: "i-split", change: "even", new_status: "in-progress" });
  check("a stale revision does not start", start.startsWith("Blocked:"), start);
  await s.call("update_node_status", { node_id: "i-split", change: "even", new_status: "ready" });
  await s.call("update_node_status", { node_id: "i-split", change: "even", new_status: "in-progress" });
  await s.call("update_node_status", { node_id: "i-split", change: "even", new_status: "ship" });
  const live = readFile(root, splitLive);
  check("the rebased revision ships with both changes", live.includes("rounds up to the cent") && live.includes("at the table") && live.includes("Let the diner reach"), live);
}

// --- link_nodes on a shipped node ---
{
  await makeNode(s, { id: "f-pay", type: "Foundation", role: "adapter", title: "Payments", description: "Charges a card for a share." });
  const noChange = await s.blocked("link_nodes", { source_id: "i-split", target_id: "f-pay", edge_type: "depends_on" });
  check("an edge on a shipped node without change is Blocked naming change", noChange.startsWith("Blocked:") && noChange.includes("change"), noChange);
  const linked = await s.call("link_nodes", { source_id: "i-split", target_id: "f-pay", edge_type: "depends_on", change: "pay" });
  check("link_nodes with change opens a draft revision", linked.opened_revision && JSON.stringify(linked).includes("pay"), JSON.stringify(linked));
  check(
    "the reply says the opened revision takes edges only and names confirm and open_next",
    linked.opened_revision?.[0] === "i-split@pay" && /edges only/.test(linked.opened_revision_note) && /confirm/.test(linked.opened_revision_note) && /open_next/.test(linked.opened_revision_note),
    JSON.stringify(linked)
  );
  const revText = readFile(root, `${splitDir}/revisions/pay/i-split.mdx`);
  check("the edge is an add delta and the revision has no why", /^depends_on_add:\n {2}- f-pay$/m.test(revText) && !/^why:/m.test(revText), revText.slice(0, 500));
  check("live keeps its edges", !/f-pay/.test(readFile(root, splitLive)));
  const text = await s.blocked("patch_node_territory", { node_id: "i-split", change: "pay", section: "## Behavior", text: "Pays by card." });
  check("a text write to a revision opened by linking is Blocked: Reopen", text.startsWith("Blocked: Reopen"), text);
  const claim = await s.blocked("set_implementation_files", { node_id: "i-split", change: "pay", add: ["src/pay/pay.ts"] });
  check("a claim write to it is Blocked: Reopen too", claim.startsWith("Blocked: Reopen"), claim);
  const more = await s.raw("link_nodes", { source_id: "i-split", target_id: "c-ordering", edge_type: "belongs_to", remove: true, change: "pay" });
  check("it still takes edge writes", !more.error, more.text);
  check("a later edge into the same revision carries no opened note", !/opened_revision/.test(more.text), more.text);
  await s.call("link_nodes", { source_id: "i-split", target_id: "c-ordering", edge_type: "belongs_to", change: "pay" });

  // Ship it edges-only: the log entry is linked and lists the edge.
  await s.call("create_node", { id: "c-pay2", type: "Capability", title: "Payments", description: "Diners pay." });
  await s.call("link_nodes", { source_id: "i-split", target_id: "c-pay2", edge_type: "belongs_to", change: "vault" });
  await ship(s, "i-split", "vault");
  const linkedLog = readFile(root, `${splitDir}/log/vault.md`);
  check("an edges-only revision ships as a linked log entry naming the edge", linkedLog.includes("- Kind: linked") && linkedLog.includes("c-pay2"), linkedLog);
  check("live gains the edge on ship", /- c-pay2/.test(readFile(root, splitLive)));

  // open_next on the link-opened revision is refused first too, then records the why and lifts the limit.
  const refused = await s.blocked("open_next", { node_id: "i-split", change: "pay", force: true, why: "Card payments change the share flow." });
  check("open_next on a link-opened revision is refused first", refused.startsWith("Blocked: Reopen"), refused);
  const why = await s.call("open_next", { node_id: "i-split", change: "pay", force: true, why: "Card payments change the share flow." });
  check("the retry records the why on the open revision", why.state === "draft" && /^why: "Card payments/m.test(readFile(root, `${splitDir}/revisions/pay/i-split.mdx`)), JSON.stringify(why));
  const now = await s.raw("patch_node_territory", { node_id: "i-split", change: "pay", section: "## Behavior", text: "The diner pays a share by card." });
  check("once it has a why it takes text writes", !now.error, now.text);
  const thin = await s.call("patch_node_territory", { node_id: "i-split", change: "pay", body: "# Split the check\n\nA diner splits the bill.\n\n## Purpose\n\nPay by card.\n" });
  check(
    "a body write to a revision lists the sections the revision lacks",
    JSON.stringify(thin.missing_sections) === '["## Actor & Trigger","## Behavior","## Acceptance Criteria"]' && thin.missing_sections_note.startsWith("An Interaction needs these sections"),
    JSON.stringify(thin)
  );
}

// --- confirmations, the log in the refusal, and the last 10 ---
{
  const touched = await s.call("patch_node_territory", { node_id: "i-split", confirm: { change: "rename-const", note: "Renamed a constant; behavior unchanged." } });
  const touchedLog = readFile(root, `${splitDir}/log/rename-const.md`);
  check("a confirmation writes a touched log entry with its note", touchedLog.includes("- Kind: touched") && touchedLog.includes("Renamed a constant"), JSON.stringify(touched));
  await s.call("patch_node_territory", { node_id: "i-split", confirm: { change: "tips", note: "A later refactor under tips." } });
  check("a touched entry never replaces a revised one", readFile(root, `${splitDir}/log/tips.md`).includes("- Kind: revised"));
  const multi = await s.call("patch_node_territory", { node_ids: ["i-split", "f-db"], confirm: { change: "lint", note: "Lint fixes only." } });
  check("confirm takes node_ids", exists(root, "mindplan/foundations/f-db/log/lint.md") && exists(root, `${splitDir}/log/lint.md`), JSON.stringify(multi));
  const draftConfirm = await s.blocked("patch_node_territory", { node_id: "f-pay", confirm: { change: "lint", note: "Lint." } });
  check("a confirmation on a node that has not shipped is Blocked", draftConfirm.startsWith("Blocked:"), draftConfirm);

  const refusal = await s.blocked("open_next", { node_id: "i-split", change: "history" });
  const lines = refusal.split("\n").filter((l) => /^- \d{4}-\d{2}-\d{2} /.test(l));
  check("the refusal lists the node's log entries with kind and reason", lines.some((l) => l.includes("tips (revised): Tips change")) && lines.some((l) => l.includes("rename-const (touched)")) && lines.some((l) => l.includes("vault (linked)")), refusal);

  // Ten older entries by date, written by hand with names that sort against their dates.
  const logDir = path.join(root, ...splitDir.split("/"), "log");
  for (let i = 1; i <= 10; i++) {
    fs.writeFileSync(path.join(logDir, `z-${String(11 - i).padStart(2, "0")}.md`), `- Kind: touched\n- Why: Old ${i}.\n- Date: 2025-01-${String(i).padStart(2, "0")}\n`);
  }
  await s.call("patch_node_territory", { node_id: "i-split", confirm: { change: "newest", note: "Newest." } });
  const kept = fs.readdirSync(logDir).sort();
  check("at most 10 entries are kept, the oldest by date deleted", kept.length === 10 && kept.includes("newest.md") && kept.includes("tips.md") && !kept.includes("z-10.md") && kept.includes("z-01.md"), kept.join(","));
}

// --- decisions follow their revision; the decision gate holds a Foundation revision ---
{
  await reopen(s, "f-db", "schema2", "Orders gain a tip column.");
  await s.call("patch_node_territory", { node_id: "f-db", change: "schema2", section: "## Contract", text: "Dependents read and write orders and tips; a write is atomic." });
  for (const st of ["ready", "in-progress"]) await s.call("update_node_status", { node_id: "f-db", change: "schema2", new_status: st });
  const run = await s.call("run_check");
  check("the check warns that a Foundation revision in progress needs a decision", run.warnings.some((w) => w.startsWith("decision:") && w.includes("f-db")), JSON.stringify(run.warnings));
  const gate = await s.blocked("update_node_status", { node_id: "f-db", change: "schema2", new_status: "ship" });
  check("ship of a Foundation revision without a decision is Blocked: Decision", gate.startsWith("Blocked: Decision") && gate.includes("record_decision"), gate);
  const rec = await s.call("record_decision", { node_id: "f-db", change: "schema2", decision: "Tips live on the order row.", alternatives: ["A tips table (an extra join on every read)"], why: "Reads stay one row." });
  const recId = rec.id ?? rec.decision_id;
  check("a decision under an open revision's change is written in the revision folder", rec.changed_files.some((f) => f.includes("revisions/schema2/decisions/")), JSON.stringify(rec));
  const again = await s.call("record_decision", { node_id: "f-db", change: "schema2", id: recId, decision: "Tips live on the order row, in cents.", alternatives: ["A tips table (an extra join on every read)"], why: "Reads stay one row." });
  const schemaDecisions = "mindplan/foundations/f-db/revisions/schema2/decisions";
  check(
    "a decision whose change has not shipped is rewritten by its id, in the same file",
    again.rewritten === true && again.id === recId && readFile(root, `${schemaDecisions}/${recId}.md`).includes("in cents") && fs.readdirSync(path.join(root, schemaDecisions)).length === 1,
    JSON.stringify(again)
  );
  await s.call("update_node_status", { node_id: "f-db", change: "schema2", new_status: "ship" });
  check("ship moves the revision's decisions to the node", exists(root, `mindplan/foundations/f-db/decisions/${recId}.md`) && !exists(root, "mindplan/foundations/f-db/revisions/schema2"), JSON.stringify(rec));
  const shippedText = readFile(root, `mindplan/foundations/f-db/decisions/${recId}.md`);
  const late = await s.blocked("record_decision", { node_id: "f-db", id: recId, decision: "Tips move to their own table.", alternatives: ["Stay on the row"], why: "Reports." });
  check(
    "a decision whose change has no open work left is not rewritten: the refusal names supersedes and the file is as it was",
    late.startsWith("Blocked:") && late.includes('no longer open work (change "schema2" has no open revision') && late.includes(`supersedes: "${recId}"`) && readFile(root, `mindplan/foundations/f-db/decisions/${recId}.md`) === shippedText,
    late
  );
  const dbReply = await s.call("orient_for_work", { node_id: "f-db" });
  check("the node reply carries the node's own decision", (dbReply.decisions ?? []).some((d) => d.id === recId), JSON.stringify(dbReply.decisions));
  const splitReply = await s.call("orient_for_work", { node_id: "i-split" });
  check("a dependent's node reply carries no decision of the node it depends on", !(splitReply.decisions ?? []).some((d) => d.id === recId), JSON.stringify(splitReply.decisions));
}

// --- discard ---
{
  await reopen(s, "f-db", "drop-me", "Try a cache in front of reads.");
  const dec = await s.call("record_decision", { node_id: "f-db", change: "drop-me", decision: "Cache reads.", alternatives: ["No cache"], why: "Speed." });
  const liveBefore = readFile(root, nodePath("Foundation", "f-db"));
  await reopen(s, "f-db", "keep-me", "Orders gain a note.");
  const discarded = await s.call("update_node_status", { node_id: "f-db", change: "drop-me", new_status: "discard" });
  check(
    "discard deletes one revision with its decisions, leaving live and the other revision",
    !exists(root, "mindplan/foundations/f-db/revisions/drop-me") && exists(root, "mindplan/foundations/f-db/revisions/keep-me") && readFile(root, nodePath("Foundation", "f-db")) === liveBefore && !exists(root, `mindplan/foundations/f-db/decisions/${dec.id}.md`),
    JSON.stringify(discarded)
  );

  await makeNode(s, { id: "f-cache", type: "Foundation", title: "Read cache", description: "Caches order reads.", change: "keep-me" });
  await s.call("create_node", { id: "c-admin", type: "Capability", title: "Admin", description: "Staff run the place." });
  await makeNode(s, {
    id: "i-report",
    type: "Interaction",
    title: "See the report",
    description: "A manager sees the day's orders.",
    edges: [{ edge_type: "belongs_to", target_id: "c-admin" }, { edge_type: "depends_on", target_id: "f-cache" }],
  });
  const held = await s.blocked("update_node_status", { scope: "change", change: "keep-me", new_status: "discard" });
  check("discarding a change is Blocked while a node that stays points at one that goes", held.startsWith("Blocked:") && held.includes("i-report") && held.includes("f-cache"), held);
  await s.call("link_nodes", { source_id: "i-report", target_id: "f-cache", edge_type: "depends_on", remove: true });
  const whole = await s.call("update_node_status", { scope: "change", change: "keep-me", new_status: "discard" });
  check(
    "discarding a change drops its revisions and its never-shipped nodes",
    !exists(root, "mindplan/foundations/f-db/revisions/keep-me") && !exists(root, "mindplan/foundations/f-cache"),
    JSON.stringify(whole)
  );
}

// --- a confirmation and a linked entry of one change keep each other ---
{
  await s.call("patch_node_territory", { node_id: "i-split", confirm: { change: "vault", note: "A later refactor under vault." } });
  const kept = readFile(root, `${splitDir}/log/vault.md`);
  check("a touched entry never replaces a linked one", kept.includes("- Kind: linked") && kept.includes("c-pay2"), kept);
  await s.call("patch_node_territory", { node_id: "i-split", confirm: { change: "seat", note: "Moved a helper; behavior unchanged." } });
  await s.call("create_node", { id: "c-seat", type: "Capability", title: "Seating", description: "Diners are seated." });
  await s.call("link_nodes", { source_id: "i-split", target_id: "c-seat", edge_type: "belongs_to", change: "seat" });
  await ship(s, "i-split", "seat");
  const seat = readFile(root, `${splitDir}/log/seat.md`);
  check("a linked entry written over a touched one keeps the confirmation's note", seat.includes("- Kind: linked") && seat.includes("c-seat") && seat.includes("Moved a helper"), seat);
}

// --- a decision beside a live file is rewritten only while its change is open work ---
{
  const scope = { node_id: "c-ordering", id: "d-scope", alternatives: ["A Paying capability"], why: "One flow." };
  await s.call("record_decision", { ...scope, decision: "Ordering covers paying." });
  const untagged = await s.blocked("record_decision", { ...scope, decision: "Ordering covers tipping." });
  check(
    "a Capability's decision with no change id is not rewritten",
    untagged.includes("no longer open work (it carries no change id)") && untagged.includes('supersedes: "d-scope"') &&
      readFile(root, "mindplan/capabilities/c-ordering/decisions/d-scope.md").includes("covers paying"),
    untagged
  );

  await reopen(s, "i-split", "notes", "Shares carry a note.");
  const notes = { node_id: "f-db", change: "notes", id: "d-notes", alternatives: ["Rich text"], why: "Simple." };
  const beside = await s.call("record_decision", { ...notes, decision: "Notes are text." });
  check("a decision on a shipped node with no revision of the change lands beside live", beside.slot === "current" && beside.changed_files.includes("mindplan/foundations/f-db/decisions/d-notes.md"), JSON.stringify(beside));
  const fixed = await s.call("record_decision", { ...notes, decision: "Notes are plain text." });
  check(
    "it is rewritten while that change still has an open revision",
    fixed.rewritten === true && fixed.slot === "current" && readFile(root, "mindplan/foundations/f-db/decisions/d-notes.md").includes("plain text"),
    JSON.stringify(fixed)
  );
  const untaggedFix = await s.call("record_decision", { ...notes, change: undefined, decision: "Notes are plain text only." });
  check("a rewrite that gives no change keeps the record's change id", untaggedFix.rewritten === true && untaggedFix.decision.change === "notes", JSON.stringify(untaggedFix));
  await s.call("update_node_status", { node_id: "i-split", change: "notes", new_status: "discard" });
  const closed = await s.blocked("record_decision", { ...notes, decision: "Notes are rich text." });
  check("and it is refused once the change has no open work left", closed.includes('no longer open work (change "notes" has no open revision') && closed.includes("supersedes"), closed);

  await makeNode(s, { id: "f-notes", type: "Foundation", title: "Notes", description: "Stores the note of a share." });
  const draft = { node_id: "f-notes", id: "d-note-store", alternatives: ["A column on orders"], why: "Notes outlive orders." };
  await s.call("record_decision", { ...draft, decision: "Notes have their own tabel." });
  const redraft = await s.call("record_decision", { ...draft, decision: "Notes have their own table." });
  check("a decision on a node before its first ship is rewritten", redraft.rewritten === true && readFile(root, "mindplan/foundations/f-notes/decisions/d-note-store.md").includes("own table"), JSON.stringify(redraft));
  const taken = await s.blocked("record_decision", { node_id: "f-db", id: "d-note-store", decision: "x", alternatives: ["y"], why: "z" });
  check("another node's decision id is still refused as taken", taken.includes("already used by") && taken.includes("f-notes"), taken);
}

await s.close();
rmTree(root);
done("revisions.test.mjs");
