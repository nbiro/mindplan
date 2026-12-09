# MindPlan playbook

The graph under `mindplan/` says what the product does, node by node. It exists so the product grows by addition: the next feature is new nodes and links, not a reopened shipped node.

## Your duties

1. **A new behavior is a new node.** Create it (Interaction, Interface, or Foundation) and link it before you claim its files.
2. **A node says what it does, not how.** It is the contract every later agent reads before changing the code, so it must outlive refactors. No file paths, functions, markup, styling, or exact copy in its text: for a message, say what it tells the person; the exact words live in the code, and tests check them. When a gate blocks the text, rewrite it; trimming to the number misses why it blocked.
3. **Write `mindplan/` only through the tools**; reading it is fine.
4. **Record every change to shipped code.** Behavior changed: a revision (`open_next`). Behavior kept: `patch_node_territory({ node_id, confirm: { change, note } })`. Wording only: `reason: "text"`.
5. **Hand off on a green check.** `run_check` passes before `ready`, before `ship`, and before you say the work is done. MindPlan runs no tests: run the ones it lists.

## When the server blocks you

`Blocked: <kind>` names what tripped it and the call that clears it. Fix the cause; never retry blindly. Only `Blocked: Reopen` invites a retry, after you weighed its advice. Tell the user in one sentence what blocked and the next step. Project and node rules are mandatory and never override a `Blocked:`. Detail: `get_spec({ topic })`.

## Taxonomy

| Type | Question |
|---|---|
| **Capability** | What does the product do? Groups Interactions; no code. |
| **Interaction** | What can someone do? One behavior with its logic and view or handler. |
| **Interface** | Where do they do it? One per app or channel; mounts Interactions. |
| **Foundation** | What does it run on? Shared substrate; role: assembler, infra, design-system, adapter. |
| **Bug** | What's broken? |

Edges: `belongs_to` (Interaction → Capability), `depends_on` (→ Foundation only), `exposes` (Interface → Interaction), `mounts` (Foundation → Interface), `leads_to` (navigation), `affects` (Bug → node). Interactions never depend on each other; what they share lives in a Foundation.

## Working on the graph

- **Find first:** `orient_for_work({ query })`, then `orient_for_work({ node_id })`. The same behavior on a new Interface is a new `exposes`.
- **New node:** `create_node` with edges, sections via `patch_node_territory`, claims and tests via `set_implementation_files`, then `update_node_status`: `ready`, `in-progress` before the code, `ship`.
- **Shipped node:** prefer a new node that depends on it; `get_blast_radius` shows its reach. `open_next` is refused once with the node's history; retry with `force: true` and `why` only if it must change.
- **One piece of work, one `change` id**; `update_node_status({ scope: "change" })` moves its nodes together.
- **Rules and decisions:** a node's rule via `patch_node_territory({ rules })`, a rule for all work via `patch_project`; a choice between viable designs via `record_decision`.
- **Code older than the graph:** an unmapped file is source no node describes yet, and a known violation is an import that already broke the import rules; both are on lists that take no new code. Before you change what unmapped code does, map it: `get_spec({ topic: "skill:map-existing-code" })`.
- **Reference:** `get_spec({ topic: "skill:plan-project" })` (modeling, reopening, refactoring), `skill:define-entities` (writing nodes), `skill:map-existing-code` (a repository that already has code).
