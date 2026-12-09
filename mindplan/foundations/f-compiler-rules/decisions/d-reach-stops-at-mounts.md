### d-reach-stops-at-mounts

- Decision: The dependents walk counts a node reached through mounts and does not go on from it, unless another edge kind reaches that node too.
- Alternatives:
  - Follow every dependent edge without limit (as before): where Interactions depend on the Foundation that mounts their Interface, every node reaches the whole graph and the count says nothing.
  - Show only direct dependents in the Reopen refusal and leave the walk alone: get_blast_radius and the blast radius decision trigger would stay saturated.
  - Stop at every Assembler, as the import reach does: a mounting Foundation need not be an Assembler, and an Assembler's own dependents are a real reach when the Assembler is the focus.
- Why: A node that depends on a mounting Foundation relies on that Foundation's contract, not on the Interfaces it mounts, so a change behind a mount does not reach it.
- Consequences: A change to an Interface or an Interaction no longer lists the nodes that share its runtime; the import rules still catch a real dependency between them.
- Change: agent-feedback-fixes
- Date: 2026-12-09
- Nodes: i-revise-node, i-assess-impact
