# History from before you connected a repository

Captures start when you connect a repository. `kg backfill` sends what came
before: past commits, or a past Claude Code session.

## When to choose it

- The repository has recent work worth recalling.
- The service was off for a while, and `kg check` says commits weren't sent.

Don't send years of it. Each file in each commit is one more note for the local
model to write, some seconds each, and old code makes for misleading answers. A few
weeks, or the commits of one piece of work, is usually what you want. For why
something was done, a [`kg note`](../local-harness.md#kg-note) says more than its
diff.

## What leaves your machine

Nothing: commits and transcripts are read from disk and go to the service the
repository is connected to. Once they are notes, they can be recalled like
[any other](cloud-claude-code.md#what-leaves-your-machine).

## Set it up

The repository has to be connected [with `kg wire`](cloud-claude-code.md), and its
service running. Everything below only lists what it would do, until you add
`--send`.

**Commits**, the last week's by default:

```bash
cd ~/code/billing
kg backfill
kg backfill --since "1 month ago" --branch main
kg backfill --since "1 month ago" --branch main --send
```

**Commits that couldn't be sent** because the service was off:

```bash
kg backfill --missed --send
```

**A Claude Code session**, from its transcript. Claude Code keeps them in
`~/.claude/projects/`, in a folder named after the repository's path, and deletes
old ones after a while:

```bash
ls -t ~/.claude/projects/*billing*/*.jsonl | head
kg backfill --session <file>
kg backfill --session <file> --only src/invoice.ts --send
```

This gives code notes with your prompts in them. It doesn't write memos: to get the
reasoning of an old session, resume it and type `/remember`.

## Check it works

```bash
kg check
```

The last line counts the project's notes, and the number grows while the service
works through them. Leave the service on until it stops growing: what is waiting is
only in memory.

## What to expect

- **Notes are dated today,** not on the day of the commit.
- **One note per file and day.** When several commits changed a file, its note
  describes the newest.
- **Merges, lockfiles, binary files and deletions** are left out, and so is
  everything after a commit's five most changed files.

[`kg backfill`](../local-harness.md#kg-backfill) has every option.

## Undo it

There is no command for it: delete the notes you don't want from the vault's
`code/` folder, then run `npm run reindex` in this checkout, or restart the service.
