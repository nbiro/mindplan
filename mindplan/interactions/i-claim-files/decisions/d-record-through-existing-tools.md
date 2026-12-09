### d-record-through-existing-tools

- Decision: Recording goes through parameters of existing tools (patch_project for the unmapped list, set_implementation_files for known violations), and a known violation is recorded only by an explicit call made after the claim reply showed it.
- Alternatives:
  - A dedicated record tool or a survey tool: a seventeenth tool described in every session for a step most projects take once, when the record and claim replies already carry its facts
  - Record violations automatically when a slot takes over existing files: a wrong node type would be absorbed as debt without the agent looking, and the count would lose its meaning
- Why: The agent has to see each violation and choose between changing the model, changing the code, and recording it; and the tool count stays at sixteen.
- Change: existing-codebases
- Date: 2026-12-07
- Nodes: i-edit-brief
