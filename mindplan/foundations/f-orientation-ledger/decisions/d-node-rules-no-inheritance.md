### d-node-rules-no-inheritance

- Decision: A node's rules and decisions reach the agent only with that node; nothing is inherited along belongs_to, depends_on, or affects, and the orientation gate applies only to nodes that have rules of their own.
- Alternatives:
  - Inherit rules and decisions along edges (Capability to Interaction, Foundation to dependents, Bug target) and gate every write on the whole reaching set
- Why: Inheritance bloated every reply and made the gate trip on edits to distant nodes; a node reply lists each linked node with its rule count, so the agent can ask for the ones it needs.
- Consequences: A rule that must apply to many nodes is a project rule; a node without rules is never gated.
- Change: slim-rework
- Date: 2026-12-07
- Nodes: f-orientation-ledger, i-orient-plan, f-plan-views, f-graph-search
