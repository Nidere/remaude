// The host's tunnel to the relay, against a relay that stops answering: the
// case of a home connection that drops without a word. Offline and free — it
// runs a tiny relay stand-in on a random local port.
import { WebSocketServer } from 'ws';
import { RelayLink } from '../src/host/relay-link.js';

let failed = 0;
const check = (got, want, what) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${ok ? '' : `\n     got ${JSON.stringify(got)}\n    want ${JSON.stringify(want)}`}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// autoPong off: the stand-in takes pings and says nothing back, like a relay on
// the far side of a dead link (the real one answers every ping by itself).
const quiet = new WebSocketServer({ port: 0, autoPong: false });
const talking = new WebSocketServer({ port: 0 });
await Promise.all([quiet, talking].map((s) => new Promise((r) => s.once('listening', r))));
const url = (s) => `http://127.0.0.1:${s.address().port}`;

// ---- a relay that answers keeps the tunnel ----
{
  const statuses = [];
  const link = new RelayLink(url(talking), 't', { heartbeatMs: 40, retryMs: 20 });
  link.on('status', (up) => statuses.push(up));
  await sleep(300);
  check(statuses, [true], 'with pongs coming back the tunnel stays up through many pings');
  check(link.connected, true, 'and says so');
  link.stop();
}

// ---- a relay that went quiet is dropped, and dialled again ----
{
  const statuses = [];
  let downs = 0;
  let opens = 0;
  quiet.on('connection', () => opens++);
  const link = new RelayLink(url(quiet), 't', { heartbeatMs: 40, retryMs: 20 });
  link.on('status', (up) => statuses.push(up));
  link.on('down', () => downs++);
  await sleep(400);
  check(statuses.slice(0, 3), [true, false, true], 'no pong: the tunnel is torn down and dialled again');
  check(downs >= 1, true, "every tunnelled client was invalidated on the way ('down')");
  check(opens >= 2, true, 'the stand-in saw more than one connection');
  link.stop();
  await sleep(100);
  const after = opens;
  await sleep(150);
  check(opens, after, 'a stopped link does not dial any more');
}

quiet.close();
talking.close();
console.log(failed ? `\n${failed} failed` : '\nall good');
process.exit(failed ? 1 : 0);
