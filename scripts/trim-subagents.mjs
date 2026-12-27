// What trimming old subagent transcripts would free. Changes nothing without --write.
//   node scripts/trim-subagents.mjs [--days 30] [--root <projects folder>] [--write]
import { parseArgs } from 'node:util';
import { trimSubagents } from '../src/host/trim-subagents.js';

const { values: v } = parseArgs({
  options: { days: { type: 'string', default: '30' }, root: { type: 'string' }, write: { type: 'boolean', default: false } },
});
const r = await trimSubagents({ days: Number(v.days), root: v.root, write: v.write, parallel: 4 });
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
console.log(`${v.write ? 'trimmed' : 'dry run, would trim'}: ${r.trimmed} of ${r.files} files, ${mb(r.before)} -> ${mb(r.after)}`);
console.log('left alone:', r.skipped);
if (r.errors.length) console.log(`errors: ${r.errors.length}\n${r.errors.slice(0, 10).join('\n')}`);
