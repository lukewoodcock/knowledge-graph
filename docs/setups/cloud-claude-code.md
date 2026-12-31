# Claude Code in the cloud, graph on your machine

The usual setup. You work with Claude as you do now. Your changes become notes in
a vault on your machine, written by a local model, and Claude can read them back
in any repository you connect.

## When to choose it

- You already use Claude Code, and may use it on this code.
- You want past decisions and code to be there in the next session, in this
  project or another.

If the code or the notes may not reach a cloud model, use
[a local session](local-only.md) instead.

## What leaves your machine

| What | Where it goes |
|------|---------------|
| Your session, as always: prompts, and the files Claude reads | Anthropic, or the provider you use Claude Code with |
| **The notes a recall opens**, and the excerpts its search returns | The same place |
| Up to three note excerpts with every prompt, if you turn on [context injection](../claude-code.md#context-injection-userpromptsubmit-hook) | The same place |
| Captures, the notes written from them, links and search | Nowhere: your machine only |

So the graph is local, but reading it from a cloud session is not:

- **Claude can recall without being asked.** Connecting a repository allows the
  recall tools, and Claude may use them when a request leans on past work.
- **A recall searches the whole vault**, not just this project. If some notes must
  never reach the provider, keep them in [a sandbox](sandbox.md) that no cloud
  session is connected to.

## Set it up

1. Get the service running: [with the Ollama app](kg-service.md) or
   [in Docker](docker.md).

2. Connect the repository. This adds the capture hooks, `/recall` and
   `/remember`, and nothing reaches its git. It shows what it will do and asks
   first.

   ```bash
   cd ~/code/billing
   kg wire
   ```

3. Start a new Claude Code session there. A session that was already open doesn't
   have the hooks: `/exit` it and run `claude --resume`.

   ```bash
   claude
   ```

   Trust the folder, and approve the `knowledge-graph` MCP server if asked. Until
   the folder is trusted, Claude Code ignores part of the settings.

If you'd rather commit the settings to the repository, connect it
[by hand](committed-settings.md) instead.

## Check it works

In the session, `/mcp` lists `knowledge-graph` as connected and `/hooks` lists a
`Stop` hook. Ask Claude for a small change, or make a commit, then:

```bash
kg check
```

It prints one line for each thing it looked at, and says what to do about any
marked `TODO`. The last line counts the project's notes. Writing one takes the
local model some seconds, or longer when several are waiting.

Then ask for it back, in this repository or another you connected:

```
/recall what did I change in billing today?
```

## Day to day

- **Code notes write themselves:** after each turn that changed files, and after
  each commit.
- **Decisions and todos don't.** Type `/remember` before you leave a session worth
  keeping. Only you can start it. Outside a session,
  [`kg note`](../local-harness.md#kg-note) saves one you write.
- **To leave one session out,** start it with `KG_DISABLE=1 claude`. Its turns and
  the commits it makes aren't captured.
- **Work from before you connected it** can be [sent too](add-history.md).

What each hook and skill does in detail is in
[In Claude Code](../claude-code.md).

## Undo it

```bash
kg unwire
```

It removes what `kg wire` added and gives the files back as they were. Restart the
repository's sessions. Notes already written stay in the vault. Then undo the
service, on its own page, if you don't need it for anything else.
