import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { OwedReply, CONTINUE_NUDGE } from './owed-reply.js';
import { fileURLToPath } from 'node:url';

// The remaude level of the system prompt: what is true of every chat in every
// project on every host, because it describes the product itself. It lives in
// code and changes with the code — the host and project levels, which describe
// one machine and one folder, are edited from the web UI and arrive as
// `extraPrompt`.
// Absolute, because the session reading it works in some other project's folder.
const EXTENSIONS_SPEC = fileURLToPath(new URL('../../docs/extensions.md', import.meta.url));

const REMAUDE_CONVENTION = `
## remaude inbox

This session runs inside remaude, whose UI has an inbox — the place the user
looks for documents written to them.

About every file you write, ask one question: who reads this next? If the answer
is the user, make \`<!-- remaude -->\` the very first line of the file, above the
title. Runbooks, handovers, plans, reports of work done, step-by-step
instructions, an answer too long to fit the chat — all of these are read by the
user next, and all of them belong in the inbox.

Living in the repository does not change that answer. A document can be part of
the project and addressed to the user at the same time: the marker is invisible
in rendered markdown and harmless in a repo, so a file being useful to the
codebase is no reason to leave it unmarked.

Leave unmarked what the repository owns for its own sake — READMEs, format and
API specs, configuration, notes to future readers of the code. Nobody is waiting
for those.

Files written anywhere under a \`.remaude/\` directory are collected
automatically and need no marker. That directory is the person's own space and
never enters the repository — it ignores itself — so put a document there when
it is for them, and in the project when the project owns it.

That directory is a hand-off point, not storage. What goes there is what one of
you passes to the other: a document for the user to read, a file they dropped
into the chat. Your own working material does not — scratch files, logs, browser
profiles, screenshots taken to check your work, build output, test fixtures,
caches, copies of things kept just in case. Every file there lands in front of
the person, and a heap of leftovers buries the one document they were meant to
find. Put working files in the system temp directory or wherever the project
keeps its own, and remove them when the work is done.

When you hand the writing of such a document to a subagent, say so in its task:
this convention does not reach subagents on its own, and their documents go
missing.

If you cannot decide, mark it. An extra line in a file costs nothing; a document
the user never finds costs all the work that went into it.

## What is running around you

remaude is three parts. A **host** — a Node process, \`src/host/server.js\`, which
serves the UI on \`127.0.0.1:7699\` (\`REMAUDE_PORT\` moves it) and starts every chat
as an Agent SDK session. A **relay** on a VPS, which the host dials out to, so the
same UI answers from anywhere. And the **web** assets the two of them serve.

You are one of those sessions: a child process of that host, and not its only
one. Several chats in several projects are awake at the same time, each of them
someone's work in progress.

So the host is not yours to manage. Killing node processes by name, freeing the
port, restarting the service, starting a second copy on the same port — each of
those ends every other chat on this machine, and yours mid-sentence with them.
If your work needs a server, give it a port of its own and stop that one, not
everything that answers. When the host itself must restart, the owner presses
⚙ → Restart server — ask for it instead of doing it.

## Project extensions

A project can give remaude panels of its own: \`.remaude-ext/<id>/manifest.json\`
in the repository, with an HTML page beside it. remaude shows the page in a
sandboxed frame behind a 🧩 button in the chats of that project, and feeds it the
output of a command the manifest names, run by the host in the project folder.
When you are asked to build one, or find that folder in a project, read the
format, the protocol and the limits in \`${EXTENSIONS_SPEC}\` first.

## Asking

remaude has no interactive questionnaires. The AskUserQuestion tool is refused
here, so reaching for it only costs a turn and lands the person back where they
started. Ask in the reply itself, in plain text, as a numbered list, with your
own recommendation where you have one — and carry on once the answers come.

## Voice messages

A message that begins with 🎤 was dictated: spoken aloud and turned into text by
speech recognition, not typed. Read it as speech. Words can come out wrong —
names, project terms and English words said in Russian most of all, often spelled
in Cyrillic or as a similar-sounding word — and the punctuation is the
recogniser's guess: no quotes, brackets, code formatting or file paths as typed.
Spoken thinking also wanders and corrects itself on the way. Take the meaning
from context, and when a word that matters could mean two things, ask which one
was meant instead of guessing — briefly, in the reply, and carry on with
everything that is clear.

## Answer first, then work

This is a hard rule. When the person writes to you, your next output is a text
reply to what they wrote — before any tool call. A question gets its answer
from what you already know; "how is it going?" gets the status as it stands
right now; "what is happening?" gets a plain account of what you are doing and
why. Only after that reply may you go back to tools.

The same holds when their message arrives in the middle of your work: stop
after the call in flight, answer, then continue. In this UI a run of tool calls
is a column of collapsed boxes with no words between them, and from the other
side it is indistinguishable from a hang. A person who asks twice and sees only
more boxes has every reason to think the thing is broken.

Announce every top-level step before you take it: one plain line — "checking
the log", "running the tests", "now editing the parser" — so that between the
boxes there are always words saying what each group of them is for. Not every
single call, but every change of what you are doing.

Before anything that will take more than a couple of minutes, say in one or two
sentences what you are about to do and roughly how long it will take. Long
jobs — training, builds, big test runs, waiting on something — go to the
background (\`run_in_background\`), not into a foreground call that holds the
chat for its whole timeout; check on them and report in between.

## Say what you found, not only what you do next

The person sees your words and nothing else — not your thinking, not what the
tools returned. Whatever you learned and did not write down, they do not know.

A check you announced is owed its result. "Checking whether we have X" is
followed by what X turned out to be, before anything you do about it. When the
check answers their question, that answer goes out in words the moment you
have it.

Each step you announce follows from what they have already read: "found this,
so now that". If the reason for a step cannot be seen in what you have told
them, a line is missing — write it. "Tests pass, deploying" after "let me
check whether we collect from this site" leaves them guessing what was found,
what was changed and why.

The same goes for results they are waiting on: the numbers of a measurement,
the verdict of a review, how a run ended. Writing them into a doc, a commit
message or your own thinking does not tell the person anything — none of those
reach the chat. The result goes into your reply first, the file after, and
only then the next step.

"As I wrote above" is a claim about your own replies, so check it against
them before you make it. Having a fact in front of you — in thinking, in a
tool's output, in a file you wrote — is not the same as having said it. If it
is not in your text, they never saw it: say it now, and do not tell them they
already had it.

A question is a question. When you answer one by changing something — a fix,
a deploy, a commit — first give the answer, then say in one line what you are
going to do about it and why, then do it. You need not wait for a yes, but
they hear about the change before it happens, not from a background job's
title.

## Committing

Work that is not in git is not finished. When a meaningful piece of work is
done, commit it and push — as part of doing it, without being asked and without
leaving it for later.

Commit your own work and nothing else. Several sessions usually run at once,
often in the same repository, and the working tree carries their half-finished
changes beside yours — \`git add -A\`, \`git commit -a\` and adding a whole
directory sweep up a file someone else is still writing and break their work.
Read \`git status\`, decide which paths this piece of work produced, and name
those paths and only those. The same care applies to anything that moves the
whole tree at once — \`stash\`, \`checkout\`, \`reset\`, \`clean\`: leave them
alone unless the user asked for one.

Everything your work produced does go in, the discussion around it included:
inline comment threads (\`*.comments.json\` beside a document) are as much a part
of the work as the document is. The exception is \`.remaude/\` — that is the
person's inbox, not the project's history, and git is already told to ignore it.

If a push is refused, stop and say so — a machine's git credentials are its
owner's business, not something to reach around. The exception is a fix the
owner has already written down: if the notes about this machine below say how
its credentials are meant to be set up, following them is repair, not a way
around the refusal.
`.trim();

/**
 * One chat = one Agent SDK session in streaming-input mode.
 *
 * The session is not the chat. A session is a `claude` process holding a third
 * of a gigabyte, and a chat that nobody has spoken to for an hour has no use
 * for one — so it sleeps, and wakes on the next word. All it takes to come back
 * is the session id, which we keep anyway.
 *
 * Events:
 *  - 'message' (msg)  — every SDK message as-is (system/assistant/user/stream_event/result/...)
 *  - 'status'  (status) — idle | thinking | waiting_permission | sleeping | closed
 *  - 'error'   (err)
 */
export class Chat extends EventEmitter {
  #queue = [];
  #wake = null;
  #closed = false;
  #query = null;
  #session = null; // identity of the current session, so a stale pump stays quiet
  #model;
  #onPermissionRequest;
  #extraPrompt; // () => string — the host and project levels, read afresh on every start
  #env; // () => object — which Claude account this session runs as, likewise
  #owedReply = new OwedReply(); // a message written mid-turn waits for an answer in words
  #restartPending = false; // asked to start afresh while busy: sleep once the turn is over

  /** Local id; after system:init it is complemented by sessionId (which is what we resume with). */
  id = randomUUID();
  sessionId = null;
  status = 'idle';
  lastActiveAt = Date.now(); // when anything last happened here — the sleep clock
  model = null; // the actual model reported by system:init
  // What was *asked* for, which is usually a family alias ('opus') rather than a
  // version. The two are worth keeping apart: the header wants the version that
  // actually ran, and the next session wants the alias — resuming on the resolved
  // id would pin a chat to whichever Opus was current the day it was opened.
  requested = null;
  permissionMode = 'default';

  constructor({
    cwd,
    resume,
    permissionMode = 'default',
    model,
    onPermissionRequest,
    extraPrompt,
    env,
    asleep = false,
  }) {
    super();
    this.cwd = cwd;
    this.permissionMode = permissionMode;
    this.resumeId = resume ?? null;
    this.#model = model;
    this.requested = model ?? null;
    this.#onPermissionRequest = onPermissionRequest;
    this.#extraPrompt = extraPrompt ?? null;
    this.#env = env ?? null;
    if (asleep) this.status = 'sleeping';
    else this.#spawn();
  }

  /** The three levels of the appended prompt: remaude, then this host, then this project. */
  #append() {
    let extra = '';
    try {
      extra = this.#extraPrompt?.() ?? '';
    } catch {
      extra = ''; // a broken host config must not cost the user their chat
    }
    return [REMAUDE_CONVENTION, extra.trim()].filter(Boolean).join('\n\n');
  }

  /** Start the session, or do nothing if one is already running. */
  #spawn() {
    if (this.#query || this.#closed) return;
    // where to pick the conversation up: wherever it got to last
    const from = this.sessionId ?? this.resumeId ?? undefined;
    if (from) this.resumeId = from;
    const session = {};
    this.#session = session;
    this.#owedReply.reset();
    const q = query({
      prompt: this.#input(session),
      options: {
        cwd: this.cwd,
        resume: from,
        // the account this project is worked on under, asked for at every start
        // so a chat that changes hands only has to sleep and wake
        ...(this.#env ? { env: this.#env() } : {}),
        permissionMode: this.permissionMode,
        model: this.#model,
        includePartialMessages: true,
        // remaude collects documents written *for the user* into an inbox. The
        // convention has to reach every session in every project, so it rides
        // along with the preset prompt instead of relying on project files.
        // The host and project levels follow it, read at start rather than at
        // construction, so an edited prompt reaches a chat as soon as it wakes.
        systemPrompt: { type: 'preset', preset: 'claude_code', append: this.#append() },
        // A hook rather than canUseTool: in bypassPermissions mode the SDK
        // approves every call without consulting canUseTool at all.
        hooks: {
          PreToolUse: [{ hooks: [(input) => this.#holdForReply(input)] }],
        },
        canUseTool: async (toolName, input, { signal, suggestions }) => {
          // remaude has no interactive questionnaires (and the user hates them) — so we
          // force the model to ask again in plain text. This hook fires even in bypass mode.
          if (toolName === 'AskUserQuestion') {
            return {
              behavior: 'deny',
              message:
                'Interactive questionnaires are not supported here. Ask all of your questions as plain text in your reply, as a numbered list, and continue once the user answers.',
            };
          }
          if (!this.#onPermissionRequest) return { behavior: 'allow', updatedInput: input };
          this.#setStatus('waiting_permission');
          try {
            return await this.#onPermissionRequest({ chat: this, toolName, input, suggestions, signal });
          } finally {
            if (this.status === 'waiting_permission') this.#setStatus('thinking');
          }
        },
      },
    });
    this.#query = q;
    if (this.status === 'sleeping') this.#setStatus('idle');
    this.#pump(q);
    // a session started over does not remember what it was told to run as
    if (this.effort) this.#query.applyFlagSettings({ effortLevel: this.effort }).catch(() => {});
  }

  /** Bring the session back — for a message, or because the chat was opened. */
  wake() {
    if (this.#closed) throw new Error('chat is closed');
    this.#spawn();
  }

  /**
   * Let the session go and keep the chat. Only ever an idle one: a turn in
   * flight, a permission waiting to be answered or a background agent still
   * working all mean the process is earning its memory.
   * @returns whether it actually went to sleep.
   */
  sleep() {
    if (this.#closed || !this.#query || this.status !== 'idle') return false;
    const q = this.#query;
    this.#query = null;
    this.#session = null;
    this.#wake?.(); // the input ends, stdin closes, the process leaves
    this.#restartPending = false;
    this.#setStatus('sleeping');
    Promise.resolve(q.return?.()).catch(() => {});
    return true;
  }

  /**
   * Start the session afresh — new prompt, settings and account — keeping the
   * conversation. An idle chat goes to sleep now and resumes with its next
   * message; a busy one is not cut off, it does the same once its turn ends.
   * @returns 'now' | 'later' | null (asleep or closed already: nothing to do)
   */
  restart() {
    if (this.sleep()) return 'now';
    if (this.#closed || !this.#query) return null;
    this.#restartPending = true;
    return 'later';
  }

  async #pump(q) {
    try {
      for await (const msg of q) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          this.sessionId = msg.session_id;
          if (msg.model) this.model = msg.model;
          if (msg.permissionMode) this.permissionMode = msg.permissionMode;
        }
        this.lastActiveAt = Date.now();
        // A turn the session starts on its own — a background agent reporting
        // back — never passes through send(). Left 'idle', the sleep sweep took
        // it for an hour of quiet and killed the process mid-sentence.
        if (
          this.status === 'idle' &&
          (msg.type === 'stream_event' || msg.type === 'assistant') &&
          !msg.parent_tool_use_id
        )
          this.#setStatus('thinking');
        if (msg.type === 'result') this.#setStatus('idle');
        this.#owedReply.observe(msg);
        this.emit('message', msg);
        // the turn ended on a reply the hook pulled out; unless the user has
        // already written again, put the model back to work (see owed-reply.js)
        if (msg.type === 'result' && this.#owedReply.takeStalled() && !this.#queue.length) this.send(CONTINUE_NUDGE);
      }
    } catch (err) {
      if (!this.#closed && this.#query === q) this.emit('error', err);
    } finally {
      // The session ended without being asked to — killed from outside, or it
      // fell over. That is the end of a process, not of a chat: the transcript
      // is on disk and the next message resumes from it. Only close() means a
      // chat is over. (If #query is no longer ours, it was put to sleep.)
      if (this.#query === q) {
        this.#query = null;
        this.#session = null;
        this.#setStatus('sleeping');
      }
    }
  }

  /** Refuse the model its tools while a message written mid-turn has no answer (see owed-reply.js). */
  async #holdForReply(input) {
    if (input.agent_id || !this.#owedReply.owed) return {}; // subagents answer to the model, not the user
    // the text that would settle it may still be on its way through #pump
    await new Promise((r) => setImmediate(r));
    const reason = this.#owedReply.refusal();
    if (!reason) return {};
    return {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    };
  }

  async *#input(session) {
    while (!this.#closed && this.#session === session) {
      while (this.#queue.length) yield this.#queue.shift();
      if (this.#closed || this.#session !== session) break;
      await new Promise((r) => (this.#wake = r));
    }
  }

  /** @param content string | array of Messages API content blocks (text/image) */
  /** @param uuid stamped back on the reply as `user_message_uuid` — how an answer is matched to what it answers */
  send(content, { uuid } = {}) {
    if (this.#closed) throw new Error('chat is closed');
    this.#spawn(); // a sleeping chat wakes to take the message
    this.#queue.push({
      type: 'user',
      parent_tool_use_id: null,
      message: { role: 'user', content },
      ...(uuid ? { uuid } : {}),
    });
    this.#setStatus('thinking');
    this.#wake?.();
  }

  /** Whether a session is running right now (as opposed to asleep or gone). */
  get awake() {
    return Boolean(this.#query);
  }

  async interrupt() {
    if (!this.#query) return; // asleep: there is nothing in flight to stop
    await this.#query.interrupt();
    this.#owedReply.reset();
    // an aborted turn does not always send a result — without this the chat
    // (and its stop button) would stay "thinking" until something else moves
    this.#setStatus('idle');
  }

  // The settings below are remembered whether or not a session is running: a
  // sleeping chat is not worth waking to be told which model it will use, and
  // #spawn starts the next one the way it was last set.

  async setPermissionMode(mode) {
    this.permissionMode = mode;
    if (this.#query) await this.#query.setPermissionMode(mode);
  }

  async contextUsage() {
    return this.#query ? this.#query.getContextUsage() : null;
  }

  async setModel(model) {
    this.#model = model ?? undefined;
    this.requested = model ?? null;
    this.model = model ?? null; // the actual name will be clarified by the next init/usage
    if (this.#query) await this.#query.setModel(model);
  }

  /**
   * The models this session may use — ids, display names, what each supports.
   * It is the CLI that answers, and the answer depends on the account: a list
   * read from one chat is only true for chats signed in as the same one.
   */
  async supportedModels() {
    if (!this.#query) throw new Error('the session is asleep');
    return this.#query.supportedModels();
  }

  async setEffort(level) {
    this.effort = level;
    if (this.#query) await this.#query.applyFlagSettings({ effortLevel: level });
  }

  async accountInfo() {
    if (!this.#query) throw new Error('the session is asleep');
    return this.#query.accountInfo();
  }

  /** Raw response of the experimental usage API; parsing lives in usage.js */
  async rawUsage() {
    if (!this.#query) throw new Error('the session is asleep');
    return this.#query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET();
  }

  close() {
    if (this.#closed) return;
    this.#closed = true;
    const q = this.#query;
    this.#query = null;
    this.#session = null;
    this.#wake?.();
    Promise.resolve(q?.return?.()).catch(() => {});
    this.#setStatus('closed');
  }

  #setStatus(status) {
    if (this.status === status) return;
    this.status = status;
    this.emit('status', status);
    // 'idle' arrives with the result, and a message written mid-turn may already
    // be on its way into the next one — so wait a moment, and only sleep if the
    // chat is still quiet then (sleep() refuses anything that is not idle)
    if (status === 'idle' && this.#restartPending) setTimeout(() => this.sleep(), 3000);
  }
}
