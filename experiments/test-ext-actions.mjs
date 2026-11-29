// Extension actions: buttons a panel may press, each a fixed command of its manifest.
// Offline and free — builds a throwaway project in %TEMP%.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manifestOf, runAction, buildPage, listExtensions } from '../src/host/extensions.js';

let failed = 0;
const check = (got, want, what) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     got ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`);
};

const project = mkdtempSync(join(tmpdir(), 'ext-act-'));
const dir = join(project, '.remaude-ext', 'm');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'index.html'), '<p>hi</p>');
const node = process.execPath;
const manifest = (actions) => writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ name: 'M', command: [node, '-e', 'console.log("{}")'], actions }));

try {
  manifest({
    hello: { label: 'Say', command: [node, '-e', 'console.log(JSON.stringify({said:"hi"}))'], confirm: 'Really?' },
    slow: { command: [node, '-e', 'setTimeout(()=>console.log("done"),600)'] },
    bad: { command: [node, '-e', 'process.exit(3)'] },
  });
  const m = manifestOf(project, 'm');
  check(Object.keys(m.actions), ['hello', 'slow', 'bad'], 'actions are read from the manifest');
  check([m.actions.hello.label, m.actions.hello.confirm, m.actions.slow.label], ['Say', 'Really?', 'slow'], 'with label and confirm; the label defaults to the name');

  check((await runAction(project, 'm', 'hello')).json, { said: 'hi' }, 'an action runs its command and its JSON comes back');
  check((await runAction(project, 'm', 'bad')).error, 'exited with code 3', 'a failing action says so');
  check((await runAction(project, 'm', 'nope')).error, 'm has no action "nope"', 'an unknown action is refused');
  check((await runAction(project, 'm', 'toString')).error, 'm has no action "toString"', 'and so is a name off the object prototype');

  const first = runAction(project, 'm', 'slow');
  const second = await runAction(project, 'm', 'hello');
  check(second.error, 'another action of this panel is still running', 'a second press while one runs is refused, not joined');
  check((await first).text.trim(), 'done', 'and the first one finishes');
  check((await runAction(project, 'm', 'hello')).ok, true, 'after it, the panel can act again');

  check(buildPage(project, 'm').page.includes('act(name)'), true, 'the page gets remaude.act');

  manifest({ 'bad name!': { command: 'x' } });
  check(/action name/.test(listExtensions(project)[0].error), true, 'a bad action name breaks the manifest loudly');
  manifest({ a: { label: 'no command' } });
  check(/needs a "command"/.test(listExtensions(project)[0].error), true, 'an action without a command too');
  manifest(undefined);
  check(manifestOf(project, 'm').actions, {}, 'a manifest without actions has none');
} finally {
  rmSync(project, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} failed` : '\nall ok');
process.exit(failed ? 1 : 0);
