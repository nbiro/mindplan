### d-revisions-never-block

- Decision: A revision whose live node changed under it goes back to draft with live_changed naming the changed parts; parts it never touched take the new live text, and nothing is recorded as a conflict or refused.
- Alternatives:
  - Record conflicts on the revision and refuse ready and ship until rebase_revision and resolve_conflict settle each one (two extra tools, and a sibling's ship could block unrelated work)
- Why: A reset to draft gives the same guarantee, that a revision ships only after it was re-judged against the live text it replaces, without blocking other work or adding tools, and git merges stay conflict-free.
- Consequences: Agents re-read live where live_changed points and move the revision to ready again; a node may hold several revisions, one per change.
- Change: slim-rework
- Date: 2026-12-07
- Nodes: f-revision-model, f-territory-store, i-revise-node, i-change-status, i-edit-territory
