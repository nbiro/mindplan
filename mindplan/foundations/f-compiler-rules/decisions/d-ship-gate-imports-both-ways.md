### d-ship-gate-imports-both-ways

- Decision: At ship the import rule is judged in both directions, on imports out of the node's files and into them from other owners' files; the start gate stays as it is.
- Alternatives:
  - Keep judging outgoing imports only: claiming a file that a shipped node already imports passed every gate and left the check red on that other node
  - Judge both directions at start as well: a refactor starts with imports it is about to remove, so it could never start
- Why: A ship must not turn another node's imports illegal, and only the state a change leaves has to satisfy the import rule.
- Consequences: A ship reads the imports of every owned file once, not only the node's own.
- Change: existing-codebases
- Date: 2026-12-07
