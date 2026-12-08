### d-baselines-stored-lists

- Decision: Code that predates the graph is tolerated through two server-written lists in the planning tree (unmapped files and known import violations), and an entry counts only when the base branch already had what it names.
- Alternatives:
  - Derive tolerance from git with no stored list (any unowned file on the base branch passes): far less code, but an unowned file that once reaches the base branch is forgiven forever, and reaching full coverage would need a switch nobody flips
  - Narrow sources and widen them while mapping: needs no code, but it switches the import rule off between shipped nodes outside the universe and lets new files appear unowned in excluded folders
  - One catch-all node that claims everything: exclusivity makes every carve-out a revision with a decision, and its text would describe nothing
  - Make nodes coarser until the import rules pass: the check goes green over the same tangle and nothing measures it
- Why: Adoption has to start green without a rewrite and still hold new code to the rules. A stored list that accepts only what the base branch had keeps today's guarantee for everything not on it, and an empty list is today's check.
- Consequences: Every checkout of a project that holds a list needs a release that reads it. Moving or renaming an unmapped file makes it a new file that needs an owner. The check reads the base branch's copy of each importing file that has a listed violation.
- Change: existing-codebases
- Date: 2026-12-07
- Nodes: f-compiler-rules, i-check-integrity, i-edit-brief, i-claim-files, i-change-status, f-framework-docs
