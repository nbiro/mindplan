### d-rewrite-until-shipped

- Decision: A decision is rewritten by its id while the change that recorded it has not shipped; once shipped it is only superseded.
- Alternatives:
  - Keep every record append-only: a typo in an unshipped decision then leaves a superseded record and its replacement in the node for good.
  - A separate edit or delete tool: one more tool for a rare case, and the existing call already carries every field of the record.
  - Allow rewriting shipped records too: a later agent could no longer trust that the reason it read is the one the design shipped with.
- Why: An unshipped record is a draft like the revision text beside it, and a node holds current state, not the history of its drafts.
- Consequences: A rewrite replaces the whole record, so a field left out of the call is dropped.
- Change: agent-feedback-fixes
- Date: 2026-12-09
- Nodes: f-territory-store
