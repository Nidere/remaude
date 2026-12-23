// A busy chat runs a dozen builds and waits beside its agents, and a line for each
// buried the agents. Commands fold into one line; agents and workflows never do.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from '../../node_modules/ws/wrapper.mjs';
import puppeteer from '../../node_modules/puppeteer-core/lib/puppeteer/puppeteer-core.js';

const WEB = fileURLToPath(new URL('../../src/web/', import.meta.url));
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.webmanifest': 'application/json' };
const PORT = 7781;
const server = createServer(async (req, res) => {
  const path = req.url === '/' ? '/index.html' : req.url.split('?')[0];
  try {
    const data = await readFile(join(WEB, path));
    res.writeHead(200, { 'content-type': MIME[extname(path)] ?? 'text/plain' }).end(data);
  } catch {
    res.writeHead(404).end('nope');
  }
});

const agent = (n) => ({ id: `a${n}`, type: 'local_agent', description: `agent ${n}` });
const bash = (n) => ({ id: `b${n}`, type: 'local_bash', description: `command ${n}` });
const flow = { id: 'w1', type: 'local_workflow', description: 'flow' };
const chat = (id, background) => ({ id, sessionId: `s-${id}`, status: 'thinking', title: id, model: 'opus', effort: 'high', permissionMode: 'default', background });
let say = () => {};
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', (ws) => {
  say = (o) => ws.send(JSON.stringify(o));
  say({ type: 'state', projects: [{ path: 'C:\\p', name: null, chats: [chat('busy', [agent(1), bash(1), flow, bash(2), agent(2), bash(3)]), chat('calm', [bash(9)])] }] });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    if (m.type === 'history') say({ type: 'history', chatId: m.chatId, messages: [] });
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
// what is really on the screen: a row hidden in the dom but displayed by css counts
const seen = () => page.evaluate(`[...document.querySelectorAll('.agent-item')].filter((r) => r.offsetHeight > 0).map((r) => r.querySelector('.agent-label').textContent)`);
const expect = async (want, name) => {
  const got = await seen();
  if (JSON.stringify(got) !== JSON.stringify(want)) await fail(`${name}: on screen ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`);
  ok(name);
};

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle2' });
await page.waitForFunction(`document.querySelectorAll('.chat-item').length === 2`, { timeout: 5000 }).catch(() => fail('the chats never showed up'));
const top = ['◆ agent 1', '⚙ flow', '◆ agent 2'];
await expect([...top, '▸ 3 commands', '▸ command 9'], 'commands fold, agents and workflows do not, and one command alone stays as it is');

await page.click('.commands-fold');
await expect([...top, '▾ 3 commands', '▸ command 1', '▸ command 2', '▸ command 3', '▸ command 9'], 'a click opens the list');

say({ type: 'background', chatId: 'busy', tasks: [agent(1), bash(1), bash(2), bash(3), bash(4)] });
await wait(300);
await expect(['◆ agent 1', '▾ 4 commands', '▸ command 1', '▸ command 2', '▸ command 3', '▸ command 4', '▸ command 9'], 'it stays open when the tasks change');

await page.focus('.commands-fold');
await page.keyboard.press('Enter');
await expect(['◆ agent 1', '▸ 4 commands', '▸ command 9'], 'and closes again, from the keyboard too');
if (process.argv[2]) await page.screenshot({ path: process.argv[2], clip: { x: 0, y: 0, width: 420, height: 320 } });

if (problems.length) await fail('page errors were collected');
console.log('BACKGROUND OK');
await browser.close();
server.close();
