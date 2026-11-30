// Dictation and draft cards. The app against a fake host and a fake relay route:
// Chrome's fake microphone records, /api/transcribe answers with canned phrases.
// Holds to: double space starts, Enter stops; each recording made outside a text
// field becomes a card of its own, never sent by itself; the box stays free for
// typing; a recording begun with the cursor in the box lands in the box; Esc throws
// a recording away without a word reaching OpenAI; cards survive a reload and a
// cleared cache (the host keeps them); each card edits, moves to the box, sends and
// deletes on its own.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from '../../node_modules/ws/wrapper.mjs';
import puppeteer from '../../node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const WEB = fileURLToPath(new URL('../../src/web/', import.meta.url));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webmanifest': 'application/json' };
const CHAT = 'chat-1';
const PORT = 7783;
const PHRASES = ['Первая фраза про relay.', 'Вторая фраза.', 'Третья.', 'Четвёртая.'];
let transcribed = 0; // POSTs that reached the "relay"

const server = createServer(async (req, res) => {
  if (req.url === '/api/transcribe') {
    if (req.method === 'GET') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    for await (const _ of req);
    const text = PHRASES[transcribed++] ?? 'ещё';
    await new Promise((r) => setTimeout(r, 200));
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text }));
  }
  const path = req.url === '/' ? '/index.html' : req.url.split('?')[0];
  try {
    const data = await readFile(join(WEB, path)); // read first: a missing file must still be able to answer 404
    res.writeHead(200, { 'content-type': MIME[extname(path)] ?? 'text/plain' }).end(data);
  } catch {
    res.writeHead(404).end('nope');
  }
});

let stored = null; // the host's copy of the draft
let sends = [];
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => {
  const say = (o) => ws.send(JSON.stringify(o));
  say({
    type: 'state',
    projects: [{ path: 'C:\\fake\\proj', name: null, chats: [{ id: CHAT, sessionId: 's1', status: 'idle', title: 'чат', model: 'opus', effort: 'high', permissionMode: 'bypassPermissions' }] }],
  });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'history') {
      say({ type: 'history', chatId: CHAT, messages: [] });
      if (stored) say({ type: 'draft', chatId: CHAT, ...stored });
    }
    if (m.type === 'save_draft') stored = m.text.trim() || m.cards?.length ? { text: m.text, at: m.at, cards: m.cards ?? [] } : null;
    if (m.type === 'send') {
      sends.push(m);
      say({
        type: 'chat_message',
        chatId: CHAT,
        msg: { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: m.content }, localId: m.localId, author: 'Nidere' },
      });
    }
  });
});
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const browser = await puppeteer.launch({
  executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  headless: 'new',
  args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 800 });
const problems = [];
page.on('pageerror', (e) => problems.push('pageerror: ' + e.message));
page.on('dialog', (d) => d.accept());
const fail = async (why) => {
  console.error('FAIL:', why);
  for (const p of problems) console.error(' ', p);
  await browser.close();
  server.close();
  process.exit(1);
};
const ok = (n) => console.log('ok:', n);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const q = (js) => page.evaluate(js);
const openChat = async () => {
  await page.waitForFunction(`document.querySelector('.chat-item') !== null`, { timeout: 5000 }).catch(() => fail('no sidebar'));
  await q(`document.querySelector('.chat-item').click()`);
  await wait(300);
};
const cards = () => q(`[...document.querySelectorAll('#feed .draft-card .draft-text')].map((d) => d.textContent)`);
const box = () => q(`document.getElementById('input').value`);
const cardButton = (i, cls) => q(`document.querySelectorAll('#feed .draft-card')[${i}].querySelector('${cls}').click()`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const recording = () => page.waitForFunction(`document.getElementById('mic-btn').classList.contains('recording')`, { timeout: 3000 });
// Enter stops; the recording is handed over only after its last chunk, a moment
// later. Done means the relay was asked and its answer is in.
const stopAndSettle = async () => {
  const from = transcribed;
  await page.keyboard.press('Enter');
  for (let i = 0; i < 50 && transcribed === from; i++) await wait(100);
  if (transcribed === from) await fail('the recording never reached the relay');
  await page.waitForFunction(`!document.getElementById('mic-btn').classList.contains('busy')`, { timeout: 5000 });
  await wait(150);
};
const dictateOutside = async () => {
  await q(`document.activeElement?.blur()`);
  await page.keyboard.press('Space');
  await wait(100);
  await page.keyboard.press('Space');
  await recording().catch(() => fail('double space did not start a recording'));
  await wait(1500);
  await stopAndSettle();
};

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle2' });
await openChat();

// 1. the button wakes up once the relay says dictation is there
await page.waitForFunction(`!document.getElementById('mic-btn').disabled`, { timeout: 3000 }).catch(() => fail('the mic button stayed grey'));
ok('the mic button is live when the relay offers dictation');

// 2. double space → record → Enter: a card, the box untouched and still there, nothing sent
await dictateOutside();
if (!same(await cards(), [PHRASES[0]])) await fail(`cards: ${JSON.stringify(await cards())}`);
if ((await box()) !== '') await fail('the words went into the box');
if (await q(`getComputedStyle(document.getElementById('input')).display === 'none'`)) await fail('the box is hidden while a card is up');
if (sends.length) await fail('dictation sent a message by itself');
ok('double space, Enter: the words land in a card of their own, unsent');

// 3. the next recording is a card of its own
await dictateOutside();
if (!same(await cards(), [PHRASES[0], PHRASES[1]])) await fail(`the second recording did not make its own card: ${JSON.stringify(await cards())}`);
ok('a second recording is a second card');

// 4. Esc throws a recording away — nothing reaches the relay
const before = transcribed;
await q(`document.activeElement?.blur()`);
await page.keyboard.press('Space');
await wait(100);
await page.keyboard.press('Space');
await recording();
if (await q(`document.getElementById('mic-cancel-btn').hidden`)) await fail('no ✕ while recording');
await wait(1200);
await page.keyboard.press('Escape');
await wait(800);
if (transcribed !== before) await fail('a cancelled recording was sent to be transcribed');
if (await q(`document.getElementById('mic-btn').classList.contains('recording')`)) await fail('still recording after Esc');
if (!(await q(`document.getElementById('mic-cancel-btn').hidden`))) await fail('✕ still shown after cancelling');
if ((await cards()).length !== 2) await fail('cancelling touched the cards');
ok('Esc cancels: nothing is transcribed, the cards are untouched');

// 5. the box is free for typing while cards wait, and both are kept
await page.focus('#input');
await page.keyboard.type('привет');
await wait(1300); // the debounce
if ((await box()) !== 'привет') await fail(`typing with cards up gave "${await box()}"`);
if (stored?.text !== 'привет' || stored?.cards?.length !== 2) await fail(`the host keeps ${JSON.stringify(stored)}`);
ok('typing works with cards up, and the host keeps both');

// 6. a reload, and then a cleared cache, both bring the cards and the box back
await page.reload({ waitUntil: 'networkidle2' });
await openChat();
if (!same(await cards(), [PHRASES[0], PHRASES[1]]) || (await box()) !== 'привет') await fail(`a reload gave ${JSON.stringify(await cards())} / "${await box()}"`);
await q(`localStorage.clear()`);
await page.reload({ waitUntil: 'networkidle2' });
await openChat();
await wait(300);
if (!same(await cards(), [PHRASES[0], PHRASES[1]]) || (await box()) !== 'привет') await fail(`from the host alone: ${JSON.stringify(await cards())} / "${await box()}"`);
ok('cards survive a reload and a cleared cache');

// 7. a recording begun with the cursor in the box lands in the box, at the cursor;
//    Enter there stops the recording and does not send the message
await page.waitForFunction(`!document.getElementById('mic-btn').disabled`, { timeout: 3000 });
await page.focus('#input');
await page.keyboard.press('End');
await page.click('#mic-btn');
await recording().catch(() => fail('the button did not start a recording'));
if (!(await q(`document.activeElement === document.getElementById('input')`))) await fail('pressing 🎤 took the cursor out of the box');
await wait(1500);
await stopAndSettle();
if ((await box()) !== `привет ${PHRASES[2]}`) await fail(`the box says "${await box()}"`);
if ((await cards()).length !== 2) await fail('a recording into the box made a card');
if (sends.length) await fail('Enter during a recording sent the message');
ok('with the cursor in the box, the words go there; Enter only stops');

// 8. editing a card in place, and a recording into it lands at its cursor
await cardButton(0, '.draft-editbtn');
if (await q(`document.querySelector('#feed .draft-card .draft-edit').hidden`)) await fail('✎ did not open the editor');
await page.focus('#feed .draft-card .draft-edit');
await page.keyboard.press('End');
await page.keyboard.type(' Дописал руками.');
if (await q(`document.getElementById('mic-btn').classList.contains('recording')`)) await fail('typing spaces in the card started a recording');
await page.click('#mic-btn');
await recording();
await wait(1500);
await stopAndSettle();
await cardButton(0, '.draft-done');
const edited = `${PHRASES[0]} Дописал руками. ${PHRASES[3]}`;
if (!same(await cards(), [edited, PHRASES[1]])) await fail(`after editing: ${JSON.stringify(await cards())}`);
ok('✎ edits a card in place, and dictation goes to its cursor');

// 9. ⤓ moves a card into the box, after what is there
await cardButton(1, '.draft-tobox');
if ((await box()) !== `привет ${PHRASES[2]}\n\n${PHRASES[1]}`) await fail(`⤓ gave the box "${await box()}"`);
if (!same(await cards(), [edited])) await fail(`⤓ left the cards ${JSON.stringify(await cards())}`);
ok('⤓ moves a card into the box');

// 10. ➤ on a card sends that card alone; the box stays as it was
await cardButton(0, '.draft-send');
await wait(300);
if (sends.length !== 1 || sends[0].content !== edited) await fail(`the send carried ${JSON.stringify(sends.map((s) => s.content))}`);
if ((await cards()).length) await fail('the card stayed after sending');
if ((await box()) !== `привет ${PHRASES[2]}\n\n${PHRASES[1]}`) await fail('sending a card touched the box');
ok('➤ on a card sends that card alone');

// 11. ✕ deletes a card, and the box keeps its full height throughout
await dictateOutside();
if ((await cards()).length !== 1) await fail('no card to delete');
await cardButton(0, '.draft-del');
await wait(200);
if ((await cards()).length) await fail('✕ did not delete the card');
const boxHeight = await q(`document.getElementById('input').getBoundingClientRect().height`);
if (boxHeight < 30) await fail(`the box is ${boxHeight}px tall`);
ok('✕ deletes a card; the box is whole');

if (problems.length) await fail('errors on the page');
console.log('all dictation checks passed');
await browser.close();
server.close();
