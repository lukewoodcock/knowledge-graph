# Example Claude Code files

<!-- The empty <a id> tags in this file keep links to its old section names working. -->
<a id="example-claude-code-settings"></a>

The files that connect a repository to the graph. [`kg wire`](../docs/setups/cloud-claude-code.md)
fills them in and puts them in place for you. To copy them yourself, follow
[Settings you commit, by hand](../docs/setups/committed-settings.md).

| File | Goes to | What it does |
|------|---------|--------------|
| [`claude-settings.json`](claude-settings.json) | `<project>/.claude/settings.json` | The capture hook (`Stop`): sends a code capture for each file Claude changed in a turn. Also pre-approves the `/recall` skill and the three recall tools, and enables the MCP server |
| <a id="context-injection"></a>[`claude-settings.context-injection.json`](claude-settings.context-injection.json) | The same file, if you want it | Context injection (`UserPromptSubmit`): adds the most relevant notes from the graph to every prompt. <a id="should-you-turn-it-on-for-a-project"></a>[For and against](../docs/claude-code.md#should-you-turn-it-on-for-a-project), and its <a id="settings"></a>[settings](../docs/claude-code.md#context-injection-settings) |
| [`mcp.json`](mcp.json) | `<project>/.mcp.json` | The `knowledge-graph` MCP server: `search_notes`, `get_note`, `related_notes` |
| [`skills/recall/`](skills/recall/SKILL.md) | `<project>/.claude/skills/recall/` | The `/recall` skill |
| <a id="remember"></a>[`skills/remember/`](skills/remember/SKILL.md) | `<project>/.claude/skills/remember/` | The `/remember` skill: the agent in the session writes memos from the conversation and saves them to the graph |

Both hooks can live in one settings file: merge the `hooks.UserPromptSubmit` entry
next to `hooks.Stop`. Replace every `/ABSOLUTE/PATH/TO` placeholder, and build this
repository first (`npm run build`), so `dist/` exists.
