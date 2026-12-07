### d-stop-hook-skips-changed-files

- Decision: The Stop hook leaves Changed files failures out of what it sends back; every other check failure still blocks the turn once, and the push guard and CI still fail on Changed files.
- Alternatives:
  - Exempt a package.json and lockfile diff that only bumps mindplan-mcp: lockfile diffs are brittle to parse, and any other dependency bump in a claimed manifest hits the same wall
  - Keep the full check in the Stop hook: an agent mid-work is sent back every turn for a record it cannot write until the change is decided
- Why: Recording a change (revision, confirmation, or text fix) is a hand-off duty that needs a change id the work may not have yet; a migrating consumer was sent back every turn over an uncommitted dependency bump in a claimed package.json.
- Consequences: An agent can end turns with unrecorded shipped changes; it learns of them at run_check, at push, or in CI.
- Change: migration-friction
- Date: 2026-12-07
