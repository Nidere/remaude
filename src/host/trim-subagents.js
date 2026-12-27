/**
 * Old subagent transcripts, cut down to the task and the final answer.
 *
 * They are nearly all of what a long session weighs, and nobody opens them after
 * a month. The file stays under its own name, still a valid two-entry transcript,
 * so whatever refers to it keeps finding it. Only `agent-*.jsonl` under a
 * session's `subagents` folder is ever touched: not the session's own transcript,
 * not `.meta.json`, not tool results.
 */
import { readdir, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const DAY = 86_400_000;
const PROJECTS = join(homedir(), '.claude', 'projects');
// opens the first line of a file already done
const MARK = '{"remaudeTrimmed":';

const list = async (dir) => {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

async function agentFiles(dir) {
  const out = [];
  // a junction is not isDirectory() here, so the walk never leaves the folder
  for (const e of await list(dir)) {
    if (e.isDirectory()) out.push(...(await agentFiles(join(dir, e.name))));
    else if (e.isFile() && /^agent-.+\.jsonl$/.test(e.name)) out.push(join(dir, e.name));
  }
  return out;
}

async function allAgentFiles(root) {
  const out = [];
  for (const project of await list(root)) {
    if (!project.isDirectory()) continue;
    for (const session of await list(join(root, project.name))) {
      if (session.isDirectory()) out.push(...(await agentFiles(join(root, project.name, session.name, 'subagents'))));
    }
  }
  return out;
}

/** The short version of a transcript, or { skip: reason }. */
export function shorten(text, now = Date.now(), cutoff = Infinity) {
  const lines = text.split('\n').filter((l) => l.trim());
  let task;
  let answer;
  try {
    if (!lines.length) return { skip: 'empty' };
    // more than two lines under the mark: the agent was resumed since, cut again
    if (lines.length <= 2 && lines[0].startsWith(MARK)) return { skip: 'already trimmed' };
    task = JSON.parse(lines[0]);
    const last = JSON.parse(lines.at(-1));
    if (Date.parse(last.timestamp) > cutoff) return { skip: 'recent entries' };
    for (let i = lines.length - 1; i > 0 && !answer; i--) {
      if (!lines[i].includes('"assistant"')) continue;
      const e = JSON.parse(lines[i]);
      if (e.type !== 'assistant' || !Array.isArray(e.message?.content)) continue;
      const said = e.message.content.filter((b) => b.type === 'text' && b.text?.trim());
      if (said.length) answer = { ...e, message: { ...e.message, content: said } };
    }
  } catch {
    return { skip: 'unreadable' };
  }
  if (task.type !== 'user' || !task.message || !task.uuid) return { skip: 'no task' };
  if (!answer) return { skip: 'no answer' };
  const first = { remaudeTrimmed: null, ...task, parentUuid: null };
  first.remaudeTrimmed = new Date(now).toISOString();
  answer.parentUuid = task.uuid;
  return { text: `${JSON.stringify(first)}\n${JSON.stringify(answer)}\n` };
}

// A file is the same as last time while its size and date are. Whole milliseconds:
// copying a date from one file to another loses the fraction.
const stampOf = (st) => `${st.size}:${Math.trunc(st.mtimeMs)}`;

async function trimOne(file, { cutoff, now, write, settled }) {
  const before = await stat(file);
  if (before.mtimeMs > cutoff) return { skip: 'recent' };
  const stamp = stampOf(before);
  if (settled[file] === stamp) return { skip: 'settled before', stamp };
  const short = shorten(await readFile(file, 'utf-8'), now, cutoff);
  if (short.skip) return { ...short, stamp };
  const size = Buffer.byteLength(short.text);
  if (size >= before.size) return { skip: 'nothing to gain', stamp };
  let cut;
  if (write) {
    const tmp = `${file}.trim-tmp`;
    try {
      await writeFile(tmp, short.text);
      // the old date stays: the file is no fresher for having been cut
      await utimes(tmp, before.atime, before.mtime);
      cut = stampOf(await stat(tmp));
      const after = await stat(file);
      if (after.mtimeMs !== before.mtimeMs || after.size !== before.size) {
        await unlink(tmp);
        return { skip: 'changed meanwhile' };
      }
      await rename(tmp, file);
    } catch (e) {
      await unlink(tmp).catch(() => {});
      throw e;
    }
  }
  return { before: before.size, after: size, stamp: cut };
}

/**
 * What the transcripts weigh and how much of it a cleanup would free, from sizes
 * and dates alone. An upper bound until the first cleanup; after it, `settled`
 * (see below) leaves out what is already cut and what cannot be.
 */
export async function measureSubagents({ root = PROJECTS, days = 30, now = Date.now(), settled = {} } = {}) {
  const sum = { total: 0, files: 0, freeable: 0 };
  const queue = await allAgentFiles(root);
  const cutoff = now - days * DAY;
  const worker = async () => {
    for (let file; (file = queue.pop()); ) {
      const st = await stat(file).catch(() => null); // it may be gone by now
      if (!st) continue;
      sum.total += st.size;
      if (!(days > 0) || st.mtimeMs > cutoff || settled[file] === stampOf(st)) continue;
      sum.files++;
      sum.freeable += st.size;
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  return sum;
}

/**
 * Goes over every project. `days` of 0 (or anything not a positive number) does
 * nothing; without `write` it only counts. `settled` is what the previous run
 * returned under that name: files with nothing left to cut, not read again.
 */
export async function trimSubagents({
  root = PROJECTS,
  days = 30,
  write = false,
  now = Date.now(),
  parallel = 2,
  settled = {},
} = {}) {
  const sum = { files: 0, trimmed: 0, before: 0, after: 0, skipped: {}, errors: [], settled: {} };
  if (!(days > 0)) return sum;
  const queue = await allAgentFiles(root);
  sum.files = queue.length;
  const worker = async () => {
    for (let file; (file = queue.pop()); ) {
      try {
        const r = await trimOne(file, { cutoff: now - days * DAY, now, write, settled });
        if (r.stamp) sum.settled[file] = r.stamp;
        if (r.skip) sum.skipped[r.skip] = (sum.skipped[r.skip] ?? 0) + 1;
        else {
          sum.trimmed++;
          sum.before += r.before;
          sum.after += r.after;
        }
      } catch (e) {
        sum.errors.push(`${file}: ${e.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  return sum;
}
