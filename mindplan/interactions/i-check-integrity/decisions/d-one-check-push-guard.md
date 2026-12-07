### d-one-check-push-guard

- Decision: There is one check with no modes; run_check, the CLI check, the stop hook, and the Claude Code push guard all run it, and changed shipped code must be recorded on its node (text fix, revision in progress, or confirmation).
- Alternatives:
  - Keep a default check plus a stricter merge mode run by a CI merge gate (and an after-merge mode), with drift warnings in between
- Why: Two modes disagreed about the same branch and the strict one only ran in CI, after the agent had moved on; one check run before the turn ends and before a push holds the agent to the graph without CI.
- Consequences: CI is optional; the push guard binds the agent only, and a person pushing by hand is not checked.
- Change: slim-rework
- Date: 2026-12-07
- Nodes: i-check-integrity, f-agent-hook, if-claude-plugin, if-cli, f-source-index
