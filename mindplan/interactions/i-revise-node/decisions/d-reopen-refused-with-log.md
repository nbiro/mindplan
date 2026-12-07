### d-reopen-refused-with-log

- Decision: open_next on a shipped node is refused once with the node's dependents count and its change log, and opens the revision only on a retry with force and a one-sentence why in the same session.
- Alternatives:
  - Detect hotspots from churn counts and fan-in/fan-out thresholds and warn or block when a node keeps being reopened
- Why: Thresholds were guesses that produced noise and needed their own config and caches; showing the advice and the real history at the moment of choice is deterministic, costs nothing, and leaves the judgment to the agent.
- Consequences: Each shipped node keeps a change log of at most 10 entries (revised, linked, touched); the server judges and counts nothing at reopen.
- Change: slim-rework
- Date: 2026-12-07
- Nodes: i-revise-node, f-territory-store, f-compiler-rules, f-orientation-ledger
