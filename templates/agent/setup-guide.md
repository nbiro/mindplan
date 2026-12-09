# Set up MindPlan in this repository

`setup_project` created or migrated the graph (`mindplan/`). The steps below touch files the user owns: do them in order and tell the user what you do. Write `mindplan/` only through MindPlan tools.

First call `get_project`: writes wait (`Blocked: Rules`) until the project rules reached you.

## If the result has `migrated`

The graph came from an older release. Do only this, then stop:

1. Show the user `migrated.migrations` (what changed) and `migrated.leftovers`. Each leftover needs a person: move the files of an attachments folder somewhere in the repository, and rewrite or remove each rule check that is not a `command` check (`patch_project` for project rules, `patch_node_territory({ rules })` for node rules).
2. Make `MINDPLAN.md` equal the `pointer` field (step 1 below).
3. Commit the migration on its own, before other work. Teammates need this `mindplan-mcp` version to use the graph.
4. Run `run_check` and fix every `Blocked:` line.

## 1. Wire the agent files

The `pointer` field is the text every agent session must see first.

1. Write it to `MINDPLAN.md` at the repository root (replace the file if it differs).
2. Add the line `@MINDPLAN.md` to `CLAUDE.md`, which Claude Code reads (create the file with that line if it is missing). Keep everything else.
3. If the repository has an `AGENTS.md`, add one line: `Read and follow MINDPLAN.md before answering or writing code.` Create `AGENTS.md` only if the user uses an agent that reads it. A host that reads neither file gets that line in its own rules file.

## 2. Ignores

- Add `.mindplan-cache/` to `.gitignore` unless it is listed.
- If the user works in Cursor, add `mindplan/**` to `.cursorignore`.

## 3. Move standing rules into the brief

Read the agent instruction files the repository has (`CLAUDE.md`, `AGENTS.md`, `.cursor/rules/*`, `.cursorrules`, `.windsurfrules`, `.clinerules`, `.github/copilot-instructions.md`) and sort what they say:

- **Rules for all work** (how to test, branch, release; style that applies everywhere): candidates for `patch_project`. Keep them few and short.
- **Rules about one part** (one service or feature): keep a list; once that part is a node, put them on it with `patch_node_territory({ node_id, rules })`.
- **Information** (what the project is, how to run it): stays where it is.

Show the user the proposed rules and the lines you would remove. Write the approved rules, then remove the moved lines once the user approves. A rule lives in one place.

## 4. Describe the product

Ask the user what the product does, for whom, and what is out of scope, in two or three sentences, and where it is likely to grow (the next few features). Write both with `patch_project({ description })`: planners test their nodes against those future features.

## 5. If the repository already has code

Skip this step in a new repository. In one that already has code, the default source universe (`src/**`) may miss it, and the check would ask for an owner for every file at once:

1. Decide with the user which folders hold product source and set them: `patch_project({ config: { sources: [...], exclude: [...] } })`. Generated, vendored, and fixture files go in `exclude`.
2. Record the code that is there as unmapped: `patch_project({ unmapped: "record" })`; it can go in the same call. A listed file needs no owner, so the check passes, and every file added from here on needs a node. In the reply, `by_folder` shows where the code is, `outside_universe` the folders the universe leaves out, and `needs_owner` the files it could not list because the base branch does not have them (untracked, or added on this branch): those need a node.
3. Load `get_spec({ topic: "skill:map-existing-code" })` and follow it: the code is mapped one area at a time, not with a node per file.

## 6. Hooks and CI (optional)

- **Claude Code:** suggest the MindPlan plugin (`/plugin marketplace add nbiro/mindplan`, then `/plugin install mindplan@mindplan`). It guards `mindplan/` against host writes, refuses a push while the check fails, puts the brief into each session, and sends a turn back once when the check fails. Without the plugin, `setup_project({ install_hook: true })` adds the write and push guards to `.claude/settings.json`.
- **GitHub:** if the user wants the check on pull requests, call `setup_project({ ci: "github" })`. It writes a workflow that runs `mindplan-mcp check`. Nothing depends on it.

## 7. Check and hand off

Run `run_check` and fix every `Blocked:` line. Source files with no owner that the base branch already has are recorded as unmapped (step 5), never given a node per file. Files the record call returned in `needs_owner` cannot be listed: they need a node, one per behavior.

Tell the user what changed and suggest the next step. In a new repository: map the first Capabilities with the `plan-project` skill (`get_spec({ topic: "skill:plan-project" })`). In one that already has code: agree the Capabilities and map the first area with the `map-existing-code` skill.
