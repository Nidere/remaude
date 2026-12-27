// The inbox folder: read once, then followed through events. Offline and free.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InboxIndex, foldFolders, isHidden } from '../src/host/inbox-index.js';

let failed = 0;
const check = (got, want, what) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     got ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`);
};
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

check(isHidden('secrets\\a.txt'), true, 'secrets are hidden');
check(isHidden('notes/secrets.md'), false, 'a note about secrets is not');
check(isHidden('a/b.md.comments.json'), true, 'comment sidecars are hidden');

const project = mkdtempSync(join(tmpdir(), 'inbox-'));
const box = join(project, '.remaude');
const put = (rel, text = 'x') => {
  mkdirSync(join(box, rel, '..'), { recursive: true });
  writeFileSync(join(box, rel), text);
};
let working = null;
const added = [];
const index = new InboxIndex({ author: () => working, onChange: (_, list) => added.push(...list) });
const rels = () => index.list(project).map((f) => f.rel).sort();
try {
  put('top.md', '<!-- remaude -->\n# Heading\n');
  put('deep/er/shot.png');
  put('secrets/key.txt');
  put('.gitignore', '*');
  await index.watch(project);
  check(rels(), ['deep/er/shot.png', 'top.md'], 'the first read goes all the way down');
  check(index.get(join(box, 'top.md')).title, 'Heading', 'a document has its heading');
  check(added, [], 'what was there before belongs to nobody');

  working = 'chat1';
  put('deep/new.png');
  await pause(50);
  working = null; // the turn ended before the burst settled
  await pause(900);
  check(rels(), ['deep/er/shot.png', 'deep/new.png', 'top.md'], 'a new file appears by itself');
  check(added.map((a) => a.author), ['chat1'], 'and is credited to who was working when it appeared');

  put('top.md', '# Changed heading');
  await pause(900);
  check(index.get(join(box, 'top.md')).title, 'Changed heading', 'an edit refreshes the heading');

  mkdirSync(join(project, 'elsewhere/in'), { recursive: true });
  writeFileSync(join(project, 'elsewhere/in/a.png'), 'x');
  renameSync(join(project, 'elsewhere'), join(box, 'moved'));
  await pause(900);
  check(rels().includes('moved/in/a.png'), true, 'a folder moved in whole is read');

  rmSync(join(box, 'deep'), { recursive: true });
  await pause(900);
  check(rels(), ['moved/in/a.png', 'top.md'], 'a deleted folder takes its files along');

  rmSync(box, { recursive: true });
  await pause(1200);
  check(rels(), [], 'the inbox itself may go');
  put('back.md');
  await pause(1200);
  put('again.md');
  await pause(900);
  check(rels(), ['again.md', 'back.md'], 'and come back, still followed');
} finally {
  index.close();
  await pause(100);
  rmSync(project, { recursive: true, force: true });
}

const many = Array.from({ length: 6 }, (_, i) => ({ rel: `shots/${i}.png`, size: 2, addedAt: i }));
const folded = foldFolders([...many, { rel: 'few/a.png', size: 1 }, { rel: 'uploads/b.png', size: 1 }, { rel: 'c.png' }]);
check(folded.folders, [{ folder: 'shots', count: 6, size: 12, addedAt: 5 }], 'a big folder is one row');
check(folded.rows.map((r) => r.rel), ['few/a.png', 'uploads/b.png', 'c.png'], 'the rest stay as they are');

console.log(failed ? `\n${failed} failed` : '\nall good');
process.exit(failed ? 1 : 0);
