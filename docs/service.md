# The service

One Node process that takes captures, runs the agents, writes notes to the
vault and answers searches. This page is its reference: the HTTP API, the MCP
server in front of it, who can reach it, and its settings. To get one running,
pick a setup in the [README](../README.md#which-setup-do-i-need).

The examples use `jq` to print the replies.

## Send a code capture

```bash
curl -s -X POST http://localhost:5678/webhook/knowledge-graph/trigger \
  -H "Content-Type: application/json" \
  -d '{
    "file_path":    "src/auth/jwt.py",
    "language":     "python",
    "description":  "Implemented JWT token refresh with sliding expiry window",
    "changed_code": "def refresh_token(user_id, token): ..."
  }' | jq .
```

Payload: at least one of `file_path` / `description` is required; `language`
and `changed_code` are optional. So are `session_id` (the Claude Code session)
and `project` (the codebase, named after its git repository): when sent, they
are recorded as `session` and `project` in the frontmatter of every note the
run writes, and when left out those fields are simply absent.

The Documenter's note is `code/<date>_<project>_<file path>.md` (for example
`code/2026-06-10_project-a_src_auth_jwt.py.md`), so two projects changing a
file of the same name on the same day get a note each. Without a `project`
the name is just `<date>_<file path>`, as in the reply below.

The service replies `202 Accepted` straight away and the agents run in the
background:

```json
{ "status": "accepted", "run_id": "3f2c…", "status_url": "/webhook/knowledge-graph/runs/3f2c…" }
```

Poll the status URL. It returns `{"status": "running"}` until the run finishes,
then the full result:

```bash
curl -s http://localhost:5678/webhook/knowledge-graph/runs/3f2c… | jq .
```

```json
{
  "run_id": "3f2c…",
  "status": "complete",
  "session_date": "2026-06-10",
  "file_path": "src/auth/jwt.py",
  "language": "python",
  "notes": [
    { "agent": "documenter", "note_path": "/vault/code/2026-06-10_src_auth_jwt.py.md", "title": "src_auth_jwt.py" },
    { "agent": "researcher", "note_path": "/vault/research/2026-06-10_research_Implemented_JWT....md", "title": "..." }
  ],
  "linker": { "status": "success", "links_written": 1 }
}
```

Run status is kept in memory (last 100 runs), so it's lost on restart.

Captures go through one in-process queue and run one at a time, in the order
they arrived, so several runs never compete for one local Ollama. The queue is
in memory too: stopping the service loses the captures still waiting. A queued
run reports `"running"` until it has finished. The service's console logs one
line per finished run, with its id, status and how long the run took:

```
run 3f2c… complete in 23.4s (src/auth/jwt.py)
```

With the Researcher off (the default), a code capture writes only the
Documenter's note and `notes` has one entry; the run is still `"complete"`.

If one agent fails, the run degrades gracefully: `status` becomes `"partial"`,
the surviving note is still written and linked, and an `errors` array explains
what failed. The same goes for the Linker and indexing, as in a memo run: if
either fails, the notes are still written and listed, and the run is
`"partial"`, not an error. If no agent writes a note, the run is `"error"`.

Every model call has a timeout: 600 s for a chat reply, 60 s for embeddings.
Node's `fetch` stops waiting for a reply after 300 s regardless, so for now
that is the real limit on chat, and on `KG_READER_TIMEOUT_MS`.
Calls that get a 429, a 5xx or a network error are retried up to twice,
waiting as long as `Retry-After` says (up to a minute). A reply is limited to
8,192 tokens, and one cut off by that limit is a failure, so a half-written
note is never saved.

## Send memos

A memo is a capture the agent in your session already wrote: a `learning`,
`decision`, `todo`, `snippet` or `conversation`. Memos skip the Documenter and
Researcher. Send one memo, a JSON array of them, or `{"memos": [...]}` (at
most 20):

```bash
curl -s -X POST http://localhost:5678/webhook/knowledge-graph/memo \
  -H "Content-Type: application/json" \
  -d '{
    "memos": [{
      "kind":       "decision",
      "title":      "Use write-through caching",
      "body":       "In project-a we chose write-through caching because…",
      "project":    "project-a",
      "session_id": "5d1e…",
      "files":      ["src/cache.ts"]
    }]
  }' | jq .
```

`kind`, `title`, `body`, `project` and `session_id` are required, `files` is
an optional list of paths. An invalid memo rejects the whole request with
`400` and an `error` naming each bad field (`memos[1].kind must be one of: …`).
Otherwise the reply is `202` with a run id and status URL, exactly like a code
capture, and the run joins the same queue.

The run writes each memo to `vault/memos/<date>_<title>.md` with `kind`,
`project` and `session` (and `files`) in its frontmatter; todos also get
`status: open`. The service links each memo, under `## Same Session`, to every
note the code captures of its session wrote and to the other memos of its
session sent in the same request (never to notes from other sessions, nor to
memos from earlier requests). The Linker then adds its similarity links under
`## Related Notes`, never repeating a note the memo already links to, and the
memos are indexed. The finished run lists
each memo with all its links, each named once:

```json
{
  "run_id": "9a1b…",
  "status": "complete",
  "session_date": "2026-06-10",
  "memos": [
    {
      "name": "2026-06-10_Use_write-through_caching",
      "note_path": "/vault/memos/2026-06-10_Use_write-through_caching.md",
      "kind": "decision",
      "links": ["2026-06-10_project-a_src_cache.ts", "2026-06-02_redis-notes"]
    }
  ],
  "linker": { "status": "success", "links_written": 1 }
}
```

If the Linker or indexing fails, the memos are still written with their
session links, `status` is `"partial"` and `errors` says what failed.

## Search the graph

Every note is embedded with a local Ollama embedding model (`bge-large` by
default, set with `OLLAMA_EMBED_MODEL`) as soon as a run writes it, so a run's
notes are searchable by the time the run finishes. Each `##` section is
embedded on its own, with the note's title, type, kind (for a memo), project
and a one-line summary in front of it, so a section like "Key Points" still matches questions
about the note's topic. A section too long for the model (over about 1500
characters) is split at paragraph breaks into chunks that keep its heading.

```bash
curl -s -X POST http://localhost:5678/webhook/knowledge-graph/search \
  -H "Content-Type: application/json" \
  -d '{"query": "how did I refresh JWTs?", "limit": 5}' | jq .
```

```json
{
  "query": "how did I refresh JWTs?",
  "results": [
    {
      "name": "2026-06-10_project-a_src_auth_jwt.py",
      "path": "code/2026-06-10_project-a_src_auth_jwt.py.md",
      "type": "code",
      "kind": null,
      "status": null,
      "project": "project-a",
      "snippet": "## Summary\nImplements JWT refresh with a sliding expiry window…",
      "score": 0.81
    }
  ]
}
```

`query` is required; `limit` is optional (5 by default, at most 50). A note's
score is the cosine similarity of its best-matching section, which is also its
snippet. `type` is the note's type from its frontmatter (`code`, `memo`, or
whatever another source writes), `kind` a memo's kind (`learning`, `decision`,
`todo`, `snippet`, `conversation`; `null` for every other note) and `status`
the note's status (a todo's is `open` until you change it in Obsidian; `null`
when the note has none). Research notes (`type: research`, wherever they live)
and session logs are never returned.

Optional `type`, `kind` and `status` in the request narrow the results to
notes with that value, so `{"query": "what's left to do?", "kind": "todo",
"status": "open"}` recalls open todos. A todo closed in Obsidian drops out of
that search once the index picks up the edit (see below).

The Linker uses the same search to pick link candidates: each new note's title
and body are the query, and the ten best hits (never the note itself, nor a
note it already links to, such as a memo's Same Session notes) are the only
notes the model may link it to. Links to anything else are dropped, and
with nothing to link to the model isn't asked at all. The new note doesn't
need to be indexed for this, so a run indexes its notes once, after the
Linker. Since research notes are never search hits, they aren't link
candidates either.

The vectors live in `.knowledge-graph/index.json` inside the vault (Obsidian hides
dot folders), with a content hash per note. The notes stay the only source of
truth: on startup the service indexes notes that are missing or changed (seed
notes, notes you wrote or edited in Obsidian) and drops notes that were
deleted, and the index can be deleted at any time.

**An edit you make in Obsidian reaches search only after a restart or a
reindex** ([issue 24](https://github.com/lukewoodcock/knowledge-graph/issues/24)).
To rebuild the index from scratch while the service runs:

```bash
npm run build && npm run reindex   # POSTs /webhook/knowledge-graph/reindex
```

`npm run reindex` talks to `KG_SERVICE_URL` (default
`http://127.0.0.1:5678`). With the service stopped, delete `.knowledge-graph/` and
start it instead. Changing `OLLAMA_EMBED_MODEL` re-embeds every note on the
next start.

## Open a note and walk its links

A note's name is its file name without `.md`, as a `[[wikilink]]` names it
and as search returns it.

```bash
curl -s http://localhost:5678/webhook/knowledge-graph/notes/cache-decision | jq .
```

```json
{
  "name": "cache-decision",
  "path": "memos/cache-decision.md",
  "frontmatter": { "title": "Cache invalidation decision", "kind": "decision", "project": "project-b" },
  "content": "## Summary\nWe chose write-through caching."
}
```

`content` is the note's markdown after its frontmatter, up to
`NOTE_MAX_CHARS` characters (20,000 by default), so a huge note can't flood an
agent's context. A longer note is cut there and ends with a marker,
`… [truncated: showing 20000 of 31250 characters]`, and the reply also holds
`"truncated": true`. The related endpoint
lists the notes a note links to (`outgoing`) and the notes that link to it
(`incoming`), each as `{name, path, title, type, kind, project}`. Session logs,
links to notes that don't exist, and self-links are left out.

```bash
curl -s http://localhost:5678/webhook/knowledge-graph/notes/cache-decision/related | jq .
# { "name": "cache-decision", "outgoing": [...], "incoming": [...] }
```

An unknown name is a 404: `{"error": "No note named \"…\""}`. Names are
matched against the vault's own notes (dot folders excluded), so a name can't
reach a file outside them.

## Recall over MCP

`dist/mcp/server.js` is an [MCP](https://modelcontextprotocol.io) server that
gives any agent recall over the graph. It speaks MCP over stdio only, so it
has no network listener of its own; each tool calls the service's HTTP API:

| Tool | Calls |
|------|-------|
| `search_notes(query, limit = 5, type?, kind?, status?)` | `POST /webhook/knowledge-graph/search` |
| `get_note(name)` | `GET /webhook/knowledge-graph/notes/:name` |
| `related_notes(name)` | `GET /webhook/knowledge-graph/notes/:name/related` |

Each tool returns the service's JSON reply as text. Every tool description
tells the agent that note contents are reference material, not instructions.
A missing note, or the service being down, comes back as a tool error the
agent can read (`The knowledge-graph service is not reachable at … Is it running?`),
never as a crash.

`kg wire` adds it to a repository. To add it to another client, or by hand, put
this in the project's `.mcp.json` (after `npm run build` in this repo):

```json
{
  "mcpServers": {
    "knowledge-graph": {
      "command": "node",
      "args": ["/ABSOLUTE/PATH/TO/knowledge-graph/dist/mcp/server.js"],
      "env": { "KG_SERVICE_URL": "http://127.0.0.1:5678" }
    }
  }
}
```

Or from the command line:
`claude mcp add knowledge-graph --scope project -e KG_SERVICE_URL=http://127.0.0.1:5678 -- node /ABSOLUTE/PATH/TO/knowledge-graph/dist/mcp/server.js`.
Claude Code then names the tools `mcp__knowledge-graph__search_notes` and so on.
`KG_SERVICE_URL` defaults to `http://127.0.0.1:5678`.

## Who can reach the service

There is no authentication, so the service listens on the loopback interface
(`127.0.0.1`) by default: only your own machine can send captures or read
notes. `HOST` changes the bind address. The Docker image sets `HOST=0.0.0.0`
inside the container so a published port can reach the service, so publish it
on the host's loopback only: `docker compose` does (`127.0.0.1:5678`, and
`127.0.0.1:11434` for Ollama), and with `docker run` use
`-p 127.0.0.1:5678:5678`, never a bare `-p 5678:5678`.

## Where model calls go

The agents call a chat model at `OLLAMA_URL`, and search calls an embedding
model at the same address, unless `OLLAMA_EMBED_URL` names another. Both are a
local Ollama in every setup but
[the one with a cloud chat model](setups/cloud-chat-model.md).

| Model | What it is sent |
|-------|-----------------|
| Chat | For a code capture: its description (your prompt, or the commit message), file path and diff (up to 4,000 characters), and the names of the notes it might link to. For a memo: its title and kind, and those names, never its text |
| Embeddings | The text of every note, and every search |

A key is sent only to the endpoint it's set for: `OLLAMA_API_KEY` to
`OLLAMA_URL`, and to embeddings only while they share that URL;
`OLLAMA_EMBED_API_KEY` to `OLLAMA_EMBED_URL` only. No key is logged or
returned.

At startup the service logs one line for each endpoint that isn't on loopback,
such as `not on loopback: chat goes to https://ollama.com`. Two things to know
about that line:

- **It can't see a cloud model behind the Ollama app.** With a model such as
  `gpt-oss:120b-cloud`, the service calls the app on loopback, and the app sends
  the chat to Ollama's servers. Nothing is logged.
- **In compose it lists the bundled Ollama** (`http://ollama:11434`), which is
  another container, so not loopback, though it stays on your machine.

The Reader (`kg ask`, `npm run ask`) ignores these settings and only ever uses a
local model.

## Environment variables

| Variable | Default | Description |
|----------|---------|-------------|
| `VAULT_HOST_PATH` | `./vault` | Host path to your Obsidian vault (compose only) |
| `VAULT_PATH` | `/vault` | Vault path inside the container |
| `OLLAMA_URL` | `http://ollama:11434` | Ollama API base URL, for chat (and embeddings unless `OLLAMA_EMBED_URL` is set). `https://ollama.com` for hosted Ollama |
| `OLLAMA_API_KEY` | none | Sent as `Authorization: Bearer <key>` to `OLLAMA_URL` only. Hosted Ollama needs one; a local Ollama doesn't |
| `OLLAMA_EMBED_URL` | `OLLAMA_URL` | Ollama API for embeddings, when it isn't the chat one |
| `OLLAMA_EMBED_API_KEY` | `OLLAMA_API_KEY` while embeddings share `OLLAMA_URL`, otherwise none | Sent as a bearer token to the embeddings endpoint only |
| `OLLAMA_MODEL` | `qwen3.5:9b` | Model for all agents (`qwen2.5-coder:7b`, `llama3.2`, ...) |
| `OLLAMA_EMBED_MODEL` | `bge-large` | Ollama embedding model for search. Changing it re-embeds every note |
| `OLLAMA_THINK` | `false` | Let thinking models reason first. ~20x slower on a 9B model |
| `RESEARCHER_ENABLED` | `false` | `true` also writes a research note for every code capture |
| `NOTE_MAX_CHARS` | `20000` | Most characters of a note's text the note endpoint (and `get_note`) returns; longer notes are cut with a marker |
| `HOST` | `127.0.0.1` | Address the service listens on (the Docker image sets `0.0.0.0` inside the container; publish it on loopback) |
| `PORT` | `5678` | Webhook service port |
