// A reopened chat's history stays on disk until something needs it. The rules
// that matter: starting the host reads nothing, the read happens exactly once,
// and a message that arrives before the read still lands after the past.
import { ChatHistories } from '../src/host/chat-histories.js';

let failed = 0;
const eq = (got, want, name) => {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a !== b) {
    console.error(`FAIL ${name}: got ${a}, want ${b}`);
    failed++;
  }
};

let reads = 0;
const loaded = [];
const h = new ChatHistories({ onLoad: (id, messages) => loaded.push([id, messages.length]) });
const fromDisk = () => {
  reads++;
  return [{ uuid: 'a' }, { uuid: 'b' }];
};

// reopening a chat reads nothing
h.defer('c', fromDisk);
eq(reads, 0, 'deferring does not read');
eq(h.peek('c'), undefined, 'peek does not read either');
eq(reads, 0, 'still nothing read after peek');

// the first reader pays for it, once
eq(h.get('c'), [{ uuid: 'a' }, { uuid: 'b' }], 'get reads the history');
eq(h.get('c').length, 2, 'and hands back the same thing again');
eq(reads, 1, 'one read, however many times it is asked for');
eq(loaded, [['c', 2]], 'onLoad is told once');
eq(h.peek('c').length, 2, 'peek sees it once it is in memory');

// a message arriving for a chat still asleep goes after its past, not before it
h.defer('d', fromDisk);
h.push('d', { uuid: 'new' });
eq(
  h.get('d').map((m) => m.uuid),
  ['a', 'b', 'new'],
  'a push reads the past first',
);
eq(reads, 2, 'and that was the only read for it');

// a chat that never had a transcript
eq(h.get('fresh'), undefined, 'no history at all is undefined, as the Map it replaced');
h.push('fresh', { uuid: 'x' });
eq(h.get('fresh'), [{ uuid: 'x' }], 'a push starts one');

// closing forgets both the loaded and the unread
h.defer('e', fromDisk);
h.delete('e');
h.delete('c');
eq(h.get('e'), undefined, 'a deleted unread history is never read');
eq(h.get('c'), undefined, 'a deleted loaded one is gone');
eq(reads, 2, 'deleting read nothing');

// a transcript that cannot be read leaves an empty history and a live host
const err = console.error;
console.error = () => {};
h.defer('bad', () => {
  throw new Error('EBUSY');
});
eq(h.get('bad'), [], 'a failed read is an empty history');
console.error = err;

// deferring again replaces what was in memory (the chat moved to another session)
h.defer('c2', () => [{ uuid: 'old' }]);
h.get('c2');
h.defer('c2', () => [{ uuid: 'other' }]);
eq(h.peek('c2'), undefined, 'a new deferral drops the old messages');
eq(h.get('c2'), [{ uuid: 'other' }], 'and reads the new ones');

if (failed) process.exit(1);
console.log('ok');
