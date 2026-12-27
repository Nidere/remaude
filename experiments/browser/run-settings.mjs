// Settings belong to a computer, not to the app, and they are opened from that
// computer's row in the sidebar — the one place where a machine is already named.
// Saving into a stranger is the bug this exists for. The header's gear is a
// different thing entirely: the browser's own settings, which need no host at all.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from '../../node_modules/ws/wrapper.mjs';
import puppeteer from '../../node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const WEB = fileURLToPath(new URL('../../src/web/', import.meta.url));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webmanifest': 'application/json' };
const PORT = 7780;

// two computers behind one socket, exactly as the relay presents them
const HOSTS = {
  'host-a': { name: 'NIDERE-PC', userName: 'Nidere', projectsRoot: 'C:\\Users\\Nidere\\Documents\\Projects', hostPrompt: 'Владелец: Nidere.' },
  'host-b': { name: 'LAPTOP', userName: 'Nid', projectsRoot: 'D:\\work', hostPrompt: '' },
};

const server = createServer(async (req, res) => {
  const path = req.url === '/' ? '/index.html' : req.url.split('?')[0];
  try {
    const data = await readFile(join(WEB, path)); // read first: a missing file must still be able to answer 404
    res.writeHead(200, { 'content-type': MIME[extname(path)] ?? 'text/plain' }).end(data);
  } catch {
    res.writeHead(404).end('nope');
  }
});

const asked = []; // { type, host }
let holdParts = false; // the slow rows wait until the test lets them go
let releaseParts = () => {};
let sayPart = () => {};
let sayRaw = () => {};
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => {
  const say = (o) => ws.send(JSON.stringify(o));
  sayRaw = say;
  say({ type: 'hosts', hosts: Object.entries(HOSTS).map(([id, h]) => ({ id, name: h.name, own: true })) });
  for (const [id, h] of Object.entries(HOSTS)) {
    say({
      type: 'state',
      _host: id,
      hostPrompt: h.hostPrompt,
      projects: [{ path: h.projectsRoot, name: null, chats: [{ id: `chat-${id}`, sessionId: `s-${id}`, status: 'idle', title: `чат ${h.name}`, model: 'opus', effort: 'high', permissionMode: 'bypassPermissions' }] }],
    });
  }
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    asked.push({ type: m.type, host: m._host ?? null, body: m });
    if (m.type === 'history') say({ type: 'history', chatId: m.chatId, messages: [] });
    if (m.type === 'get_settings') {
      const h = HOSTS[m._host] ?? HOSTS['host-a'];
      // one machine is current and the other is behind, so the panel has to get
      // both right: the offer belongs where there is something to install
      const cli =
        m._host === 'host-b'
          ? { cli: '2.1.220', pkg: '0.3.220', latest: '0.3.280', stale: true }
          : { cli: '2.1.280', pkg: '0.3.280', latest: '0.3.280', stale: false };
      const host = m._host ?? 'host-a';
      const known = { type: 'settings', _host: host, userName: h.userName, projectsRoot: h.projectsRoot, relay: { paired: true, connected: true } };
      const slow = { claudeAuth: { loggedIn: true, email: 'a@b.c', subscriptionType: 'max' }, serverMode: { ready: true, reason: '' }, cli };
      // host-b is from before the answer came in parts, and must go on working
      if (host === 'host-b') return say({ ...known, ...slow });
      const profile = m.profile ?? 'personal';
      say({ ...known, profiles: ['personal', 'work'], defaultProfile: 'personal', profile, subagentCleanup: false, pending: [...Object.keys(slow), 'subagents'] });
      releaseParts = () => {
        for (const [part, value] of Object.entries(slow)) say({ type: 'settings_part', _host: host, part, value, profile });
      };
      sayPart = (over) => say({ type: 'settings_part', _host: host, profile, ...over });
      if (!holdParts) releaseParts();
    }
  });
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const browser = await puppeteer.launch({ executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: 'new' });
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 900 });
const problems = [];
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
const fail = async (why) => {
  console.error('FAIL:', why);
  for (const p of problems) console.error(' ', p);
  await browser.close();
  server.close();
  process.exit(1);
};
const ok = (n) => console.log('ok:', n);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// the row of a named computer, and the ⚙ on it
const openSettingsOf = (name) =>
  page.evaluate(
    `(() => {
      const head = [...document.querySelectorAll('.host-head')].find((h) => h.querySelector('.host-name')?.textContent === ${JSON.stringify(name)});
      if (!head) return 'no row for ' + ${JSON.stringify(name)};
      const btn = [...head.querySelectorAll('.host-actions button')].find((b) => b.title === 'settings of this computer');
      if (!btn) return 'no settings button on the row';
      btn.click();
      return '';
    })()`
  );

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle2' });
await page.waitForFunction(`document.querySelectorAll('.chat-item').length === 2`, { timeout: 5000 }).catch(() => fail('both computers never showed up'));

// 1. a computer's settings are opened from the computer
const problem = await openSettingsOf(HOSTS['host-a'].name);
if (problem) await fail(problem);
await page.waitForFunction(`!document.getElementById('host-settings').hidden`, { timeout: 3000 }).catch(() => fail('the settings of that computer did not open'));
await wait(200);
ok('the ⚙ on a computer opens that computer');

// 2. the panel says whose settings these are, and shows theirs
const shown = await page.evaluate(`(() => ({
  title: document.getElementById('host-settings-title').textContent,
  root: document.getElementById('set-root').value,
  prompt: document.getElementById('set-prompt').value,
  loneGear: [...document.querySelectorAll('.host-actions button')].filter((b) => b.textContent === '⚙').length,
}))()`);
if (shown.title !== HOSTS['host-a'].name) await fail(`the panel is titled "${shown.title}" and not "${HOSTS['host-a'].name}"`);
if (shown.root !== HOSTS['host-a'].projectsRoot) await fail(`showing ${shown.root} while host-a has ${HOSTS['host-a'].projectsRoot}`);
ok(`it names the computer (${shown.title}) and shows its own settings`);

// 3. the instructions of that machine are in the same panel — they used to have
// a button, and a panel, of their own beside it
if (shown.prompt !== HOSTS['host-a'].hostPrompt) await fail(`the instructions read "${shown.prompt}" and not "${HOSTS['host-a'].hostPrompt}"`);
if (shown.loneGear !== 2) await fail(`each computer's row should carry one ⚙, and there are ${shown.loneGear} over two rows`);
ok('the machine\'s instructions open with its settings, behind the one gear');

// 4. the other computer's row asks the other computer
await page.click('#host-settings-cancel');
await wait(100);
await openSettingsOf(HOSTS['host-b'].name);
await page.waitForFunction(`document.getElementById('set-root').value === ${JSON.stringify(HOSTS['host-b'].projectsRoot)}`, { timeout: 3000 }).catch(() => fail('opening the other computer did not load its settings'));
if (!asked.some((a) => a.type === 'get_settings' && a.host === 'host-b')) await fail('the other computer was never asked about itself');
ok('the other row loads the other computer, from that one');

// 5. and saving goes back to it — not to whichever host answers first
await page.evaluate(`document.getElementById('set-root').value = 'E:\\\\новое место'`);
await page.click('#host-settings-save');
await wait(300);
const saved = asked.filter((a) => a.type === 'set_settings');
if (!saved.length) await fail('nothing was saved at all');
const last = saved[saved.length - 1];
if (last.host !== 'host-b') await fail(`BUG: the settings of host-b were sent to ${last.host ?? 'nobody in particular'}`);
if (last.body.projectsRoot !== 'E:\\новое место') await fail(`what was saved is not what was typed: ${last.body.projectsRoot}`);
ok('what you change is saved on the computer you were looking at');

// 6. the instructions ride on that same Save — and only when they changed, since
// rewriting them is what every session on the machine reads at its next start
if (asked.some((a) => a.type === 'set_host_prompt'))
  await fail('untouched instructions were rewritten by a save that was about something else');
await openSettingsOf(HOSTS['host-b'].name);
await wait(300);
await page.evaluate(`document.getElementById('set-prompt').value = 'Пуш только через gh.'`);
await page.click('#host-settings-save');
await wait(300);
const prompted = asked.filter((a) => a.type === 'set_host_prompt').pop();
if (!prompted) await fail('the instructions were not saved at all');
if (prompted.host !== 'host-b') await fail(`the instructions of host-b went to ${prompted.host ?? 'nobody in particular'}`);
if (prompted.body.text !== 'Пуш только через gh.') await fail(`what was saved is not what was typed: ${prompted.body.text}`);
ok('and so do the instructions, to the same computer');

// 7. restarting from there restarts that computer, too
await openSettingsOf(HOSTS['host-b'].name);
await wait(300);
await page.click('#restart-server');
await wait(200);
const restart = asked.filter((a) => a.type === 'restart_server').pop();
if (!restart || restart.host !== 'host-b') await fail(`restart went to ${restart?.host ?? 'nobody in particular'}`);
ok('and so does restarting it');

// 8. the CLI belongs to that computer as much as the rest: the offer appears
// where there is something to install, and installing it asks that machine
await openSettingsOf(HOSTS['host-b'].name); // the restart above closed the panel
await wait(300);
const behind = await page.evaluate(`(() => ({
  line: document.getElementById('cli-status').textContent,
  offered: !document.getElementById('cli-block').hidden && !document.getElementById('cli-update').hidden,
}))()`);
if (!behind.offered) await fail(`host-b is behind and was offered nothing: "${behind.line}"`);
await page.click('#cli-update');
await wait(200);
const update = asked.filter((a) => a.type === 'update_cli').pop();
if (!update || update.host !== 'host-b') await fail(`the update went to ${update?.host ?? 'nobody in particular'}`);
await page.click('#host-settings-cancel');
await wait(100);
await openSettingsOf(HOSTS['host-a'].name);
await page
  .waitForFunction(`document.getElementById('cli-status').textContent.includes('2.1.280')`, { timeout: 3000 })
  .catch(() => fail('the other computer kept showing the first one\'s CLI'));
if (await page.evaluate(`!document.getElementById('cli-update').hidden`))
  await fail('a computer already up to date was offered an update anyway');
ok('the CLI row is that computer\'s, and offers only what it needs');
await page.click('#host-settings-cancel'); // the panel covers the header, gear and all
await wait(100);

// 9. the panel does not wait for the slow rows: it opens on what the host knows,
// says what is still being checked, and each row arrives by itself
holdParts = true;
const rows = () =>
  page.evaluate(`(() => ({
    open: !document.getElementById('host-settings').hidden,
    auth: document.getElementById('claude-auth-status').textContent,
    server: document.getElementById('server-mode-status').textContent,
    serverOff: document.getElementById('server-mode').disabled,
    cli: document.getElementById('cli-status').textContent,
  }))()`);
await openSettingsOf(HOSTS['host-a'].name);
await wait(300);
const early = await rows();
if (!early.open) await fail('the panel waited for the slow checks');
for (const row of ['auth', 'server', 'cli']) if (!early[row].includes('checking')) await fail(`the ${row} row says "${early[row]}" before anything is known`);
if (!early.serverOff) await fail('server mode could be pressed before the host said it is safe');
sayPart({ part: 'claudeAuth', value: { loggedIn: false }, profile: 'work' });
sayPart({ part: 'cli', value: { cli: '9.9.9', pkg: '9.9.9', latest: '9.9.9' }, _host: 'host-b' });
await wait(150);
const stray = await rows();
if (stray.auth !== early.auth) await fail(`another account's answer landed here: "${stray.auth}"`);
if (stray.cli !== early.cli) await fail(`another computer's answer landed here: "${stray.cli}"`);
releaseParts();
await wait(150);
const late = await rows();
if (!late.auth.includes('a@b.c') || late.server !== '' || late.serverOff || !late.cli.includes('2.1.280')) await fail(`the rows never filled in: ${JSON.stringify(late)}`);
ok('the panel opens at once, and the slow rows fill in as they are known');
holdParts = false;
await page.click('#host-settings-cancel');
await wait(100);

// 10. an update ends in a restart with the panel open: once the computer is back,
// the panel asks it again instead of saying "restarting" for ever
await openSettingsOf(HOSTS['host-a'].name);
await wait(300);
const stateOf = (id) => ({ type: 'state', _host: id, hostPrompt: HOSTS[id].hostPrompt, projects: [] });
const asks = () => asked.filter((a) => a.type === 'get_settings').length;
const askedBefore = asks();
sayRaw({ type: 'cli_update', _host: 'host-a', state: 'done', text: 'now 2.1.280 — restarting' });
sayRaw({ type: 'server_restarting', _host: 'host-a' });
sayRaw(stateOf('host-a')); // the old host's last words
await wait(700);
sayRaw(stateOf('host-b')); // somebody else's news
await wait(150);
if (asks() !== askedBefore) await fail('the panel asked again before that computer was back');
sayRaw(stateOf('host-a'));
await wait(300);
const back = await rows();
if (asks() !== askedBefore + 1 || !back.open || !back.cli.includes('up to date')) await fail(`after the restart the CLI row still says "${back.cli}"`);
ok('after a restart the open panel asks again, and stops saying "restarting"');
await page.click('#host-settings-cancel');
await wait(100);

// 11. old subagent transcripts: the numbers, a button that asks first, and a daily
// run that is off until switched on
await openSettingsOf(HOSTS['host-b'].name);
await wait(200);
if (await page.evaluate(`!document.getElementById('subagents-block').hidden`)) await fail('a host that knows nothing of the cleanup was offered it');
await page.click('#host-settings-cancel');
await wait(100);
await openSettingsOf(HOSTS['host-a'].name);
await wait(200);
const sub = () =>
  page.evaluate(`(() => ({
    line: document.getElementById('subagents-status').textContent,
    off: document.getElementById('subagents-clean').disabled,
    daily: document.getElementById('set-subagents-daily').checked,
    waits: document.getElementById('subagents-backup').textContent,
    label: document.getElementById('subagents-daily-text').textContent,
  }))()`);
const counting = await sub();
if (!counting.off || counting.daily || !counting.line.includes('counting')) await fail(`before the numbers: ${JSON.stringify(counting)}`);
const space = { total: 7 * 1024 ** 3, files: 4555, freeable: 3.75 * 1024 ** 3, days: 30, running: false, backup: { lastOk: Date.now() - 5 * 86400e3, good: false } };
sayPart({ part: 'subagents', value: space });
await wait(150);
const counted = await sub();
if (counted.off || !counted.line.includes('7.0 GB') || !counted.line.includes('3.8 GB') || !counted.label.includes('30 days')) await fail(`the numbers: ${JSON.stringify(counted)}`);
if (process.env.SHOT) await (await page.$('#host-settings .settings-box')).screenshot({ path: process.env.SHOT });
const cleanups = () => asked.filter((a) => a.type === 'clean_subagents');
let question = '';
page.once('dialog', (d) => ((question = d.message()), d.dismiss()));
await page.click('#subagents-clean');
await wait(150);
if (!question.includes('4555') || !question.includes('no good backup')) await fail(`it asked: "${question}"`);
if (cleanups().length) await fail('"no" was taken for "yes"');
page.once('dialog', (d) => d.accept());
await page.click('#subagents-clean');
await wait(150);
if (cleanups().length !== 1 || cleanups()[0].host !== 'host-a') await fail('the cleanup did not reach that computer once');
if (!(await sub()).off) await fail('it could be pressed again while running');
sayPart({ part: 'subagents', value: { ...space, total: 3.3 * 1024 ** 3, files: 0, freeable: 0, done: { trimmed: 4143, freed: 3.6 * 1024 ** 3, errors: 0 } } });
await wait(150);
const cleaned = await sub();
if (!cleaned.off || !cleaned.line.includes('nothing to clean up') || !cleaned.line.includes('freed 3.6 GB')) await fail(`afterwards: ${JSON.stringify(cleaned)}`);
await page.click('#set-subagents-daily');
if (!(await sub()).waits) await fail('the daily run was switched on without a word about the missing backup');
await page.click('#host-settings-save');
await wait(150);
if (asked.filter((a) => a.type === 'set_settings').pop().body.subagentCleanup !== true) await fail('the switch was not saved');
ok('old subagent transcripts are counted, cut only after a yes, and daily only when switched on');

// 12. the header's gear is the browser's own, and asks no computer anything
const before = asked.length;
await page.click('#settings-btn');
await page.waitForFunction(`!document.getElementById('settings').hidden`, { timeout: 3000 }).catch(() => fail('the device settings did not open'));
const nothingHostly = await page.evaluate(`document.getElementById('host-settings').hidden && !!document.getElementById('wake-label')`);
if (!nothingHostly) await fail('the header gear opened a computer, not the browser');
if (asked.length !== before) await fail(`opening the browser's own settings asked a computer: ${asked.slice(before).map((a) => a.type).join(', ')}`);
ok('the header gear is this browser, and needs no computer to open');

if (problems.length) await fail('page errors were collected');
console.log('SETTINGS OK');
await browser.close();
server.close();
