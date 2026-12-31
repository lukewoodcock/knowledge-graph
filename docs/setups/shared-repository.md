# A repository you share

`kg wire` connects a repository without anything reaching its git: no file to
commit, nothing in `git status`, nothing your colleagues can see.

## When to choose it

- Others work on the repository, and your notes are none of their business.
- You may not add tooling to it, or don't want to ask.

It is also the simplest way for a repository of your own, unless you want the
settings committed: then see [by hand](committed-settings.md).

## What leaves your machine

What [your Claude Code session](cloud-claude-code.md#what-leaves-your-machine)
sends, and nothing through the repository. Think about two things before you
connect someone else's code:

- **Its code goes into your notes,** and a recall in another project can bring it
  up there. If it must stay apart, connect it to [a sandbox](sandbox.md).
- **If it may not reach a cloud model,** neither may its notes: use
  [`kg local`](local-only.md).

## Set it up

With [the service](kg-service.md) running:

```bash
cd ~/code/team-app
kg wire
```

It lists what it will add and asks first. It adds:

| Where | What | Why git doesn't see it |
|-------|------|------------------------|
| `.claude/settings.local.json` | The capture hook, the recall permissions, the service's address | Listed in `.git/info/exclude`, which is never committed |
| `.claude/skills/recall`, `remember` | The two skills | The same |
| `.mcp.json` | The recall tools | The same. If the repository has its own, that is left alone and the tools go in your Claude Code settings instead |
| `.git/hooks/post-commit` | A block that captures each commit in the background | Git's own folder. A hook that is there keeps running |

If `git status` looks any different afterwards, it undoes itself.

Then start a new Claude Code session, and trust the folder.

## Check it works

```bash
git status            # nothing new
kg wire --status      # what is there
kg check              # whether captures arrive
```

## When it does something else

- **The commit hook is left out.** `kg wire` says why. The usual reason is
  `core.hooksPath`, which tools such as Husky set to a folder that is shared.
  Claude's turns are still captured; for your own commits, run
  [`kg backfill --send`](add-history.md) now and then.
- **`git clean -fdx` removes the files,** as it does everything git ignores. Run
  `kg wire` again.
- **Worktrees:** connect the main checkout, not a linked worktree. Commits in all
  of them are captured.
- **It refuses to start.** The files it would add are already committed, or a skill
  of the same name is there. It has changed nothing.

[`kg wire`](../local-harness.md#kg-wire) has the details.

## Undo it

```bash
kg unwire
```

It removes only what it added, and leaves the repository as it was. Notes already
written stay in the vault: they are yours to delete.
