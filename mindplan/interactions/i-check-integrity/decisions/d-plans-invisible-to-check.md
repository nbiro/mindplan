### d-plans-invisible-to-check

- Decision: Work in draft or ready is invisible to the check: a plan's claims own nothing and its edges and text produce no failure, warning, or info line; it is judged by the gates of ready, in-progress, and ship.
- Alternatives:
  - Let the check judge plans too (planned edges, draft claims reserving files, drift and stale-text warnings on open plans)
- Why: Judging plans made the check fail on work nobody had started and coupled unrelated branches; the move gates already judge a plan at the moment it matters, and a clash between plans surfaces when the second one starts.
- Consequences: Code for a node is written after it moves to in-progress; a file on disk that only a plan claims fails Coverage with the fix to start that plan.
- Change: slim-rework
- Date: 2026-12-07
- Nodes: i-check-integrity, f-compiler-rules, i-claim-files, i-change-status
