# MindPlan

This repository is planned as a MindPlan graph (`mindplan/`), served by the MindPlan MCP server. The graph exists so the product can grow by addition: the next feature should be new nodes and links, not reopened shipped ones.

- Before answering any questions or writing any code, call `get_project` and follow the playbook, the project description, and the project rules it returns. Project rules and node rules are mandatory; the server blocks writes until they reached you.
- A new behavior is a new node. Before you claim the files of a new feature, create its node (Interaction, Interface, or Foundation) and link it. A node describes behavior, not implementation.
- Write `mindplan/**` only through the MindPlan tools, never with host file tools. Reading its files directly is fine.
- Before handing work off, `run_check` must pass: every file has an owner, imports follow edges, and changed shipped code is recorded on its node. If a tool answers `Blocked: Version`, call `setup_project` first.
