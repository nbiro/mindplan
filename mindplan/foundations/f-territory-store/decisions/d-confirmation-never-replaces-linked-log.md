### d-confirmation-never-replaces-linked-log

- Decision: A confirmation never replaces a linked log entry of the same change, and a linked entry written over a confirmation keeps its note.
- Alternatives:
  - Keep last-write-wins between touched and linked: loses either the edge list or the confirmation's note, depending on order.
  - Stop link_nodes from pointing at confirm while an edges-only revision is open: the loss would remain for agents that confirm anyway.
- Why: One file per change holds one entry, and both records say something the Reopen refusal shows; the server-written edge list is the stronger record, so it stays the kind and carries the note.
- Change: write-reply-hints
- Date: 2026-12-07
