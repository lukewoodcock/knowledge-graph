/**
 * What a kg command sees of the world it runs in: its environment, folder,
 * terminal and input. The CLI fills it from the process; tests fill it with
 * fakes, so no command reads process.env or the terminal directly.
 */
import * as fs from 'fs';
import * as readline from 'readline';
import { KgError } from './settings';

/** stdin, and what it is: only a pipe or a file counts as input to read. */
export interface KgStdin {
  kind: 'pipe' | 'file' | 'tty' | 'none';
  read(): Promise<string>;
}

export interface KgIo {
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Whether stdout is a terminal (the resume hint and questions only go to one). */
  stdoutIsTTY: boolean;
  stdin: KgStdin;
  /** Asks the user a question on the terminal and returns the answer ('' when there is no terminal). */
  ask(question: string): Promise<string>;
  out(text: string): void;
  err(text: string): void;
}

function stdinKind(): KgStdin['kind'] {
  try {
    const st = fs.fstatSync(0);
    if (st.isFIFO()) return 'pipe';
    if (st.isFile()) return 'file';
    if (process.stdin.isTTY) return 'tty';
  } catch {
    // No stdin at all.
  }
  return 'none';
}

async function readAll(): Promise<string> {
  let data = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

/** The real process's io. */
export function processIo(): KgIo {
  // With `kg ... | head`, the reader can go away first. That mustn't stop a command half way
  // through what it is doing (wiring a repository, say), so what is left to print is dropped.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code !== 'EPIPE') throw err;
    });
  }
  return {
    env: process.env,
    cwd: process.cwd(),
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    stdin: { kind: stdinKind(), read: readAll },
    ask: async question => {
      if (!process.stdin.isTTY) return '';
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      try {
        return await new Promise<string>(resolve => rl.question(question, resolve));
      } finally {
        rl.close();
      }
    },
    out: text => void process.stdout.write(text),
    err: text => void process.stderr.write(text),
  };
}

/** Asks for a yes. `-y` skips the question; with no terminal to ask on, the answer is no. */
export async function confirmed(io: KgIo, yes: boolean, question = 'Go ahead? [y/N] '): Promise<boolean> {
  if (yes) return true;
  return /^y/i.test((await io.ask(question)).trim());
}

/** Runs a command, reporting a KgError as `kg <name>: <message>` with exit code 1. */
export async function reportingErrors(name: string, io: KgIo, run: () => Promise<number>): Promise<number> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof KgError) {
      io.err(`kg ${name}: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
}
