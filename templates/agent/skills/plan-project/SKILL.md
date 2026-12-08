---
name: mindplan-plan-project
description: >-
  Model and evolve a MindPlan graph: break an ask into nodes, choose between a
  new node and reopening a shipped one, refactor a node that keeps changing
  (split or invert), plan phases as changes, run the extension check, record
  confirmations, work in git worktrees, ship, and discard.
---

# Plan and evolve a MindPlan graph

Load this when you model a product or a feature, or when work touches shipped nodes. Writing one node (sections, edges, examples) is in `define-entities` (`get_spec({ topic: "skill:define-entities" })`). A repository that already has code starts with `map-existing-code` (`get_spec({ topic: "skill:map-existing-code" })`); the known violations it records are closed with the refactors of section 3. Every rule here is in SPEC: `get_spec({ topic })`.

The test for every choice: can the next feature be added as new nodes and links, without reopening a shipped node?

## 1. Break the ask down

Write each ask as one sentence: *"<who> can <verb> <object> in <Capability>, from <Interface>, using <Foundations>."*

- Each *verb + object* is one Interaction. Two goals are two Interactions (link them with `leads_to` if one leads to the other).
- **Find before you create:** `orient_for_work({ query })` for each part. The same behavior on a new Interface is a new `exposes`, not a new Interaction.
- **Capability first.** An Interaction needs one. If none fits, ask the user to name one; do not invent it.
- **Not every ask is a node.** A product summary or a rule for all work goes to `patch_project`; a rule about one node goes on it with `patch_node_territory({ node_id, rules })`.
- Tell the user which nodes you will add, by type name.

## 2. New node or reopen?

A shipped node is closed. When a feature seems to need one changed:

1. **Behavior kept?** A refactor, new copy, styling, or a fix that restores the described behavior needs no revision. After the code, record it: `patch_node_territory({ node_id, confirm: { change, note } })`.
2. **Can it be additive?** A new node that `depends_on` the shipped one (or a new `exposes` from a shipped Interface) leaves it closed. Linking a shipped node needs a `change`: `link_nodes({ source_id, target_id, edge_type, change })` opens a draft revision on it that takes edges only.
3. **It must change.** `open_next({ node_id, change })` is refused first, with the node's change log. Read it. If the node keeps being reopened, refactor it (below). Otherwise retry with `force: true` and a one-sentence `why`.

`get_blast_radius({ node_id })` shows what the node reaches and which tests to run.

## 3. Refactor a node that keeps changing

A node that every feature reopens is missing an extension point. Do the refactor as its own change: reopen the node once, with a `why` that says so, so later features do not.

- **Split** when the node changes its own behavior for several features. Move the part that changes into its own node: a Foundation into Foundations it `depends_on`; an Interaction into Interactions of the same Capability that share state through a Foundation; an Interface into the Interactions it `exposes`.
- **Invert** when each change only wires the node to one more node. Put the list on one registry Foundation: features register with it, the node depends on the registry alone.

**Worked example (invert).** `if-admin` is a shipped admin app with a menu. Its change log shows three revisions in two months, each "add a menu entry for X". A fourth feature, "Export invoices", would be a fourth.

1. Change `admin-menu-registry`: create Foundation `f-admin-menu` (role infra). Its Contract: features add an entry with a label and a target; the menu lists every registered entry in a stable order. Reopen `if-admin` once (`force: true`, `why: "Read the menu from f-admin-menu so new features stop reopening it."`), link it `depends_on` `f-admin-menu`, ship both.
2. Change `export-invoices`: create Interaction `i-export-invoices`, `depends_on` `f-admin-menu`, exposed by `if-admin` (an edge, opened as an edges-only revision). `if-admin`'s text stays closed.

**Split example.** `f-billing` is reopened for tax rules, then for discounts, then for currencies. Move tax into `f-tax` and discounts into `f-discounts`, each `depends_on` what it needs; `f-billing` depends on them and stops changing for those features.

## 4. Changes and phases

A **change** is a label (a slug) for one piece of work. Pass the same `change` to every call of that work.

- `orient_for_work({ change })` lists its members; `get_blast_radius({ change })` merges their reach.
- **Phases are changes.** A shipped node may hold several open revisions, one per change, so phase 1 and phase 2 each hold their own. On a node with several, pass `change` to every call on it.
- **No conflicts.** When live changes under a revision (a sibling revision shipped, a text fix, a merge), the revision goes back to `draft` with `live_changed` naming what changed. Re-read live, fix those parts, and move it to `ready` again.
- **Decisions.** A choice between viable designs is `record_decision` on the node it shapes, with the alternative that lost. One choice that shapes several nodes is one record with `nodes`. A revision of a shipped Foundation, a new schema file, a wide reach, or a changed `depends_on` cannot ship without one.

## 5. Before ready: the extension check

For each Foundation in the plan, and any node with many dependents, name two plausible next features (from the growth directions in the project description). Would each reopen it: a new edge, a new section, a step every dependent must remember? If both would, split or invert it now, or record with `record_decision` why it stays whole.

Then: links complete, sections written, `run_check` green, and move the plan with `update_node_status({ scope: "change", change, new_status: "ready" })`. A plan is invisible to the check: its claims own nothing. Start it (`in-progress`) before you write its code, or the check reports the files as unowned.

## 6. Worktrees

Parallel agents work in separate git worktrees. Each passes `root: "<absolute path of its worktree>"` to every MindPlan call, `get_project` and `run_check` included; the rules gates are per root. Git merges the graph with the code; a revision whose live node changed in the merge reads as stale (section 4).

## 7. Ship and discard

- **Ship** when the work is done and the check is green: `update_node_status({ scope: "change", change, new_status: "ship" })`, or `nodes: [...]` for the finished members. A node may ship while what it depends on is still being built; its Capability reads `evolving`.
- **Discard** a plan that will not ship: one revision with `update_node_status({ node_id, change, new_status: "discard" })`, the whole change with `scope: "change"`. Never restore `mindplan/` with git.

## Never

- Edit `mindplan/**` with host file tools.
- Claim a new behavior's files onto an existing node to avoid creating one.
- Reopen a shipped node with `force` before you weighed the additive design and its change log.
- Set a Capability's state, `stable`, or `unstable` by hand.
