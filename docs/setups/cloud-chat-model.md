# A chat model in the cloud

The service writes notes with a model on Ollama's servers instead of one on your
machine. Search, the vault and the service itself stay local.

## When to choose it

Your machine can't run the chat model (`qwen3.5:9b`, 6.6 GB), or runs it too
slowly. The embedding model has to stay local, but it is small and runs well on a
processor.

This is separate from which model your Claude Code session uses.

## What leaves your machine

| What | Where it goes |
|------|---------------|
| For each code capture: your prompt or the commit message, the file's path and its diff | Ollama's servers |
| For each memo: its title and kind | Ollama's servers |
| The names of the notes a new one might link to | Ollama's servers |
| The text of memos and of existing notes, and your searches | Nowhere, as long as embeddings are local |

This is on top of what [your Claude Code session](cloud-claude-code.md#what-leaves-your-machine)
sends.

`kg service` is for local models only: it clears the settings below. Run the
service with `npm start` or compose instead. `kg wire`, `kg check` and `kg note`
work with it either way.

## Set it up

There are two ways. In both, first do steps 1 to 3 of
[the Ollama app setup](kg-service.md#set-it-up), but pull only `bge-large`, and
make the vault folder.

### Through the Ollama app

The app passes the chat on to Ollama's servers, with your account.

```bash
ollama signin
VAULT_PATH=~/Documents/knowledge-graph OLLAMA_URL=http://127.0.0.1:11434 \
  OLLAMA_MODEL=gpt-oss:120b-cloud npm start
```

### Directly, with an API key

Create a key in your account at [ollama.com](https://ollama.com). The model goes
by its plain name here, from `https://ollama.com/api/tags`, not the app's
`-cloud` name. `read` keeps the key out of your shell's history.

```bash
read -rs OLLAMA_API_KEY && export OLLAMA_API_KEY
VAULT_PATH=~/Documents/knowledge-graph OLLAMA_URL=https://ollama.com \
  OLLAMA_MODEL=gpt-oss:120b OLLAMA_EMBED_URL=http://127.0.0.1:11434 npm start
```

Keep `OLLAMA_EMBED_URL` on your machine: hosted Ollama lists no embedding models
(checked November 2026).

With [Docker](docker.md), set the same in `.env`, with the bundled Ollama for
embeddings, and pull only `bge-large` into it:

```bash
OLLAMA_URL=https://ollama.com
OLLAMA_API_KEY=<your key>
OLLAMA_MODEL=gpt-oss:120b
OLLAMA_EMBED_URL=http://ollama:11434
```

Then [connect a repository](cloud-claude-code.md).

## Check it works

`npm start` prints where each kind of call goes. With a key, it says:

```
  chat: https://ollama.com (gpt-oss:120b)
  embeddings: http://127.0.0.1:11434 (bge-large)
  not on loopback: chat goes to https://ollama.com
```

Through the app there is no last line: the service only sees the app, on your
machine. The `-cloud` in the model's name is the only sign.

Then save a note, and look for `run … complete` in the same terminal:

```bash
kg note learning "The cloud model works" -m "Written by hand to try the setup."
```

## Undo it

Stop the service with Ctrl+C, and start it with
[local models](kg-service.md). Delete the key in your ollama.com account, or run
`ollama signout`. Notes already written stay, and search needs no rebuild: the
embedding model hasn't changed.
