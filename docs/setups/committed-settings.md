# Settings you commit, by hand

You copy the example files into a repository of your own and commit them, so the
connection is part of the repository.

## When to choose it

- You want to see and change every line, or have the settings follow the repository
  to another branch or a fresh clone.
- Only you work on it. The files hold full paths on your machine, so they don't
  work for anyone else, or on a machine where this checkout is somewhere else.

Otherwise use [`kg wire`](cloud-claude-code.md). It also captures commits, and
`kg check`, `kg backfill` and `kg unwire` only know repositories it connected.

## What leaves your machine

The same as with [`kg wire`](cloud-claude-code.md#what-leaves-your-machine). On
top of that, the committed files show whoever can read the repository where your
vault and this checkout are.

## Set it up

1. Get [the service](kg-service.md) running.

2. Copy the files, and fill in the two paths. Use full paths without spaces: they
   become part of a shell command.

   ```bash
   export KG_DIR=~/code/knowledge-graph VAULT=~/Documents/knowledge-graph
   cd ~/code/my-app
   mkdir -p .claude/skills
   cp "$KG_DIR/examples/mcp.json" .mcp.json
   cp "$KG_DIR/examples/claude-settings.json" .claude/settings.json
   cp -R "$KG_DIR/examples/skills/recall" "$KG_DIR/examples/skills/remember" .claude/skills/
   perl -pi -e 's#/ABSOLUTE/PATH/TO/knowledge-graph#$ENV{KG_DIR}#g; s#/ABSOLUTE/PATH/TO/vault#$ENV{VAULT}#g' \
     .mcp.json .claude/settings.json .claude/skills/remember/SKILL.md
   ```

   If the repository already has a `.mcp.json` or `.claude/settings.json`, merge the
   entries into it instead of copying over it. What each file does is in
   [examples/README.md](../../examples/README.md).

3. If the service isn't on port 5678, change it in `.mcp.json`, and put the address
   in `.claude/settings.json` too: `KG_URL=http://127.0.0.1:<port>/webhook/knowledge-graph/trigger`
   in front of the hook's command, and `KG_SERVICE_URL` for `/remember`:

   ```json
   "env": { "KG_SERVICE_URL": "http://127.0.0.1:<port>" }
   ```

4. Commit the files, start a Claude Code session, trust the folder, and approve the
   `knowledge-graph` server.

[Context injection](../claude-code.md#context-injection-userpromptsubmit-hook) is
one more entry in `.claude/settings.json`, and off without it.

## Check it works

```bash
grep -r ABSOLUTE .mcp.json .claude      # prints nothing: every path is filled in
```

In the session, `/mcp` lists `knowledge-graph` as connected and `/hooks` lists
`Stop`. Ask Claude for a small change to a file, and a note for it appears in the
vault's `code/` folder. If it doesn't, [run the hook by
hand](../claude-code.md#the-capture-hook-stop) to see what it says.

## Undo it

Remove the two skill folders, the `knowledge-graph` entry in `.mcp.json`, and in
`.claude/settings.json` the `Stop` hook, the four recall permissions and
`enabledMcpjsonServers`. Commit that. Notes already written stay in the vault.
