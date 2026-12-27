// Pictures in a transcript: found once, then only the tail is read. Offline and free.
import { mkdtempSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImageIndex } from '../src/host/image-index.js';

let failed = 0;
const check = (got, want, what) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     got ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`);
};
const pic = (data) => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
const line = (content, ts) => JSON.stringify({ type: 'user', timestamp: ts, message: { content } }) + '\n';

const dir = mkdtempSync(join(tmpdir(), 'images-'));
const file = join(dir, 's.jsonl');
const saved = join(dir, 'index.json');
try {
  const big = 'B'.repeat(9 * 1024 * 1024); // longer than two pieces of a read
  writeFileSync(file, line([{ type: 'text', text: 'привет' }], 1) + line([pic('one'), pic('two')], 2) + line([pic(big)], 3));
  const index = new ImageIndex(saved);
  check((await index.list(file)).map((i) => [i.ts, i.mine]), [[2, true], [2, true], [3, true]], 'every picture is found');
  check((await index.read(file, 1)).data, 'two', 'the second of two in one message is the second');
  check((await index.read(file, 2)).data.length, big.length, 'a very long line is read whole');

  const next = line([{ type: 'tool_result', content: [pic('shot')] }], 4);
  appendFileSync(file, next.slice(0, 40));
  check((await index.list(file)).length, 3, 'half a line waits');
  appendFileSync(file, next.slice(40));
  const all = await index.list(file);
  check([all.length, all[3].mine], [4, false], 'and counts once it is whole; a tool’s picture is not mine');
  check((await index.read(file, 3)).data, 'shot', 'the appended picture is readable');

  await new Promise((r) => setTimeout(r, 3400));
  check((await new ImageIndex(saved).read(file, 1)).data, 'two', 'the index survives a restart');

  writeFileSync(file, line([pic('fresh')], 5));
  check((await index.list(file)).map((i) => i.ts), [5], 'a file that shrank is read anew');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} failed` : '\nall good');
process.exit(failed ? 1 : 0);
