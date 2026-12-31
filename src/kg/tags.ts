/**
 * `kg tags`: lists the tags of a vault's notes, most used first. It reads
 * them from each note's frontmatter, where every writer puts them.
 */
import { promises as fs } from 'fs';
import * as path from 'path';
import { listMarkdownFiles, noteTags, parseNote } from '../vault';
import { isNote, noteName } from '../vault-format';
import { KgIo } from './io';
import { sandboxVault } from './service';
import { KgError, KgSettings } from './settings';

export const TAGS_USAGE = `Usage: kg tags [<sandbox or vault>] [--type <type>] [--notes]

Lists the tags of a vault's notes, most used first, with how many notes have
each: "<count><tab><tag>".

  <sandbox or vault>  a sandbox's name, or a vault's folder; default the main vault
  --type <type>       only notes of this type: code, memo, research or log
  --notes             under each tag, the notes that have it

Tags come from the frontmatter; a #tag in a note's text doesn't count. Upper and
lower case are the same tag, as in Obsidian.
`;

interface TagsArgs {
  target?: string;
  type?: string;
  notes: boolean;
}

function parse(args: string[]): TagsArgs | null {
  const a: TagsArgs = { notes: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--notes') a.notes = true;
    else if (args[i] === '--type' && args[i + 1]) a.type = args[++i];
    else if (args[i].startsWith('-') || a.target !== undefined) return null;
    else a.target = args[i];
  }
  return a;
}

const isFolder = (p: string) => fs.stat(p).then(st => st.isDirectory(), () => false);

/** The vault named: the main one, a sandbox's, or a folder. */
async function vaultOf(target: string | undefined, io: KgIo, s: KgSettings): Promise<string> {
  if (target === undefined) {
    if (await isFolder(s.vaultPath)) return s.vaultPath;
    throw new KgError(`no vault at ${s.vaultPath}.`);
  }
  const sandbox = sandboxVault(s, target);
  if (sandbox && (await isFolder(sandbox))) return sandbox;
  const folder = path.resolve(io.cwd, target);
  if (await isFolder(folder)) return folder;
  throw new KgError(`no sandbox or folder ${target}.`);
}

export async function tagsCommand(args: string[], io: KgIo, settings: () => Promise<KgSettings>): Promise<number> {
  const a = parse(args);
  if (!a) {
    io.err(TAGS_USAGE);
    return 2;
  }
  const vault = await vaultOf(a.target, io, await settings());
  /** By lower-case name: the tag as first seen, and the notes that have it. */
  const tags = new Map<string, { name: string; notes: Set<string> }>();
  for (const rel of (await listMarkdownFiles(vault)).filter(isNote)) {
    const text = await fs.readFile(path.join(vault, rel), 'utf8');
    if (a.type && parseNote(text).frontmatter.type !== a.type) continue;
    for (const tag of noteTags(text)) {
      const key = tag.toLowerCase();
      if (!tags.has(key)) tags.set(key, { name: tag, notes: new Set() });
      tags.get(key)!.notes.add(rel);
    }
  }
  if (tags.size === 0) io.out('No tags.\n');
  const sorted = [...tags].sort(([k1, t1], [k2, t2]) => t2.notes.size - t1.notes.size || (k1 < k2 ? -1 : 1));
  for (const [, t] of sorted) {
    io.out(`${t.notes.size}\t${t.name}\n`);
    if (a.notes) for (const rel of t.notes) io.out(`    ${noteName(rel)}\n`);
  }
  return 0;
}
