// Where the pictures are in each transcript: positions, never the pictures.
//
// The gallery used to read and parse whole transcripts whenever it opened, on
// the thread every chat shares, and again after every new line. A long chat is
// hundreds of megabytes: seconds of a frozen host. Transcripts only grow, so
// each is read once, in pieces, and from then on only its new tail is; the index
// is saved, so a restart does not start over.
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { open, stat, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

const PIECE = 4 * 1024 * 1024;
const MARK = Buffer.from('"base64"');
const NEWLINE = 10;

/** Every picture in one transcript entry, in order. */
function picturesIn(entry) {
  const out = [];
  const walk = (blocks) => {
    for (const b of blocks) {
      if (b?.type === 'image' && b.source?.type === 'base64') out.push(b.source);
      else if (b?.type === 'tool_result' && Array.isArray(b.content)) walk(b.content);
    }
  };
  if (Array.isArray(entry?.message?.content)) walk(entry.message.content);
  return out;
}

export class ImageIndex {
  #files = new Map(); // file -> {end, items: [{pos, len, nth, ts, mine, mediaType}]}
  #running = new Map(); // file -> the read in progress
  #path;
  #timer = null;

  constructor(path = null) {
    this.#path = path;
    try {
      const saved = JSON.parse(readFileSync(path, 'utf-8'));
      for (const [file, known] of Object.entries(saved)) if (existsSync(file)) this.#files.set(file, known);
    } catch {
      /* nothing saved yet, or not readable: it will be built again */
    }
  }

  /** The pictures of a transcript, oldest first, after reading whatever was appended. */
  async list(file) {
    if (!this.#running.has(file))
      this.#running.set(
        file,
        this.#update(file).finally(() => this.#running.delete(file))
      );
    await this.#running.get(file);
    return this.#files.get(file)?.items ?? [];
  }

  /** One picture, read from its place in the file: {mediaType, data} or null. */
  async read(file, index) {
    const at = (this.#files.get(file)?.items ?? (await this.list(file)))[index];
    if (!at) return null;
    const fd = await open(file, 'r');
    try {
      const buf = Buffer.alloc(at.len);
      let got = 0;
      while (got < at.len) {
        const { bytesRead } = await fd.read(buf, got, at.len - got, at.pos + got);
        if (!bytesRead) break;
        got += bytesRead;
      }
      const source = picturesIn(JSON.parse(buf.toString('utf-8', 0, got)))[at.nth];
      return source ? { mediaType: source.media_type, data: source.data } : null;
    } catch {
      this.#files.delete(file); // not where it was: the file was rewritten, read it anew next time
      return null;
    } finally {
      await fd.close();
    }
  }

  async #update(file) {
    const st = await stat(file).catch(() => null);
    if (!st) return void this.#files.delete(file);
    let known = this.#files.get(file);
    if (!known || st.size < known.end) known = { end: 0, items: [] };
    if (st.size === known.end) return void this.#files.set(file, known);
    const items = known.items.slice();
    let end = known.end; // just past the last whole line
    const fd = await open(file, 'r');
    try {
      let held = []; // pieces of a line that has not ended yet
      let at = end;
      while (at < st.size) {
        const buf = Buffer.allocUnsafe(Math.min(PIECE, st.size - at));
        const { bytesRead } = await fd.read(buf, 0, buf.length, at);
        if (!bytesRead) break;
        at += bytesRead;
        const piece = buf.subarray(0, bytesRead);
        let from = 0;
        for (let nl; (nl = piece.indexOf(NEWLINE, from)) !== -1; from = nl + 1) {
          const tail = piece.subarray(from, nl);
          const line = held.length ? Buffer.concat([...held, tail]) : tail;
          held = [];
          this.#line(line, end, items);
          end += line.length + 1;
        }
        if (from < piece.length) held.push(piece.subarray(from));
      }
    } finally {
      await fd.close();
    }
    this.#files.set(file, { end, items });
    this.#save();
  }

  #line(line, pos, items) {
    if (!line.includes(MARK)) return;
    let entry;
    try {
      entry = JSON.parse(line.toString('utf-8'));
    } catch {
      return;
    }
    const content = entry.message?.content;
    const mine = entry.type === 'user' && Array.isArray(content) && !content.some((b) => b?.type === 'tool_result');
    picturesIn(entry).forEach((source, nth) =>
      items.push({ pos, len: line.length, nth, ts: entry.timestamp ?? null, mine, mediaType: source.media_type })
    );
  }

  #save() {
    if (!this.#path || this.#timer) return;
    this.#timer = setTimeout(async () => {
      try {
        mkdirSync(dirname(this.#path), { recursive: true });
        await writeFile(`${this.#path}.tmp`, JSON.stringify(Object.fromEntries(this.#files)));
        await rename(`${this.#path}.tmp`, this.#path);
      } catch (e) {
        console.error(`image index not saved: ${e.message}`);
      }
      this.#timer = null;
    }, 3000);
    this.#timer.unref?.();
  }
}
