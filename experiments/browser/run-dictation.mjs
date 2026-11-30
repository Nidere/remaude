// Dictation and the draft card. The app against a fake host and a fake relay
// route: Chrome's fake microphone records, /api/transcribe answers with canned
// phrases. Holds to: double space starts, Enter stops and the text lands in a card
// (not in the box, and never sent), a series continues the same card, Esc throws a
// recording away without a word reaching OpenAI, the card survives a reload and a
// cleared cache (the host keeps it as a card), editing works, ➤ sends it.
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
const PHRASES = ['Первая фраза про relay.', 'Вторая фраза.', 'Третья.'];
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
    if (m.type === 'save_draft') stored = m.text.trim() ? { text: m.text, at: m.at, card: Boolean(m.card) } : null;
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
const cardText = () => q(`document.querySelector('#feed .draft-card .draft-text')?.textContent ?? null`);
const doubleSpace = async () => {
  await q(`document.activeElement?.blur()`);
  await page.keyboard.press('Space');
  await wait(100);
  await page.keyboard.press('Space');
};
const recordSeries = async () => {
  await doubleSpace();
  await page.waitForFunction(`document.getElementById('mic-btn').classList.contains('recording')`, { timeout: 3000 }).catch(() => fail('double space did not start a recording'));
  await wait(1500);
  await page.keyboard.press('Enter');
  await settled();
};
// the recording is handed over only after its last chunk, a moment after it stops:
// done means the relay was asked and the answer is in
const settled = async (from = transcribed) => {
  for (let i = 0; i < 50 && transcribed === from; i++) await wait(100);
  if (transcribed === from) await fail('the recording never reached the relay');
  await page.waitForFunction(`!document.getElementById('mic-btn').classList.contains('busy')`, { timeout: 5000 });
  await wait(100);
};

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle2' });
await openChat();

// 1. the button wakes up once the relay says dictation is there
await page.waitForFunction(`!document.getElementById('mic-btn').disabled`, { timeout: 3000 }).catch(() => fail('the mic button stayed grey'));
ok('the mic button is live when the relay offers dictation');

// 2. double space → record → Enter: the text is in a card, the box is hidden, nothing sent
await recordSeries();
if ((await cardText()) !== PHRASES[0]) await fail(`the card says "${await cardText()}"`);
if (!(await q(`document.getElementById('composer').classList.contains('card-mode')`))) await fail('the composer is not in card mode');
if (await q(`getComputedStyle(document.getElementById('input')).display !== 'none'`)) await fail('the small box is still shown beside the card');
if (sends.length) await fail('dictation sent a message by itself');
ok('double space, Enter: the words land in a draft card, unsent');

await wait(1200);
if (!stored?.card || stored.text !== PHRASES[0]) await fail(`the host was not told it is a card: ${JSON.stringify(stored)}`);
ok('the host keeps the draft, marked as a card');

// 3. the next recording continues the same card
await recordSeries();
if ((await cardText()) !== `${PHRASES[0]} ${PHRASES[1]}`) await fail(`the series did not continue: "${await cardText()}"`);
ok('a second recording continues the card');

// 4. Esc throws a recording away — nothing reaches the relay
const before = transcribed;
await doubleSpace();
await page.waitForFunction(`document.getElementById('mic-btn').classList.contains('recording')`, { timeout: 3000 });
if (await q(`document.getElementById('mic-cancel-btn').hidden`)) await fail('no ✕ while recording');
await wait(1200);
await page.keyboard.press('Escape');
await wait(800);
if (transcribed !== before) await fail('a cancelled recording was sent to be transcribed');
if (await q(`document.getElementById('mic-btn').classList.contains('recording')`)) await fail('still recording after Esc');
if (!(await q(`document.getElementById('mic-cancel-btn').hidden`))) await fail('✕ still shown after cancelling');
ok('Esc cancels: nothing is transcribed, the card is untouched');

// 5. a reload, and then a cleared cache, both bring the card back
await page.reload({ waitUntil: 'networkidle2' });
await openChat();
if ((await cardText()) !== `${PHRASES[0]} ${PHRASES[1]}`) await fail(`a reload lost the card: "${await cardText()}"`);
await q(`localStorage.clear()`);
await page.reload({ waitUntil: 'networkidle2' });
await openChat();
await wait(300);
if ((await cardText()) !== `${PHRASES[0]} ${PHRASES[1]}`) await fail(`the host's copy did not come back as a card: "${await cardText()}"`);
ok('the card survives a reload and a cleared cache');

// 6. editing in place
await q(`document.querySelector('.draft-editbtn').click()`);
if (await q(`document.querySelector('.draft-edit').hidden`)) await fail('✎ did not open the editor');
await page.focus('.draft-edit');
await page.keyboard.press('End');
await page.keyboard.type(' Дописал руками.');
// a space inside the editor is a space, not a recording
if (await q(`document.getElementById('mic-btn').classList.contains('recording')`)) await fail('typing spaces in the card started a recording');
await q(`document.querySelector('.draft-done').click()`);
const edited = `${PHRASES[0]} ${PHRASES[1]} Дописал руками.`;
if ((await cardText()) !== edited) await fail(`the edit did not stick: "${await cardText()}"`);
if ((await q(`document.getElementById('input').value`)) !== edited) await fail('the edit did not reach the composer text');
ok('✎ edits the card in place');

// 7. ➤ in the card sends it, and the card is gone
await q(`document.querySelector('.draft-send').click()`);
await wait(300);
if (sends.length !== 1 || sends[0].content !== edited) await fail(`the send carried ${JSON.stringify(sends.map((s) => s.content))}`);
if (await cardText()) await fail('the card stayed after sending');
if (await q(`document.getElementById('composer').classList.contains('card-mode')`)) await fail('the composer stayed in card mode');
ok('➤ sends the card and the composer is back');

// 8. typing in the box as before never makes a card; Enter while recording does not send it
await page.focus('#input');
await page.keyboard.type('обычное сообщение');
if (await cardText()) await fail('typing made a card');
await q(`document.getElementById('mic-btn').click()`);
await page.waitForFunction(`document.getElementById('mic-btn').classList.contains('recording')`, { timeout: 3000 });
await wait(1500);
await page.focus('#input');
await page.keyboard.press('Enter');
await settled();
if (sends.length !== 1) await fail('Enter during a recording sent the message');
if ((await cardText()) !== `обычное сообщение ${PHRASES[2]}`) await fail(`typed text and dictation did not meet in the card: "${await cardText()}"`);
ok('typing stays in the box; Enter during a recording only stops it');

if (problems.length) await fail('errors on the page');
console.log('all dictation checks passed');
await browser.close();
server.close();
