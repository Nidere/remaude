// The host agent's local server: the web UI's static files + the WebSocket protocol.
// It only listens on 127.0.0.1 — we reach the outside world through the relay (see README).
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  unlinkSync,
  existsSync,
  statSync,
  readdirSync,
  openSync,
  readSync,
  closeSync,
  mkdirSync,
  watchFile,
  unwatchFile,
} from 'node:fs';
import { homedir, userInfo, hostname, setPriority, constants as osConstants } from 'node:os';
import { join, dirname, extname, resolve, sep, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { HostAgent } from './agent.js';
import {
  listSessions,
  sessionIds,
  loadHistory,
  sessionFile,
  mapEntry,
  listAllSessionFiles,
  searchSessionFile,
  slugFor,
  isSessionId,
  copySession,
} from './transcripts.js';
import { DEFAULT_PROFILE, createProfile, profileDir, profileEnv, nameComplaint } from './profiles.js';
import { RelayLink } from './relay-link.js';
import { startNotifyInbox } from './notify-inbox.js';
import { InboxIndex, foldFolders } from './inbox-index.js';
import { ImageIndex } from './image-index.js';
import { listExtensions, manifestOf, buildPage, runCommand, runAction, projectFile } from './extensions.js';
import { TurnTags } from './turn-tags.js';
import { ChatHistories } from './chat-histories.js';
import { chatToMarkdown, exportFileName } from './export-md.js';
import { threadMark, threadIdInText } from './thread-mark.js';
import { withSenderMark } from './sender-mark.js';
import { AgentRows } from './agent-rows.js';
import { agentNoticeText } from './agent-notice.js';
import { judgePermission } from './perm-judge.js';
import { measureSubagents, trimSubagents } from './trim-subagents.js';
import { backupStatus } from './backup-status.js';
import {
  sidecarPath,
  isSidecarPath,
  docPathOfSidecar,
  loadThreads,
  saveThreads,
  makeReply,
  seenFor,
  markThreadSeen,
  unseenThreadIds,
  commentedPaths,
} from './comments.js';

// Port and config are overridable so a second instance can be started safely
// (tests, or a throwaway host) without touching the real one's state.
const PORT = Number(process.env.REMAUDE_PORT ?? 7699);
const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'web');
const CONFIG_PATH = process.env.REMAUDE_CONFIG ?? join(homedir(), '.remaude', 'host.json');

// A host is alive well before it listens, and for those seconds the watchdog
// (scripts/start-host.ps1) has no port to find. It reads this file instead and
// leaves a host that is still starting alone — it used to start a second one,
// and a third a minute later. Beside the config and named for the port, so a
// throwaway host neither speaks for the real one nor leaves a file in its folder.
const PID_PATH = join(dirname(CONFIG_PATH), `host.${PORT}.pid`);
function notePid(pid) {
  try {
    mkdirSync(dirname(PID_PATH), { recursive: true });
    writeFileSync(PID_PATH, String(pid));
  } catch (e) {
    console.error(`could not write ${PID_PATH}: ${e.message}`);
  }
}
notePid(process.pid);

// Everything started from a chat is a descendant of this process, builds included,
// and on a machine they have filled to the last core the interface must still get
// its turn. Windows does not hand "above normal" down: the children start at
// normal. Elsewhere raising a priority takes root, and children would inherit it.
if (process.platform === 'win32') {
  try {
    setPriority(osConstants.priority.PRIORITY_ABOVE_NORMAL);
  } catch (e) {
    console.error(`could not raise the host's priority: ${e.message}`);
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

// ---------- config (list of projects) ----------

function loadConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
  } catch {
    return { projects: [] };
  }
}

async function saveConfig(config) {
  await mkdir(dirname(CONFIG_PATH), { recursive: true });
  await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2));
}

// ---------- state ----------

const config = loadConfig();

// The author name on messages (groundwork for group chats): userName in host.json,
// defaulting to the OS user name.
let userName = config.userName ?? userInfo().username;

// The model chats start with (the header select still switches any chat):
// defaultModel in host.json, opus out of the box.
const defaultModel = () => config.defaultModel ?? 'opus';

// The projects root: configured in ~/.remaude/host.json (projectsRoot),
// defaulting to Documents\Projects if it exists, otherwise the home folder.
let projectsRoot =
  config.projectsRoot ??
  (existsSync(join(homedir(), 'Documents', 'Projects')) ? join(homedir(), 'Documents', 'Projects') : homedir());
// ---------- system prompt: the host and project levels ----------

/**
 * Everything appended to a session's prompt below the remaude level, which lives
 * in chat.js because it describes the product and changes with it. First the
 * account this session runs as, which the host knows and the session cannot work
 * out; then the machine and the folder, written by the owner from the web UI.
 * Those two are kept in host.json rather than in the project: what can be
 * committed belongs in the project's own CLAUDE.md, and what cannot must not
 * end up in a repository the owner may not even own.
 */
function systemPromptFor(projectPath) {
  const parts = [];
  const account = accountPrompt(projectPath);
  if (account) parts.push(account);
  const host = (config.hostPrompt ?? '').trim();
  if (host)
    parts.push(
      '## This machine\n\nWhat the owner of this computer wants every session on it to know — its tools, its\n' +
        'accounts, the things about it that surprise people. True wherever this session runs,\n' +
        `whatever the project.\n\n${host}`
    );
  const project = (config.projectPrompts?.[resolve(projectPath)] ?? '').trim();
  if (project)
    parts.push(
      '## This project\n\nWhat the owner wants known about this folder in particular. It is kept outside the\n' +
        "repository on purpose — anything the project itself owns belongs in its CLAUDE.md,\n" +
        `where it is visible in git and works without remaude.\n\n${project}`
    );
  return parts.join('\n\n');
}

// ---------- Claude accounts (profiles) ----------

/** Every profile this host knows: the one that was always here, then the owner's. */
function allProfiles() {
  return [DEFAULT_PROFILE, ...(config.profiles ?? [])];
}

/**
 * The machine's default account: the one every project that has not picked its own is worked
 * on under. The owner chooses it; until they do it is the account that was always here.
 * A default that is no longer on the list falls back rather than failing.
 */
function defaultProfileName() {
  const chosen = config.defaultProfile;
  return chosen && allProfiles().includes(chosen) ? chosen : DEFAULT_PROFILE;
}

/** Which account a project is worked on under. An unknown one falls back rather than failing. */
function profileOf(projectPath) {
  const chosen = config.projectProfiles?.[resolve(projectPath)];
  return chosen && allProfiles().includes(chosen) ? chosen : defaultProfileName();
}

/** Put to sleep the idle chats of these projects, so their next message starts them under the account they now have. */
function sleepIdleChats(projects) {
  for (const project of projects) for (const chat of project.chats.values()) if (chat.status === 'idle') chat.sleep();
}

/**
 * Which account a session is, told to the session itself — because it cannot
 * work this out. `~/.claude.json` looks like the answer and is not: it holds the
 * identity of whichever account is the default here, while a session on another
 * one reads and writes a different directory entirely. A chat asked whose
 * account it is spends its time on that file and answers with someone else's
 * email, confidently. So the fact is stated rather than left to be discovered.
 *
 * Nothing is said when there is only one account on this machine: then the
 * obvious place is also the right one, and the paragraph is noise in every prompt.
 */
function accountPrompt(projectPath) {
  if (allProfiles().length < 2) return '';
  const name = profileOf(projectPath);
  return (
    "## This session's Claude account\n\n" +
    `This session is signed in as the account named **${name}**, and its login, settings\n` +
    `and \`.claude.json\` are in \`${profileDir(name)}\`.\n\n` +
    'There is more than one Claude account on this machine, each with a directory of\n' +
    'its own. Anything about *this* session — who it is, what it may spend, what it has\n' +
    'been configured with — is read from the path above, which is also what\n' +
    '`CLAUDE_CONFIG_DIR` points at whenever it is set. `~/.claude.json` and `~/.claude/`\n' +
    'answer the same questions about a different account; reading them instead is the\n' +
    'standing mistake here, and it looks exactly like a right answer.'
  );
}

const clients = new Set();
const pendingPermissions = new Map(); // requestId -> {resolve, chatId}
// chatId -> messages to replay on reconnect; a reopened chat's are read off disk
// only when first asked for (see chat-histories.js)
const chatHistories = new ChatHistories({
  // the tail was started before the history was read and knows none of its uuids yet
  onLoad: (chatId, messages) => {
    const seen = tails.get(chatId)?.seen;
    if (seen) for (const m of messages) if (m.uuid) seen.add(m.uuid);
  },
});
const backgroundWork = new Map(); // chatId -> [{id, type, description}], live background tasks as the session last reported
const tails = new Map(); // chatId -> {file, offset, restBuf, seen, ownTexts, listener}
const tailWaits = new Map(); // chatId -> timer, while the transcript is still to appear

// A chat in bypass is only ever asked when Claude Code's own safety check fires;
// a separate small session looks at those first (see perm-judge.js). permJudge in
// host.json switches it off.
const permJudgeOn = () => config.permJudge !== false;

/** A line from the host itself in a chat's feed — not a message of the session. */
function hostNotice(chatId, text) {
  const msg = { type: 'remaude_notice', text, timestamp: new Date().toISOString() };
  pushHistory(chatId, msg);
  broadcast({ type: 'chat_message', chatId, msg });
}

const agent = new HostAgent({
  extraPrompt: systemPromptFor,
  sessionEnv: (projectPath) => profileEnv(profileOf(projectPath)),
  onPermissionRequest: async ({ chat, toolName, input, suggestions, signal }) => {
    let note = null;
    if (chat.permissionMode === 'bypassPermissions' && permJudgeOn()) {
      const verdict = await judgePermission({
        toolName,
        input,
        cwd: chat.cwd,
        history: chatHistories.get(chat.id),
        env: profileEnv(profileOf(chat.cwd)),
        signal,
      });
      console.log(`perm judge: ${chat.id} ${toolName} -> ${verdict ? `${verdict.decision}: ${verdict.reason}` : 'no verdict'}`);
      if (signal.aborted) return { behavior: 'deny', message: 'aborted' };
      if (verdict?.decision === 'allow') {
        hostNotice(chat.id, `🛡 ${toolName} approved automatically: ${verdict.reason}`);
        return { behavior: 'allow', updatedInput: input };
      }
      note = verdict ? `🛡 ${verdict.reason}` : '🛡 the automatic check gave no answer';
    }
    return askPermission({ chat, toolName, input, suggestions, signal, note });
  },
});

function askPermission({ chat, toolName, input, suggestions, signal, note }) {
  return new Promise((resolvePerm) => {
    const requestId = randomUUID();
    pendingPermissions.set(requestId, {
      chatId: chat.id,
      toolName,
      input,
      suggestions,
      note,
      resolve: (result) => {
        pendingPermissions.delete(requestId);
        broadcast({ type: 'permission_closed', requestId });
        resolvePerm(result);
      },
    });
    signal.addEventListener('abort', () => {
      pendingPermissions.get(requestId)?.resolve({ behavior: 'deny', message: 'aborted' });
    });
    broadcast({ type: 'permission_request', requestId, chatId: chat.id, toolName, input, suggestions, note });
    relayLink?.push({
      title: 'remaude: waiting for permission',
      body: `${toolName} · ${chat.title ?? 'chat'}`,
      tag: `perm-${chat.id}`,
    });
  });
}

for (const p of config.projects) {
  try {
    agent.addProject(p);
  } catch (e) {
    console.error(`project unavailable: ${p} (${e.message})`);
  }
}

// ---------- surviving restarts: open chats are saved and reopened ----------

function saveOpenChats() {
  config.openChats = [...agent.allChats()]
    .filter((c) => c.status !== 'closed' && (c.sessionId || c.resumeId))
    .map((c) => ({
      projectPath: c.cwd,
      sessionId: c.sessionId ?? c.resumeId,
      // every resume (a host restart included) mints a fresh session id; the old
      // ones are remembered so an old transcript never opens as a second chat
      pastIds: [...(c.pastIds ?? [])].slice(-20),
      title: c.title ?? null,
      permissionMode: c.permissionMode,
      // a reopened session says nothing about itself until it is spoken to, so
      // the header would sit empty; what it ran as is remembered here instead
      model: c.model ?? null,
      // and separately, what to ask the next session for — see modelRequestOf
      modelRequest: c.requested ?? null,
      effort: c.effort ?? null,
      pinned: c.pinned || undefined,
    }));
  saveConfig(config);
}

// Anthropic releases a new Opus and every chat should be on it the next time it
// opens. That only happens if the alias is what gets resumed: a chat reopened on
// the `claude-opus-5` its session happened to report stays on that version for
// ever, however many have come out since.
const MODEL_FAMILIES = ['fable', 'mythos', 'opus', 'sonnet', 'haiku'];

/**
 * What to ask the next session for. `modelRequest` is what the person picked;
 * chats saved before it existed have only the version their session resolved to,
 * and collapsing that back to its family is how a chat deliberately set to fable
 * survives the upgrade instead of quietly becoming an opus one.
 */
function modelRequestOf({ modelRequest, model } = {}) {
  if (modelRequest) return modelRequest;
  const short = String(model ?? '')
    .replace(/^claude-/, '')
    .replace(/-[\d.]+.*$/, '');
  return MODEL_FAMILIES.includes(short) ? short : null;
}

/**
 * A chat's name belongs to the conversation, not to the window it is open in:
 * it is kept per session id so the list of past chats shows it too, and so
 * closing a chat does not throw its name away.
 */
function nameSession(chat) {
  if (!chat?.title) return;
  config.chatNames ??= {};
  for (const id of sessionIdsOf(chat)) config.chatNames[id] = chat.title;
  saveConfig(config);
}

/** The shared path for opening a saved session (open_session and the auto-restore at startup). */
function openSavedSession(
  projectPath,
  sessionId,
  { permissionMode, title, pastIds, model, modelRequest, effort, asleep, pinned } = {},
) {
  if (!isSessionId(sessionId)) throw new Error('bad session id');
  for (const chat of agent.allChats()) {
    if (chat.sessionId === sessionId || chat.resumeId === sessionId || chat.pastIds?.has(sessionId)) return chat;
  }
  const abs = resolve(projectPath);
  const wanted = modelRequestOf({ modelRequest, model }) || defaultModel();
  const chat = agent.createChat(abs, { resume: sessionId, permissionMode, model: wanted, asleep });
  chat.resumeId = sessionId;
  chat.pastIds = new Set(pastIds ?? []);
  chat.title = title ?? null;
  chat.model = model ?? wanted; // what the header shows until the session speaks for itself
  if (effort) chat.effort = effort;
  if (pinned) chat.pinned = true;
  // Not read here: at startup this runs for every open chat, and the port waits for
  // all of them. But the read, whenever it comes, stops where the file ends now —
  // what is written after this moment reaches the feed through the tail, and a
  // late read that took it in as well would have it twice, or swallow it as seen.
  const file = sessionFile(abs, sessionId);
  const bytes = file ? statSync(file).size : 0;
  chatHistories.defer(chat.id, () =>
    bytes ? loadHistory(abs, sessionId, { defaultAuthor: userName, bytes }) : [],
  );
  startTail(chat);
  return chat;
}

// Reopened asleep, every one of them. A sidebar of thirty chats used to be
// thirty `claude` processes from the moment the host started — eleven gigabytes
// of sessions nobody had spoken to that day. Each wakes when it is opened or
// written to, and the history the feed shows comes off disk either way.
for (const oc of config.openChats ?? []) {
  try {
    openSavedSession(oc.projectPath, oc.sessionId, { ...oc, asleep: true });
    console.log(`reopened: ${oc.title ?? oc.sessionId}`);
  } catch (e) {
    console.error(`reopen failed: ${oc.sessionId} (${e.message})`);
  }
}

agent.on('chat_message', ({ chatId, msg }) => {
  // The SDK hangs a structured copy of every tool's output on the message —
  // whole files, screenshots, command output — that the feed never reads. Kept,
  // it swelled a busy chat's history to 47 MB in memory: a page too big for the
  // relay, which dropped the tunnel and asked for it again, round and round.
  if (msg.tool_use_result !== undefined) {
    msg = { ...msg };
    delete msg.tool_use_result;
  }
  // The session's whole list of live background work, sent whenever it changes:
  // workflows, background commands and agents alike. Only Agent calls used to
  // keep a chat awake, so a workflow waited on for an hour died with the chat
  // put to sleep under it. Ambient tasks are watchers, not work.
  if (msg.type === 'system' && msg.subtype === 'background_tasks_changed') {
    setBackgroundWork(
      chatId,
      (msg.tasks ?? []).filter((t) => !t.ambient).map((t) => ({ id: t.task_id, type: t.task_type, description: t.description })),
    );
  }
  // That list lags behind, both ways; the task's own events do not
  if (msg.type === 'system' && msg.subtype === 'task_started') startBackgroundTask(chatId, msg);
  if (msg.type === 'system' && msg.subtype === 'task_updated' && msg.patch?.is_backgrounded) backgroundTask(chatId, msg.task_id);
  if (msg.type === 'system' && msg.subtype === 'task_updated' && ENDED_TASK.has(msg.patch?.status)) endBackgroundTask(chatId, msg.task_id);
  if (msg.type === 'system' && msg.subtype === 'task_notification') endBackgroundTask(chatId, msg.task_id);
  // the reply names the message it answers — that decides whose turn it is
  if (!msg.parent_tool_use_id) turnTags.answering(chatId, msg.user_message_uuid);
  // a service turn (comment thread, chat naming): tag everything it says so the feed can hide it
  const serviceTurn = serviceTurns.get(chatId);
  if (serviceTurn && !serviceTurn.contested) msg.threadRef = serviceTurn.threadId ?? '@service';
  // A turn answering inside a chat thread: tagged so it lands there instead of
  // the feed — the live token stream included, or the feed paints a bubble of
  // an answer that belongs to the thread and never takes it back.
  const threadTag = turnTags.active(chatId);
  if (threadTag) {
    msg.chatThread = threadTag;
    if (msg.type !== 'stream_event') rememberThreadMessage(threadTag, msg.uuid);
  }
  // Subagent bookkeeping goes first: a background agent's completion arrives as
  // a harness notification — a plain user message the feed skips — and reading
  // it after the skips below is how those rows came to run forever.
  if (msg.type === 'assistant' || msg.type === 'user') trackAgents(chatId, msg);
  // The session replays a message back to us as it takes it into work; that is
  // when a turn begins, and the message itself says whether it belongs to a
  // thread. Tool results come back as user messages too — they arrive mid-turn
  // and say nothing about whose turn it is.
  if (msg.type === 'user' && msg.parent_tool_use_id === null && !hasToolResult(msg))
    turnTags.begin(chatId, threadIdInText(plainTextOf(msg)));
  // We broadcast user input ourselves in handleSend (otherwise it duplicates with the SDK's
  // replay), so plain text user messages of the main dialogue are skipped here.
  if (msg.type === 'user' && msg.parent_tool_use_id === null && !hasToolResult(msg)) return;
  // replies to harness continuations ("No response requested.") are noise in a
  // chat feed — filtered here as well as in the transcript reader
  if (msg.type === 'assistant' && msg.parent_tool_use_id === null && isHarnessNoise(msg)) return;
  if (msg.type !== 'stream_event') pushHistory(chatId, msg);
  broadcast({ type: 'chat_message', chatId, msg });
  if (msg.type === 'system' && msg.subtype === 'init') {
    // the id this chat was resumed from joins its chain of past identities
    const inited = findChatSafe(chatId);
    if (inited) {
      inited.pastIds ??= new Set();
      if (inited.resumeId) inited.pastIds.add(inited.resumeId);
      inited.pastIds.delete(inited.sessionId);
      nameSession(inited); // the resume minted a new id — it answers to the same name
    }
    sendChatMeta(chatId);
    saveOpenChats(); // the sessionId is now known — record it so we can reopen the chat
    try {
      startTail(findChat(chatId)); // follow foreign writes to the shared transcript
    } catch {
      /* the chat may already be gone */
    }
  }
  // remember what was actually said last: that, not the chat name, is what makes
  // a completion notification worth reading
  if (msg.type === 'assistant' && msg.parent_tool_use_id === null) {
    const text = (msg.message?.content ?? [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
      .trim();
    if (text) lastReplies.set(chatId, text);
  }
  if (msg.type === 'result') {
    const done = findChatSafe(chatId);
    if (done) done.lastActiveAt = Date.now(); // the hour of quiet starts here
    // the service turn's text has to be captured while lastReplies still holds it
    finishServiceTurn(chatId);
    turnTags.end(chatId); // this turn is over; the next one speaks for itself
    // The turn is over: a foreground agent that never reported back is gone.
    // Background ones outlive the turn by design — they keep their row.
    const aborted = agentsOf(chatId).abortForeground();
    if (aborted.length) {
      for (const id of aborted) retireAgent(chatId, id);
      broadcastAgents(chatId);
    }
    refreshLimits(true);
    sendChatMeta(chatId);
    // nobody has this chat on screen — worth buzzing the phone. Merely having a
    // tab open elsewhere must not silence it, or the push never fires at all.
    // a guest reading the chat must not silence the owner's own phone
    if (![...clients].some((c) => !c.guest && c.watching === chatId)) {
      let title = null;
      try {
        title = findChat(chatId).title;
      } catch {
        /* the chat may have been closed */
      }
      const reply = lastReplies.get(chatId);
      relayLink?.push({
        title: title ? title.replace(/\s+/g, ' ').slice(0, 40) : 'remaude',
        body: reply ? reply.replace(/\s+/g, ' ').slice(0, 200) : 'task finished',
        tag: `done-${chatId}`,
      });
    }
    lastReplies.delete(chatId);
  }
});

const lastReplies = new Map(); // chatId -> last assistant text, for the push body

// ---------- sleeping chats ----------
// A chat costs a process only while it is being used. Nothing here decides that
// a chat is over — it keeps its place, its name and its history, and the next
// word wakes it.

// an hour untouched; the probes turn it down to seconds
const IDLE_SLEEP_MS = Number(process.env.REMAUDE_IDLE_SLEEP_MS) || 60 * 60 * 1000;
const SLEEP_SWEEP_MS = Math.min(60 * 1000, Math.max(500, IDLE_SLEEP_MS / 4));

/** Someone is about to use this chat: bring the session back if it is away. */
function wakeChat(chat) {
  if (!chat) return chat;
  chat.lastActiveAt = Date.now();
  if (chat.status !== 'sleeping') return chat;
  chat.wake();
  broadcast(stateSnapshot());
  return chat;
}

// The session's list lags both ways: an agent that finished stays on it until the
// next turn picks up its report, and one resumed by a message joined it only a
// minute after it was back at work. The task's own start and end come at once, so
// they decide, and the list only fills in what they have not said. A resumed task
// keeps its id: a start wipes out an earlier end, or the agent would stay hidden.
const ENDED_TASK = new Set(['completed', 'failed', 'killed']);
const taskEdges = new Map(); // chatId -> {listed, started: Map(id -> task), ended: Set(id)}

function edgesOf(chatId) {
  if (!taskEdges.has(chatId)) taskEdges.set(chatId, { listed: [], started: new Map(), ended: new Set() });
  return taskEdges.get(chatId);
}

/** The list is shown too: a chat waiting on a workflow otherwise looks like one that hangs. */
function setBackgroundWork(chatId, listed) {
  const edges = edgesOf(chatId);
  edges.listed = listed;
  for (const id of edges.ended) if (!listed.some((t) => t.id === id)) edges.ended.delete(id); // the list caught up
  for (const id of edges.started.keys()) if (listed.some((t) => t.id === id)) edges.started.delete(id); // here too
  showBackgroundWork(chatId);
}

function showBackgroundWork(chatId) {
  const { listed, started, ended } = edgesOf(chatId);
  const tasks = [
    ...listed.filter((t) => !ended.has(t.id)),
    ...[...started.values()].filter((t) => t.backgrounded).map(({ id, type, description }) => ({ id, type, description })),
  ];
  const before = backgroundWork.get(chatId) ?? [];
  if (tasks.length === before.length && tasks.every((t, i) => t.id === before[i].id)) return;
  if (tasks.length) backgroundWork.set(chatId, tasks);
  else backgroundWork.delete(chatId);
  broadcast({ type: 'background', chatId, tasks });
}

/** A foreground task is remembered too: moved to the background later, it has to be shown then. */
function startBackgroundTask(chatId, msg) {
  if (!msg.task_id || msg.ambient) return;
  const edges = edgesOf(chatId);
  edges.ended.delete(msg.task_id);
  if (!edges.listed.some((t) => t.id === msg.task_id))
    edges.started.set(msg.task_id, { id: msg.task_id, type: msg.task_type, description: msg.description, backgrounded: msg.is_backgrounded !== false });
  showBackgroundWork(chatId);
}

function backgroundTask(chatId, taskId) {
  const task = taskEdges.get(chatId)?.started.get(taskId);
  if (!task || task.backgrounded) return;
  task.backgrounded = true;
  showBackgroundWork(chatId);
}

function endBackgroundTask(chatId, taskId) {
  if (!taskId) return;
  const edges = edgesOf(chatId);
  edges.started.delete(taskId);
  edges.ended.add(taskId);
  showBackgroundWork(chatId);
}

/** The process is gone, and its tasks with it; the next one starts with an empty list. */
function forgetBackgroundWork(chatId) {
  taskEdges.delete(chatId);
  if (!backgroundWork.has(chatId)) return;
  backgroundWork.delete(chatId);
  broadcast({ type: 'background', chatId, tasks: [] });
}

setInterval(() => {
  let changed = false;
  for (const chat of agent.allChats()) {
    if (chat.status !== 'idle') continue; // thinking, or waiting to be let through
    if (Date.now() - chat.lastActiveAt < IDLE_SLEEP_MS) continue;
    // a background agent is still out there. Only a running one counts: a row
    // that has finished is merely burning down its half-minute on screen
    if (agentsOf(chat.id).running) continue;
    if (backgroundWork.get(chat.id)?.length) continue; // a workflow or a background command is still going
    if (!chat.sleep()) continue;
    forgetBackgroundWork(chat.id);
    changed = true;
    console.log(`asleep: ${chat.title ?? chat.id}`);
  }
  if (changed) broadcast(stateSnapshot());
}, SLEEP_SWEEP_MS).unref?.();

/** What the ✕ on a chat does: the session ends, the transcript stays to be reopened. */
function closeChat(chat) {
  chat.close();
  for (const p of agent.projects.values()) p.chats.delete(chat.id);
  chatHistories.delete(chat.id);
  turnTags.forget(chat.id);
  lastContext.delete(chat.id);
  chatAgents.delete(chat.id); // close() has already ended them; the rows go with the chat
  stopTail(chat.id);
}

// Some projects are a stream of one-off questions, and closing them by hand was
// a chore. Such a project can name a number of hours: a chat whose transcript
// has not moved for that long closes the way ✕ closes it, and stays reachable
// through "past chats". The transcript's mtime is the clock, not lastActiveAt —
// that one restarts with the host, and every restart would buy a day of grace.
// Pinned chats, busy ones and ones with work in the background are left alone.
setInterval(() => {
  let changed = false;
  for (const project of agent.projects.values()) {
    const hours = config.projectAutoClose?.[project.path];
    if (!(hours > 0)) continue;
    for (const chat of [...project.chats.values()]) {
      if (chat.pinned) continue;
      if (chat.status === 'thinking' || chat.status === 'waiting_permission') continue;
      if (agentsOf(chat.id).running || backgroundWork.get(chat.id)?.length) continue;
      const file = sessionFile(chat.cwd, chat.sessionId ?? chat.resumeId);
      const last = file ? statSync(file).mtimeMs : chat.lastActiveAt;
      if (!last || Date.now() - last < hours * 3600_000) continue;
      closeChat(chat);
      changed = true;
      console.log(`auto-closed: ${chat.title ?? chat.id}`);
    }
  }
  if (changed) {
    saveOpenChats();
    broadcast(stateSnapshot());
  }
}, 10 * 60_000).unref?.();

const lastContext = new Map(); // chatId -> the last count that came back
const countingContext = new Set(); // chats with a count already on the way

// Which models the header may offer. The four names used to be written into the
// page, which meant a model released on Tuesday was invisible until someone
// edited the HTML — and a model the account cannot reach was offered anyway.
// The CLI knows both, so it is asked.
const modelsCache = new Map(); // profile -> the model rows
let modelsAt = 0;
let modelsFetching = false;
const MODELS_TTL = 30 * 60 * 1000;

/** @returns {Promise<boolean>} whether anything new arrived and the header is worth resending */
async function refreshModels(force = false) {
  if (modelsFetching) return false;
  if (!force && modelsAt && Date.now() - modelsAt < MODELS_TTL) return false;
  modelsFetching = true;
  try {
    const fresh = await agent.modelsByProfile(profileOf);
    if (!Object.keys(fresh).length) return false; // nothing awake to ask — try again next time
    modelsAt = Date.now();
    for (const [profile, models] of Object.entries(fresh)) modelsCache.set(profile, models);
    return true;
  } catch {
    return false;
  } finally {
    modelsFetching = false;
  }
}

/**
 * Chat metadata for the header: model, mode, how full the context is, effort.
 *
 * The header goes out at once and the count follows in a second message. The
 * count is slow — measured at 3-8s on an empty session and worse on a full one
 * — and a session resumed but never spoken to does not answer it at all: the
 * call does not fail, it simply never returns. Waiting on it swallowed the
 * whole header (no model, no mode, no effort), and giving up early meant the
 * number was never shown at all.
 */
async function sendChatMeta(chatId) {
  let chat;
  try {
    chat = findChat(chatId);
  } catch {
    return;
  }
  const meta = () => ({
    type: 'chat_meta',
    chatId,
    model: chat.model,
    permissionMode: chat.permissionMode,
    effort: chat.effort ?? hostEffort,
    context: lastContext.get(chatId) ?? null,
    models: modelsCache.get(profileOf(chat.cwd)) ?? null,
  });
  broadcast(meta());
  refreshModels()
    .then((ok) => ok && broadcast(meta()))
    .catch(() => {});
  if (countingContext.has(chatId)) return; // one count at a time, however often the header is asked for
  countingContext.add(chatId);
  try {
    // long enough to outlast a real count, short enough to release a hung one
    const u = await Promise.race([chat.contextUsage(), new Promise((r) => setTimeout(() => r(null), 20000))]);
    if (!u) return; // no answer — the header keeps the number it already had
    lastContext.set(chatId, {
      percentage: Math.round(u.percentage),
      totalTokens: u.totalTokens,
      maxTokens: u.maxTokens,
    });
    if (u.model) chat.model = u.model;
    broadcast(meta());
  } catch {
    /* the session may already be dead */
  } finally {
    countingContext.delete(chatId);
  }
}

// Effort: the host's effective default taken from the Claude Code settings (the documented default is high)
let hostEffort = 'high';
try {
  const settings = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf-8'));
  if (settings.effortLevel) hostEffort = settings.effortLevel;
} catch {
  /* no such file — we stay on high */
}
agent.on('chat_status', ({ chatId, status }) => {
  // The session is over — put to sleep, fallen over, or closed. Whatever it had
  // out there died with it, and nothing will ever report back.
  if (status === 'sleeping' || status === 'closed') endAgents(chatId);
  if (status === 'idle') lastWorked.set(chatId, Date.now());
  broadcast({ type: 'chat_status', chatId, status });
});
agent.on('chat_error', ({ chatId, error }) =>
  broadcast({ type: 'chat_error', chatId, error: String(error?.message ?? error) })
);

// ---------- inbox of documents written for the user ----------
// Two sources. Marked files (a `<!-- remaude -->` first line) anywhere in a
// project are recorded as a session writes them, together with the chat. What
// lies under .remaude/ is followed on disk (inbox-index.js), whoever put it
// there and however; the record here only adds whose it is. Content is always
// read from disk, since the file may have changed or moved on since.

const ARTIFACTS_PATH = join(homedir(), '.remaude', 'artifacts.json');
const INBOX_MARKER = '<!-- remaude -->';

// Files handed over from a browser arrive in pieces — a gigabyte will not fit
// in one frame, and nothing should have to hold it whole in memory. Each piece
// is appended as it lands; the map only remembers where the writing is up to.
const arriving = new Map(); // "chatId:uploadId" -> {path, bytes}
const UPLOAD_MAX = 1024 * 1024 * 1024;

// Folders the explorer never shows: thousands of files nobody browses to.
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', '.next', '.cache', 'dist-cache']);

function loadArtifacts() {
  try {
    return JSON.parse(readFileSync(ARTIFACTS_PATH, 'utf-8'));
  } catch {
    return [];
  }
}
let artifacts = loadArtifacts();

function saveArtifacts() {
  mkdirSync(dirname(ARTIFACTS_PATH), { recursive: true });
  writeFile(ARTIFACTS_PATH, JSON.stringify(artifacts, null, 2)).catch(() => {});
}

function isInboxPath(p) {
  return /[\\/]\.remaude[\\/]/.test(p);
}

// The inbox lives inside the project, but it is not the project: notes written
// for one person, handoffs, saved conversations. It keeps itself out of the
// repository by ignoring itself — no need to edit a .gitignore the project owns,
// and nothing to remember for whoever works here next.
const INBOX_IGNORE = `# remaude's inbox: written for the person working here, not part of the project.
# This folder keeps itself out of the repository — including this file.
*
`;

function ensureInboxIgnored(path) {
  const root = /^(.*[\\/]\.remaude)(?:[\\/]|$)/.exec(resolve(path))?.[1];
  if (!root) return;
  const file = join(root, '.gitignore');
  try {
    if (existsSync(file)) return;
    mkdirSync(root, { recursive: true });
    writeFileSync(file, INBOX_IGNORE);
  } catch {
    /* a read-only checkout, a folder that vanished — the document still matters more */
  }
}

// A secret message — a key, a password — goes to a file, and the chat only
// learns where it is. This is for tidiness, not safety: the text stays out of
// the feed, the drafts and the chat's title, and a session that uses it through
// the path keeps it out of its transcript as well.
function saveSecret(cwd, text) {
  const dir = join(cwd, '.remaude', 'secrets');
  mkdirSync(dir, { recursive: true });
  ensureInboxIgnored(dir);
  const stamp = new Date().toISOString().slice(0, 19).replace('T', '_').replace(/:/g, '-');
  let target = join(dir, `secret-${stamp}.txt`);
  for (let n = 2; existsSync(target); n++) target = join(dir, `secret-${stamp} (${n}).txt`);
  writeFileSync(target, text);
  return target;
}

/** What the session is told instead of the secret, in front of whatever else came with it. */
function withSecretPointer(content, path) {
  const note =
    `🔒 Секрет сохранён в файл: ${path}\n` +
    'Пользуйся им через файл (подставляй в команду, передавай путь) и не выводи содержимое в ответ, код или коммиты.';
  if (Array.isArray(content)) return [{ type: 'text', text: note }, ...content];
  return content ? `${note}\n\n${content}` : note;
}

/** First heading or first non-empty line — a human label for the list. */
function docTitle(file) {
  try {
    const head = readFileSync(file, 'utf-8').slice(0, 2000).split('\n');
    for (const line of head) {
      const text = line.replace(INBOX_MARKER, '').trim();
      if (!text) continue;
      return text.replace(/^#+\s*/, '').slice(0, 80);
    }
  } catch {
    /* unreadable — fall back to the file name */
  }
  return null;
}

function rememberArtifact(path, chatId, { uploaded = false } = {}) {
  const abs = resolve(path);
  ensureInboxIgnored(abs);
  const chat = findChatSafe(chatId);
  claimed.set(abs.toLowerCase(), Date.now());
  if (dismissed.delete(abs.toLowerCase())) saveDismissed(); // written again, or asked for: it is back
  const existing = artifacts.find((a) => a.path.toLowerCase() === abs.toLowerCase());
  const entry = {
    path: abs,
    chatId,
    sessionId: chat?.sessionId ?? chat?.resumeId ?? null,
    projectPath: chat?.cwd ?? null,
    // an upload may be a gigabyte of anything: only a document is opened for its heading
    title: abs.toLowerCase().endsWith('.md') ? docTitle(abs) : null,
    addedAt: existing?.addedAt ?? Date.now(),
  };
  if (uploaded || existing?.uploaded) entry.uploaded = true;
  if (existing) Object.assign(existing, entry);
  else artifacts.push(entry);
  saveArtifacts();
  broadcast({ type: 'artifact_added', artifact: entry });
}

// Taken off the list by the owner. The files are still in .remaude/, so without
// this the folder would put them straight back.
const DISMISSED_PATH = join(dirname(CONFIG_PATH), 'inbox-dismissed.json');
const dismissed = new Set(
  (() => {
    try {
      return JSON.parse(readFileSync(DISMISSED_PATH, 'utf-8'));
    } catch {
      return [];
    }
  })()
);
function saveDismissed() {
  mkdirSync(dirname(DISMISSED_PATH), { recursive: true });
  writeFile(DISMISSED_PATH, JSON.stringify([...dismissed], null, 2)).catch(() => {});
}

const claimed = new Map(); // lowercased path -> when a chat was recorded as its author by name
const lastWorked = new Map(); // chatId -> when its turn ended

/** The one chat working in this project now, or a moment ago. Two of them, and nobody can say whose a file is. */
function soleWorker(project) {
  const chats = [...(agent.findProject(project)?.chats.values() ?? [])].filter(
    (c) =>
      c.status === 'thinking' ||
      c.status === 'waiting_permission' ||
      backgroundWork.get(c.id)?.length ||
      Date.now() - (lastWorked.get(c.id) ?? 0) < 2000
  );
  return chats.length === 1 ? chats[0].id : null;
}

const inboxIndex = new InboxIndex({
  author: soleWorker,
  onChange(project, added) {
    const byPath = new Map(artifacts.map((a) => [a.path.toLowerCase(), a]));
    let credited = false;
    for (const { path, author } of added) {
      const key = path.toLowerCase();
      const chat = author && findChatSafe(author);
      // an upload or a Write names its chat itself, and knows better
      if (!chat || dismissed.has(key) || Date.now() - (claimed.get(key) ?? 0) < 10_000) continue;
      const entry = {
        path,
        chatId: chat.id,
        sessionId: chat.sessionId ?? chat.resumeId ?? null,
        projectPath: chat.cwd,
        title: inboxIndex.get(path)?.title ?? null,
        addedAt: Date.now(),
      };
      if (byPath.has(key)) Object.assign(byPath.get(key), entry);
      else artifacts.push(entry);
      credited = true;
    }
    for (const [key, at] of claimed) if (Date.now() - at > 10_000) claimed.delete(key);
    if (credited) saveArtifacts();
    broadcast({ type: 'inbox_changed', projectPath: project });
  },
});

/** Start following a project's inbox, and forget records of files that left it while nobody was looking. */
async function followInbox(project) {
  await inboxIndex.watch(project);
  const root = join(resolve(project), '.remaude').toLowerCase() + sep;
  const before = artifacts.length;
  artifacts = artifacts.filter((a) => !a.path.toLowerCase().startsWith(root) || inboxIndex.get(a.path) || existsSync(a.path));
  if (artifacts.length !== before) saveArtifacts();
}

/** Everything the inbox holds for a project: its .remaude/ folder, and marked files from elsewhere. */
function inboxOf(project) {
  const root = join(project, '.remaude').toLowerCase() + sep;
  const byPath = new Map(artifacts.map((a) => [a.path.toLowerCase(), a]));
  const out = [];
  for (const f of inboxIndex.list(project)) {
    const key = f.path.toLowerCase();
    if (dismissed.has(key)) continue;
    const a = byPath.get(key);
    const by = a ?? fileChats[key];
    out.push({
      path: f.path,
      rel: f.rel,
      name: basename(f.path),
      size: f.size,
      title: f.title,
      addedAt: a?.addedAt ?? f.addedAt,
      projectPath: project,
      chatId: by?.chatId ?? null,
      sessionId: by?.sessionId ?? null,
      uploaded: Boolean(a?.uploaded) || f.rel.startsWith('uploads/'),
      record: a,
    });
  }
  for (const a of artifacts) {
    if (resolve(a.projectPath ?? '') !== project || a.path.toLowerCase().startsWith(root)) continue;
    const size = sizeOf(a.path);
    out.push({ ...a, name: basename(a.path), size, missing: size === null, record: a });
  }
  return out;
}

const inInbox = (path) =>
  !dismissed.has(resolve(path).toLowerCase()) && Boolean(artifactByPath(path) ?? inboxIndex.get(path));

// ---------- which chat last worked on a file ----------
// Asking Claude about a document is only worth anything in the session that
// wrote it — that one has the reasoning behind it in context. Every successful
// Write/Edit is recorded here, for any file, not just inbox ones.

const FILE_CHATS_PATH = join(homedir(), '.remaude', 'file-chats.json');
const FILE_CHATS_MAX = 2000;

let fileChats = (() => {
  try {
    const data = JSON.parse(readFileSync(FILE_CHATS_PATH, 'utf-8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
})();

function saveFileChats() {
  mkdirSync(dirname(FILE_CHATS_PATH), { recursive: true });
  writeFile(FILE_CHATS_PATH, JSON.stringify(fileChats, null, 2)).catch(() => {});
}

function rememberFileChat(path, chatId) {
  const chat = findChatSafe(chatId);
  if (!chat) return;
  fileChats[resolve(path).toLowerCase()] = {
    chatId,
    sessionId: chat.sessionId ?? chat.resumeId ?? null,
    projectPath: chat.cwd,
    at: Date.now(),
  };
  const keys = Object.keys(fileChats);
  if (keys.length > FILE_CHATS_MAX) {
    // drop the oldest — this is a convenience index, not a record to keep forever
    const oldest = keys.sort((a, b) => (fileChats[a].at ?? 0) - (fileChats[b].at ?? 0)).slice(0, keys.length - FILE_CHATS_MAX);
    for (const k of oldest) delete fileChats[k];
  }
  saveFileChats();
}

// ---------- project extensions ----------
// A project's extension runs a command from its repository on this machine, so
// the owner says yes to it once, to the manifest as it is: a changed manifest is
// a different thing to say yes to. Kept per project and extension id.

const EXT_APPROVED_PATH = join(homedir(), '.remaude', 'ext-approved.json');
let extApproved = (() => {
  try {
    return JSON.parse(readFileSync(EXT_APPROVED_PATH, 'utf-8')) ?? {};
  } catch {
    return {};
  }
})();
const extKey = (project, id) => `${resolve(project).toLowerCase()}|${id}`;
const extIsApproved = (project, m) => !m.command || extApproved[extKey(project, m.id)] === m.hash;

/** The project of a chat the owner has open, for anything an extension asks. */
function extProject(chatId) {
  return resolve(findChat(chatId).cwd);
}

/** How big a file is, or null if it is gone. */
function sizeOf(path) {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

/** A Write/Edit landed: index it when the file marks itself as the user's. */
function trackArtifact(chatId, filePath) {
  const abs = resolve(filePath);
  // a comments sidecar was (re)written — that is a comments change, not a new document
  if (isSidecarPath(abs)) {
    broadcastComments(docPathOfSidecar(abs));
    return;
  }
  if (!existsSync(abs) || !statSync(abs).isFile()) return;
  if (!isInboxPath(abs)) {
    try {
      if (!readFileSync(abs, 'utf-8').slice(0, 200).includes(INBOX_MARKER)) return;
    } catch {
      return;
    }
  }
  rememberArtifact(abs, chatId);
}

// ---------- inline comments on documents ----------
// Threads live in a sidecar next to the .md (see comments.js). The server is a
// thin gate: it checks access, stamps authorship, keeps per-person read marks
// and tells every open client when something changed. Payloads are personal
// (each person has their own read marks), so updates are per-client sends, not
// one shared broadcast.

function identityOf(ws) {
  return ws.guest ? ws.guest.email : '@owner';
}

function authorNameOf(ws) {
  return ws.guest ? ws.guest.email.split('@')[0] : userName;
}

function artifactByPath(path) {
  const abs = resolve(String(path ?? ''));
  return artifacts.find((a) => a.path.toLowerCase() === abs.toLowerCase()) ?? null;
}

/**
 * Can this be read rather than downloaded?
 *
 * The browser asks for text whenever it means to *show* a file; this decides
 * whether showing it makes sense, so a click on a name in a chat never dumps a
 * zip into the viewer, and never downloads a note the person wanted to read.
 */
const TEXT_FILE =
  /\.(md|txt|log|csv|tsv|json|jsonl|ya?ml|toml|ini|xml|html?|css|m?js|cjs|tsx?|jsx|py|rb|go|rs|java|kt|c|h|cpp|sh|ps1|bat|sql|patch|diff|gitignore|env)$/i;
const readableAsText = (path) => TEXT_FILE.test(String(path));

/** The project a path belongs to (the deepest one, if projects nest), or null. */
function projectOf(absPath) {
  const p = resolve(absPath).toLowerCase();
  let best = null;
  for (const root of agent.projects.keys()) {
    const r = root.toLowerCase();
    if (p !== r && !p.startsWith(r + '\\') && !p.startsWith(r + '/')) continue;
    if (!best || root.length > best.length) best = root;
  }
  return best;
}

/**
 * Documents are readable from two places: the inbox index, and anywhere inside
 * an added project — many projects keep their docs as the work itself, next to
 * the code. Collaborators only ever reach the projects shared with them.
 */
function canReadDoc(ws, path) {
  const abs = resolve(String(path ?? ''));
  const a = artifactByPath(abs);
  if (a && (!ws.guest || guestCanSeeDoc(ws.guest, a))) return true;
  const project = projectOf(abs);
  if (!project) return false;
  if (!ws.guest) return true;
  return hasHostAccess(ws.guest.email) || projectSharedWith(project, ws.guest.email);
}

/**
 * Where a link written in a document (or a file named in a chat) actually
 * leads. Resolved here rather than in the browser: only this side knows where a
 * project ends, and a link that walks out of it must not open anything.
 */
function resolveDocHref(ws, { from, href, projectPath }) {
  // a link inside a document counts from that document; a file named in a
  // chat message counts from the project the chat lives in
  let baseDir;
  let project;
  if (from) {
    const base = resolve(String(from));
    if (!canReadDoc(ws, base)) throw new Error('no access to this document');
    baseDir = dirname(base);
    project = projectOf(base);
  } else {
    project = agent.findProject(resolve(String(projectPath ?? '')))?.path;
    if (!project) throw new Error('no such project');
    baseDir = project;
  }
  const [rawPath, anchor] = String(href ?? '').split('#');
  if (!rawPath) throw new Error('nothing to open');
  let target = decodeURI(rawPath).replace(/\//g, sep);
  // a link starting at the root means the project's root, not the disk's
  if (target.startsWith(sep)) {
    if (!project) throw new Error('this document is not inside a project');
    target = join(project, target);
  } else if (!/^[a-z]:[\\/]/i.test(target)) {
    target = join(baseDir, target);
  }
  target = resolve(target);
  if (!canReadDoc(ws, target)) throw new Error('that link leads outside this project');
  if (!existsSync(target) || !statSync(target).isFile()) {
    // a session often names a file without its folder — `principles.md` for
    // docs/principles.md — so a name from a chat is looked for in the project,
    // and then in its inbox, where a session's documents to the owner live
    const rel = decodeURI(rawPath);
    const found = from
      ? null
      : (findInProject(project, rel) ?? findInProject(join(project, '.remaude'), rel, INBOX_SKIP));
    if (!found || !canReadDoc(ws, found)) throw new Error('no such file');
    target = found;
  }
  return { target, anchor };
}

/** Folders a file named in a chat is never looked for in: copies and machinery. */
const SEARCH_SKIP = new Set(['node_modules', 'worktrees', 'dist', 'build', 'target', 'out']);
/** The same inside the inbox, which also keeps the project's secrets. */
const INBOX_SKIP = new Set([...SEARCH_SKIP, 'secrets']);

/**
 * The one file in the project whose path ends with `rel`, nearest the root.
 * Two equally near are an error naming both — guessing would open the wrong one.
 */
function findInProject(project, rel, skip = SEARCH_SKIP) {
  const want = rel
    .split(/[\\/]+/)
    .filter((s) => s && s !== '.')
    .map((s) => s.toLowerCase());
  if (!want.length || want.includes('..')) return null;
  const tail = want.join(sep);
  let level = [project];
  let seen = 0;
  while (level.length && seen < 20000) {
    const hits = [];
    const next = [];
    for (const dir of level) {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.name.startsWith('.')) continue;
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (!skip.has(e.name.toLowerCase())) next.push(full);
        } else if (e.isFile() && e.name.toLowerCase() === want[want.length - 1]) {
          const lower = full.toLowerCase();
          if (lower.endsWith(sep + tail)) hits.push(full);
        }
      }
      seen++;
    }
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) {
      const list = hits.map((h) => h.slice(project.length + 1).replace(/\\/g, '/')).join(', ');
      throw new Error(`several files named ${want.join('/')}: ${list}`);
    }
    level = next;
  }
  return null;
}

/** The pictures a document may show, by extension. */
const IMAGE_TYPES = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
};

/** Only markdown opens in the viewer, and only what this client may read. */
function requireDoc(ws, path) {
  const abs = resolve(String(path ?? ''));
  if (!abs.toLowerCase().endsWith('.md')) throw new Error('comments only work on markdown documents');
  if (!canReadDoc(ws, abs)) throw new Error('no access to this document');
  return abs;
}

/** May this guest see this document at all? Mirrors the share grants. */
function guestCanSeeDoc(guest, a) {
  const email = guest.email;
  if (hasHostAccess(email)) return true;
  if (a.projectPath && projectSharedWith(a.projectPath, email)) return true;
  if (a.sessionId && (config.shares?.[a.sessionId] ?? []).includes(email)) return true;
  if (a.chatId && guestChatIds(guest).has(a.chatId)) return true;
  return false;
}

function commentsPayload(ws, docPath) {
  const identity = identityOf(ws);
  return {
    type: 'comments',
    path: resolve(docPath),
    threads: loadThreads(docPath),
    seen: seenFor(identity, docPath),
    me: identity,
  };
}

/** Unread counts per document — what lights the red dots in the inbox and the explorer. */
function badgePayload(ws) {
  const identity = identityOf(ws);
  const perDoc = {};
  let total = 0;
  const paths = new Map(); // lowercased -> as written, so one file is counted once
  for (const p of [...artifacts.map((a) => a.path), ...commentedPaths()])
    if (p.toLowerCase().endsWith('.md')) paths.set(p.toLowerCase(), p);
  for (const path of paths.values()) {
    if (!canReadDoc(ws, path)) continue;
    const n = unseenThreadIds(identity, path, loadThreads(path)).length;
    if (n) {
      perDoc[path] = n;
      total += n;
    }
  }
  return { type: 'comments_badge', total, perDoc };
}

/** A document's comments changed: refresh threads and badges for everyone allowed to look. */
function broadcastComments(docPath) {
  for (const ws of clients) {
    if (ws.readyState !== ws.OPEN || !canReadDoc(ws, docPath)) continue;
    send(ws, commentsPayload(ws, docPath));
    send(ws, badgePayload(ws));
  }
}

// A service turn: the chat is currently answering something that is not part
// of the conversation — a comment thread, or a request to name the chat. Its
// messages are tagged so the web feed keeps them out of view, and its final
// text is consumed by finishServiceTurn. 'contested' flips when a human
// message interleaves — from then on the turn is a normal visible one.
const serviceTurns = new Map(); // chatId -> {kind: 'thread'|'title', threadId?, path?, askAt, contested}

/**
 * The chat to ask in: the session that last wrote this file, resumed if it was
 * closed — anywhere else the question lands without the reasoning behind the
 * document. A file nobody here has touched gets a chat of its own, so the
 * answer starts from the document instead of somebody else's conversation.
 */
function chatForDoc(docPath, { permissionMode } = {}) {
  const a = artifactByPath(docPath);
  const known = fileChats[resolve(docPath).toLowerCase()] ?? (a ? { chatId: a.chatId, sessionId: a.sessionId, projectPath: a.projectPath } : null);

  if (known) {
    let chat = known.chatId ? findChatSafe(known.chatId) : null;
    const sid = known.sessionId;
    if (!chat && sid)
      for (const c of agent.allChats())
        if (c.sessionId === sid || c.resumeId === sid || c.pastIds?.has(sid)) {
          chat = c;
          break;
        }
    if (!chat && sid && known.projectPath && existsSync(known.projectPath)) {
      try {
        chat = openSavedSession(known.projectPath, sid, { permissionMode });
        saveOpenChats();
        broadcast(stateSnapshot());
      } catch {
        chat = null; // the transcript may be gone — fall through to a fresh chat
      }
    }
    if (chat && chat.status !== 'closed') return { chat, fresh: false };
  }

  const project = projectOf(docPath) ?? (a?.projectPath ? resolve(a.projectPath) : null);
  if (!project) throw new Error('this file is not inside any project');
  const chat = agent.createChat(project, { model: defaultModel(), permissionMode });
  chat.title = `📄 ${basename(docPath)}`;
  rememberFileChat(docPath, chat.id); // the next question about this file lands here too
  broadcast(stateSnapshot());
  return { chat, fresh: true };
}

function threadPrompt(docPath, thread, question, fresh = false) {
  const replies = (thread.replies ?? []).map((r) => `${r.author}: ${r.text}`).join('\n\n');
  return [
    // the marker stays the very first line: the feed hides a turn by it
    '[remaude: a question from an inline-comment thread — hidden from the chat feed]',
    fresh ? 'This chat has not seen this document before — read it first, and whatever it refers to.' : null,
    `The document ${docPath} has a comment thread on this fragment:`,
    '"""',
    thread.anchor?.quote || '(the fragment could not be quoted)',
    '"""',
    'The thread so far:',
    replies || '(no replies yet)',
    '',
    question ? `The new question: ${question}` : 'Reply to the thread above.',
    '',
    'Answer in ONE message, in the language of the thread. Your final text is added to the thread automatically — do not edit the comments sidecar file yourself. Start your reply with the exact line `[remaude: thread reply]` (it is stripped before posting), then the reply itself. Read the document or the code first if that makes the answer better.',
  ]
    .filter((line) => line !== null)
    .join('\n');
}

/** The service turn is over: its final text becomes a thread reply or the chat's name. */
function finishServiceTurn(chatId) {
  const turn = serviceTurns.get(chatId);
  if (!turn) return;
  serviceTurns.delete(chatId);
  const finalText = (lastReplies.get(chatId) ?? '').replace(/^\s*\[remaude[^\]]*\]\s*/, '').trim();
  try {
    if (turn.kind === 'title') {
      // a contested turn answered the human, not the naming request — drop it
      if (turn.contested || !finalText) return;
      const title = finalText.split('\n')[0].replace(/^["'«»„“”]+|["'«»„“”]+$/g, '').trim().slice(0, 60);
      const chat = findChatSafe(chatId);
      if (!chat || !title) return;
      chat.title = title;
      nameSession(chat);
      saveOpenChats();
      broadcast(stateSnapshot());
      return;
    }
    const threads = loadThreads(turn.path);
    const thread = threads.find((t) => t.id === turn.threadId);
    if (thread && finalText && !thread.replies.some((r) => r.role === 'assistant' && r.createdAt >= turn.askAt)) {
      thread.replies.push(makeReply({ author: 'Claude', authorId: '@llm', role: 'assistant', text: finalText }));
      saveThreads(turn.path, threads);
    }
    const a = artifactByPath(turn.path);
    for (const ws of clients) {
      if (ws.readyState !== ws.OPEN) continue;
      if (ws.guest && (!a || !guestCanSeeDoc(ws.guest, a))) continue;
      send(ws, { type: 'llm_thread_done', path: turn.path, threadId: turn.threadId });
    }
    broadcastComments(turn.path);
  } catch (e) {
    console.error('service turn failed:', e.message);
  }
}

// ---------- drafts ----------
// A long message being written is work, and losing it to a restart, a closed
// tab or a cleared cache is the cheapest kind of loss to prevent. The browser
// keeps its own copy for speed and for offline; this one is the copy that
// survives everything and reaches the person's other devices.

const DRAFTS_PATH = join(homedir(), '.remaude', 'drafts.json');
const DRAFT_MAX = 100_000; // characters — dozens of pages, and a ceiling on the file

let drafts = (() => {
  try {
    const data = JSON.parse(readFileSync(DRAFTS_PATH, 'utf-8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
})();

function saveDrafts() {
  mkdirSync(dirname(DRAFTS_PATH), { recursive: true });
  writeFile(DRAFTS_PATH, JSON.stringify(drafts, null, 2)).catch(() => {});
}

/**
 * Drafts are filed under the chat's session id, and looked up under every id
 * that chat has ever had — a resume mints a new one, and that is precisely the
 * moment a draft used to disappear.
 */
//
// A draft also belongs to a person, not only to a chat. A shared chat is open
// in the owner's browser and in the guest's at once, and what one of them is
// typing is nobody else's business until it is sent. The owner's drafts keep
// the bare ids they always had; a guest's are filed under their email in front.
function draftPrefix(who) {
  return who === '@owner' ? '' : `${who}|`;
}

function draftIdsOf(chat, who) {
  const p = draftPrefix(who);
  return [...sessionIdsOf(chat), chat.id].map((id) => p + id);
}

function draftKeyOf(chat, who) {
  return draftPrefix(who) + (chat.sessionId ?? chat.resumeId ?? chat.id);
}

function draftFor(chat, who) {
  for (const id of draftIdsOf(chat, who)) if (drafts[id]) return drafts[id];
  return null;
}

// ---------- threads inside a chat ----------
// A thread is not a separate session — it is a subset of this chat's messages
// wearing the same tag. What you write there goes into the session as usual;
// the reply is tagged, kept out of the feed and shown inside the thread.
//
// Two ways a message is known to belong to a thread, because neither alone
// survives everything: replies are remembered by uuid, and your own messages
// carry the tag in their first line — the uuid of a message we typed ourselves
// only appears in the transcript, which we deliberately never read back.

const CHAT_THREADS_PATH = join(homedir(), '.remaude', 'chat-threads.json');

let chatThreads = (() => {
  try {
    const list = JSON.parse(readFileSync(CHAT_THREADS_PATH, 'utf-8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
})();

function saveChatThreads() {
  mkdirSync(dirname(CHAT_THREADS_PATH), { recursive: true });
  writeFile(CHAT_THREADS_PATH, JSON.stringify(chatThreads, null, 2)).catch(() => {});
}

/** Every session id this chat has ever answered to — threads outlive resumes. */
function sessionIdsOf(chat) {
  return new Set([chat.sessionId, chat.resumeId, ...(chat.pastIds ?? [])].filter(Boolean));
}

function threadsOfChat(chat) {
  const ids = sessionIdsOf(chat);
  return chatThreads.filter((t) => ids.has(t.sessionId));
}

function threadById(chat, threadId) {
  return threadsOfChat(chat).find((t) => t.id === threadId) ?? null;
}

function rememberThreadMessage(threadId, uuid) {
  const thread = chatThreads.find((t) => t.id === threadId);
  if (!thread || !uuid || thread.messageIds.includes(uuid)) return;
  thread.messageIds.push(uuid);
  saveChatThreads();
}

/** Mark the messages that belong to threads, for a client rebuilding a chat. */
function annotateThreads(chatId, messages) {
  const chat = findChatSafe(chatId);
  if (!chat) return messages;
  const mine = threadsOfChat(chat);
  if (!mine.length) return messages;
  const byUuid = new Map();
  for (const t of mine) for (const uuid of t.messageIds) byUuid.set(uuid, t.id);
  return messages.map((m) => {
    if (m.chatThread) return m;
    const id = byUuid.get(m.uuid) ?? (m.type === 'user' ? threadIdInText(plainTextOf(m)) : null);
    return id ? { ...m, chatThread: id } : m;
  });
}

/** The opening words of the message a thread hangs off, so the answer knows what it is about. */
function anchorQuote(chatId, thread) {
  const anchor = (chatHistories.get(chatId) ?? []).find((m) => m.uuid && m.uuid === thread.anchorUuid);
  return anchor ? plainTextOf(anchor) : null;
}

/** Put the thread tag in front of what the user typed, whatever shape it came in. */
function withThreadMark(content, threadId, quote = null) {
  const mark = threadMark(threadId, quote);
  if (typeof content === 'string') return `${mark}\n${content}`;
  if (!Array.isArray(content)) return content;
  const i = content.findIndex((b) => b.type === 'text');
  if (i === -1) return [{ type: 'text', text: mark }, ...content];
  return content.map((b, k) => (k === i ? { ...b, text: `${mark}\n${b.text}` } : b));
}

function plainTextOf(msg) {
  const content = msg.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('');
}

function threadsPayload(chatId) {
  const chat = findChatSafe(chatId);
  return {
    type: 'chat_threads',
    chatId,
    threads: threadsOfChat(chat ?? { pastIds: new Set() }).map((t) => ({
      id: t.id,
      anchorUuid: t.anchorUuid,
      createdAt: t.createdAt,
    })),
  };
}

// Which thread the next turn belongs to — the rules live in turn-tags.js.
const turnTags = new TurnTags();

// ---------- subagent tracking ----------
// An Agent tool_use starts one; the matching tool_result ends it; anything still
// running when the turn ends was aborted. The sidebar shows these live, so the
// bookkeeping lives here rather than being guessed at from the feed.

// Where every transcript's pictures are, so that opening the gallery reads only
// what was said since it was last open (see image-index.js).
const imageIndex = new ImageIndex(join(dirname(CONFIG_PATH), 'image-index.json'));

/** Once the host has settled, go over the transcripts nobody has opened yet, one at a time. */
async function readPicturesAhead() {
  for (const project of [...agent.projects.keys()])
    for (const id of sessionIds(project)) {
      const file = sessionFile(project, id);
      if (file) await imageIndex.list(file).catch(() => {});
    }
}

const pendingWrites = new Map(); // toolUseId -> file path, until the write reports back
const chatAgents = new Map(); // chatId -> AgentRows
const AGENT_LINGER_MS = 30_000; // how long a finished agent stays visible

function agentsOf(chatId) {
  if (!chatAgents.has(chatId)) chatAgents.set(chatId, new AgentRows());
  return chatAgents.get(chatId);
}

function broadcastAgents(chatId) {
  broadcast({ type: 'agents', chatId, agents: agentsOf(chatId).list() });
}

/**
 * End every agent this chat still shows running.
 *
 * Called where no report can arrive any more: the turn was cancelled, or the
 * session that was running the agents is gone. Both take the background agents
 * with them, and a row that goes on waiting keeps the chat out of its sleep.
 */
function endAgents(chatId) {
  const ended = chatAgents.get(chatId)?.abortAll() ?? []; // a chat that never had one keeps no rows at all
  if (!ended.length) return;
  for (const id of ended) retireAgent(chatId, id);
  broadcastAgents(chatId);
}

/** A finished row stays on screen for a moment, then goes. */
function retireAgent(chatId, id) {
  setTimeout(() => {
    if (!chatAgents.has(chatId)) return; // the chat was closed in the meantime
    agentsOf(chatId).drop(id);
    broadcastAgents(chatId);
  }, AGENT_LINGER_MS).unref?.();
}

function resultText(block) {
  const c = block.content;
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join(' ');
}

function trackAgents(chatId, msg) {
  let changed = false;
  const content = msg.message?.content;
  if (!Array.isArray(content)) return;
  const rows = agentsOf(chatId);
  // one message is one token: it tells the launch announcement of a background
  // agent apart from the report that actually ends it
  const token = msg.uuid ?? msg.timestamp ?? JSON.stringify(content).slice(0, 64);

  if (msg.type === 'assistant') {
    for (const block of content) {
      // Writes count wherever they happen — a subagent writing a document for
      // the user means exactly what the main thread doing it means, and its
      // work used to reach neither the inbox nor the file→chat index.
      if (block.type === 'tool_use' && (block.name === 'Write' || block.name === 'Edit') && block.input?.file_path)
        pendingWrites.set(block.id, block.input.file_path);
      // agent rows, on the other hand, belong to the main thread: a subagent
      // spawning its own is not a row of this chat
      if (msg.parent_tool_use_id !== null || block.type !== 'tool_use' || block.name !== 'Agent') continue;
      rows.start(block.id, {
        label: block.input?.description ?? block.input?.prompt?.slice(0, 60) ?? 'agent',
        type: block.input?.subagent_type ?? null,
      });
      changed = true;
    }
  }

  if (msg.type === 'user') {
    for (const block of content) {
      if (block.type !== 'tool_result') continue;
      // a write finished: the file exists now, so its marker can be read
      const written = pendingWrites.get(block.tool_use_id);
      if (written) {
        pendingWrites.delete(block.tool_use_id);
        if (!block.is_error) {
          rememberFileChat(written, chatId); // this chat is now the one that knows this file
          trackArtifact(chatId, written);
        }
      }
      const outcome = rows.onToolResult(block.tool_use_id, { text: resultText(block), isError: block.is_error, token });
      if (!outcome) continue;
      changed = true;
      if (outcome === 'finished') retireAgent(chatId, block.tool_use_id);
    }
    // the harness may announce a background agent's completion by its id alone
    const ended = rows.onMention(JSON.stringify(content), { token });
    for (const id of ended) retireAgent(chatId, id);
    if (ended.length) changed = true;
  }

  if (changed) broadcastAgents(chatId);
}

/** A background agent's completion, which arrives as no message at all. */
function trackAgentNotice(chatId, entry) {
  const text = agentNoticeText(entry);
  if (!text) return;
  const ended = agentsOf(chatId).onMention(text, { token: entry.uuid ?? entry.timestamp ?? null });
  for (const id of ended) retireAgent(chatId, id);
  if (ended.length) broadcastAgents(chatId);
}

/** The harness's stand-in for "this turn needs no answer". */
function isHarnessNoise(msg) {
  const content = msg.message?.content;
  if (!Array.isArray(content)) return false;
  const text = content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('')
    .trim();
  return text === 'No response requested.';
}

function hasToolResult(msg) {
  const content = msg.message?.content;
  return Array.isArray(content) && content.some((b) => b.type === 'tool_result');
}

function pushHistory(chatId, msg) {
  chatHistories.push(chatId, msg);
  if (msg.uuid) tails.get(chatId)?.seen.add(msg.uuid);
}

// ---------- transcript sync: two frontends, one shared log ----------
// The SDK does not replay foreign writes into our stream, so while a chat is
// open here, another process (VS Code) may keep appending to the same session
// file. We tail that file: entries we did not produce are mapped and pushed
// into the feed live. Ours are skipped by uuid; typed input, which has no uuid
// on our side, is matched by its text.

// (declared with the other state above — startup reopens chats before this point)

/**
 * Follow this chat's transcript.
 *
 * Two ways it used to follow nothing at all. A chat started here has no
 * transcript when it announces itself — the file appears a second or two later,
 * and a tail that looked once and gave up never looked again. A chat resumed
 * writes to a *new* file, and a tail already sitting on the old one was left
 * where it was. Either way the chat is not being read, and the only thing that
 * is ever said about a finished background agent is said in that file.
 */
function startTail(chat) {
  const sid = chat.sessionId ?? chat.resumeId;
  if (!sid) return;
  const file = sessionFile(chat.cwd, sid);
  if (!file) return waitForTranscript(chat, sid);
  const already = tails.get(chat.id);
  if (already) {
    if (already.file === file) return;
    stopTail(chat.id); // the session moved to another file; follow that one
  }
  const tail = {
    file,
    offset: statSync(file).size,
    restBuf: Buffer.alloc(0),
    // peek: a history still on disk stays there, and tells us its uuids when it is read
    seen: new Set((chatHistories.peek(chat.id) ?? []).map((m) => m.uuid).filter(Boolean)),
    ownTexts: [],
    listener: () => {
      try {
        drainTail(chat.id, tail);
      } catch (e) {
        console.error('tail error:', e.message);
      }
    },
  };
  watchFile(file, { interval: 1500 }, tail.listener);
  tails.set(chat.id, tail);
}

/** The session has said hello but written nothing yet — look again until it does. */
function waitForTranscript(chat, sid, attempt = 0) {
  clearTimeout(tailWaits.get(chat.id));
  tailWaits.delete(chat.id);
  if (attempt >= 120) return; // two minutes: a session that wrote nothing by then never will
  const timer = setTimeout(() => {
    tailWaits.delete(chat.id);
    if (chat.status === 'closed') return;
    if (sessionFile(chat.cwd, sid)) startTail(chat);
    else waitForTranscript(chat, sid, attempt + 1);
  }, 1000);
  timer.unref?.();
  tailWaits.set(chat.id, timer);
}

function stopTail(chatId) {
  clearTimeout(tailWaits.get(chatId));
  tailWaits.delete(chatId);
  const tail = tails.get(chatId);
  if (!tail) return;
  unwatchFile(tail.file, tail.listener);
  tails.delete(chatId);
}

function drainTail(chatId, tail) {
  let size;
  try {
    size = statSync(tail.file).size;
  } catch {
    return; // the file may briefly vanish on rotation
  }
  if (size < tail.offset) {
    tail.offset = size; // truncated — start following from the new end
    tail.restBuf = Buffer.alloc(0);
    return;
  }
  if (size === tail.offset) return;
  chatHistories.get(chatId); // the chat is talking: `seen` below needs what it said before

  const chunk = Buffer.alloc(Math.min(size - tail.offset, 8 * 1024 * 1024));
  const fd = openSync(tail.file, 'r');
  let read;
  try {
    read = readSync(fd, chunk, 0, chunk.length, tail.offset);
  } finally {
    closeSync(fd);
  }
  tail.offset += read;

  // split on the last newline so multi-byte characters never get cut mid-sequence
  const data = Buffer.concat([tail.restBuf, chunk.subarray(0, read)]);
  const lastNl = data.lastIndexOf(0x0a);
  if (lastNl === -1) {
    tail.restBuf = data;
    return;
  }
  tail.restBuf = Buffer.from(data.subarray(lastNl + 1));

  for (const line of data.subarray(0, lastNl).toString('utf-8').split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.uuid && tail.seen.has(entry.uuid)) continue;
    const msg = mapEntry(entry, { defaultAuthor: userName });
    if (entry.uuid) tail.seen.add(entry.uuid);
    // A background agent's completion is announced by the harness straight into
    // the transcript — the feed has no use for that message and mapEntry drops
    // it, but it is the only word we ever get that the agent has finished.
    if (entry.type === 'user' || entry.type === 'assistant')
      trackAgents(chatId, {
        type: entry.type,
        message: entry.message,
        uuid: entry.uuid ?? null,
        parent_tool_use_id: entry.parentToolUseId ?? null,
      });
    else trackAgentNotice(chatId, entry);
    if (!msg) continue;
    // our own typed input reaches the transcript under a uuid we never saw — match by text
    if (msg.type === 'user' && !msg.parent_tool_use_id) {
      const text =
        typeof msg.message.content === 'string'
          ? msg.message.content
          : msg.message.content?.find?.((b) => b.type === 'text')?.text;
      const i = tail.ownTexts.indexOf(text);
      if (i !== -1) {
        tail.ownTexts.splice(i, 1);
        continue;
      }
    }
    pushHistory(chatId, msg);
    broadcast({ type: 'chat_message', chatId, msg });
  }
}

// ---------- limits (widget) ----------

let lastLimitsAt = 0;
let lastLimits = null; // {profile: limits} — the widget picks the one the open chat belongs to
async function refreshLimits(force = false) {
  if (!force && Date.now() - lastLimitsAt < 60_000) return;
  const fresh = await agent.limitsByProfile(profileOf);
  if (!Object.keys(fresh).length) return;
  lastLimitsAt = Date.now();
  // An account with nothing awake says nothing this time round; its last known
  // numbers are better than an empty widget, so they stay until it speaks again.
  lastLimits = { ...lastLimits, ...fresh };
  broadcast({ type: 'limits', limits: lastLimits });
}

// ---------- relay: the tunnel for remote browsers ----------

// The relay address comes from the environment (the installer writes it there) or from the
// config; there are no hardcoded domains in the code — anyone can deploy this project.
const RELAY_DEFAULT_URL = process.env.REMAUDE_RELAY_URL ?? config.relayUrl ?? null;
let relayLink = null;
let relayUp = false;
// ~/.remaude/notify/*.json from programs on this machine → pushes to the owner (notify-inbox.js).
const notifyInbox = startNotifyInbox({
  dir: join(homedir(), '.remaude', 'notify'),
  canSend: () => relayUp && relayLink != null,
  send: (p) => relayLink.push(p),
});
const virtualClients = new Map(); // id -> VirtualClient
const pendingDeviceApprovals = new Map(); // code -> the ws waiting for the relay's answer

/** A remote browser living behind the relay tunnel — with the interface of a regular ws client. */
class VirtualClient {
  readyState = 1;
  OPEN = 1;
  constructor(id, guest = null) {
    this.id = id;
    this.guest = guest; // {email, sessions: [sessionId]} — a guest of the shared chats
  }
  send(data) {
    relayLink?.sendTo(this.id, data);
  }
}

// ---------- chat sharing (guests) ----------

// ---------- who may see what ----------
// Access is granted at three levels and simply adds up: a single chat, a whole
// project (its future chats included), or the entire host. The relay only needs
// to know *whether* someone has any access — which chats they see is decided
// here, where the grants live.

function shareGrants() {
  return {
    chats: config.shares ?? {}, // sessionId -> [email]
    projects: config.projectShares ?? {}, // projectPath -> [email]
    host: config.hostShares ?? [],
  };
}

function allSharedEmails() {
  const g = shareGrants();
  return [...new Set([...Object.values(g.chats).flat(), ...Object.values(g.projects).flat(), ...g.host])];
}

function announceShares() {
  relayLink?.setShares(allSharedEmails());
}

function hasHostAccess(email) {
  return (config.hostShares ?? []).includes(email);
}

function projectSharedWith(projectPath, email) {
  const list = config.projectShares?.[resolve(projectPath)] ?? [];
  return list.includes(email);
}

/** ids of the live chats available to a guest */
function guestChatIds(guest) {
  const email = guest.email;
  const ids = new Set();
  for (const project of agent.projects.values()) {
    const wholeProject = hasHostAccess(email) || projectSharedWith(project.path, email);
    for (const chat of project.chats.values()) {
      const sid = chat.sessionId ?? chat.resumeId;
      if (wholeProject || (sid && (config.shares?.[sid] ?? []).includes(email))) ids.add(chat.id);
    }
  }
  return ids;
}

function shareKeyForChat(chatId) {
  const chat = findChat(chatId);
  const sid = chat.sessionId ?? chat.resumeId;
  if (!sid) throw new Error('this chat has no session id yet — send at least one message into it');
  return sid;
}

/** The email list behind a scope; `create` makes it exist. */
function shareListFor({ chatId, projectPath, host }, create) {
  if (host) {
    if (create) config.hostShares ??= [];
    return config.hostShares ?? null;
  }
  if (projectPath) {
    const abs = resolve(projectPath);
    if (create) (config.projectShares ??= {})[abs] ??= [];
    return config.projectShares?.[abs] ?? null;
  }
  const sid = shareKeyForChat(chatId);
  if (create) (config.shares ??= {})[sid] ??= [];
  return config.shares?.[sid] ?? null;
}

function currentShare(scope) {
  let emails = [];
  try {
    emails = shareListFor(scope, false) ?? [];
  } catch {
    emails = []; // a chat with no session id yet simply has no shares
  }
  return { ...scope, emails };
}

/** Projects a guest may start new chats in (never new projects). */
function guestProjectPaths(guest) {
  const email = guest.email;
  return [...agent.projects.keys()].filter((p) => hasHostAccess(email) || projectSharedWith(p, email));
}

function guestState(guest) {
  const allowed = guestChatIds(guest);
  const openable = new Set(guestProjectPaths(guest));
  const snapshot = stateSnapshot();
  return {
    ...snapshot,
    guest: true,
    me: guest.email, // the same identity their messages are signed with
    projects: snapshot.projects
      .map((p) => ({ ...p, chats: p.chats.filter((c) => allowed.has(c.id)), canCreate: openable.has(p.path) }))
      // a shared project stays visible even with no chats yet — the guest may start one
      .filter((p) => p.chats.length || openable.has(p.path)),
  };
}

/** Which of the broadcasts a guest gets to see. */
function guestCanSee(guest, obj) {
  if (
    obj.type === 'chat_message' ||
    obj.type === 'chat_status' ||
    obj.type === 'chat_meta' ||
    obj.type === 'chat_error' ||
    obj.type === 'chat_threads'
  )
    return guestChatIds(guest).has(obj.chatId);
  return false; // state is handled separately; permissions/limits/relay — owner only
}

/** Commands that address a document by path — each checked against the share grants. */
const DOC_TYPES = new Set([
  'read_artifact',
  'list_comments',
  'add_comment',
  'reply_comment',
  'edit_comment',
  'delete_comment',
  'resolve_comment',
  'mark_thread_seen',
  'ask_llm_comment',
]);

/** The commands allowed to guests (and only on their own chats). */
const GUEST_TYPES = new Set([
  'send',
  'history',
  'focus',
  'create_chat',
  'list_sessions',
  'open_session',
  'attachments',
  'image',
  'tool_result',
  'upload_file',
  'save_draft',
  'create_thread',
  'open_doc_link', // both ends checked against the share grants inside the handler
  'doc_image', // likewise
  'list_dir', // only inside projects shared with them — dispatch() checks projectPath
  'add_artifact',
  ...DOC_TYPES, // documents and their comment threads — gated per document in dispatch()
]);

function startRelay() {
  if (!config.relay?.token) return;
  relayLink?.stop();
  relayLink = new RelayLink(config.relay.url ?? RELAY_DEFAULT_URL, config.relay.token);
  relayLink.on('client_open', (id, guest) => {
    const vc = new VirtualClient(id, guest);
    virtualClients.set(id, vc);
    initClient(vc);
  });
  relayLink.on('client_msg', (id, data) => {
    const vc = virtualClients.get(id);
    if (vc) dispatch(vc, data);
  });
  relayLink.on('client_close', (id) => {
    clients.delete(virtualClients.get(id));
    virtualClients.delete(id);
  });
  relayLink.on('down', () => {
    for (const vc of virtualClients.values()) clients.delete(vc);
    virtualClients.clear();
  });
  relayLink.on('status', (up) => {
    console.log(`relay ${up ? 'connected' : 'disconnected'}`);
    relayUp = up;
    if (up) announceShares();
    if (up) notifyInbox.tick(); // whatever piled up while the relay was away goes now
    broadcast({ type: 'relay_status', paired: true, connected: up });
  });
  relayLink.on('device_approved', (code, ok) => {
    const requester = pendingDeviceApprovals.get(code);
    pendingDeviceApprovals.delete(code);
    if (requester)
      send(
        requester,
        ok
          ? { type: 'device_approved' }
          : { type: 'error', message: 'the relay did not accept the device code (expired or mistyped)' }
      );
  });
}

// ---------- Claude authentication on the host (logging in from the web UI) ----------

let loginChild = null; // the single active `claude auth login` process
let loginProfile = DEFAULT_PROFILE; // the account it is signing in to

const CLAUDE_JSON_MS = 20_000;

function runClaudeJson(args, profile) {
  return new Promise((resolveRun) => {
    const p = spawn('claude', args, { shell: true, env: profileEnv(profile) });
    // one that never answers must not be waited for, nor left running: with a shell
    // in between, kill() on Windows ends the shell and leaves claude behind
    const timer = setTimeout(() => {
      console.error(`claude ${args.join(' ')}: no answer in ${CLAUDE_JSON_MS / 1000}s, giving up`);
      if (process.platform === 'win32' && p.pid) execFile('taskkill', ['/pid', String(p.pid), '/T', '/F'], { windowsHide: true }, () => {});
      else p.kill();
      resolveRun(null);
    }, CLAUDE_JSON_MS);
    p.on('close', () => clearTimeout(timer));
    p.on('error', () => clearTimeout(timer));
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', () => {
      try {
        resolveRun(JSON.parse(out));
      } catch {
        resolveRun(null);
      }
    });
    p.on('error', () => resolveRun(null));
  });
}

async function claudeAuthStatus(profile) {
  const st = await runClaudeJson(['auth', 'status'], profile);
  return st ? { loggedIn: st.loggedIn, email: st.email, subscriptionType: st.subscriptionType } : null;
}

// ---------- old subagent transcripts (see trim-subagents.js) ----------
// subagentCleanup in host.json turns the daily run on, subagentDays is the age.

const CLEANUP_PATH = join(dirname(CONFIG_PATH), 'subagent-cleanup.json'); // {at, trimmed, freed, settled}
const BACKUP_LOG = join(homedir(), '.remaude', 'backup.log'); // where backup.ps1 writes, whatever our config is
const subagentDays = () => config.subagentDays ?? 30;
let subagentCleaning = false;
let cleanupPutOff = false; // said once in the log, not every hour

async function lastCleanup() {
  try {
    return JSON.parse(await readFile(CLEANUP_PATH, 'utf-8'));
  } catch {
    return {};
  }
}

async function subagentStatus() {
  const { settled } = await lastCleanup();
  const [space, backup] = await Promise.all([measureSubagents({ days: subagentDays(), settled }), backupStatus(BACKUP_LOG)]);
  return { ...space, days: subagentDays(), backup, running: subagentCleaning };
}

async function cleanSubagents() {
  if (subagentCleaning) throw new Error('a cleanup is already running');
  subagentCleaning = true;
  try {
    const { settled } = await lastCleanup();
    const r = await trimSubagents({ days: subagentDays(), settled, write: true });
    const freed = r.before - r.after;
    await writeFile(CLEANUP_PATH, JSON.stringify({ at: Date.now(), trimmed: r.trimmed, freed, settled: r.settled }));
    console.log(`subagent transcripts: ${r.trimmed} cut, ${(freed / 1048576).toFixed(1)} MB freed, ${r.errors.length} errors`);
    for (const e of r.errors.slice(0, 5)) console.error(`subagent transcripts: ${e}`);
    return { trimmed: r.trimmed, freed, errors: r.errors.length };
  } finally {
    subagentCleaning = false;
  }
}

// The day is counted from the last run on disk, so restarts neither repeat nor
// postpone it. What is cut survives only in the backup, hence no backup, no run.
setInterval(async () => {
  if (config.subagentCleanup !== true || !(subagentDays() > 0) || subagentCleaning) return;
  try {
    if (Date.now() - ((await lastCleanup()).at ?? 0) < 86_400_000) return;
    const { good } = await backupStatus(BACKUP_LOG);
    if (!good && !cleanupPutOff) console.log('subagent transcripts: cleanup put off, there is no good backup from the last two days');
    cleanupPutOff = !good;
    if (good) await cleanSubagents();
  } catch (e) {
    console.error(`subagent transcripts: ${e.message}`);
  }
}, 3600_000).unref();

// ---------- server mode: the machine keeps answering with nobody logged into it ----------

const HOST_TASK = 'remaude host'; // the Task Scheduler entry that owns the host on Windows

function powerShell(script) {
  return new Promise((done, fail) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 20e3 },
      (e, stdout) => (e ? fail(e) : done(stdout))
    );
  });
}

/**
 * Whether this computer can become a server — and if not, why not, in words the
 * settings panel can show. Signing the owner out is only safe when something is
 * able to start the host again with nobody at the keyboard; otherwise the machine
 * goes silent until a person walks up to it, which is the one outcome remote
 * access exists to prevent.
 */
async function serverModeStatus() {
  if (process.platform !== 'win32')
    return { ready: false, reason: 'server mode is a Windows arrangement — this host runs elsewhere' };

  const install = 'run scripts/start-host.ps1 -Install -AtBoot on the machine';
  let info;
  try {
    info = JSON.parse(
      await powerShell(`
        $t = Get-ScheduledTask -TaskName '${HOST_TASK}' -ErrorAction SilentlyContinue
        $out = [ordered]@{ task = [bool]$t; logon = ''; boot = $false; session = -1 }
        if ($t) {
          $out.logon = [string]$t.Principal.LogonType
          $out.boot = [bool]($t.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskBootTrigger' })
        }
        $p = Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue
        if ($p) { $out.session = $p.SessionId }
        $out.desktops = @(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'").Count
        [pscustomobject]$out | ConvertTo-Json -Compress
      `)
    );
  } catch (e) {
    return { ready: false, reason: `could not ask the task scheduler: ${e.message}` };
  }

  // Session 0 is where a batch logon lands, and no desktop ever does. Finding
  // ourselves there means the hard half is done — but somebody may have logged in
  // since, and putting the machine back is then only a matter of ending that
  // session. Without this the button would be good once per boot.
  if (info.session === 0)
    return info.desktops
      ? { ready: true, already: true, reason: 'the host is already outside the desktop session — this signs it out' }
      : { ready: false, already: true, reason: 'already a server: no desktop session on this machine' };
  if (!info.task) return { ready: false, reason: `the "${HOST_TASK}" task is not registered — ${install}` };
  if (info.logon !== 'Password')
    return { ready: false, reason: `the "${HOST_TASK}" task only runs while you are signed in — ${install}` };
  if (!info.boot) return { ready: false, reason: `the "${HOST_TASK}" task has no "at startup" trigger — ${install}` };
  return { ready: true, reason: '' };
}

// ---------- the CLI every session here runs ----------

// Sessions are Claude Code, and this is the copy of it they are. Its age is not
// cosmetic: the model catalogue comes down from Anthropic, but its rows carry a
// minimum CLI version, so a model released this morning stays invisible to an
// old install however fresh the catalogue is. That is a thing worth being told
// about rather than discovering by wondering where the new model went.
const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const CLI_PACKAGE = '@anthropic-ai/claude-agent-sdk';
let cliUpdating = false;

/** What is installed: the Claude Code version people know, and the npm package it came in. */
function installedCli() {
  const dir = join(REPO_ROOT, 'node_modules', ...CLI_PACKAGE.split('/'));
  const read = (file, key) => {
    try {
      return JSON.parse(readFileSync(join(dir, file), 'utf-8'))[key] ?? null;
    } catch {
      return null; // installed elsewhere, or a layout we do not know
    }
  };
  return { cli: read('manifest.json', 'version'), pkg: read('package.json', 'version') };
}

/**
 * What npm has. It is a network call on the way to a settings panel, so it is
 * given a short leash: not knowing is a row that says so, while waiting would be
 * a panel that does not open.
 */
async function latestCli() {
  const ask = new Promise((done) => {
    const child = spawn('npm', ['view', CLI_PACKAGE, 'version'], { cwd: REPO_ROOT, shell: true });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => done(null));
    child.on('close', (code) => done(code === 0 ? out.trim().split(/\s+/).pop() || null : null));
  });
  return Promise.race([ask, new Promise((r) => setTimeout(() => r(null), 15_000))]);
}

async function cliStatus() {
  const installed = installedCli();
  const latest = await latestCli();
  return { ...installed, latest, stale: Boolean(latest && installed.pkg && latest !== installed.pkg) };
}

// ---------- WebSocket ----------

function broadcast(obj) {
  const data = JSON.stringify(obj);
  for (const ws of clients) {
    if (ws.readyState !== ws.OPEN) continue;
    if (ws.guest) {
      // guests get only their own chats; state is rebuilt to match their scope
      if (obj.type === 'state') ws.send(JSON.stringify(guestState(ws.guest)));
      else if (guestCanSee(ws.guest, obj)) ws.send(data);
      continue;
    }
    ws.send(data);
  }
}

function stateSnapshot() {
  return {
    type: 'state',
    // who the reader is on this machine — the feed puts their own messages on
    // one side and everybody else's on the other, and names are too weak to
    // decide that: two people called Nikita are still two people
    me: '@owner',
    // the owner's two editable prompt levels, so the settings popups open filled in
    hostPrompt: config.hostPrompt ?? '',
    profiles: allProfiles(),
    defaultProfile: defaultProfileName(),
    projects: [...agent.projects.values()].map((p) => ({
      path: p.path,
      name: config.projectNames?.[p.path] ?? null,
      prompt: config.projectPrompts?.[p.path] ?? '',
      // null means "whatever the default is", so renaming the default never orphans a project
      profile: config.projectProfiles?.[p.path] ?? null,
      autoCloseHours: config.projectAutoClose?.[p.path] ?? null,
      chats: [...p.chats.values()].map((c) => ({
        id: c.id,
        // A sleeping chat has no session running, but it is not anonymous: it is
        // the conversation it will resume. The browser finds its way back to the
        // chat it was reading by this id, and after a restart that is all it has.
        sessionId: c.sessionId ?? c.resumeId ?? null,
        status: c.status,
        title: c.title ?? null,
        model: c.model,
        effort: c.effort ?? hostEffort,
        permissionMode: c.permissionMode,
        background: backgroundWork.get(c.id) ?? [],
        pinned: !!c.pinned,
      })),
    })),
  };
}

const handlers = {
  /** A bare name means a folder in the projects root; a folder that does not exist yet is created. */
  add_project(ws, { path }) {
    if (!/[\\/]/.test(path)) {
      if (path === '.' || path === '..' || path.includes(':')) throw new Error('bad name');
      path = join(projectsRoot, path);
    }
    const abs = resolve(path);
    mkdirSync(abs, { recursive: true });
    agent.addProject(abs);
    followInbox(abs);
    if (!config.projects.includes(abs)) {
      config.projects.push(abs);
      saveConfig(config);
    }
    broadcast(stateSnapshot());
  },

  /** Subfolders of the projects root — so they can be picked from any device, phones included. */
  list_root(ws) {
    let dirs = [];
    let error = null;
    try {
      dirs = readdirSync(projectsRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
        .map((e) => e.name)
        .sort((a, b) => a.localeCompare(b));
    } catch (e) {
      error = e.message;
    }
    send(ws, { type: 'root_listing', root: projectsRoot, dirs, added: [...agent.projects.keys()], error });
  },

  /** Remove a project from the sidebar: its chats are closed, nothing on disk is touched. */
  close_project(ws, { path }) {
    const abs = resolve(path);
    const project = agent.projects.get(abs);
    if (project) {
      for (const chat of project.chats.values()) {
        chat.close();
        chatHistories.delete(chat.id);
        lastContext.delete(chat.id);
        stopTail(chat.id);
      }
      agent.projects.delete(abs);
    }
    inboxIndex.unwatch(abs);
    config.projects = (config.projects ?? []).filter((p) => resolve(p) !== abs);
    saveOpenChats(); // rebuilds the list of open chats from the live ones — the closed ones drop out
    broadcast(stateSnapshot());
  },

  add_from_root(ws, { name }) {
    if (name.includes('/') || name.includes('\\') || name === '..') throw new Error('bad name');
    handlers.add_project(ws, { path: join(projectsRoot, name) });
  },

  create_chat(ws, { projectPath, model, permissionMode }) {
    const chat = agent.createChat(projectPath, { model: model || defaultModel(), permissionMode });
    broadcast(stateSnapshot());
    send(ws, { type: 'chat_created', chatId: chat.id, projectPath: chat.cwd });
  },

  send(ws, { chatId, content, localId, threadId, secret }) {
    const chat = wakeChat(findChat(chatId));
    if (typeof secret === 'string' && secret.trim()) content = withSecretPointer(content, saveSecret(chat.cwd, secret));
    ws.watching = chatId; // whoever is typing here is plainly watching it
    // a human message lands mid-service-turn: the turn is a shared one now, so
    // stop hiding it (a thread answer still gets copied; a title is dropped)
    const serviceTurn = serviceTurns.get(chatId);
    if (serviceTurn) serviceTurn.contested = true;

    // A message written into a thread carries its tag in the first line: that is
    // what still identifies it after a restart, when history is re-read.
    const thread = threadId ? threadById(chat, threadId) : null;
    if (threadId && !thread) throw new Error('no such thread');
    if (thread) content = withThreadMark(content, thread.id, anchorQuote(chatId, thread));

    // the turn is tagged when the session takes this message into work, not
    // here: it may sit in the queue behind whatever is running
    //
    // Only the session's copy is signed. The live one goes out with `author`
    // and `authorId` beside it and needs no line in its text; the transcript
    // has nowhere else to keep the sender, and after a restart it is the whole
    // of what is known about who said what.
    const uuid = randomUUID();
    turnTags.sent(uuid, thread?.id ?? null);
    chat.send(ws.guest ? withSenderMark(content, ws.guest.email) : content, { uuid });
    // a thread message must never become the chat's name — it is a side remark
    if (!chat.title && !thread) {
      const text = typeof content === 'string' ? content : content.find?.((b) => b.type === 'text')?.text;
      if (text) {
        chat.title = text.slice(0, 60);
        nameSession(chat);
        broadcast(stateSnapshot());
      }
    }
    const userMsg = {
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content },
      timestamp: new Date().toISOString(),
      author: authorNameOf(ws),
      authorId: identityOf(ws), // the name is for reading, this is for deciding whose it is
      localId, // lets the sender skip the echo of the bubble it already drew
      ...(thread ? { chatThread: thread.id } : {}),
    };
    // it has been said — the draft of it has served its purpose. The dictated cards
    // have not: they are other pieces, still waiting, and keep the time they had
    // (a fresh stamp from this clock could outrank the next save from a phone).
    const sender = identityOf(ws);
    const waiting = draftFor(chat, sender);
    for (const id of draftIdsOf(chat, sender)) delete drafts[id];
    if (waiting?.cards?.length) drafts[draftKeyOf(chat, sender)] = { text: '', at: waiting.at, cards: waiting.cards };
    saveDrafts();
    pushHistory(chatId, userMsg);
    broadcast({ type: 'chat_message', chatId, msg: userMsg });
    // the transcript will echo this input under a fresh uuid — let the tail skip it
    const tail = tails.get(chatId);
    if (tail) {
      const ownText = typeof content === 'string' ? content : content.find?.((b) => b.type === 'text')?.text;
      tail.ownTexts.push(ownText);
      if (tail.ownTexts.length > 20) tail.ownTexts.shift();
    }
  },

  /** The project's sessions saved on disk (including ones created in VS Code/the CLI). */
  list_sessions(ws, { projectPath }) {
    const abs = resolve(projectPath);
    const live = {};
    // only this project's live chats: the map used to name every session on the
    // machine, which told a guest what else exists here
    for (const chat of agent.projects.get(abs)?.chats.values() ?? []) {
      if (chat.sessionId) live[chat.sessionId] = chat.id;
      if (chat.resumeId) live[chat.resumeId] = chat.id;
      for (const id of chat.pastIds ?? []) live[id] = chat.id; // old links in the chain are this same chat
    }
    // the name we gave a chat wins over whatever the transcript calls itself
    const named = listSessions(abs).map((s) => ({ ...s, title: config.chatNames?.[s.id] ?? s.title }));
    send(ws, { type: 'sessions', projectPath, sessions: named, live });
  },

  /** Resume a saved session: history comes from the transcript, context from the SDK's resume. */
  open_session(ws, { projectPath, sessionId, permissionMode }) {
    const abs = resolve(projectPath);
    const meta = listSessions(abs).find((s) => s.id === sessionId);
    const chat = openSavedSession(abs, sessionId, {
      permissionMode,
      title: meta?.title ?? meta?.preview?.slice(0, 60) ?? null,
    });
    saveOpenChats();
    broadcast(stateSnapshot());
    send(ws, { type: 'chat_created', chatId: chat.id, projectPath: abs });
  },

  interrupt(ws, { chatId }) {
    findChat(chatId).interrupt();
    endAgents(chatId); // the cancelled turn took its subagents with it
  },

  set_permission_mode(ws, { chatId, mode }) {
    findChat(chatId).setPermissionMode(mode);
    saveOpenChats();
    broadcast({ type: 'permission_mode', chatId, mode });
  },

  permission_response(ws, { requestId, result }) {
    pendingPermissions.get(requestId)?.resolve(result);
  },

  history(ws, { chatId, before, tools = true }) {
    // The full log with inline screenshots is tens of megabytes through the
    // relay tunnel — that was the ~10s cold open. The feed gets it a page at a
    // time, newest first, and asks for the next one as it is scrolled up; in
    // all but the freshest messages images collapse to placeholders (the
    // gallery still serves the real ones) and tool results come on demand.
    const all = chatHistories.get(chatId) ?? [];
    // with tools hidden in the browser, the page leaves them out altogether
    const shown = (list) => (tools === false ? list.map(withoutTools).filter(Boolean) : list);
    if (Number.isInteger(before)) {
      const start = historyPageStart(all, Math.min(before, all.length));
      const messages = annotateThreads(chatId, shown(all.slice(start, before)).map((m) => lazyHistoryMessage(m, true)));
      send(ws, { type: 'history_page', chatId, messages, start, before, hasMore: start > 0 });
      return;
    }
    const start = historyPageStart(all, all.length);
    const tail = shown(all.slice(start));
    const keepRich = tail.length - 30;
    const messages = annotateThreads(chatId, tail.map((m, i) => lazyHistoryMessage(m, i < keepRich)));
    send(ws, { type: 'history', chatId, messages, start, hasMore: start > 0 });
    send(ws, threadsPayload(chatId)); // the feed needs to know which tags are threads
    // A browser reconnecting after a restart asks about the chat it was reading,
    // whose id died with the old host. That is the browser catching up, not a
    // mistake worth a red banner — it re-lands on the chat as soon as the
    // snapshot arrives.
    const chat = findChatSafe(chatId);
    const draft = chat && draftFor(chat, identityOf(ws));
    if (draft) send(ws, { type: 'draft', chatId, ...draft });
  },

  /** What is being typed into this chat, kept where a browser cannot lose it. */
  save_draft(ws, { chatId, text, at, cards }) {
    const chat = findChatSafe(chatId);
    if (!chat) return; // typing into a chat this host no longer knows — see history()
    const body = String(text ?? '');
    // dictated pieces waiting in the feed as cards — part of the draft, kept and synced with it
    const pieces = (Array.isArray(cards) ? cards : [])
      .filter((c) => c && typeof c.text === 'string' && c.text.trim())
      .map((c) => ({ id: String(c.id ?? ''), text: c.text }));
    if (body.length + pieces.reduce((n, c) => n + c.text.length, 0) > DRAFT_MAX) throw new Error(`the draft is too long to keep (over ${DRAFT_MAX} characters)`);
    const who = identityOf(ws);
    const key = draftKeyOf(chat, who);
    // an older copy must never overwrite a newer one — two devices may be typing
    const known = draftFor(chat, who);
    const stamp = Number(at) || Date.now();
    if (known && known.at > stamp) return;
    for (const id of draftIdsOf(chat, who)) delete drafts[id]; // one draft per person per chat, under its current id
    if (body.trim() || pieces.length) drafts[key] = pieces.length ? { text: body, at: stamp, cards: pieces } : { text: body, at: stamp };
    saveDrafts();
    // the person's other devices should see it appear — and nobody else's
    for (const c of clients)
      if (c !== ws && c.readyState === c.OPEN && identityOf(c) === who)
        send(c, { type: 'draft', chatId, ...(drafts[key] ?? { text: '', at: stamp }) });
  },

  /**
   * The whole conversation as one document. The browser only ever holds the
   * tail of it; the transcripts on disk hold all of it, across every session id
   * this chat has answered to.
   */
  export_chat(ws, { chatId }) {
    const chat = findChat(chatId);
    const seen = new Set();
    const messages = [];
    for (const id of sessionIdsOf(chat)) {
      for (const msg of loadHistory(chat.cwd, id, { defaultAuthor: userName })) {
        if (msg.uuid && seen.has(msg.uuid)) continue;
        if (msg.uuid) seen.add(msg.uuid);
        messages.push(msg);
      }
    }
    messages.sort((a, b) => new Date(a.timestamp ?? 0) - new Date(b.timestamp ?? 0));
    if (!messages.length) throw new Error('nothing to export — this chat has no saved transcript yet');

    const text = chatToMarkdown({
      title: chat.title,
      project: chat.cwd,
      messages: annotateThreads(chatId, messages),
      owner: userName,
    });
    // .remaude/ is where documents written for the user live, so it lands in the inbox
    const dir = join(chat.cwd, '.remaude');
    mkdirSync(dir, { recursive: true });
    ensureInboxIgnored(dir);
    const path = join(dir, exportFileName(chat.title));
    writeFileSync(path, text);
    rememberArtifact(path, chatId);
    send(ws, { type: 'chat_exported', chatId, path, messages: messages.length });
  },

  /** Open (or reuse) the thread hanging off one message of this chat. */
  create_thread(ws, { chatId, anchorUuid }) {
    const chat = findChat(chatId);
    if (!anchorUuid) throw new Error('a thread needs a message to hang off');
    let thread = threadsOfChat(chat).find((t) => t.anchorUuid === anchorUuid);
    if (!thread) {
      thread = {
        id: randomUUID(),
        sessionId: chat.sessionId ?? chat.resumeId,
        anchorUuid,
        createdAt: Date.now(),
        messageIds: [],
      };
      chatThreads.push(thread);
      saveChatThreads();
    }
    broadcast(threadsPayload(chatId));
    send(ws, { type: 'thread_opened', chatId, threadId: thread.id });
  },

  /** One tool result on demand — the history only carried its stub. */
  tool_result(ws, { chatId, toolUseId }) {
    for (const msg of chatHistories.get(chatId) ?? []) {
      const content = msg.message?.content;
      if (!Array.isArray(content)) continue;
      const block = content.find((b) => b.type === 'tool_result' && b.tool_use_id === toolUseId);
      if (block) {
        send(ws, { type: 'tool_result_data', chatId, toolUseId, block });
        return;
      }
    }
    throw new Error('no such tool result');
  },

  get_limits() {
    refreshLimits(true);
  },

  /** Which chat this client is looking at right now (null when hidden). */
  focus(ws, { chatId }) {
    ws.watching = chatId ?? null;
    if (!chatId) return;
    // opening a chat is meant to be enough: by the time the first word is typed
    // the session is up, and the header fills in — a chat reopened after a
    // restart has said nothing yet, so nothing has been broadcast for it
    wakeChat(findChatSafe(chatId));
    sendChatMeta(chatId);
  },

  /** Who this chat / project / host is shared with right now. */
  list_shares(ws, { chatId, projectPath, host }) {
    send(ws, { type: 'share_result', ...currentShare({ chatId, projectPath, host }) });
  },

  /** Grant access at whichever level was asked for. */
  share_scope(ws, { chatId, projectPath, host, email }) {
    const clean = String(email).trim().toLowerCase();
    if (!clean.includes('@')) throw new Error('that does not look like an email');
    const list = shareListFor({ chatId, projectPath, host }, true);
    if (!list.includes(clean)) list.push(clean);
    saveConfig(config);
    announceShares();
    broadcast(stateSnapshot()); // guests may have just gained a project
    send(ws, { type: 'share_result', ...currentShare({ chatId, projectPath, host }) });
  },

  unshare_scope(ws, { chatId, projectPath, host, email }) {
    const clean = String(email ?? '').trim().toLowerCase();
    const list = shareListFor({ chatId, projectPath, host }, false);
    if (list) {
      const kept = clean ? list.filter((e) => e !== clean) : [];
      if (host) config.hostShares = kept;
      else if (projectPath) config.projectShares[resolve(projectPath)] = kept;
      else config.shares[shareKeyForChat(chatId)] = kept;
      saveConfig(config);
      announceShares();
      broadcast(stateSnapshot());
    }
    send(ws, { type: 'share_result', ...currentShare({ chatId, projectPath, host }) });
  },

  /**
   * Full-text search over saved transcripts, one page at a time so a deep dig
   * stays possible without ever scanning gigabytes up front. Files are visited
   * in the order the user cares about: the chat they are in, then the projects
   * on screen, then everything else this machine has ever recorded.
   */
  search(ws, { query, more }) {
    const needle = String(query ?? '').trim().toLowerCase();
    if (needle.length < 2) {
      send(ws, { type: 'search_results', query, results: [], hasMore: false, done: true });
      return;
    }

    if (!more || searchCursor?.needle !== needle) {
      const openSlugs = [...agent.projects.keys()].map((p) => slugFor(p));
      const currentSlug = ws.watching ? slugFor(findChatSafe(ws.watching)?.cwd ?? '') : null;
      const rank = (slug) => (slug === currentSlug ? 0 : openSlugs.includes(slug) ? 1 : 2);
      const files = listAllSessionFiles().sort((a, b) => rank(a.slug) - rank(b.slug) || b.mtime - a.mtime);
      searchCursor = { needle, files, idx: 0 };
    }

    const cursor = searchCursor;
    const results = [];
    const deadline = Date.now() + 2500; // a page must not hang the sidebar
    while (cursor.idx < cursor.files.length && results.length < 8 && Date.now() < deadline) {
      const entry = cursor.files[cursor.idx++];
      const hit = searchSessionFile(entry.file, needle);
      if (!hit) continue;
      results.push({
        sessionId: entry.id,
        projectPath: hit.cwd,
        title: hit.title,
        snippet: hit.snippet,
        matches: hit.matches,
        mtime: entry.mtime,
      });
    }
    send(ws, {
      type: 'search_results',
      query,
      results,
      hasMore: cursor.idx < cursor.files.length,
      scanned: cursor.idx,
      total: cursor.files.length,
    });
  },

  /**
   * The attachments panel: pictures out of the transcripts, and the inbox.
   * Scope is one chat or a whole project. The lists are in memory and go out at
   * once; the pictures follow, since a transcript may have grown.
   *
   * `folder` with `kind` asks for what is inside one folded folder, `lists`
   * for the documents and files without the pictures.
   */
  async attachments(ws, { chatId, scope = 'chat', offset = 0, limit = 24, lists = false, folder = null, kind = 'files' }) {
    const chat = findChat(chatId);
    const project = resolve(chat.cwd);

    // A resumed session gets a fresh id, so a document written before a host
    // restart no longer matches by sessionId alone — the chain goes through
    // resumeId. A match through the old id also heals the entry in place, so
    // it survives the next restart too.
    let healed = false;
    const inThisChat = (a) => {
      if (a.chatId === chatId || (a.sessionId && a.sessionId === chat.sessionId)) return true;
      if (!a.sessionId || a.sessionId !== chat.resumeId) return false;
      if (a.record) {
        a.record.chatId = chatId;
        if (chat.sessionId) a.record.sessionId = chat.sessionId;
        healed = true;
      }
      return true;
    };

    if (!offset) {
      const mine = inboxOf(project)
        .filter((a) => scope === 'project' || inThisChat(a))
        .sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0))
        .map(({ record, ...a }) => a);
      if (healed) saveArtifacts();
      // a document is a document whether it was written here or attached: both open in the viewer
      const isDoc = (a) => a.path.toLowerCase().endsWith('.md');
      const docs = foldFolders(mine.filter(isDoc));
      const files = foldFolders(mine.filter((a) => !isDoc(a)));
      if (folder !== null) {
        const inside = mine.filter((a) => isDoc(a) === (kind === 'docs') && a.rel?.startsWith(`${folder}/`) && !a.uploaded);
        return send(ws, { type: 'attachments_folder', chatId, scope, kind, folder, items: inside });
      }
      send(ws, {
        type: 'attachments',
        chatId,
        scope,
        offset: 0,
        docs: docs.rows,
        files: files.rows,
        folders: [
          ...docs.folders.map((f) => ({ ...f, kind: 'docs' })),
          ...files.folders.map((f) => ({ ...f, kind: 'files' })),
        ],
      });
      if (lists) return;
    }

    // Metadata only: a page of two dozen full-size screenshots is tens of
    // megabytes, which is exactly what gets a phone's web app killed. The
    // pictures themselves are fetched one at a time, as they scroll into view.
    const sessions = scope === 'project' ? sessionIds(project) : [chat.sessionId ?? chat.resumeId].filter(Boolean);
    const images = [];
    for (const sid of sessions) {
      const file = sessionFile(project, sid);
      if (!file) continue;
      (await imageIndex.list(file)).forEach(({ ts, mine, mediaType }, index) =>
        images.push({ sessionId: sid, index, ts, mine, mediaType })
      );
    }
    images.sort((a, b) => new Date(b.ts ?? 0) - new Date(a.ts ?? 0) || b.index - a.index);
    send(ws, { type: 'attachments', chatId, scope, offset, images: images.slice(offset, offset + limit), imagesTotal: images.length });
  },

  /** One picture out of a transcript, by the index the metadata carried. */
  async image(ws, { chatId, sessionId, index }) {
    const project = resolve(findChat(chatId).cwd);
    const file = sessionFile(project, sessionId);
    if (!file) throw new Error('no such session'); // also rejects ids shaped like paths
    const img = await imageIndex.read(file, index);
    if (!img) throw new Error('no such image');
    send(ws, { type: 'image_data', sessionId, index, mediaType: img.mediaType, data: img.data });
  },

  /** Read a document for the in-app viewer (markdown) or for downloading. */
  read_artifact(ws, { path, asText = true }) {
    const abs = resolve(path);
    if (!canReadDoc(ws, abs)) throw new Error('no access to this file');
    const buf = readFileSync(abs);
    const text = asText && readableAsText(abs); // asking to show a zip still downloads it
    if (!text && buf.length > DOWNLOAD_PART) return sendInParts(ws, abs, buf);
    if (buf.length > 12 * 1024 * 1024) throw new Error('file too large to send');
    send(ws, {
      type: 'artifact',
      path: abs,
      name: abs.split(/[\\/]/).pop(),
      text: text ? buf.toString('utf-8') : null,
      base64: text ? null : buf.toString('base64'),
      inInbox: inInbox(abs),
    });
  },

  // ---------- project extensions (see extensions.js) ----------

  ext_list(ws, { chatId }) {
    const project = extProject(chatId);
    const exts = listExtensions(project).map((e) => ({ ...e, approved: !e.error && extIsApproved(project, e) }));
    send(ws, { type: 'ext_list', chatId, project, exts });
  },

  /** The page, or what the owner is being asked to allow before there is one. */
  ext_open(ws, { chatId, id }) {
    const project = extProject(chatId);
    try {
      const m = manifestOf(project, String(id));
      // every command the panel can run is shown before it may run any: the read and each action
      const actions = Object.fromEntries(Object.entries(m.actions).map(([k, a]) => [k, { label: a.label, confirm: a.confirm, command: a.command }]));
      if (!extIsApproved(project, m))
        return send(ws, { type: 'ext_page', chatId, id: m.id, name: m.name, icon: m.icon, ask: { command: m.command, actions, hash: m.hash } });
      const { page } = buildPage(project, m.id);
      send(ws, { type: 'ext_page', chatId, id: m.id, name: m.name, icon: m.icon, page, actions });
    } catch (e) {
      send(ws, { type: 'ext_page', chatId, id: String(id), error: String(e.message ?? e) });
    }
  },

  ext_approve(ws, { chatId, id, hash }) {
    const project = extProject(chatId);
    const m = manifestOf(project, String(id));
    // what was shown is what gets allowed: an edit in between asks again
    if (m.hash === hash) {
      extApproved[extKey(project, m.id)] = m.hash;
      mkdirSync(dirname(EXT_APPROVED_PATH), { recursive: true });
      writeFile(EXT_APPROVED_PATH, JSON.stringify(extApproved, null, 2)).catch(() => {});
    }
    handlers.ext_open(ws, { chatId, id: m.id });
  },

  async ext_run(ws, { chatId, id, reqId }) {
    const project = extProject(chatId);
    let result;
    try {
      const m = manifestOf(project, String(id));
      result = extIsApproved(project, m)
        ? await runCommand(project, m.id)
        : { ok: false, error: 'the manifest changed since it was allowed: reopen the extension', at: Date.now() };
    } catch (e) {
      result = { ok: false, error: String(e.message ?? e), at: Date.now() };
    }
    send(ws, { type: 'ext_data', chatId, id: String(id), reqId, ...result });
  },

  /**
   * A button on the panel: one of the actions its manifest names. The confirmation, when the
   * manifest asks for one, is drawn by the app before this is sent — the page cannot skip it.
   */
  async ext_act(ws, { chatId, id, name, reqId }) {
    const project = extProject(chatId);
    let result;
    try {
      const m = manifestOf(project, String(id));
      result = extIsApproved(project, m)
        ? await runAction(project, m.id, String(name))
        : { ok: false, error: 'the manifest changed since it was allowed: reopen the extension', at: Date.now() };
    } catch (e) {
      result = { ok: false, error: String(e.message ?? e), at: Date.now() };
    }
    send(ws, { type: 'ext_data', chatId, id: String(id), reqId, ...result });
  },

  /** A file of the project, shown in the viewer because an extension linked to it. */
  ext_file(ws, { chatId, path }) {
    const abs = projectFile(extProject(chatId), path);
    if (!abs) throw new Error('an extension can only open files inside its project');
    handlers.read_artifact(ws, { path: abs, asText: true });
  },

  /**
   * A folder of a project, for the file explorer. Many projects keep their docs
   * as the work itself, next to the code — those never reach the inbox, so the
   * sidebar can walk the tree instead. Never outside the project: a path that
   * climbs out is how a listing becomes "read any file on this machine".
   */
  list_dir(ws, { projectPath, path }) {
    const project = agent.findProject(resolve(projectPath))?.path;
    if (!project) throw new Error('no such project');
    const dir = path ? resolve(path) : project;
    const inside = dir.toLowerCase() === project.toLowerCase() || dir.toLowerCase().startsWith(project.toLowerCase() + sep);
    if (!inside) throw new Error('outside the project');
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error('no such folder');

    const entries = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && SKIP_DIRS.has(e.name.toLowerCase())) continue;
      if (isSidecarPath(e.name)) continue; // threads belong to the viewer, not the listing
      const full = join(dir, e.name);
      let size = null;
      let mtime = 0;
      try {
        const st = statSync(full);
        size = st.isFile() ? st.size : null;
        mtime = st.mtimeMs;
      } catch {
        continue; // vanished between listing and stat
      }
      entries.push({ name: e.name, path: full, dir: e.isDirectory(), size, mtime });
    }
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));

    send(ws, {
      type: 'dir_listing',
      projectPath: project,
      path: dir,
      parent: dir.toLowerCase() === project.toLowerCase() ? null : dirname(dir),
      entries,
    });
  },

  /** A link from one document to another — see resolveDocHref for where it leads. */
  open_doc_link(ws, { from, href, projectPath }) {
    const { target, anchor } = resolveDocHref(ws, { from, href, projectPath });
    const buf = readFileSync(target);
    const asText = readableAsText(target);
    if (!asText && buf.length > DOWNLOAD_PART) return sendInParts(ws, target, buf);
    if (buf.length > 12 * 1024 * 1024) throw new Error('file too large to send');
    send(ws, {
      type: 'artifact',
      path: target,
      name: target.split(/[\\/]/).pop(),
      text: asText ? buf.toString('utf-8') : null,
      base64: asText ? null : buf.toString('base64'),
      anchor: anchor ? decodeURIComponent(anchor) : null,
      inInbox: inInbox(target),
    });
  },

  /**
   * A picture a document shows, ![like this](pics/map.png) — found the way a
   * link from that document is found, and under the same rules. A picture that
   * is not there is not worth an error toast: the viewer keeps its alt text.
   */
  doc_image(ws, { from, href, projectPath }) {
    try {
      const { target } = resolveDocHref(ws, { from, href, projectPath });
      const mediaType = IMAGE_TYPES[extname(target).slice(1).toLowerCase()];
      if (!mediaType) throw new Error('not a picture');
      const buf = readFileSync(target);
      if (buf.length > 12 * 1024 * 1024) throw new Error('picture too large to send');
      send(ws, { type: 'doc_image', from, projectPath, href, mediaType, data: buf.toString('base64') });
    } catch (e) {
      send(ws, { type: 'doc_image', from, projectPath, href, error: String(e.message ?? e) });
    }
  },

  /**
   * A file handed to the chat from the browser. It is put on disk in the
   * project's inbox and the session is told where — a path it can open with the
   * tools it already has beats anything we could inline into a message.
   */
  upload_file(ws, { chatId, name, data, uploadId, seq = 0, last = true }) {
    const chat = findChat(chatId);
    const buf = Buffer.from(String(data ?? ''), 'base64');
    const key = `${chatId}:${String(uploadId ?? 'single')}`;

    if (seq === 0) {
      const clean = String(name ?? '')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/^\.+/, '')
        .slice(0, 120) || 'file';
      const dir = join(chat.cwd, '.remaude', 'uploads');
      mkdirSync(dir, { recursive: true });
      ensureInboxIgnored(dir);
      let target = join(dir, clean);
      if (existsSync(target)) {
        // never write over something already here
        const ext = extname(clean);
        const stem = clean.slice(0, clean.length - ext.length);
        let n = 2;
        while (existsSync(join(dir, `${stem} (${n})${ext}`))) n++;
        target = join(dir, `${stem} (${n})${ext}`);
      }
      writeFileSync(target, buf);
      arriving.set(key, { path: target, bytes: buf.length });
    } else {
      const open = arriving.get(key);
      if (!open) throw new Error('this upload was never started (or the host was restarted mid-way)');
      appendFileSync(open.path, buf);
      open.bytes += buf.length;
      if (open.bytes > UPLOAD_MAX) {
        arriving.delete(key);
        try {
          unlinkSync(open.path);
        } catch {
          /* it may already be gone */
        }
        throw new Error(`that file is over ${Math.round(UPLOAD_MAX / 1024 / 1024 / 1024)} GB`);
      }
    }

    // More is coming. The browser waits for this before it sends the next piece:
    // pushed all at once, a few hundred megabytes sat in the one socket every
    // chat shares, and whatever was typed meanwhile queued behind them.
    if (!last) return send(ws, { type: 'upload_progress', chatId, uploadId, seq });
    const done = arriving.get(key);
    arriving.delete(key);
    if (!done || !done.bytes) {
      if (done) unlinkSync(done.path);
      throw new Error('empty file');
    }
    rememberFileChat(done.path, chatId); // this chat is the one that was given it
    rememberArtifact(done.path, chatId, { uploaded: true }); // and its attachments list says so
    send(ws, { type: 'file_uploaded', chatId, uploadId, name: basename(done.path), path: done.path, size: done.bytes });
  },

  /** Manual "add to inbox" for a file that was written without a marker. */
  add_artifact(ws, { path, chatId }) {
    const abs = resolve(path);
    if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error('no such file');
    // the owner may index anything on their own machine; a guest only what they were given
    if (ws.guest && !canReadDoc(ws, abs)) throw new Error('no access to this file');
    rememberArtifact(abs, chatId);
  },

  remove_artifact(ws, { path }) {
    const abs = resolve(path).toLowerCase();
    artifacts = artifacts.filter((a) => a.path.toLowerCase() !== abs);
    saveArtifacts();
    if (isInboxPath(abs)) {
      dismissed.add(abs);
      saveDismissed();
    }
    broadcast({ type: 'artifact_removed', path: abs });
  },

  // ---------- inline comments ----------

  list_comments(ws, { path }) {
    const doc = requireDoc(ws, path);
    send(ws, commentsPayload(ws, doc));
    send(ws, badgePayload(ws));
  },

  /** A new thread: the selection anchor plus its first reply. */
  add_comment(ws, { path, anchor, text }) {
    const doc = requireDoc(ws, path);
    const body = String(text ?? '').trim();
    if (!body) throw new Error('empty comment');
    const threads = loadThreads(doc);
    const thread = {
      id: randomUUID(),
      anchor: {
        quote: String(anchor?.quote ?? '').slice(0, 2000),
        prefix: String(anchor?.prefix ?? '').slice(0, 200),
        suffix: String(anchor?.suffix ?? '').slice(0, 200),
      },
      resolved: false,
      createdAt: Date.now(),
      replies: [makeReply({ author: authorNameOf(ws), authorId: identityOf(ws), text: body })],
    };
    threads.push(thread);
    saveThreads(doc, threads);
    markThreadSeen(identityOf(ws), doc, thread.id); // your own comment is not news to you
    broadcastComments(doc);
  },

  reply_comment(ws, { path, threadId, text }) {
    const doc = requireDoc(ws, path);
    const body = String(text ?? '').trim();
    if (!body) throw new Error('empty reply');
    const threads = loadThreads(doc);
    const thread = threads.find((t) => t.id === threadId);
    if (!thread) throw new Error('no such thread');
    thread.replies.push(makeReply({ author: authorNameOf(ws), authorId: identityOf(ws), text: body }));
    saveThreads(doc, threads);
    markThreadSeen(identityOf(ws), doc, threadId);
    broadcastComments(doc);
  },

  /** Only the author edits their reply — the owner included (own replies only). */
  edit_comment(ws, { path, threadId, replyId, text }) {
    const doc = requireDoc(ws, path);
    const body = String(text ?? '').trim();
    if (!body) throw new Error('empty reply');
    const threads = loadThreads(doc);
    const reply = threads.find((t) => t.id === threadId)?.replies.find((r) => r.id === replyId);
    if (!reply) throw new Error('no such reply');
    if (reply.authorId !== identityOf(ws)) throw new Error('only the author can edit a reply');
    reply.text = String(body).slice(0, 20000);
    reply.editedAt = Date.now();
    saveThreads(doc, threads);
    broadcastComments(doc);
  },

  /** The author or the host owner. Deleting the first reply deletes the thread. */
  delete_comment(ws, { path, threadId, replyId }) {
    const doc = requireDoc(ws, path);
    const threads = loadThreads(doc);
    const thread = threads.find((t) => t.id === threadId);
    const reply = thread?.replies.find((r) => r.id === replyId);
    if (!reply) throw new Error('no such reply');
    if (reply.authorId !== identityOf(ws) && ws.guest) throw new Error('only the author or the owner can delete this');
    if (thread.replies[0].id === replyId) threads.splice(threads.indexOf(thread), 1);
    else thread.replies = thread.replies.filter((r) => r.id !== replyId);
    saveThreads(doc, threads);
    broadcastComments(doc);
  },

  /** Anyone with access may resolve or reopen — that is the point of a comment. */
  resolve_comment(ws, { path, threadId, resolved }) {
    const doc = requireDoc(ws, path);
    const threads = loadThreads(doc);
    const thread = threads.find((t) => t.id === threadId);
    if (!thread) throw new Error('no such thread');
    thread.resolved = Boolean(resolved);
    saveThreads(doc, threads);
    broadcastComments(doc);
  },

  /** Read marks are per thread, set when its branch is actually opened. */
  mark_thread_seen(ws, { path, threadId }) {
    const doc = requireDoc(ws, path);
    markThreadSeen(identityOf(ws), doc, threadId);
    // every device of the same person drops its red dot at once
    for (const c of clients) {
      if (c.readyState !== c.OPEN || identityOf(c) !== identityOf(ws)) continue;
      send(c, commentsPayload(c, doc));
      send(c, badgePayload(c));
    }
  },

  /**
   * Ask the LLM in the thread. The question goes into the document's own chat
   * (full context), the turn is hidden from the feed, and the model's final
   * text comes back as a thread reply — see finishLlmThread.
   */
  ask_llm_comment(ws, { path, threadId, text, permissionMode }) {
    const doc = requireDoc(ws, path);
    const threads = loadThreads(doc);
    const thread = threads.find((t) => t.id === threadId);
    if (!thread) throw new Error('no such thread');
    const { chat, fresh } = chatForDoc(doc, { permissionMode });
    if (ws.guest && !guestChatIds(ws.guest).has(chat.id)) throw new Error('no access to this chat');
    if (chat.status === 'thinking' || chat.status === 'waiting_permission')
      throw new Error('the document’s chat is busy — wait for its turn to finish and ask again');
    const question = String(text ?? '').trim();
    if (question) {
      thread.replies.push(makeReply({ author: authorNameOf(ws), authorId: identityOf(ws), text: question }));
      saveThreads(doc, threads);
      markThreadSeen(identityOf(ws), doc, threadId);
    }
    serviceTurns.set(chat.id, { kind: 'thread', threadId, path: doc, askAt: Date.now(), contested: false });
    const prompt = threadPrompt(doc, thread, question, fresh);
    tails.get(chat.id)?.ownTexts.push(prompt); // the transcript echo must not reappear via the tail
    chat.send(prompt);
    broadcastComments(doc);
  },

  /** Sidebar order of projects: the config array itself is the order. */
  reorder_projects(ws, { paths }) {
    const wanted = paths.map((p) => resolve(p));
    const rest = [...agent.projects.keys()].filter((p) => !wanted.includes(p));
    const ordered = [...wanted.filter((p) => agent.projects.has(p)), ...rest];
    const projects = new Map(ordered.map((p) => [p, agent.projects.get(p)]));
    agent.projects.clear();
    for (const [k, v] of projects) agent.projects.set(k, v);
    config.projects = ordered;
    saveConfig(config);
    broadcast(stateSnapshot());
  },

  /** Sidebar order of chats inside one project. */
  reorder_chats(ws, { projectPath, chatIds }) {
    const project = agent.projects.get(resolve(projectPath));
    if (!project) throw new Error('no such project');
    const rest = [...project.chats.keys()].filter((id) => !chatIds.includes(id));
    const ordered = [...chatIds.filter((id) => project.chats.has(id)), ...rest];
    const chats = new Map(ordered.map((id) => [id, project.chats.get(id)]));
    project.chats.clear();
    for (const [k, v] of chats) project.chats.set(k, v);
    saveOpenChats();
    broadcast(stateSnapshot());
  },

  /**
   * A copy of a chat in another project of this host. The original stays where
   * it was; the copy opens asleep and wakes in the new folder on its next word.
   * `beforeChatId` is the row it was dropped on, so it lands where it was put.
   */
  copy_chat(ws, { chatId, projectPath, beforeChatId }) {
    const chat = findChat(chatId);
    const target = agent.projects.get(resolve(String(projectPath ?? '')));
    if (!target) throw new Error('no such project');
    if (resolve(chat.cwd) === target.path) throw new Error('the chat is already in this project');
    if (chat.status === 'thinking' || chat.status === 'waiting_permission')
      throw new Error('the chat is busy — wait for its turn to finish and drag it again');
    const sid = chat.sessionId ?? chat.resumeId;
    if (!sid) throw new Error('the chat has not said anything yet — there is nothing to copy');
    const newId = copySession(chat.cwd, sid, target.path, randomUUID());
    const copy = openSavedSession(target.path, newId, {
      permissionMode: chat.permissionMode,
      title: chat.title,
      model: chat.model,
      modelRequest: chat.requested,
      effort: chat.effort,
      asleep: true,
    });
    if (beforeChatId && target.chats.has(beforeChatId) && beforeChatId !== copy.id) {
      const ids = [...target.chats.keys()].filter((id) => id !== copy.id);
      ids.splice(ids.indexOf(beforeChatId), 0, copy.id);
      const chats = new Map(ids.map((id) => [id, target.chats.get(id)]));
      target.chats.clear();
      for (const [k, v] of chats) target.chats.set(k, v);
    }
    nameSession(copy);
    saveOpenChats();
    broadcast(stateSnapshot());
  },

  /** A display alias for a project; the folder on disk keeps its name. */
  rename_project(ws, { path, name }) {
    const abs = resolve(path);
    config.projectNames ??= {};
    if (name?.trim()) config.projectNames[abs] = name.trim().slice(0, 60);
    else delete config.projectNames[abs];
    saveConfig(config);
    broadcast(stateSnapshot());
  },

  /**
   * The host level of the system prompt. It reaches a session when the session
   * starts, so a chat that is awake keeps the old text until it sleeps and wakes.
   */
  set_host_prompt(ws, { text }) {
    const value = String(text ?? '').slice(0, 20000);
    if (value.trim()) config.hostPrompt = value;
    else delete config.hostPrompt;
    saveConfig(config);
    broadcast(stateSnapshot());
  },

  /** The project level — kept on the host, never written into the project. */
  set_project_prompt(ws, { path, text }) {
    // the project's own spelling of its path, so the key matches the one systemPromptFor looks up
    const project = agent.findProject(resolve(path));
    if (!project) throw new Error('no such project');
    const abs = project.path;
    const value = String(text ?? '').slice(0, 20000);
    config.projectPrompts ??= {};
    if (value.trim()) config.projectPrompts[abs] = value;
    else delete config.projectPrompts[abs];
    saveConfig(config);
    broadcast(stateSnapshot());
  },

  /**
   * A second Claude account on this machine. Only the directory and its links
   * are made here — signing in is `claude auth login` under it, which the
   * settings panel drives so the person can see the code.
   */
  async create_profile(ws, { name }) {
    const value = String(name ?? '').trim();
    if (allProfiles().includes(value)) throw new Error(`“${value}” is already on the list`);
    // An account removed from the list keeps its directory (see delete_profile), so adding the
    // same name again takes it back — still signed in — instead of refusing because it exists.
    const complaint = nameComplaint(value);
    if (complaint) throw new Error(complaint);
    if (!existsSync(profileDir(value))) await createProfile(value);
    config.profiles = [...(config.profiles ?? []), value];
    saveConfig(config);
    broadcast(stateSnapshot());
    send(ws, { type: 'profile_created', profile: value });
  },

  /**
   * The machine's default account. Every project that has not picked its own follows it, so the
   * change reaches them at once: their idle chats are put to sleep and start under the new account
   * with their next message; a chat in the middle of a turn finishes it and changes next time.
   */
  set_default_profile(ws, { profile }) {
    const value = String(profile ?? '');
    if (!allProfiles().includes(value)) throw new Error(`no such account: ${value}`);
    if (value === defaultProfileName()) return;
    const following = [...agent.projects.values()].filter((p) => !config.projectProfiles?.[p.path]);
    if (value === DEFAULT_PROFILE) delete config.defaultProfile;
    else config.defaultProfile = value;
    saveConfig(config);
    sleepIdleChats(following);
    broadcast(stateSnapshot());
  },

  /**
   * Take an account off the list. Not the one that was always here — every other account's chats
   * and settings live in its directory — and not the default, which has to be moved first.
   * Projects that had picked it go back to the default. Its directory stays on disk: it holds the
   * login and junctions into the shared chats, and deleting through a junction is how chats get
   * lost. Adding the same name later takes it back.
   */
  delete_profile(ws, { profile }) {
    const value = String(profile ?? '');
    if (value === DEFAULT_PROFILE) throw new Error(`“${DEFAULT_PROFILE}” holds every account's chats and cannot be removed`);
    if (!(config.profiles ?? []).includes(value)) throw new Error(`no such account: ${value}`);
    if (value === defaultProfileName()) throw new Error(`“${value}” is this machine's default — make another account the default first`);
    const moved = [...agent.projects.values()].filter((p) => config.projectProfiles?.[p.path] === value);
    for (const p of moved) delete config.projectProfiles[p.path];
    config.profiles = config.profiles.filter((n) => n !== value);
    saveConfig(config);
    sleepIdleChats(moved);
    broadcast(stateSnapshot());
    send(ws, { type: 'profile_deleted', profile: value, dir: profileDir(value) });
  },

  /**
   * Which account a project is worked on under. The chats stay where they are —
   * every profile shares one `projects` directory — so a chat only has to start
   * again to change hands. Idle ones are put to sleep for that; one in the middle
   * of a turn is left to finish, and changes over the next time it starts.
   */
  set_project_profile(ws, { path, profile }) {
    const project = agent.findProject(resolve(path));
    if (!project) throw new Error('no such project');
    // Empty means "follow the machine's default"; any account name — the default one included —
    // is a choice that stays when the default moves.
    const value = profile ? String(profile) : null;
    if (value && !allProfiles().includes(value)) throw new Error(`no such profile: ${value}`);
    config.projectProfiles ??= {};
    if (value) config.projectProfiles[project.path] = value;
    else delete config.projectProfiles[project.path];
    saveConfig(config);
    sleepIdleChats([project]);
    broadcast(stateSnapshot());
  },

  rename_chat(ws, { chatId, title }) {
    const chat = findChat(chatId);
    chat.title = String(title).slice(0, 80);
    nameSession(chat);
    saveOpenChats();
    broadcast(stateSnapshot());
  },

  /**
   * Name the chat by asking the chat itself — the session already holds the
   * whole conversation in context, so no separate model or digest is needed.
   * The turn is a hidden service one; finishServiceTurn applies the result.
   */
  suggest_title(ws, { chatId }) {
    const chat = findChat(chatId);
    if (chat.status === 'thinking' || chat.status === 'waiting_permission')
      throw new Error('the chat is busy — wait for its turn to finish');
    serviceTurns.set(chat.id, { kind: 'title', askAt: Date.now(), contested: false });
    const prompt = [
      '[remaude: a service request — hidden from the chat feed]',
      'Come up with a name for this chat: short and specific, 40 characters at most,',
      'in the language the user writes in, no surrounding quotes, no trailing period.',
      'Reply with the exact line `[remaude: title]`, then the name on the next line, and nothing else.',
    ].join('\n');
    tails.get(chat.id)?.ownTexts.push(prompt); // the transcript echo must not reappear via the tail
    chat.send(prompt);
  },

  /** Close a chat and remove it from the sidebar; the transcript stays, we resume it via open_session. */
  hide_chat(ws, { chatId }) {
    closeChat(findChat(chatId));
    saveOpenChats();
    broadcast(stateSnapshot());
  },

  /** A pinned chat is never closed for being idle; see the auto-close sweep. */
  pin_chat(ws, { chatId, pinned }) {
    findChat(chatId).pinned = !!pinned;
    saveOpenChats();
    broadcast(stateSnapshot());
  },

  /** Hours of quiet after which a project's chats close by themselves; empty turns it off. */
  /**
   * Every chat of a project starts afresh with its next message, conversation kept —
   * to pick up a changed prompt, setting or tool. A turn in flight is not cut off.
   */
  restart_project_chats(ws, { path }) {
    const project = agent.findProject(resolve(String(path ?? '')));
    if (!project) throw new Error('no such project');
    let now = 0;
    let later = 0;
    for (const chat of project.chats.values()) {
      const r = chat.restart();
      if (r === 'now') now++;
      else if (r === 'later') later++;
    }
    console.log(`restart chats of ${project.path}: ${now} now, ${later} after their turn`);
    send(ws, { type: 'project_chats_restarted', path: project.path, now, later });
    broadcast(stateSnapshot());
  },

  set_project_autoclose(ws, { path, hours }) {
    const project = agent.findProject(resolve(path));
    if (!project) throw new Error('no such project');
    const value = Number(hours);
    config.projectAutoClose ??= {};
    if (value > 0) config.projectAutoClose[project.path] = Math.min(value, 24 * 365);
    else delete config.projectAutoClose[project.path];
    saveConfig(config);
    broadcast(stateSnapshot());
  },

  async set_model(ws, { chatId, model }) {
    await findChat(chatId).setModel(model);
    saveOpenChats(); // the choice is a family, and the next session must start on it too
    sendChatMeta(chatId);
  },

  async set_effort(ws, { chatId, effort }) {
    await findChat(chatId).setEffort(effort);
    sendChatMeta(chatId);
  },

  /**
   * What the host knows goes out at once. The rest is three programs to start
   * (claude, PowerShell, npm), seconds on a good day and far more on a busy one,
   * and the panel used to stay shut until the last of them was done. Now they are
   * named in `pending`, run side by side, and each sends its own row.
   */
  get_settings(ws, { profile: asked } = {}) {
    const profile = asked && allProfiles().includes(asked) ? asked : defaultProfileName();
    send(ws, {
      type: 'settings',
      userName,
      projectsRoot,
      permJudge: permJudgeOn(),
      subagentCleanup: config.subagentCleanup === true,
      relay: {
        paired: Boolean(config.relay?.token),
        connected: relayLink?.connected ?? false,
        url: config.relay?.url ?? RELAY_DEFAULT_URL ?? '',
      },
      profiles: allProfiles(),
      defaultProfile: defaultProfileName(),
      profile,
      pending: ['claudeAuth', 'serverMode', 'cli', 'subagents'],
    });
    const part = (name, asking) =>
      asking
        .catch((e) => {
          console.error(`settings: ${name}: ${e.message}`);
          return null;
        })
        .then((value) => send(ws, { type: 'settings_part', part: name, value, profile }));
    part('claudeAuth', claudeAuthStatus(profile));
    part('serverMode', serverModeStatus());
    part('cli', cliStatus());
    part('subagents', subagentStatus());
  },

  /** The button beside the numbers; the browser has asked "sure?" already. */
  async clean_subagents(ws) {
    let done;
    try {
      done = await cleanSubagents();
    } catch (e) {
      done = { error: e.message };
    }
    send(ws, { type: 'settings_part', part: 'subagents', value: { ...(await subagentStatus()), done } });
  },

  /**
   * Install the current Claude Code and restart into it.
   *
   * The restart is part of the update rather than a second button: the sessions
   * running right now hold the old one, so stopping after the install leaves the
   * machine half-updated and looking done. Open chats reopen by themselves, which
   * is what makes that affordable.
   *
   * npm also rewrites package.json and the lockfile — that is the point, the bump
   * belongs in the repository, and it will be waiting in git status afterwards.
   */
  update_cli() {
    if (cliUpdating) throw new Error('an update is already running');
    cliUpdating = true;
    broadcast({ type: 'cli_update', state: 'running', text: 'installing…' });
    const child = spawn('npm', ['install', '--no-audit', '--no-fund', `${CLI_PACKAGE}@latest`], {
      cwd: REPO_ROOT,
      shell: true,
    });
    let out = '';
    const collect = (d) => (out = (out + d).slice(-4000)); // the tail is where npm says what went wrong
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (e) => {
      cliUpdating = false;
      broadcast({ type: 'cli_update', state: 'failed', text: `could not start npm: ${e.message}` });
    });
    child.on('close', (code) => {
      cliUpdating = false;
      if (code !== 0) {
        const tail = out.trim().split('\n').slice(-3).join(' ').slice(0, 300);
        broadcast({ type: 'cli_update', state: 'failed', text: tail || `npm exited with ${code}` });
        return;
      }
      const now = installedCli();
      broadcast({ type: 'cli_update', state: 'done', text: `now ${now.cli ?? now.pkg ?? '?'} — restarting` });
      setTimeout(() => handlers.restart_server(), 1500); // long enough for the line to be read
    });
  },

  /** Start `claude auth login`: the link goes to the UI, the code comes back via claude_login_code. */
  claude_login_start(ws, { profile } = {}) {
    loginChild?.kill();
    const child = spawn('claude', ['auth', 'login'], { shell: true, env: profileEnv(profile) });
    loginProfile = profile ?? DEFAULT_PROFILE;
    loginChild = child;
    let buf = '';
    const onData = (d) => {
      buf += d.toString();
      const m = /https:\/\/\S+/.exec(buf.replace(/\x1b\[[0-9;]*m/g, ''));
      if (m) {
        send(ws, { type: 'claude_login_url', url: m[0] });
        child.stdout.off('data', onData);
      }
    };
    child.stdout.on('data', onData);
    child.on('close', async () => {
      if (loginChild === child) loginChild = null;
      broadcast({ type: 'claude_auth', profile: loginProfile, status: await claudeAuthStatus(loginProfile) });
    });
    child.on('error', () => send(ws, { type: 'error', message: 'failed to start claude auth login' }));
    setTimeout(() => child === loginChild && child.kill(), 600e3); // don't hang around forever
  },

  claude_login_code(ws, { code }) {
    if (!loginChild) throw new Error('the login process is not running (start over)');
    loginChild.stdin.write(String(code).trim() + '\n');
  },

  /**
   * A single "code from the website" field: if the host is not paired yet, this pairs the host;
   * if it is paired, this approves a new device (the same mechanism, seen from the other side).
   */
  async pair_relay(ws, { code }) {
    if (!config.relay?.token) throw new Error('this host is not paired yet — use the invite link from the relay UI');
    pendingDeviceApprovals.set(String(code).trim(), ws);
    relayLink.approveDevice(code);
  },

  set_settings(ws, { userName: newName, projectsRoot: newRoot, permJudge, subagentCleanup }) {
    // on is the default, so only "off" is worth writing down
    if (permJudge === true) delete config.permJudge;
    if (permJudge === false) config.permJudge = false;
    // and here off is
    if (subagentCleanup === true) config.subagentCleanup = true;
    if (subagentCleanup === false) delete config.subagentCleanup;
    if (newName) {
      userName = newName;
      config.userName = newName;
    }
    if (newRoot && existsSync(newRoot) && statSync(newRoot).isDirectory()) {
      projectsRoot = resolve(newRoot);
      config.projectsRoot = projectsRoot;
    }
    saveConfig(config);
  },

  /**
   * Self-restart: we spawn a detached copy of ourselves and exit. The copy keeps
   * retrying listen until we release the port. All live SDK sessions die — but
   * they can be resumed through open_session.
   */
  restart_server() {
    console.log('restart requested');
    broadcast({ type: 'server_restarting' });
    // under a supervisor (launchd/systemd) exiting is enough — it will restart us itself
    if (process.env.REMAUDE_SUPERVISED) {
      setTimeout(() => process.exit(0), 300);
      return;
    }
    // the copy's stdio goes to files: a silent death of the successor is impossible to diagnose
    const logDir = join(homedir(), '.remaude');
    mkdirSync(logDir, { recursive: true });
    const out = openSync(join(logDir, 'server.log'), 'a');
    const err = openSync(join(logDir, 'server.err.log'), 'a');
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
      detached: true,
      stdio: ['ignore', out, err],
      cwd: dirname(dirname(dirname(fileURLToPath(import.meta.url)))),
      windowsHide: true,
    });
    child.on('error', (e) => console.error('restart spawn failed:', e));
    child.unref();
    if (child.pid) notePid(child.pid); // the watchdog must not take the gap between us for a dead host
    console.log(`restart: spawned pid ${child.pid}`);
    setTimeout(() => process.exit(0), 300);
  },

  /**
   * Server mode: restart the host outside the desktop session, then end that
   * session. The computer stops being a computer somebody sits at and becomes one
   * that answers — through the relay, from anywhere, across reboots nobody is
   * there for.
   *
   * We do not do the signing out ourselves: the script that does it has to outlive
   * this process, since this process is what it kills first. It also refuses to
   * sign anyone out until it can see the new host in session 0 — the check that
   * keeps a mistake here from costing the machine its remote access entirely.
   *
   * It goes through wscript for a reason worth knowing before changing this line:
   * node kills the children it did not spawn detached, and spawning powershell.exe
   * detached does not work at all — DETACHED_PROCESS leaves it without a console
   * and it exits without running a line, silently, pid and all. See server-mode.vbs.
   */
  async server_mode() {
    const status = await serverModeStatus();
    if (!status.ready) throw new Error(status.reason);
    console.log('server mode requested');
    broadcast({ type: 'server_restarting' });

    const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
    const child = spawn('wscript.exe', ['//B', '//Nologo', join(root, 'scripts', 'server-mode.vbs')], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', (e) => console.error('server mode spawn failed:', e));
    child.unref();
    console.log(`server mode: spawned pid ${child.pid}`);
  },
};

let searchCursor = null; // {needle, files, idx} — lets "load more" resume the scan

/**
 * History travels light: every tool result becomes an empty lazy stub that the
 * client fetches on demand (see the tool_result command), and outside the
 * freshest messages inline images collapse to placeholders too (the gallery
 * still serves the real ones).
 */
// A page is counted in what the feed actually shows, not in records: one long
// turn is hundreds of tool calls and results, and with tools hidden three
// hundred records came out as a single screen. The raw cap only keeps a page of
// nothing but tool calls from running to the start of a huge transcript.
const HISTORY_PAGE_SAID = 40;
const HISTORY_PAGE_RAW = 3000;

function isSaidInFeed(msg) {
  if (msg.parent_tool_use_id || (msg.type !== 'user' && msg.type !== 'assistant')) return false;
  const content = msg.message?.content;
  if (typeof content === 'string') return Boolean(content.trim());
  return (content ?? []).some((b) => (b.type === 'text' && b.text?.trim()) || (b.type === 'thinking' && b.thinking?.trim()));
}

/**
 * The message as a reader with tools hidden sees it: no calls, no results, no
 * subagents — whatever text was said beside them stays. Null if nothing does.
 */
const TOOL_BLOCKS = new Set(['tool_use', 'tool_result', 'server_tool_use', 'web_search_tool_result']);
function withoutTools(msg) {
  if (msg.parent_tool_use_id) return null;
  if (msg.type !== 'user' && msg.type !== 'assistant') return msg;
  const content = msg.message?.content;
  if (!Array.isArray(content) || !content.some((b) => TOOL_BLOCKS.has(b.type))) return msg;
  const kept = content.filter((b) => !TOOL_BLOCKS.has(b.type));
  if (!kept.some((b) => b.type === 'text' || b.type === 'image' || (b.type === 'thinking' && b.thinking?.trim()))) return null;
  return { ...msg, message: { ...msg.message, content: kept } };
}

/** Where the page that ends just before `before` begins. */
function historyPageStart(all, before) {
  let i = before;
  let said = 0;
  while (i > 0 && said < HISTORY_PAGE_SAID && before - i < HISTORY_PAGE_RAW) {
    i--;
    if (isSaidInFeed(all[i])) said++;
  }
  return i;
}

function lazyHistoryMessage(msg, slimImages) {
  const content = msg.message?.content;
  if (!Array.isArray(content)) return msg;
  let changed = false;
  const mapped = content.map((b) => {
    if (b.type === 'tool_result') {
      changed = true;
      return { type: 'tool_result', tool_use_id: b.tool_use_id, is_error: b.is_error ?? false, content: '', lazy: true };
    }
    if (slimImages && b.type === 'image') {
      changed = true;
      return { type: 'text', text: '🖼 (в галерее 📎)' };
    }
    return b;
  });
  return changed ? { ...msg, message: { ...msg.message, content: mapped } } : msg;
}

function findChatSafe(chatId) {
  for (const chat of agent.allChats()) if (chat.id === chatId) return chat;
  return null;
}

function findChat(chatId) {
  for (const chat of agent.allChats()) if (chat.id === chatId) return chat;
  throw new Error(`no such chat: ${chatId}`);
}

function send(ws, obj) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

/**
 * A download bigger than one message can carry: every hop (here, the relay,
 * the browser) caps a message at 32 MB, so a 60 MB build goes in pieces that
 * the page glues back together. Base64 grows a piece by a third, so 8 MB of
 * file stays well under the cap.
 */
const DOWNLOAD_PART = 8 * 1024 * 1024;
const DOWNLOAD_MAX = 1024 * 1024 * 1024;
function sendInParts(ws, abs, buf) {
  if (buf.length > DOWNLOAD_MAX) throw new Error('file too large to send');
  const name = basename(abs);
  const downloadId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const total = Math.ceil(buf.length / DOWNLOAD_PART);
  for (let seq = 0; seq < total; seq++) {
    const data = buf.subarray(seq * DOWNLOAD_PART, (seq + 1) * DOWNLOAD_PART).toString('base64');
    send(ws, { type: 'artifact_part', downloadId, path: abs, name, seq, total, size: buf.length, base64: data });
  }
}

// ---------- HTTP (static files) ----------

/**
 * Redeem the one-time token from the relay's invite link: the host learns which
 * relay (and thereby which account) it belongs to, and keeps the token it gets
 * back. This is the only moment identity crosses over to this machine, which is
 * why the route lives on localhost only.
 */
async function redeemInvite(token, relayUrl) {
  const base = String(relayUrl ?? config.relay?.url ?? RELAY_DEFAULT_URL ?? '').replace(/\/$/, '');
  if (!base) throw new Error('the invite link carries no relay address');
  const res = await fetch(base + '/pair', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: String(token).trim(), name: hostname() }),
  });
  if (!res.ok) throw new Error('the relay rejected this invite link (expired or already used)');
  const { token: hostToken, email } = await res.json();
  config.relay = { url: base, token: hostToken };
  saveConfig(config);
  startRelay();
  broadcast({ type: 'relay_status', paired: true, connected: false });
  return { base, email };
}

const httpServer = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://localhost:${PORT}`);

    // the invite link from the relay UI: open it in a browser on this machine
    // or simply curl it — both land here
    if (url.pathname === '/connect') {
      const wantsHtml = (req.headers.accept ?? '').includes('text/html');
      // A bare GET here was a one-click hijack: any page could fetch this URL
      // and silently re-pair the machine to an attacker's relay, which then owns
      // it. A browser now has to confirm, and the confirmation is a POST.
      if (wantsHtml && req.method !== 'POST') {
        const relay = url.searchParams.get('relay') ?? config.relay?.url ?? RELAY_DEFAULT_URL;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(
          `<!doctype html><meta charset="utf-8"><title>remaude · connect</title>
<style>body{background:#14151a;color:#d8dae4;font:15px/1.6 system-ui;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
.box{max-width:460px;text-align:center;padding:24px}h1{color:#7aa2f7;font-size:20px}b{color:#e0af68}
button{background:#7aa2f7;color:#10141f;border:0;border-radius:8px;padding:11px 24px;font:inherit;font-weight:600;cursor:pointer;margin-top:14px}</style>
<div class="box"><h1>connect this computer?</h1>
<p>It will be linked to <b>${String(relay).replace(/[<>&"]/g, '')}</b>, and whoever controls that address will be able to open chats here.</p>
<p>If you did not just ask for this, close the page.</p>
<form method="post"><button type="submit">Connect</button></form></div>`
        );
        return;
      }
      try {
        const { base, email } = await redeemInvite(url.searchParams.get('token'), url.searchParams.get('relay'));
        console.log(`paired with ${base} as ${email}`);
        if (wantsHtml) res.writeHead(302, { location: '/' }).end();
        else res.writeHead(200, { 'content-type': 'text/plain' }).end(`paired with ${base} as ${email}\n`);
      } catch (e) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' }).end(`${e.message}\n`);
      }
      return;
    }

    const path = req.url === '/' ? '/index.html' : req.url.split('?')[0];
    const file = join(WEB_ROOT, path);
    if (!file.startsWith(WEB_ROOT) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404).end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache', // dev: otherwise browsers stick to the old app.js
    });
    res.end(await readFile(file));
  } catch (e) {
    console.error('http error:', e.message);
    if (!res.headersSent) res.writeHead(500);
    res.end('server error');
  }
});

// The host must stay alive at all times: we log any unexpected errors instead of crashing.
process.on('uncaughtException', (e) => console.error('uncaught:', e));
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));

// Going down, take the sessions along: they are our children, and a killed host
// used to leave a row of them behind for whoever noticed the memory first.
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(signal, () => {
    // said out loud: a host that leaves on a signal used to look exactly like one that was killed
    console.log(`[${new Date().toISOString()}] ${signal}: shutting down`);
    agent.closeAll();
    process.exit(0);
  });
}
process.on('exit', () => agent.closeAll());

/**
 * Any page in the user's browser can open ws://127.0.0.1:7699 — browsers do not
 * apply CORS to WebSockets, and a local socket that trusts everyone is owner
 * rights for whatever site they happen to be reading. Only our own origins are
 * allowed; requests without an Origin header (curl, the test scripts) are not
 * browser-driven and stay allowed.
 */
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const { hostname, port } = new URL(origin);
    const local = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
    return local && (port === String(PORT) || port === '');
  } catch {
    return false;
  }
}

const wss = new WebSocketServer({
  server: httpServer,
  path: '/ws',
  // a file arrives in pieces, and a piece plus its base64 padding must fit in a
  // frame with room to spare — the library's default would cut a large one off
  maxPayload: 32 * 1024 * 1024,
  verifyClient: ({ req }) => originAllowed(req),
});
// ws re-emits the httpServer's errors on itself; without a listener that kills the process
// before our listen retry below can kick in (verified in experiments/listen-retry-min.mjs)
wss.on('error', () => {});
/** A single initialization path for clients — both local WS and tunnelled through the relay. */
function initClient(ws) {
  clients.add(ws);
  if (ws.guest) {
    send(ws, guestState(ws.guest)); // guests get only their chats, without limits or permissions
    send(ws, badgePayload(ws)); // unread comment dots work for collaborators too
    return;
  }
  send(ws, stateSnapshot());
  send(ws, badgePayload(ws));
  if (lastLimits) send(ws, { type: 'limits', limits: lastLimits });
  refreshLimits();
  // still-open permission requests go to the new client as well
  for (const [requestId, p] of pendingPermissions) {
    send(ws, {
      type: 'permission_request',
      requestId,
      chatId: p.chatId,
      toolName: p.toolName,
      input: p.input,
      suggestions: p.suggestions,
      note: p.note,
    });
  }
  if (relayLink) send(ws, { type: 'relay_status', paired: true, connected: relayLink.connected });
  // a fresh client should see agents that are already running
  for (const [chatId, agents] of chatAgents) if (agents.size) broadcastAgents(chatId);
}

/** The single dispatcher for incoming messages. */
function dispatch(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
    if (ws.guest) {
      if (!GUEST_TYPES.has(msg.type)) throw new Error('only the host owner can do that');
      if (msg.chatId && !guestChatIds(ws.guest).has(msg.chatId)) throw new Error('no access to this chat');
      // a guest may start chats in a shared project, but never reach another one
      if (msg.projectPath && !guestProjectPaths(ws.guest).includes(resolve(msg.projectPath)))
        throw new Error('no access to this project');
      // documents are gated one by one: only what the share grants cover
      if ((DOC_TYPES.has(msg.type) || msg.type === 'add_artifact') && !canReadDoc(ws, msg.path))
        throw new Error('no access to this document');
      // Arguments other than the two ids above decide privileges too. A guest
      // asking for bypassPermissions would get a session that never prompts the
      // owner — that is code execution on this machine, so pin the safe values.
      if (msg.permissionMode) msg.permissionMode = 'default';
      delete msg.model; // and no picking the expensive model on someone else's account
      if (msg.scope === 'project' && !guestProjectPaths(ws.guest).length) msg.scope = 'chat';
    }
    // async handlers must deliver their errors to the client too
    Promise.resolve(handlers[msg.type]?.(ws, msg)).catch((e) =>
      send(ws, { type: 'error', message: String(e.message ?? e), inResponseTo: msg?.type })
    );
  } catch (e) {
    send(ws, { type: 'error', message: String(e.message ?? e), inResponseTo: msg?.type });
  }
}

wss.on('connection', (ws) => {
  initClient(ws);
  ws.on('message', (raw) => dispatch(ws, raw));
  ws.on('close', () => clients.delete(ws));
});

startRelay();

// Listen retry: during a self-restart the new copy waits until the old one releases the port.
let listenAttempts = 0;
httpServer.on('error', (e) => {
  if (e.code === 'EADDRINUSE' && listenAttempts < 40) {
    listenAttempts++;
    setTimeout(() => httpServer.listen(PORT, '127.0.0.1'), 500);
  } else {
    console.error('listen failed:', e.message);
    process.exit(1);
  }
});
httpServer.listen(PORT, '127.0.0.1', () => {
  console.log(`[${new Date().toISOString()}] remaude host: http://localhost:${PORT} (pid ${process.pid})`);
  for (const p of agent.projects.keys()) followInbox(p);
  setTimeout(readPicturesAhead, 30_000).unref();
});
