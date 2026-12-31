# The service in Docker

Compose runs Ollama and the service in two containers. Podman works the same
way: write `podman compose` for `docker compose`.

## When to choose it

- You want one command that brings everything, and nothing installed on the
  machine itself.
- You use Linux, or a Mac and can wait: on macOS a container can't use the GPU, so
  the models run on the processor. There, [the Ollama app](kg-service.md) is much
  faster.

The compose file gives Ollama no GPU. On Linux with a supported card, add it as
[Ollama's Docker page](https://docs.ollama.com/docker) says.

Sandboxes and `kg local` need [the Ollama app setup](kg-service.md) instead.

## What leaves your machine

Nothing, once the images and models are downloaded. Both ports are published on
`127.0.0.1` only, since neither the service nor Ollama asks for a password.

## Set it up

If the Ollama app is running on this machine, it already has port 11434 and
compose can't start: see
[With the Ollama app](#with-the-ollama-app-already-running) below.

The two models together take about 7.5 GB of memory. On a Mac, check that Docker
Desktop or the Podman machine may use more than that.

1. Make a folder for the vault, and write its full path in `.env`:

   ```bash
   git clone https://github.com/lukewoodcock/knowledge-graph.git
   cd knowledge-graph
   mkdir -p ~/Documents/knowledge-graph
   cp .env.example .env        # then set VAULT_HOST_PATH in it
   ```

   Use a folder of its own. In an existing Obsidian vault, every note you have
   there would be indexed too, and could be recalled into a session.

2. Start the containers, then pull the two models into Ollama (7.3 GB):

   ```bash
   docker compose up -d --build
   docker compose exec ollama ollama pull qwen3.5:9b
   docker compose exec ollama ollama pull bge-large
   ```

3. The hooks that connect a repository run on your machine, not in the
   container, so [connecting one](cloud-claude-code.md) still needs Node 20 or
   later and the `kg` command:

   ```bash
   npm install && npm run build && npm link
   ```

   Tell `kg` where the vault is, in `~/.config/knowledge-graph/kg.json`:

   ```json
   { "vaultPath": "/Users/you/Documents/knowledge-graph" }
   ```

### With the Ollama app already running

Run only the service in a container, and let it use the app's models:

```bash
docker build -t knowledge-graph .
docker run -d --name knowledge-graph -p 127.0.0.1:5678:5678 \
  -v ~/Documents/knowledge-graph:/vault \
  -e OLLAMA_URL=http://host.docker.internal:11434 knowledge-graph
```

Keep the `127.0.0.1:` in `-p`. Inside the container the service listens on every
interface, so that address is what keeps it private. Docker on Linux has no
`host.docker.internal` by default: use [`kg service`](kg-service.md) there.

## Check it works

```bash
curl -s http://127.0.0.1:5678/healthz        # {"status":"ok"}
curl -s -X POST http://127.0.0.1:5678/webhook/knowledge-graph/trigger \
  -H "Content-Type: application/json" \
  -d '{"file_path": "src/retry.ts", "description": "Retry failed calls", "changed_code": "const retry = () => {}"}'
docker logs -f knowledge-graph
```

After a while the log says `run … complete`, and the vault has a note in `code/`.

## Day to day

- When Docker starts again, so do the containers (`restart: unless-stopped`).
- Captures wait in memory, so restarting the service loses the ones still waiting.
- `kg service status` sees the container's service, but `kg service stop` can't
  stop it: use `docker compose stop`.
- Edits you make in Obsidian reach search after
  `docker compose restart knowledge-graph`.
- Docker on Linux writes the notes as root. If you can't edit them, change their
  owner with `sudo chown -R "$USER" <vault>`.
- **To update:** `git pull && docker compose up -d --build`, and
  `npm install && npm run build` for the hooks.

Every variable for `.env` is in
[the service's reference](../service.md#environment-variables).

## Undo it

`kg unwire` each repository you connected, then:

```bash
docker compose down        # keeps the downloaded models
docker compose down -v     # deletes them too
```

For the single container, `docker rm -f knowledge-graph`. The vault is a folder on
your machine, and stays.
