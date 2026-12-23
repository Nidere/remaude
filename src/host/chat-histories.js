// What each open chat has said so far, kept for the feed — and read off disk only
// when somebody asks.
//
// Every reopened chat used to have its whole transcript read and parsed as the
// host started: thirty-one chats, 1.4 GB of JSONL, minutes before the port was
// open. The watchdog saw no listener and started another host, which read the
// same files and slowed the first one down, and so on until there were eight.
// A chat nobody has looked at since the restart has no need of its history, so
// the read waits for the first thing that does: the feed opening, a message
// arriving, a line appearing in the transcript.

export class ChatHistories {
  #loaded = new Map(); // chatId -> messages
  #pending = new Map(); // chatId -> () => messages, for a history still on disk
  #onLoad;

  /** onLoad(chatId, messages) is told once, when a deferred history is finally read. */
  constructor({ onLoad } = {}) {
    this.#onLoad = onLoad;
  }

  /** This chat's history is whatever `load` returns — later, if anyone wants it. */
  defer(chatId, load) {
    this.#loaded.delete(chatId);
    this.#pending.set(chatId, load);
  }

  /** The messages, reading them now if they are still on disk. Undefined for a chat with none. */
  get(chatId) {
    const load = this.#pending.get(chatId);
    if (load) {
      this.#pending.delete(chatId);
      let messages = [];
      try {
        messages = load() ?? [];
      } catch (e) {
        // a transcript that cannot be read costs the chat its past, not the host its life
        console.error(`history load failed: ${chatId} (${e.message})`);
      }
      this.#loaded.set(chatId, messages);
      this.#onLoad?.(chatId, messages);
    }
    return this.#loaded.get(chatId);
  }

  /** The messages only if they are already in memory: asking does not cause a read. */
  peek(chatId) {
    return this.#loaded.get(chatId);
  }

  /**
   * Add a message. What is on disk is read first: a message pushed onto an
   * unread history would otherwise end up ahead of everything said before it —
   * or twice, once the transcript that also holds it is read.
   */
  push(chatId, msg) {
    const list = this.get(chatId);
    if (list) list.push(msg);
    else this.#loaded.set(chatId, [msg]);
  }

  delete(chatId) {
    this.#pending.delete(chatId);
    this.#loaded.delete(chatId);
  }
}
