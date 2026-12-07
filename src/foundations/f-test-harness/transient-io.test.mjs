/**
 * Transient file-lock coverage (npm test): the territory store's node-file I/O waits out a lock
 * another process holds for a moment (EBUSY / EPERM / EACCES / UNKNOWN on Windows) and throws any
 * other error at once; and after open_next, a revision write and record_decision sent together, over
 * and over, always succeed with both on the revision.
 */
import * as fs from "fs";
import * as path from "path";
import { isTransientFsError, withTransientRetry } from "../../../dist/foundations/f-source-index/io.js";
import { makeNode, reopen, rmTree, session, ship, tmpProject } from "./harness.mjs";


let failures = 0;
function check(label, condition, detail = "") {
  if (condition) console.log(`ok   ${label}`);
  else {
    failures++;
    console.log(`FAIL ${label}${detail ? `: ${detail}` : ""}`);
  }
}

const fsError = (code) => Object.assign(new Error(`${code}: open 'x.next.mdx'`), { code });

// --- the retry wrapper ---
for (const code of ["EBUSY", "EPERM", "EACCES", "UNKNOWN"]) {
  let calls = 0;
  const value = withTransientRetry(() => {
    if (++calls < 3) throw fsError(code);
    return "read";
  }, [1, 1, 1], "win32");
  check(`${code} is retried on Windows until the file opens`, value === "read" && calls === 3, `calls=${calls}`);
}
{
  let calls = 0;
  let thrown;
  try {
    withTransientRetry(() => {
      calls++;
      throw fsError("ENOENT");
    }, [1, 1, 1]);
  } catch (err) {
    thrown = err;
  }
  check("any other error is thrown at once", thrown?.code === "ENOENT" && calls === 1, `calls=${calls}`);
}
{
  let calls = 0;
  let thrown;
  try {
    withTransientRetry(() => {
      calls++;
      throw fsError("EBUSY");
    }, [1, 1]);
  } catch (err) {
    thrown = err;
  }
  check("a lock that outlasts the back-off throws its last error", thrown?.code === "EBUSY" && calls === 3, `calls=${calls}`);
}
for (const code of ["EPERM", "EACCES"]) {
  let calls = 0;
  try {
    withTransientRetry(() => {
      calls++;
      throw fsError(code);
    }, [1, 1, 1], "linux");
  } catch {}
  check(`${code} is a real permission error outside Windows and is not retried`, calls === 1, `calls=${calls}`);
}
for (const code of ["EBUSY", "UNKNOWN"]) {
  check(`${code} is transient outside Windows too`, isTransientFsError(fsError(code), "linux"));
}
check("an error without a code is not transient", !isTransientFsError(new Error("x")) && !isTransientFsError(null));

// --- a revision write and a decision sent together, over and over ---
const root = tmpProject("transient-io", { git: false, files: { "src/f-store/index.ts": "export const store = 1;\n" } });
const s = await session(root);
await s.call("setup_project");
await s.call("get_project");
await makeNode(s, { id: "f-store", type: "Foundation", title: "Store", description: "Keeps records for others.", files: ["src/f-store/"], tests: ["src/f-store/"] });
await ship(s, "f-store");
const revisionDir = path.join(root, "mindplan", "foundations", "f-store", "revisions", "rev-f-store");
const revisionDecisions = () => {
  const dir = path.join(revisionDir, "decisions");
  return fs.existsSync(dir) ? fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), "utf-8")).join(" ") : "";
};

const ROUNDS = 15;
const failed = [];
for (let round = 0; round < ROUNDS; round++) {
  await reopen(s, "f-store", "rev-f-store", `Round ${round} changes the store.`);
  const results = await Promise.all([
    s.raw("patch_node_territory", { node_id: "f-store", change: "rev-f-store", replace: { find: "One place for the shared data.", with: `Round ${round}.` } }),
    s.raw("record_decision", { node_id: "f-store", change: "rev-f-store", decision: `Round ${round} keeps one store.`, alternatives: ["Two stores"], why: "One writer per file." }),
  ]);
  const errors = results.filter((r) => r.error).map((r) => r.text);
  const onRevision =
    fs.readFileSync(path.join(revisionDir, "f-store.mdx"), "utf-8").includes(`Round ${round}.`) && revisionDecisions().includes(`Round ${round} keeps one store.`);
  if (errors.length || !onRevision) failed.push({ round, errors, onRevision });
  await s.call("update_node_status", { node_id: "f-store", change: "rev-f-store", new_status: "discard" });
}
check(
  `open_next, then a revision write and record_decision together, succeeds ${ROUNDS} times out of ${ROUNDS}`,
  failed.length === 0,
  JSON.stringify(failed.slice(0, 3))
);

await s.close();
rmTree(root);
if (failures > 0) {
  console.log(`\n${failures} transient-io check(s) failed.`);
  process.exit(1);
}
console.log("\nAll transient-io checks passed.");
