// The notify folder: files in, pushes out, only while the relay is up. Offline and free.
import { mkdtempSync, writeFileSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startNotifyInbox, toPayload } from '../src/host/notify-inbox.js';

let failed = 0;
const check = (got, want, what) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     got ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`);
};
const quiet = { log() {}, error() {} };

// ---- what counts as a notification ----
check(toPayload('{"title":"t","body":"b"}'), { title: 't', body: 'b' }, 'title and body make a notification');
check(toPayload('{"title":"t","body":"b","tag":"oom-store"}').tag, 'notify-oom-store', 'a tag is kept, prefixed');
check(toPayload('{"title":"t","body":"b","tag":"a b/c"}').tag, undefined, 'a tag with odd characters is dropped');
check(toPayload('{"title":"t"}'), null, 'no body — not a notification');
check(toPayload('{oops'), null, 'not JSON — not a notification');
check(toPayload(JSON.stringify({ title: 'x'.repeat(100), body: 'a\n\nb' })).title.length, 60, 'a long title is cut');
check(toPayload(JSON.stringify({ title: 't', body: 'a\n\n  b' })).body, 'a b', 'whitespace in the body folds');

// ---- the folder ----
const dir = mkdtempSync(join(tmpdir(), 'notify-'));
try {
  const sent = [];
  let up = false;
  const inbox = startNotifyInbox({ dir, canSend: () => up, send: (p) => sent.push(p), intervalMs: 1e9, log: quiet });
  inbox.stop();

  writeFileSync(join(dir, '1.json'), '{"title":"one","body":"first"}');
  writeFileSync(join(dir, '2.json'), '{"title":"two"}');
  writeFileSync(join(dir, '3.json.tmp'), 'half');
  check(inbox.tick(), 0, 'with the relay down nothing is sent');
  check(readdirSync(dir).sort(), ['1.json', '2.json', '3.json.tmp'], 'and every file waits');

  up = true;
  check(inbox.tick(), 1, 'with the relay up the good file goes');
  check(sent, [{ title: 'one', body: 'first' }], 'with its title and body');
  check(readdirSync(dir).sort(), ['2.json.bad', '3.json.tmp'], 'the sent one is gone, the bad one set aside, the temp left');

  writeFileSync(join(dir, 'old.json'), '{"title":"old","body":"b"}');
  const dayAgo = (Date.now() - 25 * 3600e3) / 1000;
  utimesSync(join(dir, 'old.json'), dayAgo, dayAgo);
  check(inbox.tick(), 0, 'a file that waited over a day is not sent');
  check(readdirSync(dir).includes('old.json'), false, 'and is removed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
