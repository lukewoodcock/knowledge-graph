#!/usr/bin/env node
/**
 * `kg`: the knowledge-graph command. One entry point, with a thin adapter per
 * command; the work is in the command modules beside this one.
 *
 * Exit codes: 0 done, 1 failed (the message says why), 2 usage error.
 */
import { runAsk } from '../ask';
import { isLoopback } from '../env';
import { KgIo, processIo, reportingErrors } from './io';
import { KgError, KgSettings, settingsFrom } from './settings';
import { serviceCommand, mainUrl, SERVICE_USAGE } from './service';
import { noteCommand, NOTE_USAGE } from './note';
import { localCommand, LOCAL_USAGE } from './local';
import { backfillCommand, BACKFILL_USAGE } from './backfill';
import { tagsCommand, TAGS_USAGE } from './tags';
import { checkCommand, CHECK_USAGE } from './check';
import { wireCommand, unwireCommand, WIRE_USAGE, UNWIRE_USAGE } from './wire';

/** A command's adapter: its usage text and what it does with its arguments. */
interface Command {
  usage: string;
  run(args: string[], io: KgIo, settings: () => Promise<KgSettings>): Promise<number>;
}

const ASK_USAGE = `Usage: kg ask "<question>"

Answers a recall question from the graph with the Reader, on a local Ollama
model (KG_READER_MODEL, default the kg local model). The answer and the notes
it used go to stdout; progress goes to stderr. Like kg local, it refuses an
Ollama or service URL that isn't on this machine, and an Ollama cloud model.
`;

const COMMANDS: Record<string, Command> = {
  local: { usage: LOCAL_USAGE, run: localCommand },
  note: { usage: NOTE_USAGE, run: noteCommand },
  wire: { usage: WIRE_USAGE, run: wireCommand },
  unwire: { usage: UNWIRE_USAGE, run: unwireCommand },
  check: { usage: CHECK_USAGE, run: checkCommand },
  backfill: { usage: BACKFILL_USAGE, run: backfillCommand },
  tags: { usage: TAGS_USAGE, run: tagsCommand },
  service: { usage: SERVICE_USAGE, run: serviceCommand },
  ask: {
    usage: ASK_USAGE,
    run: async (args, io, settings) => {
      const question = args.join(' ').trim();
      if (!question) {
        io.err(ASK_USAGE);
        return 2;
      }
      const s = await settings();
      const serviceUrl = io.env.KG_SERVICE_URL || mainUrl(s);
      return runAsk(question, {
        serviceUrl,
        ollamaUrl: io.env.KG_READER_OLLAMA_URL || s.ollamaUrl,
        model: s.readerModel,
        env: io.env,
        out: io.out,
        err: io.err,
      });
    },
  },
};

export const KG_USAGE = `Usage: kg <command> [options]

  kg local [claude options]        Claude Code on the local Ollama model, with the
                                   knowledge-graph tools; nothing leaves the machine
  kg note <kind> "<title>" [...]   save a note you write as a memo
  kg wire [<repo>] [-y]            wire an existing repository, with nothing reaching its git
  kg wire --status [<repo>]        say what is wired
  kg unwire [<repo>] [-y]          remove what kg wire added
  kg check [<repo>]                say whether a wired repository's captures arrive
  kg backfill [<repo>] [--send]    send commits, or a session, from before it was wired
  kg service start|stop|status|url|rm [<sandbox>]
                                   run the service (or a sandbox's) in the background
  kg tags [<sandbox or vault>]     list a vault's tags, most used first
  kg ask "<question>"              answer a recall question with the Reader

Run kg <command> --help for a command's options. Settings come from KG_*
environment variables or the config file ($KG_CONFIG, default
~/.config/knowledge-graph/kg.json); see docs/local-harness.md.
`;

export async function runKg(argv: string[], io: KgIo): Promise<number> {
  const [name, ...args] = argv;
  if (!name || name === '--help' || name === '-h' || name === 'help') {
    (name ? io.out : io.err)(KG_USAGE);
    return name ? 0 : 2;
  }
  const command = COMMANDS[name];
  if (!command) {
    io.err(`kg: unknown command ${name}.\n\n${KG_USAGE}`);
    return 2;
  }
  if (args[0] === '--help' || args[0] === '-h') {
    io.out(command.usage);
    return 0;
  }
  let cached: KgSettings | undefined;
  const settings = async () => {
    cached ??= await settingsFrom(io.env);
    if (!isLoopback(cached.ollamaUrl)) {
      throw new KgError(
        `The Ollama URL ${cached.ollamaUrl} is not on this machine. kg only talks to loopback addresses ` +
          '(127.0.0.1, ::1, localhost), so nothing leaves this computer.',
      );
    }
    return cached;
  };
  return reportingErrors(name, io, () => command.run(args, io, settings));
}

if (require.main === module) {
  const io = processIo();
  runKg(process.argv.slice(2), io).then(
    code => (process.exitCode = code),
    err => {
      io.err(`kg: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}
