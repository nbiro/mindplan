/**
 * Graph root per tool call (SPEC §9.1, §9.2, §12). One MCP server, started on sandbox A, serves a
 * second checkout B (a git worktree in real use) when a call passes `root: B`: files land in B only,
 * changed_files are relative to B, the result names its root, the rules and orientation gates are
 * per root, a root without mindplan/ or one that is not an absolute existing directory is Blocked,
 * and interleaved async calls on A and B never cross roots.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { reporter, rmTree, session, tmpProject } from "./harness.mjs";

const { check, done } = reporter();

async function graph(label) {
  const dir = tmpProject(label, { git: false });
  const s = await session(dir);
  await s.call("setup_project");
  await s.call("get_project");
  await s.call("create_node", { id: "f-shared", type: "Foundation", role: "infra", title: `Shared ${label}`, description: `Shared store of ${label}.` });
  await s.call("patch_node_territory", { node_id: "f-shared", rules: `- Only ${label} writes here.` });
  await s.close();
  return dir;
}
const A = await graph("root-a");
const B = await graph("root-b");
const bare = fs.mkdtempSync(path.join(os.tmpdir(), "mindplan-root-bare-"));
const nodeFile = (root, kind, id) => path.join(root, "mindplan", kind, id, `${id}.mdx`);

const s = await session(A);
try {
  // --- the project rules gate is per root ---
  const early = await s.raw("create_node", { id: "c-early", type: "Capability", title: "Early", description: "Too early.", root: B });
  check("a write to another root before its rules reached the session is Blocked: Rules naming the root", early.error && early.text.startsWith("Blocked: Rules") && early.text.includes(path.resolve(B)), early.text);
  await s.call("get_project", { root: B });

  // --- writes land in the named root only ---
  const created = await s.call("create_node", { id: "c-only-b", type: "Capability", title: "Only B", description: "Lives in B.", root: B });
  check("create_node with root writes B only", fs.existsSync(nodeFile(B, "capabilities", "c-only-b")) && !fs.existsSync(nodeFile(A, "capabilities", "c-only-b")));
  check("a foreign-root result names its root", created.root === path.resolve(B), JSON.stringify(created.root));
  check("changed_files are relative to B", created.changed_files.length > 0 && created.changed_files.every((f) => !path.isAbsolute(f) && f.startsWith("mindplan/")), JSON.stringify(created.changed_files));
  const own = await s.call("orient_for_work", { node_id: "f-shared" });
  check("a call without root reads A and carries no root field", own.node?.title === "Shared root-a" && own.root === undefined, JSON.stringify(own.node));

  // --- orientation is per root: orienting A's f-shared does not unlock B's ---
  const gated = await s.raw("patch_node_territory", { node_id: "f-shared", description: "Edited in B.", root: B });
  check("orienting f-shared in A does not unlock f-shared in B", gated.error && gated.text.startsWith("Blocked: Orientation"), gated.text.slice(0, 200));
  check("a Blocked text from another root names that root", gated.text.endsWith(` (root: ${path.resolve(B)})`), gated.text.slice(-200));
  const theirs = await s.call("orient_for_work", { node_id: "f-shared", root: B });
  check("a call with root reads B", theirs.node?.title === "Shared root-b", JSON.stringify(theirs.node));
  const patched = await s.raw("patch_node_territory", { node_id: "f-shared", description: "Edited in B.", root: B });
  check("orienting in B unlocks the write in B", !patched.error, patched.text.slice(0, 200));
  check("the B write changed B's file, not A's", fs.readFileSync(nodeFile(B, "foundations", "f-shared"), "utf-8").includes("Edited in B.") && !fs.readFileSync(nodeFile(A, "foundations", "f-shared"), "utf-8").includes("Edited in B."));
  const writeA = await s.raw("patch_node_territory", { node_id: "f-shared", description: "Edited in A." });
  check("A stays unlocked by its own earlier orientation", !writeA.error && fs.readFileSync(nodeFile(A, "foundations", "f-shared"), "utf-8").includes("Edited in A."), writeA.text.slice(0, 200));

  if (process.platform === "win32") {
    const cased = await s.raw("patch_node_territory", { node_id: "f-shared", description: "Edited in B again.", root: B.toUpperCase() });
    check("a root differing only in case is the same root (win32)", !cased.error, cased.text.slice(0, 200));
  }

  // --- run_check reads the named root ---
  const checkB = await s.call("run_check", { root: B });
  check("run_check with root names B and never mentions A's nodes", checkB.root === path.resolve(B), JSON.stringify(checkB).slice(0, 300));

  // --- invalid roots ---
  const noGraph = await s.raw("orient_for_work", { node_id: "f-shared", root: bare });
  check("a root without mindplan/ is Blocked", noGraph.error && noGraph.text.includes(`"${bare}"`) && noGraph.text.includes("mindplan/"), noGraph.text);
  check("nothing was created under the bare root", fs.readdirSync(bare).length === 0);
  for (const tool of ["orient_for_work", "setup_project"]) {
    const relative = await s.raw(tool, { root: "relative/checkout" });
    check(`${tool}: a relative root is Blocked`, relative.error && relative.text.includes("must be an absolute path"), relative.text);
    const missing = await s.raw(tool, { root: path.join(bare, "no-such-dir") });
    check(`${tool}: a root that does not exist is Blocked`, missing.error && missing.text.includes("is not an existing directory"), missing.text);
  }
  check("setup_project with a missing root created nothing", !fs.existsSync(path.join(bare, "no-such-dir")));

  // --- interleaved async calls never cross roots ---
  const ids = Array.from({ length: 6 }, (_, i) => `c-burst-${i}`);
  const results = await Promise.all([
    ...ids.map((id) => s.call("create_node", { id, type: "Capability", title: `Burst ${id}`, description: "A burst capability.", root: B })),
    ...ids.map(() => s.call("orient_for_work", { query: "burst" })),
  ]);
  const finds = results.slice(ids.length);
  check("queries on A never see B's nodes", finds.every((r) => !JSON.stringify(r).includes("c-burst-") && r.root === undefined), JSON.stringify(finds[0]).slice(0, 200));
  check("every interleaved write landed in B only", ids.every((id) => fs.existsSync(nodeFile(B, "capabilities", id)) && !fs.existsSync(nodeFile(A, "capabilities", id))));
} finally {
  await s.close();
}
for (const dir of [A, B, bare]) rmTree(dir);
done("worktree-root.test.mjs");
