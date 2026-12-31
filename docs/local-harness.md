# The local harness: the `kg` command

This page is the reference for every `kg` command and setting. For which to use
when, step by step, see the
[setups in the README](../README.md#which-setup-do-i-need).

A regular Claude Code session is the default harness: you work with Claude in
the cloud, and the capture hook, `/recall` and `/remember` connect it to the
graph. `kg local` is the harness to use when nothing may leave the machine:
Claude Code runs on a local Ollama model, with the same tools.

`kg` also runs the service in the background (`kg service`), saves notes you
write yourself (`kg note`), wires existing repositories (`kg wire`), says
whether their captures arrive (`kg check`), sends work from before they were
wired (`kg backfill`), lists a vault's tags (`kg tags`) and asks the Reader
(`kg ask`).

```bash
npm install && npm run build
npm link              # puts kg on the PATH, pointing at this checkout
kg --help
```

`kg` runs the built code in `dist/`, so run `npm run build` again after
pulling. `npm unlink -g knowledge-graph` takes it off the PATH.

## Settings

Every setting comes from an environment variable, else the config file, else
its default. The config file is `$KG_CONFIG`, by default
`~/.config/knowledge-graph/kg.json` (or under `$XDG_CONFIG_HOME`): a JSON
object with any of the keys below.

| Variable | Config key | Default | What it is |
|----------|------------|---------|------------|
| `KG_DATA_DIR` | `dataDir` | `~/.local/share/knowledge-graph` | The vault, the service log, sandboxes |
| `KG_VAULT` | `vaultPath` | `<data dir>/vault` | The main vault |
| `KG_STATE_DIR` | `stateDir` | `~/.local/state/knowledge-graph` | kg's own bookkeeping: the local-session registry and the egress logs, kept apart from your notes |
| `KG_SERVICE_PORT` | `servicePort` | `5678` | The main service, on 127.0.0.1 |
| `KG_SANDBOX_PORT_BASE` | `sandboxPortBase` | `5680` | First port a sandbox may take |
| `KG_SANDBOX_PORT_COUNT` | `sandboxPortCount` | `20` | How many ports sandboxes may take |
| `KG_OLLAMA_URL` | `ollamaUrl` | `http://127.0.0.1:11434` | Ollama, for the service, the Reader and `kg local`. Loopback only |
| `KG_LOCAL_MODEL` | `localModel` | `qwen3.6:35b-a3b-coding` | The model `kg local` runs Claude Code on |
| `KG_LOCAL_CONTEXT` | `localContext` | `131072` | Its context window (`num_ctx`) |
| `KG_LOCAL_MODEL_TAG` | `localModelTag` | `<model>-kg-<context>` | The Ollama model `kg local` creates with that window |
| `KG_LOCAL_PROXY_PORT` | `proxyPort` | a free port | The egress proxy's port |
| `KG_LOCAL_WATCH_MS` | `watchIntervalMs` | `500` | How often `kg local` looks for traffic that skips the proxy, in milliseconds |
| `KG_SERVICE_MODEL` | `serviceModel` | `qwen3.5:9b` | The service's chat model (`OLLAMA_MODEL`) |
| `KG_EMBED_MODEL` | `embedModel` | `bge-large` | The service's embeddings model (`OLLAMA_EMBED_MODEL`) |
| `KG_READER_MODEL` | `readerModel` | the local model | The Reader's model, for `kg ask` |

For example, to keep everything in one folder of your own:

```json
{ "dataDir": "/Users/me/kg-data" }
```

## `kg local`

```bash
kg local                          # an interactive session
kg local -p "/recall what did we decide about caching?"
kg local --resume <id>            # continue a kg local session
KG_SANDBOX=scratch kg local       # /recall and /remember on a sandbox
```

Any option it doesn't know goes to `claude`. What makes it local:

- **Model calls** go to Ollama's Anthropic-compatible API (`ANTHROPIC_BASE_URL`
  set to `KG_OLLAMA_URL`). Like the Reader, it refuses a non-loopback URL and an
  Ollama cloud model (a `cloud` tag, or one Ollama reports as remote), with no
  override.
- **Context.** Claude Code's prompt is large. `kg local` creates the model tag
  from `KG_LOCAL_MODEL` with `num_ctx` set to `KG_LOCAL_CONTEXT` (when it is
  missing or has another window) and sets `CLAUDE_CODE_MAX_CONTEXT_TOKENS` to
  match; without that, Claude Code assumes 1M tokens for a model it doesn't
  know, and never compacts in time.
- **Every model role** (default, Opus, Sonnet, Haiku, small-fast, subagent)
  uses that tag, and so does auto mode's safety check (see
  [Auto mode](#auto-mode)).
- **Claude Code's own traffic is off:** `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`,
  `DISABLE_TELEMETRY`, `DISABLE_ERROR_REPORTING`, `DISABLE_AUTOUPDATER` and
  `ENABLE_CLAUDEAI_MCP_SERVERS=false`. Every `ANTHROPIC_*` variable and other
  Anthropic credential (`CLAUDE_CODE_OAUTH_*`, the Bedrock, Vertex and Foundry
  switches) is removed from its environment.
- **MCP:** `--strict-mcp-config`, with a generated config holding the
  knowledge-graph server only.
- **Egress:** all other HTTP(S) goes through a proxy inside the `kg` process
  that refuses it and logs each host to `<state dir>/local-egress.log`, one line
  per request (`<time> blocked <host:port>`). `--allow-web` (or
  `KG_LOCAL_ALLOW_WEB=1`) lets it through, still logged. A program that doesn't
  use the proxy isn't stopped, but its connections are logged (see
  [The two egress logs](#the-two-egress-logs)).
- **No pushes:** Claude Code is given `--disallowedTools "Bash(git push:*)"
  "Bash(git push)"`, and the session's environment carries a `pushInsteadOf`
  rule (`GIT_CONFIG_COUNT`/`KEY`/`VALUE`) that rewrites every push URL to a
  transport that doesn't exist, so a push fails locally before any connection.
  Fetch and pull work. The rule is in that session's processes only.

Hooks and skills from the folder you run it in still apply, the capture hook
included. Each session also gets `KG_LOCAL=1`, for hooks that should behave
differently in a local session.

### Resuming, and the session guard

`kg local` records the id of each session it starts (a SessionStart hook passed
with `--settings`) in `<state dir>/local-sessions.txt`. On exit, when stdout is a
terminal, it prints the command that resumes the session locally:

```
kg local: resume this session locally with:
  kg local --resume 0f8fad5b-d9cb-469f-a165-70867728950e
```

A script that starts `kg local` with its own settings can set `KG_LOCAL_LAUNCHER`
to its own name, and the hint then resumes through that script
(`my-kg --resume <id>`), so the session comes back with the same settings.

Claude Code's own hint, `claude --resume <id>`, would continue the session on
Anthropic, with the whole conversation. To be stopped if you do that by
mistake, install the session guard:

```bash
kg local --install-guard      # adds a UserPromptSubmit hook to ~/.claude/settings.json
kg local --uninstall-guard    # removes exactly that hook
```

The guard runs in every Claude Code session. It refuses a prompt in a recorded
session when `ANTHROPIC_BASE_URL` isn't loopback, and lets everything else
through. It fails open: if anything goes wrong, the prompt goes through, so a
bug in it can't stop every session. It is only ever installed by that explicit
step; `$CLAUDE_CONFIG_DIR` moves the settings file it uses.

### Auto mode

In auto mode (`--permission-mode auto`, or Shift+Tab), a second model checks
each action that needs it before it runs. Claude Code normally asks Anthropic's
server to do that check, and Ollama can't pass the request through, so without
help every such action asks you instead. `kg local` sets
`CLAUDE_CODE_AUTO_MODE_SERVER=0` and `CLAUDE_CODE_AUTO_MODE_MODEL` to the local
tag, so Claude Code sends the check to the local model, like every other model
call.

- **It is slow.** Each check sends the classifier's long prompt (about 36k
  tokens) to the model, in one or two stages: 25 to 50 seconds a stage with the
  35B model on its own, longer while another session is using it. Read-only
  commands skip it.
- **It fails closed.** A stage that runs past Claude Code's limit (60 seconds
  for the first, 120 for the second in the trial; not configurable) or answers
  something unreadable denies the action. Claude Code can try again, and you
  can approve it yourself. With two sessions on one model this happens often.
- **It is told the knowledge-graph tools are yours.** `/recall` and `/remember`
  run `node <this repository>/dist/...`, from outside the project, which the
  check can block as code from an external source. `kg local` adds one line
  saying so to the check's environment (`autoMode.environment`, after
  `$defaults`, through `--settings`: Claude Code ignores `autoMode` in a
  folder's settings). It is context, not an allow rule: the check can still
  block, and then you can say in the session that the command is yours.
- **It is a weaker judge.** A local model catches the obvious (in the trial it
  blocked `rm -rf` outside the project), but it is not the model Anthropic uses.
  Deny rules, the push block and the proxy apply in every mode.

### Sandboxes

`KG_SANDBOX=<name> kg local` starts the sandbox's service if need be (creating
the sandbox on its first start) and points `/recall` and `/remember` at it,
through `--settings` env and the generated MCP config. The folder's capture
hook is wired to the main service in its own command (`KG_URL=…`), so the
session also sets `KG_CAPTURE_URL` to the sandbox's webhook, which the hook
prefers: code captures build notes in the sandbox. It sets `KG_DISABLE=1` as
well, for a capture hook built before `KG_CAPTURE_URL`: that one writes
nothing, rather than reach the main service. A folder that belongs to the
sandbox for good is better wired to it, with `KG_SANDBOX=<name> kg wire`: then
sessions started without `KG_SANDBOX`, and commits, go to the sandbox too. Run
`kg wire` again in a folder wired with an older build. See [`kg service`](#kg-service).

### The two egress logs

Both are in the state dir, and say different things:

- **`local-egress.log`** is the proxy's: what the session asked it for, and
  whether it was `blocked` or `allowed`.
- **`local-bypass.log`** is what went around it. The proxy only sees programs
  that honour `HTTPS_PROXY`. So for as long as the session runs, `kg local` also
  lists the network connections of every process in it (Claude Code, the MCP
  server, the proxy, anything a tool starts), twice a second, and logs each one
  that isn't to a loopback address: `<time> direct curl (pid 4242) ->
  203.0.113.7:443`. A UDP socket that isn't connected to one address can send
  anywhere, and nothing shows where, so it gets a line too: `<time> udp dig (pid
  4243) on *:5353, destination unknown`. Each is logged once however long it
  lasts. If there was any, `kg local` says so when the session ends.

Each session leaves a `watching` line and a `stopped` line in the second log, so
nothing between them means nothing was seen, not that nobody looked. It needs
`ps` and `lsof`. If they are missing or fail, or don't show the proxy's own
socket, `kg local` says that the session, or part of it, wasn't watched.

It only logs, and it can miss things:

- It takes samples, so a connection shorter than the interval can slip through.
  A shorter `KG_LOCAL_WATCH_MS` misses less and costs more processor time.
- Name lookups go through the system's resolver, not the session's processes, so
  they don't show.
- A program left running in the background is still watched after the one that
  started it ends. One that starts and cuts itself loose from its parent and its
  process group within one interval isn't, and nor is one run as another user.

To stop such traffic, or for a complete record, use a firewall.

### After upgrading Claude Code

Claude Code's behaviour isn't a contract: its environment switches and startup
calls can change in an update. The proxy fails safe (a new call is refused and
logged), so after upgrading, run a session and read both egress logs. In the
trial, the only request was Claude Code's startup fetch of the OAuth profile
from `api.anthropic.com`; it was refused, and the session carried on.

### Limits

- **Model memory.** Ollama may hold one large model at a time. While `kg local`'s
  model is loaded, captures can wait for a model swap. At 128k the 35B model
  takes 22 GB.
- **The push block guards against mistakes, not intent.** A command that
  clears the git environment variables gets past the second layer.
- **Recall works when you invoke it.** With an explicit `/recall`,
  `qwen3.6:35b-a3b-coding` calls the graph tools and answers with citations;
  left to choose, a local model may not. For a one-shot recall question, `kg
  ask` is faster ([ADR 0004](adr/0004-kg-local-is-the-local-working-harness.md)).

## `kg note`

```bash
kg note decision "Use Postgres for billing" -m "We chose Postgres because..."
git diff | kg note snippet "The retry wrapper" -f src/retry.ts
kg note todo "Add a retry" -t PAY-12          # opens your editor
kg note learning "Pipes" -m "..." -n          # print the memo, send nothing
kg note decision "..." -s scratch -m "..."    # into a sandbox
```

Saves a note you write as a memo, with no session and no model writing it.

- **The body** comes from `-m`, a pipe or file on stdin (never a terminal), or
  the editor: `$VISUAL`, `$EDITOR`, git's `core.editor`, else `nano`. The editor
  opens a template; lines starting with `#` are dropped, and a note left with
  only its context line is empty. An empty note sends nothing.
- **The ticket** (`-t` or `$KG_TICKET`) goes at the start of the title and
  becomes the session id, so a ticket's notes link up. Without one, the session
  is `notes-<date>`.
- **The project** is named the same way the capture hook names it.
- **It sends through the same code as `/remember`** (`src/remember.ts`), and
  reports what was saved and linked.

## `kg wire`

```bash
kg wire                    # the repository you're in; asks first
kg wire ~/code/billing -y
KG_SANDBOX=acme kg wire    # to a sandbox instead of the main service
kg wire --status
kg unwire
```

Wires an existing repository without anything reaching its git. (For a new
demo project, `demo/wire.mjs` still writes `.claude/settings.json`.)

- **Where things go:** the capture hook, the recall permissions, the MCP switch
  and `KG_SERVICE_URL` are merged into `.claude/settings.local.json`. `.mcp.json`
  and the two skills are hidden by a marked block in `.git/info/exclude`.
- **Each commit is captured too,** by a marked block in the repository's
  `post-commit` hook. It catches what the Stop hook can't see: commits you make
  yourself or in another tool, by a subagent, or in a session that started
  before the wiring. See [the commit hook](claude-code.md#commits-post-commit-hook).
  A hook that is already there keeps running, after the block. The hook is left
  out, and `kg wire` says why, when `core.hooksPath` is set (those hooks are
  shared or committed), or when the hook there is a link, isn't a shell script
  or is turned off.
- **To a sandbox:** with `KG_SANDBOX=<name>`, captures, recall and `/remember`
  all point at that sandbox, which must be running. A repository wired to
  another service is moved, with nothing left that names the old one. Running
  `kg wire` again without `KG_SANDBOX` keeps the sandbox; to go back to the main
  service, `kg unwire` first. Notes already made stay where they are.
- **Worktrees:** wire the main checkout; `kg wire` refuses a linked worktree. The
  commit hook covers every worktree. Claude Code also takes the Stop hook and
  the skills from the main checkout (seen with 2.1.358), and the MCP server too
  when the worktree is inside it, as in `.claude/worktrees/`.
- **A repository with its own `.mcp.json`** gets a local-scope MCP entry instead
  (`claude mcp add --scope local`), and its `.mcp.json` is left alone.
- **Checks first, then asks,** before writing anything: the files it would add
  aren't committed, the skill names aren't taken, `settings.local.json` is
  valid JSON, and the service runs.
- **It undoes itself** if `git status` (untracked files included) changes, for
  example when the repository's `.gitignore` un-ignores `.claude/`.
- **Running it again changes nothing.** It keeps a record of what it added in
  the git folder (`.git/knowledge-graph-wire.json`, never seen by git status).
  `kg unwire` removes only what is exactly ours: it gives
  `settings.local.json` and `.git/info/exclude` back as they were when nothing
  else changed them, otherwise removes our entries and keeps yours, and never
  removes the repository's own `.mcp.json`.

## `kg check`

```bash
kg check                   # the repository you're in
kg check ~/code/billing
```

Says whether a wired repository's captures reach the graph, one line per
thing it looked at, and what to do about each `TODO`. It changes nothing, and
exits 1 when there is something to do.

- Which service the repository is wired to, and whether it answers.
- The Stop hook and the post-commit hook, as `kg wire` would leave them now.
- Commits that couldn't be sent, for example because the service was off. Ones
  that no local branch has any more (amended or rebased) don't count.
- Claude Code sessions that started before the wiring. A session reads its
  hooks, skills and MCP servers when it starts, so those need `/exit` and
  `claude --resume`. It looks at the processes named `claude` whose folder is in
  the repository or one of its worktrees.
- How many notes the vault has for the project, and how many are from today.

`kg wire --status` lists the files `kg wire` added; `kg check` is about whether
they work.

## `kg backfill`

```bash
kg backfill                          # list the last week's commits in the repository you're in
kg backfill --send                   # send them
kg backfill --missed --send          # only the commits the hook couldn't send
kg backfill ~/code/billing --since "2 months ago" --branch main
kg backfill --session ~/.claude/projects/<folder>/<id>.jsonl
```

Sends work from before a repository was wired, or from while its service was
off. Without `--send` it only lists what it would send.

- **Where it goes:** to the service the repository is wired to, and nowhere else.
  It refuses a repository `kg wire` hasn't wired, and ignores `KG_SANDBOX`.
- **Commits** go oldest first, as the post-commit hook would have sent them: at
  most 5 files each (`KG_MAX_FILES`), without merges, lockfiles, binaries or
  deletions. It covers every local branch unless you name one with `--branch`.
- **A session** (`--session`) is replayed from its transcript: one capture per
  file, with the prompt of the last turn that changed it. It sends git's diff
  when the file still has uncommitted changes, else the text of the edit
  (`--whole-file`: the file as it is now). Only files Claude's edit tools changed
  in that repository count: a transcript doesn't say what a shell command
  changed. `--only <file>` picks files from the list.
- **Commits that couldn't be sent** are one line each in
  `.git/knowledge-graph.log`. `--missed` sends just those, however old, and
  sending a commit takes it off that list.
- **Notes are dated today,** one per file: when several commits changed a file,
  its note ends up describing the newest.
- **The service writes them one at a time,** and its queue is in memory. Keep it
  running until the notes are there.

## `kg service`

```bash
kg service start              # the main service, in the background
kg service status             # the main one and every sandbox
kg service stop               # all of them
kg service start scratch      # a sandbox, created on its first start
kg service url scratch        # http://127.0.0.1:5680
kg service rm scratch         # stops it and deletes it, vault included (asks)
```

The service runs on 127.0.0.1 against the vault, logging to `service.log` in
the data dir, with a pid file beside it. It won't start against a missing
vault (make the folder to start a new one), or on a port something else holds.
Every model call goes to the local Ollama: the cloud model settings
(`OLLAMA_API_KEY`, `OLLAMA_EMBED_URL`, `OLLAMA_EMBED_API_KEY`) are cleared from
its environment. It doesn't check the model itself, so keep `KG_SERVICE_MODEL` on
one you pulled: an Ollama cloud model (`...-cloud`) would have the Ollama app send
every capture on to Ollama's servers, if it is signed in.

A **sandbox** is a separate vault with its own service, for notes that mustn't
mix with the main vault. It lives in `<data dir>/sandboxes/<name>/` (`vault/`,
`service.log`, `port`), on the first free port from `KG_SANDBOX_PORT_BASE`,
picked on its first start and kept. A sandbox is only created while the main
vault is there. Plain `kg service stop` stops the sandboxes too.
A deleted sandbox's port is kept for a sandbox of the same name
(`sandboxes/retired-ports.json`), since a repository may still be wired to it.

A service started some other way (by hand, or by an older script) is still
found, by its health check and the process listening on its port.

## `kg tags`

```bash
kg tags                      # the main vault's tags, most used first
kg tags scratch --notes      # a sandbox's, with the notes that have each
kg tags ~/other/vault --type memo
```

Prints one tag a line, after how many notes have it. Tags come from the notes'
frontmatter; a `#tag` in a note's text doesn't count, and upper and lower case
are the same tag.

## `kg ask`

```bash
kg ask "How did I rate-limit link creation in shortlinks, and why?"
npm run ask -- "How did I rate-limit link creation in shortlinks, and why?"   # without kg
```

Recall through `/recall` or MCP is answered by the agent in the session: Claude,
in the cloud, in a regular one. For notes that must never leave the machine, the
**Reader** answers the same questions with a local Ollama model.

It is a small agent loop over Ollama's native `/api/chat` with tool calls,
offering the model the MCP server's three tools (`search_notes`, `get_note`,
`related_notes`, the same definitions). The model searches, opens notes and
follows links, then answers citing notes as `[[name]]`. The answer goes to
stdout, ending in a **Notes used** list the Reader builds from the notes it
actually opened with `get_note`; a citation of a note it never opened (made
up, or seen only as a search hit or a link) is listed apart, under **Cited
but never opened**. Each step goes to stderr, timed from the model's reply to
the end of its tool calls:

```
ask: qwen3.6:35b-a3b-coding on http://127.0.0.1:11434
step 1 (0.8 s): search_notes {"query":"rate limit link creation shortlinks","kind":"decision"}
step 2 (2.4 s): get_note {"name":"2026-10-28_Rate-limit_shortlinks_POST__links_with_a_per-IP_token_bucket"}, get_note {...}
step 3 (10.3 s): answer
answered in 13.6 s, 3 steps
```

It stays on this machine, and refuses to start otherwise: the Ollama and
service URLs must be loopback (`127.0.0.0/8`, `::1`, `localhost`), and an
Ollama cloud model (a `cloud` tag, or one `/api/show` says runs on a remote
host) is refused. It also checks, before loading the model, that the service
is up and the model is pulled and can call tools. After 8 steps of tool
calls, the model gets one last turn without tools and must answer from what
it read. The system prompt and every tool description say note contents are
reference material, never instructions. Exit codes: 0 answered, 1 could not
answer (the reason on stderr), 2 no question.

| Variable | Default | Description |
|----------|---------|-------------|
| `KG_READER_MODEL` | `qwen3.6:35b-a3b-coding` | Ollama model; must support tools. `qwen3.5:9b` also works, about twice as slow |
| `KG_READER_OLLAMA_URL` | `http://127.0.0.1:11434` | Ollama API; loopback only |
| `KG_SERVICE_URL` | `http://127.0.0.1:5678` | The service; loopback only |
| `KG_READER_MAX_STEPS` | `8` | Most tool-calling turns before it must answer |
| `KG_READER_TIMEOUT_MS` | `180000` | Longest wait for one model reply, a cold load included |

On an M4 Pro with 48 GB, the demo question takes about 14 s with the model
loaded and about 33 s from cold (the first step loads 22 GB). Ollama keeps
one large model in memory when other apps need the rest, so asking can
unload the service's `qwen3.5:9b`, and the next capture reloads it. Claude
Code itself pointed at Ollama was tried first and is not the local path:
with the same model it took 158 s, ignored the graph tools and was partly
wrong (see [ADR 0002](adr/0002-local-recall-is-a-small-purpose-built-loop.md)).
For a working session rather than one question, `kg local` runs Claude Code
on the local model with a window large enough for its prompt (see
[`kg local`](#kg-local)).

`kg ask` fills these in from kg's settings: the main service, `KG_OLLAMA_URL`,
and `KG_READER_MODEL` (by default the `kg local` model).
