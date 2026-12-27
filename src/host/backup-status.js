/**
 * How the backups are doing, from the log scripts/backup.ps1 keeps: one line per
 * run, `2026-12-26 04:34:07Z ok …` or `… FAILED …`.
 */
import { readFile } from 'node:fs/promises';

const FRESH_MS = 2 * 86_400_000;

/** {lastOk: ms or null, good}: good means the last run worked and was recent. */
export function readBackupLog(text, now = Date.now()) {
  let lastOk = null;
  let lastRunOk = false;
  for (const line of text.split('\n')) {
    const m = /^\uFEFF?(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\dZ) (ok|FAILED)\b/.exec(line);
    if (!m) continue;
    lastRunOk = m[3] === 'ok';
    if (lastRunOk) lastOk = Date.parse(`${m[1]}T${m[2]}`);
  }
  return { lastOk, good: lastRunOk && now - lastOk < FRESH_MS };
}

export async function backupStatus(file) {
  try {
    return readBackupLog(await readFile(file, 'utf-8'));
  } catch {
    return { lastOk: null, good: false }; // no log: nothing was ever backed up from here
  }
}
