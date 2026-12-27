// remaude web UI: a thin client on top of the host agent's WS protocol.
import { mdToHtml } from './md.js';
import * as docComments from './comments.js';
import * as chatThreads from './threads.js';

const $ = (id) => document.getElementById(id);
const feedHost = $('feed');

// A pointer that can hover means a real keyboard: Enter sends and opening a chat
// may focus the composer. On touch devices Enter inserts a newline instead (the
// on-screen return key is the only way to break a line) and nothing is focused,
// so the keyboard stops covering the transcript.
const hasKeyboard = window.matchMedia('(hover: hover)').matches;

let ws;
let activeChatId = null;
const chats = new Map(); // chatId -> {hostId, projectPath, status, feedEl, streamEl, streamText, chips:Map, subagents:Map, historyRequested}
const attachments = []; // {mediaType, data(base64), url}

// Several hosts are served over one socket: own ones plus other people's hosts
// that shared chats with us. Everything from a host is tagged with its id, and
// commands carry it back so they reach the right machine. A relay that predates
// multiplexing sends no tag at all — then everything lives under LOCAL_HOST.
const LOCAL_HOST = 'local';
let knownHosts = []; // [{id, name, owner, own}] as reported by the relay
const hostStates = new Map(); // hostId -> {projects, guest}
let liveChats = new Set(); // chat ids the hosts actually report right now
const hostKey = (id) => id ?? LOCAL_HOST;
// hostId -> {profile: limits}: a window belongs to a Claude account, and the
// widget shows the account the chat on screen is worked on under
const limitsByHost = new Map();

let secretMode = false; // 🔒 in the composer: see setSecretMode

// Drafts survive the tab being evicted (iOS kills backgrounded PWAs at will),
// so they live in localStorage keyed by session id — chat ids change when the
// host restarts. Attachments stay in memory: base64 images would blow the quota.
const DRAFTS_KEY = 'drafts';
const loadDrafts = () => {
  try {
    return JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? '{}');
  } catch {
    return {};
  }
};

function draftKey(chatId) {
  const chat = chats.get(chatId);
  return chat?.sessionId ?? chatId;
}

/**
 * Drafts live in two places on purpose: here for speed and for offline, and on
 * the host because this copy dies with a cleared cache, an evicted tab or a
 * session id that changed under it.
 */
// The chat's dictated pieces travel with the box's text, so every save carries them —
// a keystroke or the tab going to the background must not drop them. Only pieces with
// words are kept: one still being recognised, or one that failed, is this tab's alone.
const keptCards = (chatId) =>
  (chats.get(chatId)?.cards ?? []).filter((c) => !c.state && c.text.trim()).map(({ id, text }) => ({ id, text }));

function saveDraft(chatId, text) {
  if (!chatId) return null;
  const drafts = loadDrafts();
  const at = Date.now();
  const cards = keptCards(chatId);
  if (text.trim() || cards.length) drafts[draftKey(chatId)] = cards.length ? { text, at, cards } : { text, at };
  else delete drafts[draftKey(chatId)];
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
  } catch {
    /* quota — the host's copy is the one that has to survive anyway */
  }
  return at;
}

function localDraft(chatId) {
  const saved = loadDrafts()[draftKey(chatId)];
  if (!saved) return null;
  return typeof saved === 'string' ? { text: saved, at: 0 } : saved; // drafts written before they carried a time
}

/** The newer of the two copies wins — no merging, nothing discarded silently. */
function bestDraft(chatId) {
  const local = localDraft(chatId);
  const remote = chats.get(chatId)?.remoteDraft ?? null;
  if (!local) return remote;
  if (!remote) return local;
  return remote.at > local.at ? remote : local;
}

let draftTimer = null;

function pushDraft(chatId, text, { now = false } = {}) {
  clearTimeout(draftTimer);
  const send = () =>
    sendTo(chatHostId(chatId), { type: 'save_draft', chatId, text, at: Date.now(), cards: keptCards(chatId) });
  if (now) send();
  else draftTimer = setTimeout(send, 1000); // a keystroke is not worth a round trip
}

// The transcript of the chat you were last in is kept locally, so a relaunch
// after iOS evicted the app paints the conversation instantly instead of an
// empty feed; the live history from the host replaces it a moment later.
const TRANSCRIPT_KEEP = 120; // messages — most of them are tool calls, few are text
const TRANSCRIPT_BUDGET = 300_000; // characters — well under the storage quota

/** Strip what must never reach storage: base64 images and huge tool payloads. */
function slimMessage(msg) {
  const content = msg.message?.content;
  if (!Array.isArray(content)) return msg;
  return {
    ...msg,
    message: {
      ...msg.message,
      content: content.map((b) => {
        if (b.type === 'image') return { type: 'text', text: '🖼' };
        if (b.type === 'tool_result' && typeof b.content === 'string')
          return { ...b, content: b.content.slice(0, 500) };
        if (b.type === 'tool_result' && Array.isArray(b.content))
          return {
            ...b,
            content: b.content.map((c) =>
              c.type === 'image' ? { type: 'text', text: '🖼' } : { ...c, text: c.text?.slice(0, 500) }
            ),
          };
        return b;
      }),
    },
  };
}

function cacheTranscript(chatId) {
  const chat = chats.get(chatId);
  if (!chat?.msgs?.length) return;
  let slim = chat.msgs.slice(-TRANSCRIPT_KEEP).map(slimMessage);
  let payload = JSON.stringify(slim);
  while (payload.length > TRANSCRIPT_BUDGET && slim.length > 1) {
    slim = slim.slice(Math.ceil(slim.length / 2)); // drop the oldest half and retry
    payload = JSON.stringify(slim);
  }
  try {
    localStorage.setItem('transcript', JSON.stringify({ key: draftKey(chatId), msgs: slim }));
  } catch {
    /* quota — the cache is a nicety, not a requirement */
  }
}

/**
 * Paint the cached transcript before the socket says anything — after an
 * eviction the connection may take seconds, or never come back if we are
 * offline, and an empty feed is the whole problem we are solving.
 */
function bootFromCache() {
  const chatId = localStorage.getItem('lastChat');
  const key = localStorage.getItem('lastSession') ?? chatId;
  let saved;
  try {
    saved = JSON.parse(localStorage.getItem('transcript') ?? 'null');
  } catch {
    return;
  }
  if (!chatId || !saved || saved.key !== key || !saved.msgs?.length) return;
  const chat = getChat(chatId);
  chat.sessionId = localStorage.getItem('lastSession') ?? undefined;
  chat.fromCache = true;
  activeChatId = chatId; // keeps the composer usable; the state handler retargets it
  feedHost.innerHTML = '';
  feedHost.append(chat.feedEl);
  for (const m of saved.msgs) renderSdkMessage(chatId, m, true);
  scrollToBottomSettled();
}

function cachedTranscript(chatId) {
  try {
    const saved = JSON.parse(localStorage.getItem('transcript') ?? 'null');
    return saved?.key === draftKey(chatId) ? saved.msgs : null;
  } catch {
    return null;
  }
}

/** Send a command to the host that owns this chat. */
function sendTo(hostId, obj) {
  send(hostId && hostId !== LOCAL_HOST ? { ...obj, _host: hostId } : obj);
}

function chatHostId(chatId) {
  return chats.get(chatId)?.hostId ?? LOCAL_HOST;
}

/** The first host we own — that's where "add project" and settings apply. */
function ownHostId() {
  for (const [hostId, st] of hostStates) if (!st.guest) return hostId;
  return LOCAL_HOST;
}

/** Is the active chat on someone else's host? Then the UI stays read-and-write only. */
function activeIsGuest() {
  const hostId = chatHostId(activeChatId);
  return Boolean(hostStates.get(hostId)?.guest);
}

/**
 * Whose message is this — the reader's, or one of the other people in the chat?
 *
 * Decided by identity, not by the name on the bubble: two people can be called
 * the same thing. A message with no identity is one we have just typed and not
 * heard back about, or one from a host too old to say — ours, as it always was.
 */
function messageIsMine(msg, hostId) {
  if (!msg.authorId) return true;
  return msg.authorId === (hostStates.get(hostKey(hostId))?.me ?? '@owner');
}

/**
 * Should the window wear the guest restrictions?
 *
 * Reading the open chat alone was not enough: an invited person lands on "pick
 * or start a chat" with nothing open, and until they clicked something the
 * window offered them the owner's controls — bypass, model, limits, add host.
 * Someone with no machine of their own never has a use for those, whatever is
 * on screen; someone who owns one loses them only while reading a guest chat.
 */
function guestView() {
  if (!hostStates.size) return false; // nothing has arrived yet — do not flash the restrictions at an owner
  const ownsAHost = [...hostStates.values()].some((st) => !st.guest);
  return !ownsAHost || activeIsGuest();
}

function applyGuestView() {
  document.body.classList.toggle('guest', guestView());
}

// ---------- WS ----------

const outbox = []; // messages sent before the WS opened

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
  ws.onopen = () => {
    $('conn-dot').classList.add('on');
    while (outbox.length) ws.send(JSON.stringify(outbox.shift()));
    // history may have drifted after a reconnect — re-request it for the active chat
    for (const chat of chats.values()) {
      chat.historyRequested = false;
      chat.historyLoaded = false;
    }
    if (activeChatId) {
      requestHistory(activeChatId);
      reportFocus(); // the host forgot we are watching; otherwise it pushes at us
    }
  };
  ws.onclose = () => {
    $('conn-dot').classList.remove('on');
    for (const chatId of chats.keys()) recoverPendingSend(chatId);
    failUploads('the connection dropped'); // the host forgot the half-written file along with us
    setTimeout(connect, 1500);
  };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    handlers[msg.type]?.(msg);
  };
}

function send(obj) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  else outbox.push(obj);
}

// ---------- incoming ----------

const downloads = new Map(); // downloadId -> {parts, got, strip}: files that come in pieces

function base64ToBytes(base64) {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}

/** A blob URL survives an installed PWA, where a huge data: navigation is a dead end. */
function saveBlob(name, parts) {
  const url = URL.createObjectURL(parts instanceof Blob ? parts : new Blob(parts));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

// A picture named in a message, linked from a document or picked in the file
// explorer opens in the lightbox instead of landing in Downloads — whatever the
// browser can draw by itself. HEIC, TIFF and raw camera files it cannot (only
// Safari can), so those still download.
const IMAGE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml', // drawn through <img>, so a script inside it never runs
  bmp: 'image/bmp',
  ico: 'image/x-icon',
};
const imageMimeOf = (name) => IMAGE_MIME[String(name).split('.').pop().toLowerCase()] ?? null;

// The same reply carries a picture to look at and a file asked for with ⤓ —
// the host does not tell them apart, so the page remembers which paths it
// asked to save. A stale ask (the request failed) expires instead of turning
// the next look at that picture into a download.
const wantDownload = new Map(); // path -> when it was asked
function requestDownload(hostId, path) {
  wantDownload.set(path, Date.now());
  sendTo(hostId, { type: 'read_artifact', path, asText: false });
}
function takeDownloadAsk(path) {
  const at = wantDownload.get(path);
  wantDownload.delete(path);
  return at != null && Date.now() - at < 5 * 60_000;
}

let lightboxFile = null; // {url, name}: the file picture on show, for its ⤓ and to let go of its blob
function showFileImage(name, parts, type) {
  if (lightboxFile) URL.revokeObjectURL(lightboxFile.url);
  const url = URL.createObjectURL(new Blob(parts, { type }));
  lightboxFile = { url, name };
  lightboxWant = null;
  resetZoom();
  $('lightbox').querySelector('img').src = url;
  $('lightbox').hidden = false;
}

/** A file that is not text arrived whole: show it if it is a picture, save it otherwise. */
function receiveFile(path, name, parts) {
  const type = imageMimeOf(name);
  if (type && !takeDownloadAsk(path)) return showFileImage(name, parts, type);
  saveBlob(name, parts);
}

const handlers = {
  hosts({ hosts }) {
    // The host of the open chat has just come back through the relay: whatever
    // it said while its tunnel was down never reached us, so the feed re-reads.
    const before = new Set(knownHosts.map((h) => h.id));
    const activeHost = activeChatId && chats.get(activeChatId)?.hostId;
    if (activeHost && !before.has(activeHost) && hosts.some((h) => h.id === activeHost)) {
      const chat = chats.get(activeChatId);
      chat.historyRequested = false;
      chat.historyLoaded = false;
      requestHistory(activeChatId);
    }
    knownHosts = hosts;
    // hosts that went away take their chats with them
    const alive = new Set(hosts.map((h) => h.id));
    for (const id of [...hostStates.keys()]) if (!alive.has(id)) hostStates.delete(id);
    renderSidebar();
  },

  state({ projects, guest, me, hostPrompt, profiles, defaultProfile, _host }) {
    settingsAfterRestart(_host);
    hostStates.set(hostKey(_host), {
      projects,
      guest: Boolean(guest),
      me: me ?? null, // who we are on that machine; an older host does not say
      hostPrompt: hostPrompt ?? '',
      profiles: profiles ?? [],
      defaultProfile: defaultProfile ?? 'personal',
    });
    // A snapshot is only true at the moment it arrives; live status then comes
    // from chat_status. Store it here so a later repaint (an agent update, say)
    // does not resurrect a stale "idle" from this frozen snapshot.
    for (const p of projects) for (const c of p.chats) getChat(c.id, p.path).status = c.status;
    // guest mode is per host now: the UI is restricted only while the active
    // chat belongs to someone else's host
    renderSidebar();
    // Only chats the host actually reports are real. The cache restore creates a
    // placeholder entry for the id we saw last time, and after a host restart
    // that id is dead: selecting it would leave the UI stuck on a chat nobody
    // updates — green status, messages going nowhere.
    const live = new Set();
    for (const st of hostStates.values()) for (const p of st.projects) for (const c of p.chats) live.add(c.id);
    liveChats = live;

    if (!activeChatId || !live.has(activeChatId)) {
      const last = localStorage.getItem('lastChat');
      const lastSession = localStorage.getItem('lastSession');
      let target = last && live.has(last) ? last : null;
      if (!target && lastSession) {
        for (const id of live) {
          if (chats.get(id)?.sessionId === lastSession) {
            target = id;
            break;
          }
        }
      }
      if (target) selectChat(target);
    }
    // a rename (manual or suggested) must reach the header, not only the sidebar —
    // and a snapshot is also the truth about status, so the stop button and the
    // activity strip follow it too (a missed live event otherwise sticks forever)
    const active = chats.get(activeChatId);
    if (active && liveChats.has(activeChatId)) {
      $('chat-title').textContent = `${shortPath(active.projectPath)} · ${active.title ?? activeChatId.slice(0, 8)}`;
      updateComposerButtons(active.status);
      renderActivity(active);
      syncHeaderSelects(active); // the snapshot knows the model and effort; a reload has nothing else
      // A chat restored on load is never "selected", so it would never ask for
      // its extensions; and a host that was down or too old said nothing. Ask
      // until there is an answer — for a project without any it is one readdir.
      if (extState.chatId !== activeChatId || !extState.exts.length) requestExtensions(activeChatId);
    }
    // the snapshot is also where a project's account comes from, and it can have
    // just changed — or have arrived after the limits it explains
    renderLimits();
  },

  chat_created({ chatId }) {
    selectChat(chatId);
  },

  chat_message({ chatId, msg }) {
    renderSdkMessage(chatId, msg);
    // unread: meaningful events in inactive chats
    if (chatId !== activeChatId && (msg.type === 'assistant' || msg.type === 'result')) {
      const chat = getChat(chatId);
      chat.unread = (chat.unread ?? 0) + (msg.type === 'result' ? 1 : 0);
      updateChatItem(chatId);
      updateTabState();
    }
  },

  chat_status({ chatId, status }) {
    const chat = chats.get(chatId);
    if (chat) {
      chat.status = status;
      if (status !== 'thinking' && status !== 'waiting_permission') chat.activity = null;
      if (chatId === activeChatId) renderActivity(chat);
    }
    updateStatusDot(chatId, status);
    if (chatId === activeChatId) updateComposerButtons(status);
    updateTabState();
  },

  chat_error({ chatId, error }) {
    appendTo(chatId, el('div', 'error-banner', `error: ${error}`));
  },

  permission_request({ requestId, chatId, toolName, input, note }) {
    const box = el('div', 'permission');
    box.dataset.requestId = requestId;
    box.append(el('div', 'perm-tool', `Allow ${toolName}?`));
    if (note) box.append(el('div', 'perm-note', note));
    box.append(el('pre', '', JSON.stringify(input, null, 2).slice(0, 2000)));
    const buttons = el('div', 'perm-buttons');
    const allow = el('button', 'perm-allow', 'Allow');
    const deny = el('button', 'perm-deny', 'Deny');
    allow.onclick = () =>
      sendTo(chatHostId(chatId), { type: 'permission_response', requestId, result: { behavior: 'allow', updatedInput: input } });
    deny.onclick = () =>
      sendTo(chatHostId(chatId), { type: 'permission_response', requestId, result: { behavior: 'deny', message: 'Denied by the user' } });
    buttons.append(allow, deny);
    box.append(buttons);
    appendTo(chatId, box);
  },

  permission_closed({ requestId }) {
    document.querySelectorAll(`[data-request-id="${requestId}"]`).forEach((b) => b.classList.add('closed'));
  },

  permission_mode({ chatId, mode }) {
    const chat = getChat(chatId);
    chat.mode = mode;
    if (chatId === activeChatId) setModeSelect(mode);
  },

  chat_meta({ chatId, model, permissionMode, effort, context, models }) {
    const chat = getChat(chatId);
    chat.model = model;
    chat.mode = permissionMode;
    chat.effort = effort;
    // the list needs a live session to be read from, so it can be missing for a
    // while; missing means "not known yet", never "there are none"
    if (models) chat.models = models;
    // the count arrives after the header it belongs to, so a message without one
    // means "not counted yet", never "the number you are looking at is wrong"
    if (context) chat.context = context;
    if (chatId === activeChatId) {
      renderMeta(chat);
      syncHeaderSelects(chat);
    }
  },

  limits({ limits, _host }) {
    limitsByHost.set(hostKey(_host), limits ?? {});
    renderLimits();
  },

  /** The host's copy of what is being typed — from a restart, or another device. */
  draft({ chatId, text, at, cards }) {
    const chat = getChat(chatId);
    cards = Array.isArray(cards) ? cards : [];
    chat.remoteDraft = { text, at, cards };
    if (chatId !== activeChatId) {
      chat.cards = undefined; // decided again from the newer copy when the chat opens
      return;
    }
    // never overwrite something newer that is being typed right now
    if ((chat.draftAt ?? localDraft(chatId)?.at ?? 0) >= at) return;
    if (editingCardId) return; // the person is in the middle of editing a piece here
    // pieces still being recognised here are not in anyone else's copy: keep them
    chat.cards = [...cards, ...(chat.cards ?? []).filter((c) => c.state)];
    if ($('input').value !== text) {
      $('input').value = text;
      autoGrowInput($('input'));
    }
    chat.draftAt = at;
    saveDraft(chatId, text);
    renderDraftCards();
  },

  chat_threads(msg) {
    chatThreads.onThreads(msg);
  },

  thread_opened(msg) {
    chatThreads.onOpened(msg);
  },

  history({ chatId, messages, start, hasMore }) {
    const chat = getChat(chatId);
    chat.feedEl.innerHTML = '';
    chat.chips.clear();
    chat.subagents.clear();
    chat.msgs = [];
    chat.fromCache = false;
    chat.historyLoaded = true;
    clearTimeout(chat.historyRetry);
    // where this page begins in the host's log; an older host says nothing and
    // the feed is then all there is
    chat.historyStart = start ?? 0;
    chat.historyHasMore = Boolean(hasMore);
    chat.pageLoading = false;
    chatThreads.resetChat(chatId); // threads refill from the same messages
    chat.feedEl.append(historyTop(chat));
    for (const m of messages) renderSdkMessage(chatId, m);
    if (chatId === activeChatId) {
      scrollToBottomSettled();
      cacheTranscript(chatId);
      setTimeout(() => maybeLoadOlder(chatId), 300); // a page that does not fill the screen asks for the next
    }
  },

  history_page({ chatId, messages, start, before, hasMore }) {
    const chat = chats.get(chatId);
    // a page for a feed that has since been re-read from scratch
    if (!chat || before !== chat.historyStart) return;
    chat.pageLoading = false;
    chat.historyStart = start;
    chat.historyHasMore = Boolean(hasMore);
    prependMessages(chat, chatId, messages);
    historyTop(chat);
    if (chatId === activeChatId) setTimeout(() => maybeLoadOlder(chatId), 100);
  },

  search_results({ query, results, hasMore, scanned, total, _host }) {
    if (query !== $('search').value.trim()) return; // a stale page for an older query
    renderSearchResults(results, { hasMore, scanned, total, hostId: hostKey(_host), append: searchAppending });
    searchAppending = false;
  },

  /** Lists and pictures come apart: the lists at once, the pictures when they are found. An older host sends both together. */
  attachments({ chatId, scope, images, imagesTotal, docs, files, folders, offset }) {
    if (chatId !== activeChatId) return;
    if (scope && scope !== seg('att-scope')) return; // the answer to a question no longer asked
    if (images) {
      attState.images = offset ? [...attState.images, ...images] : images;
      attState.total = imagesTotal;
      attState.waiting = false;
    }
    if (!offset && docs) {
      attState.docs = docs;
      attState.files = files ?? [];
      attState.folders = folders ?? [];
      // folders standing open are asked for again: what is inside may have changed too
      for (const key of attState.open) requestFolder(key);
    }
    // a list arriving is no reason to redraw a grid of pictures somebody is looking at
    if (images || attState.tab !== 'images') renderAttachments2();
  },

  attachments_folder({ chatId, scope, kind, folder, items }) {
    if (chatId !== activeChatId || scope !== seg('att-scope')) return;
    attState.inside.set(`${kind}/${folder}`, items);
    if (attState.tab === kind) renderAttachments2();
  },

  /** Something in a project's .remaude/ came, went or changed. */
  inbox_changed({ projectPath, _host }) {
    if ($('attachments-panel').hidden || !activeChatId || hostKey(_host) !== chatHostId(activeChatId)) return;
    refreshInbox();
  },

  tool_result_data({ chatId, toolUseId, block }) {
    const chat = chats.get(chatId);
    const chip = chat?.chips.get(toolUseId);
    if (!chip) return;
    chip.querySelector('.result-loading')?.remove();
    delete chip.dataset.lazy;
    delete chip.dataset.loading;
    attachToolResult(chat, block);
  },

  /** The host put the file on disk; the message will carry its path. */
  upload_progress({ uploadId, seq }) {
    const flight = uploadsInFlight.get(uploadId);
    if (!flight) return;
    flight.acked = Math.max(flight.acked, seq);
    flight.wake?.();
    const waiting = attachments.find((a) => a.uploadId === uploadId);
    if (waiting?.size0) {
      waiting.sending = Math.min(99, Math.round((((seq + 1) * UPLOAD_CHUNK) / waiting.size0) * 100));
      renderAttachments();
    }
  },

  file_uploaded({ uploadId, name, path, size }) {
    // the placeholder that was counting its way up becomes the file itself
    const waiting =
      attachments.find((a) => uploadId && a.uploadId === uploadId) ??
      attachments.find((a) => a.file && a.sending !== undefined && !a.path);
    if (waiting) Object.assign(waiting, { name, path, size, sending: undefined });
    else attachments.push({ file: true, name, path, size });
    renderAttachments();
  },

  async image_data({ sessionId, index, mediaType, data }) {
    const key = `${sessionId}:${index}`;
    const url = `data:${mediaType};base64,${data}`;
    if (lightboxWant === key && !$('lightbox').hidden) $('lightbox').querySelector('img').src = url;
    if (!thumbs.has(key)) {
      try {
        thumbs.set(key, await shrink(url));
      } catch {
        thumbs.set(key, url); // odd format: better a heavy picture than none
      }
    }
    const cell = document.querySelector(`.att-cell[data-key="${key}"]`);
    if (cell && !cell.querySelector('img')) {
      const image = document.createElement('img');
      image.src = thumbs.get(key);
      cell.append(image);
    }
  },

  artifact({ path, name, text, base64, anchor, inInbox, _host }) {
    if (text != null) {
      $('doc-title').textContent = name;
      setInboxButton(inInbox);
      // an exported conversation is laid out as one, not as a wall of headings
      const isChat = text.includes('<!-- remaude:chat -->');
      $('doc-body').classList.toggle('chat-export', isChat);
      // markdown is rendered; a plain text file is shown as it is written —
      // running a note or a log through a markdown renderer only mangles it
      const plain = !/\.mdx?$/i.test(path);
      $('doc-body').classList.toggle('plain-text', plain);
      const html = plain
        ? `<pre class="doc-plain">${text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')}</pre>`
        : isChat
          ? chatExportHtml(mdToHtml(text))
          : mdToHtml(text);
      docImages.clear(); // a picture edited since it was last shown is shown as it is now
      $('doc-body').innerHTML = html;
      $('doc-body').scrollTop = 0; // do not land mid-way through the previous document
      $('doc-viewer').hidden = false;
      openDoc = { path, hostId: hostKey(_host) };
      docComments.docOpened(path, html, hostKey(_host));
      if (anchor) scrollToAnchor(anchor); // the link pointed at a section, not the top
      return;
    }
    // not text: a picture is shown, anything else is handed over as a download
    receiveFile(path, name, [base64ToBytes(base64)]);
  },

  /** A piece of a download too big for one message; the last one saves the file. */
  artifact_part({ downloadId, path, name, seq, total, size, base64 }) {
    let d = downloads.get(downloadId);
    if (!d) {
      const strip = document.createElement('div');
      strip.className = 'cmt-error dl-progress';
      document.body.append(strip);
      d = { parts: new Array(total), got: 0, strip };
      downloads.set(downloadId, d);
    }
    if (!d.parts[seq]) d.got++;
    d.parts[seq] = base64ToBytes(base64);
    d.strip.textContent = `${name}: ${Math.round((d.got / total) * 100)}% of ${(size / 1048576).toFixed(1)} MB`;
    if (d.got < total) return;
    downloads.delete(downloadId);
    d.strip.remove();
    receiveFile(path, name, d.parts);
  },

  doc_image({ from, projectPath, href, mediaType, data, _host }) {
    const key = docImageKey(hostKey(_host), from ?? projectPath, href);
    docImages.set(key, data ? `data:${mediaType};base64,${data}` : null);
    for (const img of document.querySelectorAll('img.md-img[data-key]:not([src])'))
      if (img.dataset.key === key) showDocImage(img);
  },

  ext_list({ chatId, exts }) {
    if (chatId !== activeChatId) return;
    extState.exts = exts ?? [];
    $('ext-btn').hidden = !extState.exts.length;
    if (!$('ext-panel').hidden) renderExtTabs();
  },

  ext_page(msg) {
    if (msg.chatId !== activeChatId || msg.id !== extState.current || $('ext-panel').hidden) return;
    showExtPage(msg);
  },

  ext_data(msg) {
    if (msg.chatId !== activeChatId || msg.id !== extState.current) return;
    const { type, chatId, id, reqId, _host, ...result } = msg;
    extState.frame?.contentWindow?.postMessage({ remaude: 'data', id: reqId, ...result }, '*');
  },

  artifact_added({ artifact }) {
    if (!$('attachments-panel').hidden) refreshInbox();
  },

  dir_listing(msg) {
    renderExplorer(msg);
  },

  /** The whole chat was written out — show it, so it is plainly there. */
  chat_exported({ path, messages, _host }) {
    $('export-btn').disabled = false;
    sendTo(hostKey(_host), { type: 'read_artifact', path, asText: true });
  },

  comments(msg) {
    docComments.onComments(msg);
  },

  comments_badge(msg) {
    docComments.onBadge(msg);
  },

  llm_thread_done(msg) {
    docComments.onLlmDone(msg);
  },

  agents({ chatId, agents }) {
    getChat(chatId).agents = agents;
    renderSidebar();
  },

  /** Workflows and background commands the session is still running. */
  background({ chatId, tasks }) {
    const chat = getChat(chatId);
    chat.background = tasks ?? [];
    // the sidebar copies it from the last snapshot on every render — left stale
    // there, the row came or went only with the next snapshot, minutes later
    for (const state of hostStates.values())
      for (const p of state.projects ?? []) for (const c of p.chats) if (c.id === chatId) c.background = chat.background;
    renderSidebar();
    if (chatId === activeChatId) renderActivity(chat);
  },

  root_listing({ root, dirs, added, error, _host }) {
    const addedSet = new Set(added.map((p) => p.toLowerCase()));
    const sep = root.includes('\\') ? '\\' : '/';
    openModal(
      `Folders in ${root}`,
      error
        ? [{ label: `error: ${error}`, muted: true }]
        : dirs.map((name) => {
            const isAdded = addedSet.has(`${root}${sep}${name}`.toLowerCase());
            return {
              label: name,
              muted: isAdded,
              check: isAdded,
              onclick: isAdded ? null : () => sendTo(hostKey(_host), { type: 'add_from_root', name }),
            };
          }),
      // a bare name makes a new folder in the root; a full path reaches anywhere — both are created if missing
      { placeholder: '…or new folder name / full path',onSubmit: (path) => sendTo(hostKey(_host), { type: 'add_project', path }) }
    );
  },

  sessions({ projectPath, sessions, live, _host }) {
    openModal(
      `Past chats · ${shortPath(projectPath)}`,
      sessions.length
        ? sessions.map((s) => ({
            label: s.title ?? s.preview ?? s.id.slice(0, 8),
            sub: `${new Date(s.mtime).toLocaleString()}${live[s.id] ? ' · already open' : ''}`,
            check: Boolean(live[s.id]),
            onclick: live[s.id]
              ? () => selectChat(live[s.id])
              : () =>
                  sendTo(hostKey(_host), {
                    type: 'open_session',
                    projectPath,
                    sessionId: s.id,
                    permissionMode: $('permission-mode').value,
                  }),
          }))
        : [{ label: 'no saved sessions', muted: true }]
    );
  },

  share_result({ emails }) {
    if (!$('share-panel').hidden) renderShares(emails);
  },

  server_restarting({ _host } = {}) {
    $('conn-dot').classList.remove('on');
    restarting.set(hostKey(_host), Date.now());
  },

  settings({ userName, projectsRoot, permJudge, subagentCleanup, relay, claudeAuth, profiles, profile, defaultProfile, serverMode, cli, pending, _host }) {
    const opening = $('host-settings').hidden || settingsHost !== hostKey(_host);
    // these belong to the computer that answered, not to the app: with several
    // hosts connected, saving them anywhere else configures a stranger
    settingsHost = hostKey(_host);
    $('host-settings-title').textContent =
      knownHosts.find((h) => h.id === settingsHost)?.name ?? 'This computer';
    $('set-username').value = userName ?? '';
    $('set-root').value = projectsRoot ?? '';
    // an older host does not know the setting: the row would be a switch wired to nothing
    $('perm-judge-label').hidden = permJudge === undefined;
    $('set-perm-judge').checked = permJudge !== false;
    $('subagents-block').hidden = subagentCleanup === undefined;
    $('set-subagents-daily').checked = subagentCleanup === true;
    // Switching accounts asks the host all over again, and the answer comes back
    // here — into a panel that is already open and may have half an instruction
    // typed into it. Only an opening refills the text.
    if ($('host-settings').hidden) $('set-prompt').value = hostStates.get(settingsHost)?.hostPrompt ?? '';
    renderRelayStatus(relay);
    renderAuthProfiles(profiles ?? [], profile, defaultProfile);
    // What takes the host a while to find out comes later, in settings_part. A host
    // from before that sends everything here and names nothing as pending. Switching
    // accounts changes only the account: the other rows keep what they say meanwhile.
    const awaited = (part) => pending?.includes(part);
    renderClaudeAuth(claudeAuth, awaited('claudeAuth'));
    if (!awaited('serverMode')) renderServerMode(serverMode);
    else if (opening) renderServerMode({ ready: false, reason: 'checking…', checking: true });
    if (!awaited('cli')) renderCli(cli);
    else if (opening) renderCli({ checking: true });
    if (opening) renderSubagents(null);
    $('host-settings').hidden = false;
  },

  settings_part({ part, value, profile, _host }) {
    if (hostKey(_host) !== settingsHost) return; // the panel has moved on to another computer
    if (part === 'claudeAuth' && profile === authProfile) renderClaudeAuth(value);
    else if (part === 'serverMode') renderServerMode(value);
    else if (part === 'cli') renderCli(value);
    else if (part === 'subagents') renderSubagents(value ?? { failed: true });
  },

  cli_update({ state, text }) {
    const line = $('cli-status');
    const button = $('cli-update');
    if (state === 'running') {
      button.disabled = true;
      button.textContent = 'Updating…';
      line.className = '';
      line.textContent = text;
      return;
    }
    if (state === 'done') {
      button.hidden = true;
      line.className = 'ok';
      line.textContent = `CLI ${text}`;
      return;
    }
    button.disabled = false;
    button.textContent = 'Retry';
    line.className = 'warn';
    line.textContent = text;
  },

  claude_login_url({ url }) {
    const link = $('claude-login-link');
    link.href = url;
    $('claude-login-flow').hidden = false;
    $('claude-login-btn').textContent = 'Start over';
  },

  claude_auth({ status, profile }) {
    // a login that finished for another account must not relabel the one on screen
    if (profile && profile !== authProfile) return;
    renderClaudeAuth(status);
    $('claude-login-flow').hidden = true;
    $('claude-login-btn').textContent = 'Sign in to Claude';
    $('claude-login-code').value = '';
  },

  /** A new account exists but is signed out — take the person straight to signing in. */
  profile_created({ profile }) {
    authProfile = profile;
    sendTo(settingsTarget(), { type: 'claude_login_start', profile });
  },

  /** Said in the project's settings panel, which is where the button was pressed. */
  project_chats_restarted({ now, later }) {
    if ($('prompt-panel').hidden) return;
    const parts = [];
    if (now) parts.push(`${now} restarted — each starts afresh with its next message`);
    if (later) parts.push(`${later} busy, will restart when the current turn ends`);
    $('prompt-note').textContent = parts.join('; ') || 'Nothing was running: every chat already starts afresh.';
  },

  /** Off the list; show the default account's block again. */
  profile_deleted() {
    sendTo(settingsTarget(), { type: 'get_settings' });
  },

  relay_status(relay) {
    renderRelayStatus(relay);
  },

  device_approved() {
    const node = $('relay-status');
    if (node) node.textContent = 'device approved ✓ — reload the page on it';
  },

  error({ message, inResponseTo }) {
    // an extension's trouble is shown in its own panel, or nowhere if that is closed
    if (inResponseTo?.startsWith('ext_')) return extError(message);
    if (inResponseTo === 'upload_file') return failUploads(message); // the attachment reports it
    // an error for something done inside the document viewer must show up there,
    // not as a banner in a chat feed nobody is looking at — and never as a
    // modal alert(), which reads as the whole app freezing
    if (inResponseTo?.includes('comment') || inResponseTo === 'read_artifact' || inResponseTo === 'open_doc_link') {
      docComments.showError(message);
      return;
    }
    // the refusal to sign out belongs next to the button that offered to
    // — the settings panel is open and covering any banner behind it
    if (inResponseTo === 'server_mode') {
      renderServerMode({ ready: false, reason: message });
      return;
    }
    if (activeChatId) appendTo(activeChatId, el('div', 'error-banner', `error: ${message}`));
    else alert(message);
  },
};

// ---------- chat model ----------

function getChat(chatId, projectPath) {
  if (!chats.has(chatId)) {
    const feedEl = document.createElement('div');
    feedEl.style.display = 'contents';
    chats.set(chatId, {
      projectPath: projectPath ?? '',
      title: null,
      status: 'idle',
      feedEl,
      streamEl: null,
      streamText: '',
      chips: new Map(),
      subagents: new Map(),
      historyRequested: false,
    });
  }
  const chat = chats.get(chatId);
  if (projectPath) chat.projectPath = projectPath;
  return chat;
}

function requestHistory(chatId) {
  const chat = getChat(chatId);
  if (chat.historyRequested) return;
  chat.historyRequested = true;
  // A request can be lost without a word: the relay drops whatever is addressed
  // to a host whose tunnel is reconnecting at that moment. Asked once and never
  // again, the chat then showed only what arrived live after it — one message on
  // an empty screen. So until the history is here, keep asking.
  clearTimeout(chat.historyRetry);
  chat.historyRetry = setTimeout(() => {
    if (chat.historyLoaded || chatId !== activeChatId) return;
    chat.historyRequested = false;
    requestHistory(chatId);
  }, 4000);
  // paint the cached transcript while the real one travels from the host
  if (!chat.feedEl.childElementCount && !chat.fromCache) {
    const cached = cachedTranscript(chatId);
    if (cached) {
      chat.fromCache = true;
      for (const m of cached) renderSdkMessage(chatId, m, true);
      if (chatId === activeChatId) scrollToBottomSettled();
    }
  }
  sendTo(chatHostId(chatId), { type: 'history', chatId, tools: !$('hide-tools').checked });
}

function selectChat(chatId) {
  // the draft belongs to the chat: save the current one, restore the new one
  if (activeChatId && chats.has(activeChatId)) {
    const prev = chats.get(activeChatId);
    // a half-typed secret is not a draft: it would come back as ordinary text
    prev.draftText = secretMode ? '' : $('input').value;
    prev.draftAtt = attachments.slice();
  }
  setSecretMode(false);
  activeChatId = chatId;
  localStorage.setItem('lastChat', chatId);
  const chat = getChat(chatId);
  if (chat.sessionId) localStorage.setItem('lastSession', chat.sessionId);
  // an empty composer we remembered is not a reason to forget a saved draft:
  // clearing the box clears both copies anyway, so falling back is safe
  const best = bestDraft(chatId);
  $('input').value = chat.draftText || best?.text || '';
  chat.cards ??= best?.cards ?? [];
  editingCardId = null;
  // resize the box directly: firing a synthetic input event here made opening a
  // chat look like typing, which saved an empty draft over the real one
  autoGrowInput($('input'));
  attachments.length = 0;
  attachments.push(...(chat.draftAtt ?? []));
  renderAttachments();
  feedHost.innerHTML = '';
  feedHost.append(chat.feedEl);
  renderDraftCards();
  requestHistory(chatId);
  $('chat-title').textContent = `${shortPath(chat.projectPath)} · ${chat.title ?? chatId.slice(0, 8)}`;
  if (chat.mode) setModeSelect(chat.mode);
  renderMeta(chat);
  renderLimits(); // the account changes with the project, and with it the numbers
  requestExtensions(chatId);
  // Nothing known about this account yet — ask, instead of showing an empty
  // widget. Never on someone else's machine: how much of the owner's allowance
  // is left is not a guest's business, the host says so, and the refusal landed
  // in the guest's feed as a red banner the moment they opened a chat —
  // "only the host owner can do that", about something they never did.
  {
    const { hostId, profile } = activeAccount();
    const theirs = hostStates.get(hostKey(hostId))?.guest;
    if (!theirs && !limitsByHost.get(hostId)?.[profile]) sendTo(hostId, { type: 'get_limits' });
  }
  updateComposerButtons(chat.status);
  renderActivity(chat); // the strip belongs to this chat, not to the one we left
  document.querySelectorAll('.chat-item').forEach((n) => n.classList.toggle('active', n.dataset.chatId === chatId));
  const cur = chats.get(chatId);
  // host controls stay hidden while we are looking at someone else's chat
  applyGuestView();
  reportFocus();
  chatThreads.chatSwitched(chatId);
  cur.unread = 0;
  updateChatItem(chatId);
  updateTabState();
  syncHeaderSelects(cur);
  closeSidebar();
  // the box is not focused on opening a chat: with the cursor outside it, double
  // space starts dictation and double Enter sends the dictated draft right away
  if (document.activeElement === $('input')) $('input').blur();
  scrollToBottomSettled();
}

/** 'claude-opus-5-5' -> 'opus'. The family, which is what the selector offers. */
function modelFamily(model) {
  return (model ?? '').replace(/^claude-/, '').replace(/-[\d.]+.*$/, '');
}

/** Which row of the offered list the chat is currently running, if any of them. */
function modelRowFor(models, model) {
  if (!model) return null;
  const family = modelFamily(model);
  return (
    models.find((m) => m.value === model || m.resolvedModel === model) ??
    models.find((m) => m.value === family) ??
    null
  );
}

// The list of models comes from the host, which asks the CLI, which asks the
// account — so a model released this morning appears on its own, and one this
// account cannot reach is not offered. The four written into the page are what
// shows until that answer arrives.
let modelOptionsKey = '';

function fillModelOptions(rows) {
  const key = rows.map((m) => `${m.value} ${m.displayName}`).join('|');
  if (key === modelOptionsKey) return;
  modelOptionsKey = key;
  const select = $('model-select');
  select.innerHTML = '';
  for (const m of [{ value: '', displayName: 'model' }, ...rows]) {
    const option = el('option', '', m.displayName || m.value);
    option.value = m.value;
    select.append(option);
  }
}

function syncHeaderSelects(chat) {
  const select = $('model-select');
  const models = chat.models ?? null;
  if (models) {
    const row = modelRowFor(models, chat.model);
    // A resumed chat can be running something the list no longer offers. Naming
    // it anyway beats an empty selector, which would say nothing at all about
    // what the chat is answering with.
    const stray = chat.model && !row ? [{ value: chat.model, displayName: modelFamily(chat.model) || chat.model }] : [];
    fillModelOptions([...stray, ...models]);
    select.value = row ? row.value : (chat.model ?? '');
  } else {
    const family = modelFamily(chat.model);
    select.value = ['fable', 'opus', 'sonnet', 'haiku'].includes(family) ? family : '';
  }
  // The selector names a family; the version behind it is the thing that changes
  // under you, so it is spelled out here rather than left to be guessed.
  select.title = chat.model ? `Chat model: ${chat.model}` : 'Chat model';
  // the effective effort comes from the server in chat_meta (override or host default)
  $('effort-select').value = ['low', 'medium', 'high', 'xhigh', 'max'].includes(chat.effort) ? chat.effort : '';
}

// ---------- rendering SDK messages ----------

function renderSdkMessage(chatId, msg, fromCache = false) {
  const chat = getChat(chatId);
  // a message tagged with a chat thread belongs there, not in the feed
  if (msg.chatThread) {
    // a bubble may already be growing here from tokens that arrived before the
    // tag did — it is the thread's answer, so it must not stay in the feed
    dropStream(chat);
    if (msg.type === 'stream_event') return; // the thread shows a spinner, not tokens
    if (!fromCache) (chat.msgs ??= []).push(msg);
    chatThreads.absorb(chatId, msg);
    return;
  }
  // turns that answer a comment thread stay out of the feed — that conversation
  // lives in the document. A dim one-liner marks the spot for transcript replays.
  if (isThreadTurn(msg)) {
    if (msg.type === 'user' && !hasToolResultBlock(msg)) {
      chat.feedEl.append(el('div', 'thread-note', '💬 a service request — its reply lives outside the feed'));
    }
    return;
  }
  if (!fromCache && msg.type !== 'stream_event') {
    (chat.msgs ??= []).push(msg);
    if (chat.msgs.length > TRANSCRIPT_KEEP * 2) chat.msgs.splice(0, chat.msgs.length - TRANSCRIPT_KEEP);
    if (msg.type === 'result' && chatId === activeChatId) cacheTranscript(chatId);
  }

  if (msg.type === 'stream_event') {
    const ev = msg.event;
    if (msg.parent_tool_use_id !== null || ev.type !== 'content_block_delta') return;
    const kind = ev.delta?.type === 'text_delta' ? 'text' : ev.delta?.type === 'thinking_delta' ? 'think' : null;
    if (!kind) return;
    if (!chat.streamEl || chat.streamKind !== kind) {
      // thinking → text transition (or the other way round): a new bubble
      if (chat.streamEl && chat.streamKind === 'think') chat.streamEl.remove();
      chat.streamEl = el(
        'div',
        `msg msg-assistant streaming${kind === 'think' ? ' thinking' : ' md-body'}`,
        ''
      );
      chat.streamText = '';
      chat.streamKind = kind;
      chat.feedEl.append(chat.streamEl);
    }
    chat.streamText += kind === 'text' ? ev.delta.text : ev.delta.thinking;
    // thinking stays plain — it is a stream of consciousness, not a document
    if (kind === 'think') chat.streamEl.textContent = chat.streamText;
    else paintStream(chat);
    followStream(chat);
    return;
  }

  // the host speaking for itself — the automatic permission check, for one
  if (msg.type === 'remaude_notice') {
    chat.feedEl.append(el('div', 'host-notice', msg.text));
    scrollToBottom();
    return;
  }

  const isSub = msg.parent_tool_use_id !== null && msg.parent_tool_use_id !== undefined;

  if (msg.type === 'assistant') {
    if (isSub) return renderSubagent(chat, msg);
    dropStream(chat);
    if (msg.error === 'authentication_failed') {
      chat.feedEl.append(
        el('div', 'error-banner', 'The host is signed out of Claude. Sign in again: ⚙ settings → “Sign in to Claude”.')
      );
    }
    for (const block of msg.message?.content ?? []) {
      if (block.type === 'text' && block.text.trim()) {
        const node = el('div', 'msg msg-assistant md-body', '');
        node.innerHTML = mdToHtml(block.text);
        // no tooltip on the text itself: it pops up over what you are reading
        node.append(el('span', 'msg-time', fmtTime(msg.timestamp)));
        const copyBtn = el('button', 'copy-btn', '⧉');
        copyBtn.title = 'copy as markdown';
        const source = block.text;
        copyBtn.onclick = () => {
          navigator.clipboard.writeText(source);
          copyBtn.textContent = '✓';
          setTimeout(() => (copyBtn.textContent = '⧉'), 1200);
        };
        node.append(copyBtn);
        // an answer can be replied to in a thread; the anchor is its transcript uuid
        if (msg.uuid) {
          chatThreads.registerAnchor(chatId, msg.uuid, block.text);
          chatThreads.decorate(chatId, node, msg.uuid);
        }
        chat.feedEl.append(node);
      } else if (block.type === 'thinking' && block.thinking?.trim()) {
        // Real reasoning arrives empty. What has words in it is the line the
        // model wrote to the reader between two tool calls (see owed-reply.js).
        const node = el('div', 'msg msg-assistant md-body aside', '');
        node.innerHTML = mdToHtml(block.thinking.trim());
        node.append(el('span', 'msg-time', fmtTime(msg.timestamp)));
        chat.feedEl.append(node);
      } else if (block.type === 'tool_use') {
        // even with tools hidden, something has to say the work is moving
        chat.activity = toolSummary(block);
        if (chatId === activeChatId) renderActivity(chat);
        const chip = makeChip(`${block.name}`, JSON.stringify(block.input, null, 2).slice(0, 4000));
        chat.chips.set(block.id, chip);
        chat.feedEl.append(chip);
      }
    }
    scrollToBottom();
    return;
  }

  if (msg.type === 'user') {
    if (isSub) return renderSubagent(chat, msg);
    const content = msg.message?.content;
    if (Array.isArray(content) && content.some((b) => b.type === 'tool_result')) {
      for (const block of content) if (block.type === 'tool_result') attachToolResult(chat, block);
      return;
    }
    // the host has it — the copy we were holding on to is no longer needed
    if (msg.localId && chat.pendingSend?.localId === msg.localId) chat.pendingSend = null;
    // an ordinary user message; already on screen if we drew it optimistically
    if (msg.localId && chat.feedEl.querySelector(`[data-local-id="${msg.localId}"]`)) return;
    // belt and braces: the same text may come back without our localId (host
    // restart, transcript tail, a second delivery path). Adopt the optimistic
    // bubble instead of stacking a copy under it.
    const plainText =
      typeof content === 'string'
        ? content
        : (content ?? [])
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join('');
    if (plainText) {
      for (const prev of chat.feedEl.querySelectorAll('.msg-user[data-pending-text]')) {
        if (prev.dataset.pendingText !== plainText) continue;
        delete prev.dataset.pendingText;
        if (msg.author && !prev.querySelector('.msg-author'))
          prev.prepend(el('div', 'msg-author', msg.author)); // the echo knows who sent it
        return;
      }
    }
    // somebody else in the same chat: the same bubble, the other side
    const bubble = el('div', `msg msg-user${messageIsMine(msg, chat.hostId) ? '' : ' msg-them'}`, '');
    if (msg.localId) bubble.dataset.localId = msg.localId;
    // ours until the echo confirms it; the echo then matches by this text
    if (msg.localId && !msg.author && plainText) bubble.dataset.pendingText = plainText;
    if (msg.author) bubble.append(el('div', 'msg-author', msg.author));
    if (typeof content === 'string') bubble.append(document.createTextNode(content));
    else
      for (const block of content ?? []) {
        if (block.type === 'text') bubble.append(document.createTextNode(block.text));
        if (block.type === 'image' && block.source?.type === 'base64') {
          const img = document.createElement('img');
          img.src = `data:${block.source.media_type};base64,${block.source.data}`;
          bubble.append(img);
        }
      }
    bubble.append(el('span', 'msg-time', fmtTime(msg.timestamp)));
    chat.feedEl.append(bubble);
    scrollToBottom();
    return;
  }

  if (msg.type === 'result') {
    dropStream(chat);
    const meta = el('div', 'msg-meta', `${(msg.duration_ms / 1000).toFixed(1)}s`);
    if (msg.total_cost_usd != null)
      meta.title = `estimated API equivalent: $${msg.total_cost_usd.toFixed(2)} — not charged on a subscription; real usage is in the limits widget`;
    chat.feedEl.append(meta);
    scrollToBottom();
  }
}

/**
 * Does this message belong to a comment-thread turn? Live messages carry the
 * host's threadRef tag; ones replayed from a transcript are recognised by the
 * `[remaude:` marker that thread prompts and replies start with.
 */
function isThreadTurn(msg) {
  if (msg.threadRef) return true;
  if (msg.type !== 'user' && msg.type !== 'assistant') return false;
  const content = msg.message?.content;
  const text =
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join('')
        : '';
  return text.trimStart().startsWith('[remaude:');
}

function hasToolResultBlock(msg) {
  const content = msg.message?.content;
  return Array.isArray(content) && content.some((b) => b.type === 'tool_result');
}

/** A short "what is happening right now" line for the activity strip. */
function toolSummary(block) {
  const i = block.input ?? {};
  const file = (p) => String(p).split(/[\\/]/).pop();
  switch (block.name) {
    case 'Read':
    case 'Write':
    case 'Edit':
      return `${block.name} · ${file(i.file_path ?? '')}`;
    case 'Bash':
    case 'PowerShell':
      return `${block.name} · ${String(i.description ?? i.command ?? '').slice(0, 60)}`;
    case 'Grep':
    case 'Glob':
      return `${block.name} · ${String(i.pattern ?? '').slice(0, 40)}`;
    case 'Agent':
      return `Agent · ${String(i.description ?? '').slice(0, 50)}`;
    case 'WebFetch':
    case 'WebSearch':
      return `${block.name} · ${String(i.url ?? i.query ?? '').slice(0, 50)}`;
    default:
      return block.name;
  }
}

function renderActivity(chat) {
  const busy = chat?.status === 'thinking' || chat?.status === 'waiting_permission';
  // the chat's own work comes first; background work shows only while it is idle
  const background = !busy && chat?.status === 'idle' ? backgroundShown(chat) : [];
  const strip = $('activity');
  strip.hidden = !busy && !background.length;
  strip.classList.toggle('background', !busy && background.length > 0);
  if (busy)
    $('activity-text').textContent =
      chat.status === 'waiting_permission' ? 'waiting for your permission' : (chat.activity ?? 'thinking…');
  else if (background.length)
    $('activity-text').textContent = `background: ${background.length} — ${background.map((t) => t.description || t.type).join(', ')}`;
}

/**
 * The session's background tasks worth a line of their own. An agent already
 * shown as a subagent row is left out; one with no row — resumed by a message
 * after a restart, when the host never saw it start — is shown here, or it is
 * shown nowhere.
 */
function backgroundShown(chat) {
  const rows = new Set((chat?.agents ?? []).filter((a) => a.status === 'running').map((a) => a.label));
  return (chat?.background ?? []).filter((t) => !(/agent/i.test(t.type ?? '') && rows.has(t.description)));
}

const isAgentTask = (t) => /agent/i.test(t.type ?? '');
const isWorkflowTask = (t) => /workflow/i.test(t.type ?? '');
const openCommands = new Set(); // chatIds whose background commands are unfolded in the sidebar

/**
 * Sidebar rows for the background tasks. Agents and workflows get a line each.
 * Commands are builds, tests and waits, a dozen at a time under a busy chat, and
 * they buried the agents: two or more fold into one line that a click opens.
 */
function backgroundRows(chatId, tasks) {
  const rowOf = (t) => {
    const row = el('div', 'agent-item', '');
    row.append(el('span', 'status-dot background', ''));
    const icon = isWorkflowTask(t) ? '⚙' : isAgentTask(t) ? '◆' : '▸';
    row.append(el('span', 'agent-label', `${icon} ${t.description || t.type}`));
    row.title = [t.type, t.description].filter(Boolean).join(' · ');
    return row;
  };
  const isCommand = (t) => !isAgentTask(t) && !isWorkflowTask(t);
  const commands = tasks.filter(isCommand).map(rowOf);
  const rows = tasks.filter((t) => !isCommand(t)).map(rowOf);
  if (commands.length < 2) return [...rows, ...commands];

  const fold = el('div', 'agent-item commands-fold', '');
  const label = el('span', 'agent-label', '');
  fold.append(el('span', 'status-dot background', ''), label);
  fold.setAttribute('role', 'button');
  fold.tabIndex = 0;
  const show = () => {
    const open = openCommands.has(chatId);
    label.textContent = `${open ? '▾' : '▸'} ${commands.length} commands`;
    fold.title = open ? 'hide the background commands' : 'show the background commands';
    fold.setAttribute('aria-expanded', String(open));
    for (const row of commands) row.hidden = !open;
  };
  fold.onclick = () => {
    if (!openCommands.delete(chatId)) openCommands.add(chatId);
    show();
  };
  fold.onkeydown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    fold.onclick();
  };
  for (const row of commands) row.classList.add('command-item');
  show();
  return [...rows, fold, ...commands];
}

/** Any background task at all keeps an idle chat from looking finished. */
function hasBackground(chat) {
  return (chat?.background ?? []).length > 0;
}

/**
 * An answer being typed is markdown too — showing it raw until the last token
 * lands makes half a reply look like a mistake. Re-rendering on every token
 * would be silly, so this repaints on a frame and no faster than the eye
 * follows; a long answer gets a longer leash.
 */
function paintStream(chat) {
  if (chat.streamPending) return;
  chat.streamPending = true;
  requestAnimationFrame(() => {
    chat.streamPending = false;
    if (!chat.streamEl || chat.streamKind !== 'text') return;
    const since = Date.now() - (chat.streamPaintedAt ?? 0);
    const leash = chat.streamText.length > 20_000 ? 250 : 60;
    if (since < leash) {
      setTimeout(() => paintStream(chat), leash - since); // the tail must not be left unpainted
      return;
    }
    chat.streamPaintedAt = Date.now();
    chat.streamEl.innerHTML = mdToHtml(closeDanglingFence(chat.streamText));
    scrollToBottom(); // the text just grew: follow it, if we are following at all
  });
}

/** The feed follows an answer as it is written — unless you have scrolled away from it. */
function followStream(chat) {
  if (chat.streamEl) scrollToBottom();
}

/** Mid-stream a code fence is usually still open; closing it keeps the block a block. */
function closeDanglingFence(text) {
  return (text.match(/```/g) ?? []).length % 2 ? text + '\n```' : text;
}

function dropStream(chat) {
  chat.streamEl?.remove();
  chat.streamEl = null;
  chat.streamText = '';
  chat.streamKind = null;
}

function makeChip(title, body) {
  const chip = document.createElement('details');
  chip.className = 'chip';
  const summary = el('summary', '', title);
  chip.append(summary);
  if (body) chip.append(el('pre', '', body));
  return chip;
}

function attachToolResult(chat, block) {
  const chip = chat.chips.get(block.tool_use_id);
  const target = chip ?? chat.feedEl.appendChild(makeChip('result', ''));
  if (!chip) chat.chips.set(block.tool_use_id, target);
  // history carries stubs only — the real payload is fetched when the chip opens
  if (block.lazy) {
    target.dataset.lazy = block.tool_use_id;
    return;
  }
  const wrap = el('div', 'result-block', '');
  const content = block.content;
  if (typeof content === 'string') wrap.append(el('pre', '', content.slice(0, 4000)));
  else
    for (const b of content ?? []) {
      if (b.type === 'text') wrap.append(el('pre', '', b.text.slice(0, 4000)));
      if (b.type === 'image' && b.source?.type === 'base64') {
        const img = document.createElement('img');
        img.src = `data:${b.source.media_type};base64,${b.source.data}`;
        wrap.append(img);
      }
    }
  target.append(wrap);
}

function renderSubagent(chat, msg) {
  const pid = msg.parent_tool_use_id;
  if (!chat.subagents.has(pid)) {
    const group = makeChip(`subagent ${pid.slice(-6)}`, '');
    chat.subagents.set(pid, group);
    // if there is an Agent-tool chip, put it next to that one, otherwise at the end
    chat.feedEl.append(group);
  }
  const group = chat.subagents.get(pid);
  const text = (msg.message?.content ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
  if (text.trim()) group.append(el('pre', '', `[${msg.type}] ${text.slice(0, 2000)}`));
}

// ---------- list modal ----------

/** @param input optional {placeholder, onSubmit} row under the list (e.g. a manual path) */
function openModal(title, items, input = null) {
  $('picker-title').textContent = title;
  const form = $('picker-form');
  form.hidden = !input;
  if (input) {
    $('picker-input').placeholder = input.placeholder ?? '';
    $('picker-input').value = '';
    form.onsubmit = (e) => {
      e.preventDefault();
      const value = $('picker-input').value.trim();
      if (!value) return;
      $('picker').hidden = true;
      input.onSubmit(value);
    };
  }
  const list = $('picker-list');
  list.innerHTML = '';
  for (const it of items) {
    const item = el('div', `picker-item${it.muted ? ' muted' : ''}${it.check ? ' added' : ''}`, '');
    item.append(el('div', '', it.label));
    if (it.sub) item.append(el('div', 'picker-sub', it.sub));
    if (it.onclick)
      item.onclick = () => {
        $('picker').hidden = true;
        it.onclick();
      };
    list.append(item);
  }
  $('picker').hidden = false;
}

// ---------- sidebar ----------

function renderSidebar() {
  // Mid-drag the sidebar must hold still: a redraw replaces the row under the
  // pointer, and with other chats busy that happens several times a second.
  if (sidebarDrag.active) {
    sidebarDrag.stale = true;
    return;
  }
  applyGuestView(); // hosts come and go — with them the answer to "is this window a guest's"
  const root = $('projects');
  root.innerHTML = '';
  // own hosts first, then other people's, each as its own section
  const sections = [...hostStates.entries()].sort(
    (a, b) => Number(a[1].guest) - Number(b[1].guest) || a[0].localeCompare(b[0])
  );
  for (const [hostId, hostState] of sections) {
    const meta = knownHosts.find((h) => h.id === hostId);
    // shared hosts are labelled by their owner's email, own ones by machine name
    const label = hostState.guest ? (meta?.owner ?? 'shared') : (meta?.name ?? 'this computer');
    const head = el('div', `host-head${hostState.guest ? ' guest' : ''}`, '');
    head.append(el('span', 'host-name', label));
    if (!editMode && !hostState.guest) {
      // same shape as "+ new chat" inside a project, one level up
      const actions = el('span', 'host-actions', '');
      const btnAdd = el('button', '', '+');
      btnAdd.title = 'add project';
      btnAdd.onclick = (e) => {
        e.stopPropagation();
        sendTo(hostId, { type: 'list_root' });
      };
      const btnShare = el('button', '', '🔗');
      btnShare.title = 'share this whole computer';
      btnShare.onclick = (e) => {
        e.stopPropagation();
        openShare(
          { host: true, hostId },
          'Host access',
          'A guest can write into every chat on this machine, and chats run in bypass — that is command execution on your computer under your account. Share a host only with someone you trust that far.'
        );
      };
      // ⚙ is settings at both levels: a project's on its row, a machine's here —
      // and a machine's instructions are part of its settings, not a panel of
      // their own next to them.
      const btnSettings = el('button', '', '⚙');
      btnSettings.title = 'settings of this computer';
      btnSettings.onclick = (e) => {
        e.stopPropagation();
        openHostSettings(hostId);
      };
      actions.append(btnAdd, btnSettings, btnShare);
      head.append(actions);
    }
    if (editMode && !hostState.guest && meta) {
      head.dataset.sortId = hostId;
      makeDraggable(head, 'host', (ids) => hostApi('order', { ids }).catch((e) => alert(e.message)));
      head.append(
        editActions({
          onRename: async () => {
            const name = prompt('Host name:', meta.name ?? '');
            if (name?.trim()) await hostApi('rename', { hostId, name: name.trim() }).catch((e) => alert(e.message));
          },
          onDelete: async () => {
            if (!confirm(`Unpair “${meta.name ?? hostId}”? That machine will need a new invite link.`)) return;
            await hostApi('delete', { hostId }).catch((e) => alert(e.message));
          },
          deleteTitle: 'unpair this computer',
        })
      );
    }
    root.append(head);
    renderHostProjects(root, hostId, hostState);
  }
  renderAddHost($('sidebar-footer'));
}

function renderHostProjects(root, hostId, hostState) {
  for (const p of hostState.projects) {
    const proj = el('div', 'project', '');
    proj.dataset.projectPath = p.path;
    proj.dataset.hostId = hostId;

    const head = el('div', 'project-head', '');
    const name = el('span', 'project-name', p.name ?? p.path.split(/[\\/]/).filter(Boolean).pop());
    name.title = p.path;
    proj.append(head);
    if (editMode && !hostState.guest) {
      proj.dataset.sortId = p.path;
      makeDraggable(proj, `projects-${hostId}`, (paths) => sendTo(hostId, { type: 'reorder_projects', paths }));
      head.append(
        name,
        editActions({
          onRename: () => {
            const label = prompt('Project name (display only):', p.name ?? '');
            if (label !== null) sendTo(hostId, { type: 'rename_project', path: p.path, name: label });
          },
          onDelete: () => {
            if (confirm(`Remove “${shortPath(p.path)}” from the sidebar? Nothing is deleted on disk.`))
              sendTo(hostId, { type: 'close_project', path: p.path });
          },
          deleteTitle: 'remove project from the sidebar',
        })
      );
    } else if (!hostState.guest) {
      const actions = el('span', 'project-actions', '');
      const btnNew = el('button', '', '+');
      btnNew.title = 'new chat';
      btnNew.onclick = () =>
        sendTo(hostId, { type: 'create_chat', projectPath: p.path, permissionMode: $('permission-mode').value });
      const btnOld = el('button', '', '⏳');
      btnOld.title = 'past chats';
      btnOld.onclick = () => sendTo(hostId, { type: 'list_sessions', projectPath: p.path });
      const btnFiles = el('button', '', '📁');
      btnFiles.title = 'project files';
      btnFiles.onclick = (e) => {
        e.stopPropagation();
        openExplorer(hostId, p.path, null);
      };
      const btnShare = el('button', '', '🔗');
      btnShare.title = 'share the whole project';
      btnShare.onclick = (e) => {
        e.stopPropagation();
        openShare(
          { projectPath: p.path, hostId },
          `Project access · ${shortPath(p.path)}`,
          'Guests see every chat in this project, including ones created later, and may start new chats here.'
        );
      };
      const btnPrompt = el('button', '', '⚙');
      btnPrompt.title = 'project settings';
      btnPrompt.onclick = (e) => {
        e.stopPropagation();
        openPrompt(
          { projectPath: p.path, hostId, profile: p.profile ?? '', autoCloseHours: p.autoCloseHours ?? null },
          `Project · ${p.name ?? shortPath(p.path)}`,
          'Added to the prompt of every chat in this project. It is kept on the host, not in the folder — so put here only what cannot be committed. Anything the project owns belongs in its CLAUDE.md, where it is visible in git and works without remaude.',
          p.prompt ?? '',
          hostState
        );
      };
      // no delete outside edit mode: removing things is what edit mode is for
      actions.append(btnNew, btnOld, btnFiles, btnPrompt, btnShare);
      head.append(name, actions);
    } else {
      head.append(name);
      // Someone else's project, and the host has said this guest may start chats
      // in it. It sends that permission in the snapshot and has always honoured
      // it; the sidebar simply never drew the button, so a whole shared project
      // was read-only for no reason.
      if (p.canCreate) {
        const actions = el('span', 'project-actions guest-ok', '');
        const btnNew = el('button', '', '+');
        btnNew.title = 'new chat';
        // no permission mode from here: the host pins a guest's chats to "ask"
        btnNew.onclick = () => sendTo(hostId, { type: 'create_chat', projectPath: p.path });
        actions.append(btnNew);
        head.append(actions);
      }
    }

    const filter = $('search').value.trim().toLowerCase();
    let visibleChats = 0;
    for (const c of p.chats) {
      const chat = getChat(c.id, p.path);
      chat.hostId = hostId;
      chat.title = c.title;
      chat.sessionId = c.sessionId;
      if (c.model) chat.model = c.model;
      if (c.effort) chat.effort = c.effort; // a reload has only the snapshot to go on
      if (c.permissionMode) chat.mode = c.permissionMode;
      if (c.background) chat.background = c.background;
      const labelText = c.title ?? (c.sessionId ? c.id.slice(0, 8) : 'new');
      if (filter && !labelText.toLowerCase().includes(filter) && !p.path.toLowerCase().includes(filter)) continue;
      visibleChats++;

      const item = el('div', 'chat-item', '');
      item.dataset.chatId = c.id;
      const status = chat.status ?? c.status; // live status wins over the snapshot
      if (status === 'sleeping') item.classList.add('sleeping');
      // idle with work still running in the background is not "done": its own
      // colour. Thinking and waiting win — the chat's own work comes first.
      const shownStatus = status === 'idle' && hasBackground(chat) ? 'background' : status;
      const dot = el('span', `status-dot ${shownStatus}`, '');
      const label = el('span', 'chat-label', labelText);
      item.append(dot, label);

      if (chat.unread) {
        item.classList.add('unread');
        item.append(el('span', 'unread-badge', String(chat.unread)));
      }

      if (editMode && !hostState.guest) {
        item.dataset.sortId = c.id;
        makeDraggable(
          item,
          `chats-${p.path}`,
          (chatIds) => sendTo(hostId, { type: 'reorder_chats', projectPath: p.path, chatIds }),
          // dropped on another project of this host: a copy goes there, this one stays
          (projectPath, beforeChatId) => sendTo(hostId, { type: 'copy_chat', chatId: c.id, projectPath, beforeChatId })
        );
        item.append(
          editActions({
            onRename: () => {
              const name = prompt('Chat name:', c.title ?? '');
              if (name?.trim()) sendTo(hostId, { type: 'rename_chat', chatId: c.id, title: name.trim() });
            },
            onDelete: () => {
              if (confirm('Close this chat? The session stays — reopen it via “past chats”.'))
                sendTo(hostId, { type: 'hide_chat', chatId: c.id });
            },
            deleteTitle: 'close chat (the session stays on disk)',
            pinned: c.pinned,
            onPin: (pinned) => sendTo(hostId, { type: 'pin_chat', chatId: c.id, pinned }),
          })
        );
      }

      if (c.id === activeChatId) item.classList.add('active');
      // in edit mode a tap must not navigate — that is the whole point of it
      item.onclick = () => {
        if (!editMode) selectChat(c.id);
      };
      proj.append(item);

      // running subagents, one line each, purely informational
      for (const a of chat.agents ?? []) {
        const row = el('div', 'agent-item', '');
        row.dataset.agentId = a.id;
        row.append(el('span', `status-dot agent-${a.status}`, ''));
        row.append(el('span', 'agent-label', a.label ?? a.type ?? 'agent'));
        const time = el('span', 'agent-time', agentElapsed(a));
        time.dataset.startedAt = a.startedAt;
        time.dataset.status = a.status;
        row.append(time);
        row.title = [a.type, a.status].filter(Boolean).join(' · ');
        proj.append(row);
      }
      // workflows and background commands, the same way
      proj.append(...backgroundRows(c.id, backgroundShown(chat)));
    }
    if (filter && !visibleChats && !p.path.toLowerCase().includes(filter)) continue;
    root.append(proj);
  }
}

/**
 * A saved conversation reads as a conversation: each `## Кто · когда` heading
 * and everything under it becomes the bubble it was in the chat, ours on the
 * right. The transformation happens before the html reaches the viewer, so the
 * comment highlights are re-applied over the same shape.
 */
function chatExportHtml(html) {
  const source = document.createElement('div');
  source.innerHTML = html;
  const out = document.createElement('div');
  let bubble = null;

  for (const node of [...source.children]) {
    const speaker = node.tagName === 'H4' && /^(.+?) · /.test(node.textContent) ? node.textContent : null;
    if (!speaker) {
      (bubble ?? out).append(node);
      continue;
    }
    const [who, ...rest] = speaker.split(' · ');
    const mine = who !== 'Claude'; // the chat feed treats every human the same way
    bubble = el('div', `msg ${mine ? 'msg-user' : 'msg-assistant md-body'}`, '');
    bubble.append(el('div', 'msg-author', who));
    bubble.append(el('span', 'msg-time', rest.join(' · ')));
    out.append(bubble);
  }
  return out.innerHTML;
}

// ---------- links inside documents ----------
// (#section) scrolls this document; a relative path opens another one. Where a
// relative path actually leads is the host's business — only it knows where the
// project ends.

let openDoc = { path: null, hostId: null };

/** The 📥 button says whether this document is already kept in the inbox. */
function setInboxButton(inInbox) {
  const btn = $('doc-inbox');
  btn.textContent = inInbox ? '📥✓' : '📥';
  btn.title = inInbox ? 'in the inbox — press to take it back out' : 'keep this document in the inbox';
  btn.classList.toggle('done', Boolean(inInbox));
}

$('doc-inbox').onclick = () => {
  if (!openDoc.path) return;
  // a press by accident has to be undoable — the same button takes it back out
  const kept = $('doc-inbox').classList.contains('done');
  sendTo(
    openDoc.hostId,
    kept
      ? { type: 'remove_artifact', path: openDoc.path }
      : {
          type: 'add_artifact',
          path: openDoc.path,
          chatId: chatHostId(activeChatId) === openDoc.hostId ? activeChatId : null,
        }
  );
  setInboxButton(!kept);
};

// Reading a long document in a column the width of a chat bubble is a chore;
// full width lets the lines run to the edge and wrap only where they must.
function setDocFull(full) {
  $('doc-viewer').classList.toggle('full', full);
  $('doc-full').textContent = full ? '⛶✓' : '⛶';
  $('doc-full').title = full ? 'back to a narrow column' : 'full width';
  localStorage.setItem('docFull', full ? '1' : '0');
}

$('doc-full').onclick = () => setDocFull(!$('doc-viewer').classList.contains('full'));
setDocFull(localStorage.getItem('docFull') === '1');

$('doc-download').onclick = () => {
  if (openDoc.path) requestDownload(openDoc.hostId, openDoc.path);
};

/** A file named in passing — resolved against the chat's project, not a document. */
function openMentionedDoc(path) {
  const chat = chats.get(activeChatId);
  if (!chat) return;
  sendTo(chatHostId(activeChatId), { type: 'open_doc_link', projectPath: chat.projectPath, href: path });
}

// A file named in a message is the same file whichever shape the naming took —
// a path in backticks or a markdown link pointing at it. Only the first of the
// two was ever wired up here, so a link the chat had just underlined in blue
// did nothing at all when it was tapped.
feedHost.addEventListener('click', (e) => {
  const mention = e.target.closest?.('code.md-path, a.md-doclink');
  if (!mention) return;
  e.preventDefault();
  openMentionedDoc(mention.dataset.path ?? mention.dataset.href);
});

// A picture in markdown, ![map](pics/map.png), names a file the browser cannot
// reach — it lives on the host, maybe behind the relay. So the host sends it,
// found from the document the way a link would be (or from the chat's project,
// for a picture in a message). The comments layer rebuilds the document's html
// from scratch whenever a thread changes, so the pictures are kept here and put
// back each time the markup is replaced.
const docImages = new Map(); // host + base + href -> data URL, or null: not there

function docImageKey(hostId, base, href) {
  return `${hostId}\n${base}\n${href}`;
}

function showDocImage(img) {
  const url = docImages.get(img.dataset.key);
  if (url) {
    img.src = url;
    return;
  }
  // a broken-image icon says nothing; the alt text and the path say what is missing
  const note = document.createElement('span');
  note.className = 'md-img-missing';
  note.textContent = `🖼 ${img.alt || img.dataset.src} — ${img.dataset.src}`;
  img.replaceWith(note);
}

function loadDocImages(root, hostId, base) {
  const [baseKey] = Object.values(base);
  if (!baseKey) return;
  for (const img of root.querySelectorAll('img.md-img[data-src]:not([src])')) {
    const key = docImageKey(hostId, baseKey, img.dataset.src);
    if (img.dataset.key === key) continue; // already asked for
    img.dataset.key = key;
    if (docImages.has(key)) showDocImage(img);
    else sendTo(hostId, { type: 'doc_image', ...base, href: img.dataset.src });
  }
}

new MutationObserver(() => {
  if (openDoc.path) loadDocImages($('doc-body'), openDoc.hostId, { from: openDoc.path });
}).observe($('doc-body'), { childList: true, subtree: true });

new MutationObserver(() => {
  const chat = chats.get(activeChatId);
  if (chat) loadDocImages(feedHost, chatHostId(activeChatId), { projectPath: chat.projectPath });
}).observe(feedHost, { childList: true, subtree: true });

// a picture in a document opens full-screen, the same as one in the feed
$('doc-body').addEventListener('click', (e) => {
  if (!e.target.matches?.('img.md-img[src]')) return;
  lightboxWant = null;
  resetZoom();
  $('lightbox').querySelector('img').src = e.target.src;
  $('lightbox').hidden = false;
});

function scrollToAnchor(anchor) {
  const body = $('doc-body');
  const wanted = String(anchor).toLowerCase();
  const target =
    body.querySelector(`[id="${CSS.escape(wanted)}"]`) ??
    [...body.querySelectorAll('h3, h4, h5')].find((h) => h.id?.toLowerCase() === wanted);
  if (!target) return false;
  // scrollIntoView would scroll the page behind the modal as well
  body.scrollTop += target.getBoundingClientRect().top - body.getBoundingClientRect().top - 12;
  target.classList.add('md-anchor-hit');
  setTimeout(() => target.classList.remove('md-anchor-hit'), 1200);
  return true;
}

$('doc-body').addEventListener(
  'click',
  (e) => {
    const anchor = e.target.closest('a.md-anchor');
    const docLink = e.target.closest('a.md-doclink');
    const mention = e.target.closest('code.md-path');
    if (mention && openDoc.path) {
      e.preventDefault();
      e.stopImmediatePropagation();
      sendTo(openDoc.hostId, { type: 'open_doc_link', from: openDoc.path, href: mention.dataset.path });
      return;
    }
    if (!anchor && !docLink) return;
    e.preventDefault();
    e.stopImmediatePropagation(); // a link inside a highlight must not also open its thread
    if (anchor) {
      if (!scrollToAnchor(anchor.dataset.anchor)) docComments.showError('no such section in this document');
      return;
    }
    if (!openDoc.path) return;
    sendTo(openDoc.hostId, { type: 'open_doc_link', from: openDoc.path, href: docLink.dataset.href });
  },
  true
);

// ---------- project file explorer ----------
// Docs that are the work itself live in the project, not in the inbox. This
// walks the folder in place: markdown opens in the same viewer (comments and
// all), a picture opens in the lightbox, anything else downloads.

let explorer = { hostId: null, projectPath: null, path: null };

// Which files the viewer can show rather than download. The host holds the same
// list and has the last word — this one only chooses between 📄 and ⬇.
const READABLE =
  /\.(md|txt|log|csv|tsv|json|jsonl|ya?ml|toml|ini|xml|html?|css|m?js|cjs|tsx?|jsx|py|rb|go|rs|java|kt|c|h|cpp|sh|ps1|bat|sql|patch|diff|gitignore|env)$/i;

function openExplorer(hostId, projectPath, path) {
  explorer = { hostId, projectPath, path };
  $('picker-title').textContent = 'loading…';
  $('picker-list').innerHTML = '';
  $('picker-form').hidden = true;
  $('picker').hidden = false;
  sendTo(hostId, { type: 'list_dir', projectPath, path });
}

function renderExplorer({ projectPath, path, parent, entries }) {
  explorer = { ...explorer, projectPath, path };
  const rel = path.slice(projectPath.length).replace(/^[\\/]/, '');
  $('picker-title').textContent = `📁 ${shortPath(projectPath)}${rel ? ' / ' + rel.replace(/\\/g, '/') : ''}`;
  $('picker-form').hidden = true;
  const list = $('picker-list');
  list.innerHTML = '';

  if (parent) {
    const up = el('div', 'picker-item exp-row', '');
    up.append(el('span', 'exp-icon', '↩'), el('span', 'exp-name', '..'));
    up.onclick = () => openExplorer(explorer.hostId, projectPath, parent);
    list.append(up);
  }

  if (!entries.length) list.append(el('div', 'picker-item muted', 'empty folder'));

  for (const entry of entries) {
    // only the icon: the host decides for real whether a file can be shown
    const readable = !entry.dir && READABLE.test(entry.name);
    const row = el('div', 'picker-item exp-row', '');
    const picture = !entry.dir && imageMimeOf(entry.name);
    row.append(el('span', 'exp-icon', entry.dir ? '📁' : readable ? '📄' : picture ? '🖼' : '⬇'));
    const name = el('span', 'exp-name', entry.name);
    if (docComments.unseenForDoc(entry.path)) name.append(el('span', 'exp-dot', ''));
    row.append(name);
    if (!entry.dir) row.append(el('span', 'exp-size', formatSize(entry.size) ?? ''));

    if (!entry.dir) {
      const down = el('button', 'exp-star', '⤓');
      down.title = 'download';
      down.onclick = (e) => {
        e.stopPropagation();
        requestDownload(explorer.hostId, entry.path);
      };
      row.append(down);
      const star = el('button', 'exp-star', '☆');
      star.title = 'add to the inbox';
      star.onclick = (e) => {
        e.stopPropagation();
        sendTo(explorer.hostId, {
          type: 'add_artifact',
          path: entry.path,
          chatId: chatHostId(activeChatId) === explorer.hostId ? activeChatId : null,
        });
        star.textContent = '★';
        star.disabled = true;
      };
      row.append(star);
    }

    row.onclick = () => {
      if (entry.dir) return openExplorer(explorer.hostId, projectPath, entry.path);
      // anything readable opens in the viewer, a picture in the lightbox; the rest downloads
      sendTo(explorer.hostId, { type: 'read_artifact', path: entry.path, asText: true });
    };
    list.append(row);
  }
  $('picker').hidden = false;
}

// ---------- attachments: gallery and document inbox ----------

let attState = {
  tab: 'images',
  images: [],
  docs: [],
  files: [],
  folders: [], // {kind, folder, count, size, addedAt}: big folders, one row each
  open: new Set(), // "kind/folder" of those unfolded
  inside: new Map(), // the same key -> their files, once they arrive
  total: 0,
  waiting: false, // the pictures are still being looked for
};

// Pictures never travel with the grid: each cell asks for its own image when it
// nears the screen, keeps a small thumbnail and lets the full one go. A phone
// can then scroll a hundred screenshots without the browser killing the tab.
const thumbs = new Map(); // "sessionId:index" -> small data URL
let lightboxWant = null; // the picture the viewer is waiting for

const cellObserver = new IntersectionObserver(
  (entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const cell = entry.target;
      cellObserver.unobserve(cell);
      const [sessionId, index] = cell.dataset.key.split(':');
      sendTo(chatHostId(activeChatId), { type: 'image', chatId: activeChatId, sessionId, index: Number(index) });
    }
  },
  { root: null, rootMargin: '300px' }
);

async function shrink(dataUrl, max = 320) {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL('image/jpeg', 0.72);
}

function openLightbox(sessionId, index) {
  lightboxWant = `${sessionId}:${index}`;
  resetZoom();
  const img = $('lightbox').querySelector('img');
  img.src = thumbs.get(lightboxWant) ?? ''; // something to look at while the full one arrives
  $('lightbox').hidden = false;
  sendTo(chatHostId(activeChatId), { type: 'image', chatId: activeChatId, sessionId, index: Number(index) });
}

/** Segmented toggle: reads the active button, or flips to a new value. */
function seg(id, value) {
  const box = $(id);
  if (value === undefined) return box.querySelector('.active')?.dataset.value;
  for (const b of box.children) b.classList.toggle('active', b.dataset.value === value);
  return value;
}

function bindSeg(id, onChange) {
  for (const button of $(id).children)
    button.onclick = () => {
      if (button.classList.contains('active')) return;
      seg(id, button.dataset.value);
      onChange(button.dataset.value);
    };
}

function openAttachments() {
  if (!activeChatId) return;
  attState = { ...attState, images: [], docs: [], files: [], folders: [], open: new Set(), inside: new Map(), total: 0, waiting: true };
  $('attachments-panel').hidden = false;
  $('att-body').innerHTML = '<div class="att-empty">loading…</div>';
  requestAttachments(0);
}

function requestAttachments(offset) {
  sendTo(chatHostId(activeChatId), {
    type: 'attachments',
    chatId: activeChatId,
    scope: seg('att-scope'),
    offset,
  });
}

let inboxTimer = null;
/** The lists again, without the pictures; a burst of changes is one question. */
function refreshInbox() {
  clearTimeout(inboxTimer);
  inboxTimer = setTimeout(() => {
    if (!activeChatId || $('attachments-panel').hidden) return;
    sendTo(chatHostId(activeChatId), { type: 'attachments', chatId: activeChatId, scope: seg('att-scope'), offset: 0, lists: true });
  }, 300);
}

function requestFolder(key) {
  const cut = key.indexOf('/');
  sendTo(chatHostId(activeChatId), {
    type: 'attachments',
    chatId: activeChatId,
    scope: seg('att-scope'),
    offset: 0,
    kind: key.slice(0, cut),
    folder: key.slice(cut + 1),
  });
}

/** Rows and folded folders in one list, newest first; an open folder is followed by its files. */
function withFolders(kind, items) {
  const folders = attState.folders.filter((f) => f.kind === kind);
  const out = [];
  for (const it of [...items, ...folders].sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0))) {
    out.push(it);
    if (it.count && attState.open.has(`${kind}/${it.folder}`))
      for (const inner of attState.inside.get(`${kind}/${it.folder}`) ?? []) out.push({ ...inner, rel: inner.rel.slice(it.folder.length + 1), nested: true });
  }
  return out;
}

function folderRow({ kind, folder, count, size, addedAt }) {
  const key = `${kind}/${folder}`;
  const open = attState.open.has(key);
  const row = el('div', 'att-doc att-folder', '');
  row.append(el('div', 'att-ext', open ? '📂' : '📁'));
  const info = el('div', 'att-doc-info', '');
  info.append(el('div', 'att-doc-name', folder));
  const loading = open && !attState.inside.has(key) ? 'loading…' : null;
  info.append(
    el('div', 'att-doc-meta', [`${count} files`, formatSize(size), new Date(addedAt).toLocaleDateString(), loading].filter(Boolean).join(' · '))
  );
  row.append(info, el('div', 'att-fold', open ? '▾' : '▸'));
  row.onclick = () => {
    if (open) attState.open.delete(key);
    else {
      attState.open.add(key);
      requestFolder(key);
    }
    renderAttachments2();
  };
  return row;
}

/** ✕: off the list, and it stays off, though the file is still in the folder. */
function dropButton(item) {
  const drop = el('button', 'att-doc-drop', '✕');
  drop.title = 'remove from the inbox (the file stays on disk)';
  drop.onclick = (e) => {
    e.stopPropagation();
    sendTo(chatHostId(activeChatId), { type: 'remove_artifact', path: item.path });
    const others = (list) => list.filter((d) => d.path !== item.path);
    attState.docs = others(attState.docs);
    attState.files = others(attState.files);
    for (const [key, list] of attState.inside) attState.inside.set(key, others(list));
    renderAttachments2();
    refreshInbox(); // a folder's count has changed as well
  };
  return drop;
}

function renderAttachments2() {
  const body = $('att-body');
  body.innerHTML = '';
  $('att-filter').hidden = attState.tab !== 'images';

  if (attState.tab === 'images') {
    const mineOnly = seg('att-filter') === 'mine';
    const shown = attState.images.filter((i) => !mineOnly || i.mine);
    if (!shown.length) {
      body.append(el('div', 'att-empty', attState.waiting ? 'loading…' : 'no images here yet'));
      return;
    }
    const grid = el('div', 'att-grid', '');
    for (const img of shown) {
      const cell = el('div', 'att-cell', '');
      cell.dataset.key = `${img.sessionId}:${img.index}`;
      if (img.ts) cell.title = new Date(img.ts).toLocaleString();
      const thumb = thumbs.get(cell.dataset.key);
      if (thumb) {
        const image = document.createElement('img');
        image.src = thumb;
        cell.append(image);
      } else if (img.data) {
        // an older host still sends the picture inline: shrink it and let it go
        handlers.image_data({ sessionId: img.sessionId, index: img.index, mediaType: img.mediaType, data: img.data });
      } else {
        cellObserver.observe(cell); // fetched only once it comes near the screen
      }
      cell.onclick = () => openLightbox(img.sessionId, img.index);
      grid.append(cell);
    }
    body.append(grid);
    if (attState.images.length < attState.total) {
      const more = el('button', 'att-more', `show more (${attState.images.length}/${attState.total})`);
      more.onclick = () => {
        more.textContent = 'loading…';
        requestAttachments(attState.images.length);
      };
      body.append(more);
    }
    return;
  }

  if (attState.tab === 'files') {
    const rows = withFolders('files', attState.files);
    if (!rows.length) {
      body.append(el('div', 'att-empty', 'nothing here yet — files you attach and files left in .remaude land here'));
      return;
    }
    for (const file of rows) {
      if (file.count) {
        body.append(folderRow(file));
        continue;
      }
      const ext = (file.name.split('.').pop() ?? '').toLowerCase();
      const row = el('div', `att-doc${file.nested ? ' nested' : ''}`, '');
      row.dataset.path = file.path;
      row.append(el('div', `att-ext ext-${ext}`, ext.slice(0, 4)));
      const info = el('div', 'att-doc-info', '');
      info.append(el('div', 'att-doc-name', file.uploaded ? file.name : (file.rel ?? file.name)));
      info.append(
        el(
          'div',
          'att-doc-meta',
          [formatSize(file.size), file.uploaded ? 'attached here' : 'in the inbox', new Date(file.addedAt).toLocaleDateString()]
            .filter(Boolean)
            .join(' · ')
        )
      );
      row.append(info);
      const down = el('button', 'att-doc-drop', '⤓');
      down.title = 'download';
      down.onclick = (e) => {
        e.stopPropagation();
        sendTo(chatHostId(activeChatId), { type: 'read_artifact', path: file.path, asText: false });
      };
      row.append(down);
      if (!file.uploaded) row.append(dropButton(file));
      row.onclick = () => sendTo(chatHostId(activeChatId), { type: 'read_artifact', path: file.path, asText: false });
      body.append(row);
    }
    return;
  }

  const rows = withFolders('docs', attState.docs);
  if (!rows.length) {
    body.append(
      el('div', 'att-empty', 'no documents yet — they appear here when a written file is marked for you')
    );
    return;
  }
  for (const doc of rows) {
    if (doc.count) {
      body.append(folderRow(doc));
      continue;
    }
    const ext = (doc.name.split('.').pop() ?? '').toLowerCase();
    const row = el('div', `att-doc${doc.missing ? ' missing' : ''}${doc.nested ? ' nested' : ''}`, '');
    row.dataset.path = doc.path; // lets the comment badges find this row
    row.append(el('div', `att-ext ext-${ext}`, ext.slice(0, 4)));
    const info = el('div', 'att-doc-info', '');
    info.append(el('div', 'att-doc-name', doc.title ?? doc.name));
    const meta = [
      doc.uploaded ? doc.name : (doc.rel ?? doc.name),
      doc.missing ? 'missing on disk' : formatSize(doc.size),
      doc.uploaded ? 'attached here' : null,
      new Date(doc.addedAt).toLocaleDateString(),
    ]
      .filter(Boolean)
      .join(' · ');
    info.append(el('div', 'att-doc-meta', meta));
    row.append(info);

    const down = el('button', 'att-doc-drop', '⤓');
    down.title = 'download';
    down.onclick = (e) => {
      e.stopPropagation();
      sendTo(chatHostId(activeChatId), { type: 'read_artifact', path: doc.path, asText: false });
    };
    row.append(down);

    // an attachment is not an inbox entry: taking it off the list would only bring it back
    if (!doc.uploaded) row.append(dropButton(doc));

    if (!doc.missing)
      row.onclick = () =>
        sendTo(chatHostId(activeChatId), { type: 'read_artifact', path: doc.path, asText: true });
    body.append(row);
  }
  docComments.refreshBadges(); // red dots on the rows just rendered
}

function formatSize(bytes) {
  if (bytes == null) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// ---------- search across saved transcripts ----------
// The sidebar filter alone only ever saw open chats. Real search asks the host
// to grep its saved sessions, page by page, so digging deeper stays possible.

let searchTimer = null;
let searchAppending = false;

function runSearch(more = false) {
  const query = $('search').value.trim();
  if (query.length < 2) {
    $('search-results').innerHTML = '';
    return;
  }
  searchAppending = more;
  if (!more) $('search-results').innerHTML = `<div class="search-head">searching…</div>`;
  sendTo(ownHostId(), { type: 'search', query, more });
}

function renderSearchResults(results, { hasMore, scanned, total, hostId, append }) {
  const root = $('search-results');
  if (!append) root.innerHTML = '';
  root.querySelector('.search-head')?.remove();
  root.querySelector('.search-more')?.remove();

  const count = root.querySelectorAll('.search-item').length + results.length;
  const head = el('div', 'search-head', count ? `found in past chats: ${count}` : 'nothing found in past chats');
  root.prepend(head);

  for (const r of results) {
    const item = el('div', 'search-item', '');
    item.append(el('div', 'search-title', r.title ?? r.sessionId.slice(0, 8)));
    if (r.snippet) item.append(el('div', 'search-snippet', r.snippet));
    const where = [r.projectPath ? shortPath(r.projectPath) : null, new Date(r.mtime).toLocaleDateString()]
      .filter(Boolean)
      .join(' · ');
    item.append(el('div', 'search-meta', `${where} · ${r.matches} match${r.matches > 1 ? 'es' : ''}`));
    if (r.projectPath)
      item.onclick = () =>
        sendTo(hostId, {
          type: 'open_session',
          projectPath: r.projectPath,
          sessionId: r.sessionId,
          permissionMode: $('permission-mode').value,
        });
    root.append(item);
  }

  if (hasMore) {
    const more = el('button', 'search-more', `show more (${scanned}/${total} scanned)`);
    more.onclick = () => {
      more.textContent = 'searching…';
      runSearch(true);
    };
    root.append(more);
  }
}

// ---------- sidebar edit mode ----------
// One switch turns the sidebar from navigation into editing: rows become
// draggable (pointer events, so a finger works like a mouse), rename/remove
// appear, and plain clicks stop navigating so nothing happens by accident.

let editMode = false;
const sidebarDrag = { active: false, stale: false };

function setEditMode(on) {
  editMode = on;
  document.body.classList.toggle('editing', on);
  $('edit-btn').classList.toggle('active', on);
  renderSidebar();
}

/**
 * Reorder rows by dragging. `group` marks which rows may swap with each other,
 * so chats stay inside their project and projects inside their host.
 * onDrop receives the new order of data-sort-id values within the group.
 * With onCopy, a row carried over another project of the same host lights that
 * project up and, dropped there, calls onCopy(projectPath, beforeChatId) —
 * the row itself stays where it was.
 */
function makeDraggable(row, group, onDrop, onCopy) {
  row.dataset.sortGroup = group;
  row.addEventListener('pointerdown', (e) => {
    if (!editMode || e.button > 0 || e.target.closest('button')) return;
    // A chat lives inside its project, and both are draggable: without this one
    // finger would start two drags in two groups and commit both.
    e.stopPropagation();
    const parent = row.parentElement;
    const siblings = () => [...parent.querySelectorAll(`[data-sort-group="${group}"]`)];
    const startY = e.clientY;
    let dragging = false;
    let moved = false;
    const home = row.closest('.project');
    let copyTo = null; // { proj, beforeChatId } while over a foreign project
    const setCopyTo = (next) => {
      if (copyTo?.proj !== next?.proj) copyTo?.proj.classList.remove('drop-target');
      next?.proj.classList.add('drop-target');
      row.classList.toggle('copying', !!next);
      copyTo = next;
    };

    // The drag only begins after a deliberate movement, so a finger can still
    // scroll the sidebar and a plain tap does not silently reorder anything.
    const begin = () => {
      dragging = true;
      sidebarDrag.active = true;
      row.classList.add('dragging');
      row.style.touchAction = 'none';
    };

    // Listeners live on the window, not on the row: moving a node in the DOM
    // drops its pointer capture, and the drag would freeze after the first swap.
    const onMove = (ev) => {
      if (!dragging) {
        if (Math.abs(ev.clientY - startY) < 8) return; // still might be a scroll
        begin();
      }
      ev.preventDefault();
      // keep dragging past the visible edge: nudge the sidebar along
      const box = document.getElementById('sidebar');
      const rectBox = box.getBoundingClientRect();
      if (ev.clientY < rectBox.top + 60) box.scrollTop -= 12;
      else if (ev.clientY > rectBox.bottom - 60) box.scrollTop += 12;

      const under = document.elementFromPoint(ev.clientX, ev.clientY);
      if (onCopy) {
        const proj = under?.closest('.project');
        if (proj && proj !== home && proj.dataset.hostId === home?.dataset.hostId) {
          const over = under.closest('.chat-item');
          let before = over;
          if (over && ev.clientY > over.getBoundingClientRect().top + over.offsetHeight / 2) {
            before = over.nextElementSibling;
            while (before && !before.classList.contains('chat-item')) before = before.nextElementSibling;
          }
          setCopyTo({ proj, beforeChatId: before?.dataset.chatId ?? null });
          return;
        }
        setCopyTo(null);
      }
      const target = under?.closest(`[data-sort-group="${group}"]`);
      if (!target || target === row || target.parentElement !== parent) return;
      const rect = target.getBoundingClientRect();
      const after = ev.clientY > rect.top + rect.height / 2;
      parent.insertBefore(row, after ? target.nextSibling : target);
      moved = true;
    };
    const onUp = (ev) => {
      row.classList.remove('dragging');
      row.style.touchAction = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      const copy = copyTo;
      setCopyTo(null);
      sidebarDrag.active = false;
      if (copy && ev.type !== 'pointercancel') onCopy(copy.proj.dataset.projectPath, copy.beforeChatId);
      if (moved) onDrop(siblings().map((n) => n.dataset.sortId)); // a tap is not a reorder
      if (sidebarDrag.stale) {
        sidebarDrag.stale = false;
        renderSidebar();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
}

/** The rename/remove pair shown on a row in edit mode. */
function editActions({ onRename, onDelete, deleteTitle, pinned, onPin }) {
  const box = el('span', 'edit-actions', '');
  // only chats have it: a pinned chat is never closed for being idle
  if (onPin) {
    const pin = el('button', pinned ? 'pin on' : 'pin', '📌');
    pin.title = pinned ? 'unpin (may close when idle)' : 'pin (never closes when idle)';
    pin.onclick = (e) => {
      e.stopPropagation();
      onPin(!pinned);
    };
    box.append(pin);
  }
  const rename = el('button', '', '✎');
  rename.title = 'rename';
  rename.onclick = (e) => {
    e.stopPropagation();
    onRename();
  };
  const remove = el('button', '', '✕');
  remove.title = deleteTitle ?? 'remove';
  remove.onclick = (e) => {
    e.stopPropagation();
    onDelete();
  };
  box.append(rename, remove);
  return box;
}

async function hostApi(path, body) {
  const res = await fetch(`/api/hosts/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error('the relay declined the request (works through the relay, not on localhost)');
}

function agentElapsed(a) {
  if (a.status !== 'running') return a.status === 'done' ? '✓' : '✕';
  const sec = Math.max(0, Math.round((Date.now() - a.startedAt) / 1000));
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, '0')}`;
}

// tick the running agents' timers without redrawing the whole sidebar
setInterval(() => {
  for (const node of document.querySelectorAll('.agent-time')) {
    if (node.dataset.status !== 'running') continue;
    node.textContent = agentElapsed({ status: 'running', startedAt: Number(node.dataset.startedAt) });
  }
}, 1000);

/** "Add host": the relay mints a one-time invite link to open (or curl) on that machine. */
function renderAddHost(root) {
  root.innerHTML = '';
  const btn = el('button', 'add-host', '＋ add host');
  btn.title = 'connect another computer to this account';
  btn.onclick = async () => {
    try {
      const res = await fetch('/api/host-link', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!res.ok) throw new Error('the relay declined to issue an invite link');
      const { url, expiresInMinutes } = await res.json();
      showInvite(url, expiresInMinutes);
    } catch (e) {
      alert(`${e.message}. Adding hosts works through the relay, not on localhost.`);
    }
  };
  root.append(btn);
}

function showInvite(url, minutes) {
  $('picker-title').textContent = 'Connect a new host';
  $('picker-form').hidden = true; // the modal is shared: drop the previous screen's input row
  const list = $('picker-list');
  list.innerHTML = '';
  list.append(
    el(
      'div',
      'invite-hint',
      `On the computer you want to connect, open this link in a browser — or run it through curl in a terminal. It works once and expires in ${minutes} minutes.`
    )
  );
  const box = el('div', 'invite-url', url);
  list.append(box);
  const copy = el('button', 'invite-copy', 'Copy link');
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(url);
      copy.textContent = 'Copied ✓';
    } catch {
      // clipboard may be blocked — selecting the text is the fallback
      getSelection().selectAllChildren(box);
    }
  };
  list.append(copy);
  $('picker').hidden = false;
}

function updateChatItem(chatId) {
  const chat = chats.get(chatId);
  const item = document.querySelector(`.chat-item[data-chat-id="${chatId}"]`);
  if (!item || !chat) return;
  item.classList.toggle('unread', Boolean(chat.unread));
  item.querySelector('.unread-badge')?.remove();
  if (chat.unread) item.insertBefore(el('span', 'unread-badge', String(chat.unread)), item.querySelector('.chat-actions'));
}

// ---------- tab: title + favicon ----------

const FAVICON_BASE =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Ctext y='13' font-size='13'%3E%F0%9F%92%AC%3C/text%3E%3C/svg%3E";
const FAVICON_ALERT =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Ctext y='13' font-size='13'%3E%F0%9F%92%AC%3C/text%3E%3Ccircle cx='12.5' cy='3.5' r='3.5' fill='%23f7768e'/%3E%3C/svg%3E";

function updateTabState() {
  let waiting = false;
  let unread = 0;
  for (const chat of chats.values()) {
    if (chat.status === 'waiting_permission') waiting = true;
    unread += chat.unread ?? 0;
  }
  document.title = waiting ? '● waiting for permission — remaude' : unread ? `(${unread}) remaude` : 'remaude';
  document.querySelector('link[rel="icon"]').href = waiting || unread ? FAVICON_ALERT : FAVICON_BASE;
}

function updateStatusDot(chatId, status) {
  document.querySelectorAll(`.chat-item[data-chat-id="${chatId}"]`).forEach((item) => {
    item.classList.toggle('sleeping', status === 'sleeping');
    item.querySelector('.status-dot').className = `status-dot ${status}`;
  });
}

// ---------- chat meta in the header ----------

/** 'claude-opus-5-5' -> 'opus 5.5'. The version, which the selector's family name hides. */
function modelLabel(model) {
  const short = (model ?? '').replace(/^claude-/, '');
  const named = /^([a-z]+)-(\d+(?:-\d+)?)/.exec(short);
  return named ? `${named[1]} ${named[2].replace('-', '.')}` : short;
}

function renderMeta(chat) {
  const root = $('chat-meta');
  root.innerHTML = '';
  if (!chat) return;
  // Which version is behind "opus" changes without warning, and a tooltip is no
  // answer on a phone — so it is written out, next to the other two numbers a
  // chat is judged by.
  if (chat.model) {
    const modelSpan = el('span', 'model', modelLabel(chat.model));
    modelSpan.title = chat.model;
    root.append(modelSpan);
  }
  const pct = chat.context?.percentage;
  const cls = pct >= 90 ? 'crit' : pct >= 70 ? 'warn' : '';
  const ctxSpan = el('span', cls, `ctx ${pct != null ? pct + '%' : '—'}`);
  if (chat.context) ctxSpan.title = `${chat.context.totalTokens.toLocaleString()} / ${chat.context.maxTokens.toLocaleString()} tokens`;
  root.append(ctxSpan);
}

// ---------- limits ----------

/** The host and the Claude account the chat on screen belongs to. */
function activeAccount() {
  const hostId = chatHostId(activeChatId);
  const st = hostStates.get(hostId);
  const fallback = st?.defaultProfile ?? 'personal';
  const path = chats.get(activeChatId)?.projectPath;
  const project = st?.projects?.find((p) => p.path === path);
  return { hostId, profile: project?.profile || fallback, fallback };
}

/**
 * The widget sits beside the model and the context of the open chat, so it is
 * read as that chat's — and a window is spent by an account, not by a machine.
 * Hence the numbers of the account this project is worked on under, named when
 * it is not the host's usual one.
 */
function renderLimits() {
  const root = $('limits');
  root.innerHTML = '';
  const { hostId, profile, fallback } = activeAccount();
  const limits = limitsByHost.get(hostId)?.[profile];
  root.title = profile === fallback ? 'Claude limits' : `Claude limits of the “${profile}” account`;
  if (!limits) return;
  if (profile !== fallback) root.append(el('span', 'acct', `${profile} · `));
  const parts = [];
  if (limits.fiveHour) parts.push(['5h', limits.fiveHour]);
  if (limits.sevenDay) parts.push(['wk', limits.sevenDay]);
  for (const m of limits.modelScoped ?? []) parts.push([m.name, m]);
  root.append(
    ...parts.map(([label, w], i) => {
      const cls = w.utilization >= 90 ? 'crit' : w.utilization >= 70 ? 'warn' : '';
      const span = el('span', cls, `${i ? ' · ' : ''}${label} ${Math.round(w.utilization ?? 0)}%`);
      if (w.resetsAt) span.title = `resets: ${new Date(w.resetsAt).toLocaleString()}`;
      return span;
    })
  );
}

// ---------- composer ----------

function currentContent(text = $('input').value.trim()) {
  // files travel as paths: the session opens them itself
  const files = attachments.filter((a) => a.file && a.path); // one still on its way is not there yet
  if (files.length)
    text = `${text}${text ? '\n\n' : ''}Приложенные файлы:\n${files.map((f) => `- ${f.path}`).join('\n')}`;
  const pictures = attachments.filter((a) => !a.file);
  if (!pictures.length) return text || null;
  const blocks = pictures.map((a) => ({
    type: 'image',
    source: { type: 'base64', media_type: a.mediaType, data: a.data },
  }));
  if (text) blocks.unshift({ type: 'text', text });
  return blocks;
}

// ---------- secret messages ----------
// With 🔒 on, what is typed is not said in the chat: the host puts it in a file
// under the project's .remaude/secrets and the session is only told the path.
// For keys and passwords — kept out of the feed and the drafts, nothing more.

function setSecretMode(on) {
  secretMode = on;
  $('composer').classList.toggle('secret', on);
  $('input').placeholder = on ? 'Secret — goes to a file, the chat gets only its path' : 'Message…';
  if (on && activeChatId) {
    // whatever was typed before the lock was pressed may already sit in a draft
    saveDraft(activeChatId, '');
    pushDraft(activeChatId, '', { now: true });
  }
}

$('secret-btn').onclick = () => {
  setSecretMode(!secretMode);
  $('input').focus();
};

function sendSecret() {
  const secret = $('input').value;
  if (!secret.trim()) return;
  if (!liveChats.has(activeChatId)) {
    appendTo(activeChatId, el('div', 'error-banner', 'not connected to this chat yet — the secret was not sent'));
    return;
  }
  stickToBottom();
  // no optimistic bubble: only the host knows the path, and its echo shows it
  sendTo(chatHostId(activeChatId), {
    type: 'send',
    chatId: activeChatId,
    content: currentContent('') ?? '',
    secret,
  });
  $('input').value = '';
  autoGrowInput($('input'));
  attachments.length = 0;
  renderAttachments();
  const chat = chats.get(activeChatId);
  if (chat) {
    chat.draftText = '';
    chat.draftAtt = [];
  }
  setSecretMode(false);
}

function sendMessage() {
  if (!activeChatId) return;
  // a file still on its way has no path yet, and the message used to leave
  // without it — silently, with the attachment gone from the box as well
  const uploading = attachments.find((a) => a.file && !a.path);
  if (uploading) {
    appendTo(activeChatId, el('div', 'error-banner', `${uploading.name} is still uploading (${uploading.sending ?? 0}%) — send once it is done`));
    return;
  }
  if (secretMode) return sendSecret();
  const content = currentContent(voiceMarked($('input').value.trim(), getChat(activeChatId).boxDictated));
  if (!content) return;
  // Never swallow a message: if this chat is not one the host currently reports
  // (still connecting, or the id died with a host restart), say so and keep the
  // text in the composer instead of sending it into the void.
  if (!liveChats.has(activeChatId)) {
    appendTo(activeChatId, el('div', 'error-banner', 'not connected to this chat yet — the message was not sent'));
    return;
  }
  stickToBottom(); // writing something is as clear a "follow along" as there is
  // draw the bubble at once instead of waiting for the echo to travel
  // browser → relay → host → back; the echo is then skipped by this id
  const localId = crypto.randomUUID();
  renderSdkMessage(activeChatId, {
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content },
    timestamp: new Date().toISOString(),
    localId,
  });
  sendTo(chatHostId(activeChatId), { type: 'send', chatId: activeChatId, content, localId });
  const text = $('input').value;
  $('input').value = '';
  autoGrowInput($('input'));
  attachments.length = 0;
  renderAttachments();
  const chat = chats.get(activeChatId);
  if (chat) {
    chat.draftText = '';
    chat.draftAtt = [];
    chat.boxDictated = false;
    // the text is not forgotten until the host confirms it arrived: a socket
    // that dies between here and there would otherwise take it with it
    chat.pendingSend = { localId, text };
    saveDraft(activeChatId, '');
    pushDraft(activeChatId, '', { now: true });
  }
}

/** A message we never saw come back goes into the composer rather than nowhere. */
function recoverPendingSend(chatId) {
  const chat = chats.get(chatId);
  if (!chat?.pendingSend || !chat.pendingSend.text.trim()) return;
  const { text } = chat.pendingSend;
  chat.pendingSend = null;
  if (chatId !== activeChatId || $('input').value.trim()) return;
  $('input').value = text;
  autoGrowInput($('input'));
  saveDraft(chatId, text);
  appendTo(chatId, el('div', 'error-banner', 'the connection dropped before this was sent — the text is back in the box'));
}

function updateComposerButtons(status) {
  $('stop-btn').hidden = status !== 'thinking' && status !== 'waiting_permission';
}

function renderAttachments() {
  const root = $('attachments');
  root.innerHTML = '';
  attachments.forEach((a, i) => {
    const wrap = el('div', a.file ? 'att att-file' : 'att', '');
    if (a.file)
      wrap.append(el('span', 'att-file-name', a.path ? `📄 ${a.name}` : `⏳ ${a.name} ${a.sending ?? 0}%`));
    else {
      const img = document.createElement('img');
      img.src = a.url;
      wrap.append(img);
    }
    // only a picture can change paths, and only once its upload has landed:
    // pulling the chip out mid-flight would leave the arriving file with no chip
    // to come home to, and it would reappear on its own when it finished
    if (a.src && (!a.file || a.path)) {
      const swap = el('button', 'att-swap', a.file ? '🖼' : '📄');
      swap.title = a.file
        ? 'send it inside the message instead, scaled down'
        : 'send the file itself instead: the original, full size, on disk';
      swap.onclick = () => (a.file ? sendAsImage(i) : sendAsFile(i));
      wrap.append(swap);
    }
    const del = el('button', '', '×');
    del.title = a.file ? 'do not send this file (it stays on disk)' : 'remove';
    del.onclick = () => {
      attachments.splice(i, 1);
      renderAttachments();
    };
    wrap.append(del);
    root.append(wrap);
  });
}

// ---------- utilities and events ----------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function appendTo(chatId, node) {
  getChat(chatId).feedEl.append(node);
  scrollToBottom();
}

function shortPath(p) {
  return p.split(/[\\/]/).filter(Boolean).slice(-2).join('/');
}

function fmtTime(ts) {
  const d = ts ? new Date(ts) : new Date();
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/**
 * Pinning the feed to the bottom takes more than one attempt: right after a
 * re-render the layout is not final — web fonts land, code blocks and images
 * reflow — and a single scroll leaves you stranded mid-conversation.
 */
function scrollToBottomSettled() {
  stuck = true; // opening a chat starts at its newest line, following again
  scrollToBottom(true);
  requestAnimationFrame(() => scrollToBottom(true));
  document.fonts?.ready?.then(() => scrollToBottom(true));
  setTimeout(() => scrollToBottom(true), 250);
}

/**
 * The feed sticks to the bottom and stays there while the conversation grows.
 * Scrolling away is the only thing that detaches it — then nothing moves under
 * you until you come back down, or press ↓, or write something yourself.
 */
let stuck = true;

const fromBottom = () => feedHost.scrollHeight - feedHost.scrollTop - feedHost.clientHeight;

function stickToBottom() {
  stuck = true;
  scrollToBottom(true);
}

function scrollToBottom(force = false) {
  if (force || stuck) feedHost.scrollTop = feedHost.scrollHeight;
  updateScrollDown();
}

/** The ↓ button follows the content too, not only the finger. */
function updateScrollDown() {
  $('scroll-down').hidden = feedHost.scrollHeight - feedHost.scrollTop - feedHost.clientHeight < 200;
}

function closeSidebar() {
  document.getElementById('sidebar').classList.remove('open');
  $('sidebar-overlay').hidden = true;
}

function setModeSelect(mode) {
  const sel = $('permission-mode');
  sel.value = mode;
  sel.classList.toggle('bypass', mode === 'bypassPermissions');
}

$('export-btn').onclick = function () {
  if (!activeChatId || activeIsGuest()) return;
  this.disabled = true; // a long transcript takes a moment; one press is enough
  sendTo(chatHostId(activeChatId), { type: 'export_chat', chatId: activeChatId });
};

$('title-btn').onclick = () => {
  if (!activeChatId || activeIsGuest()) return;
  sendTo(chatHostId(activeChatId), { type: 'suggest_title', chatId: activeChatId });
};

$('send-btn').onclick = sendMessage;
$('stop-btn').onclick = () => activeChatId && sendTo(chatHostId(activeChatId), { type: 'interrupt', chatId: activeChatId });

$('input').addEventListener('keydown', (e) => {
  if (hasKeyboard && e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendMessage();
  }
});
function autoGrowInput(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 200) + 'px';
  el.style.overflowY = el.scrollHeight > 200 ? 'auto' : 'hidden';
}
$('input').addEventListener('input', function (e) {
  autoGrowInput(this);
  if (!this.value.trim() && activeChatId) getChat(activeChatId).boxDictated = false;
  if (e && !e.isTrusted) return; // only a person typing counts as a draft
  if (secretMode) return; // a secret is never kept as a draft
  const at = saveDraft(activeChatId, this.value);
  if (activeChatId) {
    getChat(activeChatId).draftAt = at; // what we know is newest, so a stale copy cannot win
    pushDraft(activeChatId, this.value);
  }
});

// leaving the page is exactly when an unsaved second matters
for (const ev of ['visibilitychange', 'pagehide'])
  document.addEventListener(ev, () => {
    if (activeChatId && document.visibilityState !== 'visible') pushDraft(activeChatId, $('input').value, { now: true });
  });

// Every pasted image is normalized to PNG (the Windows clipboard can hand over bmp
// and other things the API rejects) and oversized screenshots are scaled down.
async function addImageAttachment(file) {
  try {
    const bmp = await createImageBitmap(file);
    const MAX = 1568; // the optimum per the vision docs
    const scale = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext('2d').drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/png');
    // the original is kept beside the scaled copy: sendAsFile needs the bytes
    // themselves, and asking for the file again is not something we can do
    attachments.push({ mediaType: 'image/png', data: url.split(',')[1], url, src: file });
    renderAttachments();
  } catch {
    /* the clipboard holds something other than an image — ignore it */
  }
}

/**
 * Anything that is not a picture goes to the host as a file and comes back as a
 * path: a session can open a pdf, a csv or an archive with the tools it already
 * has, and nothing has to be squeezed into a message.
 */
const UPLOAD_CHUNK = 4 * 1024 * 1024; // a piece that fits comfortably in one frame

const base64Of = (blob) =>
  new Promise((done) => {
    const reader = new FileReader();
    reader.onload = () => done(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => done('');
    reader.readAsDataURL(blob);
  });

async function addFileAttachment(file, extra = {}) {
  if (!activeChatId) return;
  if (file.size > 1024 * 1024 * 1024) {
    docComments.showError(`${file.name} is over a gigabyte — put it in the project and name it instead`);
    return;
  }
  const uploadId = crypto.randomUUID();
  const hostId = chatHostId(activeChatId);
  // a big file goes in pieces: nothing holds it whole, and no frame is oversized
  const waiting = { file: true, name: file.name, uploadId, sending: 0, size0: file.size, ...extra };
  attachments.push(waiting);
  renderAttachments();
  const chatId = activeChatId;
  const flight = { acked: -1, failed: null, wake: null };
  uploadsInFlight.set(uploadId, flight);
  try {
    for (let at = 0, seq = 0; at < file.size || seq === 0; at += UPLOAD_CHUNK, seq++) {
      // at most UPLOAD_WINDOW pieces on the wire: the socket is the one every
      // chat talks through, and a message typed now must not queue behind the file
      await uploadAcked(flight, seq - UPLOAD_WINDOW);
      const data = await base64Of(file.slice(at, at + UPLOAD_CHUNK));
      const last = at + UPLOAD_CHUNK >= file.size;
      sendTo(hostId, { type: 'upload_file', chatId, uploadId, name: file.name, seq, data, last });
      if (last) break;
    }
  } catch (e) {
    // the file did not get there: say so, instead of an hourglass for ever
    const i = attachments.indexOf(waiting);
    if (i !== -1) attachments.splice(i, 1);
    renderAttachments();
    appendTo(chatId, el('div', 'error-banner', `${file.name} was not uploaded: ${e.message} — attach it again`));
  } finally {
    uploadsInFlight.delete(uploadId);
  }
}

const UPLOAD_WINDOW = 2;
const uploadsInFlight = new Map(); // uploadId -> {acked, failed, wake}

/** Wait until the host has confirmed piece `seq`; percentages follow what it has, not what we sent. */
async function uploadAcked(flight, seq) {
  let quiet = Date.now();
  let seen = flight.acked;
  while (flight.acked < seq) {
    if (flight.failed) throw new Error(flight.failed);
    if (flight.acked !== seen) [seen, quiet] = [flight.acked, Date.now()];
    if (Date.now() - quiet > 60000) throw new Error('the host stopped answering');
    await new Promise((wake) => {
      flight.wake = wake;
      setTimeout(wake, 1000);
    });
  }
}

function failUploads(reason) {
  for (const flight of uploadsInFlight.values()) {
    flight.failed = reason;
    flight.wake?.();
  }
}

/**
 * A picture travels inside the message, scaled to what the vision model reads.
 * Sometimes the pixels themselves are the point — a png to commit, a screenshot
 * to crop — and that path loses them: it rescales, re-encodes and hands the
 * session no file to open. These two move one attachment to the other path and
 * back, without making anyone find the picture in the picker a second time.
 */
function sendAsFile(i) {
  const a = attachments[i];
  if (!a?.src) return;
  // a pasted screenshot often arrives nameless, and the host needs something to call it
  const src = a.src.name ? a.src : new File([a.src], `pasted.${a.src.type.split('/')[1] || 'png'}`, { type: a.src.type });
  attachments.splice(i, 1);
  renderAttachments();
  addFileAttachment(src, { src, image: true });
}

function sendAsImage(i) {
  const a = attachments[i];
  if (!a?.src) return;
  const src = a.src;
  attachments.splice(i, 1);
  renderAttachments();
  addImageAttachment(src);
}

// ---------- dictation: record here, the relay turns it into text via OpenAI ----------
// Where the words go is decided by where the cursor was when the recording began:
// in the box — into the box, at the cursor; in a piece being edited — into that piece;
// anywhere else — a new piece of the dictated draft. Nothing is ever sent by itself.
const mic = { recorder: null, startedAt: 0, timer: null, starting: false, cancel: null, target: null };
const inflight = new Set(); // AbortControllers of recordings being turned into text
const MIC_MAX_MS = 10 * 60e3; // a forgotten recording should not run until the 25 MB cap
const MIC_TITLE = 'Dictate: press (or double space) to start, press again (or Enter) to stop, Esc to cancel';

function setMicUnavailable(reason) {
  $('mic-btn').disabled = true;
  $('mic-btn').title = `Dictation is off: ${reason}`;
}

async function probeDictation() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined')
    return setMicUnavailable('this browser cannot record audio');
  try {
    const r = await fetch('/api/transcribe');
    // the local host serves the UI too, but only the relay holds the key
    if (!r.ok) return setMicUnavailable('dictation works only through the relay');
    const s = await r.json();
    if (!s.ok) return setMicUnavailable(s.reason ?? 'not available');
    $('mic-btn').disabled = false;
    $('mic-btn').title = MIC_TITLE;
  } catch {
    setMicUnavailable('dictation works only through the relay');
  }
}
probeDictation();

function micReport(text) {
  if (activeChatId) appendTo(activeChatId, el('div', 'error-banner', text));
  else alert(text);
}

// ---------- the dictated draft ----------
// One block at the foot of the feed: the dictated pieces, one per recording, each
// with its own ✎ and ✕, and one row of buttons for the whole. It is a draft of its
// own beside the box (chat.cards, saved and synced with the box's text) and is sent
// by its own ➤; the box stays free for typing. A piece still being recognised, or
// one that failed, lives only here (it has no text yet) and is never saved or sent.
const draftBlock = el('div', 'draft-block');
draftBlock.innerHTML = `
  <div class="draft-pieces"></div>
  <div class="draft-actions">
    <button class="draft-clear" title="Delete the whole dictated draft">✕ Clear</button>
    <button class="draft-tobox" title="Move the text into the message box, to add to it or attach files">⤓ To box</button>
    <button class="draft-send" title="Send the dictated draft as one message">➤ Send</button>
  </div>`;
const piecesBox = draftBlock.querySelector('.draft-pieces');
const pieceEls = new Map(); // piece id -> its element
let editingCardId = null;

const activeCards = () => (activeChatId ? (getChat(activeChatId).cards ??= []) : []);
const cardById = (id) => activeCards().find((c) => c.id === id);
const readyPieces = () => activeCards().filter((c) => !c.state && c.text.trim());
const draftBlockText = () => readyPieces().map((c) => c.text.trim()).join('\n\n');

function persistDraft({ now = false } = {}) {
  if (!activeChatId) return;
  const chat = getChat(activeChatId);
  const text = secretMode ? '' : $('input').value; // a secret is never kept
  chat.draftAt = saveDraft(activeChatId, text);
  pushDraft(activeChatId, text, { now });
}

function removePieces(ids) {
  const chat = getChat(activeChatId);
  for (const c of chat.cards ?? []) if (ids.includes(c.id)) c.abort?.abort(); // its answer has nowhere to go
  chat.cards = (chat.cards ?? []).filter((c) => !ids.includes(c.id));
  if (ids.includes(editingCardId)) editingCardId = null;
  persistDraft({ now: true });
  renderDraftCards();
}

function makePieceEl(id) {
  const node = el('div', 'draft-piece');
  node.dataset.id = id;
  node.innerHTML = `
    <div class="piece-text" title="Double-click to edit"></div>
    <textarea class="draft-edit" hidden></textarea>
    <div class="piece-tools">
      <button class="piece-retry" title="Try recognising this recording again">↻</button>
      <button class="piece-edit" title="Edit this piece">✎</button>
      <button class="piece-done" title="Done editing">✓</button>
      <button class="piece-del" title="Delete this piece">✕</button>
    </div>`;
  const part = (cls) => node.querySelector(cls);
  const startEditing = () => {
    if (cardById(id)?.state) return;
    editingCardId = id;
    renderDraftCards();
    const ta = part('.draft-edit');
    ta.value = cardById(id)?.text ?? '';
    growCardEditor(ta);
    ta.focus();
  };
  part('.piece-edit').onclick = startEditing;
  part('.piece-text').ondblclick = startEditing;
  part('.piece-done').onclick = () => {
    editingCardId = null;
    if (!cardById(id)?.text.trim()) return removePieces([id]); // emptied in editing: nothing left to keep
    renderDraftCards();
  };
  part('.draft-edit').addEventListener('input', function () {
    const card = cardById(id);
    if (!card) return;
    card.text = this.value;
    growCardEditor(this);
    persistDraft();
  });
  part('.piece-del').onclick = () => removePieces([id]);
  part('.piece-retry').onclick = () => {
    const card = cardById(id);
    if (card?.state !== 'failed') return;
    card.state = 'pending';
    renderDraftCards();
    transcribe(card.blob, { kind: 'piece', id });
  };
  return node;
}

function growCardEditor(ta) {
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + 'px';
}

function renderDraftCards() {
  const cards = activeCards();
  for (const [id, node] of pieceEls)
    if (!cards.some((c) => c.id === id)) {
      node.remove();
      pieceEls.delete(id);
    }
  if (!cards.length) {
    editingCardId = null;
    draftBlock.remove();
    return;
  }
  cards.forEach((c, i) => {
    let node = pieceEls.get(c.id);
    if (!node) pieceEls.set(c.id, (node = makePieceEl(c.id)));
    // move only what is out of place: moving a node takes the focus out of its editor
    if (piecesBox.children[i] !== node) piecesBox.insertBefore(node, piecesBox.children[i] ?? null);
    const editing = c.id === editingCardId;
    node.classList.toggle('pending', c.state === 'pending');
    node.classList.toggle('failed', c.state === 'failed');
    const text = node.querySelector('.piece-text');
    text.hidden = editing;
    node.querySelector('.draft-edit').hidden = !editing;
    node.querySelector('.piece-edit').hidden = editing || Boolean(c.state);
    node.querySelector('.piece-done').hidden = !editing;
    node.querySelector('.piece-retry').hidden = c.state !== 'failed';
    if (!editing)
      text.textContent =
        c.state === 'pending' ? '⏳ recognising…' : c.state === 'failed' ? `not recognised: ${c.error}` : c.text;
  });
  // the whole goes out, or into the box, only once every piece of it has its words
  const waiting = cards.some((c) => c.state === 'pending');
  const ready = readyPieces().length > 0;
  for (const cls of ['.draft-send', '.draft-tobox']) {
    const b = draftBlock.querySelector(cls);
    b.disabled = waiting || !ready;
    b.title = waiting ? 'Wait until every piece is recognised' : '';
  }
  if (feedHost.lastChild !== draftBlock) feedHost.append(draftBlock);
}

draftBlock.querySelector('.draft-clear').onclick = () => {
  if (draftBlockText().length > 300 && !confirm('Delete the whole dictated draft?')) return;
  removePieces(activeCards().map((c) => c.id));
};
draftBlock.querySelector('.draft-tobox').onclick = () => {
  const text = draftBlockText();
  if (!text) return;
  const box = $('input');
  box.value = box.value.trim() ? `${box.value.replace(/\s+$/, '')}\n\n${text}` : text;
  autoGrowInput(box);
  getChat(activeChatId).boxDictated = true;
  removePieces(readyPieces().map((c) => c.id)); // persists the box together with what is left
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
};
draftBlock.querySelector('.draft-send').onclick = sendDraftBlock;

// A dictated message says so at its very start: speech recognition gets names and
// terms wrong and guesses the punctuation, and the session is told (in the remaude
// prompt, under "Voice messages") to read a 🎤 message as speech and ask when unsure.
const VOICE_MARK = '🎤 ';
const voiceMarked = (text, dictated) => (dictated && text && !text.startsWith(VOICE_MARK.trim()) ? VOICE_MARK + text : text);

/** The dictated draft goes out as one message; the box stays as it is. */
function sendDraftBlock() {
  const text = voiceMarked(draftBlockText(), true);
  if (!draftBlockText() || activeCards().some((c) => c.state === 'pending')) return;
  if (!liveChats.has(activeChatId)) {
    appendTo(activeChatId, el('div', 'error-banner', 'not connected to this chat yet — the draft was not sent'));
    return;
  }
  if (editingCardId) editingCardId = null;
  stickToBottom();
  const localId = crypto.randomUUID();
  renderSdkMessage(activeChatId, {
    type: 'user',
    parent_tool_use_id: null,
    message: { role: 'user', content: text },
    timestamp: new Date().toISOString(),
    localId,
  });
  // the host hears the draft without these pieces before it hears the message
  removePieces(readyPieces().map((c) => c.id));
  sendTo(chatHostId(activeChatId), { type: 'send', chatId: activeChatId, content: text, localId });
  getChat(activeChatId).pendingSend ??= { localId, text }; // a send the socket swallowed comes back into the box
}

// ---------- recording ----------

/** Where the words of a recording that starts now should go. */
function dictationTarget() {
  const a = document.activeElement;
  if (a === $('input') || !activeChatId) return { kind: 'box', start: $('input').selectionStart, end: $('input').selectionEnd };
  if (a?.classList?.contains('draft-edit')) return { kind: 'card', id: a.closest('.draft-piece').dataset.id, start: a.selectionStart, end: a.selectionEnd };
  return { kind: 'new' };
}

/** `text` put into `value` between start and end, with a space where words would touch. */
function spliceWords(value, start, end, text) {
  start = Math.min(start ?? value.length, value.length);
  end = Math.min(Math.max(end ?? start, start), value.length);
  const before = value.slice(0, start);
  const after = value.slice(end);
  const piece = (before && !/\s$/.test(before) ? ' ' : '') + text + (after && !/^\s/.test(after) ? ' ' : '');
  return { value: before + piece + after, caret: (before + piece).length };
}

function insertDictated(text, target) {
  text = text.trim();
  if (target.kind === 'piece') {
    // the placeholder this recording stood behind gets its words — unless it was deleted meanwhile
    const card = cardById(target.id);
    if (!card) return;
    if (!text) return removePieces([card.id]); // silence: nothing to keep
    Object.assign(card, { text, state: undefined, blob: undefined, error: undefined, abort: undefined });
    persistDraft();
    renderDraftCards();
    return;
  }
  if (!text) return;
  if (target.kind === 'box') {
    const box = $('input');
    const r = spliceWords(box.value, target.start, target.end, text);
    box.value = r.value;
    autoGrowInput(box);
    if (document.activeElement === box) box.setSelectionRange(r.caret, r.caret);
    if (activeChatId) getChat(activeChatId).boxDictated = true;
    persistDraft();
    return;
  }
  const card = cardById(target.id);
  if (card && !card.state) {
    const r = spliceWords(card.text, target.start, target.end, text);
    card.text = r.value;
    const ta = pieceEls.get(card.id)?.querySelector('.draft-edit');
    if (ta && editingCardId === card.id) {
      ta.value = card.text;
      growCardEditor(ta);
      if (document.activeElement === ta) ta.setSelectionRange(r.caret, r.caret);
    }
  } else activeCards().push({ id: crypto.randomUUID(), text }); // the piece it was meant for is gone: a new one
  persistDraft();
  renderDraftCards();
}

function micTick() {
  const s = Math.floor((Date.now() - mic.startedAt) / 1000);
  $('mic-btn').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  if (Date.now() - mic.startedAt > MIC_MAX_MS) stopDictation();
}

/** The mic button between recordings: … while something it recorded is still being recognised. */
function micIdle() {
  if (mic.recorder) return;
  const busy = inflight.size > 0;
  $('mic-btn').classList.toggle('busy', busy);
  $('mic-btn').textContent = busy ? '…' : '🎤';
  $('mic-btn').title = busy ? 'Turning speech into text… (press to record the next piece, Esc to cancel)' : MIC_TITLE;
  $('mic-cancel-btn').hidden = !busy;
}

async function startDictation(target = dictationTarget()) {
  if (mic.recorder || mic.starting || $('mic-btn').disabled) return;
  mic.starting = true;
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    return micReport(`no access to the microphone: ${e.message || e.name}`);
  } finally {
    mic.starting = false;
  }
  // Chrome and Firefox record webm/opus, Safari only mp4 — both go to OpenAI as they are
  const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
  const rec = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
  const chunks = [];
  let cancelled = false;
  mic.recorder = rec;
  mic.cancel = () => (cancelled = true);
  rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
  rec.onstop = () => {
    stream.getTracks().forEach((t) => t.stop());
    if (cancelled) return micIdle(); // thrown away: nothing goes to OpenAI
    const blob = new Blob(chunks, { type: rec.mimeType || type || 'audio/webm' });
    if (blob.size < 1000) return micIdle(); // a tap, not speech
    if (target.kind === 'new' && activeChatId) {
      // the piece shows up the moment the recording ends, and fills in when the words come
      const id = crypto.randomUUID();
      activeCards().push({ id, text: '', state: 'pending', blob });
      renderDraftCards();
      stickToBottom();
      target = { kind: 'piece', id };
    }
    transcribe(blob, target);
  };
  rec.start(1000);
  mic.startedAt = Date.now();
  $('mic-btn').classList.remove('busy');
  $('mic-btn').classList.add('recording');
  $('mic-btn').title = 'Recording: press or Enter to stop, Esc to cancel';
  $('mic-cancel-btn').hidden = false;
  micTick();
  mic.timer = setInterval(micTick, 500);
}

function stopDictation() {
  clearInterval(mic.timer);
  mic.timer = null;
  if (mic.recorder?.state === 'recording') mic.recorder.stop();
  mic.recorder = null;
  $('mic-btn').classList.remove('recording');
  micIdle();
}

/** Esc and ✕: a recording in progress is thrown away; otherwise whatever is being recognised. */
function cancelDictation() {
  if (mic.recorder) {
    mic.cancel?.();
    stopDictation();
    return;
  }
  for (const a of inflight) a.abort();
}

async function transcribe(blob, target) {
  const abort = new AbortController();
  inflight.add(abort);
  const piece = target.kind === 'piece' ? cardById(target.id) : null;
  if (piece) piece.abort = abort;
  micIdle();
  try {
    const r = await fetch('/api/transcribe', {
      method: 'POST',
      headers: { 'content-type': blob.type },
      body: blob,
      signal: abort.signal,
    });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(out.error ?? `relay answered ${r.status}`);
    insertDictated(out.text ?? '', target);
  } catch (e) {
    const card = target.kind === 'piece' ? cardById(target.id) : null;
    if (e.name === 'AbortError') {
      if (card) removePieces([card.id]); // cancelled: its placeholder goes too
    } else if (card) {
      // the recording is kept with the piece, so ↻ can try again without speaking it again
      Object.assign(card, { state: 'failed', error: e.message, abort: undefined });
      renderDraftCards();
    } else micReport(`dictation failed: ${e.message}`);
  } finally {
    inflight.delete(abort);
    micIdle();
  }
}

// The target is taken on press, before the press itself moves the focus to the button
// (and on a desktop the focus is kept where it was, so the cursor stays in place).
$('mic-btn').addEventListener('pointerdown', () => {
  if (!mic.recorder) mic.target = dictationTarget();
});
$('mic-btn').addEventListener('mousedown', (e) => e.preventDefault());
$('mic-cancel-btn').addEventListener('mousedown', (e) => e.preventDefault());
$('mic-btn').onclick = () => {
  if (mic.recorder) return stopDictation();
  startDictation(mic.target ?? dictationTarget());
  mic.target = null;
};
$('mic-cancel-btn').onclick = cancelDictation;

// Keys, for dictating in a series without touching the mouse: double space starts
// (only outside text fields — there a space is a space), Enter stops and sends the
// recording to be turned into text, Esc throws it away. The capture phase runs before
// the composer's own Enter, so Enter during a recording never sends the message.
const isTypingTarget = (t) => t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
let lastSpaceAt = 0;
let lastEnterAt = 0;
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key === 'Escape' && (mic.recorder || inflight.size)) {
      e.preventDefault();
      e.stopPropagation();
      cancelDictation();
      return;
    }
    if (e.key === 'Enter' && mic.recorder) {
      e.preventDefault();
      e.stopPropagation();
      stopDictation();
      lastEnterAt = 0; // the Enter that stopped a recording is not half of a double one
      return;
    }
    // double Enter outside text fields sends the dictated draft, as its ➤ does
    if (e.key === 'Enter' && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && !isTypingTarget(e.target) && draftBlockText()) {
      e.preventDefault(); // and no click on whatever button has the focus
      if (e.timeStamp - lastEnterAt < 400) {
        lastEnterAt = 0;
        sendDraftBlock();
      } else lastEnterAt = e.timeStamp;
      return;
    }
    if (e.key !== ' ' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
    if (mic.recorder || $('mic-btn').disabled) return;
    e.preventDefault(); // no page scroll, and no click on whatever button has the focus
    if (e.timeStamp - lastSpaceAt < 400) {
      lastSpaceAt = 0;
      startDictation({ kind: 'new' });
    } else lastSpaceAt = e.timeStamp;
  },
  true
);
// a focused button clicks on space *up*; the down was ours, so the up is too
document.addEventListener(
  'keyup',
  (e) => {
    if (e.key === ' ' && !isTypingTarget(e.target) && !$('mic-btn').disabled) e.preventDefault();
  },
  true
);

const attachAny = (file) => (file.type.startsWith('image/') ? addImageAttachment(file) : addFileAttachment(file));

$('attach-btn').onclick = () => $('file-input').click();
$('file-input').addEventListener('change', function () {
  for (const f of this.files) attachAny(f);
  this.value = '';
});

$('input').addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.items ?? [])].filter((i) => i.kind === 'file');
  if (!files.length) return;
  e.preventDefault();
  for (const item of files) {
    const file = item.getAsFile();
    if (file) attachAny(file);
  }
});

$('picker-cancel').onclick = () => ($('picker').hidden = true);
$('picker').addEventListener('click', (e) => {
  if (e.target.id === 'picker') $('picker').hidden = true;
});

$('permission-mode').addEventListener('change', function () {
  setModeSelect(this.value);
  if (activeChatId) sendTo(chatHostId(activeChatId), { type: 'set_permission_mode', chatId: activeChatId, mode: this.value });
});

// a lazy tool chip fetches its payload the first time it is opened
// (toggle does not bubble — capture phase is the only way to hear it here)
document.addEventListener(
  'toggle',
  (e) => {
    const chip = e.target;
    if (!(chip instanceof HTMLDetailsElement) || !chip.open) return;
    if (!chip.dataset.lazy || chip.dataset.loading) return;
    chip.dataset.loading = '1';
    chip.append(el('pre', 'result-loading', 'loading…'));
    sendTo(chatHostId(activeChatId), { type: 'tool_result', chatId: activeChatId, toolUseId: chip.dataset.lazy });
  },
  true
);

// lightbox: clicking any image in the feed opens a full-screen view
feedHost.addEventListener('click', (e) => {
  if (e.target.tagName === 'IMG') {
    lightboxWant = null;
    resetZoom();
    $('lightbox').querySelector('img').src = e.target.src;
    $('lightbox').hidden = false;
  }
});

// A screenshot of code is unreadable scaled to a phone, and pinch is disabled
// app-wide — so the viewer carries its own zoom: pinch, drag, double-tap.
const zoom = { scale: 1, x: 0, y: 0 };
const lightboxImg = $('lightbox').querySelector('img');

function applyZoom() {
  lightboxImg.style.transform = `translate(${zoom.x}px, ${zoom.y}px) scale(${zoom.scale})`;
  lightboxImg.style.cursor = zoom.scale > 1 ? 'grab' : 'zoom-out';
}
function resetZoom() {
  zoom.scale = 1;
  zoom.x = 0;
  zoom.y = 0;
  applyZoom();
}

const pointers = new Map();
let pinchStart = null;
let panStart = null;

lightboxImg.addEventListener('pointerdown', (e) => {
  e.stopPropagation(); // a tap on the picture must not close the viewer
  lightboxImg.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, e);
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinchStart = { dist: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), scale: zoom.scale };
  } else if (zoom.scale > 1) {
    panStart = { x: e.clientX - zoom.x, y: e.clientY - zoom.y };
  }
});
lightboxImg.addEventListener('pointermove', (e) => {
  if (!pointers.has(e.pointerId)) return;
  pointers.set(e.pointerId, e);
  if (pointers.size === 2 && pinchStart) {
    const [a, b] = [...pointers.values()];
    const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    zoom.scale = Math.min(6, Math.max(1, (pinchStart.scale * dist) / pinchStart.dist));
    if (zoom.scale === 1) {
      zoom.x = 0;
      zoom.y = 0;
    }
    applyZoom();
  } else if (panStart) {
    zoom.x = e.clientX - panStart.x;
    zoom.y = e.clientY - panStart.y;
    applyZoom();
  }
});
const endPointer = (e) => {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinchStart = null;
  if (!pointers.size) panStart = null;
};
lightboxImg.addEventListener('pointerup', endPointer);
lightboxImg.addEventListener('pointercancel', endPointer);
lightboxImg.addEventListener('dblclick', (e) => {
  e.stopPropagation();
  zoom.scale = zoom.scale > 1 ? 1 : 2.5;
  zoom.x = 0;
  zoom.y = 0;
  applyZoom();
});
lightboxImg.addEventListener('click', (e) => e.stopPropagation());
lightboxImg.addEventListener('wheel', (e) => {
  e.preventDefault();
  zoom.scale = Math.min(6, Math.max(1, zoom.scale * (e.deltaY < 0 ? 1.15 : 0.87)));
  if (zoom.scale === 1) {
    zoom.x = 0;
    zoom.y = 0;
  }
  applyZoom();
});

$('lightbox').onclick = () => ($('lightbox').hidden = true); // backdrop only

// Whatever is on show can be kept: a file under its own name, a picture from
// the feed or a document under a name made from its type.
$('lightbox-save').onclick = async (e) => {
  e.stopPropagation();
  const src = lightboxImg.src;
  if (!src) return;
  const blob = await (await fetch(src)).blob();
  const ext = Object.keys(IMAGE_MIME).find((k) => IMAGE_MIME[k] === blob.type) ?? 'png';
  saveBlob(lightboxFile?.url === src ? lightboxFile.name : `image.${ext}`, blob);
};

// Escape closes whatever is on top, one layer at a time — the picture over the
// document, the thread over the chat — and never the chat itself.
const ESCAPABLE = [
  { open: () => !$('lightbox').hidden, close: () => ($('lightbox').hidden = true) },
  { open: () => docComments.overlayOpen(), close: () => docComments.closeOverlay() },
  { open: () => !$('doc-viewer').hidden, close: () => ($('doc-viewer').hidden = true) },
  { open: () => !$('picker').hidden, close: () => ($('picker').hidden = true) },
  { open: () => !$('settings').hidden, close: () => ($('settings').hidden = true) },
  { open: () => !$('share-panel').hidden, close: () => ($('share-panel').hidden = true) },
  { open: () => !$('prompt-panel').hidden, close: () => closePrompt() },
  { open: () => !$('attachments-panel').hidden, close: () => ($('attachments-panel').hidden = true) },
  { open: () => chatThreads.panelOpen(), close: () => chatThreads.closePanel() },
];

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  const layer = ESCAPABLE.find((l) => l.open());
  if (!layer) return;
  e.preventDefault();
  layer.close();
});

// sharing the active chat
// ---------- sharing: one dialog for a chat, a project or a whole host ----------

let shareScope = null; // {chatId} | {projectPath} | {host:true}, plus hostId to route to

function openShare(scope, title, warning) {
  shareScope = scope;
  $('share-title').textContent = title;
  $('share-warning').textContent = warning ?? '';
  $('share-warning').hidden = !warning;
  $('share-list').innerHTML = '<div class="share-empty">loading…</div>';
  $('share-email').value = '';
  $('share-panel').hidden = false;
  sendTo(scope.hostId, { type: 'list_shares', ...scopeArgs(scope) });
}

function scopeArgs({ chatId, projectPath, host }) {
  return chatId ? { chatId } : projectPath ? { projectPath } : { host };
}

function renderShares(emails) {
  const list = $('share-list');
  list.innerHTML = '';
  if (!emails.length) {
    list.append(el('div', 'share-empty', 'not shared with anyone yet'));
    return;
  }
  for (const email of emails) {
    const row = el('div', 'share-row', '');
    row.append(el('span', 'share-avatar', email[0].toUpperCase()));
    row.append(el('span', 'share-email', email));
    const drop = el('button', 'share-drop', '✕');
    drop.title = 'revoke access';
    drop.onclick = () => sendTo(shareScope.hostId, { type: 'unshare_scope', ...scopeArgs(shareScope), email });
    row.append(drop);
    list.append(row);
  }
}

$('share-btn').onclick = () => {
  if (!activeChatId) return;
  openShare({ chatId: activeChatId, hostId: chatHostId(activeChatId) }, 'Chat access');
};
$('share-close').onclick = () => ($('share-panel').hidden = true);
$('share-panel').addEventListener('click', (e) => {
  if (e.target.id === 'share-panel') $('share-panel').hidden = true;
});

// ---------- instructions: the project level of the system prompt ----------
// The machine's level is edited in that machine's settings, where the rest of
// what is true of the whole machine already is. The third level, remaude's own,
// is nowhere here: it describes the product and lives with the code that makes
// the product true.

let promptScope = null; // {projectPath, hostId, profile}

function openPrompt(scope, title, hint, text, hostState) {
  promptScope = scope;
  $('prompt-title').textContent = title;
  $('prompt-hint').textContent = hint;
  $('prompt-text').value = text ?? '';
  // the account is a property of a project, not of the machine
  // and so is how long its chats may sit idle before they close
  $('prompt-autoclose-row').hidden = !scope.projectPath;
  $('prompt-restart').hidden = !scope.projectPath;
  $('prompt-note').textContent = PROMPT_NOTE;
  $('prompt-autoclose').value = scope.autoCloseHours ?? '';
  const row = $('prompt-profile-row');
  row.hidden = !scope.projectPath;
  if (!row.hidden) {
    const select = $('prompt-profile');
    const fallback = hostState?.defaultProfile ?? 'personal';
    select.innerHTML = '';
    // "default" follows the machine when its default account moves; a named account stays put —
    // the default one too, picked by name.
    const follow = el('option', '', `default (now ${fallback})`);
    follow.value = '';
    select.append(follow);
    for (const name of hostState?.profiles ?? [fallback]) {
      const option = el('option', '', name);
      option.value = name;
      select.append(option);
    }
    // an account since removed from the list is what the host treats as "default" too
    const known = (hostState?.profiles ?? []).includes(scope.profile);
    select.value = known ? scope.profile : '';
  }
  $('prompt-panel').hidden = false;
  $('prompt-text').focus();
}

const PROMPT_NOTE = $('prompt-note').textContent;

$('prompt-restart').onclick = () => {
  if (!promptScope?.projectPath) return;
  sendTo(promptScope.hostId, { type: 'restart_project_chats', path: promptScope.projectPath });
};

function closePrompt() {
  $('prompt-panel').hidden = true;
  promptScope = null;
}

function savePrompt() {
  if (!promptScope) return;
  const text = $('prompt-text').value;
  sendTo(promptScope.hostId, { type: 'set_project_prompt', path: promptScope.projectPath, text });
  const profile = $('prompt-profile').value;
  // switching accounts restarts sessions, so only say so when it actually changed
  if (profile !== (promptScope.profile ?? ''))
    sendTo(promptScope.hostId, { type: 'set_project_profile', path: promptScope.projectPath, profile });
  const hours = Number($('prompt-autoclose').value) || null;
  if (promptScope.projectPath && hours !== (promptScope.autoCloseHours ?? null))
    sendTo(promptScope.hostId, { type: 'set_project_autoclose', path: promptScope.projectPath, hours });
  closePrompt();
}

$('prompt-close').onclick = closePrompt;
$('prompt-save').onclick = savePrompt;
$('prompt-panel').addEventListener('click', (e) => {
  if (e.target.id === 'prompt-panel') closePrompt();
});
$('prompt-text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) savePrompt();
});

// ---------- the sidebar's width belongs to whoever is reading it ----------

const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 560;

function setSidebarWidth(px) {
  const w = Math.round(Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, px)));
  document.documentElement.style.setProperty('--sidebar-w', `${w}px`);
  return w;
}

const savedSidebarWidth = Number(localStorage.getItem('sidebarWidth'));
if (savedSidebarWidth) setSidebarWidth(savedSidebarWidth);

$('sidebar-resizer').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  const startX = e.clientX;
  const startW = $('sidebar').getBoundingClientRect().width;
  document.body.classList.add('resizing');
  const move = (ev) => setSidebarWidth(startW + ev.clientX - startX);
  const up = (ev) => {
    move(ev);
    document.body.classList.remove('resizing');
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    localStorage.setItem('sidebarWidth', String(setSidebarWidth(startW + ev.clientX - startX)));
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
});

$('sidebar-resizer').addEventListener('dblclick', () => {
  document.documentElement.style.removeProperty('--sidebar-w');
  localStorage.removeItem('sidebarWidth');
});
$('share-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const email = $('share-email').value.trim();
  if (!email || !shareScope) return;
  sendTo(shareScope.hostId, { type: 'share_scope', ...scopeArgs(shareScope), email });
  $('share-email').value = '';
});

// mobile menu
$('menu-btn').onclick = () => {
  document.getElementById('sidebar').classList.add('open');
  $('sidebar-overlay').hidden = false;
};
$('sidebar-overlay').onclick = closeSidebar;

// The one thing that detaches the feed, and the one that reattaches it: a
// scroll. Our own scrolling lands at the bottom, so it reattaches by the same
// rule and needs no flag of its own.
feedHost.addEventListener('scroll', () => {
  stuck = fromBottom() < 80;
  updateScrollDown();
  if (activeChatId) maybeLoadOlder(activeChatId);
});

// ---------- older history, a page at a time ----------
// The host sends the newest page when a chat opens; scrolling near the top asks
// for the page before it, for as long as there is one.

/** The line above the first message: loading, or the start of the chat. Kept first in the feed. */
function historyTop(chat) {
  let top = chat.feedEl.querySelector(':scope > .history-top');
  if (!top) {
    top = el('div', 'history-top', '');
    chat.feedEl.prepend(top);
  }
  top.textContent = chat.pageLoading ? 'loading earlier messages…' : chat.historyHasMore ? '' : 'beginning of the chat';
  return top;
}

function maybeLoadOlder(chatId) {
  const chat = chats.get(chatId);
  if (!chat?.historyLoaded || !chat.historyHasMore || chat.pageLoading) return;
  if (feedHost.scrollTop > 600) return; // not near the top yet
  chat.pageLoading = true;
  historyTop(chat);
  const before = chat.historyStart;
  sendTo(chatHostId(chatId), { type: 'history', chatId, before, tools: !$('hide-tools').checked });
  // a request lost on the way must not lock the feed: the next scroll asks again
  clearTimeout(chat.pageTimer);
  chat.pageTimer = setTimeout(() => {
    if (!chat.pageLoading || chat.historyStart !== before) return;
    chat.pageLoading = false;
    historyTop(chat);
  }, 8000);
}

/**
 * Render a page of older messages above what is on screen. They are drawn by
 * the same code as everything else, into a scratch container, and then moved
 * in at the top — with the scroll shifted by exactly the height they added, so
 * what you were reading stays where it was.
 */
function prependMessages(chat, chatId, messages) {
  const real = chat.feedEl;
  const { streamEl, streamKind } = chat;
  const page = document.createElement('div');
  page.style.display = 'contents';
  chat.feedEl = page;
  chat.streamEl = null; // a reply still being typed belongs to the bottom, not to this page
  const wasStuck = stuck;
  stuck = false; // drawing must not yank the scroll to the bottom
  try {
    for (const m of messages) renderSdkMessage(chatId, m, true);
  } finally {
    chat.feedEl = real;
    chat.streamEl = streamEl;
    chat.streamKind = streamKind;
    stuck = wasStuck;
  }
  const heightBefore = feedHost.scrollHeight;
  const scrolledBefore = feedHost.scrollTop;
  historyTop(chat).after(...page.childNodes);
  if (chatId === activeChatId) feedHost.scrollTop = scrolledBefore + (feedHost.scrollHeight - heightBefore);
}
$('scroll-down').onclick = stickToBottom;

// model and effort of the active chat
$('model-select').addEventListener('change', function () {
  if (activeChatId && this.value) sendTo(chatHostId(activeChatId), { type: 'set_model', chatId: activeChatId, model: this.value });
});
$('effort-select').addEventListener('change', function () {
  if (activeChatId && this.value) sendTo(chatHostId(activeChatId), { type: 'set_effort', chatId: activeChatId, effort: this.value });
});

// ---------- settings ----------
// A computer's settings belong to that computer: its name on messages, where its
// projects are, which Claude account it runs as, whether it is a server, and what
// every chat on it is told. They are opened from its row in the sidebar, which is
// the one place in the app where a machine is already identified. What the
// header's ⚙ keeps is what belongs to the browser instead.

let settingsHost = null;

// A computer that said it is restarting, and when. An update leaves the panel open
// on "restarting", and nothing used to tell it that the restart was over: the line
// stayed for good and read as a hang. The first state from the new host is the sign.
const restarting = new Map(); // host -> when it said so
const LAST_WORDS_MS = 600; // the old host lives 300 ms more, and may still send a state

function settingsAfterRestart(_host) {
  const host = hostKey(_host);
  if (!restarting.has(host) || Date.now() - restarting.get(host) < LAST_WORDS_MS) return;
  restarting.delete(host);
  if (!$('host-settings').hidden && settingsHost === host) sendTo(host, { type: 'get_settings', profile: authProfile });
}
const settingsTarget = () => settingsHost ?? ownHostId();

/** The panel is filled by that host's answer, so opening it is asking. */
function openHostSettings(hostId) {
  settingsHost = hostId;
  sendTo(hostId, { type: 'get_settings' });
}

// Which account the auth block is talking about. Several may be signed in on one
// machine; a project picks between them in its own settings.
let authProfile = 'personal';
const NEW_PROFILE = ' new';

// The account every project set to "default" is worked on under — a choice of the machine.
let authDefault = null;

function renderAuthProfiles(profiles, current, defaultProfile) {
  const select = $('auth-profile');
  authProfile = current ?? profiles[0] ?? 'personal';
  authDefault = defaultProfile ?? null;
  select.innerHTML = '';
  for (const name of profiles) {
    const option = el('option', '', name === authDefault ? `${name} — default` : name);
    option.value = name;
    option.selected = name === authProfile;
    select.append(option);
  }
  const add = el('option', '', '+ add an account…');
  add.value = NEW_PROFILE;
  select.append(add);
  // An older host does not know a default it can move, nor how to remove an account:
  // buttons wired to nothing are worse than none.
  $('auth-profile-actions').hidden = !authDefault;
  // Shown always, greyed when they cannot act, with the reason written out under them — hidden
  // buttons read as missing ones, and a phone shows no tooltips.
  const isDefault = authProfile === authDefault;
  const isFirst = authProfile === 'personal';
  $('auth-make-default').disabled = isDefault;
  $('auth-remove').disabled = isDefault || isFirst;
  const why = [];
  if (isDefault) why.push(`“${authProfile}” is this machine's default. To change it, pick another account above.`);
  if (isFirst) why.push('“personal” can never be removed: every account\'s chats live in its folder.');
  else if (isDefault) why.push('The default cannot be removed — make another account the default first.');
  $('auth-profile-why').textContent = why.join(' ');
}

$('auth-make-default').onclick = () => {
  const target = settingsTarget();
  sendTo(target, { type: 'set_default_profile', profile: authProfile });
  sendTo(target, { type: 'get_settings', profile: authProfile });
};

$('auth-remove').onclick = () => {
  if (!confirm(`Remove the account “${authProfile}” from this machine?\n\nProjects that use it go back to the default (${authDefault}). Its folder stays on disk: adding “${authProfile}” again brings it back signed in.`)) return;
  sendTo(settingsTarget(), { type: 'delete_profile', profile: authProfile });
};

$('auth-profile').addEventListener('change', function () {
  if (this.value !== NEW_PROFILE) {
    authProfile = this.value;
    sendTo(settingsTarget(), { type: 'get_settings', profile: authProfile });
    return;
  }
  this.value = authProfile; // the add entry is an action, not a choice
  const name = prompt('Name for the new account (letters, digits, dashes):');
  if (name?.trim()) sendTo(settingsTarget(), { type: 'create_profile', name: name.trim() });
});

function renderClaudeAuth(status, checking = false) {
  const node = $('claude-auth-status');
  if (checking) {
    node.textContent = 'Claude account: checking…';
    node.className = '';
  } else if (!status) {
    node.textContent = 'Claude account: status unknown';
    node.className = '';
  } else if (status.loggedIn) {
    node.textContent = `Claude account: ${status.email} · ${status.subscriptionType} ✓`;
    node.className = 'ok';
  } else {
    node.textContent = 'Claude account: signed out — sessions will not work!';
    node.className = 'bad';
  }
}

$('claude-login-btn').onclick = () => sendTo(settingsTarget(), { type: 'claude_login_start', profile: authProfile });
$('claude-login-send').onclick = () => {
  const code = $('claude-login-code').value.trim();
  if (code) sendTo(settingsTarget(), { type: 'claude_login_code', code });
};

function renderRelayStatus(relay) {
  const node = $('relay-status');
  if (!node) return;
  if (!relay?.paired) node.textContent = 'relay: not paired — connect this host from the relay UI';
  else node.textContent = relay.connected ? 'relay: connected ✓' : 'relay: paired, no connection…';
  node.className = relay?.connected ? 'ok' : '';
}

$('pair-btn').onclick = () => {
  const code = $('set-pair-code').value.trim();
  if (!code) return;
  sendTo(settingsTarget(), { type: 'pair_relay', code });
  $('set-pair-code').value = '';
};

// ---------- project extensions ----------
// A project's own page (.remaude-ext/<id>/ in its repository), shown in a frame
// with an opaque origin: no cookies, no access to this page, no network. All it
// can do is post 'run' — answered with its manifest's command output — and
// 'open', which shows a file of the project in the viewer.

let extState = { chatId: null, exts: [], current: null, frame: null };

function requestExtensions(chatId) {
  if (chatId !== extState.chatId) {
    extState.chatId = chatId;
    extState.exts = []; // another project's buttons must not linger while this one answers
    $('ext-btn').hidden = true;
  }
  if (!chatId || activeIsGuest()) return; // someone else's machine runs nothing for a guest
  sendTo(chatHostId(chatId), { type: 'ext_list', chatId });
}

function renderExtTabs() {
  const tabs = $('ext-tabs');
  tabs.innerHTML = '';
  for (const ext of extState.exts) {
    const tab = el('button', `att-tab${ext.id === extState.current ? ' active' : ''}`, `${ext.icon} ${ext.name}`);
    if (ext.error) tab.title = ext.error;
    tab.onclick = () => openExtension(ext.id);
    tabs.append(tab);
  }
}

function closeExtFrame() {
  extState.frame = null;
  $('ext-body').innerHTML = ''; // the page goes with its timers
}

function openExtension(id) {
  extState.current = id;
  renderExtTabs();
  closeExtFrame();
  const ext = extState.exts.find((e) => e.id === id);
  if (ext?.error) return extError(ext.error);
  $('ext-body').append(el('div', 'att-empty', 'loading…'));
  sendTo(chatHostId(activeChatId), { type: 'ext_open', chatId: activeChatId, id });
}

function extError(message) {
  if ($('ext-panel').hidden) return;
  closeExtFrame();
  const box = el('div', 'ext-ask', '');
  box.append(el('div', 'ext-error', message));
  $('ext-body').append(box);
}

const cmdText = (c) => (Array.isArray(c) ? c.join(' ') : String(c));

function showExtPage({ id, name, page, ask, actions, error }) {
  closeExtFrame();
  extState.actions = actions ?? {};
  if (error) return extError(error);
  if (ask) {
    const box = el('div', 'ext-ask', '');
    if (ask.command) {
      box.append(el('div', '', `«${name}» runs this command in the project folder on this machine:`));
      box.append(el('code', '', cmdText(ask.command)));
    }
    const acts = Object.entries(ask.actions ?? {});
    if (acts.length) {
      box.append(el('div', '', 'and has buttons that run these:'));
      for (const [, a] of acts) box.append(el('code', '', `${a.label}: ${cmdText(a.command)}`));
    }
    box.append(el('div', 'att-empty', "It comes from the project's repository. Allow it once; a changed manifest will ask again."));
    const yes = el('button', '', 'Allow and open');
    yes.onclick = () => {
      yes.disabled = true;
      sendTo(chatHostId(activeChatId), { type: 'ext_approve', chatId: activeChatId, id, hash: ask.hash });
    };
    box.append(yes);
    $('ext-body').append(box);
    return;
  }
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts'); // no allow-same-origin: an opaque origin, nothing of ours
  frame.srcdoc = page;
  extState.frame = frame;
  $('ext-body').append(frame);
}

window.addEventListener('message', (e) => {
  const frame = extState.frame;
  if (!frame || e.source !== frame.contentWindow) return; // only the page we put there
  const d = e.data;
  if (!d || typeof d !== 'object') return;
  const hostId = chatHostId(activeChatId);
  if (d.remaude === 'run')
    sendTo(hostId, { type: 'ext_run', chatId: activeChatId, id: extState.current, reqId: d.id });
  else if (d.remaude === 'act' && typeof d.name === 'string') {
    // The confirmation is ours, outside the frame: the page can ask for an action, never skip asking.
    const a = extState.actions?.[d.name];
    const answer = (r) => frame.contentWindow?.postMessage({ remaude: 'data', id: d.id, at: Date.now(), ...r }, '*');
    if (!a) return answer({ ok: false, error: `no action "${d.name}"` });
    if (a.confirm && !confirm(`${a.label}\n\n${a.confirm}`)) return answer({ ok: false, error: 'cancelled' });
    sendTo(hostId, { type: 'ext_act', chatId: activeChatId, id: extState.current, name: d.name, reqId: d.id });
  }
  else if (d.remaude === 'open' && typeof d.path === 'string')
    sendTo(hostId, { type: 'ext_file', chatId: activeChatId, path: d.path });
});

$('ext-btn').onclick = () => {
  if (!activeChatId || !extState.exts.length) return;
  $('ext-panel').hidden = false;
  const id = extState.exts.some((e) => e.id === extState.current) ? extState.current : extState.exts[0].id;
  openExtension(id);
  requestExtensions(activeChatId); // the list may have changed on disk since
};
$('ext-close').onclick = () => ($('ext-panel').hidden = true);
$('ext-panel').addEventListener('click', (e) => {
  if (e.target.id === 'ext-panel') $('ext-panel').hidden = true;
});
// however it was closed (button, backdrop, back gesture), the page stops with it
new MutationObserver(() => {
  if ($('ext-panel').hidden) closeExtFrame();
}).observe($('ext-panel'), { attributes: true, attributeFilter: ['hidden'] });

$('att-btn').onclick = openAttachments;
$('att-close').onclick = () => ($('attachments-panel').hidden = true);
$('attachments-panel').addEventListener('click', (e) => {
  if (e.target.id === 'attachments-panel') $('attachments-panel').hidden = true;
});
for (const tab of document.querySelectorAll('.att-tab'))
  tab.onclick = () => {
    document.querySelectorAll('.att-tab').forEach((t) => t.classList.toggle('active', t === tab));
    attState.tab = tab.dataset.tab;
    renderAttachments2();
  };
bindSeg('att-scope', () => openAttachments());
bindSeg('att-filter', () => renderAttachments2());
$('doc-close').onclick = () => ($('doc-viewer').hidden = true);

// On a phone the backdrop around a full-screen panel is a few pixels wide, and
// the system back gesture would otherwise close the whole app. Every open panel
// takes a history entry, so "back" closes it instead.
const PANELS = ['ext-panel', 'attachments-panel', 'doc-viewer', 'share-panel', 'picker', 'settings', 'host-settings', 'lightbox', 'thread-panel'];
for (const id of PANELS) {
  const node = $(id);
  if (!node) continue;
  new MutationObserver(() => {
    if (!node.hidden && history.state?.panel !== id) history.pushState({ panel: id }, '');
  }).observe(node, { attributes: true, attributeFilter: ['hidden'] });
}
window.addEventListener('popstate', () => {
  for (const id of PANELS) {
    const node = $(id);
    if (node && !node.hidden) node.hidden = true;
  }
});
$('doc-viewer').addEventListener('click', (e) => {
  if (e.target.id === 'doc-viewer') $('doc-viewer').hidden = true;
});

$('edit-btn').onclick = () => setEditMode(!editMode);

// nothing in here needs a host to answer, so it opens with every machine offline
$('settings-btn').onclick = () => ($('settings').hidden = false);
$('settings-close').onclick = () => ($('settings').hidden = true);
$('settings').addEventListener('click', (e) => {
  if (e.target.id === 'settings') $('settings').hidden = true;
});

$('host-settings-cancel').onclick = () => ($('host-settings').hidden = true);
$('host-settings').addEventListener('click', (e) => {
  if (e.target.id === 'host-settings') $('host-settings').hidden = true;
});
$('host-settings-save').onclick = () => {
  const hostId = settingsTarget();
  sendTo(hostId, {
    type: 'set_settings',
    userName: $('set-username').value.trim(),
    projectsRoot: $('set-root').value.trim(),
    ...($('perm-judge-label').hidden ? {} : { permJudge: $('set-perm-judge').checked }),
    ...($('subagents-block').hidden ? {} : { subagentCleanup: $('set-subagents-daily').checked }),
  });
  // the instructions live on the same Save, and are only sent when they changed
  const text = $('set-prompt').value;
  if (text !== (hostStates.get(hostId)?.hostPrompt ?? '')) sendTo(hostId, { type: 'set_host_prompt', text });
  $('host-settings').hidden = true;
};

// chat search — filtering over the cached last state
$('search').addEventListener('input', () => {
  renderSidebar(); // instant: filter the chats already on screen
  clearTimeout(searchTimer); // then, after a pause, ask the host to dig through disk
  searchTimer = setTimeout(() => runSearch(false), 400);
});

// Safari ignores user-scalable=no in a tab — suppress pinch manually.
// Images are viewed in the lightbox anyway, so zoom is not needed.
for (const ev of ['gesturestart', 'gesturechange', 'gestureend'])
  document.addEventListener(ev, (e) => e.preventDefault(), { passive: false });

// PWA: service worker (needed for install and push)
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});

// Tell the host which chat this client is actually looking at, so it can push a
// notification when a task finishes with nobody watching that chat.
function reportFocus() {
  const watching = document.visibilityState === 'visible' ? activeChatId : null;
  if (activeChatId) sendTo(chatHostId(activeChatId), { type: 'focus', chatId: watching });
  // going away may mean eviction: save the transcript while we still can
  if (!watching && activeChatId) cacheTranscript(activeChatId);
}
document.addEventListener('visibilitychange', reportFocus);
// A reconnect (or a host restart) gives the host a brand-new client with no
// idea what we are looking at — it would then push "done" into our face while
// we sit and read the chat. Say it again as soon as the socket is back.
window.addEventListener('focus', reportFocus);

// ---------- keeping the screen awake ----------
// A wake lock dies whenever the app leaves the screen (iOS revokes it on every
// trip to the background), so wanting it is kept in storage and the lock itself
// is re-taken on every return — otherwise the switch would work exactly once.

let wakeLock = null;
const wakeWanted = () => localStorage.getItem('wakeLock') === '1';

async function applyWakeLock() {
  if (!('wakeLock' in navigator)) return;
  const want = wakeWanted() && document.visibilityState === 'visible';
  if (want && !wakeLock) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      // the system may drop it on its own (low battery) — forget it, so the
      // next return to the app asks again instead of trusting a dead handle
      wakeLock.addEventListener('release', () => (wakeLock = null));
    } catch {
      wakeLock = null; // refused: low power mode, or no permission — the switch stays on and retries later
    }
  } else if (!want && wakeLock) {
    const lock = wakeLock;
    wakeLock = null;
    try {
      await lock.release();
    } catch {
      /* already gone */
    }
  }
}

if ('wakeLock' in navigator) {
  $('wake-lock').checked = wakeWanted();
  $('wake-lock').addEventListener('change', function () {
    localStorage.setItem('wakeLock', this.checked ? '1' : '0');
    applyWakeLock();
  });
  document.addEventListener('visibilitychange', applyWakeLock);
  applyWakeLock();
} else {
  $('wake-label').hidden = true; // no such API here — better no switch than a dead one
}

// push notifications — relay only (localhost has no subscription backend)
function notifyStatus(text, ok = false) {
  const node = $('notify-status');
  node.textContent = text;
  node.className = ok ? 'ok' : text ? 'warn' : '';
}

$('notify-btn').onclick = async function () {
  try {
    notifyStatus('');
    // iOS lets only a Home Screen app show web notifications; a Safari or Chrome tab there is
    // refused whatever its site settings say — and the "padlock" advice below sends the person
    // looking for a switch that does not exist.
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
    if (ios && !standalone)
      throw new Error('on iPhone, notifications only work in the Home Screen app: open this page in Safari, Share → Add to Home Screen, start remaude from that icon, then press here again');
    if (!('Notification' in window) || !('PushManager' in window))
      throw new Error('this browser cannot receive web notifications');
    const keyRes = await fetch('/api/push/key');
    if (!keyRes.ok) throw new Error('notifications only work through the relay, not on localhost');
    const { publicKey } = await keyRes.json();

    // A blocked site never sees a prompt again: requestPermission returns
    // "denied" instantly, so say where to undo it instead of blaming the user.
    // On iOS the Home Screen app's permission lives in the phone's settings, not the browser's.
    if (Notification.permission === 'denied')
      throw new Error(
        ios
          ? 'notifications are off for remaude in iPhone Settings → Notifications → remaude → Allow Notifications; if remaude is not listed there, remove the Home Screen icon, add it again and press here'
          : 'notifications are blocked for this site — allow them in the browser’s site settings (padlock icon in the address bar), then press again'
      );
    if (Notification.permission !== 'granted' && (await Notification.requestPermission()) !== 'granted')
      throw new Error('permission dismissed — press again and choose “Allow”');

    const reg = await navigator.serviceWorker.ready;
    const raw = atob(publicKey.replace(/-/g, '+').replace(/_/g, '/'));
    const appKey = Uint8Array.from(raw, (c) => c.charCodeAt(0));
    const sub =
      (await reg.pushManager.getSubscription()) ??
      (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: appKey }));
    const saveRes = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sub),
    });
    if (!saveRes.ok) throw new Error('the relay did not accept the subscription');
    this.textContent = '🔔 Notifications enabled ✓';
    notifyStatus('this device will get notifications', true);
  } catch (e) {
    notifyStatus(e.message);
  }
};

$('restart-server').onclick = () => {
  // no confirmation: open chats reopen themselves, so a restart costs nothing
  sendTo(settingsTarget(), { type: 'restart_server' });
  $('host-settings').hidden = true;
};

// The CLI the sessions here are. Its version is shown whether or not anything can
// be done about it: a model released today can be held back by a CLI from July,
// and that is invisible from anywhere else in the app.
function renderCli(state) {
  const line = $('cli-status');
  const button = $('cli-update');
  // a host from before this existed says nothing about its CLI, and a row that
  // reads "unknown" for ever is worse than no row
  $('cli-block').hidden = !state;
  if (!state) return;
  button.hidden = !state.stale;
  if (state.checking) {
    line.className = '';
    line.textContent = 'CLI: checking…';
    return;
  }
  button.disabled = false;
  // Claude Code and the npm package it ships in are numbered differently (2.1.220
  // against 0.3.220), and the two side by side read as unrelated. So the line is
  // the version people know and the button is the package pair, where an arrow
  // between them says they belong together.
  button.textContent = `⬆ Update (${state.pkg} → ${state.latest})`;
  line.className = state.stale ? 'warn' : '';
  if (!state.cli && !state.pkg) line.textContent = 'CLI: not installed in this folder';
  else if (state.stale) line.textContent = `CLI ${state.cli ?? state.pkg} — an update is available`;
  else if (state.latest) line.textContent = `CLI ${state.cli ?? state.pkg} — up to date`;
  else line.textContent = `CLI ${state.cli ?? state.pkg} — npm did not answer`;
}

$('cli-update').onclick = () => {
  // no confirmation either: it ends in the restart above, which costs nothing.
  // The panel stays open — the install takes a while and says so on its own line.
  sendTo(settingsTarget(), { type: 'update_cli' });
};

// What old subagent transcripts weigh on that computer, and the button that cuts
// them down to the task and the answer. null while the host is still counting.
let subagentSpace = null;

const diskSize = (bytes) => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);

function renderSubagents(state) {
  const line = $('subagents-status');
  const button = $('subagents-clean');
  subagentSpace = state;
  button.textContent = state?.running ? 'Cleaning up…' : 'Clean up now';
  button.disabled = !state?.files || state.running;
  line.className = '';
  if (!state) line.textContent = 'Subagent transcripts: counting…';
  else if (state.failed) line.textContent = 'Subagent transcripts: could not be measured';
  else {
    const free = state.files ? `up to ${diskSize(state.freeable)} can be freed` : 'nothing to clean up';
    line.textContent = `Subagent transcripts: ${diskSize(state.total)} · ${free}`;
  }
  if (state?.done?.error) {
    line.className = 'warn';
    line.textContent = `Cleanup failed: ${state.done.error}`;
  } else if (state?.done) {
    line.className = state.done.errors ? 'warn' : 'ok';
    line.textContent += ` · freed ${diskSize(state.done.freed)}`;
    if (state.done.errors) line.textContent += `, ${state.done.errors} files could not be cut`;
  }
  $('subagents-daily-text').textContent = state?.days > 0 ? `Clean up daily (older than ${state.days} days)` : 'Clean up daily';
  renderSubagentsBackup();
}

function renderSubagentsBackup() {
  const waiting = $('set-subagents-daily').checked && subagentSpace?.backup && !subagentSpace.backup.good;
  $('subagents-backup').textContent = waiting ? 'The daily cleanup waits: there is no good backup from the last two days.' : '';
}

$('set-subagents-daily').onchange = renderSubagentsBackup;

$('subagents-clean').onclick = () => {
  const { files, freeable, days, backup } = subagentSpace;
  const last = backup.lastOk ? new Date(backup.lastOk).toLocaleString() : 'never';
  const safety = backup.good
    ? `Last good backup: ${last}.`
    : `⚠ There is no good backup from the last two days (last one: ${last}). What is cut may be gone for good.`;
  if (
    !confirm(
      `Clean up ${files} subagent transcripts older than ${days} days, up to ${diskSize(freeable)}?\n\nThe task and the final answer of each stay; the work in between is erased. The chats themselves are not touched.\n\n${safety}`
    )
  )
    return;
  sendTo(settingsTarget(), { type: 'clean_subagents' });
  renderSubagents({ ...subagentSpace, done: null, running: true });
};

// Server mode: the host restarts outside the desktop session and the session ends,
// leaving a machine nobody is logged into that still answers from anywhere. The
// chats come back like any restart, but everything else open on that desktop does
// not — so unlike the restart above, this one asks. The host refuses outright
// unless it can be started again with nobody at the keyboard; when it refuses, the
// reason is already on the line under the button.
let serverModeArmed = null;

function renderServerMode(state) {
  disarmServerMode();
  const status = $('server-mode-status');
  // a host from before this existed says nothing about it: offering the button
  // there would promise something nobody on that end knows how to do
  $('server-mode').hidden = !state;
  $('server-mode').disabled = !state?.ready;
  status.textContent = state?.reason ?? '';
  status.className = state?.already ? 'ok' : state?.reason && !state.checking ? 'warn' : '';
}

function disarmServerMode() {
  clearTimeout(serverModeArmed);
  serverModeArmed = null;
  $('server-mode').textContent = '🖥 Server mode';
  $('server-mode').classList.remove('armed');
}

$('server-mode').onclick = function () {
  if (serverModeArmed) {
    disarmServerMode();
    sendTo(settingsTarget(), { type: 'server_mode' });
    $('host-settings').hidden = true;
    return;
  }
  this.textContent = 'Sign out of this computer? Press again';
  this.classList.add('armed');
  serverModeArmed = setTimeout(disarmServerMode, 6000);
};

setModeSelect($('permission-mode').value); // highlight bypass on startup

$('hide-tools').checked = localStorage.getItem('hideTools') === '1';
feedHost.classList.toggle('hide-tools', $('hide-tools').checked);
$('hide-tools').addEventListener('change', function () {
  localStorage.setItem('hideTools', this.checked ? '1' : '0');
  feedHost.classList.toggle('hide-tools', this.checked);
  // with the box ticked the history came without tools at all: showing them
  // means reading it again. Ticking it needs nothing — they are simply hidden.
  const chat = !this.checked && activeChatId && chats.get(activeChatId);
  if (chat) {
    chat.historyRequested = false;
    chat.historyLoaded = false;
    requestHistory(activeChatId);
  }
});

// inline comments in the document viewer; requests go to the host that owns the active chat
// threads inside a chat: replies hang off a message and answers land there
chatThreads.initThreads({
  request: (obj, chatId) => sendTo(chatHostId(chatId), obj),
  openDoc: openMentionedDoc, // a thread hangs off this chat, so its files resolve the same way
});

docComments.initDocComments({
  request: (obj, hostId) =>
    sendTo(hostId ?? chatHostId(activeChatId), {
      ...obj,
      // a question may have to open (or start) the document's own chat — it
      // should come up in the mode the header is set to, like any new chat here
      ...(obj.type === 'ask_llm_comment' ? { permissionMode: $('permission-mode').value } : {}),
    }),
});

bootFromCache();
connect();
