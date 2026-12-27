// What lies in each project's .remaude/ folder, kept in memory and kept current.
//
// The inbox used to learn of a document only from a session's Write or Edit, so
// whatever a script rendered, copied or downloaded there was never seen at all.
// The folder is now read once, when the host starts, and followed through file
// system events from then on: opening the inbox reads no directories.
//
// Only what a row needs is kept: path, size, dates, a document's heading.
import { watch, existsSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, relative, sep } from 'node:path';

export const INBOX_DIR = '.remaude';
const SETTLE_MS = 300; // events come in bursts; a file is looked at once the burst is over
const SKIP_ANYWHERE = new Set(['node_modules', '.git', '.gitignore']);

/** Is this path, relative to .remaude/, something the inbox keeps quiet about? */
export function isHidden(rel) {
  const parts = rel.toLowerCase().split(/[\\/]/);
  if (parts[0] === 'secrets') return true;
  return parts.some((p) => SKIP_ANYWHERE.has(p)) || parts.at(-1).endsWith('.comments.json');
}

/** First heading or first non-empty line, from the start of the file only. */
async function headingOf(file) {
  let fd;
  try {
    fd = await open(file, 'r');
    const { buffer, bytesRead } = await fd.read(Buffer.alloc(4096), 0, 4096, 0);
    for (const line of buffer.toString('utf-8', 0, bytesRead).split('\n')) {
      const text = line.replace(/^\uFEFF/, '').replace('<!-- remaude -->', '').trim();
      if (text) return text.replace(/^#+\s*/, '').slice(0, 80);
    }
  } catch {
    /* unreadable: the file name will do */
  } finally {
    await fd?.close().catch(() => {});
  }
  return null;
}

/** One project's folder. */
class Folder {
  files = new Map(); // lowercased path -> meta
  #dirs = new Set(); // lowercased, so that a folder already known is not walked on every event
  #touched = new Map(); // path relative to the root -> who was working when it was first touched
  #timer = null;
  #work = Promise.resolve();
  #watcher = null;
  #parent = null;
  #closed = false;

  constructor(project, { author, onChange }) {
    this.project = resolve(project);
    this.root = join(this.project, INBOX_DIR);
    this.author = author;
    this.onChange = onChange;
    // The project folder itself is watched, one level deep, for the inbox
    // appearing in it or going away.
    try {
      this.#parent = watch(this.project, (_, name) => {
        if (name != null && String(name).toLowerCase() !== INBOX_DIR) return;
        // its date changes with every file put in it; only coming and going matters here
        if (Boolean(this.#watcher) !== existsSync(this.root)) this.#touch('');
      });
      this.#parent.on('error', () => this.#parent?.close());
    } catch {
      /* the project folder is gone or cannot be watched */
    }
    this.#follow();
    this.ready = this.#queue(() => this.#rescan(null, true));
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    this.#parent?.close();
    this.#unfollow();
  }

  #follow() {
    if (this.#watcher || this.#closed || !existsSync(this.root)) return;
    try {
      const w = watch(this.root, { recursive: true }, (_, name) => this.#touch(name == null ? '' : String(name)));
      w.on('error', () => {
        if (this.#watcher === w) this.#unfollow();
        this.#touch('');
      });
      this.#watcher = w;
    } catch {
      /* no events here: the list stays as it was read */
    }
  }

  #unfollow() {
    this.#watcher?.close();
    this.#watcher = null;
  }

  /** '' stands for "anything may have changed": the system lost count, or the folder came or went. */
  #touch(rel) {
    if (this.#closed || (rel && isHidden(rel))) return;
    // asked now and not after the pause: by then the turn may be over
    if (!this.#touched.has(rel)) this.#touched.set(rel, this.author(this.project));
    this.#timer ??= setTimeout(() => {
      this.#timer = null;
      this.#queue(() => this.#settle());
    }, SETTLE_MS);
  }

  #queue(job) {
    this.#work = this.#work.then(() => (this.#closed ? null : job())).catch((e) => {
      console.error(`inbox index: ${this.root}: ${e.message}`);
    });
    return this.#work;
  }

  async #settle() {
    const batch = this.#touched;
    this.#touched = new Map();
    if (!existsSync(this.root)) this.#unfollow();
    else this.#follow();
    if (batch.has('')) return this.#rescan(batch, false);
    const added = [];
    let changed = false;
    for (const [rel, author] of batch) {
      const path = join(this.root, rel);
      const key = path.toLowerCase();
      const st = await stat(path).catch(() => null);
      if (!st) {
        changed = this.#forget(key) || changed;
      } else if (st.isDirectory()) {
        if (this.#dirs.has(key)) continue; // its files report for themselves
        for (const meta of await this.#walk(path)) {
          if (!this.files.has(meta.path.toLowerCase())) added.push({ path: meta.path, author });
          this.files.set(meta.path.toLowerCase(), meta);
          changed = true;
        }
      } else if (st.isFile()) {
        const known = this.files.get(key);
        if (known && known.size === st.size && known.mtime === st.mtimeMs) continue;
        if (!known) added.push({ path, author });
        this.files.set(key, await this.#meta(path, st));
        changed = true;
      }
    }
    if (changed && !this.#closed) this.onChange(this.project, added);
  }

  /** Read the whole folder again and tell what is different. */
  async #rescan(batch, first) {
    this.#dirs.clear();
    const found = new Map((await this.#walk(this.root)).map((m) => [m.path.toLowerCase(), m]));
    const added = [...found].filter(([k]) => !this.files.has(k)).map(([, m]) => ({
      path: m.path,
      author: batch?.get(relative(this.root, m.path)) ?? batch?.get('') ?? null,
    }));
    const same =
      !added.length &&
      found.size === this.files.size &&
      [...found].every(([k, m]) => this.files.get(k).mtime === m.mtime && this.files.get(k).size === m.size);
    this.files = found;
    // what was here before the host started was made by nobody it can name
    if (!same && !this.#closed) this.onChange(this.project, first ? [] : added);
  }

  #forget(key) {
    let any = this.files.delete(key);
    if (!this.#dirs.has(key)) return any;
    const inside = key + sep;
    for (const d of this.#dirs) if (d === key || d.startsWith(inside)) this.#dirs.delete(d);
    for (const k of this.files.keys()) if (k.startsWith(inside)) any = this.files.delete(k) || any;
    return any;
  }

  async #walk(dir, out = []) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return out; // not there, or gone in between
    }
    this.#dirs.add(dir.toLowerCase());
    for (const e of entries) {
      const path = join(dir, e.name);
      if (isHidden(relative(this.root, path))) continue;
      if (e.isDirectory()) await this.#walk(path, out);
      else if (e.isFile()) {
        const st = await stat(path).catch(() => null);
        if (st) out.push(await this.#meta(path, st));
      }
    }
    return out;
  }

  async #meta(path, st) {
    return {
      path,
      rel: relative(this.root, path).split(sep).join('/'),
      size: st.size,
      mtime: st.mtimeMs,
      addedAt: st.birthtimeMs || st.mtimeMs,
      title: path.toLowerCase().endsWith('.md') ? await headingOf(path) : null,
    };
  }
}

export class InboxIndex {
  #folders = new Map(); // lowercased project path -> Folder
  #author;
  #onChange;

  /**
   * author(project) names the chat working there right now, or null when that is unclear.
   * onChange(project, [{path, author}]) comes after every burst; the list is what is new.
   */
  constructor({ author = () => null, onChange = () => {} } = {}) {
    this.#author = author;
    this.#onChange = onChange;
  }

  /** Start following a project. Resolves once its folder has been read. */
  watch(project) {
    const key = resolve(project).toLowerCase();
    // ~/.remaude is the host's own state, tokens and all, not anybody's inbox
    if (key === homedir().toLowerCase()) return Promise.resolve();
    if (!this.#folders.has(key))
      this.#folders.set(key, new Folder(project, { author: this.#author, onChange: this.#onChange }));
    return this.#folders.get(key).ready;
  }

  unwatch(project) {
    const key = resolve(project).toLowerCase();
    this.#folders.get(key)?.close();
    this.#folders.delete(key);
  }

  list(project) {
    return [...(this.#folders.get(resolve(project).toLowerCase())?.files.values() ?? [])];
  }

  get(path) {
    const key = resolve(path).toLowerCase();
    for (const f of this.#folders.values()) if (f.files.has(key)) return f.files.get(key);
    return null;
  }

  close() {
    for (const f of this.#folders.values()) f.close();
    this.#folders.clear();
  }
}

const FOLD_OVER = 5;

/**
 * A folder of screenshots is one row, not forty. Files in a top-level folder of
 * the inbox holding more than a handful are taken out of the list and counted;
 * what was attached by hand always stays in sight.
 */
export function foldFolders(items) {
  const groups = new Map();
  for (const it of items) {
    const cut = it.rel?.indexOf('/') ?? -1;
    if (cut === -1 || it.uploaded || it.rel.startsWith('uploads/')) continue;
    const name = it.rel.slice(0, cut);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(it);
  }
  const folded = new Set();
  const folders = [];
  for (const [folder, inside] of groups) {
    if (inside.length <= FOLD_OVER) continue;
    for (const it of inside) folded.add(it);
    folders.push({
      folder,
      count: inside.length,
      size: inside.reduce((n, it) => n + (it.size ?? 0), 0),
      addedAt: inside.reduce((n, it) => Math.max(n, it.addedAt ?? 0), 0),
    });
  }
  return { rows: items.filter((it) => !folded.has(it)), folders };
}
