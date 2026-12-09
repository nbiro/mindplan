---
name: mindplan-define-entities
description: >-
  Create, link, and write MindPlan nodes (Capability, Interaction, Interface,
  Foundation, Bug): pick the type and Foundation role, name the node, add its
  edges, and write a behavior-only body with the required sections. A
  Capability must exist before its Interactions.
---

# Define MindPlan entities

Load this when you add a node or write its text. Breaking a feature into nodes and evolving shipped ones is in `plan-project` (`get_spec({ topic: "skill:plan-project" })`); examples are in `get_spec({ topic: "skill:define-entities", file: "examples.md" })`. Rules: `get_spec({ topic: "taxonomy" })` and `get_spec({ topic: "node-text" })`.

## 1. Pick the type

Take the first that matches:

1. Something the product does, named in domain language ("Billing")? **Capability.** Never a tech layer (`API`, `Frontend`).
2. A behavior an actor starts, nameable as verb + object without "and"? **Interaction.**
3. How an actor reaches it: one app or channel (a web app, a CLI, MCP tools, a cron host)? **Interface.** One per app, not one per page or command.
4. Shared code or UI with no behavior of its own? **Foundation**, with one role:
   - `assembler`: the framework or runtime that composes everything into something that runs;
   - `infra`: data, messaging, storage, sign-in, observability (when unsure between assembler and infra, choose infra);
   - `design-system`: tokens and plain presentational UI;
   - `adapter`: a wrapper around an outside service.
5. Broken behavior on an existing node? **Bug.**

**Capability first.** Before creating an Interaction, find its Capability (`orient_for_work()` lists them). If none fits, stop and ask the user: "This needs a Capability first. Is it part of an existing one, or something new?" Do not invent one.

**Ownership.** An Interaction owns its behavior: logic and its view or handler. An Interface owns routes, entry, shell chrome, and thin mounts, never a screen body or domain logic. What two Interactions share lives in a Foundation.

## 2. Name it

- Id: `^[a-z0-9][a-z0-9-_]*$`, unique, kept for life. Prefixes: `c-`, `i-`, `if-`, `f-`, `bug-`.
- Title: the stable name. A verb phrase for an Interaction ("Split the check"), a noun phrase otherwise.
- Description: what it is or does now, at most 300 characters, not the title repeated. Search ranks it.
- `aliases`: words users say that the title lacks.

## 3. Create and link

```
create_node({ id, type, title, description, role?, change?, edges: [{ edge_type, target_id }] })
link_nodes({ edges: [{ source_id, target_id, edge_type }, ...] })   // edges into the new node, all or none
```

| Type | Needs before `ready` | May have |
|---|---|---|
| Interaction | `belongs_to` a Capability, `depends_on` a Foundation | more of both; `leads_to` an Interaction |
| Interface | `exposes` an Interaction | `depends_on` Foundations |
| Foundation | a `role` | `depends_on` Foundations; `mounts` Interfaces (a registry or route dispatcher) |
| Bug | `affects` a node, before `triaged` | |
| Capability | nothing; it has no outgoing edges | |

An Interaction never `depends_on` another Interaction. An edge from a shipped node needs a `change` (it opens an edges-only draft revision).

## 4. Claim files and tests

```
set_implementation_files({ node_id, add: ["src/billing/split/"], tests_add: ["tests/split.test.ts"] })
```

Claims are files, folders ending in `/`, or globs. A claim owns nothing until the node is `in-progress`: start it before you write its code. Its reply lists `import_violations` when an import breaks the import rules, out of the claimed files or into them from other owners' files, each with the `link_nodes` call that fixes it or why no edge can.

## 5. Write the body

Write with `patch_node_territory`: `section` + `text` for one section, `replace` for exact text (`search_graph({ text, node_id })` gives unique snippets), `body` for all of it.

**Behavior, not implementation.** A node says what it does and guarantees, so someone could check it: who does what, what starts it, what they get. A Foundation says what it provides to its dependents and what it guarantees. Leave in the code: file names and paths, functions, markup, styling, and the exact wording of copy. Architecture is the node's type, edges, and claims, not prose.

Good (`## Behavior` of an Interaction):

> The diner picks an even split or a split by item. Each payer gets their own payment request. The order closes when every share is paid.

Bad:

> `SplitDialog` in `src/checkout/SplitDialog.tsx` calls `createPaymentIntent()` per share and shows a green "Pay your share" button.

The bad one names a component, a file, a function, a color, and a label: each changes without the behavior changing, and a file path fails the gate.

**Text shown to people.** Acceptance criteria pull toward exact strings, because "shows the right warning" feels too vague to check. Say what the message tells the person ("the payer learns their share is already paid"); the exact words live in the code, and tests check them. Quoting copy in the node is not precision: it is a second copy that drifts.

**Where cut detail goes.** Detail you take out of a node is moved, not lost: a field table, a vendor limit, or a step-by-step algorithm belongs in a code comment in a file the node claims, or in a test that pins it.

**The size budget is a signal.** The body has a budget (config `shape.body_budget`). A body over it almost always describes how the code works; trimming words until it fits leaves the problem in place. Rewrite the section from outside instead, with `section` + `text`, and the length follows. The required sections, checked when a node moves to `ready` and when it ships:

<!-- shape-table:start -->
| Type | Required sections | Checked when moving to |
|---|---|---|
| Foundation | `## Purpose`, `## Contract`, `## Acceptance Criteria`, and a `role` (frontmatter, or a role tag starting the description) | `ready`, `ship` |
| Interaction | `## Purpose`, `## Actor & Trigger`, `## Behavior`, `## Acceptance Criteria` | `ready`, `ship` |
| Interface | `## Purpose`, `## Kind`, `## Spec`, `## Acceptance Criteria` | `ready`, `ship` |
| Bug | `## Summary`, `## Repro Steps`, `## Fix Checklist` with a checkbox | `resolved` |

A required section must not be empty or hold only `create_node` placeholder text. Capabilities have no required sections.
<!-- shape-table:end -->

What each section holds:

- **Purpose:** one or two sentences: what it is for, and the constraint a later agent would otherwise simplify away.
- **Actor & Trigger** (Interaction): who or what starts it.
- **Inputs & Outputs** (Interaction, optional): the data in and out, not the layout.
- **Behavior** (Interaction): what happens, step by step, as seen from outside.
- **Contract** (Foundation): what it provides and guarantees to its dependents.
- **Kind** and **Spec** (Interface): the kind of surface (page, CLI, MCP, webhook, cron) and how actors enter it: the Interactions it exposes, entry points, access rules.
- **Acceptance Criteria:** observable outcomes someone could check.
- **Overview** (Capability): what the product does here.
- **Bug:** Summary, Repro Steps, Expected / Actual, and the Fix Checklist.

A checklist (`## Atomic Ops`, `add_checklist_items`) is optional; tick items by `id` with `toggle_checkboxes`, and close one done differently with `note` or `not_applicable`, never by rewording it. Open items block `ship`.

A Bug's Fix Checklist holds what can be checked before the fix is committed, because `resolved` needs every item closed. A check that can only happen later, such as a look at the deployed product, is not an item: say in the Bug's text how it will be verified, or close the item with a `note` naming what was checked instead.

## Common mistakes

| Mistake | Instead |
|---|---|
| An Interaction with no Capability | Ask the user for the Capability first |
| A second Interaction for a new Interface | Reuse it; add `exposes` |
| One Interface per page or tab | One Interface per app or channel |
| A page as an Interaction | The Interface mounts the page; the Interaction owns the behavior and its view |
| Business logic in a Foundation | That is an Interaction; keep the Foundation to substrate |
| Interaction `depends_on` Interaction | Share through a Foundation; navigate with `leads_to` |
| File paths, functions, or button labels in the body | Describe the behavior; files go in claims |
| A changelog in the title, description, or body | The node says what it does now; git and the change log keep history |
| Editing `mindplan/**` with host file tools | Use the MindPlan tools |
