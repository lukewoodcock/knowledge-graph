# A fresh main vault

You start again with an empty vault and keep the old one aside.

## When to choose it

- The old vault is full of trial notes, or notes you don't want recalled any more.
- You are about to use the graph for something it shouldn't mix with. If you want to
  keep using both, [a sandbox](sandbox.md) is the better way.

## What leaves your machine

Nothing. It is also the way to make sure that old notes stop leaving it: a session
can only recall what is in the vault its service runs on.

## Set it up

The new vault takes the old one's place, so every repository you connected keeps
working and nothing has to be connected again.

1. See that nothing is waiting: the last lines of the service's log should be
   finished runs, since stopping it loses what is still in the queue.

   ```bash
   tail ~/.local/share/knowledge-graph/service.log
   ```

2. Swap the folders. This is the default place; use your own if you
   [chose another](kg-service.md#set-it-up).

   ```bash
   kg service stop                      # stops every service, sandboxes too
   cd ~/.local/share/knowledge-graph
   mv vault vault-old
   mkdir vault
   kg service start
   ```

   With Docker, use `docker compose stop knowledge-graph` and
   `docker compose start knowledge-graph` around the same two commands, on the folder
   in `VAULT_HOST_PATH`.

3. Bring over the notes you still want, if any. Copy the files, keeping their
   folders, and restart the service so it indexes them:

   ```bash
   mkdir -p vault/memos
   cp vault-old/memos/2026-12-01_Use_Postgres.md vault/memos/
   kg service stop && kg service start
   ```

   A link to a note you left behind does no harm: recall ignores it.

4. In Obsidian, open `vault-old` as a vault if you still want to read it. Restart open
   Claude Code sessions, which may have old notes in their conversation.

## Check it works

```bash
kg service status
kg tags          # "No tags." for an empty vault
```

In a connected repository, `kg check` counts 0 notes, and `/recall` finds nothing
until there are new ones.

## Undo it

```bash
kg service stop
cd ~/.local/share/knowledge-graph
mv vault vault-new && mv vault-old vault
kg service start
```

Commits made while the service was off can be sent with
[`kg backfill --missed --send`](add-history.md).
