/**
 * Code that predates the graph (SPEC §1.8). Unmapped files: on day one every source file fails
 * Coverage on a line that names the record call; `patch_project({ unmapped: "record" })` lists them
 * and the check passes with a count; the list only accepts what the base commit already had (a file
 * the branch adds, or one the base branch had unlisted, is refused even when listed by hand); a
 * wider source universe is recorded in the same call; a ship takes the files that gained a shipped
 * owner off the list, while a plan, a node being built, and a discarded change leave them listed; a
 * shipped node cannot take a listed file in place; past 20 uncovered files Coverage is grouped by
 * folder; outside git every entry counts; a merge conflict in the list fails Graph until a record
 * call rewrites it. Imports are judged both ways: the claim reply and the ship gate report an
 * import into the claimed file from another owner's file. Known violations: recorded by an explicit
 * call that must be alone, tolerated only while the base commit has the import, counted in an info
 * line, warned about when their file changes or the code no longer has them, and closed by moving
 * the shared file to a new Foundation in one change, which walks in one call or in two. A walk that
 * skips what is blocked judges a ship with the members that ship with it. The rules and the skill
 * are served by get_spec.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { cli, commitAll, exists, git, makeNode, nodePath, readFile, reopen, reporter, rmTree, session, ship, tmpProject, writeFile } from "./harness.mjs";

const { check, done } = reporter();

const UNMAPPED = "mindplan/unmapped.txt";
const VIOLATIONS = "mindplan/violations.txt";
const RECORD_UNMAPPED = 'patch_project({ unmapped: "record" })';
const RECORD_VIOLATIONS = 'known_violations: "record"';
const UNMAPPED_INFO = /^unmapped: (\d+) of (\d+) source files have no node yet/;

const fails = (r) => JSON.stringify(r.failures);
const coverage = (r) => r.failures.filter((f) => f.startsWith("Blocked: Coverage"));
/** The non-blank lines of a file under `root`; none when the file is missing. */
const lines = (root, rel) => (exists(root, rel) ? readFile(root, rel).split("\n").filter((l) => l.trim() !== "") : []);
/** True when `actual` holds exactly `expected`, sorted (in code-unit or in locale order). */
const sameList = (actual, expected) => {
  const got = JSON.stringify(actual);
  return got === JSON.stringify([...expected].sort()) || got === JSON.stringify([...expected].sort((a, b) => a.localeCompare(b)));
};
/** The `<n> of <m>` of the unmapped info line as "n/m", or null when the check printed none. */
const unmappedCount = (r) => {
  const m = r.info.map((i) => UNMAPPED_INFO.exec(i)).find(Boolean);
  return m ? `${m[1]}/${m[2]}` : null;
};
/** Appends one line to a file under `root`, as a hand edit or a merge could. */
function appendLine(root, rel, line) {
  const abs = path.join(root, ...rel.split("/"));
  const text = fs.existsSync(abs) ? fs.readFileSync(abs, "utf-8") : "";
  fs.writeFileSync(abs, `${text}${text === "" || text.endsWith("\n") ? "" : "\n"}${line}\n`);
}

const CREATE = "src/features/orders/createOrder.ts";
const LIST = "src/features/orders/listOrders.ts";
const GET_USER = "src/features/users/getUser.ts";
const DB = "src/lib/db.ts";
const CONFIG = "src/lib/config.ts";
const FORMAT = "src/utils/format.ts";
const WORKER = "app/worker.ts";

// An order feature that imports a user feature, both on one database file; one file outside src/.
const FILES = {
  "src/server.ts": 'import { ordersRoutes } from "./routes/orders.js";\nexport const start = () => ordersRoutes;\n',
  "src/routes/orders.ts":
    'import { createOrder } from "../features/orders/createOrder.js";\nimport { listOrders } from "../features/orders/listOrders.js";\nexport const ordersRoutes = { createOrder, listOrders };\n',
  [CREATE]: 'import { db } from "../../lib/db.js";\nimport { getUser } from "../users/getUser.js";\nexport const createOrder = (userId) => [db, getUser(userId)];\n',
  [LIST]: 'import { db } from "../../lib/db.js";\nexport const listOrders = () => db;\n',
  [GET_USER]: 'import { db } from "../../lib/db.js";\nexport const getUser = (id) => [db, id];\n',
  [DB]: "export const db = 1;\n",
  [CONFIG]: "export const config = 1;\n",
  [FORMAT]: "export const money = (n) => String(n);\n",
  [WORKER]: 'import { db } from "../src/lib/db.js";\nexport const work = () => db;\n',
};
const ALL = Object.keys(FILES).sort();
const SRC = ALL.filter((f) => f.startsWith("src/"));

const root = tmpProject("existing", { files: FILES });
const s = await session(root);
await s.call("setup_project");
await s.call("get_project");

/** Puts the tracked graph and sources back to the branch's last commit. */
const restoreTree = () => {
  git(root, "checkout", "-q", "HEAD", "--", "mindplan", "src");
  git(root, "clean", "-fdq", "--", "mindplan", "src");
};

// --- 1. day one: every file is uncovered, one record call makes the check pass ---
{
  const before = await s.call("run_check");
  const cov = coverage(before);
  check(
    "before anything is recorded, every source file fails Coverage on a line of its own",
    before.ok === false && cov.length === SRC.length && SRC.every((f) => cov.some((l) => l.includes(`"${f}"`))),
    fails(before)
  );
  check(
    "each of those lines keeps the usual wording and names the call that records the file as unmapped",
    cov.length > 0 && cov.every((l) => l.includes("has no owner that is shipped or being built") && l.includes(RECORD_UNMAPPED)),
    fails(before)
  );
  check("a file outside the source universe is not judged", !fails(before).includes(WORKER), fails(before));

  const rec = await s.call("patch_project", { unmapped: "record" });
  const u = rec.unmapped ?? {};
  check(
    "recording returns the list's path, its size, and what the call added and removed",
    u.path === UNMAPPED && u.files === SRC.length && u.added === SRC.length && u.removed === 0,
    JSON.stringify(rec)
  );
  const folder = (name) => (u.by_folder ?? []).find((f) => f.folder === name)?.files;
  check(
    "by_folder counts the files by their first two path segments, or by the first when a file sits directly in it",
    folder("src/features/") === 3 &&
      folder("src/lib/") === 2 &&
      folder("src/routes/") === 1 &&
      folder("src/utils/") === 1 &&
      folder("src/") === 1 &&
      (u.by_folder ?? []).reduce((n, f) => n + f.files, 0) === SRC.length,
    JSON.stringify(u.by_folder)
  );
  check(
    "outside_universe names the top-level folder the source universe leaves out, with its file count",
    (u.outside_universe ?? []).some((o) => o.folder === "app/" && o.files === 1),
    JSON.stringify(u.outside_universe)
  );
  check("with nothing new on the branch, no file is returned as needing an owner", !u.needs_owner?.length, JSON.stringify(u.needs_owner));
  check("changed_files names the list the call wrote", rec.changed_files.includes(UNMAPPED), JSON.stringify(rec.changed_files));
  const text = readFile(root, UNMAPPED);
  check(
    "the list holds one repo-relative path per line, sorted, with LF line ends",
    !text.includes("\r") && sameList(lines(root, UNMAPPED), SRC),
    text
  );

  const after = await s.call("run_check");
  check("once the files are recorded the check passes", after.ok === true, JSON.stringify(after));
  check(
    "an info line counts the unmapped files against the source universe",
    unmappedCount(after) === `${SRC.length}/${SRC.length}`,
    JSON.stringify(after.info)
  );
  const out = cli(root, ["check"]);
  check(
    "the CLI runs the same check, exits 0, and prints the count",
    out.status === 0 && (out.stdout + out.stderr).includes(`unmapped: ${SRC.length} of ${SRC.length} source files have no node yet`),
    out.stdout + out.stderr
  );

  const again = await s.call("patch_project", { unmapped: "record" });
  check(
    "recording again with nothing new changes nothing and names no changed file",
    again.unmapped?.files === SRC.length && again.unmapped?.added === 0 && again.unmapped?.removed === 0 && !again.changed_files.includes(UNMAPPED),
    JSON.stringify(again)
  );
}
commitAll(root, "adopt MindPlan");

// --- 3. a wider source universe is recorded in the same call ---
{
  const r = await s.call("patch_project", { config: { sources: ["src/**", "app/**"] }, unmapped: "record" });
  check(
    "config and unmapped in one call write the config first, so the file the wider universe brings in is listed",
    r.unmapped?.added === 1 && r.unmapped?.files === ALL.length && sameList(lines(root, UNMAPPED), ALL),
    JSON.stringify(r)
  );
  check(
    "that call names both the config and the list in changed_files",
    r.changed_files.includes("mindplan/config.json") && r.changed_files.includes(UNMAPPED),
    JSON.stringify(r.changed_files)
  );
  const c = await s.call("run_check");
  check(
    "a file that lay outside the base commit's source universe is accepted, so the check stays green",
    c.ok === true && unmappedCount(c) === `${ALL.length}/${ALL.length}`,
    JSON.stringify(c)
  );
}
commitAll(root, "widen the source universe");

// --- 2. the list only shrinks: nothing the base commit did not have unmapped is accepted ---
git(root, "checkout", "-q", "-b", "feature");
{
  const fresh = "src/features/orders/refund.ts";
  writeFile(root, fresh, "export const refund = 1;\n");
  const r = await s.call("run_check");
  const line = coverage(r).find((l) => l.includes(`"${fresh}"`));
  check(
    "a file the branch adds fails Coverage and is told to get a node, not to be recorded",
    Boolean(line) && line.includes("A new behavior is a new node") && !line.includes(RECORD_UNMAPPED),
    fails(r)
  );
  check("the files the base commit lists stay accepted on the branch", coverage(r).length === 1, fails(r));

  const rec = await s.call("patch_project", { unmapped: "record" });
  check(
    "recording does not list a file the branch added: it comes back in needs_owner with its count",
    rec.unmapped?.added === 0 &&
      rec.unmapped?.needs_owner?.includes(fresh) &&
      rec.unmapped?.needs_owner_count === 1 &&
      !lines(root, UNMAPPED).includes(fresh) &&
      !rec.changed_files.includes(UNMAPPED),
    JSON.stringify(rec)
  );

  appendLine(root, UNMAPPED, fresh);
  const listed = await s.call("run_check");
  const why = coverage(listed).find((l) => l.includes(`"${fresh}"`));
  check(
    "listed by hand, a file the branch added still fails Coverage and the line says the branch added it",
    Boolean(why) && why.includes("is listed as unmapped, but") && why.includes("the branch added it"),
    fails(listed)
  );
  git(root, "checkout", "-q", "--", UNMAPPED);
  fs.rmSync(path.join(root, ...fresh.split("/")));

  writeFile(root, FORMAT, 'export const money = (n) => "$" + String(n);\n');
  const touched = await s.call("run_check");
  const warn = touched.warnings.find((w) => w.startsWith("unmapped:"));
  check(
    "changing an unmapped file on the branch passes the check with a warning that names the file",
    touched.ok === true && Boolean(warn) && warn.includes("changed against") && warn.includes(FORMAT),
    JSON.stringify(touched)
  );
  git(root, "checkout", "-q", "--", FORMAT);
}
git(root, "checkout", "-q", "main");

// A file the base commit had in its source universe and did not list cannot be listed later.
{
  const p = tmpProject("existing-relist", { files: { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" } });
  const t = await session(p);
  await t.call("setup_project");
  await t.call("get_project");
  await t.call("patch_project", { unmapped: "record" });
  commitAll(p, "adopt");
  writeFile(p, UNMAPPED, "src/a.ts\n");
  commitAll(p, "b leaves the list on main");
  git(p, "checkout", "-q", "-b", "relist");
  writeFile(p, UNMAPPED, "src/a.ts\nsrc/b.ts\n");
  const r = await t.call("run_check");
  const line = coverage(r).find((l) => l.includes('"src/b.ts"'));
  check(
    "a file the base commit had in its source universe and did not list is not accepted when listed again",
    Boolean(line) && line.includes("is listed as unmapped, but") && line.includes("did not list it"),
    fails(r)
  );
  check("the file the base commit does list stays accepted", !coverage(r).some((l) => l.includes('"src/a.ts"')), fails(r));
  const rec = await t.call("patch_project", { unmapped: "record" });
  check(
    "recording drops such a file from the list and returns it in needs_owner",
    rec.unmapped?.needs_owner?.includes("src/b.ts") && !lines(p, UNMAPPED).includes("src/b.ts") && lines(p, UNMAPPED).includes("src/a.ts"),
    JSON.stringify(rec)
  );
  await t.close();
  rmTree(p);
}

// --- 4. mapping: a ship takes files off the list; a plan, a build, and a discard do not ---
const toShop = [
  { edge_type: "belongs_to", target_id: "c-shop" },
  { edge_type: "depends_on", target_id: "f-db" },
];
await s.call("create_node", { id: "c-shop", type: "Capability", title: "Shop", description: "Customers place orders and look at them." });
await makeNode(s, { id: "f-db", type: "Foundation", title: "Database", description: "Stores the shop's records for the behaviors that need them.", change: "map-core", files: [DB] });
await makeNode(s, { id: "i-list-orders", type: "Interaction", title: "List orders", description: "A customer sees the orders they placed.", change: "map-core", edges: toShop, files: [LIST] });
{
  const planned = await s.call("run_check");
  check(
    "a plan that claims unmapped files leaves them listed and the check green",
    planned.ok === true && lines(root, UNMAPPED).includes(DB) && lines(root, UNMAPPED).includes(LIST),
    JSON.stringify(planned)
  );
  const shipped = await s.call("update_node_status", { scope: "change", change: "map-core", new_status: "ship" });
  check(
    "a scoped walk ships the mapping nodes straight from draft",
    ["f-db", "i-list-orders"].every((id) => shipped.lines?.some((l) => l.startsWith(`${id}: draft -> `) && /(stable|unstable)$/.test(l))),
    JSON.stringify(shipped)
  );
  check("that ship names the unmapped list in changed_files", shipped.changed_files.includes(UNMAPPED), JSON.stringify(shipped.changed_files));
  check(
    "the list lost exactly the files that gained a shipped owner",
    sameList(lines(root, UNMAPPED), ALL.filter((f) => f !== DB && f !== LIST)),
    readFile(root, UNMAPPED)
  );
  const c = await s.call("run_check");
  check(
    "the check passes and the unmapped count dropped by the files that were mapped",
    c.ok === true && unmappedCount(c) === `${ALL.length - 2}/${ALL.length}`,
    JSON.stringify(c)
  );
}
{
  await makeNode(s, { id: "i-find-user", type: "Interaction", title: "Find a user", description: "Staff look up one customer's record.", change: "map-users", edges: toShop, files: [GET_USER] });
  await s.call("update_node_status", { scope: "change", change: "map-users", new_status: "in-progress" });
  const building = await s.call("run_check");
  check(
    "a node being built leaves its file listed and the check green",
    building.ok === true && lines(root, UNMAPPED).includes(GET_USER),
    JSON.stringify(building)
  );
  const gone = await s.call("update_node_status", { scope: "change", change: "map-users", new_status: "discard" });
  const c = await s.call("run_check");
  check(
    "discarding a mapping change removes its node, leaves its file listed, and leaves the check green",
    gone.discarded?.nodes?.includes("i-find-user") &&
      !exists(root, nodePath("Interaction", "i-find-user")) &&
      lines(root, UNMAPPED).includes(GET_USER) &&
      c.ok === true,
    JSON.stringify({ gone, failures: c.failures })
  );
}

// --- 5. an unmapped file is not claimed in place by a shipped node ---
{
  const text = await s.blocked("set_implementation_files", { node_id: "f-db", add: [CONFIG] });
  check(
    "a shipped node cannot take a listed file with an in-place claim, and the refusal names open_next",
    text.startsWith("Blocked:") && text.includes("is on the unmapped list") && text.includes("open_next"),
    text
  );
  check(
    "the refused claim wrote nothing",
    lines(root, UNMAPPED).includes(CONFIG) && !readFile(root, nodePath("Foundation", "f-db")).includes(CONFIG),
    readFile(root, nodePath("Foundation", "f-db"))
  );
}

// --- 6. imports are judged both ways; a violation the base commit has can be recorded as known ---
{
  await makeNode(s, { id: "i-create-order", type: "Interaction", title: "Place an order", description: "A customer places an order.", edges: toShop });
  const claimA = await s.call("set_implementation_files", { node_id: "i-create-order", add: [CREATE] });
  check(
    "an import of a file no node owns is not judged when the importing file is claimed",
    !claimA.import_violations?.length,
    JSON.stringify(claimA.import_violations)
  );
  await s.call("update_node_status", { node_id: "i-create-order", new_status: "ready" });
  await s.call("update_node_status", { node_id: "i-create-order", new_status: "in-progress" });
  const shippedA = await s.call("update_node_status", { node_id: "i-create-order", new_status: "ship" });
  check(
    "a single ship also takes the node's file off the unmapped list and names the list in changed_files",
    shippedA.changed_files.includes(UNMAPPED) && !lines(root, UNMAPPED).includes(CREATE) && lines(root, UNMAPPED).includes(GET_USER),
    JSON.stringify(shippedA)
  );

  await makeNode(s, { id: "i-get-user", type: "Interaction", title: "Look up a user", description: "Staff look up one customer's record.", change: "map-get-user", edges: toShop });
  const claimB = await s.call("set_implementation_files", { node_id: "i-get-user", add: [GET_USER] });
  const incoming = (claimB.import_violations ?? []).find((v) => v.file === CREATE && v.imports === GET_USER);
  check(
    "claiming a file that another owner's file imports against the rules reports that import with the importing node",
    Boolean(incoming) && incoming.owner === "i-create-order" && typeof incoming.not_allowed === "string",
    JSON.stringify(claimB.import_violations)
  );
  check("an import the base commit already has is marked recordable in the claim reply", incoming?.recordable === true, JSON.stringify(incoming));

  const blockedShip = await s.blocked("update_node_status", { scope: "change", change: "map-get-user", new_status: "ship" });
  check(
    "shipping a node over a file another owner imports against the rules is Blocked, naming the importing file and the record call",
    blockedShip.includes('Check failed for "i-get-user" before "ship"') && blockedShip.includes(CREATE) && blockedShip.includes(RECORD_VIOLATIONS),
    blockedShip
  );
  check(
    "the Blocked ship wrote nothing: the node is still a draft and its file is still listed as unmapped",
    readFile(root, nodePath("Interaction", "i-get-user")).includes("state: draft") && lines(root, UNMAPPED).includes(GET_USER),
    readFile(root, nodePath("Interaction", "i-get-user"))
  );

  const withTests = await s.blocked("set_implementation_files", { node_id: "i-get-user", known_violations: "record", tests_add: ["src/features/users/getUser.test.ts"] });
  const withClaim = await s.blocked("set_implementation_files", { node_id: "i-get-user", known_violations: "record", add: ["src/features/users/other.ts"] });
  check(
    "known_violations together with a claim or a test edit is Blocked and writes no list",
    [withTests, withClaim].every((t) => t.startsWith("Blocked:") && t.includes("known_violations") && t.includes("only edit")) && lines(root, VIOLATIONS).length === 0,
    `${withTests}\n${withClaim}`
  );

  const rec = await s.call("set_implementation_files", { node_id: "i-get-user", known_violations: "record" });
  const kv = rec.known_violations ?? {};
  check(
    "recording lists the import the base commit already has and reports the list's path and size",
    rec.node_id === "i-get-user" &&
      rec.state === "draft" &&
      kv.path === VIOLATIONS &&
      kv.total === 1 &&
      kv.recorded?.length === 1 &&
      kv.recorded[0].file === CREATE &&
      kv.recorded[0].imports === GET_USER &&
      Array.isArray(kv.refused) &&
      kv.refused.length === 0 &&
      rec.changed_files.includes(VIOLATIONS),
    JSON.stringify(rec)
  );
  const vtext = readFile(root, VIOLATIONS);
  check(
    "the known-violations list holds one line per import, the importing file first, with LF line ends",
    !vtext.includes("\r") && JSON.stringify(lines(root, VIOLATIONS)) === JSON.stringify([`${CREATE} -> ${GET_USER}`]),
    vtext
  );

  const shippedB = await s.call("update_node_status", { scope: "change", change: "map-get-user", new_status: "ship" });
  check(
    "with the violation recorded, the ship that was Blocked passes",
    shippedB.lines?.some((l) => l.startsWith("i-get-user: draft -> ") && /(stable|unstable)$/.test(l)),
    JSON.stringify(shippedB)
  );
  check(
    "that ship takes the file off the unmapped list",
    shippedB.changed_files.includes(UNMAPPED) && !lines(root, UNMAPPED).includes(GET_USER),
    JSON.stringify(shippedB.changed_files)
  );
  const c = await s.call("run_check");
  check("a recorded violation the base commit already has is no failure", c.ok === true, JSON.stringify(c));
  check(
    "an info line counts the known violations by the node types at each end",
    c.info.some((i) => /^violations: 1 known/.test(i) && i.includes("Interaction imports Interaction: 1")),
    JSON.stringify(c.info)
  );
  check("the unmapped count leaves out every file a shipped node now owns", unmappedCount(c) === `${ALL.length - 4}/${ALL.length}`, JSON.stringify(c.info));
}
commitAll(root, "mapped");

// The ratchet: an import the branch adds is never tolerated.
git(root, "checkout", "-q", "-b", "debt");
{
  writeFile(root, LIST, 'import { db } from "../../lib/db.js";\nimport { getUser } from "../users/getUser.js";\nexport const listOrders = (id) => [db, getUser(id)];\n');
  const r = await s.call("run_check");
  const line = r.failures.find((f) => f.startsWith("Blocked: Imports") && f.includes(LIST));
  check(
    "an import the branch adds fails Imports and is not offered for recording",
    Boolean(line) && line.includes(GET_USER) && !line.includes(RECORD_VIOLATIONS),
    fails(r)
  );
  check(
    "the violation recorded on the base branch stays tolerated beside it",
    !r.failures.some((f) => f.startsWith("Blocked: Imports") && f.includes(`"${CREATE}"`)),
    fails(r)
  );

  appendLine(root, VIOLATIONS, `${LIST} -> ${GET_USER}`);
  const listed = await s.call("run_check");
  const still = listed.failures.find((f) => f.startsWith("Blocked: Imports") && f.includes(LIST));
  check(
    "listed by hand, an import the branch added still fails Imports and the line says the branch added it",
    Boolean(still) && still.includes("is listed as a known violation, but the branch added this import"),
    fails(listed)
  );

  const rec = await s.call("set_implementation_files", { node_id: "i-list-orders", known_violations: "record" });
  const kv = rec.known_violations ?? {};
  check(
    "recording refuses an import the branch added, with a reason",
    kv.refused?.some((v) => v.file === LIST && v.imports === GET_USER && typeof v.reason === "string" && v.reason.length > 0) &&
      !kv.recorded?.some((v) => v.file === LIST),
    JSON.stringify(rec)
  );
  check(
    "that call drops the hand-made entry and keeps the entries of other nodes",
    kv.total === 1 && JSON.stringify(lines(root, VIOLATIONS)) === JSON.stringify([`${CREATE} -> ${GET_USER}`]),
    readFile(root, VIOLATIONS)
  );
}
restoreTree();
git(root, "checkout", "-q", "main");

// A file with a known violation changes; then the code drops the import.
git(root, "checkout", "-q", "-b", "touch");
{
  writeFile(root, CREATE, `${FILES[CREATE]}// a comment\n`);
  const r = await s.call("run_check");
  check(
    "a file with a known violation that the branch changed draws a warning",
    r.warnings.some((w) => w.startsWith("violations:") && w.includes("changed against")),
    JSON.stringify(r.warnings)
  );
  check("while the code still has the import, the entry is not reported as gone", !r.warnings.some((w) => w.includes("no longer break")), JSON.stringify(r.warnings));

  writeFile(root, CREATE, 'import { db } from "../../lib/db.js";\nexport const createOrder = (userId) => [db, userId];\n');
  const fixed = await s.call("run_check");
  const stale = fixed.warnings.find((w) => w.startsWith("violations:") && w.includes("no longer break"));
  check(
    "once the code no longer has a listed import, the check warns and names the call that drops the entry",
    Boolean(stale) && stale.includes(RECORD_VIOLATIONS),
    JSON.stringify(fixed.warnings)
  );
  check(
    "a listed import the code no longer has is not counted as a known violation",
    !fixed.info.some((i) => /^violations: [1-9]\d* known/.test(i)),
    JSON.stringify(fixed.info)
  );

  const rec = await s.call("set_implementation_files", { node_id: "i-create-order", known_violations: "record" });
  check(
    "recording on the node that owns the importing file drops the entry",
    rec.known_violations?.total === 0 && rec.known_violations?.recorded?.length === 0 && rec.changed_files.includes(VIOLATIONS) && lines(root, VIOLATIONS).length === 0,
    JSON.stringify(rec)
  );
  const clean = await s.call("run_check");
  check("after that the warning is gone", !clean.warnings.some((w) => w.includes("no longer break")), JSON.stringify(clean.warnings));
}
restoreTree();
git(root, "checkout", "-q", "main");

// --- 7. past 20 uncovered files, Coverage is grouped by folder; 9. a merge conflict in the list ---
{
  const many = {};
  for (let i = 1; i <= 25; i++) many[`src/gen/f${String(i).padStart(2, "0")}.ts`] = `export const v${i} = ${i};\n`;
  const p = tmpProject("existing-many", { files: many });
  const t = await session(p);
  await t.call("setup_project");
  await t.call("get_project");
  const r = await t.call("run_check");
  const cov = coverage(r);
  const lead = cov.find((l) => l.startsWith("Blocked: Coverage: 25 files in the source universe have no owner that is shipped or being built."));
  check(
    "past 20 uncovered files, one lead line gives the count and names the record call and the skill",
    Boolean(lead) && lead.includes(RECORD_UNMAPPED) && lead.includes("skill:map-existing-code"),
    fails(r)
  );
  check(
    "the files are then reported per folder",
    cov.some((l) => /^Blocked: Coverage: 25 file(?:s|\(s\))? under "src\/gen\/" have no owner/.test(l)),
    fails(r)
  );
  check(
    "no file gets a Coverage line of its own",
    cov.length === 2 && !cov.some((l) => /^Blocked: Coverage: "src\/gen\/f\d\d\.ts"/.test(l)),
    fails(r)
  );
  writeFile(p, "src/gen/new.ts", "export const fresh = 1;\n");
  const mixed = coverage(await t.call("run_check"));
  check(
    "a file added since the base commit keeps a line of its own beside the grouped ones",
    mixed.length === 3 &&
      mixed.some((l) => l.includes("26 files in the source universe") && l.includes("25 of them") && l.includes("The other 1")) &&
      mixed.some((l) => l.includes('"src/gen/new.ts"') && l.includes("A new behavior is a new node") && !l.includes(RECORD_UNMAPPED)),
    JSON.stringify(mixed)
  );
  fs.rmSync(path.join(p, "src", "gen", "new.ts"));

  const rec = await t.call("patch_project", { unmapped: "record" });
  check(
    "recording lists them all under their one folder",
    rec.unmapped?.files === 25 && rec.unmapped?.by_folder?.length === 1 && rec.unmapped.by_folder[0].folder === "src/gen/" && rec.unmapped.by_folder[0].files === 25,
    JSON.stringify(rec.unmapped)
  );
  const recorded = await t.call("run_check");
  check("the check then passes", recorded.ok === true, fails(recorded));

  const all = lines(p, UNMAPPED);
  writeFile(p, UNMAPPED, `${[all[0], "<<<<<<< HEAD", all[1], "=======", all[2], ">>>>>>> feature", ...all.slice(3)].join("\n")}\n`);
  const conflicted = await t.call("run_check");
  const graph = conflicted.failures.find((f) => f.startsWith("Blocked: Graph") && f.includes(UNMAPPED));
  check(
    "conflict markers in the unmapped list fail Graph and name the call that rewrites the list",
    Boolean(graph) && graph.includes(RECORD_UNMAPPED),
    fails(conflicted)
  );
  check("both sides of the conflict are read, so no listed file fails Coverage meanwhile", coverage(conflicted).length === 0, fails(conflicted));
  const fixed = await t.call("patch_project", { unmapped: "record" });
  const rewritten = readFile(p, UNMAPPED);
  check(
    "recording rewrites the list without the markers and keeps every file of both sides",
    fixed.changed_files.includes(UNMAPPED) && !/^(<<<<<<<|=======|>>>>>>>)/m.test(rewritten) && sameList(lines(p, UNMAPPED), Object.keys(many)),
    rewritten
  );
  const resolved = await t.call("run_check");
  check("the check passes again once the list is rewritten", resolved.ok === true, fails(resolved));
  await t.close();
  rmTree(p);
}

// --- 8. outside git there is no base commit: every listed entry counts ---
{
  const bare = tmpProject("existing-nogit", { git: false, files: { "src/a.ts": "export const a = 1;\n", "src/b.ts": "export const b = 1;\n" } });
  const b = await session(bare);
  await b.call("setup_project");
  await b.call("get_project");
  const rec = await b.call("patch_project", { unmapped: "record" });
  check(
    "outside git recording lists every source file that has no owner",
    rec.unmapped?.files === 2 && sameList(lines(bare, UNMAPPED), ["src/a.ts", "src/b.ts"]),
    JSON.stringify(rec)
  );
  writeFile(bare, "src/c.ts", "export const c = 1;\n");
  appendLine(bare, UNMAPPED, "src/c.ts");
  const r = await b.call("run_check");
  check("outside git every listed file counts, even one added later", r.ok === true, fails(r));
  check(
    "an info line says the lists are not measured against a base commit",
    r.info.some((i) => i.includes("not measured against a base commit")),
    JSON.stringify(r.info)
  );
  await b.close();
  rmTree(bare);
}

// A violation that shows up with both nodes already shipped (as a merge can leave it) is recorded on a shipped node.
{
  fs.rmSync(path.join(root, ...VIOLATIONS.split("/")));
  const r = await s.call("run_check");
  const line = r.failures.find((f) => f.startsWith("Blocked: Imports") && f.includes(CREATE));
  check(
    "an unlisted violation the base commit already has fails Imports and names the record call on the importing node",
    Boolean(line) && line.includes('node_id: "i-create-order"') && line.includes(RECORD_VIOLATIONS),
    fails(r)
  );
  const rec = await s.call("set_implementation_files", { node_id: "i-create-order", known_violations: "record" });
  check(
    "recording on a shipped node with no open revision lists the violation and opens nothing",
    rec.known_violations?.total === 1 && rec.known_violations?.recorded?.[0]?.imports === GET_USER && !rec.revisions,
    JSON.stringify(rec)
  );
  check("the check then passes again", (await s.call("run_check")).ok === true);
}

// A cancelled mapping node leaves its file unmapped: it is no leftover.
{
  await makeNode(s, { id: "f-config", type: "Foundation", title: "Config", description: "Holds the shop's settings for the behaviors that read them.", change: "map-config", files: [CONFIG] });
  await s.call("update_node_status", { node_id: "f-config", new_status: "cancelled" });
  const r = await s.call("run_check");
  check(
    "a cancelled node that claims a file still on the unmapped list fails neither Leftovers nor Coverage",
    r.ok === true && lines(root, UNMAPPED).includes(CONFIG),
    fails(r)
  );
}

// A walk that ships two nodes judges the imports between them as the walk leaves them.
{
  const p = tmpProject("existing-walk", {
    files: { "src/a/a.ts": 'import { b } from "../b/b.js";\nexport const a = b;\n', "src/b/b.ts": "export const b = 1;\n" },
  });
  const t = await session(p);
  await t.call("setup_project");
  await t.call("get_project");
  await t.call("patch_project", { unmapped: "record" });
  commitAll(p, "adopt");
  await t.call("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does a and b." });
  await makeNode(t, { id: "f-core", type: "Foundation", title: "Core", description: "Shared substrate for a and b." });
  const edges = [
    { edge_type: "belongs_to", target_id: "c-x" },
    { edge_type: "depends_on", target_id: "f-core" },
  ];
  await makeNode(t, { id: "i-a", type: "Interaction", title: "Do a", description: "Someone does a.", change: "map-ab", edges, files: ["src/a/a.ts"] });
  await makeNode(t, { id: "i-b", type: "Interaction", title: "Do b", description: "Someone does b.", change: "map-ab", edges, files: ["src/b/b.ts"] });
  const blockedWalk = await t.blocked("update_node_status", { scope: "change", change: "map-ab", new_status: "ship" });
  check(
    "a walk that ships two nodes is Blocked when one's file imports the other's against the rules, and writes nothing",
    blockedWalk.includes("src/a/a.ts") && blockedWalk.includes("src/b/b.ts") && blockedWalk.includes("Nothing was written") && lines(p, UNMAPPED).length === 2,
    blockedWalk
  );
  const rec = await t.call("set_implementation_files", { node_id: "i-b", known_violations: "record" });
  check(
    "recording on the node whose file is imported lists the import of the other plan",
    rec.known_violations?.recorded?.length === 1 && rec.known_violations.recorded[0].file === "src/a/a.ts" && rec.known_violations.recorded[0].imports === "src/b/b.ts",
    JSON.stringify(rec)
  );
  const shippedBoth = await t.call("update_node_status", { scope: "change", change: "map-ab", new_status: "ship" });
  const c = await t.call("run_check");
  check(
    "with the import recorded the walk ships both nodes, and the check passes with one known violation and nothing unmapped",
    shippedBoth.lines?.length === 2 && c.ok === true && c.info.some((i) => /^violations: 1 known/.test(i)) && unmappedCount(c) === null && lines(p, UNMAPPED).length === 0,
    JSON.stringify({ shippedBoth, c })
  );
  await t.close();
  rmTree(p);
}

// A project in a subfolder of its repository: both lists use project-relative paths against the same base commit.
{
  const repo = tmpProject("existing-sub", {
    files: { "sub/src/a.ts": 'import { b } from "./b.js";\nexport const a = b;\n', "sub/src/b.ts": "export const b = 1;\n", "other/x.ts": "export {};\n" },
  });
  const sub = path.join(repo, "sub");
  const t = await session(sub);
  await t.call("setup_project");
  await t.call("get_project");
  const rec = await t.call("patch_project", { unmapped: "record" });
  check(
    "with the project in a subfolder of the repository, recording lists its files by project-relative path",
    rec.unmapped?.files === 2 && sameList(lines(sub, UNMAPPED), ["src/a.ts", "src/b.ts"]),
    JSON.stringify(rec)
  );
  commitAll(repo, "adopt");
  git(repo, "checkout", "-q", "-b", "feature");
  writeFile(sub, "src/c.ts", "export const c = 1;\n");
  const r = await t.call("run_check");
  check(
    "there too the files the base commit lists pass and the file the branch adds fails Coverage",
    coverage(r).length === 1 && coverage(r)[0].includes('"src/c.ts"'),
    fails(r)
  );
  fs.rmSync(path.join(sub, "src", "c.ts"));
  await t.call("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does a and b." });
  await makeNode(t, { id: "f-core", type: "Foundation", title: "Core", description: "Shared substrate for a and b." });
  const edges = [
    { edge_type: "belongs_to", target_id: "c-x" },
    { edge_type: "depends_on", target_id: "f-core" },
  ];
  await makeNode(t, { id: "i-a", type: "Interaction", title: "Do a", description: "Someone does a.", change: "map-ab", edges, files: ["src/a.ts"] });
  await makeNode(t, { id: "i-b", type: "Interaction", title: "Do b", description: "Someone does b.", change: "map-ab", edges });
  const claim = await t.call("set_implementation_files", { node_id: "i-b", add: ["src/b.ts"] });
  check(
    "in a subfolder project the claim reply still marks an import the base commit has as recordable",
    claim.import_violations?.some((v) => v.file === "src/a.ts" && v.imports === "src/b.ts" && v.owner === "i-a" && v.recordable === true),
    JSON.stringify(claim.import_violations)
  );
  await t.close();
  rmTree(repo);
}

// With no base branch to compare with (on the base branch itself), a committed import between two mapped files is not accepted.
{
  const p = tmpProject("existing-head", {
    files: {
      "src/a/a.ts": "export const a = 1;\n",
      "src/b/b.ts": "export const b = 1;\n",
      "src/c/c.ts": 'import { b } from "../b/b.js";\nexport const c = b;\n',
    },
  });
  const t = await session(p);
  await t.call("setup_project");
  await t.call("get_project");
  await t.call("patch_project", { unmapped: "record" });
  commitAll(p, "adopt");
  await t.call("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does a, b and c." });
  await makeNode(t, { id: "f-core", type: "Foundation", title: "Core", description: "Shared substrate for a, b and c." });
  const edges = [
    { edge_type: "belongs_to", target_id: "c-x" },
    { edge_type: "depends_on", target_id: "f-core" },
  ];
  await makeNode(t, { id: "i-a", type: "Interaction", title: "Do a", description: "Someone does a.", change: "map", edges, files: ["src/a/a.ts"] });
  await makeNode(t, { id: "i-b", type: "Interaction", title: "Do b", description: "Someone does b.", change: "map", edges, files: ["src/b/b.ts"] });
  await t.call("update_node_status", { scope: "change", change: "map", new_status: "ship" });
  commitAll(p, "mapped a and b");

  writeFile(p, "src/a/a.ts", 'import { b } from "../b/b.js";\nexport const a = b;\n');
  commitAll(p, "a starts to import b");
  const r = await t.call("run_check");
  const line = r.failures.find((f) => f.startsWith("Blocked: Imports") && f.includes("src/a/a.ts"));
  check(
    "on the base branch itself, an import committed between two mapped files fails Imports and is not offered for recording",
    Boolean(line) && !line.includes(RECORD_VIOLATIONS),
    fails(r)
  );
  appendLine(p, VIOLATIONS, "src/a/a.ts -> src/b/b.ts");
  const listed = await t.call("run_check");
  const still = listed.failures.find((f) => f.startsWith("Blocked: Imports") && f.includes("src/a/a.ts"));
  check(
    "listed by hand it still fails, and the line says there is no base branch to compare with",
    Boolean(still) && still.includes("is listed as a known violation, but") && still.includes("no base branch to compare with"),
    fails(listed)
  );
  const rec = await t.call("set_implementation_files", { node_id: "i-a", known_violations: "record" });
  check(
    "recording refuses it with that reason and lists nothing",
    rec.known_violations?.recorded?.length === 0 &&
      rec.known_violations?.refused?.some((v) => v.file === "src/a/a.ts" && v.reason.includes("no base branch")) &&
      rec.known_violations?.total === 0,
    JSON.stringify(rec)
  );

  await makeNode(t, { id: "i-c", type: "Interaction", title: "Do c", description: "Someone does c.", change: "map-c", edges });
  const claim = await t.call("set_implementation_files", { node_id: "i-c", add: ["src/c/c.ts"] });
  check(
    "there too, an import of a file that the last commit still had unmapped can be recorded when the file is mapped",
    claim.import_violations?.some((v) => v.file === "src/c/c.ts" && v.imports === "src/b/b.ts" && v.recordable === true),
    JSON.stringify(claim.import_violations)
  );
  await t.close();
  rmTree(p);
}

// Day one on the base branch, before the graph is committed: mapping can still record what it finds.
{
  const p = tmpProject("existing-dayone", {
    files: { "src/a/a.ts": 'import { b } from "../b/b.js";\nexport const a = b;\n', "src/b/b.ts": "export const b = 1;\n" },
  });
  const t = await session(p);
  await t.call("setup_project");
  await t.call("get_project");
  await t.call("patch_project", { unmapped: "record" });
  await t.call("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does a and b." });
  await makeNode(t, { id: "f-core", type: "Foundation", title: "Core", description: "Shared substrate for a and b." });
  const edges = [
    { edge_type: "belongs_to", target_id: "c-x" },
    { edge_type: "depends_on", target_id: "f-core" },
  ];
  await makeNode(t, { id: "i-a", type: "Interaction", title: "Do a", description: "Someone does a.", change: "map", edges, files: ["src/a/a.ts"] });
  await makeNode(t, { id: "i-b", type: "Interaction", title: "Do b", description: "Someone does b.", change: "map", edges, files: ["src/b/b.ts"] });
  const rec = await t.call("set_implementation_files", { node_id: "i-a", known_violations: "record" });
  check(
    "with nothing of the graph committed yet, an import between two files that are being mapped is recorded",
    rec.known_violations?.recorded?.length === 1 && rec.known_violations?.refused?.length === 0,
    JSON.stringify(rec)
  );
  const shipped = await t.raw("update_node_status", { scope: "change", change: "map", new_status: "ship" });
  const c = await t.call("run_check");
  check(
    "the mapping ships and the check passes before the first commit of the graph",
    !shipped.error && c.ok === true && c.info.some((i) => /^violations: 1 known/.test(i)),
    JSON.stringify({ shipped: shipped.text.slice(0, 300), failures: c.failures })
  );
  const wide = await t.call("patch_project", { config: { sources: ["**"] }, unmapped: "record" });
  const after = await t.call("run_check");
  check(
    "a source universe wide enough to match the planning tree asks for no owner there and lists none of it",
    after.ok === true && wide.unmapped?.files > 0 && !lines(p, UNMAPPED).some((l) => l.startsWith("mindplan/")),
    JSON.stringify({ unmapped: lines(p, UNMAPPED), failures: after.failures })
  );
  await t.close();
  rmTree(p);
}

// A walk ships a newly mapped node together with the edge its shipped importer gains in the same change.
{
  const p = tmpProject("existing-edge", {
    files: { "src/a/a.ts": 'import { b } from "../b/b.js";\nexport const a = b;\n', "src/b/b.ts": "export const b = 1;\n" },
  });
  const t = await session(p);
  await t.call("setup_project");
  await t.call("get_project");
  await t.call("patch_project", { unmapped: "record" });
  commitAll(p, "adopt");
  await t.call("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does a." });
  await makeNode(t, { id: "f-core", type: "Foundation", title: "Core", description: "Shared substrate for a." });
  await makeNode(t, {
    id: "i-a",
    type: "Interaction",
    title: "Do a",
    description: "Someone does a.",
    edges: [
      { edge_type: "belongs_to", target_id: "c-x" },
      { edge_type: "depends_on", target_id: "f-core" },
    ],
    files: ["src/a/a.ts"],
  });
  await ship(t, "i-a");
  commitAll(p, "a mapped");
  git(p, "checkout", "-q", "-b", "map-b");
  await makeNode(t, { id: "f-b", type: "Foundation", title: "B", description: "Provides b to the behaviors that need it.", change: "map-b" });
  const claim = await t.call("set_implementation_files", { node_id: "f-b", add: ["src/b/b.ts"] });
  const row = (claim.import_violations ?? []).find((v) => v.file === "src/a/a.ts" && v.imports === "src/b/b.ts");
  check(
    "claiming a file a shipped node imports names the edge that node needs",
    row?.owner === "i-a" && row?.fix?.args?.source_id === "i-a" && row?.fix?.args?.target_id === "f-b" && row?.fix?.args?.edge_type === "depends_on",
    JSON.stringify(claim.import_violations)
  );
  await t.call("link_nodes", { source_id: "i-a", target_id: "f-b", edge_type: "depends_on", change: "map-b" });
  await t.call("record_decision", {
    node_id: "f-b",
    change: "map-b",
    decision: "b is shared substrate that a depends on.",
    alternatives: ["Keep b inside a's node (other behaviors will need b too)"],
    why: "b has no behavior of its own.",
  });
  const drySkip = await t.call("update_node_status", { scope: "change", change: "map-b", new_status: "ship", skip_blocked: true, dry_run: true });
  check(
    "with skip_blocked the same walk blocks no member: a ship is judged with the members that ship with it",
    Array.isArray(drySkip.blocked) && drySkip.blocked.length === 0 && ["f-b:", "i-a:"].every((id) => drySkip.plan?.some((l) => l.startsWith(id))),
    JSON.stringify(drySkip)
  );
  const dry = await t.call("update_node_status", { scope: "change", change: "map-b", new_status: "ship", dry_run: true });
  const shipped = await t.raw("update_node_status", { scope: "change", change: "map-b", new_status: "ship" });
  const c = await t.call("run_check");
  check(
    "the walk that ships the new node and the importer's edge together passes its dry run and its write, with nothing recorded",
    dry.blocked === null && !shipped.error && c.ok === true && !exists(p, VIOLATIONS) && lines(p, UNMAPPED).length === 0,
    JSON.stringify({ dry: dry.blocked, shipped: shipped.text.slice(0, 500), failures: c.failures })
  );
  await t.close();
  rmTree(p);
}

// An Assembler may import the nodes that depend on it: the fix for its import is an edge on the imported node.
{
  const p = tmpProject("existing-shell", {
    files: { "src/shell/main.ts": 'import { x } from "../feat/x.js";\nexport const main = x;\n', "src/feat/x.ts": "export const x = 1;\n" },
  });
  const t = await session(p);
  await t.call("setup_project");
  await t.call("get_project");
  await t.call("patch_project", { unmapped: "record" });
  commitAll(p, "adopt");
  await t.call("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does x." });
  await makeNode(t, { id: "f-core", type: "Foundation", title: "Core", description: "Shared substrate for x." });
  await makeNode(t, { id: "f-shell", type: "Foundation", role: "assembler", title: "Shell", description: "Composes the app into something that runs.", files: ["src/shell/main.ts"] });
  await ship(t, "f-shell");
  await makeNode(t, {
    id: "i-x",
    type: "Interaction",
    title: "Do x",
    description: "Someone does x.",
    change: "map-x",
    edges: [
      { edge_type: "belongs_to", target_id: "c-x" },
      { edge_type: "depends_on", target_id: "f-core" },
    ],
  });
  const claim = await t.call("set_implementation_files", { node_id: "i-x", add: ["src/feat/x.ts"] });
  const row = (claim.import_violations ?? []).find((v) => v.file === "src/shell/main.ts" && v.imports === "src/feat/x.ts");
  check(
    "the import out of an Assembler's file names the edge on the imported node that makes it legal",
    Boolean(row) &&
      row.owner === "f-shell" &&
      row.fix?.args?.source_id === "i-x" &&
      row.fix?.args?.target_id === "f-shell" &&
      row.fix?.args?.edge_type === "depends_on" &&
      row.not_allowed === undefined,
    JSON.stringify(claim.import_violations)
  );
  await t.call("link_nodes", { source_id: "i-x", target_id: "f-shell", edge_type: "depends_on" });
  const shipped = await t.raw("update_node_status", { scope: "change", change: "map-x", new_status: "ship" });
  check("with that edge the node ships and nothing has to be recorded", !shipped.error && !exists(p, VIOLATIONS), shipped.text);
  await t.close();
  rmTree(p);
}

// The ship gate judges an importer as the check does: a revision of it that is being built and makes the import legal clears it.
{
  const p = tmpProject("existing-views", { files: { "src/o/o.ts": "export const o = 1;\n" } });
  const t = await session(p);
  await t.call("setup_project");
  await t.call("get_project");
  await t.call("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does o." });
  await makeNode(t, { id: "f-base", type: "Foundation", title: "Base", description: "Shared substrate for o." });
  await makeNode(t, {
    id: "i-o",
    type: "Interaction",
    title: "Do o",
    description: "Someone does o.",
    edges: [
      { edge_type: "belongs_to", target_id: "c-x" },
      { edge_type: "depends_on", target_id: "f-base" },
    ],
    files: ["src/o/o.ts"],
  });
  await ship(t, "i-o");
  commitAll(p, "o shipped");
  git(p, "checkout", "-q", "-b", "feature");
  await makeNode(t, { id: "f-n", type: "Foundation", title: "N", description: "Provides n to the behaviors that need it.", change: "cn", files: ["src/n/n.ts"] });
  await t.call("update_node_status", { node_id: "f-n", new_status: "ready" });
  await t.call("update_node_status", { node_id: "f-n", new_status: "in-progress" });
  writeFile(p, "src/n/n.ts", "export const n = 1;\n");
  await reopen(t, "i-o", "cx", "o starts to use n.");
  await t.call("link_nodes", { source_id: "i-o", target_id: "f-n", edge_type: "depends_on", change: "cx" });
  await t.call("update_node_status", { node_id: "i-o", change: "cx", new_status: "ready" });
  await t.call("update_node_status", { node_id: "i-o", change: "cx", new_status: "in-progress" });
  writeFile(p, "src/o/o.ts", 'import { n } from "../n/n.js";\nexport const o = n;\n');
  const before = await t.call("run_check");
  check(
    "an import that a revision being built makes legal is no Imports failure",
    !before.failures.some((f) => f.startsWith("Blocked: Imports")),
    fails(before)
  );
  const shippedN = await t.raw("update_node_status", { node_id: "f-n", new_status: "ship" });
  check("shipping the imported node, which belongs to another change, is not Blocked by that import", !shippedN.error, shippedN.text);
  await t.close();
  rmTree(p);
}

// Closing a known violation: the file two behaviors share moves, in one change, from the node that
// owned it to a new Foundation both depend on. The walk moves the new node before the node whose
// revision releases the file.
for (const mode of [
  "one walk to ship",
  "a walk to in-progress, then a walk to ship",
  "one walk to ship with skip_blocked",
  "one walk to ship with skip_blocked and a member that stays blocked",
]) {
  // In the last mode a further member cannot ship (it imports another behavior's file), and while it
  // is tried it also stands in the way of the node that releases the shared file.
  const stuck = mode.endsWith("stays blocked") ? ["i-x"] : [];
  const p = tmpProject("existing-close", {
    files: {
      "src/a/a.ts": 'import { util } from "./util.js";\nexport const a = util;\n',
      "src/a/util.ts": "export const util = 1;\n",
      "src/b/b.ts": 'import { util } from "../a/util.js";\nexport const b = util;\n',
      "src/x/x.ts": 'import { a } from "../a/a.js";\nexport const x = a;\n',
    },
  });
  const t = await session(p);
  await t.call("setup_project");
  await t.call("get_project");
  await t.call("patch_project", { unmapped: "record" });
  commitAll(p, "adopt");
  git(p, "checkout", "-q", "-b", "map");
  await t.call("create_node", { id: "c-x", type: "Capability", title: "X", description: "Someone does a and b." });
  await makeNode(t, { id: "f-core", type: "Foundation", title: "Core", description: "Shared substrate for a and b." });
  const edges = [
    { edge_type: "belongs_to", target_id: "c-x" },
    { edge_type: "depends_on", target_id: "f-core" },
  ];
  await makeNode(t, { id: "i-b", type: "Interaction", title: "Do b", description: "Someone does b.", edges, files: ["src/b/b.ts"] });
  await ship(t, "i-b");
  await makeNode(t, { id: "i-a", type: "Interaction", title: "Do a", description: "Someone does a.", edges, files: ["src/a/a.ts", "src/a/util.ts"] });
  await t.call("set_implementation_files", { node_id: "i-a", known_violations: "record" });
  await ship(t, "i-a");
  commitAll(p, "mapped");
  const listed = JSON.stringify(lines(p, VIOLATIONS));

  git(p, "checkout", "-q", "-b", "share-util");
  await makeNode(t, { id: "f-util", type: "Foundation", title: "Util", description: "Provides util to the behaviors that need it.", change: "share-util" });
  await reopen(t, "i-a", "share-util", "util moves to a node of its own.");
  await t.call("set_implementation_files", { node_id: "i-a", remove: ["src/a/util.ts"], change: "share-util" });
  await t.call("set_implementation_files", { node_id: "f-util", add: ["src/a/util.ts"] });
  for (const id of ["i-a", "i-b"]) await t.call("link_nodes", { source_id: id, target_id: "f-util", edge_type: "depends_on", change: "share-util" });
  await t.call("record_decision", {
    node_id: "f-util",
    change: "share-util",
    decision: "util is shared substrate that a and b depend on.",
    alternatives: ["Keep util in a's node (b would keep importing another behavior's file)"],
    why: "util has no behavior of its own.",
  });

  if (stuck.length) await makeNode(t, { id: "i-x", type: "Interaction", title: "Do x", description: "Someone does x.", change: "share-util", edges, files: ["src/x/x.ts"] });

  const walk = { scope: "change", change: "share-util", ...(mode.includes("skip_blocked") ? { skip_blocked: true } : {}) };
  // A whole walk's dry run answers `blocked: null`; one that skips what is blocked lists the blocked members.
  const blockedIds = (r) => JSON.stringify((r?.blocked ?? []).map((b) => b.node_id));
  const clear = (d) => d.blocked === null || (Array.isArray(d.blocked) && blockedIds(d) === JSON.stringify(stuck) && d.plan.length > 0);
  if (mode.startsWith("a walk to in-progress")) {
    const dryStart = await t.call("update_node_status", { ...walk, new_status: "in-progress", dry_run: true });
    const started = await t.raw("update_node_status", { ...walk, new_status: "in-progress" });
    check(
      `moving a shared file to a new Foundation (${mode}): the walk to in-progress passes its dry run and its write`,
      clear(dryStart) && !started.error,
      JSON.stringify({ dry: dryStart.blocked, started: started.text.slice(0, 600) })
    );
  }
  const dry = await t.call("update_node_status", { ...walk, new_status: "ship", dry_run: true });
  const shipped = await t.raw("update_node_status", { ...walk, new_status: "ship" });
  check(
    `moving a shared file to a new Foundation (${mode}): the walk to ship passes its dry run and its write`,
    clear(dry) && !shipped.error && blockedIds(shipped.json) === JSON.stringify(stuck),
    JSON.stringify({ dry: dry.blocked, shipped: shipped.text.slice(0, 600) })
  );
  check(
    `moving a shared file to a new Foundation (${mode}): the Foundation owns the file and the node that released it does not`,
    readFile(p, nodePath("Foundation", "f-util")).includes("src/a/util.ts") && !readFile(p, nodePath("Interaction", "i-a")).includes("src/a/util.ts"),
    readFile(p, nodePath("Interaction", "i-a")).slice(0, 600)
  );
  const after = await t.call("run_check");
  check(
    `moving a shared file to a new Foundation (${mode}): the check passes and says the listed import no longer breaks a rule`,
    listed === JSON.stringify(["src/b/b.ts -> src/a/util.ts"]) &&
      after.ok === true &&
      after.warnings.some((w) => w.startsWith("violations: 1 listed import(s) no longer break a rule") && w.includes('node_id: "i-b"')),
    JSON.stringify({ listed, failures: after.failures, warnings: after.warnings })
  );
  const dropped = await t.call("set_implementation_files", { node_id: "i-b", known_violations: "record" });
  const end = await t.call("run_check");
  check(
    `moving a shared file to a new Foundation (${mode}): recording again drops the entry, and the check counts no known violation`,
    dropped.known_violations?.total === 0 && lines(p, VIOLATIONS).length === 0 && end.ok === true && !end.info.some((i) => i.startsWith("violations:")),
    JSON.stringify({ dropped: dropped.known_violations, info: end.info, failures: end.failures })
  );
  await t.close();
  rmTree(p);
}

// Before the first commit: the check answers, and only the working tree counts as changed.
{
  const p = tmpProject("existing-unborn", { git: false, files: { "src/a.ts": 'import { b } from "./b.js";\nexport const a = b;\n', "src/b.ts": "export const b = 1;\n" } });
  git(p, "init", "-q", "-b", "main");
  const t = await session(p);
  await t.call("setup_project");
  await t.call("get_project");
  const before = await t.call("run_check");
  check(
    "in a repository with no commit yet the check reports the uncovered files and no git error",
    before.ok === false && coverage(before).length === 2 && before.failures.length === 2,
    fails(before)
  );
  await t.call("patch_project", { unmapped: "record" });
  const after = await t.call("run_check");
  check(
    "there, recording makes the check pass, with the count and a line saying nothing was measured against a base commit",
    after.ok === true && unmappedCount(after) === "2/2" && after.info.some((i) => i.includes("not measured against a base commit")),
    JSON.stringify(after)
  );
  await t.close();
  rmTree(p);
}

// --- 10. the rules and the skill are served ---
{
  const topic = await s.call("get_spec", { topic: "existing-code" });
  check(
    "get_spec serves the section on unmapped files and known violations under the existing-code topic",
    typeof topic.text === "string" && topic.text.includes("Unmapped files and known violations"),
    JSON.stringify(topic).slice(0, 300)
  );
  const index = await s.call("get_spec");
  check("get_spec lists the map-existing-code skill", (index.skills ?? []).some((k) => k.name === "map-existing-code"), JSON.stringify(index.skills));
}

await s.close();
rmTree(root);
done("existing-code.test.mjs");
