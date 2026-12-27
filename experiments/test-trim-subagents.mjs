// Trimming old subagent transcripts, on a made-up projects folder: what is cut,
// and above all what is not.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { measureSubagents, trimSubagents } from '../src/host/trim-subagents.js';

let failed = 0;
const eq = (got, want, name) => {
  const [a, b] = [JSON.stringify(got), JSON.stringify(want)];
  if (a !== b) {
    console.error(`FAIL ${name}: got ${a}, want ${b}`);
    failed++;
  }
};

const root = mkdtempSync(join(tmpdir(), 'remaude-trim-'));
const OLD = new Date(Date.now() - 40 * 86_400_000);
const put = (path, text, date = OLD) => {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, date, date);
  return file;
};
const entry = (type, uuid, parentUuid, content, timestamp = OLD.toISOString()) =>
  JSON.stringify({ parentUuid, isSidechain: true, type, uuid, timestamp, message: { role: type, content } });
const talk = (ts) =>
  [
    entry('user', 'u1', null, 'задание', ts),
    entry('assistant', 'a1', 'u1', [{ type: 'text', text: 'начинаю' }], ts),
    entry('user', 'u2', 'a1', [{ type: 'tool_result', content: 'x'.repeat(5000) }], ts),
    entry('assistant', 'a2', 'u2', [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'итог' }], ts),
    entry('assistant', 'a3', 'a2', [{ type: 'tool_use', id: 't', name: 'X', input: {} }], ts),
  ].join('\n') + '\n';

const old = put('p/s/subagents/agent-old.jsonl', talk());
const nested = put('p/s/subagents/workflows/w/agent-deep.jsonl', talk());
const kept = {
  main: put('p/s.jsonl', talk()),
  meta: put('p/s/subagents/agent-old.meta.json', '{}'),
  journal: put('p/s/subagents/workflows/w/journal.jsonl', talk()),
  tool: put('p/s/tool-results/agent-x.jsonl', talk()),
  fresh: put('p/s/subagents/agent-fresh.jsonl', talk(), new Date()),
  freshInside: put('p/s/subagents/agent-inside.jsonl', talk(new Date().toISOString())),
  broken: put('p/s/subagents/agent-broken.jsonl', talk() + '{"half'),
  silent: put('p/s/subagents/agent-silent.jsonl', entry('user', 'u', null, 'задание') + '\n'),
  empty: put('p/s/subagents/agent-empty.jsonl', ''),
};
const snapshot = () => Object.fromEntries(Object.entries(kept).map(([k, f]) => [k, readFileSync(f, 'utf-8') + statSync(f).mtimeMs]));
const before = snapshot();

eq((await trimSubagents({ root, days: 0, write: true })).files, 0, '0 days is off');
eq((await trimSubagents({ root })).trimmed, 2, 'a dry run counts');
eq(readFileSync(old, 'utf-8'), talk(), 'a dry run writes nothing');

const r = await trimSubagents({ root, write: true });
eq([r.trimmed, r.errors], [2, []], 'both old transcripts are cut');
for (const f of [old, nested]) {
  const [task, answer, ...rest] = readFileSync(f, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
  eq([task.uuid, task.message.content], ['u1', 'задание'], 'the task stays');
  eq([answer.parentUuid, answer.message.content], ['u1', [{ type: 'text', text: 'итог' }]], 'the last words stay, tied to the task');
  eq(rest.length, 0, 'and nothing else');
  eq(Math.round(statSync(f).mtimeMs / 1000), Math.round(OLD.getTime() / 1000), 'the date is kept');
}
eq(snapshot(), before, 'everything else is untouched');
eq(readdirSync(join(root, 'p/s/subagents')).filter((f) => f.includes('tmp')), [], 'no temporary files are left');
const again = await trimSubagents({ root, write: true });
eq([again.trimmed, again.skipped['already trimmed']], [0, 2], 'a second pass leaves them alone');

// resumed after the cut, then left for another month
writeFileSync(old, readFileSync(old, 'utf-8') + entry('user', 'u9', 'a2', 'ещё') + '\n' + entry('assistant', 'a9', 'u9', [{ type: 'text', text: 'новый итог' }]) + '\n');
utimesSync(old, OLD, OLD);
eq((await trimSubagents({ root, write: true })).trimmed, 1, 'a resumed transcript is cut again');
eq(JSON.parse(readFileSync(old, 'utf-8').trim().split('\n')[1]).message.content[0].text, 'новый итог', 'with its newer answer');

// what a run settled is neither read nor promised again, until the file changes
const first = await measureSubagents({ root });
eq(first.files > 0 && first.total > first.freeable, true, 'old files are promised, fresh ones only weighed');
const { settled } = await trimSubagents({ root, write: true });
const left = await measureSubagents({ root, settled });
eq([left.files, left.freeable, left.total], [0, 0, first.total], 'nothing is promised after a cleanup');
eq((await trimSubagents({ root, write: true, settled })).skipped['settled before'], Object.keys(settled).length, 'nor read again');
writeFileSync(old, talk());
utimesSync(old, OLD, OLD);
eq((await measureSubagents({ root, settled })).files, 1, 'a file that changed counts again');
const cut = await trimSubagents({ root, write: true, settled });
eq([cut.trimmed, (await measureSubagents({ root, settled: cut.settled })).files], [1, 0], 'and a fresh cut settles it');
eq((await measureSubagents({ root, days: 0 })).files, 0, '0 days promises nothing');

rmSync(root, { recursive: true });
console.log(failed ? `${failed} failed` : 'ok');
process.exit(failed ? 1 : 0);
