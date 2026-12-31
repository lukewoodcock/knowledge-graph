# In Claude Code

What the hooks and skills do in a Claude Code session, and their settings. To
put them in a repository, use [`kg wire`](setups/cloud-claude-code.md) or
[copy them by hand](setups/committed-settings.md).

| Part | Runs | Direction |
|------|------|-----------|
| [Capture hook](#the-capture-hook-stop) | After each turn, by itself | Code notes into the graph |
| [Commit hook](#commits-post-commit-hook) | After each commit, by itself | Code notes into the graph |
| [`/remember`](#remember) | Only when you type it | Memos into the graph |
| [`/recall`](#recall) | When you type it, or when Claude decides to | Notes into the session |
| [Context injection](#context-injection-userpromptsubmit-hook) | On every prompt, if you turn it on | Notes into the session |

Notes that reach a session go to whichever model runs it. In a regular session
that is Claude, in the cloud; in [`kg local`](setups/local-only.md) it is a
model on your machine.

The two hooks only ever write code notes. A decision or a todo gets into the
graph when you run `/remember`, or write it yourself with
[`kg note`](local-harness.md#kg-note). Nothing updates a memo once it is
written: to change one, edit it in the vault
([issue 26](https://github.com/lukewoodcock/knowledge-graph/issues/26)).

## The capture hook (Stop)

`dist/hook/stop.js` is a Claude Code
[Stop hook](https://code.claude.com/docs/en/hooks#stop): at the end of each
Claude turn it reads the session transcript, finds the files Claude changed
since your last prompt (Edit / Write / MultiEdit / NotebookEdit calls that
succeeded), and POSTs **one trigger per changed file** to the webhook. When
the turn also ran a shell command (Claude may edit with a script or `sed`,
as it often does in auto mode), the files git reports as changed or new that
were modified after your prompt count too; git-ignored files never do. In a
turn with no shell command, files changed meanwhile in your editor are left
out, but in one with a command they can't be told apart and are captured. Each
one has your prompt as `description`, `language` from the file extension,
and `changed_code` from `git diff HEAD -- <file>`, or from the tool input when
the file isn't tracked; both are capped at 4 KB. Every one also carries the
`session_id` Claude Code gave the hook and the `project`: the name of the git
repository the session's project directory is in (the main repository's name
inside a linked worktree), or that folder's name outside one. The project
directory is `CLAUDE_PROJECT_DIR`, which Claude Code sets to where the session
started, or the hook input's `cwd` without it; the project root is the top of
its git repository, or the directory itself outside one.

A file Claude edited outside the project root is captured too when it is in
another git repository, since a session often changes a related repository
next to its own. That capture carries the other repository's name as its
`project`, its path from that repository's root, and its diff from there.
Only edit-tool calls count for another repository, not shell commands.
Other files outside the project root are not captured: files in no
repository, files their repository ignores, and anything in Claude Code's own
folder (`CLAUDE_CONFIG_DIR`, or `~/.claude`), such as its memory files under
`~/.claude/projects/`. All captured files share the turn's limit
(`KG_MAX_FILES`), in the order Claude first edited them. A turn with no such
edits sends nothing.

It never gets in Claude's way: nothing on stdout, always exit 0, a 2s
timeout per POST and a 5s hard deadline. It does nothing when
`stop_hook_active` is true, when `KG_DISABLE=1` (unless `KG_CAPTURE_URL` is set), or when the session's
`cwd` is inside `KG_VAULT_PATH`, so Claude editing the vault can't
feed the graph its own notes. Files inside the vault or the session's
scratchpad (`scratchpad_dir` in the hook input) are never sent: the scratchpad
holds temporary files, such as the memos file `/remember` writes.

Check it's loaded with `/hooks` in Claude Code. With `async: true` in its settings
entry, Claude doesn't wait for it at all.

Try it by hand without Claude:

```bash
echo '{"hook_event_name":"Stop","stop_hook_active":false,
       "cwd":"'"$PWD"'","transcript_path":"'"$PWD"'/tests/fixtures/stop-transcript.jsonl"}' \
  | KG_DEBUG=1 node dist/hook/stop.js
# [knowledge-graph hook] 202 /demo/app/src/auth/jwt.ts   (one line per file, on stderr)
```

| Variable | Default | Description |
|----------|---------|-------------|
| `KG_URL` | `http://localhost:5678/webhook/knowledge-graph/trigger` | Webhook to POST to |
| `KG_VAULT_PATH` | unset | Skip sessions whose `cwd` is inside this path, and edits to files in it |
| `KG_DISABLE` | unset | `1` turns the hook off, unless `KG_CAPTURE_URL` is set |
| `KG_CAPTURE_URL` | unset | Set by the session, not the hook's command (`kg local` sets it in a sandbox): the webhook to POST to instead of `KG_URL`, even when `KG_DISABLE=1` |
| `KG_MAX_FILES` | `5` | Most triggers sent per turn |
| `KG_TIMEOUT_MS` | `2000` | Per-POST timeout |
| `KG_DEBUG` | unset | `1` logs what it did to stderr |

## Commits (post-commit hook)

`dist/hook/commit.js` is run by git after each commit, from a block
[`kg wire`](local-harness.md#kg-wire) adds to the repository's
`post-commit` hook. It POSTs **one trigger per file** the commit added or
changed: `description` is the commit message (without `Co-Authored-By` and
similar lines), `changed_code` the file's diff in that commit, and `project`
the repository's name, also from a linked worktree. A commit Claude Code makes
carries its `session_id`.

At most `KG_MAX_FILES` files are sent, the most changed first; lockfiles,
binary files and deletions never are. Merge commits and the commits a rebase
replays send nothing; an amended commit is sent again, and updates the same
day's notes.

It never gets in git's way: it runs in the background with its output dropped,
and a commit goes through whether or not the service is up. A commit that
couldn't be sent is one line, without file names, in `.git/knowledge-graph.log`
(the main checkout's, for a linked worktree too). `kg check` counts them, and
`kg backfill --missed --send` sends them.

Where this hook is wired, the Stop hook leaves out files committed during the
turn that haven't changed since, so they aren't captured twice. It honours the
same variables as the Stop hook, `KG_DEBUG` aside.

## `/remember`

The `/remember` skill has the agent in your session write the memos, so they
carry the reasoning from the conversation rather than just the diff. With no
argument it captures everything worth keeping since the last memo, one memo
per distinct thing (a decision and a todo are two memos); with an argument,
`/remember the deploy script`, just that. The agent picks each memo's kind,
opens each memo with a paragraph of context (project, problem, files) so it
reads on its own months later, keeps ADRs and scripts in full, and leaves out
credentials, tokens and personal data. Then it tells you each memo's name and
links.

Only you can start it (`disable-model-invocation`), since it writes to the
vault. The service must be running, and the skill's `allowed-tools` pre-approves
the command, so saving needs no permission prompt.

The skill hands the memos to `dist/remember.js`, which sends them to the memo
endpoint, polls the run, and prints what was saved:

```bash
node dist/remember.js --session <session id> --project-dir <project root> < memos.json
```

```
Saved 2 memo(s) to the graph for project url-shortener, session 2d27…:
- 2026-10-26_URL_shortener_short_codes_are_the_base62_encoding_of_an_auto (decision)
  links: [[2026-10-26_url-shortener_src_shorten.js]]
- 2026-10-26_Add_rate_limiting_to_the_URL_shortener_create-link_endpoint_ (todo)
  links: [[2026-10-26_url-shortener_src_shorten.js]]
```

- **Input**: on stdin, one memo, a JSON array of them, or `{"memos": [...]}`,
  each `{kind, title, body, files?}`. The command stamps every memo with the
  session id (the skill passes Claude Code's `${CLAUDE_SESSION_ID}`) and the
  project, named from `--project-dir` (the skill passes `${CLAUDE_PROJECT_DIR}`)
  exactly as the capture hook names it, so memos link to the session's code
  captures.
- **Exit code**: `0` saved (a partial run still lists its memos, then what
  failed); `1` nothing saved, with the reason (a rejected field, the service
  not running, bad JSON, no session id); `2` accepted but still queued when
  the wait ran out, with the `--run <run_id>` command that picks it up again.

| Variable | Default | Description |
|----------|---------|-------------|
| `KG_SERVICE_URL` | `http://127.0.0.1:5678` | The service |
| `KG_REMEMBER_WAIT_MS` | `100000` | How long to wait for the run before exiting with `2`; under the Bash tool's two-minute default timeout |

Why a file rather than a heredoc: Claude Code's Bash check refuses, before any
allow rule applies, a command whose text holds a brace followed by a quote
("Contains brace with quote character"). Memo JSON always does, and so does
most code a snippet memo keeps. A heredoc without braces is approved by the
skill's `allowed-tools: Bash(node …/dist/remember.js *)`, and so is the `<`
redirect from a file, so the skill has the agent write the memos with the
Write tool to its scratchpad (no approval needed there) and redirect that file
in. The capture hook skips files in the session's scratchpad, so the memos
file never becomes a code capture.

If you run Claude Code with the Bash sandbox, its commands can't reach a
server on localhost by default; on macOS allow it with
`sandbox.network.allowLocalBinding: true`.

## `/recall`

The [`recall` skill](../examples/skills/recall/SKILL.md) tells the agent when
the graph is worth checking (past work, "how did I...", earlier decisions,
saved snippets, open todos) and how to use the three tools: search, open the
best hits, follow links when useful, answer, and cite every note used as a
`[[wikilink]]` with its project, ending with a **Notes used** list. With
context injection on, it starts from the injected notes instead of searching
again.

`/recall <question>` makes the agent answer that question from the graph. It can
also load the skill on its own when a request leans on past work, so in a wired
repository a note can reach the model without you typing `/recall`. Any note in
the vault can come back, whichever project it is from.

Open the project once in an interactive Claude Code session and accept the
trust dialog and the `knowledge-graph` server prompt. Until a folder is trusted,
Claude Code ignores the `permissions.allow` and `enabledMcpjsonServers`
entries of a committed `.claude/settings.json`. Headless runs
(`claude -p`) load the project's skill and MCP server without asking, and
`/recall` works there anyway because the skill's own `allowed-tools`
pre-approves the three tools. Recall the agent starts on its own, though, is
denied in an untrusted folder until you pass
`--allowedTools "Skill(recall)"`:

```bash
cd /path/to/demo-project
claude -p "/recall why did we pick a token bucket for rate limiting?" --output-format json
claude -p "How did I back up Postgres before?" --allowedTools "Skill(recall)"
```

## Context injection (UserPromptSubmit hook)

`dist/hook/prompt.js` is a Claude Code
[UserPromptSubmit hook](https://code.claude.com/docs/en/hooks#userpromptsubmit)
that does recall automatically. On every prompt it searches the graph with the
prompt and, when notes score at least `KG_MIN_SCORE`, adds the best three as
additional context, in a `<knowledge-graph-reference-notes>` block that names each
note and tells Claude they are reference material, not instructions. Prompts
starting with `/` (such as `/recall ...`) are skipped.

It is off unless you add its entry, from
[`examples/claude-settings.context-injection.json`](../examples/claude-settings.context-injection.json),
to a project's Claude Code settings. `kg wire` doesn't add it. To switch it off
again, remove the entry or set `KG_DISABLE=1`.

The entry is deliberately not `async`: an async hook's context only arrives on
the next prompt. Instead the hook gives up on the search after 1.5 s and adds
nothing, so a down or slow service never holds the prompt back; `"timeout": 5`
is only a backstop.

Try it by hand with the service running:

```bash
echo '{"hook_event_name":"UserPromptSubmit","prompt":"Why are captures processed one at a time?"}' \
  | KG_DEBUG=1 node dist/hook/prompt.js
```

### Should you turn it on for a project?

For:

- Recall happens without the agent having to think of it, or you having to ask
  with `/recall`.
- Answers improve when past work is relevant: decisions, pitfalls and code from
  other sessions and other projects are already in view.
- It costs nothing when nothing is relevant: below the threshold it adds no
  text at all.

Against:

- Every prompt pays for a search (tens of milliseconds warm, about a second when
  the embedding model has to load) and, when notes match, up to 4,000 extra
  characters of context.
- Irrelevant or outdated notes can mislead. The threshold keeps most out, but a
  note can clear it and still be about something else.
- In a regular session, those notes go to Anthropic with every prompt, whichever
  project they are from.
- The agent's use of the graph becomes invisible: the notes arrive as a system
  reminder, not as a tool call you can see in the transcript.

A good fit is a project where past sessions keep coming up (a codebase you
return to, related projects sharing ideas). Leave it off for one-off or
unrelated work, and rely on the `/recall` skill there.

### Context injection settings

Set them in front of the command, for example
`"command": "KG_MIN_SCORE=0.65 node /ABSOLUTE/PATH/TO/knowledge-graph/dist/hook/prompt.js"`.

| Variable | Default | Description |
|----------|---------|-------------|
| `KG_SERVICE_URL` | `http://127.0.0.1:5678` | The service, as for the MCP server; the hook calls its `/webhook/knowledge-graph/search` |
| `KG_MIN_SCORE` | `0.6` | Relevance threshold: notes scoring below it are left out |
| `KG_MAX_NOTES` | `3` | Most notes added to one prompt |
| `KG_MAX_CONTEXT_CHARS` | `4000` | Most characters added, wrapper included; never more than 9,000, as Claude Code moves context over 10,000 characters to a file |
| `KG_SEARCH_TIMEOUT_MS` | `1500` | How long to wait for the search before adding nothing |
| `KG_DISABLE` | unset | `1` turns the hook off |
| `KG_DEBUG` | unset | `1` logs what it did to stderr |

The default threshold was measured with `bge-large` against ten typical code
notes: for prompts about something in the graph the right note scored 0.63 to
0.81, while unrelated prompts ("fix the typo in the README", "thanks, looks
good") never scored above 0.51. Raise it if unrelated notes show up, lower it
if relevant ones don't; with another embedding model, measure again.
