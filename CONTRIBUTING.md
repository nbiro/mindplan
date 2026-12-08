# Contributing to MindPlan

Thanks for your interest in MindPlan. This repo contains the normative spec ([SPEC.md](SPEC.md)) and the reference MCP server (`src/`).

## Development setup

Requirements: Node.js 22.13+ and npm.

```bash
git clone https://github.com/nbiro/mindplan.git
cd mindplan
npm install
npm run build
npm test
```

`npm test` builds, then runs every suite in `src/foundations/f-test-harness/` against temporary git projects.

While developing, run only the suites that cover your change: `npm run test:files -- <paths>`, with the linked tests `get_blast_radius({ change })` lists (files, `dir/`, or globs). It builds once and runs the matching suites of `npm test` in the same order; anything else in the list (fixtures, helpers) is skipped. Run the full `npm test` before handing work off; CI runs it on every PR.

## Project layout

| Path | Purpose |
|------|---------|
| `SPEC.md` | Framework specification — source of truth for behaviour |
| `templates/agent/playbook.md` | Always-on systems dialect, served by `get_project` |
| `templates/agent/project.md` | Project brief template copied to `mindplan/project.md` by `setup_project` when missing |
| `templates/agent/skills/define-entities/` | Entity-definition skill, served by `get_spec({ topic: "skill:define-entities" })` |
| `templates/agent/skills/plan-project/` | Planning skill, served by `get_spec({ topic: "skill:plan-project" })` |
| `templates/agent/skills/map-existing-code/` | Skill for a repository that already has code, served by `get_spec({ topic: "skill:map-existing-code" })` |
| `templates/agent/integrations/` | Per-agent MCP setup guides (shipped in the package, not installed) |
| `templates/agent/agents-stub.md`, `setup-guide.md` | Pointer text and guide returned by `setup_project` |
| `src/` | TypeScript MCP server |
| `src/foundations/f-test-harness/` | Test suites and their shared `harness.mjs` |
| `dist/` | Compiled output (gitignored; built at publish time) |

Planning data (`mindplan/`) lives in **consumer projects**, not in this repo. Consumer projects SHOULD commit `mindplan/` to version control.

## Making changes

1. Update `SPEC.md` first when changing framework behaviour.
2. Implement server changes in `src/` to match the spec.
3. Keep `templates/agent/` in sync with SPEC behaviour agents must follow.
4. Add or extend a suite in `src/foundations/f-test-harness/` when adding tools or rules.
5. Run `npm run build && npm test` before opening a PR.

## Publishing (maintainers)

One script publishes, by hand or from CI: `src/interactions/i-npm-publish/publish.mjs` (`npm run publish:release`). It checks the package and a clean tree, runs `npm test`, asserts the tarball holds only `dist/`, `templates/`, `README.md`, `SPEC.md`, `LICENSE`, and `package.json`, publishes, and verifies the registry (and, by hand, a fresh `npx mindplan-mcp` registered with an agent that calls `setup_project`). Add `-- --dry-run` to run everything but the publish. Do not commit `dist/` to git.

**First publish (claims the name).** From a clean checkout of `main`:

```bash
npm login
npm run publish:release
```

Then bind npm Trusted Publishing on npmjs.com (package settings → Trusted Publisher → GitHub Actions): owner `nbiro`, repository `mindplan`, workflow `publish.yml`, environment `npm-publish`. Create the `npm-publish` environment in the GitHub repository settings, with required reviewers if you want an approval step. See `src/foundations/f-npm-registry/README.md`.

**Every later release: bump the version in the PR, then merge.** Bump only when the PR changes what the package ships (`src/`, `templates/`, `README.md`, `SPEC.md`, `LICENSE`, or the `package.json` fields consumers get). A PR that changes only repo tooling (workflows, tests, the `mindplan/` graph, this file, devDependencies, npm scripts) bumps nothing and publishes nothing.

```bash
npm version minor --no-git-tag-version   # or patch / major; 0.x: minor for breaking changes
```

On every push to `main`, `.github/workflows/publish.yml` checks whether `package.json`'s version is on npm. When it is not, it runs `npm run publish:release -- --ci` with OIDC (no `NPM_TOKEN`) and pushes the tag `vX.Y.Z`. A merge without a bump publishes nothing and never waits on the `npm-publish` environment. If a release fails after the merge, fix the cause and re-run the workflow (or run it by hand on `main`): the version is still unpublished, so it publishes then. The exception is a run whose `npm publish` succeeded but whose registry check failed (the script waits up to 10 minutes for npm to list the new version): the version is on npm, so a re-run publishes nothing and skips the tag step. Push the tag by hand on the merge commit instead: `git tag vX.Y.Z <merge sha>` and `git push origin refs/tags/vX.Y.Z`. A broken release is fixed by a new patch version, never by moving a tag.

The repo dev-depends on one exact release of itself (`"mindplan-mcp": "X.Y.Z"` in `devDependencies`, no range). Right after a release, the Publish workflow's `repin` job opens a PR (`repin/mindplan-mcp-X.Y.Z`) that pins it to that release and refreshes the lockfile, then dispatches CI on that branch. The dispatched run is listed under Actions → CI for the branch, not as checks on the PR. GitHub also creates the PR's own `pull_request` run, which waits for a maintainer's approval ("Approve and run" puts its checks on the PR). When the dispatched run is green, its `merge-repin` job merges the PR (only when it changes nothing but `package.json` and `package-lock.json`, and only the commit that run tested). A repin PR still open after that run finished needs a maintainer: fix the cause, or merge it by hand once CI is green. That PR does not bump the package version, so merging it publishes nothing. Do not add a bump: otherwise each repin PR would publish a new release, which would call for another repin. The job needs the repository setting that allows GitHub Actions to create pull requests (Settings → Actions → General → Workflow permissions). If the job did not run (the publish job failed after publishing) or failed, re-run the failed jobs, or open the PR by hand: `npm install --save-dev --save-exact mindplan-mcp@X.Y.Z` on a new branch off `main`, changing nothing else.

**Versioning.** Until 1.0.0, a minor bump may break: list it in `CHANGELOG.md` with **Breaking** and what a project must do. The playbook and the skills reach a project as soon as it runs the new release (the server serves them). A change to the graph format or its on-disk conventions needs a migration that `setup_project` runs and a raised `MIGRATION_LEVEL` (SPEC §1.3): until a project calls `setup_project`, its gated tools answer `Blocked: Version` and `check` fails. A release that adds no migration leaves `MIGRATION_LEVEL` as it is.

## Reporting issues

Open a GitHub issue with:

- What you expected (per SPEC.md if applicable)
- What happened (include `Blocked: ...` messages verbatim)
- Steps to reproduce
