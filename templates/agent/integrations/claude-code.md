# Claude Code

From the project root:

```bash
claude mcp add mindplan -- npx mindplan-mcp
```

Or commit it to `.mcp.json` so everyone who opens the repo gets it, cloud containers included ([Claude Code MCP docs](https://docs.anthropic.com/en/docs/claude-code/mcp)):

```json
{
  "mcpServers": {
    "mindplan": { "type": "stdio", "command": "npx", "args": ["mindplan-mcp"] }
  }
}
```

Without a `package.json` that pins `mindplan-mcp` (`npm install -D mindplan-mcp`), run `claude mcp add mindplan -- npx -y mindplan-mcp@0.28`, or use `"args": ["-y", "mindplan-mcp@0.28"]` in `.mcp.json`. Then reload MCP servers and ask your agent to **set up MindPlan** ([what happens next](README.md)).

Then add the MindPlan plugin for its hooks (write guard, push guard, session brief, stop check):

```
/plugin marketplace add nbiro/mindplan
/plugin install mindplan@mindplan
```

The plugin runs the project's own `mindplan-mcp`, or `npx -y mindplan-mcp` when the project has none. Without the plugin, ask your agent for `setup_project({ install_hook: true })`: it adds the write and push guards to `.claude/settings.json`.
