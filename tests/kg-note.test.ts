import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { execFileSync } from 'child_process';
import { promises as fs } from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { noteCommand, NoteDeps } from '../src/kg/note';
import { loadKgSettings, KgSettings } from '../src/kg/settings';
import { captureIo, CapturedIo } from './helpers/kg-io';
import { close, listen } from './helpers/mock-ollama';

/** A stand-in for the service's memo endpoint: records what it is sent and reports a finished run. */
function fakeService(received: unknown[]): http.Server {
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', c => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url === '/webhook/knowledge-graph/memo') {
        received.push(JSON.parse(body));
        res.writeHead(202).end(JSON.stringify({ status: 'accepted', run_id: 'run-1' }));
      } else if (req.url === '/webhook/knowledge-graph/runs/run-1') {
        res.end(JSON.stringify({ status: 'complete', memos: [{ name: 'A memo', kind: 'decision', links: [] }] }));
      } else {
        res.writeHead(404).end('{}');
      }
    });
  });
}

describe('kg note', () => {
  let tmp: string;
  let repo: string;
  let settings: KgSettings;
  let service: http.Server;
  let serviceUrl: string;
  const received: unknown[] = [];
  const now = () => new Date(2026, 11, 3, 9, 30);

  beforeAll(async () => {
    service = fakeService(received);
    serviceUrl = `http://127.0.0.1:${await listen(service)}`;
  });
  afterAll(() => close(service));

  beforeEach(async () => {
    received.length = 0;
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-note-'));
    repo = path.join(tmp, 'billing-api');
    await fs.mkdir(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    settings = loadKgSettings({ HOME: tmp, KG_DATA_DIR: tmp }, null);
  });

  async function note(args: string[], over: Parameters<typeof captureIo>[0] = {}, deps: NoteDeps = {}) {
    const io = captureIo({ cwd: repo, ...over, env: { KG_SERVICE_URL: serviceUrl, ...over.env } });
    const code = await noteCommand(args, io, async () => settings, { now, ...deps });
    return { code, io };
  }

  function dryRunMemo(io: CapturedIo): unknown {
    return JSON.parse(io.stdout().split('\n').slice(1).join('\n'));
  }

  test('-m: the memo is the kind, title and body, and -n prints it instead of sending', async () => {
    const { code, io } = await note(['decision', 'Use Postgres', '-m', '  We chose Postgres.\n', '-n']);
    expect(code).toBe(0);
    expect(io.stdout().split('\n')[0]).toBe('project: billing-api, session: notes-2026-12-03');
    expect(dryRunMemo(io)).toEqual([{ kind: 'decision', title: 'Use Postgres', body: 'We chose Postgres.' }]);
    expect(received).toEqual([]);
  });

  test('-f adds the files the note is about', async () => {
    const { io } = await note(['snippet', 'Retry', '-m', 'x', '-f', 'src/a.ts', '-f', 'src/b.ts', '-n']);
    expect(dryRunMemo(io)).toEqual([{ kind: 'snippet', title: 'Retry', body: 'x', files: ['src/a.ts', 'src/b.ts'] }]);
  });

  test('the ticket starts the title and is the session, so its notes link up', async () => {
    const { io } = await note(['todo', 'Add a retry', '-m', 'x', '-t', 'PAY-12', '-n']);
    expect(io.stdout().split('\n')[0]).toBe('project: billing-api, session: PAY-12');
    expect(dryRunMemo(io)).toMatchObject([{ title: 'PAY-12: Add a retry' }]);
  });

  test('the ticket comes from $KG_TICKET too, and a title that holds it is left alone', async () => {
    const { io } = await note(['todo', 'PAY-12 follow-up', '-m', 'x', '-n'], { env: { KG_TICKET: 'PAY-12' } });
    expect(io.stdout().split('\n')[0]).toBe('project: billing-api, session: PAY-12');
    expect(dryRunMemo(io)).toMatchObject([{ title: 'PAY-12 follow-up' }]);
  });

  test('the body comes from a pipe', async () => {
    const stdin = { kind: 'pipe' as const, read: async () => 'From the pipe.\n' };
    const { io } = await note(['learning', 'Pipes', '-n'], { stdin });
    expect(dryRunMemo(io)).toMatchObject([{ body: 'From the pipe.' }]);
  });

  test('a terminal on stdin is never read: the editor opens, with a template whose # lines are dropped', async () => {
    const editor = path.join(tmp, 'editor.sh');
    await fs.writeFile(editor, '#!/bin/sh\necho "Written in the editor." >> "$1"\n', { mode: 0o755 });
    const stdin = { kind: 'tty' as const, read: async () => { throw new Error('read a terminal'); } };
    const { code, io } = await note(['decision', 'Editors', '-t', 'PAY-3', '-f', 'a.ts', '-n'], {
      stdin,
      env: { EDITOR: editor },
    });
    expect(code).toBe(0);
    const [memo] = dryRunMemo(io) as { body: string }[];
    expect(memo.body).toBe('Context: ticket PAY-3, project billing-api, files a.ts.\n\nWritten in the editor.');
  });

  test('$VISUAL wins over $EDITOR, and an editor command can have arguments', async () => {
    const editor = path.join(tmp, 'ed.sh');
    await fs.writeFile(editor, '#!/bin/sh\necho "by $1" >> "$2"\n', { mode: 0o755 });
    const { io } = await note(['todo', 'T', '-n'], { env: { VISUAL: `${editor} visual`, EDITOR: 'false' } });
    expect(dryRunMemo(io)).toMatchObject([{ body: expect.stringContaining('by visual') }]);
  });

  test('an empty note sends nothing: -m, a pipe, or an editor left with only the template', async () => {
    const editor = path.join(tmp, 'noop.sh');
    await fs.writeFile(editor, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const cases = [
      await note(['todo', 'T', '-m', '  \n']),
      await note(['todo', 'T'], { stdin: { kind: 'pipe', read: async () => '\n' } }),
      await note(['todo', 'T'], { env: { EDITOR: editor } }),
    ];
    for (const { code, io } of cases) {
      expect(code).toBe(1);
      expect(io.stderr()).toContain('the note is empty; nothing sent.');
    }
    expect(received).toEqual([]);
  });

  test('a failing editor sends nothing', async () => {
    const { code, io } = await note(['todo', 'T'], { env: { EDITOR: 'false' } });
    expect(code).toBe(1);
    expect(io.stderr()).toContain('the editor failed; nothing sent.');
    expect(received).toEqual([]);
  });

  test('it sends through remember, stamped with the session and the project, and reports the run', async () => {
    const { code, io } = await note(['decision', 'Use Postgres', '-m', 'We chose Postgres.', '-t', 'PAY-1']);
    expect(code).toBe(0);
    expect(received).toEqual([
      {
        memos: [
          { kind: 'decision', title: 'PAY-1: Use Postgres', body: 'We chose Postgres.', session_id: 'PAY-1', project: 'billing-api' },
        ],
      },
    ]);
    expect(io.stdout()).toContain('Saved 1 memo(s) to the graph for project billing-api, session PAY-1');
  });

  test('-s saves into a sandbox, started first', async () => {
    const started: string[] = [];
    const sandbox = async (name: string) => {
      started.push(name);
      return serviceUrl;
    };
    const { code } = await note(['todo', 'T', '-m', 'x', '-s', 'scratch'], { env: { KG_SERVICE_URL: 'http://127.0.0.1:9' } }, { sandbox });
    expect(code).toBe(0);
    expect(started).toEqual(['scratch']);
    expect(received).toHaveLength(1);
  });

  test('usage errors: a kind it doesn\'t know, a missing title, an unknown option', async () => {
    expect((await note(['idea', 'T', '-m', 'x'])).io.stderr()).toContain('kind must be one of: todo decision learning snippet conversation');
    expect((await note(['todo'])).code).toBe(2);
    const r = await note(['todo', 'T', '--bogus']);
    expect(r.code).toBe(2);
    expect(r.io.stderr()).toContain('unknown argument --bogus');
  });
});
