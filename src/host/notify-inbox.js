// A folder that turns files into push notifications to the owner's devices.
//
// Something on this machine that is not a chat — a watcher, a scheduled job — has things the
// owner should hear about, and the only road to their phone is the relay link this host keeps.
// Opening a port for it would be one more door; a folder in the owner's own profile is not:
// only their Windows account can write there. A program drops `<anything>.json` with
// { title, body, tag? } into ~/.remaude/notify/, the host sends it the same way it sends
// "waiting for permission", and deletes the file.
//
// The relay can be down, and a push sent then is simply lost (the link drops it without a
// word). So files wait in the folder until the link is up; one that waited a day is stale and
// goes without being sent. A file that is not a notification is set aside as `.bad`, not
// retried forever. Names not ending in `.json` are a writer mid-rename and are left alone.

import { readdirSync, readFileSync, unlinkSync, renameSync, statSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const STALE_MS = 24 * 3600e3;

export function toPayload(text) {
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const title = typeof j.title === 'string' ? j.title.replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  const body = typeof j.body === 'string' ? j.body.replace(/\s+/g, ' ').trim().slice(0, 240) : '';
  if (!title || !body) return null;
  const p = { title, body };
  // A tag lets a newer notification replace an older one about the same thing on the device.
  if (typeof j.tag === 'string' && /^[\w.:-]{1,64}$/.test(j.tag)) p.tag = `notify-${j.tag}`;
  return p;
}

export function startNotifyInbox({ dir, canSend, send, intervalMs = 5000, now = () => Date.now(), log = console }) {
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    log.error(`notify inbox: cannot create ${dir}: ${e.message}`);
  }

  function tick() {
    if (!canSend()) return 0;
    let names;
    try {
      names = readdirSync(dir).filter((n) => n.endsWith('.json')).sort();
    } catch {
      return 0;
    }
    let sent = 0;
    for (const name of names) {
      const file = join(dir, name);
      let text, mtime;
      try {
        mtime = statSync(file).mtimeMs;
        text = readFileSync(file, 'utf8');
      } catch {
        continue; // renamed over or locked this instant — the next tick takes it
      }
      const p = toPayload(text);
      try {
        if (!p) {
          renameSync(file, `${file}.bad`);
          log.error(`notify inbox: ${name} is not { title, body } — set aside as .bad`);
          continue;
        }
        if (now() - mtime > STALE_MS) {
          unlinkSync(file);
          log.log(`notify inbox: ${name} waited over a day — dropped unsent`);
          continue;
        }
        send(p);
        unlinkSync(file);
        sent++;
      } catch (e) {
        log.error(`notify inbox: ${name}: ${e.message}`);
      }
    }
    return sent;
  }

  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
