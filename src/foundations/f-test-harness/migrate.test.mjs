/**
 * The level-5 migration (SPEC §1.3): setup_project on a hand-built level-4 graph moves in-review
 * nodes and revisions to in-progress (Bugs to fixing), turns planned edges into draft revisions of
 * their change, drops conflicts for live_changed on a draft revision, removes the legacy live
 * fields, renames the Behavior and Contract headings, removes the default checklist items and kind
 * tags, deletes empty attachments and confirmed.json, drops the retired config blocks, lists
 * leftovers (attachment folders with files, non-command rule checks), and stamps level 5; a second
 * run changes nothing.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { exists, readFile, reporter, rmTree, session, tmpProject, writeFile } from "./harness.mjs";

const { check, done } = reporter();
const T = "2026-01-01T00:00:00.000Z";

function live(fields, body) {
  return `---\n${fields.join("\n")}\n---\n\n${body}`;
}

const root = tmpProject("migrate", { git: false });
writeFile(root, "mindplan/version.json", JSON.stringify({ package: "0.27.0", graph: 1, migrations: 4 }) + "\n");
writeFile(
  root,
  "mindplan/config.json",
  JSON.stringify(
    {
      sources: ["src/**"],
      exclude: [],
      hotspots: { threshold: 3 },
      fan_out: { max: 8 },
      fan_in: { max: 8 },
      search: { mode: "keyword" },
      replies: { budget: 4000 },
      tests: { command: "npm test" },
      shape: { body_budget: 7000 },
    },
    null,
    2
  ) + "\n"
);
writeFile(root, "mindplan/.gitignore", "map.md\n");
writeFile(
  root,
  "mindplan/project.md",
  "# Project\n\n## Description\n\nA restaurant app.\n\n## Rules\n\n- Keep the docs current.\n  check: {\"grep\": \"TODO\", \"in\": \"src/**\"}\n- Tests pass.\n  check: {\"command\": \"node -e 0\"}\n"
);
writeFile(root, "src/db/db.ts", "export const db = 1;\n");
writeFile(root, "src/pay/pay.ts", "export const pay = 1;\n");
writeFile(root, "src/web/web.ts", "export const web = 1;\n");

// c-ordering: a Capability.
writeFile(
  root,
  "mindplan/capabilities/c-ordering/c-ordering.mdx",
  live(["id: c-ordering", "type: Capability", 'title: "Ordering"', 'description: "Diners order."', "state: stable", `created_at: ${T}`, `updated_at: ${T}`], "# Ordering\n\n## Overview\n\nDiners order.\n")
);

// f-db: shipped Foundation with every legacy field, an old heading, an empty attachments section and folder, confirmed.json.
writeFile(
  root,
  "mindplan/foundations/f-db/f-db.mdx",
  live(
    [
      "id: f-db",
      "type: Foundation",
      'title: "Database"',
      'description: "Stores orders for the behaviors that need them."',
      "state: stable",
      "role: infra",
      `created_at: ${T}`,
      `updated_at: ${T}`,
      `shipped_at: ${T}`,
      "revisions: 1",
      "churn: 3",
      "churn_behavior: 2",
      "churn_wiring: 1",
      `churn_at: ${T}`,
      `split_at: ${T}`,
      "split_into:",
      "  - f-db-a",
      "added_claims:",
      "  - src/db/db.ts",
      "implements:",
      "  - src/db/",
    ],
    "# Database\n\nStores orders.\n\n## Purpose\n\nOne place for orders.\n\n## Shared Substrate Spec\n\nDependents read and write orders.\n\n## Acceptance Criteria\n\n- An order written is read back unchanged.\n\n## Attachments\n\n_None yet._\n"
  )
);
writeFile(root, "mindplan/foundations/f-db/attachments/.gitkeep", "");
writeFile(root, "mindplan/foundations/f-db/confirmed.json", JSON.stringify({ "some-change": "note" }) + "\n");
// Its revision: in-review with a conflict, a reason, default checklist items, a kind tag, the old heading.
writeFile(
  root,
  "mindplan/foundations/f-db/revisions/tips/f-db.mdx",
  live(
    [
      "id: f-db",
      "type: Foundation",
      "change: tips",
      "state: in-review",
      `opened_at: ${T}`,
      `updated_at: ${T}`,
      "reason: behavior",
      'title: "Database"',
      'description: "Stores orders and tips."',
      "role: infra",
      "conflicts:",
      "  - section:## Purpose",
      "split_into:",
      "  - f-db-b",
    ],
    "# Database\n\nStores orders and tips.\n\n## Purpose\n\nOne place for orders and tips.\n\n## Shared Substrate Spec\n\nDependents read and write orders and tips.\n\n## Acceptance Criteria\n\n- A tip written is read back.\n\n## Atomic Ops\n\n- [x] Write the spec {#spec build}\n- [ ] Implement {#impl build}\n- [ ] Verify {#verify review}\n- [ ] Migrate old tips {#old-tips deploy}\n"
  )
);

// f-pay: a draft Foundation that a planned edge points at.
writeFile(
  root,
  "mindplan/foundations/f-pay/f-pay.mdx",
  live(
    ["id: f-pay", "type: Foundation", 'title: "Payments"', 'description: "Charges a card."', "state: draft", "role: adapter", `created_at: ${T}`, `updated_at: ${T}`],
    "# Payments\n\nCharges a card.\n\n## Purpose\n\nCharge cards.\n\n## Shared Substrate Spec\n\nDependents charge a card.\n\n## Acceptance Criteria\n\n- A charge succeeds.\n\n## Atomic Ops\n\n- [ ] Write the spec {#spec build}\n- [ ] Implement {#impl build}\n- [ ] Verify {#verify review}\n"
  )
);

// i-split: shipped Interaction with the old heading and a planned edge to f-pay.
writeFile(
  root,
  "mindplan/interactions/i-split/i-split.mdx",
  live(
    [
      "id: i-split",
      "type: Interaction",
      'title: "Split the check"',
      'description: "A diner splits the bill and pays their own share."',
      "state: stable",
      `created_at: ${T}`,
      `updated_at: ${T}`,
      `shipped_at: ${T}`,
      "belongs_to:",
      "  - c-ordering",
      "depends_on:",
      "  - f-db",
      "planned:",
      "  - pay depends_on f-pay",
      "implements:",
      "  - src/pay/pay.ts",
    ],
    "# Split the check\n\nA diner splits the bill.\n\n## Purpose\n\nPay without waiting.\n\n## Actor & Trigger\n\nA diner chooses to split.\n\n## Inputs & Outputs\n\nIn: an order.\n\n## PRD / Execution Logic\n\nThe diner picks even or by item.\n\n## Acceptance Criteria\n\n- Each payer pays only their share.\n"
  )
);
// A revision of i-split in progress whose base hashes live exactly as level 4 wrote it (with the old heading).
{
  // Hash live the way the loader reads it, in this process, before the server sees the graph.
  process.env.MINDPLAN_ROOT = root;
  process.env.MINDPLAN_GRAPH_CACHE = "off";
  const dist = (p) => new URL(`../../../dist/foundations/${p}`, import.meta.url).href;
  const { loadGraph } = await import(dist("f-territory-store/store.js"));
  const { liveSideOf } = await import(dist("f-territory-store/revisions.js"));
  const { sectionHashes, scalarHashes } = await import(dist("f-revision-model/rebase.js"));
  const side = liveSideOf(loadGraph().nodes.find((n) => n.id === "i-split"));
  const liveText = readFile(root, "mindplan/interactions/i-split/i-split.mdx");
  const body = liveText.slice(liveText.indexOf("\n---\n") + 5);
  const base = [
    ...Object.entries(scalarHashes(side.scalars)).map(([k, v]) => `  - ${k}=${v}`),
    ...Object.entries(sectionHashes(side.body)).map(([k, v]) => `  - ${JSON.stringify(`section:${k}=${v}`)}`),
  ];
  writeFile(
    root,
    "mindplan/interactions/i-split/revisions/even/i-split.mdx",
    live(
      ["id: i-split", "type: Interaction", "change: even", "state: in-progress", `opened_at: ${T}`, `updated_at: ${T}`, 'why: "Even split rounds up."', 'title: "Split the check"', 'description: "A diner splits the bill and pays their own share."', "base:", ...base],
      body.replace("The diner picks even or by item.", "The diner picks even (rounded up) or by item.")
    )
  );
}
// i-tip: an Interaction in review, never shipped, with an Execution Logic heading.
writeFile(
  root,
  "mindplan/interactions/i-tip/i-tip.mdx",
  live(
    ["id: i-tip", "type: Interaction", 'title: "Leave a tip"', 'description: "A diner adds a tip."', "state: in-review", `created_at: ${T}`, `updated_at: ${T}`, 'change: "tips"', "belongs_to:", "  - c-ordering", "depends_on:", "  - f-db"],
    "# Leave a tip\n\nA diner adds a tip.\n\n## Purpose\n\nTip staff.\n\n## Actor & Trigger\n\nA diner pays.\n\n## Execution Logic\n\nThe diner picks an amount.\n\n## Acceptance Criteria\n\n- The tip is charged.\n\n## Atomic Ops\n\n- [x] Write the spec {#spec build}\n- [x] Implement {#impl build}\n- [x] Verify {#verify review}\n"
  )
);
// if-web: shipped Interface with an in-review revision (no conflict) and an attachments folder with a real file.
writeFile(
  root,
  "mindplan/interfaces/if-web/if-web.mdx",
  live(
    ["id: if-web", "type: Interface", 'title: "Diner app"', 'description: "The diner phone app."', "state: stable", `created_at: ${T}`, `updated_at: ${T}`, `shipped_at: ${T}`, "exposes:", "  - i-split", "implements:", "  - src/web/web.ts"],
    "# Diner app\n\nThe diner phone app.\n\n## Purpose\n\nEntry for diners.\n\n## Kind\n\nA phone app.\n\n## Spec\n\nRoutes to split.\n\n## Acceptance Criteria\n\n- Split is reachable.\n\n## Attachments\n\n- [flow](attachments/flow.png)\n"
  )
);
writeFile(root, "mindplan/interfaces/if-web/attachments/flow.png", "png");
writeFile(
  root,
  "mindplan/interfaces/if-web/revisions/menu/if-web.mdx",
  live(
    ["id: if-web", "type: Interface", "change: menu", "state: in-review", `opened_at: ${T}`, `updated_at: ${T}`, 'title: "Diner app"', 'description: "The diner phone app with a menu."'],
    "# Diner app\n\nThe diner phone app.\n\n## Purpose\n\nEntry for diners.\n\n## Kind\n\nA phone app.\n\n## Spec\n\nRoutes to split and the menu.\n\n## Acceptance Criteria\n\n- Split is reachable.\n"
  )
);
// bug-race: a Bug in review.
writeFile(
  root,
  "mindplan/bugs/bug-race/bug-race.mdx",
  live(
    ["id: bug-race", "type: Bug", 'title: "Race on split"', 'description: "Two payers pay the same share."', "state: in-review", `created_at: ${T}`, `updated_at: ${T}`, "affects:", "  - i-split"],
    "# Race on split\n\n## Summary\n\nTwo payers.\n\n## Repro Steps\n\n1. Pay twice.\n\n## Expected / Actual\n\nOnce / twice.\n\n## Fix Checklist\n\n- [ ] Root cause identified {#spec build}\n"
  )
);

const s = await session(root);
const gated = await s.raw("orient_for_work");
check("a level-4 graph is Blocked: Version naming setup_project", gated.error && gated.text.startsWith("Blocked: Version") && gated.text.includes("setup_project"), gated.text);
const up = await s.raw("setup_project");
check("setup_project migrates a level-4 graph", !up.error && up.json?.created === false && up.json?.migrated?.from_level === 4 && up.json?.migrated?.to_level === 5, up.text.slice(0, 600));
const m = up.json?.migrated ?? {};
const stamp = JSON.parse(readFile(root, "mindplan/version.json"));
check("the stamp is at level 5", stamp.migrations === 5 && stamp.graph === 1, JSON.stringify(stamp));

const fdb = readFile(root, "mindplan/foundations/f-db/f-db.mdx");
check(
  "legacy live fields are removed",
  !/^(revisions|churn|churn_behavior|churn_wiring|churn_at|split_at|split_into|added_claims):/m.test(fdb) && /^implements:/m.test(fdb),
  fdb.slice(0, 600)
);
check("## Shared Substrate Spec is renamed ## Contract, text kept", fdb.includes("## Contract\n\nDependents read and write orders.") && !fdb.includes("Shared Substrate Spec"), fdb);
check("an ## Attachments section with no link is removed", !fdb.includes("## Attachments"), fdb);
check("an attachments folder holding only .gitkeep is deleted", !exists(root, "mindplan/foundations/f-db/attachments"));
check("confirmed.json is deleted", !exists(root, "mindplan/foundations/f-db/confirmed.json"));
check("the change log starts empty", !exists(root, "mindplan/foundations/f-db/log"));

const split = readFile(root, "mindplan/interactions/i-split/i-split.mdx");
check("## PRD / Execution Logic is renamed ## Behavior, text kept", split.includes("## Behavior\n\nThe diner picks even or by item.") && !split.includes("PRD"), split);
check("the planned field is removed from live", !/^planned:/m.test(split), split.slice(0, 500));
const payRev = "mindplan/interactions/i-split/revisions/pay/i-split.mdx";
const payText = exists(root, payRev) ? readFile(root, payRev) : "";
check(
  "a planned edge becomes an add delta on a draft revision of its change",
  /^state: draft$/m.test(payText) && /^depends_on_add:\n {2}- f-pay$/m.test(payText) && !/^why:/m.test(payText),
  payText.slice(0, 600)
);
check(
  "each migration step is reported as a count with its first ids, and empty steps are left out",
  Object.values(m.migrations ?? {}).every((v) => v === true || (typeof v?.count === "number" && v.count > 0 && Array.isArray(v.first) && v.first.length <= Math.min(v.count, 10))),
  JSON.stringify(m.migrations).slice(0, 600)
);
check("the converted edge is reported",JSON.stringify(m.migrations?.plannedEdgesConverted ?? m.plannedEdgesConverted ?? m).includes("f-pay"), JSON.stringify(m).slice(0, 400));

const tip = readFile(root, "mindplan/interactions/i-tip/i-tip.mdx");
check("an in-review node moves to in-progress", /^state: in-progress$/m.test(tip), tip.slice(0, 300));
check("## Execution Logic is renamed ## Behavior", tip.includes("## Behavior\n\nThe diner picks an amount."), tip);
check("default checklist items are removed with the section they leave empty", !tip.includes("{#spec") && !tip.includes("## Atomic Ops"), tip);

const bug = readFile(root, "mindplan/bugs/bug-race/bug-race.mdx");
check("an in-review Bug moves to fixing", /^state: fixing$/m.test(bug), bug.slice(0, 300));
check("a Bug's Fix Checklist is left alone", bug.includes("- [ ] Root cause identified"), bug);

const pay = readFile(root, "mindplan/foundations/f-pay/f-pay.mdx");
check("a draft's default items go, and its empty checklist section", !pay.includes("{#") && !pay.includes("## Atomic Ops") && pay.includes("## Contract"), pay);

const rev = readFile(root, "mindplan/foundations/f-db/revisions/tips/f-db.mdx");
check("conflicts are dropped from the revision file", !/^conflicts:/m.test(rev), rev.slice(0, 700));
check("a conflicting revision is draft with live_changed naming the conflict", /^state: draft$/m.test(rev) && /^live_changed:\n(\s+- .*\n)*\s+- "?section:## Purpose"?$/m.test(rev), rev.slice(0, 900));
check("reason and split_into are dropped from the revision", !/^reason:/m.test(rev) && !/^split_into:/m.test(rev), rev.slice(0, 700));
check("the revision's heading is renamed too", rev.includes("## Contract\n\nDependents read and write orders and tips."), rev);
check(
  "the revision keeps its own items without kind tags and loses the default ones",
  rev.includes("- [ ] Migrate old tips {#old-tips}") && !rev.includes("{#spec") && !rev.includes("{#impl") && !rev.includes("{#verify"),
  rev
);
check("the revision's base gains the edge and claim hashes", /^\s+- "?edges=[0-9a-f]{8}"?$/m.test(rev) && /^\s+- "?implements=[0-9a-f]{8}"?$/m.test(rev), rev.slice(0, 900));

const menu = readFile(root, "mindplan/interfaces/if-web/revisions/menu/if-web.mdx");
check("an in-review revision with no conflict moves to in-progress", /^state: in-progress$/m.test(menu), menu.slice(0, 500));
check("a legacy reason becomes the revision's why", /^why: "?behavior"?$/m.test(rev), rev.slice(0, 700));
check("a revision with no reason gets a why, so it still takes text edits", /^why: /m.test(menu), menu.slice(0, 500));
{
  const edit = await s.raw("patch_node_territory", { node_id: "if-web", change: "menu", section: "## Purpose", text: "Entry for diners at the table." });
  check("a migrated revision takes a text edit without reopening", !edit.error, edit.text);
}
check("an attachments folder with real files stays", exists(root, "mindplan/interfaces/if-web/attachments/flow.png"));
check("an ## Attachments section with a link stays", readFile(root, "mindplan/interfaces/if-web/if-web.mdx").includes("## Attachments"));
const leftovers = JSON.stringify(m.leftovers ?? []);
check("leftovers list the attachments folder with files", leftovers.includes("mindplan/interfaces/if-web/attachments"), leftovers);
check("leftovers list the rule check that is not a command check", leftovers.includes("Keep the docs current") && !leftovers.includes("Tests pass"), leftovers);

const config = JSON.parse(readFile(root, "mindplan/config.json"));
check(
  "the retired config blocks are dropped and the rest kept",
  ["hotspots", "fan_out", "fan_in", "search", "replies", "tests"].every((k) => !(k in config)) && config.shape?.body_budget === 7000 && Array.isArray(config.sources),
  JSON.stringify(config)
);

// The migrated graph serves.
const node = await s.raw("orient_for_work", { node_id: "f-db" });
check("the migrated graph loads and a node reply reads", !node.error && node.json?.node?.id === "f-db", node.text.slice(0, 300));
const revisions = node.json?.revisions ?? [];
check("the node reply lists the stale revision as draft with live_changed", revisions.some((r) => r.change === "tips" && r.state === "draft" && (r.live_changed ?? []).length > 0), JSON.stringify(revisions));
const web = await s.call("orient_for_work", { node_id: "if-web" });
check(
  "a level-4 revision with no conflict is not stale after the migration",
  (web.revisions ?? []).some((r) => r.change === "menu" && r.state === "in-progress" && !(r.live_changed ?? []).length),
  JSON.stringify(web.revisions)
);

const splitReply = await s.call("orient_for_work", { node_id: "i-split" });
const even = (splitReply.revisions ?? []).find((r) => r.change === "even");
check(
  "a revision that was current before the migration is not made stale by the heading rename",
  even?.state === "in-progress" && !(even.live_changed ?? []).length,
  JSON.stringify(splitReply.revisions)
);

const again = await s.raw("setup_project");
check("a second setup changes nothing", !again.error && again.json.changed_files.length === 0 && !again.json.migrated, again.text.slice(0, 400));
await s.close();
rmTree(root);

done("migrate.test.mjs");
