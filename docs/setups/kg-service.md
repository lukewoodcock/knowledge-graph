# The service with the Ollama app

The service runs in the background as an ordinary process, started with
`kg service`, and uses the Ollama app on your machine. Every other setup that
keeps the models local builds on this one or on [Docker](docker.md).

## When to choose it

- You use a Mac: the Ollama app runs models on the GPU, which a container on
  macOS can't.
- You already have Ollama, or don't use Docker.
- You want [sandboxes](sandbox.md) or [`kg local`](local-only.md).

It is built for macOS, and its tests also run on Linux. Windows isn't tested.

## What leaves your machine

Nothing: captures, notes, search and both models stay on it. Only the install
downloads anything. What a Claude Code session sends is another matter: see
[the setup you connect it with](cloud-claude-code.md#what-leaves-your-machine).

## Set it up

You need Node 20 or later, git, and [Ollama](https://ollama.com/download),
running.

1. Pull the two models: one writes and links the notes (6.6 GB), the other
   makes them searchable (0.7 GB).

   ```bash
   ollama pull qwen3.5:9b
   ollama pull bge-large
   ```

2. Build this repository and put `kg` on your PATH. Keep the checkout: `kg`, and
   every repository you wire, run from it.

   ```bash
   git clone https://github.com/lukewoodcock/knowledge-graph.git
   cd knowledge-graph
   npm install && npm run build && npm link
   ```

3. Choose where the vault goes. By default it is
   `~/.local/share/knowledge-graph/vault`. For a folder that is easier to open in
   Obsidian, write its full path in `~/.config/knowledge-graph/kg.json`:

   ```json
   { "vaultPath": "/Users/you/Documents/knowledge-graph" }
   ```

   Use a folder of its own. In an existing Obsidian vault, every note you have
   there would be indexed too, and could be recalled into a session.

4. Make the folder, then start the service. It won't start without it, so a
   mistyped path never becomes a second vault.

   ```bash
   mkdir -p ~/Documents/knowledge-graph
   kg service start
   ```

Then [connect a repository](cloud-claude-code.md). To see the graph, open the
folder as a vault in Obsidian.

## Check it works

```bash
kg service status
kg note learning "The service works" -m "Written by hand to try the setup."
```

The first prints `running` and the address. The second prints the name of the
note it saved, which is now a file under `memos/` in the vault.

## Day to day

- **It doesn't start by itself** after a restart of the machine: run
  `kg service start` again. Commits made while it is off are listed, and
  [`kg backfill --missed`](add-history.md) sends them.
- **Captures wait in memory.** Before you stop it, check that the last one is
  done: `~/.local/share/knowledge-graph/service.log` has a line for each finished
  run.
- **`kg service stop` stops every service**, [sandboxes](sandbox.md) included.
- **Edits you make in Obsidian** reach search after a restart, or after
  `npm run reindex` in the checkout.
- **To update:** `git pull && npm install && npm run build`, then
  `kg service stop` and `kg service start`.

Ports, models and paths are all
[settings](../local-harness.md#settings).

## Undo it

`kg unwire` each repository you connected, then:

```bash
kg service stop
npm unlink -g knowledge-graph
```

Your notes stay where they are: they are plain markdown files. Delete the vault,
`~/.local/share/knowledge-graph`, `~/.local/state/knowledge-graph` and
`~/.config/knowledge-graph` yourself if you want nothing left, and
`ollama rm qwen3.5:9b bge-large` if nothing else uses the models.
