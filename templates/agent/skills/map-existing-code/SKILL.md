---
name: mindplan-map-existing-code
description: >-
  Bring a repository that already has code under a MindPlan graph: set the
  source universe, record unmapped files, model the structure the product
  should have, map it area by area, record the known violations of that
  structure, and close them. Also for changing code no node describes yet.
---

# Map existing code

Load this when you set up MindPlan in a repository that already has code, before you change code no node describes yet, and when you work known violations down. Writing one node is in `define-entities` (`get_spec({ topic: "skill:define-entities" })`); modeling and refactoring are in `plan-project`. The rules are in SPEC: `get_spec({ topic: "existing-code" })`.

MindPlan supplies two lists, the gates around them, and the facts in its replies. Reading the code, deciding the nodes, and writing what they do is your work; the user confirms the product's language.

- **Unmapped files** are source files no node describes yet. A listed file needs no owner; every other source file does.
- **Known violations** are imports that break the import rules where the code does not follow the model yet. A listed import is not reported.

Both lists accept only what the base branch already had: a file a branch adds can never be listed, and neither can an import it adds between two files that have owners. An import to or from an unmapped file is not judged until that file is mapped. The import rules read JavaScript and TypeScript only: in another language no import is reported, so read the imports yourself before you choose a node's type.

The test for every choice: does the graph say what the product should be, and does the check show where the code is not there yet?

## 1. Set the source universe and record

1. Find where the product's code lives and agree it with the user. The default universe is `src/**`; code elsewhere is not checked until `sources` names it. Work on a branch of the base branch, and if the default branch is not `main` or `master`, set it first (`config: { base: ["<branch>"] }`): the lists are measured against it, and on the base branch itself only uncommitted code counts as new.
2. `patch_project({ config: { sources: [...], exclude: [...] }, unmapped: "record" })`. Product source goes in `sources`. Generated, vendored, and fixture files go in `exclude`: they never need a node. Code that has no node yet does not belong in `exclude`.
3. Read the reply's `unmapped`: `by_folder` shows where the code is, `outside_universe` the top-level folders the universe leaves out (check that none holds product source), and `needs_owner` the files it could not list, which need a node.
4. Run `run_check` and commit. The check is green from here, and a new file needs a node from here. Record again only when you widen `sources`, in the same call: a file the base branch already had in its universe and did not list can never be listed.

## 2. Agree the skeleton with the user

Before any file is mapped, settle the big pieces:

- **Capabilities.** Read the routes, menus, commands, and docs, propose a list in domain language, and let the user name them. Create them now: they hold no code.
- **Interfaces.** One per app or channel (a web app, an admin, an API, a CLI, a job host), not one per page.
- **Foundations**, by role: the framework that composes everything (assembler), data and plumbing (infra), wrappers around outside services (adapter), the visual language (design-system).

Three facts in the code point the way. Code that many parts import is a Foundation. An entry point (a route table, a command list, a handler the framework calls) belongs to an Interface. Files that import each other in a cycle stay in one node, unless one of them is an Assembler the other depends on.

## 3. Map one area at a time

Model each area at the grain the product should have, not the grain the code happens to have, and agree it with the user: one Interaction per actor goal, shared code in Foundations. Where the code breaks that model, section 4 makes the gap visible.

- Work bottom-up: Foundations first, then the Interfaces and Interactions of one Capability.
- One area per change (`map-<area>`), a few nodes per change, so the user can review it.
- For each node: read the code and its tests, `create_node` with its edges and the `change`, claim its files (section 4), then write the body.
- **Write what the code does now**, as behavior (`define-entities`). Ground every acceptance criterion in a test or a code path you read, and link those tests with `tests_add`.
- **A mapping change touches no code.** A defect you notice becomes a Bug that `affects` the node, never a silent fix and never a sentence about what the code should do.

You do not have to map everything. An unmapped file is honest; a node that guesses is not.

## 4. The claim reply is the dry run

A node's type cannot change, so learn what the import rules say before you write the body. Claim on the draft node with `set_implementation_files({ node_id, add: [...] })`; it costs nothing, because a plan's claim owns nothing.

Its `import_violations` lists every import that breaks the import rules, out of the claimed files and into them from other owners' files, each as `{ file, imports, fix | not_allowed, owner?, recordable? }`. `owner` is the importing node when the importing file is not this node's, and `recordable` marks an import the base branch already has. Imports to and from unmapped files are not judged, so more appear as more code is mapped.

For each violation, choose:

1. **Add the edge** that `fix` names, when the model wants that dependency. For an import out of an Assembler's file it is `depends_on` from your node to the Assembler. An edge on a shipped node takes the `change`: it opens an edges-only revision that ships in the same walk, and a new `depends_on` there needs a recorded decision (`record_decision`).
2. **Change the model.** A file two nodes import is claimed on a Foundation both depend on: claims are per file, so no code moves. A composition root is an Assembler that the nodes it wires depend on. A boundary drawn in the wrong place is redrawn; when the type itself is wrong, cancel the draft and create the right node under a new id.
3. **Change the code**, as its own change (section 7).
4. **Record it** as a known violation, when the model is right and the code is not there yet: `set_implementation_files({ node_id, known_violations: "record" })`, alone in its call. It lists each of the node's violations that the base branch already has; the reply's `known_violations` gives what it `recorded`, what it `refused` because the branch added the import, and the list's `total`.

Do not make nodes coarser to hide violations: a node large enough to swallow a tangle passes the check and tells nobody the tangle is there. Coarsen only when the finer boundary is not one you would defend.

## 5. Ship the change

`update_node_status({ scope: "change", change, new_status: "ship" })` walks every member through `ready`, `in-progress`, and `ship` in one call, all or nothing; `dry_run: true` shows what would block. The ship gate judges the same imports the claim reply listed, in both directions. A ship takes the node's files off the unmapped list.

Then `run_check`. Its info lines hold the two numbers: `unmapped: <n> of <m> source files have no node yet` and `violations: <n> known`. A plan you give up is discarded with `update_node_status({ scope: "change", change, new_status: "discard" })`: its files stay unmapped and the check stays green.

## 6. Map on touch

- **Before you change what unmapped code does**, create its node in the same change, claim the files, start it, change the code, and ship it describing the behavior after the change.
- **A new file always needs a node**, even in a folder full of unmapped code.
- **Search the code before you create a node.** `orient_for_work({ query })` knows only mapped behavior: the graph not knowing a behavior does not mean the code lacks it. Map what exists; do not build it twice.
- A change that leaves unmapped code's behavior as it was, and its files where they are, needs nothing. The check names the unmapped files a branch changed in an `unmapped:` warning.
- A moved, renamed, or split-off file is a new file: it needs a node. A known violation names both paths, so moving either file ends it: close the violation in that change.

## 7. Close a known violation

Each entry is one place where the code does not follow the model yet. Close one as its own change:

- **Move the shared code into a Foundation** both nodes depend on. A whole file moves by its claim alone: in one change, a revision of the node that holds it drops the claim (`open_next`, then `set_implementation_files({ node_id, remove: [...], change })`), the new Foundation claims the file, and both nodes gain a `depends_on` to it.
- **Invert through a registry** when one node imports every node it lists (`plan-project`, section 3).
- **Change the model** when the boundary was wrong: the files belong to one node, or the edge is one the product wants.

Run the linked tests of both nodes before and after: `get_blast_radius({ node_id })` lists them, and MindPlan runs none. Then `known_violations: "record"` on the node drops the entry; until then the check warns that a listed import no longer breaks a rule, as long as both files still have an owner.

`violations:` and `unmapped:` are the numbers to bring down. `violations:` also rises when you map more code or make the model stricter: that is the gap becoming visible, not the code getting worse.

## 8. Parallel work

One area per git worktree, each agent passing `root: "<absolute path of its worktree>"` to every MindPlan call, and never two writers in one checkout. Reading the code can fan out; writing the graph cannot. A record call rewrites a list that a merge left in conflict.

## Never

- Create nodes from folder names without reading the code.
- Claim `**`, or a whole tree, to empty the unmapped list.
- Write intended behavior as current.
- Map everything for completeness: map what the next work touches and what the user wants improved.
- Absorb unrelated files into a shipped node with an in-place claim.
