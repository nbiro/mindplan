/**
 * Lifecycle and text gates (SPEC §3.2–§3.4, §4.1–§4.4, §5.2): draft → ready → in-progress → ship with
 * no review state; illegal moves refused; a node ships while its dependency is a draft and its
 * Capability reads evolving, then stable; cancel is Blocked while dependents exist; readiness resets
 * on a contract write; the Completion Check and the checklist leaving on ship; a ship with no tests
 * warns; Bugs walk open → triaged → fixing → resolved and make their target unstable meanwhile; the
 * text gates at ready and ship list every gap at once: sections, file paths, body budget,
 * description.
 */
import { BODY, commitAll, makeNode, nodePath, readFile, reporter, rmTree, session, ship, tmpProject, writeFile } from "./harness.mjs";

const { check, done } = reporter();

const root = tmpProject("lifecycle", {
  files: {
    "src/db/db.ts": "export const db = 1;\n",
    "src/split/split.ts": 'import { db } from "../db/db.js";\nexport const split = db;\n',
    "src/tip/tip.ts": 'import { db } from "../db/db.js";\nexport const tip = db;\n',
    "src/web/web.ts": 'import { split } from "../split/split.js";\nexport const web = split;\n',
  },
});
const s = await session(root);
await s.call("setup_project");
await s.call("get_project");

await s.call("create_node", { id: "c-ordering", type: "Capability", title: "Ordering", description: "Diners order and pay." });
const created = await s.call("create_node", { id: "f-db", type: "Foundation", role: "infra", title: "Database", description: "Stores orders." });
check("create_node returns draft and a shape with section statuses", created.state === "draft" && created.shape?.sections?.some((x) => x.heading === "## Contract" && x.status === "stub"), JSON.stringify(created));
const noRole = await s.blocked("create_node", { id: "f-x", type: "Foundation", title: "X", description: "Does x for others." });
check("create_node refuses a Foundation without a role", noRole.startsWith("Blocked:") && /role/.test(noRole), noRole);

// --- text gates at ready ---
{
  const all = await s.blocked("update_node_status", { node_id: "f-db", new_status: "ready" });
  check(
    "a scaffolded Foundation is Blocked: Minimum Territory Shape listing every stub section at once",
    all.startsWith("Blocked: Minimum Territory Shape") && all.includes("## Purpose") && all.includes("## Contract") && all.includes("## Acceptance Criteria"),
    all
  );
  const whole = await s.call("patch_node_territory", { node_id: "f-db", body: BODY.Foundation("Database") });
  check("a body with every required section reports none missing", !("missing_sections" in whole) && !("missing_sections_note" in whole), JSON.stringify(whole));
  const renamed = await s.call("patch_node_territory", { node_id: "f-db", replace: { find: "## Contract", with: "## Agreement" } });
  check("a replace that removes a required heading says so too", JSON.stringify(renamed.missing_sections) === '["## Contract"]', JSON.stringify(renamed));
  const reworded = await s.call("patch_node_territory", { node_id: "f-db", reason: "text", body: "# Database\n\nStores orders.\n\n## Purpose\n\nOne place for the shared data.\n" });
  check(
    "a body with reason text on a node that has not shipped still lists every missing section",
    JSON.stringify(reworded.missing_sections) === '["## Contract","## Acceptance Criteria"]' && /Foundation needs these sections before ready and ship/.test(reworded.missing_sections_note),
    JSON.stringify(reworded)
  );
  const partial = await s.call("patch_node_territory", { node_id: "f-db", body: BODY.Foundation("Database").replace("## Contract\n\nDependents read and write records; a write is atomic.\n\n", "") });
  check(
    "a body write that leaves out a required section says so in its reply",
    JSON.stringify(partial.missing_sections) === '["## Contract"]' && /Foundation needs this section before ready and ship/.test(partial.missing_sections_note),
    JSON.stringify(partial)
  );
  const missing =await s.blocked("update_node_status", { node_id: "f-db", new_status: "ready" });
  check("a missing section is named", missing.startsWith("Blocked: Minimum Territory Shape") && missing.includes('missing required section "## Contract"'), missing);
  await s.call("patch_node_territory", {
    node_id: "f-db",
    body: BODY.Foundation("Database").replace("Dependents read and write records; a write is atomic.", "Dependents call `src/db/db.ts` and see [the schema](src/db/db.ts)."),
  });
  const paths = await s.blocked("update_node_status", { node_id: "f-db", new_status: "ready" });
  check("a file path in the body is refused, named once", paths.startsWith("Blocked: Minimum Territory Shape") && paths.includes("names file paths") && paths.includes('"src/db/db.ts"') && paths.includes("Rewrite, don't trim"), paths);
  await s.call("patch_node_territory", { node_id: "f-db", body: BODY.Foundation("Database").replace("Dependents read", "Dependents (see `src/nowhere/x.ts`) read") });
  const notAFile = await s.raw("update_node_status", { node_id: "f-db", new_status: "ready" });
  check("a code span that names no repo file or claim is not a path", !notAFile.error, notAFile.text);
  await s.call("update_node_status", { node_id: "f-db", new_status: "draft" });

  await s.call("patch_project", { config: { shape: { body_budget: 200 } } });
  await s.call("patch_node_territory", { node_id: "f-db", body: BODY.Foundation("Database") });
  const budget = await s.blocked("update_node_status", { node_id: "f-db", new_status: "ready" });
  check("a body over config shape.body_budget is refused with its size", budget.includes("over shape.body_budget 200"), budget);
  check(
    "a size gap explains the budget and how to rewrite: why, a before and after, the section call, where cut detail goes",
    budget.includes("a signal, not a target") && budget.includes("Rewrite, don't trim") && budget.includes('patch_node_territory({ node_id: "f-db"') &&
      budget.includes("Behavior:") && budget.includes("code comment in a file the node claims"),
    budget
  );
  await s.call("patch_node_territory", { node_id: "f-db", rules: `- ${"A long node rule that does not count toward the body budget. ".repeat(6)}` });
  await s.call("patch_project", { config: { shape: { body_budget: 6000 } } });

  await s.call("patch_node_territory", { node_id: "f-db", description: "Database" });
  const echo = await s.blocked("update_node_status", { node_id: "f-db", new_status: "ready" });
  check("a description that repeats the title is refused", echo.includes("repeats the title"), echo);
  await s.call("patch_node_territory", { node_id: "f-db", description: "x".repeat(301) });
  const long = await s.blocked("update_node_status", { node_id: "f-db", new_status: "ready" });
  check(
    "a description over 300 characters is refused with why, and without the body-rewrite advice",
    long.includes("301 characters") && long.includes("search results") && !long.includes("Rewrite, don't trim"),
    long
  );
  await s.call("patch_node_territory", { node_id: "f-db", description: "" });
  await s.call("patch_node_territory", { node_id: "f-db", section: "## Purpose", text: "" });
  const several = await s.blocked("update_node_status", { node_id: "f-db", new_status: "ready" });
  check(
    "several gaps come back in one message",
    several.startsWith("Blocked: Minimum Territory Shape") && several.includes("empty description") && several.includes("## Purpose") && /2 problems/.test(several),
    several
  );
  await s.call("patch_node_territory", {
    node_id: "f-db",
    body: BODY.Foundation("Database").replace("Dependents read and write records; a write is atomic.", "Dependents call `src/db/db.ts`."),
  });
  const mixed = await s.blocked("update_node_status", { node_id: "f-db", new_status: "ready" });
  check(
    "a path among several gaps lists them, then gives the rewrite advice once",
    /2 problems/.test(mixed) && mixed.includes("names file paths") && mixed.split("Rewrite, don't trim").length === 2 &&
      mixed.indexOf("Fix each before ready and ship.") < mixed.indexOf("Rewrite, don't trim"),
    mixed
  );
  await s.call("patch_node_territory", { node_id: "f-db", body: BODY.Foundation("Database") });
  await s.call("patch_node_territory", { node_id: "f-db", description: "Stores orders for the behaviors that need them.", section: "## Purpose", text: "One place for order data." });

  // Several blocked nodes in one walk: the advice once in full, a pointer to it on the others.
  for (const id of ["f-long-a", "f-long-b"]) {
    await s.call("create_node", { id, type: "Foundation", role: "infra", title: `Long ${id}`, description: "Holds shared data.", change: "long-bodies" });
    await s.call("patch_node_territory", { node_id: id, body: BODY.Foundation(`Long ${id}`) });
  }
  await s.call("patch_project", { config: { shape: { body_budget: 200 } } });
  const walk = await s.call("update_node_status", { scope: "change", change: "long-bodies", new_status: "ready", skip_blocked: true, dry_run: true });
  const reasons = (walk.blocked ?? []).map((b) => b.reason);
  check(
    "a walk with several blocked nodes gives the rewrite advice in full once and points to it from the others",
    reasons.length === 2 && reasons.filter((r) => r.includes("Rewrite, don't trim")).length === 1 &&
      reasons.some((r) => /Rewrite it as the advice on "f-long-[ab]" says\./.test(r)) && reasons.every((r) => r.includes("over shape.body_budget 200")),
    JSON.stringify(walk)
  );
  await s.call("patch_project", { config: { shape: { body_budget: 6000 } } });
  for (const id of ["f-long-a", "f-long-b"]) await s.call("update_node_status", { node_id: id, new_status: "cancelled" });
}

// --- the build pipeline ---
await makeNode(s, {
  id: "i-split",
  type: "Interaction",
  title: "Split the check",
  description: "A diner splits the bill and pays their own share.",
  edges: [{ edge_type: "belongs_to", target_id: "c-ordering" }],
  files: ["src/split/split.ts"],
});
const ghost = await s.blocked("update_node_status", { node_id: "i-split", new_status: "ready" });
check("an Interaction with no depends_on is Blocked: Ghost Interaction", ghost.startsWith("Blocked: Ghost Interaction"), ghost);
await s.call("link_nodes", { source_id: "i-split", target_id: "f-db", edge_type: "depends_on" });
const skip = await s.blocked("update_node_status", { node_id: "i-split", new_status: "in-progress" });
check("draft → in-progress is refused", skip.startsWith("Blocked:"), skip);
const shipDraft = await s.blocked("update_node_status", { node_id: "i-split", new_status: "ship" });
check("draft → ship is refused", shipDraft.startsWith("Blocked:"), shipDraft);
const review = await s.blocked("update_node_status", { node_id: "i-split", new_status: "in-review" });
check("in-review is not a state", review.startsWith("Blocked:") && review.includes("in-review"), review);
const setStable = await s.blocked("update_node_status", { node_id: "i-split", new_status: "stable" });
check("stable is never set by hand", setStable.startsWith("Blocked:"), setStable);

await s.call("update_node_status", { node_id: "i-split", new_status: "ready" });
const reset = await s.call("patch_node_territory", { node_id: "i-split", section: "## Behavior", text: "The diner picks even or by item, then pays." });
check("a contract write to a ready slot moves it back to draft with readiness_reset", reset.state === "draft" && reset.readiness_reset, JSON.stringify(reset));
await s.call("update_node_status", { node_id: "i-split", new_status: "ready" });
const tick = await s.call("set_implementation_files", { node_id: "i-split", tests_add: ["src/split/"] });
check("linking tests does not reset readiness", tick.state === "ready" && !tick.readiness_reset, JSON.stringify(tick));
await s.call("set_implementation_files", { node_id: "i-split", tests_remove: ["src/split/"] });
await s.call("update_node_status", { node_id: "i-split", new_status: "in-progress" });
let cap = await s.call("orient_for_work", { node_id: "c-ordering" });
check("a Capability whose only member is being built reads incubation", cap.node?.state === "incubation", JSON.stringify(cap.node));

await s.call("patch_node_territory", { node_id: "i-split", add_checklist_items: [{ text: "Round shares up", id: "round" }] });
const open = await s.blocked("update_node_status", { node_id: "i-split", new_status: "ship" });
check("ship with an open checklist item is Blocked: Completion Check with the count", open.startsWith("Blocked: Completion Check") && /1/.test(open), open);
await s.call("patch_node_territory", { node_id: "i-split", toggle_checkboxes: [{ id: "round", checked: true }] });
const shipped = await s.call("update_node_status", { node_id: "i-split", new_status: "ship" });
check("an Interaction ships while the Foundation it depends on is a draft", shipped.state === "stable", JSON.stringify(shipped));
check("a ship with no linked tests warns", JSON.stringify(shipped.warnings ?? []).includes("test"), JSON.stringify(shipped));
const splitText = readFile(root, nodePath("Interaction", "i-split"));
check("ship removes the checklist section and the change fields from live", !splitText.includes("## Atomic Ops") && /^shipped_at:/m.test(splitText), splitText);
cap = await s.call("orient_for_work", { node_id: "c-ordering" });
check("the Capability reads evolving while shipped work rests on an unshipped Foundation", cap.node?.state === "evolving", JSON.stringify(cap.node));

const cancelDb = await s.blocked("update_node_status", { node_id: "f-db", new_status: "cancelled" });
check("cancel is Blocked while an active node depends on it, naming it", cancelDb.startsWith("Blocked: Cancel") && cancelDb.includes("i-split"), cancelDb);

await s.call("set_implementation_files", { node_id: "f-db", add: ["src/db/db.ts"], tests_add: ["src/db/"] });
await ship(s, "f-db");
cap = await s.call("orient_for_work", { node_id: "c-ordering" });
check("once the Foundation ships the Capability reads stable", cap.node?.state === "stable", JSON.stringify(cap.node));

// A shipped node with no claims cannot ship; a claim missing on disk cannot ship.
await makeNode(s, { id: "f-empty", type: "Foundation", title: "Empty", description: "Holds nothing yet." });
await s.call("update_node_status", { node_id: "f-empty", new_status: "ready" });
await s.call("update_node_status", { node_id: "f-empty", new_status: "in-progress" });
const noClaims = await s.blocked("update_node_status", { node_id: "f-empty", new_status: "ship" });
check("ship with an empty claim list is Blocked", noClaims.startsWith("Blocked:") && /implements/i.test(noClaims), noClaims);
await s.call("set_implementation_files", { node_id: "f-empty", add: ["src/empty/later.ts"] });
const absent = await s.blocked("update_node_status", { node_id: "f-empty", new_status: "ship" });
check("ship with a claim missing on disk is Blocked", absent.startsWith("Blocked:") && absent.includes("src/empty/later.ts"), absent);
const cancelled = await s.call("update_node_status", { node_id: "f-empty", new_status: "cancelled" });
check("a node nothing depends on can be cancelled from in-progress", cancelled.state === "cancelled", JSON.stringify(cancelled));
const revive = await s.blocked("update_node_status", { node_id: "f-empty", new_status: "draft" });
check("cancelled is terminal", revive.startsWith("Blocked:"), revive);

// An Interface that exposes an unshipped Interaction may ship; its Capability then reads evolving.
await makeNode(s, {
  id: "i-tip",
  type: "Interaction",
  title: "Leave a tip",
  description: "A diner adds a tip to their share.",
  edges: [{ edge_type: "belongs_to", target_id: "c-ordering" }, { edge_type: "depends_on", target_id: "f-db" }],
  files: ["src/tip/tip.ts"],
});
await makeNode(s, {
  id: "if-app",
  type: "Interface",
  title: "Diner app",
  description: "The diner phone app.",
  edges: [{ edge_type: "exposes", target_id: "i-split" }, { edge_type: "exposes", target_id: "i-tip" }],
  files: ["src/web/web.ts"],
  tests: ["src/web/"],
});
await ship(s, "if-app");
cap = await s.call("orient_for_work", { node_id: "c-ordering" });
check("a member not shipped while a shipped Interface exposes it makes the Capability evolving", cap.node?.state === "evolving", JSON.stringify(cap.node));
const cancelTip = await s.blocked("update_node_status", { node_id: "i-tip", new_status: "cancelled" });
check("cancel is Blocked while a shipped Interface exposes it", cancelTip.startsWith("Blocked: Cancel") && cancelTip.includes("if-app"), cancelTip);
// An unshipped Interface exposing a draft Interaction does not block its cancel.
await makeNode(s, { id: "i-note", type: "Interaction", title: "Add a note", description: "A diner adds a note to the order.", edges: [{ edge_type: "belongs_to", target_id: "c-ordering" }] });
await makeNode(s, { id: "if-kiosk", type: "Interface", title: "Kiosk", description: "The table kiosk.", edges: [{ edge_type: "exposes", target_id: "i-note" }] });
const cancelNote = await s.call("update_node_status", { node_id: "i-note", new_status: "cancelled" });
check("a draft Interface exposing it does not block a cancel", cancelNote.state === "cancelled", JSON.stringify(cancelNote));

// --- Bugs ---
const bug = await s.call("create_node", { id: "bug-race", type: "Bug", title: "Race on split", description: "Two payers can pay the same share." });
check("a Bug is created open", bug.state === "open", JSON.stringify(bug));
const ghostBug = await s.blocked("update_node_status", { node_id: "bug-race", new_status: "triaged" });
check("a Bug with no affects is Blocked: Ghost Bug", ghostBug.startsWith("Blocked: Ghost Bug"), ghostBug);
await s.call("link_nodes", { source_id: "bug-race", target_id: "i-split", edge_type: "affects" });
let split = await s.call("orient_for_work", { node_id: "i-split" });
check("an open Bug makes its shipped target unstable", split.node?.state === "unstable", JSON.stringify(split.node));
await s.call("update_node_status", { node_id: "bug-race", new_status: "triaged" });
await s.call("update_node_status", { node_id: "bug-race", new_status: "fixing" });
const unresolved = await s.blocked("update_node_status", { node_id: "bug-race", new_status: "resolved" });
check("resolved with an open Fix Checklist is Blocked: Completion Check", unresolved.startsWith("Blocked: Completion Check"), unresolved);
const bugText = readFile(root, nodePath("Bug", "bug-race"));
const items = [...bugText.matchAll(/^- \[ \] (.+?)(?: \{#[^}]+\})?$/gm)].map((m) => m[1]);
check("a Bug's Fix Checklist is scaffolded with three items", items.length === 3, bugText);
await s.call("patch_node_territory", { node_id: "bug-race", body: bugText.slice(bugText.indexOf("\n---\n") + 5).replace(/^## Summary\n\n[\s\S]*?(?=\n## )/m, "## Summary\n\nTwo payers can pay one share.\n").replace(/^## Repro Steps\n\n[\s\S]*?(?=\n## )/m, "## Repro Steps\n\n1. Two payers pay the same share at once.\n").replace(/- \[ \]/g, "- [x]") });
const resolved = await s.call("update_node_status", { node_id: "bug-race", new_status: "resolved" });
check("a Bug with a complete Fix Checklist resolves", resolved.state === "resolved", JSON.stringify(resolved));
split = await s.call("orient_for_work", { node_id: "i-split" });
check("its target is stable again", split.node?.state === "stable", JSON.stringify(split.node));
const reopenBug = await s.blocked("update_node_status", { node_id: "bug-race", new_status: "open" });
check("resolved is terminal", reopenBug.startsWith("Blocked:"), reopenBug);
await s.call("create_node", { id: "bug-dup", type: "Bug", title: "Duplicate", description: "Same as the race.", edges: [{ edge_type: "affects", target_id: "i-split" }] });
await s.call("update_node_status", { node_id: "bug-dup", new_status: "triaged" });
const wontfixLate = await s.blocked("update_node_status", { node_id: "bug-dup", new_status: "wontfix" });
check("wontfix is only reached from open", wontfixLate.startsWith("Blocked:"), wontfixLate);
await s.call("update_node_status", { node_id: "bug-dup", new_status: "open" });
const wontfix = await s.call("update_node_status", { node_id: "bug-dup", new_status: "wontfix" });
check("a Bug retreats to open and closes as wontfix", wontfix.state === "wontfix", JSON.stringify(wontfix));

// --- deprecate ---
await makeNode(s, { id: "f-old", type: "Foundation", title: "Old store", description: "The store before the database." });
writeFile(root, "src/old/old.ts", "export const old = 1;\n");
await s.call("set_implementation_files", { node_id: "f-old", add: ["src/old/old.ts"], tests_add: ["src/old/"] });
await ship(s, "f-old");
const dep = await s.call("update_node_status", { node_id: "f-old", new_status: "deprecated" });
check("a shipped node is deprecated", dep.state === "deprecated", JSON.stringify(dep));
const checkLeft = await s.call("run_check");
check("a deprecated node's claim on a file still on disk fails the check as a leftover", checkLeft.ok === false && JSON.stringify(checkLeft.failures).includes("Leftovers") && JSON.stringify(checkLeft.failures).includes("src/old/old.ts"), JSON.stringify(checkLeft.failures));

// --- scoped change walk ---
await s.call("create_node", { id: "c-admin", type: "Capability", title: "Admin", description: "Staff run the restaurant." });
await makeNode(s, { id: "f-staff", type: "Foundation", title: "Staff store", description: "Holds staff records.", change: "staff" });
await makeNode(s, {
  id: "i-roster",
  type: "Interaction",
  title: "Edit the roster",
  description: "A manager edits who works today.",
  change: "staff",
  edges: [{ edge_type: "belongs_to", target_id: "c-admin" }, { edge_type: "depends_on", target_id: "f-staff" }],
});
writeFile(root, "src/staff/staff.ts", "export const staff = 1;\n");
writeFile(root, "src/roster/roster.ts", 'import { staff } from "../staff/staff.js";\nexport const roster = staff;\n');
await s.call("set_implementation_files", { node_id: "f-staff", add: ["src/staff/staff.ts"] });
await s.call("set_implementation_files", { node_id: "i-roster", add: ["src/roster/roster.ts"] });
const dry = await s.call("update_node_status", { scope: "change", change: "staff", new_status: "ship", dry_run: true });
const staffBefore = await s.call("orient_for_work", { change: "staff" });
check("a dry run writes nothing", staffBefore.members.every((m) => m.state === "draft"), JSON.stringify({ dry, staffBefore }));
const walked = await s.call("update_node_status", { scope: "change", change: "staff", new_status: "ship" });
const staffAfter = await s.call("orient_for_work", { node_id: "i-roster" });
check("scope change walks every member to ship", staffAfter.node?.state === "stable" && !staffAfter.node?.change, JSON.stringify(walked).slice(0, 400));
const none = await s.blocked("update_node_status", { scope: "change", change: "staff", new_status: "ship" });
check("a change with no members left is Blocked", none.startsWith("Blocked:"), none);

commitAll(root, "graph");
const final = await s.call("run_check");
check("at the end the check fails only on the leftover and on the file only a plan claims", final.failures.length === 2 && final.failures.some((f) => f.includes("Leftovers")) && final.failures.some((f) => f.startsWith("Blocked: Coverage") && f.includes("i-tip") && f.includes("ready")), JSON.stringify(final.failures));

await s.close();
rmTree(root);
done("lifecycle.test.mjs");
