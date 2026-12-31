// kg as a real process, for what a fake terminal can't show.
import { test, expect } from 'vitest';
import { spawnSync } from 'child_process';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';

const TSX = pathToFileURL(require.resolve('tsx')).href;
const CLI = path.join(__dirname, '..', 'src', 'kg', 'cli.ts');

test('a command whose reader goes away (kg ... | head -1) finishes quietly', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-pipe-'));
  try {
    const tags = Array.from({ length: 5000 }, (_, i) => `tag-number-${i}`).join(', ');
    await fs.writeFile(path.join(dir, 'a.md'), `---\ntags: [${tags}]\n---\n`);
    const r = spawnSync('/bin/bash', ['-c', '"$0" --import "$1" "$2" tags "$3" | head -1; echo "exit ${PIPESTATUS[0]}"', process.execPath, TSX, CLI, dir], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: dir },
    });
    expect(r.stderr).toBe('');
    expect(r.stdout).toBe('1\ttag-number-0\nexit 0\n');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
