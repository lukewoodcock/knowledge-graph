# kg local is the local working harness; the Reader stays for recall

ADR 0002 rejected Claude Code on Ollama for recall: with the same 35B model it took 158 s, never loaded `/recall`, and answered partly wrong. That still holds for a one-shot recall question, so the Reader stays, as `kg ask`. A local trial found a different use where Claude Code on Ollama works: a **working session** that recalls, edits code and saves notes, when nothing may leave the machine. `kg local` is that harness. It runs Claude Code on a local Ollama model with the knowledge-graph tools only, a context window set to fit Claude Code's prompt, Claude Code's own traffic switched off, an egress proxy that refuses and logs the rest, and git push blocked. A regular Claude Code session stays the default harness.

What changed since ADR 0002 is the window. Ollama's default context cut Claude Code's prompt, so the model never saw the skills. With `num_ctx` at 131072 and `CLAUDE_CODE_MAX_CONTEXT_TOKENS` set to match, an explicit `/recall` in `qwen3.6:35b-a3b-coding` called the graph tools and answered from six notes with citations, in 115 s including the model load. Replies in a working session took about 9 s at the median. 64k was not enough: a session and its subagent both ended "Prompt is too long".

## Considered Options

ADR 0002's options, revisited for a working session rather than a recall question:

- **Claude Code pointed at Ollama's Anthropic-compatible API.** Chosen. Its large prompt is slow for a single question, but a working session pays that once and then needs Claude Code's editing, tools, hooks and skills, which no small loop has. It doesn't choose to recall on its own reliably, so recall is something you invoke (`/recall`); for a one-shot question, `kg ask` remains faster.
- **Another ready-made harness through `ollama launch`** (OpenCode, Qwen Code). Same prompt-size trade, but without the capture hook, `/remember` and `/recall` already built for Claude Code, and with a new tool's own network behaviour to audit.
- **Ollama's desktop chat.** Still has no way to give the model our tools.
- **An override for a remote Ollama on the LAN.** Still rejected, for the same reason: `kg local` refuses a non-loopback Ollama URL and an Ollama cloud model, with no override.
- **Growing the Reader into a working harness.** Rejected: it would mean rebuilding file editing, shell tools, permissions and sessions that Claude Code already has.

## Consequences

- Claude Code's behaviour isn't a contract. Its environment switches and startup calls can change in an update; the proxy fails safe (a new call is refused and logged), and the docs say to check the log after upgrading.
- Ollama may hold one large model at a time, so captures can wait for a model swap while `kg local`'s model is loaded.
- A `kg local` session must not be resumed in plain `claude`, which would send it to Anthropic. `kg local` records its sessions and prints its own resume command, and an opt-in guard hook refuses a prompt in a recorded session whose model calls leave the machine.
- The push block guards against mistakes, not intent: a command that clears the git environment variables gets past its second layer.
