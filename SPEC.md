# MindPlan Specification

**Version:** the `mindplan-mcp` package version (`get_spec` reports it as `version`)
**Status:** Implemented in 0.28.0 (the slimming rework).
**Reference implementation:** repository root (TypeScript MCP server, stdio transport)

The key words MUST, MUST NOT, SHALL, SHOULD, and MAY in this document are to be interpreted as described in RFC 2119.

---

## 0. Abstract

MindPlan keeps a product's architecture as a **persistent, machine-queryable graph** under `mindplan/`, versioned in git with the code. Its MCP server is the only writer of that graph (§9.1), and it rejects any agent move that crosses the graph's boundaries with a machine-parsable `Blocked: …` error (§5.1).

It exists for four things:

1. **Additive architecture.** The product grows by adding nodes and links. Reopening a shipped node is the exception, and the server makes the agent stop and look before it does (§4.5).
2. **Impact.** An agent can ask what a change reaches: the nodes that depend on a node, their files, and the tests that verify them (§9.3 `get_blast_radius`).
3. **Understanding.** An agent can read what the product does, node by node, without reconstructing it from source (§9.3 `orient_for_work`).
4. **Upkeep without CI.** Hooks hold the agent to the graph: while the check fails, a turn is sent back and the agent's push is refused (§11).

The model is **Interaction-centric**. Agents query *what the system does* (Capabilities → Interactions), *how actors enter those behaviors* (Interfaces), and *what shared substrate those behaviors stand on* (Foundations).

Four rules shape everything below:

- **A node describes behavior, not implementation** (§3.1). Architecture is carried by structure the server enforces: node types, edges, file claims, and import rules.
- **A plan is invisible to the check** (§8.1). Work in `draft` or `ready` neither passes nor fails anything; it is judged when it moves.
- **A change is a label** (§4.7): a slug that groups one piece of work. It is not a record.
- **MindPlan runs no tests and reviews nothing.** It says which tests are relevant (§3.6) and leaves running them, and review, to the project.

`GRAPH_VERSION` stays `1`.

The rest of this section introduces the concepts in plain terms (§0.1), shows how work moves through them (§0.2), and defines every term the specification uses (§0.3). The normative detail starts at §1.

### 0.1 The concepts in one example

Take a restaurant product where diners order and pay from their phone. Its graph could hold these **nodes**:

| Node | Type | What it is |
|---|---|---|
| `c-ordering` "Table ordering" | **Capability** | Something the product does. It holds no code; it groups related behaviors. |
| `i-checkout-split` "Split the check" | **Interaction** | Something a person can do. It owns the logic and the screen of that one behavior. |
| `if-diner-app` "Diner phone app" | **Interface** | Where they do it: one app or channel. It mounts the screens of the Interactions it exposes and owns no behavior itself. |
| `f-db-core` "Database" | **Foundation** (infra) | What the behaviors run on (below). |
| `f-stripe` "Stripe payments" | **Foundation** (adapter) | |
| `f-design-system` "Design system" | **Foundation** (design system) | |
| `f-nextjs` "Web app shell" | **Foundation** (assembler) | |

**What a Foundation is.** A Foundation is what the behaviors run on: code that several nodes share and that does nothing a person would recognize on its own. Nobody asks for "the database" or "the button component". They ask to split the check, and that needs both. A quick test: if you can name it as something a person does, it is an Interaction; if it exists only so that Interactions and Interfaces can work, it is a Foundation. Each Foundation has one **role** that says what kind of substrate it is:

| Role | It is | Examples |
|---|---|---|
| Infra | data and plumbing | a database, a queue, sign-in, file storage |
| Adapter | a wrapper around an outside service | Stripe, an email provider |
| Design system | the visual language and its plain UI parts | colors, type, buttons |
| Assembler | the framework that puts everything together into something that runs | a web app shell, a scheduled-job host |

Foundations are also what keeps behaviors independent. An Interaction never depends on another Interaction. Whatever two Interactions share (a table, a record type, a helper) lives in a Foundation that both depend on.

**How the nodes connect.** Nodes are joined by typed **edges**:

```
                    c-ordering                        Capability
                        ▲ belongs_to
if-diner-app ──exposes──▶ i-checkout-split            Interface, Interaction
     │ depends_on               │ depends_on
     ▼                          ▼
f-design-system, f-nextjs    f-db-core, f-stripe      Foundations
```

**How the graph ties to the code.**

- **Each node owns files.** An Interaction, Interface, or Foundation **claims** the files that implement it, and every source file has exactly one owner. (A repository that had code before its graph lists the files no node describes yet, §1.8.)
- **Code imports only along edges.** The files of `i-checkout-split` may import the files of `f-db-core` because the edge exists. Importing another Interaction's files is refused.
- **A node says what it does, not how.** Its text describes behavior someone could check. File names, functions, and the wording of a button live in the code.

**What that buys: growth by addition.** Adding "Leave a tip" is a new Interaction `i-tip` that belongs to `c-ordering`, depends on `f-db-core` and `f-stripe`, and is exposed by `if-diner-app`. The Interface gains one edge. `i-checkout-split` is not touched, and the boundaries above are why it does not need to be.

### 0.2 How work moves

1. **Plan.** Create the nodes, write what each does, and link them. A node starts in `draft` and moves to `ready` when its links and its text pass. A plan can sit for as long as it likes: the check ignores it.
2. **Build.** Move the node to `in-progress`. From then on it owns its files, and the code is written.
3. **Ship.** `ship` makes the node `stable`. A node may ship while something it depends on is still being built; its Capability then reads `evolving`.
4. **Change shipped work.** Shipped nodes are meant to stay closed.
   - A change that leaves behavior as it was (new copy, a refactor, a fix) needs no new text. The node records a one-line **confirmation**.
   - A change to behavior needs a **revision**: a draft of the node's next text, kept beside the live one until it ships. Asking for one is refused first, with the node's recent history and the advice to add a node or refactor; the agent may then insist.
5. **Group the work.** A **change** is a label that ties the nodes of one piece of work together, so they can be read and moved as one.
6. **Keep it true.** One **check** compares the graph with the code: every file has an owner or is a listed unmapped file, imports follow edges, and shipped code that changed is recorded on its node. Hooks run the check at the end of a turn and before a push.

A **Bug** records a defect on shipped work and has its own short pipeline.

**A repository that already has code** does not have to describe all of it before the check passes. It starts from two lists: the files no node describes yet, and the imports that already break the import rules. Both accept only what the base branch already had. From the first day a new file needs a node, and an import between two files that have owners has to follow an edge, while the old code is mapped step by step (§1.8).

### 0.3 Glossary

| Term | Meaning | Detail |
|---|---|---|
| **Active** | Not retired: a node that is not `cancelled` or `deprecated`, and a Bug that is not `resolved` or `wontfix`. | §2.4 |
| **Additive change** | A change made by adding nodes and edges, leaving shipped nodes closed. | §0.1, §4.6 |
| **Assembler** | The Foundation role for the framework that composes everything into something that runs. It may import the nodes that depend on it. | §1.6, §2.2 |
| **Base branch** | The branch the work is developed against. "Changed on the branch" is measured from it. | §8.3 |
| **Base commit** | The commit the two lists for code that predates the graph are measured against: the merge base with the base branch, or the current commit when only the working tree counts. | §1.8 |
| **Being built** | In `in-progress`: a node, or a revision. The check sees it, and it owns its files. | §8.1 |
| **`Blocked:`** | How the server refuses a call. The message names what tripped it and the call that clears it. | §5.1, Appendix A |
| **Body** | The Markdown text of a node file below the frontmatter. | §3 |
| **Bug** | A node that records a defect in an Interaction, Interface, or Foundation. | §2.1, §4.2 |
| **Capability** | A node that names something the product does and groups the Interactions that deliver it. It holds no code. | §2.1 |
| **Change** | A label (a slug) that ties one piece of work together across nodes. It is not a record. | §4.7 |
| **Change log** | A node's short history: one entry per change that touched it after it shipped, with the reason. | §3.7 |
| **Check** | The one integrity check that holds graph and code together. | §8 |
| **Claim** | A file, folder, or glob a node declares as its own (`implements`). | §1.4 |
| **Confirmation** | A log entry saying a change touched a node's files and left its behavior as it was. | §3.7 |
| **Contract** | What a Foundation provides to the nodes that depend on it and what it guarantees. Also the name of that section. | §3.1, §3.2 |
| **Decision** | A recorded choice between viable designs, with the alternative that lost and why. | §3.8 |
| **Dependents** | The active nodes with a `depends_on`, `exposes`, or `mounts` edge to a node. Followed transitively, not past a node reached through `mounts`, they are its reach. | §2.4 |
| **Edge** | A typed, directed link between two nodes: `belongs_to`, `depends_on`, `exposes`, `mounts`, `leads_to`, `affects`. | §2.4 |
| **Foundation** | A node for shared substrate: code several nodes stand on that has no behavior of its own. It has one role. | §0.1, §2.1, §2.2 |
| **Frontmatter** | The YAML block at the top of a node file: the node's record (identity, state, edges, claims). | §6.1 |
| **Gate** | A rule the server checks before it lets a call through: at a pipeline move, or before a write. | §5.2, §9.2 |
| **Graph** | All nodes and edges under `mindplan/`. | §7 |
| **Interaction** | A node for one self-contained behavior an actor initiates. It owns that behavior's logic and its view or handler. | §2.1 |
| **Interface** | A node for how an actor enters Interactions: one app or channel. It mounts and wires; it owns no behavior. | §2.1 |
| **Known violation** | An import that breaks the import rules and is on the known-violations list. It is not reported while the base commit's copy of the importing file already has it. | §1.8 |
| **Live** | A shipped node's current file, `<id>.mdx`, as opposed to its open revisions. | §4.5 |
| **Node** | One entry in the graph: a folder under `mindplan/` holding `<id>.mdx`. | §1.1 |
| **Node reply** | What `orient_for_work` returns for one node: that node only. | §9.3 |
| **Owner** | The one node whose claim covers a file, once that node is being built or shipped. | §1.4 |
| **Plan** | Work in `draft` or `ready`: a node that has not started, or a revision that has not started. The check ignores it. | §8.1 |
| **Project brief** | `mindplan/project.md`: the product description and the project rules. | §1.2 |
| **Reopen** | To open a revision of a shipped node. Refused first, then allowed with `force` and a reason. | §4.5 |
| **Retired** | No longer active: `cancelled` before shipping, or `deprecated` after. | §4.1 |
| **Revision** | An open change to a shipped node: its whole next text plus edge and claim changes, kept beside live until it ships. | §4.5 |
| **Role** | What kind of Foundation a node is: assembler, infra, design system, or adapter. | §2.2 |
| **Rules** | Standing constraints in prose. **Project rules** apply to all work; **node rules** apply to work on one node. | §1.2, §3.5 |
| **Ship** | The move that makes a node, or a revision's text, the shipped state. A **shipped** node is `stable` or `unstable`. | §4.1, §4.4 |
| **Slot** | Something that moves through the pipeline with a state and text of its own: a node that has not shipped, or one revision. | §3.3 |
| **Source universe** | The files that must have an owner or be an accepted unmapped file: config `sources` minus `exclude`. | §1.5 |
| **Stale revision** | A revision whose live node changed under it. It goes back to `draft` with a note of what changed. | §4.5 |
| **Start** | The move to `in-progress`. It turns a plan into work being built, which owns its files. | §4.1 |
| **Territory** | The planning tree under `mindplan/`, and a node's own files within it. | §1 |
| **Text fix** | A wording-only edit to a shipped node's text, written in place. | §9.4 |
| **Unmapped file** | A source file that was in the repository before a node described it, on the unmapped list. It needs no owner. | §1.8 |

---

## 1. Territory

MindPlan persists the product graph under `mindplan/`. Each node owns a folder holding `<id>.mdx`. The YAML frontmatter of `<id>.mdx` is the **node record**: identity, state, timestamps, and outgoing edge arrays (§6.1). The body says what the node does (§3). The territory MUST live in the repository beside the source code and MUST be versioned with it, so one commit captures code, architecture, and requirements.

### 1.1 Directory layout

MindPlan prescribes only the planning tree. Interactions, Interfaces, and Foundations claim code paths anywhere in the source universe (§1.4, §1.5). Capabilities and Bugs own no code.

```
<project-root>/
├── .mindplan-cache/                 # Derived graph cache: gitignored, safe to delete (§1.7)
├── mindplan/
│   ├── config.json                  # Source universe and settings (§1.5)
│   ├── project.md                   # Project brief: description and rules (§1.2)
│   ├── version.json                 # { package, graph, migrations } (§1.3)
│   ├── map.md                       # Derived Mermaid snapshot: git-ignored, never in changed_files
│   ├── unmapped.txt                 # Source files no node describes yet (§1.8); absent until recorded
│   ├── violations.txt               # Known import violations (§1.8); absent until recorded
│   ├── .gitignore                   # Lists map.md
│   ├── capabilities/<id>/
│   │   ├── <id>.mdx
│   │   └── decisions/               # One <decision-id>.md per decision (§6.3)
│   ├── foundations/<id>/
│   │   ├── <id>.mdx
│   │   ├── decisions/
│   │   ├── log/                     # One <change>.md per change that touched the node (§6.4)
│   │   └── revisions/<change>/      # One folder per open revision (§4.5)
│   │       ├── <id>.mdx
│   │       └── decisions/
│   ├── interactions/<id>/           # Same layout as foundations/<id>/
│   ├── interfaces/<id>/             # Same layout as foundations/<id>/
│   └── bugs/<id>/<id>.mdx
└── …                                # Application code, wherever claims put it
```

- The planning root is `<MINDPLAN_ROOT>/mindplan`. `MINDPLAN_ROOT` names the project root; when unset, the server's working directory is used. A tool call MAY name another checkout with `root` (§9.1).
- The subdirectory per type is fixed. Each node folder name MUST equal the node `id`, and its live file MUST be named `<id>.mdx`.
- A shipped Foundation, Interaction, or Interface MAY hold several open **revisions**, one per change id, each in `revisions/<change>/` (§4.5). The folder exists only while that revision is open. Capabilities, Bugs, and nodes that have not shipped hold none.
- `decisions/` holds one file per decision record (§6.3), beside the live file or in a revision folder. A revision's decision files move to the node's `decisions/` when it ships.
- `log/` holds the node's change log (§3.7, §6.4). It is not part of the node record.
- `map.md` is derived: the server rewrites it after graph mutations, `mindplan/.gitignore` lists it, and no tool reports it in `changed_files`. It is never graph authority.
- The server MUST NOT create `mindplan/` at boot or on a gated call: `setup_project` creates it (§9.4). Once it exists, the server creates missing subdirectories on demand.
- A read, write, copy, or removal under `mindplan/` that fails with `EBUSY` or `UNKNOWN`, or on Windows with `EPERM` or `EACCES`, MUST be retried for about 0.3 s in all before the call fails with that error.

### 1.2 Project brief and dialect delivery

The **project brief** at `mindplan/project.md` says what the product is (`## Description`) and holds standing rules for every change (`## Rules`). It is not a graph node. Agents MUST edit it only through `patch_project` (§9.4). A missing brief is valid.

**Two rule scopes.** Project rules are global: every session reads them before its first write (§9.2), so they MUST stay short. A rule about one part of the code belongs on that part's node as node rules (§3.5). Both are prose that the server enforces by delivery; neither overrides a `Blocked:`. A rule MAY carry a command check that the integrity check runs (§3.5).

The systems dialect reaches agents through five channels:

- **Server instructions.** On every MCP connect, the server `instructions` MUST be a short pointer: call `get_project` before the first answer or code change; the product grows by addition; a new behavior is a new node; `mindplan/` is written through the tools only; `run_check` passes before handoff. It MUST NOT embed the playbook, the description, or the rules.
- **Playbook.** `templates/agent/playbook.md` ships in the package and is one screen: the purpose, the agent's duties, how to act on a `Blocked:` reply, the taxonomy and edges, and how to work on the graph. `get_project` returns it with the brief.
- **Skills.** `define-entities` (creating, linking, and writing nodes), `plan-project` (modeling a graph, choosing between a new node and a revision, refactoring a node that keeps changing), and `map-existing-code` (bringing a repository that already has code under the graph, §1.8) ship in the package as reference. `get_spec` serves them (§9.3). The guidance an agent must not miss lives in tool descriptions and `Blocked:` messages; skills hold the detail those messages point to.
- **Pointer file.** `setup_project` returns the pointer text for `MINDPLAN.md` at the repository root and a guide for wiring it into the host's agent files. The server MUST NOT write repo-owned agent files itself.
- **Session brief.** In Claude Code, the plugin's session-start hook puts the brief into the session's context (§11.3).

### 1.3 Version stamp and migration

`mindplan/version.json` records which `mindplan-mcp` last set up or migrated the tree: `{ "package": "<semver>", "graph": <GRAPH_VERSION>, "migrations": <level> }`. Only `setup_project` writes it.

- **Migration level.** `MIGRATION_LEVEL` is `5`. A release MUST raise it by one when it adds a migration and MUST NOT raise it otherwise.
- **Status.** The server compares the tree with itself, in this order, and every status but `current` has one warning sentence naming the fix:
  - `setup`: no `mindplan/`, or one with no stamp and no node folder. Fix: `setup_project`.
  - `server-behind`: the stamp's `graph` or level is above the server's. Fix: install the `mindplan-mcp` version the stamp names.
  - `upgrade`: a missing or unreadable stamp, or a level below `MIGRATION_LEVEL`. Fix: `setup_project`, then commit the migration on its own. A graph below level 4 predates this specification: it is `Blocked:` until `mindplan-mcp` 0.27 has brought it to level 4.
  - `current`: otherwise.
- **Version gate.** While the status is not `current`, every tool except `get_project`, `get_spec`, `run_check`, and `setup_project` fails with `Blocked: Version — <warning>` before it loads the graph. `get_project` carries the warning as `version`; `run_check` and the CLI check fail with the same line and run nothing else. `MINDPLAN_VERSION_GATE=off` turns the gate off for one process (test fixtures).

**Level 5 migration.** It is idempotent and reports what it changed in `migrations`. On a graph at level 4 it:

- moves every node and revision in `in-review` to `in-progress`, and every Bug in `in-review` to `fixing`;
- turns each planned edge (`planned:` on a live file) into an add delta on a draft revision of its change, opening that revision when the node has none, and removes the field;
- drops `conflicts` from revision files and gives each such revision state `draft` with the conflicting parts listed in `live_changed` (§4.5); drops `reason` and `split_into`; extends `base` with the edge and claim hashes;
- removes `revisions`, `churn`, `churn_behavior`, `churn_wiring`, `churn_at`, `split_at`, `split_into`, and `added_claims` from live files;
- renames the headings `## PRD / Execution Logic` (also `## Execution Logic`, `## PRD`) to `## Behavior` and `## Shared Substrate Spec` to `## Contract`, in live and revision files, leaving the text as it is;
- removes the default checklist items `spec`, `impl`, and `verify` from open slots, and a checklist section left empty; removes kind tags (`build`, `review`, `deploy`) from the remaining items, keeping their ids;
- deletes `attachments/` folders that hold nothing but `.gitkeep` and an `## Attachments` section that holds no link; a folder with real files is left in place and listed in `leftovers` for the user to move;
- deletes `confirmed.json` files; the change log starts empty;
- removes the config blocks `hotspots`, `fan_out`, `fan_in`, `search`, `replies`, and `tests`;
- lists in `leftovers` every rule check that is not a command check (§3.5); the check fails on each until it is rewritten or removed.

Node text is otherwise left alone: an existing node meets the behavior-only gates (§3.3) the next time it is revised.

### 1.4 File ownership

Interaction, Interface, and Foundation nodes declare the files they own in server-owned frontmatter `implements: string[]`, written only by `set_implementation_files`. Entries are repo-relative POSIX paths: exact files, directories ending in `/` that own everything beneath, or **glob claims** (`*` and `?` within one path segment, `**` any depth; `[` and `]` are literal). Paths MUST NOT contain `..` or lie under `mindplan/`. Queries and the check expand directories and globs to the files on disk; exclusivity is judged per expanded file.

| Node type | Ownership |
|---|---|
| Interaction | Declared files: domain logic, view-model, and the exportable surface (UI: mountable view; CLI, MCP, webhook, cron: handler) |
| Interface | Declared files: mounts and wires Interactions; MUST NOT own screen bodies or core domain |
| Foundation | Declared files: shared substrate by `role` (§2.2) |
| Capability, Bug | None. A Bug's fix lands in the affected node's files |

- **An owner is started or shipped.** A claim is ownership only while its slot is being built (`in-progress`) or shipped. The claim of a plan (`draft` or `ready`) reserves nothing and covers nothing (§8.2 Coverage): code on disk needs an owner that has started, unless it is an accepted unmapped file (§1.8).
- **Revisions hold a delta.** A revision holds its claims as a delta against live (`implements_add` / `implements_remove`, §6.2); its claim list is live with that delta applied, and `ship` writes it to live. A live entry is **released** under change C when C's revision removes it, so another member of C may claim it; the release takes effect once that revision is being built.
- **Exclusivity.** A file has at most one owner among shipped nodes and slots in progress. A file released by a revision in progress may be claimed by another slot of the same change. `set_implementation_files` rejects a claim on a file that a shipped node or another slot of the same change already claims, unless a revision of that change releases it. Plans of different changes may overlap, and the second to start is `Blocked:` (§5.2 Rule 3).
- **Presence.** At `ship` the claim list MUST be non-empty and every entry MUST exist on disk. While building, claims may name paths that do not exist yet.
- **In-place additive claims.** A shipped node's live list changes only through a revision, except an additive change that `set_implementation_files` writes in place. A folder F is **dominated** by node N when N's live claims include at least one existing file directly in F and no other active node claims F or a path under it. A change is additive when every old entry is kept or covered by a new directory entry, each new entry is an exact file in a folder N dominates or a directory N dominates, and no new entry reaches a migration or schema file (config `decisions.schema_files`) or an unmapped file (§1.8). Anything else is `Blocked:` and names `open_next`.
- **Attributed files.** Some frameworks keep every migration in one folder owned by the composition root, while each schema change belongs to another node's revision. `set_implementation_files({ node_id, attributed })` lists exact files the slot adds in another node's claimed folder. That node keeps ownership; the decision gate (§5.3) and the blast radius count the files with the slot that added them. Ship drops the list.
- Agents MUST implement only in files their node claims. Cross-cutting reuse goes through Foundations.

### 1.5 Config (`mindplan/config.json`)

A missing config means `sources: ["src/**"]`, `exclude: []`. A present config MUST be a JSON object with `sources` and `exclude` arrays; every other key below is optional. An unknown key in a settings block, or an invalid value, makes the config invalid: loading it is `Blocked:` and the check fails at once. Agents change it only with `patch_project` (§9.4).

| Key (default) | Valid value | Meaning |
|---|---|---|
| `sources` (`["src/**"]`) | list of globs | The source universe: every matching git-visible file outside `mindplan/` needs an owner (§8.2), unless it is an accepted unmapped file (§1.8) |
| `exclude` (`[]`) | list of globs | Paths taken out of the universe |
| `base` (the repository's default branch) | list of branch names | The branches work is developed against. The check compares with one of them (§8.3) |
| `decisions.blast_radius` (`5`) | non-negative integer | Dependents above which a revision is decision-worthy (§5.3) |
| `decisions.schema_files` (`**/migrations/**`, `**/migration/**`, `**/*.prisma`, `**/schema.sql`, `**/structure.sql`, `**/db/schema.rb`) | list of globs | Migration and schema files a revision may not claim without a decision |
| `shape.body_budget` (`6000`) | positive integer | The most characters a node body may hold when it moves to `ready` or ships (§3.3) |
| `rule_checks.commands` (`"off"`) | `"off"`, `"local"`, `"always"` | When the check runs rules' command checks: never; only outside CI (`CI` unset); always |

### 1.6 Ownership split and import rules

**An Interaction owns the behavior surface. An Interface only mounts or wires it.** An Interaction MUST NOT own app routing, shell chrome, or navigation between Interactions. An Interface owns routes and entry, providers, guards, thin mounts, and shared chrome, and MUST NOT reimplement behavior that belongs in a node it `exposes`. There is one Interface per actor surface, not one per screen or tab.

**Import matrix.** A node's files may import another node's files only as below. Every other such import is illegal; the check and the ship gate report it with its fix (§8.2).

| Importer | May import files owned by |
|---|---|
| Interaction | Foundations it reaches through `depends_on` |
| Interface | Foundations it reaches through `depends_on`; Interactions it `exposes` |
| Foundation | Foundations it reaches through `depends_on`; Interfaces it `mounts`; if it is an Assembler, Interfaces and Interactions that `depends_on` it |

- "Reaches through `depends_on`" is transitive, but the walk stops at an Assembler: a node reaches the Assembler, not the Assembler's own dependencies.
- **Assembler.** A Foundation whose role is `assembler` is a composition root for its dependents: it may import any Interface or Interaction that `depends_on` it, with no edge of its own.
- **`mounts`.** Any Foundation may import exactly the Interfaces it `mounts` (a template registry, a route dispatcher). The edge permits those imports and nothing else.
- **Test files.** A file that node A's `tests` list covers and that looks like a test (a `*.test.*` or `*.spec.*` name, or a `__tests__`, `test`, or `tests` path segment) MAY import files owned by A and by A's direct dependents (nodes with a `depends_on`, `exposes`, or `mounts` edge to A) with no edge of its own.
- **View.** A file is judged under its owner's edges: a shipped owner's live edges plus the edge deltas of its revisions in progress; a node in progress under its own edges.
- **Unowned files and known violations.** An import is judged only when both files have an owner, so an unmapped file that no started node claims (§1.8) is neither an importer nor a target. An import that breaks the matrix is not reported while it is an accepted known violation (§1.8).
- **What is read.** The import rule reads the imports of `.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, and `.cjs` files that name their target in a plain string (`import … from`, `export … from`, `import "…"`, `import("…")`, `require("…")`): relative specifiers, and specifiers that start with `@/`, through the `paths` of the project root's `tsconfig.json`. Any other specifier is taken for a package name and is not judged, a workspace package and an alias with another prefix included; neither is an import in any other language. In such code no import is reported and none can be a known violation.

**Shared routes.** In a product with several templates, a route family (a route folder below a router root, cut after its last static segment) has one owner: the Assembler owns routes that dispatch to whichever template is active, and a template's Interface owns only routes that exist for that template alone. The check warns, and never Blocks, when one family's route files have more than one owner.

### 1.7 Graph cache

The server caches parsed node records, in memory per process and in `.mindplan-cache/graph.db` at the project root. The cache is derived: the `.mdx` files stay the only source of truth, and a load MUST return what parsing every file would return. `.mindplan-cache/` is gitignored, never in `changed_files`, never part of the universe, and safe to delete. Within one tool call a later load reuses the call's earlier load for every node folder the server has not written since. `MINDPLAN_GRAPH_CACHE=off` turns the cache off for one process.

### 1.8 Unmapped files and known violations

A repository that had code before its graph cannot give every file an owner, or make every import follow an edge, on the day it starts. Two lists in the planning tree say what is tolerated until that code is mapped. Only the server writes them, each holds one entry per line, sorted, and neither can let new code in: an entry counts only when the base commit already had what it names. A project that never recorded anything has neither file, and the check is exactly as strict as without this section.

**The base commit** is the merge base with the branch the check compares with (§8.3). When there is no such branch (on the base branch itself, or when no base branch resolves) it is the current commit, and only the working tree counts as new: what is committed there is what the base commit had. Outside git there is no base commit: every entry of both lists counts, and the check says so in an info line. A project whose default branch is neither `main` nor `master` sets config `base` (§1.5), so that its branches are measured against it.

**Unmapped files** (`mindplan/unmapped.txt`): one repo-relative path per line.

- A listed file in the source universe needs no owner (§8.2 Coverage) while it is **accepted**: it exists at the base commit and, there, it was already listed, or lay outside the source universe, or no list existed yet. A listed file that is not accepted is judged as if it were not listed, and its Coverage line says why.
- `patch_project({ unmapped: "record" })` (§9.4) writes the list: every file in the source universe that has no shipped owner and would be accepted. A file the branch adds can never be listed: it needs a node, and a moved or renamed file is such a file. A project records once when it starts, and again in the call that widens `sources`: the record has to reach the base branch together with the wider universe, because a file the base commit already had in its universe and did not list can never be listed.
- A file leaves the list when a node that claims it ships (§9.4 `update_node_status`), or when it is gone from disk. While the node that claims it is a plan or is being built, the file stays listed, so a plan that is discarded leaves the check green.
- An unmapped file is claimed by a node that has not shipped, or by a revision. An in-place additive claim (§1.4) on it is `Blocked:`: code that predates the graph is mapped by a node whose text says what it does.
- A listed file that no started node claims has no owner, so the import rules (§1.6) judge neither its imports nor imports of it. From the start of the node that claims it its imports are judged, though it stays listed until that node ships.

**Known violations** (`mindplan/violations.txt`): one line per import, `<importing file> -> <imported file>`, both repo-relative.

- An import that breaks §1.6 is not reported while it is listed and **accepted**: the importing file's content at the base commit already has an import that resolves to the imported file, and the imported file exists there. The specifiers of that content are resolved against the files and the `tsconfig.json` of the working tree. This holds wherever the import rule is judged: the check, the claim reply, and the ship gate. A listed import that is not accepted is reported like any other, and the line says why.
- When the base commit is the current commit itself (above), what it holds says nothing about what is new. A listed import is then accepted only if that commit already listed it, or one of its two files had no shipped owner there (a file that is being mapped now): mapping can record what it finds, and making the model of mapped code stricter is recorded from a branch.
- So code cannot add a violation between two files that have owners. An import to or from an unmapped file is not judged when it is written (§1.6); it is first judged when that file gains an owner, and the base commit then has it, so it can be listed. The list grows only when more code is mapped or the model is made stricter, and each entry is one place where the code does not yet follow the model. An entry names two paths: moving either file ends it.
- `set_implementation_files({ node_id, known_violations: "record" })` (§9.4) rewrites the entries that touch the node's claimed files: each of the node's import violations that would be accepted is listed, and its other entries are dropped. Nothing else records a violation.
- An entry stops counting when the import is gone from the code, or when an edge or a claim makes it legal. It is dropped the next time the list is recorded for a node whose files it touches, and on any record call once one of its files is gone from disk. Until then the check warns (§8.3) while both files still have an owner.

Reading either file skips blank lines and the marker lines of a git merge conflict, so both sides of a conflict are read. The conflict itself fails the check (§8.2 Graph) until a record call rewrites the file.

---

## 2. Entity Taxonomy

The type names are the vocabulary in tool calls, in prose, and with the user. README, playbook, and skills MUST use them and no synonym.

### 2.1 Types

| Type | Question | Closest established term | Definition and rules |
|---|---|---|---|
| **Capability** | What does the product do? | Business capability, bounded context | A permanent boundary for related behaviors, named in domain language ("Billing"). Executes no code and has no outgoing edges. Its state is computed (§4.4). A tech layer (`Frontend`, `API`) MUST NOT be a Capability. |
| **Interaction** | What can someone do? | Use case | A self-contained behavior initiated by any actor ("Split the check"). MUST `belongs_to` at least one Capability and `depends_on` at least one Foundation. MUST NOT `depends_on` another Interaction. MAY `leads_to` other Interactions. Size test: one actor goal, nameable as verb + object without "and", shippable on its own. |
| **Interface** | Where do they do it? | Driving adapter, C4 container | How an actor enters Interactions: one per actor and delivery mechanism (a POS app, a CLI, MCP tools), not one per page or command. MUST `exposes` at least one Interaction. MAY `depends_on` Foundations. Owns no domain logic or screen bodies. |
| **Foundation** | What does it all run on? | By role: composition root, infrastructure, UI kit, driven adapter | Shared substrate with no standalone behavior. Consumed through `depends_on`. Shared state between Interactions MUST live in Foundations. |
| **Bug** | What's broken? | Defect | A defect in one or more Interactions, Interfaces, or Foundations, linked through `affects`. Own lifecycle (§4.2). |

Agents classify new work by the first check that matches: something the product does, in domain language → Capability; a behavior an actor initiates → Interaction; how an actor enters it → Interface; shared code or UI with no standalone behavior → Foundation; broken behavior on an existing node → Bug. Agents MUST define the Capability first: when a requested Interaction maps to no Capability, the agent refuses and asks the user to define one. The same behavior reached from two surfaces is one Interaction with two `exposes` edges, not two Interactions.

### 2.2 Foundation roles

Every Foundation has one `role` in its frontmatter. `create_node` requires it.

| Role | Owns | Examples |
|---|---|---|
| `assembler` | The framework or runtime that composes Interactions and Interfaces into a deployable surface | `f-nextjs`, `f-vercel-cron` |
| `infra` | Persistence, messaging, storage, compute plumbing, observability, shared state | `f-db`, `f-queue`, `f-auth` |
| `design-system` | Tokens, typography, theme, layout primitives, dumb presentational UI | `f-design-system` |
| `adapter` | Third-party SDKs and protocol wrappers at a boundary | `f-stripe`, `f-resend` |

No role owns product behavior (Interactions) or entry wiring (Interfaces). When unsure between Assembler and Infra, choose Infra.

### 2.3 Identifiers and names

Node ids MUST match `^[a-z0-9][a-z0-9-_]*$` and are unique across all types. Recommended prefixes: `c-`, `f-`, `i-`, `if-`, `bug-`. A node keeps its id for life (§4.5). The `title` is the stable name: a verb phrase for an Interaction, a short noun phrase otherwise. The `description` says what the node is or does now, in at most 300 characters.

### 2.4 Edges

An edge is a directed triple `(source, target, type)`, stored on the source (§7).

| Edge type | Legal shape | Meaning |
|---|---|---|
| `belongs_to` | Interaction → Capability | Membership. An Interaction MAY belong to several Capabilities. |
| `depends_on` | Interaction, Interface, or Foundation → Foundation | The source stands on the target and may import it (§1.6). Gates no ship (§4.3). |
| `exposes` | Interface → Interaction | Entry: how an actor reaches the Interaction. |
| `mounts` | Foundation → Interface | Composition root: the Foundation may import the Interface's files. Adds no dependency. |
| `leads_to` | Interaction → Interaction | Navigation hint. Not an implementation dependency; cycles allowed. |
| `affects` | Bug → Interaction, Interface, or Foundation | Defect. An open Bug makes a shipped target `unstable` (§4.4). |

Link validation: every other shape is `Blocked:`; no self-links; no duplicates; both ends exist; the `depends_on` graph stays acyclic, judged under the change being written (live with that change's deltas applied) and asserted again when a revision ships.

Two terms used throughout (the glossary, §0.3, has the rest): a node is **active** unless it is `cancelled` or `deprecated`, or a Bug that is `resolved` or `wontfix`. A node's **dependents** are the active nodes with a `depends_on`, `exposes`, or `mounts` edge to it. Its **reach** is its dependents followed transitively, except that the walk does not go on from a node it reached through `mounts`: what depends on a mounting Foundation relies on that Foundation, not on the Interfaces it mounts. A node reached through `depends_on` or `exposes` as well is followed as usual. `get_blast_radius`, the Reopen refusal (§4.5), and the blast radius trigger (§5.3) count the reach.

---

## 3. What a Node Says

### 3.1 Behavior, not implementation

A node's body describes what the node does and guarantees, in terms a stakeholder could check: who does what, what triggers it, what they get, and the acceptance criteria as something observable. A Foundation says what it provides to its dependents and what it guarantees, not how.

A body MUST NOT describe implementation: file names, functions, markup, styling, or the exact wording of copy. Those live in the code. Architecture is not prose either: it is the node's type and role, its edges, its file claims, and the import rules (§1.4, §1.6), which the server enforces.

So most code changes leave the node's text as it is:

| The change | What the node needs |
|---|---|
| Behavior, acceptance criteria, edges, or role | A revision (§4.5) |
| Copy, labels, colors, styling, layout, a refactor, a rename, performance, a fix that restores the described behavior | No revision. The node records a confirmation under the change (§3.7, §8.2 Changed files) |
| The node's own wording | A text fix in place (`reason: "text"`, §9.4) |

`<id>.mdx` describes the node as it is in the repository now. It is not a changelog, and a revision is the node's whole next text, not a diff (§4.5).

### 3.2 Required sections

`create_node` scaffolds `<id>.mdx` with a `# <title>` line, the description, and these level-2 sections holding placeholder text:

| Type | Scaffolded sections |
|---|---|
| Capability | `Overview` |
| Foundation | `Purpose`, `Contract`, `Acceptance Criteria` |
| Interaction | `Purpose`, `Actor & Trigger`, `Inputs & Outputs`, `Behavior`, `Acceptance Criteria` |
| Interface | `Purpose`, `Kind`, `Spec`, `Acceptance Criteria` |
| Bug | `Summary`, `Repro Steps`, `Expected / Actual`, `Fix Checklist` |

<!-- shape-table:start -->
| Type | Required sections | Checked when moving to |
|---|---|---|
| Foundation | `## Purpose`, `## Contract`, `## Acceptance Criteria`, and a `role` (frontmatter, or a role tag starting the description) | `ready`, `ship` |
| Interaction | `## Purpose`, `## Actor & Trigger`, `## Behavior`, `## Acceptance Criteria` | `ready`, `ship` |
| Interface | `## Purpose`, `## Kind`, `## Spec`, `## Acceptance Criteria` | `ready`, `ship` |
| Bug | `## Summary`, `## Repro Steps`, `## Fix Checklist` with a checkbox | `resolved` |

A required section must not be empty or hold only `create_node` placeholder text. Capabilities have no required sections.
<!-- shape-table:end -->

The server holds this table as one constant; this section and the `define-entities` skill embed the copy generated from it.

### 3.3 Gates on the text

When a slot (a node that has not shipped, or a revision) moves to `ready`, and again when it ships, the server checks its text and fails with one `Blocked: Minimum Territory Shape. …` that lists **every** gap at once:

1. **Shape.** Every required section is present and written (§3.2); a Foundation has a role.
2. **Description.** It is not empty, not the title repeated, and at most 300 characters.
3. **No file paths.** The body of a Foundation, Interaction, or Interface names no file: no inline code span or link target that is the path of a file in the repository or an entry some node claims. Files belong in claims.
4. **Size.** The body is at most config `shape.body_budget` characters (§1.5), `## Rules` not counted.

A description-length, file-path, or size gap says why its gate exists. When the block includes a file-path or size gap, it also says how to fix the text: why a node describes behavior, a before and after, the whole-section rewrite call, and where cut detail goes (a code comment in a claimed file, or a test). A reply that lists several blocked nodes gives that advice in full once and points to it from the others.

A Bug is checked for shape only, when it moves to `resolved`. The gates judge the slot that moves, so a node shipped before this specification meets them the next time it is revised. `create_node` and a node reply (§9.3) return `shape`: each required section marked `present`, `missing`, or `stub`, while the node has a gate ahead.

### 3.4 Checklist

A slot MAY hold a checklist: Markdown task-list items (`- [ ]` open, `- [x]` done) in a `## Atomic Ops` section, each a unit of work someone chose to track. A build node has no default items, and there are no item kinds.

- An item MAY end with a tag `{#<id>}`: a lowercase slug, unique in the slot, stable when the wording changes. `patch_node_territory` adds items (`add_checklist_items`) and ticks them by `id` or exact text (`toggle_checkboxes`).
- An item done differently, or one that does not apply, is closed with an annotation, never reworded: `— note: <text>` or `— n/a: <reason>`. Both count as done; an `— n/a:` with no reason counts as open.
- **Completion Check.** A slot MUST NOT ship while it holds an open item, and a Bug MUST NOT move to `resolved` while its Fix Checklist does. The rejection gives the count. No other state looks at the checklist.
- **Only unshipped slots hold one.** Every ship removes the checklist section from the shipped `<id>.mdx`: a node shows its current state, and git keeps the ledger.
- **Bugs.** A Bug's `## Fix Checklist` is scaffolded with three items (root cause identified, fix implemented, regression test added) and is never removed.

### 3.5 Rules

Any node MAY carry **node rules**: standing constraints for the work in that node's territory, stored as a `## Rules` section in its `<id>.mdx`. An empty rule set has no section.

- **Single writer.** Only `patch_node_territory({ node_id, rules })` writes the section. Rules are not part of a revision: they are written to the live file, never need `open_next`, and every open revision reads them.
- **No inheritance.** A node's rules apply to work on that node and reach the agent only with that node (§9.3). Nothing is inherited along `belongs_to`, `depends_on`, or `affects`. A node reply lists each linked node with its rule count, so the agent can ask for them.
- **Enforced by delivery.** A write on a node that has rules is `Blocked: Orientation` until those rules reached the session (§9.2). A node with no rules is never gated. No transition reads rule text.
- **Command checks.** A project rule or a node rule MAY carry one or more machine checks: indented continuation lines under its bullet, each `check: {"command": "<cmd>", "expect_exit": <integer, default 0>}`. The integrity check runs the command in the project root through the shell (120 s timeout) and fails with `Blocked: Rule check: <project | node-id> — "<rule>" check <json>: exit <code>` and the last 20 output lines. Commands run only as config `rule_checks.commands` allows; skipped ones add one `Info: rule checks: …` line. A check line that is not valid JSON or names anything but `command` and `expect_exit` is refused when the rule is written, and fails the check if it reaches the graph another way.

### 3.6 Tests

A Foundation, Interaction, or Interface lists the tests that verify it in `tests`: files, directories ending in `/`, or globs, written with `set_implementation_files` (§9.4). A link is evidence, not ownership: several nodes may list one file, and the test file itself is owned through some node's claims.

MindPlan does not run tests. It reports which are relevant:

- a node reply lists the node's own linked tests;
- `get_blast_radius` lists the tests of everything a node or a change reaches;
- the check reply lists the tests of the nodes the branch touched (§8.3).

A `tests` entry of a shipped node that matches no file fails the check (§8.2). A node that ships with no linked tests gets a warning in the ship reply; the check warns the same for a slot in progress.

### 3.7 Change log

Each Foundation, Interaction, and Interface keeps a **change log** beside its live file: one small file per change that touched it after its first ship, `log/<change>.md` (§6.4). It answers one question for the next agent that wants to reopen the node: how often has this node changed, and why.

| Kind | Written when | The reason |
|---|---|---|
| `revised` | a revision that changed text or claims ships | the `why` given to `open_next` |
| `linked` | a revision that changed only edges ships | written by the server: the edges added and removed, then the `why` when the revision has one |
| `touched` | a confirmation is recorded: the node's files changed, its behavior did not | the confirmation's note |

- A confirmation is `patch_node_territory({ node_id | node_ids, confirm: { change, note } })` on shipped nodes. It covers the node for that whole change: later edits under the same change need no second one. Work that belongs to no planned change, such as a plain refactor, names one with a fresh slug (for example `refactor-split`).
- One file per change, so two branches adding entries never collide. Writing an entry for a change that already has one replaces it, except that `revised` and `linked` are never replaced by `touched`, and a `linked` entry that replaces a `touched` one keeps the confirmation's note after its own reason.
- At most 10 entries are kept per node; writing an eleventh deletes the oldest by date.
- The log is not part of the node record, is never hashed as a live change (§4.5), and starts empty.
- It is shown where the decision to reopen is made: in the `Blocked: Reopen` message (§4.5).

### 3.8 Decisions

A node MAY carry **decision records**: why its design looks the way it does, so a later agent does not simplify it back into the problem it avoided. Each is one file `decisions/<decision-id>.md` (§6.3), written only by `record_decision`.

- **Revision-bound.** On a shipped node with an open revision of the call's change, the file is written to that revision's `decisions/`; a ship moves it to the node's folder and a discard deletes it. Otherwise it is written beside the live file. Recording never changes state or readiness.
- **Status is computed.** A decision is `superseded` while a decision held by a node that is not `cancelled` names it in `Supersedes`, and `active` otherwise. Changing a shipped decision means recording a new one that supersedes it; the old one stays listable.
- **Rewritten only while it is open work.** A decision is not history yet while the change that recorded it is open: `record_decision` on its node with its `id` then rewrites the file whole, where it sits, with the call's fields and today's date (a call that gives no `change` keeps the record's), and the result says `rewritten`. A decision is open work when its file is
  - in an open revision's `decisions/`;
  - beside a Foundation, Interaction, or Interface that has not shipped;
  - beside any other live file (a shipped node, a Capability), while the record's change id still names a change with a member (an open revision of it, or an unshipped node carrying it) and the record is dated on or after the day that change started.

  Any other decision of the node is never rewritten: the call is `Blocked:`, says why the record is no longer open work, and names `supersedes`. An id held by another node is `Blocked:` as taken.
- **Ids** are unique across the graph.
- **No inheritance.** A node reply carries the node's own active decisions. Those of linked nodes are read from those nodes.
- The decision gate (§5.3) reads them.

### 3.9 MDX

Node files are MDX: JSX MAY appear in a body, and every rule ignores it. The server reads only YAML frontmatter and Markdown, so a checklist item counts only as a Markdown task-list item, and a missing or broken component never blocks a transition. In a body, comments use `{/* … */}`.

---

## 4. Lifecycle

### 4.1 Build pipeline (Foundation, Interaction, Interface)

| State | Meaning | The check sees it as |
|---|---|---|
| `draft` | A plan being written | a plan: invisible (§8.1) |
| `ready` | A plan that passed its gates and is waiting to be built | a plan: invisible |
| `in-progress` | Being built, or built and waiting for review or merge | being built |
| `stable` / `unstable` | Shipped. Computed, never set (§4.4) | shipped |
| `cancelled` | Abandoned before ship; terminal | retired |
| `deprecated` | Retired after ship; terminal | retired |

| From \ To | draft | ready | in-progress | shipped | cancelled | deprecated |
|---|---|---|---|---|---|---|
| **draft** | — | ✔ | ✘ | ✘ | ✔ | ✘ |
| **ready** | ✔ | — | ✔ | ✘ | ✔ | ✘ |
| **in-progress** | ✘ | ✔ | — | ✔ (`ship`) | ✔ | ✘ |
| **stable / unstable** | ✘ | ✘ | ✘ | — | ✘ | ✔ |

A revision of a shipped node walks the same `draft → ready → in-progress → ship` in its own file (§4.5); the live node stays shipped meanwhile.

- **Ready.** A plan moves to `ready` when its links are complete (§5.2 Rules 1 and 2) and its text passes the gates (§3.3).
- **Start.** Moving to `in-progress` makes the slot an owner of its claims (§1.4). Code for a node is written after this move: a file on disk that only a plan claims fails the check (§8.2), unless it is an accepted unmapped file (§1.8): a plan may claim code that predates the graph.
- **Ship.** `update_node_status(..., "ship")` from `in-progress` sets `shipped_at` and computes `stable` or `unstable`. The ship gates are in §5.2 Rule 5. A ship takes every file that gained a shipped owner off the unmapped list (§1.8).
- **No review state.** MindPlan requires no reviewer, approval, or PR. A node waiting for review stays `in-progress`; the agent ships it when the work is done and a merge is requested. A project MAY add review through host tooling or its project rules.
- **Readiness reset.** `ready` is a judgment about a contract. A contract write to a `ready` slot moves it back to `draft`, and the result says so (`readiness_reset`). Contract writes are: title, description, role, body text, added checklist items, a changed claim list, and an edge written to the slot. Ticking an item, a change id, rules, linked tests, aliases, and decisions are not.
- **Cancel.** `cancelled` abandons a node that never shipped. It is `Blocked:` while an active node `depends_on` it, an active Foundation `mounts` it, or a shipped Interface `exposes` it (§4.3).
- **Deprecate.** `deprecated` retires a shipped node and deletes its open revisions. Its claims on files still on disk fail the check as leftovers (§8.2).
- **Force unship.** Recovery from a mistaken ship, through the CLI only (§10).

### 4.2 Bug lifecycle

A Bug is created `open`: `open → triaged → fixing → resolved`, or `wontfix` from `open`. A Bug may retreat to `open` from `triaged` or `fixing`. `resolved` and `wontfix` are terminal. A Bug needs an `affects` edge to be triaged or fixed (§5.2 Rule 6) and a complete Fix Checklist to reach `resolved` (§3.4). An **open Bug** is one in `open`, `triaged`, or `fixing`.

### 4.3 Shipping does not wait on dependencies

A node MAY ship while the nodes it `depends_on` or `exposes` are unshipped, in any state, `draft` included. A finished Interface need not wait for a Foundation that is still being built.

- The Capability says so: it reads `evolving` while shipped work in it rests on something unshipped (§4.4).
- A dependency that a shipped node rests on MUST NOT be cancelled: `cancelled` is `Blocked:` on it, naming the dependents (§4.1).

### 4.4 Computed states

**Stability.** After `ship`, a node's `state` is `stable` when no open Bug `affects` it and `unstable` when one does. It is recomputed after Bug status changes, `affects` writes, and ships, and is never set by hand.

**Capability state.** A Capability's state is computed from its member Interactions (those that `belongs_to` it) and persisted to its frontmatter when it changes. Let `S` be the members that have shipped, and `P` the members **still building**. A member is still building when any of these hold:

- it has not shipped and is `in-progress`;
- it has shipped and has a revision `in-progress`;
- it has shipped and rests on something unshipped: it, or a shipped Interface that `exposes` it, `depends_on` (directly or transitively) an active Foundation that has never shipped;
- it has not shipped while a shipped Interface `exposes` it.

| State | Condition | Reading |
|---|---|---|
| `evolving` | `S > 0` and `P > 0` | Live and still being built |
| `stable` | `S > 0` and `P = 0` | Live and untouched |
| `incubation` | `S = 0` and `P > 0` | The first build |
| `draft` | `S = 0` and `P = 0` | Resting |

Bugs and Interfaces do not count. Plans (`draft`, `ready`) and retired members count toward neither.

### 4.5 Revisions

A Foundation, Interaction, or Interface keeps its `id` for life: there is no successor node and no relinking of dependents. A shipped node changes through a **revision**: one open change to it, stored at `revisions/<change>/<id>.mdx` (§6.2). A node MAY hold several open revisions, at most one per change id, so phases of a plan can each hold their own. **Live** is the node's `<id>.mdx`. A revision's title, description, role, and body are its own whole text; its edges, claims, and tests are deltas against live. Live keeps serving while any revision is open.

**Reopening is refused first.** `open_next({ node_id, change })` on a shipped node validates the call (the node is a shipped Foundation, Interaction, or Interface; `change` is given; the node has no open revision of that change, or only one opened by linking) and then, without `force`, opens nothing:

```
Blocked: Reopen: "<id>" is shipped and <N> node(s) depend on it, <D> directly. Before you reopen it:
1. Can this be additive? A new node that depends_on "<id>" leaves it closed.
2. If it keeps being reopened for new features, refactor it first: split out the part that changes, or invert the dependency (get_spec({ topic: "refactoring" })).
Recent changes to "<id>":
- <date> <change> (<kind>): <reason>
If it must change, call open_next again with force: true and why.
```

- The message lists the node's log entries, newest first (at most 10 are kept, §3.7), or says there are none. `<N>` counts the active nodes in the node's reach and `<D>` its dependents (§2.4). It is the same whether the revision is being planned or built: planning is the best moment to choose an additive design.
- `open_next({ node_id, change, force: true, why })` opens the revision. `why` is one sentence, at most 200 characters, stored on the revision and logged when it ships. `force` is accepted only after this session received the refusal for that node and change; passed on a first call, it is refused the same way.
- **Several nodes.** `open_next({ node_ids, change })` (up to 20, instead of `node_id`) validates every node before it refuses or writes anything. The refusal gives the advice once, then each node's two dependents counts and change log, and records the refusal for every node in the list. The retry with the same list, `force: true`, and one `why` opens a revision on each; if any node in the list was not refused in this session, the whole list is refused again. A per-node `title` or `description` is refused with `node_ids`. If opening any node of the list fails, the call puts back every revision it already wrote and is refused, so the graph is as it was.
- The tool description MUST say in one sentence that reopening a shipped node is the exception and a new node that depends on it is preferred.

The server judges nothing here and counts nothing. It guarantees that the agent sees the advice and the node's history at the moment of choice.

**Opened by linking.** `link_nodes` with a `change`, on a shipped source that has no revision of that change, opens a draft revision of it and writes the edge there as an add delta. This is not refused: an edge to a new node is the additive case. Such a revision has no `why` and takes edge writes only. A text or claim write to it is `Blocked: Reopen`, as above; `open_next({ node_id, change, force: true, why })` then records the `why` on the open revision and lifts the limit.

**While open.** The pipeline moves and the rules of §5.2 apply to the named revision's own state, text, and effective edges under its change, not to live and not to the node's other revisions. Every gate on a slot of change C judges the graph under C: each node that has a slot of C being built, or moved by the same call, is read with that slot applied; every other node is read live. A plan of C is not applied, exactly as in the check (§8.1), so a slot cannot start or ship on something only a plan provides.

**Live change.** A revision records in `base` a hash of each part of live it started from: `title`, `description`, `role`, each level-2 body section (and the text above the first one), the outgoing edge lists, and `implements`. Rules, linked tests, aliases, and the log are not hashed. Live **changes under** a revision when a hashed part no longer equals `base`: a sibling revision shipped, live was written in place, or a git merge brought another version. The revision is then **stale**:

- It is `draft`, whatever state it held, and carries `live_changed`: the parts of live that changed (`title`, `description`, `role`, `section:<heading>`, `edges`, `implements`).
- Parts the revision never touched take the new live text. A part both changed keeps the revision's text. Its edge and claim deltas are trimmed against the new live: an add that is already live, and a remove that is no longer live, drop. `base` then moves to the new live.
- Nothing is refused and no conflict is recorded. The agent re-reads live, updates the revision where `live_changed` points, and moves it to `ready` again; that move clears `live_changed`. Ticked checklist items stay ticked.
- When the server itself writes live, it does this to every open revision of that node and reports each as `reset: [{ change, live_changed }]`. A revision made stale outside the server (a merge) is detected on read by comparing `base` with live: it reads as stale at once, and the carry is written the next time the revision is written or moved.

A stale revision cannot start or ship until it has been through `ready` again, so a revision that ships was written against the live text it replaces.

**Ship.** For a revision in `in-progress`, after the ship gates pass under its change (§5.2 Rule 5), the server:

1. writes the revision over live: its title, description, role, and body; live's edges, claims, and tests with its deltas applied; fresh `updated_at` and `shipped_at`; `stable` or `unstable`; no checklist section;
2. moves its decision files to the node's `decisions/` and writes its log entry (§3.7);
3. deletes `revisions/<change>/`;
4. resets the node's other open revisions (Live change, above).

**Discard.** `update_node_status({ node_id, change, new_status: "discard" })` deletes one open revision with its decisions; live and the node's other revisions are unchanged. With `scope: "change"` it drops a whole change: its open revisions and its never-shipped nodes with their decisions. It is `Blocked:`, writing nothing, while a node that stays points at one that goes.

**Retire.** `deprecated` on a node with open revisions deletes every revision folder.

### 4.6 Refactoring a node that keeps changing (guidance)

A node reopened by one feature after another has a missing extension point. Two refactors close it:

- **Split.** The node changes its own behavior for several features: it has more than one reason to change. Move the part that changes into its own node. A Foundation splits into Foundations it then `depends_on`; an Interaction into Interactions of the same Capability that share state through Foundations; an Interface into the Interactions it `exposes`.
- **Invert.** Each change only wires the node to one more node (a menu that lists every feature, a job that must know every record type). Put the list on one registry Foundation whose only job is the list: features register with it, the node depends on the registry alone, and adding a feature no longer touches the node.

A refactor is its own change: it reopens the node once (with `force` and a `why` that says so) so that later features do not. The `plan-project` skill holds the worked examples.

### 4.7 Changes

A **change id** is a slug that ties one piece of work together across nodes. It is a label, not a record: no file describes a change.

- **Where it lives.** On each revision (its folder name), on each node that has not shipped (`change`, with an optional `change_ref` naming the branch or PR), on decisions recorded under it, and on log entries.
- **Members.** A change's members are the shipped nodes holding an open revision of it and the unshipped, active nodes carrying it. A shipped node that only records a confirmation under the change is not a member.
- **Change-wide calls.** `orient_for_work({ change })` reads every member; `get_blast_radius({ change })` merges their reach; `update_node_status({ scope: "change", change, new_status })` moves them together (§9.4).
- **End.** Shipping ends membership: the revision folder is deleted, and a first ship clears the id from `<id>.mdx`. A change-wide call on a change with no members is `Blocked:`.

---

## 5. Compiler Rules

The server enforces deterministic rules **before** any state mutation is written. The first violated rule aborts the mutation, and nothing is written for that transition.

### 5.1 Error contract

Every rejection MUST be a tool error whose text begins `Blocked: <kind or reason>`. It MUST name what tripped it, the nodes and states involved, and the call that clears it. Agents MUST treat `Blocked:` as a hard failure: fix the cause and never retry blindly, except where the message itself names the retry (`Blocked: Reopen`). Appendix A lists the kinds.

### 5.2 Rules

| # | Rule | Applies when |
|---|---|---|
| 1 | **No ghost Interactions.** An Interaction has at least one `belongs_to` to a Capability and one `depends_on` to a Foundation. | moving to `ready` or `in-progress` |
| 2 | **No ghost Interfaces.** An Interface has at least one `exposes` to an Interaction. | moving to `ready` or `in-progress` |
| 3 | **Start.** No file the slot claims is owned by a shipped node or by another slot in progress, unless a revision of the same change that is being built, or that a scoped walk starts in the same call, releases it (§1.4). A stale revision does not start. | moving to `in-progress` |
| 4 | **Completion Check.** The slot holds no open checklist item (§3.4). | `ship`; a Bug's `resolved` |
| 5 | **Ship gate.** The text passes §3.3. The claim list is not empty and every entry exists. The check's import rule passes on imports out of the node's files and into them from other owners' files, and its exclusivity and test-presence rules pass on the node's files (§8.2). `depends_on` stays acyclic. A decision-worthy revision has a decision (§5.3). | `ship` |
| 6 | **No ghost Bugs.** A Bug has at least one `affects` edge. | a Bug moving to `triaged` or `fixing` |
| 7 | **Computed states.** A Capability's state, `stable`, and `unstable` are never set by hand. | any status call |
| 8 | **Edges.** Legal shape, no self-link, no duplicate, both ends exist, Interaction independence, and no `depends_on` cycle (§2.4). | `link_nodes`, `create_node` with edges |
| 9 | **Reopen.** A shipped node is reopened only through the refusal and `force` (§4.5). | `open_next` |
| 10 | **Cancel.** A node that others still depend on is not cancelled (§4.1). | `cancelled` |

No rule makes a ship wait for a dependency's state (§4.3).

### 5.3 Decision gate

MindPlan records decisions; it never makes or judges them. It asks for one only where a missing one is costly. A slot is **decision-worthy** when any of these hold, judged under its change:

| Trigger | Holds when |
|---|---|
| Shared contract | it is a revision of a shipped Foundation |
| Schema | its claims, or its attributed files, cover a migration or schema file (config `decisions.schema_files`) that the branch adds |
| Blast radius | it is a revision of a shipped node with more active nodes in its reach (§2.4) than config `decisions.blast_radius` |
| Edges | it is a revision of a shipped node that adds or removes a `depends_on` target |

It **has a decision** when, on or after the day its change started (the earliest `opened_at`, or `created_at` for a node that has not shipped, among the change's members), an active node recorded a decision tagged with its change id or one that lists this node in `nodes`, or the slot holds a decision of its own.

- While it is in progress, the check warns `decision: "<id>" <triggers>; record the choice and the alternative you rejected before ship.`
- At `ship`: `Blocked: Decision. "<id>" <triggers>, and no decision is recorded for it. Fix: record_decision({...}).`

### 5.4 Enforcement order

For a status mutation the server evaluates, in order: the node exists and is not a Capability → the slot is resolved (the revision of `change`, or the node's only open revision, else live; several open and no `change` is `Blocked:`; `cancelled` and `deprecated` always act on live) → the target state is legal from the slot's state (§4.1, §4.2) → the rules of §5.2 for that move → **write** → on a revision's ship, the steps of §4.5 → stability → Capability states → frontmatter. Other mutations validate, write, recompute, then synchronize frontmatter. A batch or scoped move is a sequence of such transitions (§9.4 `update_node_status`).

---

## 6. File Formats

### 6.1 Node file (`<id>.mdx`)

YAML frontmatter, then a Markdown body. MCP writes leave exactly one blank line between the closing `---` and the body.

```mdx
---
id: i-checkout-split
type: Interaction
title: "Split the check"
description: "A diner splits the table's bill and pays their own share from their phone."
state: in-progress
created_at: 2026-07-14T06:00:00.000Z
updated_at: 2026-07-14T07:00:00.000Z
change: "split-pay"
belongs_to:
  - c-ordering
depends_on:
  - f-db-core
leads_to:
  - i-tip-selection
implements:
  - src/checkout/split/
tests:
  - tests/checkout/split.test.ts
---

# Split the check

A diner splits the table's bill and pays their own share from their phone.

## Purpose

Let each diner at a table pay their own share without waiting for staff.

## Actor & Trigger

A diner chooses to split the bill on the table's open order.

## Behavior

The diner picks an even split or a split by item. Each payer gets their own payment request. The order closes when every share is paid.

## Acceptance Criteria

- Each payer sees and pays only their share.
- The order closes when every share is paid.
```

| Field | Type | Written by | Notes |
|---|---|---|---|
| `id`, `type` | string | server, at creation | Immutable. `id` MUST equal the folder name. |
| `title`, `description` | string (JSON-quoted) | `create_node`, `patch_node_territory` | On a shipped node they change only through a revision or a text fix (§9.4). |
| `state` | string | server only | §4.1, §4.2, §4.4. A revision's state is in its own file. |
| `created_at`, `updated_at`, `shipped_at` | ISO-8601 | server only | `shipped_at` is set on ship and cleared by force unship. |
| `role` | `assembler \| infra \| design-system \| adapter` | `create_node`, `patch_node_territory` | Foundation only (§2.2). |
| `severity` | `low \| medium \| high \| critical` | no tool | Bug only, optional; no rule reads it. |
| `belongs_to`, `depends_on`, `exposes`, `leads_to`, `mounts`, `affects` | string[] | `create_node`, `link_nodes` | Outgoing edges (§2.4). A revision changes all but `affects` through deltas. |
| `implements` | string[] | `set_implementation_files` | Owned files (§1.4). |
| `attributed` | string[] | `set_implementation_files` | A node that has not shipped only: files it adds in another node's folder (§1.4). Dropped on ship. |
| `tests` | string[] | `set_implementation_files` | Linked tests (§3.6). Writing it never resets readiness. |
| `aliases` | string[] | `create_node`, `patch_node_territory` | Search aliases: at most 20, each up to 60 characters. Live only. |
| `change`, `change_ref` | string | server only | A node that has not shipped only (§4.7). A first ship removes both. |

An empty list is omitted. The body is free-form within §3, except the `## Rules` section, which has its own writer (§3.5).

### 6.2 Revision file (`revisions/<change>/<id>.mdx`)

Flat, server-written frontmatter over the revision's whole proposed body. The body carries no `## Rules` section.

| Field | Notes |
|---|---|
| `id`, `type` | The node's. |
| `change`, `change_ref` | The change id, which MUST equal the folder name, and an optional branch or PR reference. |
| `state` | `draft`, `ready`, or `in-progress`. |
| `opened_at`, `updated_at` | When it was opened and last written. |
| `why` | The reason given with `force` (§4.5). Absent on a revision opened by linking, which takes edge writes only until it has one. |
| `title`, `description`, `role` | The revision's own. `role_removed: true` when it removes live's role. |
| `<edge>_add` / `<edge>_remove` | Edge deltas against live for `belongs_to`, `depends_on`, `exposes`, `leads_to`, `mounts`. |
| `implements_add` / `implements_remove` | Claim delta against live. |
| `tests_add` / `tests_remove` | Linked-test delta against live. |
| `attributed` | Files the revision adds in another node's folder. |
| `base` | The live hashes the revision started from (§4.5): `title`, `description`, `role`, one `section:<heading>` per level-2 section (`section:_preamble` above the first), `edges`, and `implements`. Each is the first 8 hex characters of SHA-1 over the text with CRLF read as LF and trailing whitespace dropped. |
| `live_changed` | The parts of live that changed under the revision since it was last `ready` (§4.5). |

Deltas are stored trimmed against live. The effective lists under the change are live with the removes applied, then the adds.

### 6.3 Decision file (`decisions/<decision-id>.md`)

One `### <id>` entry, LF line endings, a final newline. A file is rewritten only while the change that recorded it is open work (§3.8).

```md
### d-invoice-numbers-at-finalize

- Decision: Invoice numbers are assigned when an invoice is finalized, not when the draft is created.
- Alternatives:
  - Assign on draft creation (simple, but leaves gaps when drafts are deleted)
- Why: Tax law in the target markets requires gapless sequential numbering of issued invoices.
- Consequences: Drafts have no number; anything showing a draft must handle that.
- Change: invoice-finalize
- Date: 2026-03-02
- Nodes: f-invoices, i-finalize-invoice
```

`id` is `d-` followed by a slug. `Alternatives` holds at least one line. `Consequences`, `Supersedes`, `Change`, and `Nodes` are optional; `Nodes` lists every node the one decision shapes. A `Keep whole` line in a file written before this specification is ignored.

### 6.4 Log file (`log/<change>.md`)

```md
- Kind: revised
- Why: The switcher gains an Assistant entry.
- Date: 2026-12-07T14:03:11.000Z
```

`Kind` is `revised`, `linked`, or `touched` (§3.7). `Date` is the write's ISO timestamp, so a rewrite of the same change always differs from the base. The file name is the change id. Only a revision's ship and a confirmation write it. Trimming to the newest 10 never drops the entry being written.

### 6.5 Frontmatter writes

Server-owned fields, and a revision file's whole frontmatter, are written only by MCP tools, after a mutation is accepted, in every file the mutation affects: the slot that moved or was linked, each Capability whose computed state changed, and on a revision's ship the live file and each reset sibling revision.

---

## 7. Graph Assembly

There is no central graph file. The server reads the frontmatter of every `mindplan/<folder>/<id>/<id>.mdx` to assemble nodes and expands each outgoing edge array into edge triples. Each `revisions/<change>/<id>.mdx` is parsed into its node's open revisions; a revision's edge deltas join the graph's edges only when it ships, and a gate judging the revision sees them on the graph under its change.

`get_mindplan_graph` returns `{ "version": 1, "nodes": [...], "edges": [{ "source", "target", "type" }] }`. `version` is `GRAPH_VERSION`.

- Outgoing edges are stored only on the source node. Incoming relationships are derived at scan time.
- Every edge endpoint MUST be an existing node. Edge triples are unique per `(source, target, type)`.
- A revision file MUST sit beside a `<id>.mdx` of the same Foundation, Interaction, or Interface, and MUST name its folder's change.

**Views.** After every successful graph mutation the server writes a Mermaid projection of the graph to `mindplan/map.md`, and `mindplan-mcp view` renders one on demand (§10). A view is for humans and is never a second write path: frontmatter stays the only graph authority. By default a view leaves out retired nodes and closed Bugs.

---

## 8. The Check

One check holds the graph and the code together. `run_check` (§9.3), `mindplan-mcp check` (§10), the stop hook, and the push guard (§11) all run it, and it has no modes.

### 8.1 What the check sees

The check sorts every node and every revision into one of three kinds:

| Kind | Which slots | How it is read |
|---|---|---|
| **Shipped** | a `stable` or `unstable` node | its live record |
| **Being built** | a node in `in-progress`; a revision in `in-progress` | the node's record; live with the revision applied |
| **Plan** | a node in `draft` or `ready`; a revision in `draft` or `ready`, stale ones included | not at all |

**A plan is invisible.** Its claims own nothing, its edges and text are not judged, and it produces no failure, warning, or info line. A plan is judged when it moves: the gates of `ready`, `in-progress`, and `ship` (§5.2). A clash between two plans surfaces when the second one starts. A retired node is seen only by the leftovers rule.

### 8.2 Failures

| Check | `Blocked:` when |
|---|---|
| Graph | the graph does not load; a node id sits in two folders; a decision id is recorded in two files; a revision file does not parse; a file under `mindplan/` holds git conflict markers; `mindplan/map.md` is tracked by git. |
| Exclusivity | a file has more than one owner among shipped nodes and slots being built (§1.4). |
| Coverage | a file in the source universe has no owner that is shipped or being built, and is not an accepted unmapped file (§1.8). |
| Presence | a claim entry of a shipped node is missing on disk, unless a revision being built releases it; a `tests` entry of a shipped node matches no file. |
| Leftovers | a retired node still claims a file on disk that is not an accepted unmapped file. |
| Imports | an import breaks §1.6 and is not an accepted known violation (§1.8). Each line ends with its fix: the `link_nodes` call that would make it legal, or `not allowed: …` when no edge can. An import the base commit already has also names the call that records it. |
| Changed files | a shipped node's files changed on the branch and the node records nothing for it (below). |
| Rule check | a rule's command check fails, or a check line is invalid (§3.5). |

**Coverage.** `Blocked: Coverage: …` names the probable owner and the exact fix. The probable owner is the node whose claim shares the longest directory prefix with the file. When only a plan claims the file, the fix is to start that plan: move it to `ready`, then to `in-progress`. When no node has a file in its folder, the line leads with the planning duty: `A new behavior is a new node: create_node(…), then set_implementation_files(…)`. A file that could be recorded as unmapped (§1.8) also names `patch_project({ unmapped: "record" })`, and a listed file that is not accepted says why. When more than 20 uncovered files could be recorded as unmapped, the check reports those with one lead line that gives the counts and one line per folder (the first two path segments, at most 20 folders), in place of a line per file. Every other uncovered file keeps a line of its own.

**Changed files.** The graph must record every change to shipped code. For each shipped node whose claimed files include a path changed against the base (§8.3), one of these MUST hold:

- it was not shipped at the base: its first ship on the branch records the files;
- its title, description, or body differs from the base version: a text fix in place (§9.4);
- it has a revision being built;
- a log entry of the node was added or changed against the base: a revision of it shipped on the branch, or a confirmation was recorded under the change (§3.7);
- a Bug whose own file changed against the base `affects` it: the Bug describes the fix.

Otherwise: `Blocked: Changed files: "<id>" (<type>): <up to five paths> changed against <base> and the node records nothing. If its behavior changed: open_next({ node_id, change }). If it did not: patch_node_territory({ node_id, confirm: { change, note } }).` A draft or ready revision does not count: it is a plan.

### 8.3 Base, output, warnings

**Base.** "Changed on the branch" means the commits since the merge base with the base branch, plus the working tree, deletions included. The base branch is, in order:

1. the `base` argument (`run_check({ base })`, `check --base <ref>`);
2. from config `base` (§1.5), the listed branch whose merge base with `HEAD` is the most recent, a tie going to the first listed; the current branch itself is skipped;
3. the repository's default branch (`main`, else `master`).

A branch is read as the newer of its local and `origin/` copies. On a base branch itself, the check compares with the other configured bases; with none to compare with, only the working tree counts, as it does before the repository's first commit. Outside git, the Changed files rule is skipped with an info line.

**Output.** `run_check` returns `{ ok, base, failures, warnings, info, tests }`. The CLI prints `mindplan-mcp check: ok`, or one `Blocked: …` line per failure, then `Warning:` lines, then `Info:` lines, and exits `0` or `1`. Warnings and info never change `ok`.

- `base` names the branch the check compared with, so a wrong guess is visible.
- `tests` lists the linked tests of every node whose claimed files changed against the base (§3.6).

| Warning | When |
|---|---|
| `decision:` | a slot being built is decision-worthy and has no decision yet (§5.3) |
| `tests:` | a slot being built has no linked tests |
| `routes:` | one route family has more than one owner (§1.6) |
| `unmapped:` | unmapped files changed against the base (§1.8) |
| `violations:` | a file with a known violation changed against the base; a listed violation no longer breaks a rule (§1.8) |

Info lines: `base: compared with <ref>`; command checks skipped by config; the Changed files rule skipped for want of git; `unmapped: <n> of <m> source files have no node yet`; `violations: <n> known`, with the count for each pair of node types; the two lists not measured against a base commit for want of git (§1.8).

### 8.4 Check before handoff

Before the agent stops owning the work, it MUST bring the graph in line with the implementation and get a green check: before moving a plan to `ready`, before `ship` or a Bug's `resolved`, and before calling the work done. There is no separate merge check: the same check runs everywhere. Nothing stops a branch from merging while a node it built is still `in-progress`; the node stays `in-progress` and its Capability reads `evolving` until it ships.

---

## 9. Tools

### 9.1 Conventions

The server exposes **sixteen tools** over stdio. Inputs are validated with zod; failures follow §5.1. A success is compact JSON text in `content[0].text`; an object payload is also returned as `structuredContent`.

- **Descriptions.** Each tool description is at most 300 characters, leads with when to call the tool, and describes only that tool. Detail lives here and is served by `get_spec`.
- **Annotations.** Every tool carries a `title` and MCP `annotations`. `get_project`, `get_spec`, `orient_for_work`, `get_mindplan_graph`, `search_graph`, `get_blast_radius`, and `run_check` are read-only and idempotent. `link_nodes` and `update_node_status` can remove data and carry `destructiveHint: true`. The rest are writes. `openWorldHint` is always `false`.
- **`root`.** Every tool takes `root`: the absolute path of a checkout or git worktree whose `mindplan/` this one call reads and writes. Omitted: the server's project root. A result for another root names it.
- **`change`.** Which open revision of a shipped node the call reads or writes, by change id. Omitted: the node's only open revision, else live, where the tool allows a live write on a shipped node (§9.4). Several open and no `change` is `Blocked:` listing them. On a node that has not shipped, `change` on a write sets the node's change id (`""` clears it).
- **Write results.** A write returns the tool's own fields plus, for the touched node, `state`, `revisions: [{ change, state, live_changed? }]` when it has open revisions, and `changed_files`: every repo-relative path written or deleted. `mindplan/map.md` is never listed. Agents SHOULD show these paths to the user. Where a write resets a slot it also returns `readiness_reset` (§4.1) or `reset` (§4.5).
- **Territory write authority.** Any change under `mindplan/` goes through these tools. Host file tools MUST NOT write that tree; reading it is free. A raw file lacks what a node reply adds: the node's rules, its decisions, and a revision's effective lists.

### 9.2 Gates

Three gates decide whether a tool runs. Each refusal names the call that clears it.

- **Version gate** (§1.3): `Blocked: Version` while the graph needs setup, migration, or a newer server.
- **Project rules gate.** The server keeps, per session and per root, the `rules_version` of the project rules that reached the session. Every write tool except `setup_project` is `Blocked: Rules: <tool> acts before the project rules reached you in this session. Call get_project, read the rules, then retry.` until then, and again after the rules change. `get_project` delivers them; an `orient_for_work` reply carries `project_rules` when they have not reached the session or changed since, and that also counts as delivery.
- **Orientation gate.** A write on a node that has rules of its own (§3.5) is `Blocked: Orientation: <tool> acts on "<id>" before its rules reached you. Call orient_for_work({ node_ids: ["<id>"], sections: ["rules"] }), read its rules, then retry.` until an `orient_for_work` reply carried those rules at their current text. Any form of `orient_for_work` that returns the node's rules clears it; the refusal names the one that returns nothing else. A node with no rules is never gated, and neither is `create_node`.

The session also remembers which `Blocked: Reopen` refusals it received (§4.5). This memory is per server process and per root, and the CLI has none. `MINDPLAN_ORIENT_GATE=off` turns the rules gate, the orientation gate, and the Reopen retry requirement off for one process (test fixtures).

### 9.3 Read tools

#### `get_project`

Call it before the first answer or code change in a session, and again after a context summary.

- **Input:** `rules_only` (boolean, default `false`).
- **Output:** `{ path, description, rules, rules_version, playbook, check, version?, restart? }`; with `rules_only`, `{ path, rules, rules_version }`. `rules_version` is the first 12 hex characters of the SHA-256 of `rules`. `check` is a fixed sentence naming `run_check`. `version` is the status warning when the graph is not `current` (§1.3). `restart` appears when the package under the running server was replaced.
- It records the rules as delivered (§9.2).

#### `get_spec`

Call it for a specific rule instead of guessing or retrying.

- **Input:** `topic` (a section id of this document such as `concepts`, `glossary`, `lifecycle`, `revisions`, `refactoring`, `existing-code`, `check`; a tool name; or `skill:<name>`), `file` (a supporting file of a skill).
- **Output:** `{ topic, version, text, files? }`; without `topic`, the list of topics.

#### `orient_for_work`

Call it to find where work lands and to read a node before working on it.

| Form | Returns |
|---|---|
| no argument | every active Capability as a table row: id, title, short description, member counts, open Bugs |
| `query` (with optional `type`, `area`, `limit` 1–20, default 8) | ranked rows `{ id, type, state, title, description }`; a clear winner comes back as a node reply with `auto_focus: true` |
| `node_id` (with optional `change`, `section`, `include_superseded`) | a **node reply** |
| `node_ids` (up to 50; optional `section`; `sections: ["rules"]` for rules only) | each node lean: `{ id, type, state, title, description, rules, decisions: <count> }`; with `section`, also that section of each node's live body (`null` where it has none) |
| `change` | `{ change, members: [{ id, type, state, revision_state?, live_changed? }], rules: [{ node_id, rules }] }` |

**Ranking** is by keyword over id, title, description, aliases, headings, body, and claim paths; an exact id ranks first. `area` limits ranking to one Capability's Interactions, the Interfaces exposing them, and the Foundations they depend on.

**A node reply holds only that node:**

```jsonc
{
  "node": { "id", "type", "state", "title", "description", "role?", "change?" },
  "body": "…",              // without ## Rules; with change, the revision's body; with section, that section
  "rules": "…",             // the node's own rules, "" when it has none
  "files": [{ "path", "exists" }],
  "tests": ["…"],
  "decisions": [{ "id", "decision", "why", "alternatives", "change?", "date" }],
  "links": [{ "edge", "id", "type", "title", "state", "rules": 2 }],
  "dependents": 12,
  "revisions": [{ "change", "state", "live_changed?" }],
  "shape": { "sections": [{ "heading", "status" }] }
}
```

- `links` is one line per outgoing edge; `rules` there is the linked node's rule count, with no text. `dependents` counts the nodes that depend on this one. More on a linked node is another call: `orient_for_work({ node_ids })` or `get_blast_radius`.
- Nothing is inherited: no rules and no decisions of other nodes (§3.5, §3.8).
- Every form that returns a node's `rules` counts as delivering them (§9.2).

#### `get_mindplan_graph`

Call it for the graph's nodes and edges, or a slice of them.

- **Input:** `type`, `state`, `change` (filters; an array means any of); `fields` (node fields to return, `id` always included; `decisions` adds each node's decisions, with `include_superseded`); `edges` (`true`, `false`, or a list of edge types); `limit` (default 200, max 500); `offset`.
- **Output:** one page: `{ version, nodes, edges, total_nodes, total_edges?, next_offset? }`, nodes sorted by id, edges whose source is in the page.

#### `search_graph`

Call it to find which nodes mention something, to get exact text for a `replace` edit, or to find the owner of a file.

- **Input:** `text` (with optional `regex`, `case_sensitive`, `type`, `node_id`, `change`, `limit` default 30, max 200), or `path`.
- **Output for `text`:** matching lines `{ node_id, type, change?, section, line, match }` over every active node, live and each open revision. With `node_id`, each match also carries `snippet`: whole lines that occur exactly once in that slot, usable as `replace.find`.
- **Output for `path`:** `{ path, owner_id, owner_state, claim }`, or `owner_id: null`.

#### `get_blast_radius`

Call it before changing a shipped node, and to learn which tests a change reaches.

- **Input:** `node_id` or `change`; `detail` (`summary`, default, or `full`); `include_retired`.
- **Output (`summary`):** `{ focus, counts: { by_type, files }, capabilities_at_risk, top_dependents, tests, decisions }`: the nodes in the reach (§2.4) counted by type, the 10 that the most nodes depend on, the linked tests of everything reached, and decision ids. `full` adds every dependent with its hop distance and `affected_files` grouped by owner.
- With `change` it merges the reach of the change's members and lists `new_nodes` and `revised`.

#### `run_check`

Call it before moving a plan to `ready`, before `ship`, and before telling the user the work is done.

- **Input:** `base` (the target branch; default per §8.3).
- **Output:** §8.3.

### 9.4 Write tools

#### `create_node`

Call it when no existing node fits, before any code for the new behavior.

- **Input:** `id`, `type`, `title`, `description`; `role` (required for a Foundation); `change`, `change_ref`; `aliases`; `edges: [{ edge_type, target_id }]`, the new node's outgoing edges.
- **Effect:** creates the node in `draft` (a Bug in `open`) with its scaffold (§3.2) and writes the edges, all or none (§5.2 Rule 8). An edge that points at the new node from an existing one is written with `link_nodes`.
- **Output:** `{ node_id, state, shape, changed_files }`.

#### `patch_node_territory`

Call it to write a node's text, tick its checklist, set its rules, or confirm that a change left its behavior as it was.

| Parameter | Effect |
|---|---|
| `title`, `description`, `role` | The slot's scalars. |
| `body` | Replaces the whole body below the frontmatter. |
| `section` + `text` | Rewrites one `##` section. |
| `replace` | `{ find, with, all? }`, or up to 50 of them applied in order: replaces exact text. `find` MUST be unique unless `all`. One failing entry writes nothing. |
| `add_checklist_items` | Appends unticked items `{ text, id? }` (§3.4). |
| `toggle_checkboxes` | Ticks or unticks items by `id` or exact text (`contains`), with `note` or `not_applicable`. |
| `rules` | Replaces the node's `## Rules` section, on the live file at once, also while a revision is open; `""` clears it (§3.5). A `change` beside `rules` or `aliases` alone is accepted and names nothing to write. |
| `aliases` | Replaces the search aliases, on the live file. |
| `reason: "text"` | A wording fix on a shipped node: writes title, description, or body text to live in place, whether or not a revision is open. It MUST NOT add, remove, or rename a `##` heading, and MUST NOT change the role. |
| `confirm: { change, note }` | Records that the change touched the node's files and left its behavior as it was (§3.7). Takes `node_id` or `node_ids`. |

- **Where text goes.** A node that has not shipped: its live file. A shipped node with an open revision: that revision (`change` picks one). A shipped node with none: only a text fix (`reason: "text"`) is written, in place; any other text write is `Blocked:` and names `open_next`, because changed behavior needs a revision (§3.1). A write to live is a live change for the node's open revisions (§4.5).
- A body, section, or replacement MUST NOT contain a `## Rules` heading. A `replace` never sees the rules: when its `find` is not in the body and is in the node's rules, the refusal says so and names `rules`.
- **Output:** `{ node_id, state, revisions?, toggled?, readiness_reset?, reset?, missing_sections?, missing_sections_note?, changed_files }`. A `body` or `replace` write that leaves the slot without a section its type requires (§3.2) is written and returns the missing headings in `missing_sections`, with a note naming the transitions that need them. A section that is present but empty is not listed, and a text fix on a shipped node returns neither field.

#### `link_nodes`

Call it to add or remove edges between existing nodes.

- **Input:** `source_id`, `target_id`, `edge_type`, `remove` (boolean), `change`; or `edges: [{ source_id, target_id, edge_type, remove? }]` (up to 100, all or none, each checked against the graph the earlier ones leave).
- **Where the edge goes.** A source that has not shipped: its live file. A shipped source with `change`: that change's revision as a delta, opened as a draft revision when the node has none (§4.5). A shipped source without `change`: its only open revision; with none open the call is `Blocked:` and names `change`, because an edge on a shipped node needs a revision (§3.1). `affects` is always live.
- **Output:** `{ node_id, state, opened_revision?, opened_revision_note?, reset?, changed_files }`. `opened_revision` lists each `<node>@<change>` revision the call opened; `opened_revision_note` comes with it and says such a revision takes edges only (§4.5), naming `confirm` for a change that kept the node's behavior and `open_next` for one that changes its text or claims.

#### `set_implementation_files`

Call it before writing a file the node does not yet claim, to link the tests that verify a node, and to record the import violations a node already had as known.

- **Input:** `node_id`, `change`; `add`, `remove` (claim entries); `files` with `replace: true` (the whole list); `tests_add`, `tests_remove`; `attributed`; `known_violations: "record"`.
- **Claims.** A node that has not shipped: its live list. A revision: a delta. A shipped node with no open revision: an in-place additive claim only (§1.4); anything else is `Blocked:` and names `open_next`. A claim that conflicts with another owner is rejected (§1.4).
- **Tests.** Without `change` the live list is written in place and needs no revision; with `change` on a shipped node, that revision takes it as a delta.
- **Known violations.** `known_violations: "record"` MUST be the only edit in its call. It rewrites the entries of `mindplan/violations.txt` that touch the node's claimed files (§1.8): each of the node's import violations, in either direction, that would be accepted is listed, and its other entries are dropped. A node that has not shipped is judged as the owner it will be, so the ship that follows passes. The node's files are judged in every view that can read them: live, and live with each open change applied, so an entry some view still needs is never dropped. `change` is not needed and is ignored.
- **Output:** `{ node_id, state, import_violations?, known_violations?, readiness_reset?, changed_files }`. `import_violations` lists the imports that break §1.6, out of the claimed files and into them from other owners' files, each as `{ file, imports, fix | not_allowed, owner?, recordable? }`: `fix` is the `link_nodes` call that would make the import legal (on the importing node, or on the imported node when the importer is an Assembler it should depend on), `owner` the importing node when the importing file is not this node's, and `recordable` marks an import the base commit accepts. `known_violations` is `{ path, recorded, refused, total }`: the imports listed, the ones refused because the branch added them, and the size of the list.

#### `record_decision`

Call it when you choose between viable designs, on the node the choice shapes.

- **Input:** `node_id`, `decision`, `alternatives` (at least one), `why`; `consequences`, `id`, `change`, `nodes`, `supersedes`.
- **Effect:** writes `decisions/<id>.md` (§3.8, §6.3). With the `id` of a decision of this node that is still open work (§3.8), rewrites that file; any other is superseded, never rewritten.
- **Output:** `{ node_id, id, rewritten?, changed_files }`.

#### `open_next`

Call it when a shipped node's behavior must change. Reopening a shipped node is the exception: a new node that depends on it is preferred.

- **Input:** `node_id` or `node_ids` (up to 20), `change` (required), `change_ref`, `title` and `description` (with `node_id` only), `force`, `why`.
- **Effect:** §4.5. The first call is `Blocked: Reopen`. The retry with `force: true` and `why` writes `revisions/<change>/<id>.mdx` from live in state `draft`, with empty deltas and `base` hashing live. On a revision that linking opened, it records the `why` there.
- **Output:** `{ node_id, change, state: "draft", shape, changed_files }`; with `node_ids`, `{ node_ids, change, state: "draft", opened: [{ node_id, shape }], changed_files }`.

#### `update_node_status`

Call it to move nodes along a pipeline, to ship, and to discard.

| Form | Meaning |
|---|---|
| `node_id` + `new_status` (+ `change`) | One slot. |
| `revisions: [{ node_id, new_status, change? }]` | A batch. The server orders Foundations, Interactions, Interfaces, then Bugs, and tries every item on its own, on the graph as the earlier items left it: a blocked item stays put and the rest move. The result carries `partial: true` and `blocked_count` when only some moved. |
| `scope: "change"` + `change` + `new_status` | Every member of the change, each walked through every step up to the target (`ready`, `in-progress`, or `ship`), or all discarded (`discard`, §4.5). All or nothing, validated before the first write. `nodes: [...]` limits the walk to those members. `skip_blocked: true` walks every member whose whole walk passes and lists the rest in `blocked`. `dry_run: true` returns the plan and writes nothing. |
| `scope: "all_open_updates"` + `new_status` | Every open update: each shipped node's only open revision and each unshipped `in-progress` node; plans are left alone. A node with several open revisions is listed in `needs_change_walk` instead. Same flags as `scope: "change"`. |
| `scope: "node_and_dependents"` + `node_id` + `new_status` | The node and its open dependents (§2.4), walked together. Same flags. |

- **Statuses.** Build nodes: `draft`, `ready`, `in-progress`, `ship`, `cancelled`, `deprecated`, `discard`. Bugs: `open`, `triaged`, `fixing`, `resolved`, `wontfix`.
- **Output:** per slot `{ node_id, state, revisions?, changed_files }`, plus `capabilities_recomputed` when a Capability's state changed, `reset` when a ship reset sibling revisions, and `warnings` on a ship with no linked tests. A call that ships lists `mindplan/unmapped.txt` in `changed_files` when it took files off that list (§1.8).
- A `Blocked:` move of a slot that belongs to a change ends with the scoped call that moves the whole change.

#### `patch_project`

Call it when the product summary, a standing rule for all work, or a setting changes, and to record code that predates the graph as unmapped.

- **Input:** `description`; `rules: { add?, remove?, replace? }` (`remove` by the rule's text or a fragment matching exactly one); `config: { sources?, exclude?, base?, decisions?, shape?, rule_checks? }` (§1.5); `unmapped: "record"`.
- **Unmapped.** `unmapped: "record"` writes `mindplan/unmapped.txt` (§1.8), after any `config` of the same call: every file in the source universe that has no shipped owner and would be accepted. It returns `unmapped: { path, files, added, removed, by_folder, needs_owner?, needs_owner_count?, outside_universe? }`: the size of the list and what this call added and removed; the count per folder (the first two path segments, at most 20 folders); the files with no owner that could not be listed, at most 20, with their count; and the top-level folders the source universe leaves out, with their file counts (at most 20).
- **Output:** `{ path?, rules_version?, config?, unmapped?, changed_files }`. Writing the rules records them as delivered to the author's session.

#### `setup_project`

Call it when `get_project` or a `Blocked: Version` names it, or the user asks to set up MindPlan.

- **Input:** `ci` (`"github"`: also write the optional check workflow, §11.5), `install_hook` (also merge the Claude Code hooks into `.claude/settings.json`, §11.5).
- **Effect:** with no graph, creates `mindplan/` with its stamp. With a graph that needs migrating, runs the migration and stamps it (§1.3). An up-to-date graph is left as it is.
- **Output:** `{ created, migrated?: { from_level, to_level, migrations, leftovers }, changed_files, mindplan_files_changed?, hook?, ci?, pointer, guide }`. `migrations` gives each step that changed something as `{ count, first }` (at most 10 node ids); `leftovers` is complete. When more than 30 files under `mindplan/` changed, `changed_files` lists `mindplan/` once in their place and `mindplan_files_changed` counts them, so the reply stays readable on a large graph.

---

## 10. CLI

The package binary needs no MCP session and passes no gate.

| Command | Does |
|---|---|
| `mindplan-mcp check [--base <ref>] [--root <path>]` | Runs the check (§8). Exit `0` or `1`. |
| `mindplan-mcp view [--format mermaid\|dot] [--focus <id>] [--include-retired]` | Prints a projection of the graph (§7). |
| `mindplan-mcp doctor` | Reports the server and Node versions, the project root, the graph's status, and the graph's load time. |
| `mindplan-mcp force-unship <id> --confirm unship:<id> [--to draft\|ready\|in-progress]` | Recovery from a mistaken ship: clears `shipped_at` and returns the node to a state before ship (default `ready`). Refused while the node has an open revision. A person runs it; an agent MUST NOT supply the confirmation itself. |
| `mindplan-mcp hook <name>` | Answers a Claude Code hook (§11). |

---

## 11. Hooks and Plugin

Hooks are how MindPlan holds an agent to the graph without CI. They exist for Claude Code. `mindplan-mcp hook <name>` reads the hook payload from stdin, prints a JSON answer when it has one, and exits `0`. An unknown hook name prints a one-line notice on stderr and exits `0`, so a newer plugin over an older package never breaks a session.

### 11.1 Launcher

The plugin wires every hook through one launcher. It picks the project as the nearest folder at or above the payload's `cwd` that holds `mindplan/`, so a session in a git worktree checks that worktree. For a shell `git push`, the folder the push runs in (§11.2) takes the place of `cwd`, so the push is checked by the copy and the graph of the checkout it pushes. It passes that folder on as the payload's `cwd`, with `push_folder: true` so the push guard does not follow the command's changes of directory a second time. It runs the project's installed `mindplan-mcp`; when the project has none, it falls back to `npx -y mindplan-mcp`. **A hook that cannot run says so:** when neither works, or the copy is too old for the hook, the launcher answers itself, naming the reason and the fix (`npm install -D mindplan-mcp`): the session-start hook with one sentence for the session's context, and a push with a notice carrying the same sentence and no permission decision, so the push still goes through the user's usual permission flow. It never fails silently.

### 11.2 `pre-tool-use`

Two guards, both answered with `permissionDecision: "deny"` and a reason:

- **Write guard.** A host `Edit`, `MultiEdit`, `Write`, or `NotebookEdit` whose target lies inside the project's `mindplan/` is denied; the reason names the MindPlan tool to use. Reads print nothing.
- **Push guard.** A shell command (`Bash`, `PowerShell`) that contains `git push` runs the check (§8) against the default base, in the folder the push runs in: the folder a `git -C` names, else the folder earlier `cd`, `pushd`, `popd`, or `Set-Location` commands in the same command moved to, else the payload's `cwd`. A folder named through a variable or `~` is not followed. When that folder is in no project with a graph, the payload's `cwd` is checked instead. When it fails, the push is denied with one lead sentence and up to 10 `Blocked:` lines, then `+N more`. When the check itself cannot run, the push is allowed and the answer says the check did not run. The guard binds the agent; a person pushing by hand is not checked.

### 11.3 `session-start`

For `source` `startup`, `clear`, or `compact` in a root that has `mindplan/`, it puts the **session brief** into the context: the `get_project` payload as Markdown, most binding first: a line naming `get_project`, the version and restart notices when there are any, the project rules under their `rules_version`, the description, the check sentence, then the playbook.

The brief is capped at 9,500 characters, because Claude Code caps hook context at 10,000. Past the cap it is cut from the end: first the playbook, then the check sentence and the description, then rules from the last one backwards, always at a whole rule. Each cut leaves one line saying what is missing and the call that returns it (`+3 more rules: call get_project`). Cutting rules is safe: the hook does not record the rules as delivered, so the project rules gate (§9.2) still requires `get_project` before the first write.

### 11.4 `stop`

With `stop_hook_active: true`, or without `mindplan/`, it prints nothing. Otherwise it looks at what the branch changed against the base (§8.3: commits and working tree); when no changed path is in the source universe or under `mindplan/`, it prints nothing. Otherwise it runs the check, and on a failure prints `{"decision":"block","reason":…}` with one lead sentence and up to 10 `Blocked:` lines, so Claude Code sends the turn back once. Warnings and info are left out, and so are `Changed files` failures: recording a change is a hand-off duty, held by the push guard and CI, so a check whose only failures are `Changed files` lets the turn end.

### 11.5 Plugin, settings hook, and CI

- **Plugin.** The Claude Code plugin (`plugin/`) registers no MCP server; the project's own registration stays the one. It wires `pre-tool-use` (matcher `Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell`), `session-start` (matcher `startup|clear|compact`), and `stop` through the launcher. It pins no version.
- **Settings hook.** `setup_project({ install_hook: true })` merges the same `pre-tool-use` hook into `.claude/settings.json` for a project that does not use the plugin. Every other key and hook is kept, and an installed hook is never added twice.
- **CI is optional.** `setup_project({ ci: "github" })` installs a workflow that runs `npx -y mindplan-mcp@<major.minor> check` on pull requests. Nothing in this specification depends on it.
- **No git hooks.** MindPlan installs no pre-commit or pre-push hook.

**What hooks do not cover.** The stop hook sends a turn back once; a second stop passes. Hosts other than Claude Code have no hooks: there the agent's duty to run the check before handoff (§8.4) is all there is.

---

## 12. Operational Semantics

- **Determinism.** For the same inputs and the same call, the server reaches the same verdict and writes the same state, timestamps excepted. A verdict depends only on: the `mindplan/` tree and the project's files on disk; git, for the base and the changed paths (§8.3), the files a branch adds (§5.3), and what the base commit held (§1.8); per-session memory, kept per root (the rules delivered, the node rules delivered, the Reopen refusals received); rules' command checks, where config lets them run; and the `MINDPLAN_VERSION_GATE` and `MINDPLAN_ORIENT_GATE` switches. The graph cache never changes a verdict, and no verdict needs the network.
- **Validation at transition.** Rules judge the graph and the files as they are on disk at the moment of each transition. Nothing enforces invariants between calls: an inconsistency made out of band is caught by the next gated transition or check.
- **Out-of-band edits.** A hand edit under `mindplan/` voids the guarantees: the server judges whatever it finds on disk.
- **Concurrency.** The server assumes a single writer per checkout. Parallel agents work in separate git worktrees, each passing its worktree as `root`; gates are per root. Git merges the graphs along with the code: revisions and log entries are one file per change, so two branches rarely touch the same file. A revision whose live node changed in the merge reads as stale (§4.5).
- **Startup and exit.** Nothing before the MCP `initialize` reply reads the graph. stdout carries only the protocol; logs go to stderr. An uncaught error logs `mindplan-mcp: fatal: <message>` and exits `1`; stdin closing and `SIGINT` / `SIGTERM` log `mindplan-mcp: exiting (<reason>)` and exit `0`.

---

## Appendix A — `Blocked:` kinds

| Kind | Raised by | Cleared by |
|---|---|---|
| `Version` | every gated tool, the check | `setup_project`, or the `mindplan-mcp` version the message names (§1.3) |
| `Rules` | a write before the project rules reached the session | `get_project` (§9.2) |
| `Orientation` | a write on a node that has rules, before they reached the session | `orient_for_work({ node_ids, sections: ["rules"] })` (§9.2) |
| `Reopen` | `open_next` on a shipped node without an accepted `force` | an additive design, a refactor, or the retry with `force` and `why` (§4.5) |
| `Minimum Territory Shape` | a move to `ready` or `ship` | writing the sections it lists; removing file paths; shortening the body (§3.3) |
| `Completion Check` | `ship`, a Bug's `resolved` | ticking or annotating the open items (§3.4) |
| `Decision` | `ship` of a decision-worthy slot | `record_decision` (§5.3) |
| `Ghost Interaction` / `Ghost Interface` / `Ghost Bug` | a move that needs links the node lacks | `link_nodes` (§5.2) |
| `Start` | a move to `in-progress` that claims another owner's file, or of a stale revision | releasing or moving the claim; `ready` again (§5.2) |
| `Cancel` | `cancelled` on a node that others still depend on | shipping it instead, or removing the edges to it (§4.1) |
| `Coverage` | the check | a claim on a started or shipped node, starting the plan that claims the file, or recording a file that predates the graph as unmapped (§8.2, §1.8) |
| `Exclusivity` | the check, a claim, a start, a ship | one owner per file (§1.4) |
| `Presence` | the check, a ship | the missing file, or dropping the entry (§8.2) |
| `Leftovers` | the check | deleting the file or claiming it on an active node (§8.2) |
| `Imports` | the check, a ship | the `link_nodes` call the line names, a change to the model or the code, or recording an import the base commit already has as a known violation (§1.6, §1.8) |
| `Changed files` | the check | a revision, or a confirmation (§8.2) |
| `Rule check` | the check | making the command pass, or fixing the check line (§3.5) |
| `Graph` | the check | the fix the line names (§8.2) |

A rejection outside these kinds (an illegal transition, an unknown node, an invalid argument) starts `Blocked:` followed by a sentence that names the fix.

