// Whether the backup log says "safe to cut": only a recent run that worked does.
import { readBackupLog } from '../src/host/backup-status.js';

let failed = 0;
const now = Date.parse('2026-12-27T05:00:00Z');
const check = (log, want, name) => {
  const { good, lastOk } = readBackupLog(log, now);
  const got = JSON.stringify([good, lastOk && new Date(lastOk).toISOString().slice(0, 10)]);
  if (got !== JSON.stringify(want)) {
    console.error(`FAIL ${name}: got ${got}`);
    failed++;
  }
};
check('2026-12-25 04:30:00Z ok 1s 1MB\r\n2026-12-26 04:34:07Z ok 229s 10877MB\r\n', [true, '2026-12-26'], 'yesterday');
check('2026-12-20 04:30:00Z ok 1s 1MB\n', [false, '2026-12-20'], 'a week ago');
check('2026-12-26 04:30:00Z ok 1s 1MB\n2026-12-27 04:30:00Z FAILED transcripts\n', [false, '2026-12-26'], 'the last one failed');
check('2026-12-26 04:30:00Z FAILED x\n2026-12-27 04:30:00Z ok 1s 1MB\n', [true, '2026-12-27'], 'recovered');
check('', [false, null], 'never');
console.log(failed ? `${failed} failed` : 'ok');
process.exit(failed ? 1 : 0);
