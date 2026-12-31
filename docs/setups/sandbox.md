# A separate vault for some repositories

A sandbox is a second vault with its own service. Repositories connected to it
write their notes there and recall only from there.

## When to choose it

- Some notes mustn't mix with the rest: another client, another employer, or work
  you keep apart from your own.
- You want to try something without filling your main vault.

A sandbox keeps notes apart. It doesn't by itself keep them off a cloud model: that
depends on the session that reads them, below.

## What leaves your machine

The sandbox's service sends nothing. A cloud Claude Code session connected to a
sandbox sends the notes it recalls to the model provider, as
[with the main vault](cloud-claude-code.md#what-leaves-your-machine), but only
that sandbox's notes. For notes that no cloud model may see, use
[`kg local`](local-only.md) with the sandbox.

## Set it up

You need [the service with the Ollama app](kg-service.md): the main vault's folder
has to exist, though its service doesn't have to run.

```bash
kg service start acme             # creates it on its first start
cd ~/code/acme-app
KG_SANDBOX=acme kg wire           # connects this repository to it
```

The name is lowercase letters, digits and dashes. The sandbox lives in
`~/.local/share/knowledge-graph/sandboxes/acme/`; open its `vault` folder in
Obsidian as a vault of its own.

A repository belongs to one service at a time. One that was connected to the main
service is moved by the same command, and the notes it already made stay where
they are.

## Check it works

```bash
kg service status                 # the main one and every sandbox, with ports
kg check                          # in the repository: "wired to sandbox acme"
```

Then make a commit there, and look for its note in the sandbox and not in the main
vault:

```bash
kg tags acme --notes
```

## Day to day

- **Start it after a restart of the machine:** `kg service start acme`.
- **`kg service stop acme`** stops one. Without a name it stops them all, the main
  one included.
- **A note by hand:** `kg note decision "Use Postgres" -s acme -m "..."`.
- **Each sandbox has its own queue,** but they share one Ollama, so notes take
  longer when several are busy.

## Undo it

```bash
kg unwire ~/code/acme-app
kg service rm acme                # deletes the sandbox and its notes; asks first
```

To keep the notes, copy the `vault` folder out first. Its port isn't given to a
sandbox of another name, in case a repository is still connected to it.
