# knowledge-graph

**You forget. Your agents forget. Your knowledge graph doesn't.**

Build your personal knowledge graph, locally. Every decision, lesson and idea
you work through with an agent is kept as linked notes on your own machine,
ready for the next agent that needs it, in any session or project.

A local AI agent swarm that builds a personal knowledge graph in your
**Obsidian** vault, powered by **Ollama** (local LLMs). POST your working
context from the IDE and the agents run automatically:

- **Documenter** — summarises what you're building into a structured note (`vault/code/`)
- **Researcher** — generates a best-practices/pitfalls note (`vault/research/`).
  Off by default; set `RESEARCHER_ENABLED=true` to turn it on
- **Linker** — connects new notes to existing ones with `[[wikilinks]]`,
  choosing from the ten notes most similar to each new note

This is a TypeScript service — a migration of the original
[n8n-based implementation](https://github.com/lukewoodcock/utils) into plain
code for easier review, testing, and collaboration. **The webhook contract is
unchanged**: existing IDE integrations and curl commands work as-is.

Session A writes to the graph and session B recalls from it:

```mermaid
flowchart LR
  subgraph A["Session A, project A"]
    CH["Capture hook<br/>Stop, async"]
    RM["/remember skill<br/>the session's agent<br/>writes memos"]
  end

  subgraph W["knowledge-graph service, 127.0.0.1 only: runs"]
    Q["Capture queue<br/>one run at a time"]
    DOC["Documenter"]
    RES["Researcher<br/>off by default"]
    LNK["Linker"]
  end

  subgraph V["Vault: markdown, open in Obsidian"]
    N["Notes and links"]
    I[".knowledge-graph/index.json"]
  end

  subgraph R["knowledge-graph service: read API"]
    API["search, note, related"]
  end

  subgraph B["Session B, project B"]
    MCP["MCP server, stdio<br/>guided by /recall"]
    CI["Context-injection hook<br/>UserPromptSubmit, sync"]
  end

  RD["Reader: npm run ask<br/>local Ollama model"]

  CH -- "code captures" --> Q
  RM -- "memos" --> Q
  Q -- "code capture" --> DOC & RES
  Q -- "memo" --> LNK
  DOC & RES --> LNK
  LNK -- "write" --> N
  N -- "index after the run" --> I
  I & N --> API
  API -- "tool calls" --> MCP & RD
  API -- "best notes,<br/>every prompt" --> CI
```

<!-- The empty <a id> tags in this file keep links to its old section names working. -->
<a id="quick-start"></a>

## Which setup do I need?

New here? See it work first with the [demo](demo/FROM-COLD.md). To use it, get the
service running, then connect a repository.

**1. Run the service**

| Your machine | Setup |
|--------------|-------|
| A Mac, or anything with the Ollama app | [The service with the Ollama app](docs/setups/kg-service.md) |
| You want it all in containers | [The service in Docker](docs/setups/docker.md) |
| <a id="without-local-models"></a>It can't run the chat model | [A chat model in the cloud](docs/setups/cloud-chat-model.md), embeddings still local |

**2. Connect your work**

| You want | Setup |
|----------|-------|
| Claude Code as you use it now, with the graph on your machine. **The usual one** | [Claude Code in the cloud, graph on your machine](docs/setups/cloud-claude-code.md) |
| No trace of it in a repository others work on | [A repository you share](docs/setups/shared-repository.md) |
| The settings committed to your own repository | [Settings you commit, by hand](docs/setups/committed-settings.md) |
| Nothing to leave the machine: no cloud model at all | [Nothing leaves the machine](docs/setups/local-only.md) |
| Notes that never mix with your others | [A separate vault for some repositories](docs/setups/sandbox.md) |

**Later**

| You want | Setup |
|----------|-------|
| Notes from before you connected a repository | [History](docs/setups/add-history.md) |
| To start again with an empty vault | [A fresh main vault](docs/setups/new-vault.md) |

Each page says when to choose it, what leaves your machine, how to check it works
and how to undo it.

**Planned, not built:** every model in the cloud, and running with no Ollama at all
([issue 32](https://github.com/lukewoodcock/knowledge-graph/issues/32),
[issue 39](https://github.com/lukewoodcock/knowledge-graph/issues/39)).

### What reaches a cloud model

The service, the vault and search stay on your machine. In a regular Claude Code
session, though, **the notes a recall opens go to the model provider**, like
anything else Claude reads there, and Claude can recall without being asked. With
[`kg local`](docs/setups/local-only.md) they don't.

## Reference

| Page | What is in it |
|------|---------------|
| [The service](docs/service.md) | HTTP API: <a id="trigger-from-the-ide"></a>[code captures](docs/service.md#send-a-code-capture), <a id="send-memos"></a>[memos](docs/service.md#send-memos), <a id="search-the-graph"></a>[search](docs/service.md#search-the-graph), <a id="open-a-note-and-walk-its-links"></a>[a note and its links](docs/service.md#open-a-note-and-walk-its-links). <a id="recall-over-mcp"></a>[The MCP server](docs/service.md#recall-over-mcp), <a id="who-can-reach-the-service"></a>[who can reach the service](docs/service.md#who-can-reach-the-service), <a id="environment-variables"></a>[environment variables](docs/service.md#environment-variables) |
| [In Claude Code](docs/claude-code.md) | <a id="trigger-from-claude-code-stop-hook"></a>[The capture hook](docs/claude-code.md#the-capture-hook-stop), [commits](docs/claude-code.md#commits-post-commit-hook), <a id="save-memos-from-claude-code-remember"></a>[`/remember`](docs/claude-code.md#remember), <a id="wire-recall-into-a-project-recall"></a>[`/recall`](docs/claude-code.md#recall), <a id="context-injection-userpromptsubmit-hook"></a>[context injection](docs/claude-code.md#context-injection-userpromptsubmit-hook) |
| [The `kg` command](docs/local-harness.md) | Every command and setting, and how `kg local` keeps a session on the machine |
| [Architecture](docs/architecture.md) | The whole loop on one page, what runs where, trade-offs and safety |
| [Glossary](GLOSSARY.md), [decisions](docs/adr/) | The words used here, and why things are as they are |

## The `kg` command

`kg` is the command line for everything around the service, and the local
harness. `npm run build && npm link` puts it on the PATH.

| Command | What it does |
|---|---|
| `kg local [claude options]` | Claude Code on the local Ollama model, with the knowledge-graph tools: `/recall` and `/remember` in it stay on the machine |
| `kg note <kind> "<title>" [-m body] [-f file]… [-t ticket] [-s sandbox] [-n]` | Saves a note you write as a memo, with no session and no model writing it |
| `kg wire [<repo>] [-y]` / `kg unwire` / `kg wire --status` | Wires an existing repository, to the main service or (`KG_SANDBOX=<name>`) a sandbox, without anything reaching its git |
| `kg check [<repo>]` | Says whether a wired repository's captures reach the graph, and what to do if not |
| `kg backfill [<repo>] [--send]` / `kg backfill --session <file>` | Sends commits, or a Claude Code session, from before the repository was wired |
| `kg service start\|stop\|status\|url\|rm [<sandbox>]` | Runs the service, or a sandbox's, in the background, with a log |
| `kg tags [<sandbox or vault>]` | Lists a vault's tags, most used first |
| <a id="recall-with-a-local-model-npm-run-ask"></a>`kg ask "<question>"` | [The Reader](docs/local-harness.md#kg-ask), as `npm run ask`: recall with a local model |

Paths, ports and models come from `KG_*` environment variables or one config file.
[docs/local-harness.md](docs/local-harness.md) has every command and setting.

## Demo

[`demo/`](demo/) holds everything for the live demo: a seed vault, a set-up
script that creates two throwaway projects wired with the config above, a
reset script, a context-injection toggle, and
[`demo/SCRIPT.md`](demo/SCRIPT.md) with every step, prompt, timing and
fallback.

```bash
demo/setup.sh ~/knowledge-graph-demo && source ~/knowledge-graph-demo/demo.env
demo/service.sh "$DEMO_VAULT"                                # in its own terminal
demo/reset.sh "$DEMO_VAULT" --url "$KG_SERVICE_URL"    # before each run
```

## Development

```bash
npm install
npm run dev          # hot-reload dev server (tsx watch)
npm run typecheck    # tsc --noEmit
npm test             # vitest — a few seconds, no Docker needed, no Ollama
npm run build        # compile to dist/
```

### Project layout

```
src/
├── index.ts            # entrypoint
├── server.ts           # Express app: webhook + orchestration (replaces n8n Orchestrator)
├── config.ts           # env var loading
├── env.ts              # settings helpers shared with the clients: service URL, whole numbers
├── model-client.ts     # every model call: conversation in, reply out, with timeouts and retries
├── ollama.ts           # Ollama's request and reply formats
├── embedding-index.ts  # notes embedded by section, the index file, search
├── requests.ts         # pure validation of memo and search request bodies
├── memos.ts            # memo notes and their same-session links
├── reindex.ts          # npm run reindex: asks the service to rebuild the index
├── ask.ts              # npm run ask: the Reader's command line (kg ask runs it too)
├── reader.ts           # the Reader: recall answered by a local Ollama model, in a tool loop
├── graph-tools.ts      # search_notes, get_note, related_notes: shared by the MCP server and the Reader
├── remember.ts         # dist/remember.js: what /remember runs to send memos and report them
├── vault.ts            # frontmatter parsing and writing, file helpers
├── vault-format.ts     # what writers and readers agree on: folders, note names, link sections, wikilinks
├── graph.ts            # one note by name, and the notes linked to and from it
├── agents/
│   ├── documenter.ts
│   ├── researcher.ts
│   └── linker.ts
├── hook/               # Claude Code hooks (dist/hook/stop.js, dist/hook/prompt.js) and git's (commit.js)
│   ├── stop.ts         # entrypoint: stdin → transcript → POSTs
│   ├── commit.ts       # post-commit entrypoint: a commit's files → POSTs
│   ├── commits.ts      # a commit's files, diffs and message, for commit.ts and stop.ts
│   ├── transcript.ts   # pure: last turn's prompt + edits from the JSONL
│   ├── payload.ts      # pure: config, skip rules, webhook payloads
│   ├── io.ts           # stdin, git diff, fetch (never throw)
│   ├── prompt.ts       # UserPromptSubmit entrypoint: stdin → search → additionalContext
│   └── injection.ts    # pure: config, skip rules, the reference-notes block
├── mcp/
│   └── server.ts       # stdio MCP server for recall (dist/mcp/server.js)
└── kg/                 # the kg command (dist/kg/cli.js, package.json bin)
    ├── cli.ts          # entrypoint: one adapter per command, --help for each
    ├── settings.ts     # paths, ports and models from KG_* variables or the config file
    ├── io.ts           # what a command sees: env, folder, terminal, stdin (faked in tests)
    ├── local.ts        # kg local: model tag, proxy, claude, resume hint, guard install
    ├── local-session.ts # the env, args, --settings and MCP config kg local gives Claude Code
    ├── proxy.ts        # the egress proxy: refuses and logs by default
    ├── egress-watch.ts # logs the session's connections that skip the proxy
    ├── session-guard.ts # dist/kg/session-guard.js: record and guard hooks
    ├── note.ts         # kg note
    ├── wire.ts         # kg wire, kg unwire
    ├── commit-hook.ts  # the block kg wire adds to a repository's post-commit hook
    ├── check.ts        # kg check: whether a wired repository's captures arrive
    ├── backfill.ts     # kg backfill: older commits, or a session's transcript
    ├── tags.ts         # kg tags
    └── service.ts      # kg service: background service and sandboxes
tests/                  # vitest unit + in-process end-to-end tests
```

### Tests

All tests run in-process with no Docker — the end-to-end suite spins up a mock
Ollama HTTP server and a temp-dir vault, exercising the real Express app, real
agent code, and real filesystem writes. CI (`.github/workflows/tests.yml`)
runs typecheck, tests, and a production build on every PR.

## Changes from the n8n version

Behaviour-preserving migration, with a few deliberate fixes:

- **Session log appends** instead of overwriting — multiple triggers per day
  accumulate entries under one frontmatter header.
- **Partial failure handling** — one agent failing no longer aborts the run
  (`Promise.allSettled`).
- **Linker path safety** — the linker only writes to notes it just created,
  so a hallucinated path from the LLM can never touch other files, and only
  links to its candidates, so it never writes a link to a note that doesn't exist.
- **No URL string-replace hack** — agents are function calls, not HTTP
  round-trips through the workflow engine.

## Licence

MIT, see [LICENSE](LICENSE). knowledge-graph isn't open to contributions yet; see
[CONTRIBUTING.md](CONTRIBUTING.md).
