# Nothing leaves the machine

`kg local` runs Claude Code on a model on your machine, with the same tools,
hooks and skills. The graph, `/recall` and `/remember` in it stay on the machine
too.

## When to choose it

- The code or the notes may not go to a cloud model.
- You can accept a slower and weaker model than Claude.
- You have the memory: the default model takes 22 GB with the window Claude Code
  needs. It has been used on a Mac with 48 GB.

For one question about your notes rather than a working session, `kg ask` is
faster, and just as local.

## What leaves your machine

Nothing that `kg local` knows of. It refuses a model that isn't local, removes
Anthropic credentials, turns off Claude Code's own traffic, refuses and logs all
other web traffic that goes through its proxy, and blocks `git push`.

These guard against accidents, not against a program that wants out:

- **A command that ignores the proxy isn't stopped.** `kg local` logs its
  connections and tells you when the session ends. It takes samples, so it can
  miss a short one. Only a firewall can rule this out.
- **`--allow-web` opens the proxy** for that session.
- **A later session can undo it all.** Two things to take care of:
  - `claude --resume` would send a local session's whole conversation to
    Anthropic. Step 4 below installs a guard against that.
  - Notes made in a local session go to the vault, where a cloud session in any
    repository connected to it can recall them. Give confidential work
    [its own sandbox](sandbox.md), as below, and never connect a cloud session to
    it.

## Set it up

1. Get the service running [with the Ollama app](kg-service.md), and have
   [Claude Code](https://code.claude.com/docs/en/setup) installed.

2. Pull the model for the session (22 GB):

   ```bash
   ollama pull qwen3.6:35b-a3b-coding
   ```

   For another, set `KG_LOCAL_MODEL`. It must be able to call tools.

3. Connect the repository to a sandbox of its own:

   ```bash
   kg service start acme
   cd ~/code/acme-app
   KG_SANDBOX=acme kg wire
   ```

4. Install the guard. It adds a hook to your own Claude Code settings that
   refuses a prompt when a local session is resumed in the cloud:

   ```bash
   kg local --install-guard
   ```

5. Work in it. The first start creates a copy of the model with a larger window,
   which takes a moment but no download.

   ```bash
   KG_SANDBOX=acme kg local
   ```

   Keep `KG_SANDBOX=acme` in front every time. Without it, `/recall` and
   `/remember` use the main vault. To resume later, use the command it prints when
   you leave, which has the sandbox in it.

From now on, plain `claude` in that repository is the thing to avoid: it runs in
the cloud and can read the sandbox's notes. To rule that out, don't connect the
repository at all (skip `kg wire`): `/recall` is then not there, but `kg note -s
acme` still saves notes, and nothing is captured by itself.

## Check it works

```bash
KG_SANDBOX=acme kg local -p "/recall what do we know about this project?"
cat ~/.local/state/knowledge-graph/local-egress.log
cat ~/.local/state/knowledge-graph/local-bypass.log
```

The first log has a line for each request that was refused, and may not exist yet.
The second has `watching` and `stopped` for each session, with a line between them
for anything that went around the proxy. Read both again after an update of Claude
Code, since its behaviour can change:
[The two egress logs](../local-harness.md#the-two-egress-logs) says what each line
means.

## Day to day

- **Ask for a recall.** Type `/recall` yourself: a local model often doesn't think
  of it.
- **Auto mode is slow,** since its safety check runs on the same model:
  [Auto mode](../local-harness.md#auto-mode).
- **Notes can wait.** Ollama may have to swap the session's model for the one that
  writes notes.

## Undo it

```bash
kg local --uninstall-guard
kg unwire ~/code/acme-app
kg service rm acme          # deletes its notes; asks first
ollama ls                   # then ollama rm the ...-kg-131072 copy and the model
```

Keep the guard for as long as you have local sessions you might resume.
