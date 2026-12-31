import { KgIo } from '../../src/kg/io';

export interface CapturedIo extends KgIo {
  stdout(): string;
  stderr(): string;
}

/** A KgIo that records what the command prints. Answers to questions come from `answers`, in order. */
export function captureIo(over: Partial<KgIo> & { answers?: string[] } = {}): CapturedIo {
  let out = '';
  let err = '';
  const answers = [...(over.answers ?? [])];
  return {
    env: { HOME: '/nonexistent-home', ...over.env },
    cwd: over.cwd ?? process.cwd(),
    stdoutIsTTY: over.stdoutIsTTY ?? false,
    stdin: over.stdin ?? { kind: 'none', read: async () => '' },
    ask: over.ask ?? (async () => answers.shift() ?? ''),
    out: s => (out += s),
    err: s => (err += s),
    stdout: () => out,
    stderr: () => err,
  };
}
