### d-keyword-only-search

- Decision: Graph search ranks by keyword only, over ids, titles, descriptions, aliases, headings, and claim paths, with an exact id first; there is no embedding model or search index.
- Alternatives:
  - Hybrid ranking that fuses keyword scores from an on-disk full-text index with semantic vectors from a downloaded embedding model
- Why: The model download, native dependencies, and index cache cost install time and determinism for little gain on graphs of this size; aliases cover the synonyms the semantic half caught.
- Consequences: Search needs no network and gives the same answer everywhere; nodes that need synonyms carry aliases.
- Change: slim-rework
- Date: 2026-12-07
- Nodes: f-graph-search, i-orient-plan, f-mcp-runtime, i-doctor, i-find-text
