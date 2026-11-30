// Dictation and the dictated draft. The app against a fake host and a fake relay
// route: Chrome's fake microphone records, /api/transcribe answers with canned
// phrases. Holds to: double space starts, Enter stops; a recording made outside a
// text field shows up at once as a "recognising…" piece of one draft block and fills
// in when the words come; a failed piece can be retried without speaking again; the
// box stays free for typing, and a recording begun in it lands in it; Esc throws a
// recording away; the pieces survive a reload and a cleared cache; each piece edits
// and deletes on its own; the block is sent as one message, moved into the box, or
// cleared, as a whole.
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
const PHRASES = ['Первая фраза про relay.', 'Вторая фраза.', 'Третья.', 'Четвёртая.', 'Пятая.', 'Шестая.', 'Седьмая.'];
let transcribed = 0; // POSTs answered with words
let asked = 0; // POSTs that reached the "relay" at all
let answerDelay = 200;
let failNext = false;

const server = createServer(async (req, res) => {
  if (req.url === '/api/transcribe') {
    if (req.method === 'GET') return res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    for await (const _ of req);
    asked++;
    await new Promise((r) => setTimeout(r, answerDelay));
    if (failNext) {
      failNext = false;
      return res.writeHead(502, { 'content-type': 'application/json' }).end('{"error":"OpenAI 500: boom"}');
    }
    const text = PHRASES[transcribed++] ?? 'ещё';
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
const pieces = () => q(`[...document.querySelectorAll('#feed .draft-piece .piece-text')].map((d) => d.textContent)`);
const blocks = () => q(`document.querySelectorAll('#feed .draft-block').length`);
const box = () => q(`document.getElementById('input').value`);
const pieceButton = (i, cls) => q(`document.querySelectorAll('#feed .draft-piece')[${i}].querySelector('${cls}').click()`);
const blockButton = (cls) => q(`document.querySelector('#feed .draft-block ${cls}').click()`);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const recording = () => page.waitForFunction(`document.getElementById('mic-btn').classList.contains('recording')`, { timeout: 3000 });
const startOutside = async () => {
  await q(`document.activeElement?.blur()`);
  await page.keyboard.press('Space');
  await wait(100);
  await page.keyboard.press('Space');
  await recording().catch(() => fail('double space did not start a recording'));
};
// Enter stops; the recording is handed over a moment later, after its last chunk
const stop = async () => {
  const from = asked;
  await page.keyboard.press('Enter');
  for (let i = 0; i < 50 && asked === from; i++) await wait(100);
  if (asked === from) await fail('the recording never reached the relay');
};
const settled = async () => {
  await page.waitForFunction(`!document.getElementById('mic-btn').classList.contains('busy')`, { timeout: 5000 });
  await wait(150);
};
const dictateOutside = async () => {
  await startOutside();
  await wait(1500);
  await stop();
  await settled();
};

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle2' });
await openChat();

// 1. the button wakes up once the relay says dictation is there
await page.waitForFunction(`!document.getElementById('mic-btn').disabled`, { timeout: 3000 }).catch(() => fail('the mic button stayed grey'));
ok('the mic button is live when the relay offers dictation');

// 2. double space → record → Enter: a "recognising…" piece at once, then its words;
//    the box untouched and there, nothing sent
answerDelay = 1200;
await startOutside();
await wait(1500);
await stop();
const early = await pieces();
if (early.length !== 1 || !early[0].includes('recognising')) await fail(`no placeholder while recognising: ${JSON.stringify(early)}`);
await settled();
answerDelay = 200;
if (!same(await pieces(), [PHRASES[0]])) await fail(`pieces: ${JSON.stringify(await pieces())}`);
if ((await box()) !== '') await fail('the words went into the box');
if (sends.length) await fail('dictation sent a message by itself');
ok('Enter shows a "recognising…" piece at once, and it fills in');

// 3. the next recording is the next piece of the same block
await dictateOutside();
if ((await blocks()) !== 1 || !same(await pieces(), [PHRASES[0], PHRASES[1]])) await fail(`after a second recording: ${await blocks()} block(s), ${JSON.stringify(await pieces())}`);
ok('a second recording is a second piece of the same block');

// 4. a recording can start while the last one is still being recognised, and the order holds
answerDelay = 4000;
await startOutside();
await wait(1300);
await stop();
answerDelay = 100;
await startOutside(); // the first is still out
await wait(1300);
await stop();
await settled();
await page.waitForFunction(`!document.querySelector('#feed .draft-piece.pending')`, { timeout: 8000 });
answerDelay = 200;
const four = await pieces();
// the slow one was asked first and gets its words second: its place is kept all the same
if (four.length !== 4 || four[2] !== PHRASES[3] || four[3] !== PHRASES[2]) await fail(`overlapping recordings: ${JSON.stringify(four)}`);
ok('recording the next piece while the last is recognised keeps the order');
await pieceButton(3, '.piece-del');
await pieceButton(2, '.piece-del');

// 5. Esc throws a recording away — nothing reaches the relay
const before = asked;
await startOutside();
if (await q(`document.getElementById('mic-cancel-btn').hidden`)) await fail('no ✕ while recording');
await wait(1200);
await page.keyboard.press('Escape');
await wait(800);
if (asked !== before) await fail('a cancelled recording was sent to be transcribed');
if (await q(`document.getElementById('mic-btn').classList.contains('recording')`)) await fail('still recording after Esc');
if (!(await q(`document.getElementById('mic-cancel-btn').hidden`))) await fail('✕ still shown after cancelling');
if ((await pieces()).length !== 2) await fail('cancelling touched the pieces');
ok('Esc cancels: nothing is transcribed, the pieces are untouched');

// 6. a failed recognition stays as a piece and ↻ retries it without speaking again
failNext = true;
await dictateOutside();
const failed = await pieces();
if (failed.length !== 3 || !failed[2].includes('boom')) await fail(`a failure did not stay as a piece: ${JSON.stringify(failed)}`);
if (await q(`document.querySelector('#feed .draft-block .draft-send').disabled`)) await fail('a failed piece holds the block back');
await pieceButton(2, '.piece-retry');
await page.waitForFunction(`!document.querySelector('#feed .draft-piece.failed') && !document.querySelector('#feed .draft-piece.pending')`, { timeout: 5000 }).catch(() => fail('↻ did not recognise it again'));
const retried = await pieces();
if (retried.length !== 3 || retried[2] !== PHRASES[transcribed - 1]) await fail(`after ↻: ${JSON.stringify(retried)}`);
await pieceButton(2, '.piece-del');
ok('a failed piece says why, and ↻ recognises the same recording again');

// 7. the box is free for typing while the block waits, and both are kept
await page.focus('#input');
await page.keyboard.type('привет');
await wait(1300); // the debounce
if ((await box()) !== 'привет') await fail(`typing with the block up gave "${await box()}"`);
if (stored?.text !== 'привет' || stored?.cards?.length !== 2) await fail(`the host keeps ${JSON.stringify(stored)}`);
ok('typing works with the block up, and the host keeps both');

// 8. a reload, and then a cleared cache, both bring the pieces and the box back
await page.reload({ waitUntil: 'networkidle2' });
await openChat();
if (!same(await pieces(), [PHRASES[0], PHRASES[1]]) || (await box()) !== 'привет') await fail(`a reload gave ${JSON.stringify(await pieces())} / "${await box()}"`);
await q(`localStorage.clear()`);
await page.reload({ waitUntil: 'networkidle2' });
await openChat();
await wait(300);
if (!same(await pieces(), [PHRASES[0], PHRASES[1]]) || (await box()) !== 'привет') await fail(`from the host alone: ${JSON.stringify(await pieces())} / "${await box()}"`);
ok('the pieces survive a reload and a cleared cache');

// 9. a recording begun with the cursor in the box lands in the box, at the cursor;
//    Enter there stops the recording and does not send the message
await page.waitForFunction(`!document.getElementById('mic-btn').disabled`, { timeout: 3000 });
await page.focus('#input');
await page.keyboard.press('End');
await page.click('#mic-btn');
await recording().catch(() => fail('the button did not start a recording'));
if (!(await q(`document.activeElement === document.getElementById('input')`))) await fail('pressing 🎤 took the cursor out of the box');
await wait(1500);
await stop();
await settled();
const intoBox = PHRASES[transcribed - 1];
if ((await box()) !== `привет ${intoBox}`) await fail(`the box says "${await box()}"`);
if ((await pieces()).length !== 2) await fail('a recording into the box made a piece');
if (sends.length) await fail('Enter during a recording sent the message');
ok('with the cursor in the box, the words go there; Enter only stops');

// 10. a piece edits in place, and a recording into it lands at its cursor
await pieceButton(0, '.piece-edit');
if (await q(`document.querySelector('#feed .draft-piece .draft-edit').hidden`)) await fail('✎ did not open the editor');
await page.focus('#feed .draft-piece .draft-edit');
await page.keyboard.press('End');
await page.keyboard.type(' Дописал руками.');
if (await q(`document.getElementById('mic-btn').classList.contains('recording')`)) await fail('typing spaces in a piece started a recording');
await page.click('#mic-btn');
await recording();
await wait(1500);
await stop();
await settled();
await pieceButton(0, '.piece-done');
const edited = `${PHRASES[0]} Дописал руками. ${PHRASES[transcribed - 1]}`;
if (!same(await pieces(), [edited, PHRASES[1]])) await fail(`after editing: ${JSON.stringify(await pieces())}`);
ok('✎ edits a piece in place, and dictation goes to its cursor');

// 11. ➤ sends the whole block as one message, pieces as paragraphs; the box stays
await blockButton('.draft-send');
await wait(300);
if (sends.length !== 1 || sends[0].content !== `🎤 ${edited}\n\n${PHRASES[1]}`) await fail(`the send carried ${JSON.stringify(sends.map((s) => s.content))}`);
if (await blocks()) await fail('the block stayed after sending');
if ((await box()) !== `привет ${intoBox}`) await fail('sending the block touched the box');
ok('➤ sends the whole block as one 🎤 message, and leaves the box alone');

// 12. ⤓ moves the whole block into the box, after what is there
await dictateOutside();
await dictateOutside();
const two = await pieces();
await blockButton('.draft-tobox');
if ((await box()) !== `привет ${intoBox}\n\n${two[0]}\n\n${two[1]}`) await fail(`⤓ gave the box "${await box()}"`);
if (await blocks()) await fail('⤓ left the block');
ok('⤓ moves the whole block into the box');

// 13. ✕ on a piece deletes that piece; Clear deletes the block; the box is whole
await dictateOutside();
await dictateOutside();
await pieceButton(0, '.piece-del');
if ((await pieces()).length !== 1) await fail('✕ on a piece did not delete just that piece');
await blockButton('.draft-clear');
await wait(200);
if (await blocks()) await fail('Clear did not delete the block');
const boxHeight = await q(`document.getElementById('input').getBoundingClientRect().height`);
if (boxHeight < 30) await fail(`the box is ${boxHeight}px tall`);
ok('✕ deletes one piece, Clear the whole block; the box is whole');

// 14. from the box: typed only — no mark; with something dictated into it — 🎤
await page.focus('#input');
await page.keyboard.down('Control');
await page.keyboard.press('KeyA');
await page.keyboard.up('Control');
await page.keyboard.press('Backspace'); // emptied by hand: what was dictated into it is gone
await page.keyboard.type('набрано руками');
await q(`document.getElementById('send-btn').click()`);
await wait(300);
if (sends.at(-1).content !== 'набрано руками') await fail(`a typed message went as "${sends.at(-1).content}"`);
await page.focus('#input');
await page.click('#mic-btn');
await recording();
await wait(1500);
await stop();
await settled();
const said = await box();
await q(`document.getElementById('send-btn').click()`);
await wait(300);
if (sends.at(-1).content !== `🎤 ${said.trim()}`) await fail(`a dictated box went as "${sends.at(-1).content}"`);
ok('a typed message goes unmarked, one dictated into the box goes with 🎤');

// 15. opening a chat leaves the cursor outside the box, so double space works at once
await page.reload({ waitUntil: 'networkidle2' });
await openChat();
if (await q(`document.activeElement === document.getElementById('input')`)) await fail('opening the chat put the cursor in the box');
ok('opening a chat does not put the cursor in the box');

// 16. double Enter outside text fields sends the dictated draft; one Enter does nothing
await page.waitForFunction(`!document.getElementById('mic-btn').disabled`, { timeout: 3000 });
await dictateOutside();
const sentBefore = sends.length;
const block = await pieces();
await q(`document.activeElement?.blur()`);
await page.keyboard.press('Enter');
await wait(600);
if (sends.length !== sentBefore) await fail('a single Enter sent the draft');
await page.keyboard.press('Enter');
await wait(100);
await page.keyboard.press('Enter');
await wait(300);
if (sends.length !== sentBefore + 1 || sends.at(-1).content !== `🎤 ${block[0]}`) await fail(`double Enter sent ${JSON.stringify(sends.slice(sentBefore).map((s) => s.content))}`);
if (await blocks()) await fail('the block stayed after double Enter');
ok('double Enter outside the box sends the dictated draft; a single one does not');

if (problems.length) await fail('errors on the page');
console.log('all dictation checks passed');
await browser.close();
server.close();
