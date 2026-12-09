# MindPlan

**MindPlan draws the boundaries your agent won't.**

MindPlan keeps your product's architecture as a graph under `mindplan/`, versioned in git with the code. Its MCP server is the only writer of that graph, and it refuses any agent move that crosses the graph's boundaries with a `Blocked:` message that names the fix.

It exists for four things:

1. **Additive architecture.** The product grows by adding nodes and links. Reopening a shipped node is the exception, and the server makes the agent stop and look first.
2. **Impact.** An agent can ask what a change reaches: the nodes that depend on a node, their files, and the tests that verify them.
3. **Understanding.** An agent can read what the product does, node by node, without reconstructing it from source.
4. **Upkeep without CI.** Hooks hold the agent to the graph: while the check fails, a turn is sent back and the agent's push is refused.

The full specification is [SPEC.md](SPEC.md); agents read it section by section with `get_spec`.

## The concepts

| Type | Question | Example |
|------|----------|---------|
| **Capability** | What does the product do? | Table ordering |
| **Interaction** | What can someone do? | Split the check |
| **Interface** | Where do they do it? | Diner phone app, CLI, MCP tools |
| **Foundation** | What does it all run on? | Database, Stripe, design system, web app shell |
| **Bug** | What's broken? | Double charge on split |

A Foundation has one role: assembler, infra, design-system, or adapter. Edges join the nodes: `belongs_to`, `depends_on`, `exposes`, `mounts`, `leads_to`, `affects`.

- **Each node owns files.** Interactions, Interfaces, and Foundations claim the files that implement them; every source file has one owner, or is listed as unmapped in a repository that had code before its graph.
- **Code imports only along edges.** An Interaction's files may import the Foundations it depends on, never another Interaction.
- **A node says what it does, not how.** Its text describes behavior someone could check. File names, functions, and the wording of a button live in the code.

**How work moves.** A node starts as a plan (`draft`, then `ready`), which the check ignores. It moves to `in-progress` before its code is written, and `ship` makes it `stable`. A node may ship while something it depends on is still being built; its Capability then reads `evolving`. A shipped node stays closed: a change that keeps its behavior is recorded as a one-line confirmation; a change to its behavior needs a revision, which the server refuses once, with the node's change log and the advice to add a node or refactor. A **change** is a label that ties one piece of work together across nodes. See `get_spec({ topic: "concepts" })`.

## Requirements

Node.js 22.13 or later.

## Install

1. **Add the package.** In a project with a `package.json`:

   ```bash
   npm install -D mindplan-mcp
   ```

   Other projects install nothing and use `npx -y mindplan-mcp@0.31` below.

2. **Register the MCP server.** In Claude Code, `claude mcp add mindplan -- npx mindplan-mcp`, or commit a `.mcp.json`:

   ```json
   {
     "mcpServers": {
       "mindplan": { "type": "stdio", "command": "npx", "args": ["mindplan-mcp"] }
     }
   }
   ```

   Other hosts: [templates/agent/integrations/](templates/agent/integrations/README.md). Reload MCP servers after a config change.

3. **Add the Claude Code plugin** for the hooks:

   ```
   /plugin marketplace add nbiro/mindplan
   /plugin install mindplan@mindplan
   ```

4. **Ask your agent to set up MindPlan.** It calls `setup_project`, which creates `mindplan/` and returns the text for `MINDPLAN.md` and a guide. Following it, the agent wires `MINDPLAN.md` into your agent files, proposes moving your standing rules into the project brief, and asks for a product description. The server never writes your files itself.

**Upgrading.** Bump the package and restart the MCP server. When a release migrates the graph, every tool answers `Blocked: Version` until your agent runs `setup_project`, which migrates and stamps the graph; commit the migration on its own. A graph from before 0.27 needs `mindplan-mcp` 0.27 first. See [CHANGELOG.md](CHANGELOG.md).

**From source.** `git clone https://github.com/nbiro/mindplan.git && cd mindplan && npm install && npm run build`, then register `node /absolute/path/to/mindplan/dist/index.js` with `MINDPLAN_ROOT` set to your project.

## Existing codebases

A repository that already has code does not have to describe all of it before the check passes. It starts from two lists under `mindplan/`, which only the server writes:

- **Unmapped files** (`mindplan/unmapped.txt`): source files no node describes yet. `patch_project({ unmapped: "record" })` lists them, and a listed file needs no owner. A file leaves the list when a node that claims it ships.
- **Known violations** (`mindplan/violations.txt`): imports that already break the import rules. `set_implementation_files({ node_id, known_violations: "record" })` lists a node's, and a listed import is not reported.

Both lists accept only what the base branch already had, so new code is held to the rules wherever nodes own the files: from the first day a new file needs a node, and a new import between two owned files has to follow an edge. A change inside an unmapped file only draws a warning. The check reports both counts.

The import rules read JavaScript and TypeScript imports only. In another language MindPlan still tracks ownership and changes, but it judges no import. Work on a branch: on the base branch itself only uncommitted code counts as new.

Your agent does the mapping with the `map-existing-code` skill (`get_spec({ topic: "skill:map-existing-code" })`): it sets the source universe, records the unmapped files, agrees with you the structure the product should have, and maps one area at a time. The rules are in `get_spec({ topic: "existing-code" })`.

## Tools

Sixteen tools. Every tool takes `root`, the checkout or git worktree whose `mindplan/` that call uses. `get_spec({ topic: "<tool name>" })` returns a tool's full entry.

| Tool | Call it to |
|------|------------|
| `get_project` | Read the playbook, the product description, and the project rules. First in every session. |
| `get_spec` | Read one SPEC section, one tool's entry, or a skill (`skill:plan-project`, `skill:define-entities`, `skill:map-existing-code`). |
| `orient_for_work` | Find where work lands (`query`), read one node, several, or a whole change. |
| `get_mindplan_graph` | Get the nodes and edges, or a filtered page of them. |
| `search_graph` | Find which nodes mention some text, or which node owns a file. |
| `get_blast_radius` | See what depends on a node or a change, and which tests it reaches. |
| `run_check` | Run the check before `ready`, before `ship`, and before saying the work is done. |
| `create_node` | Add a Capability, Interaction, Interface, Foundation, or Bug, with its edges. |
| `patch_node_territory` | Write a node's text, checklist, rules, or aliases; fix wording on a shipped node; confirm a change left behavior as it was. |
| `link_nodes` | Add or remove edges. |
| `set_implementation_files` | Claim a node's files, link its tests, and record its known import violations. |
| `record_decision` | Record a choice between viable designs on the node it shapes. |
| `open_next` | Open a revision of one or several shipped nodes of a change. Refused once with advice; retry with `force` and `why`. |
| `update_node_status` | Move one node, a batch, or a whole change: `ready`, `in-progress`, `ship`, `discard`, and the Bug states. |
| `patch_project` | Change the product description, the project rules, or `mindplan/config.json`; record existing code as unmapped. |
| `setup_project` | Create `mindplan/`, or migrate it from an older release. Optionally install the CI workflow or the Claude Code hook. |

## The check

One check holds the graph and the code together, everywhere: `run_check`, `mindplan-mcp check`, the hooks, and the optional CI workflow. It fails when a source file has no owner or two, when an import crosses no edge, and when shipped code changed on the branch without the node recording it (a revision, a text fix, or a confirmation). Plans are invisible to it. A file on the unmapped list and an import on the known-violations list pass while the base branch already had them (see [Existing codebases](#existing-codebases)). It lists the tests linked to what changed; MindPlan runs no tests itself. See `get_spec({ topic: "check" })`.

## Hooks

The Claude Code plugin wires these through the project's own `mindplan-mcp`:

- **Write guard.** Host edits inside `mindplan/` are denied and the agent is told which tool to use.
- **Push guard.** `git push` is refused while the check fails.
- **Session brief.** At startup, after `/clear`, and after compaction, the project rules and the playbook go into the session.
- **Stop hook.** When the branch changed source or graph files and the check fails, the turn is sent back once.

Without the plugin, `setup_project({ install_hook: true })` adds the write and push guards to `.claude/settings.json`. MindPlan installs no git hooks. CI is optional: `setup_project({ ci: "github" })` writes a workflow that runs the check on pull requests. Other hosts have no hooks; there the agent's duty to pass `run_check` before handoff is all there is.

## CLI

| Command | Does |
|---------|------|
| `mindplan-mcp` | Start the MCP server (stdio) |
| `mindplan-mcp check [--base <ref>] [--root <path>]` | Run the check; exit 0 or 1 |
| `mindplan-mcp view [--format mermaid\|dot] [--focus <id>] [--include-retired]` | Print a diagram of the graph |
| `mindplan-mcp doctor` | Server and Node versions, project root, graph status, load time |
| `mindplan-mcp force-unship <id> --confirm unship:<id> [--to draft\|ready\|in-progress]` | Undo a mistaken ship; a person runs it |
| `mindplan-mcp hook <name>` | Answer a Claude Code hook |
| `mindplan-mcp --version` | Print the installed version |

`MINDPLAN_ROOT` sets the project root (default: the working directory).

## Development

```bash
npm install
npm run build
npm test
```

This repository plans itself with MindPlan: see [`mindplan/`](mindplan/). [CONTRIBUTING.md](CONTRIBUTING.md) has the rest.

## License

[MIT](LICENSE)
