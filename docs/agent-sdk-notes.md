# Agent SDK: what remaude relies on

Everything below was checked with live probes kept in `experiments/` — executable
documentation rather than notes.

| Capability | How | |
|---|---|---|
| Multi-turn conversation | `query({ prompt: AsyncIterable<SDKUserMessage> })`, plus `interrupt()` | ✅ |
| Resuming sessions | `resume: <session-id>`; storage is shared with VS Code and the CLI (`~/.claude/projects/<slug>/<id>.jsonl`). Context is restored and the id is kept — but **past messages are never replayed into the stream**, so transcript history is read from the JSONL directly (`src/host/transcripts.js`, best effort) | ✅ |
| System prompt across a resume | a resumed session keeps the system prompt it was **started** with: a changed `systemPrompt.append` reaches new chats only (checked 2026-11: started with one codeword, resumed with another, it named the first) | ⚠ |
| Permission prompts in your own UI | the `canUseTool` callback; still invoked for dialog tools even in bypass mode | ✅ |
| Permission modes | `permissionMode`: `default` / `acceptEdits` / `plan` / `bypassPermissions` / …; subagents inherit it | ✅ |
| Streaming | `includePartialMessages: true` → `stream_event` messages, thinking deltas included | ✅ |
| Filtering subagents | `parent_tool_use_id` (`null` for the main conversation) | ✅ |
| Images in and out | base64 inside `tool_result` blocks; on input, image blocks in `SDKUserMessage.message.content` | ✅ |
| Subscription limits | `query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` returns the `/usage` data: `rate_limits.five_hour/.seven_day` (`utilization`, `resets_at`), per-model windows, extra credits. Live sessions only; officially unstable, so it is isolated in `usage.js` | ⚠ |
| Context and account | `getContextUsage()` (percentage and tokens), `accountInfo()` (email, subscription) | ✅ |
| Several accounts | a session bills whichever account lives in its `CLAUDE_CONFIG_DIR`; profiles share transcripts through junctions, so either account can resume any chat (`src/host/profiles.js`) | ✅ |

**Constraint:** two frontends on the same *live* session at once are not supported
(the transcript can be corrupted). A session started in VS Code or the CLI can be
resumed in remaude, but from then on it belongs here.

Docs: [Agent SDK TypeScript](https://code.claude.com/docs/en/agent-sdk/typescript.md) · [streaming](https://code.claude.com/docs/en/agent-sdk/streaming-output.md) · [sessions](https://code.claude.com/docs/en/agent-sdk/sessions.md) · [subagents](https://code.claude.com/docs/en/agent-sdk/subagents.md) · [permissions](https://code.claude.com/docs/en/agent-sdk/permissions.md)

## Rejected alternatives

- **A passive JSONL transcript viewer** — cannot reply: editor sessions expose no input API, and the JSONL format is undocumented.
- **Built-in tooling** — claude.ai/code only shows cloud sessions; `/export` is a one-off plain text dump.
- **Headless CLI with stream-json** — no long-lived bidirectional stream and no permission requests in the stream.
- **Hosting on the PC itself (domain → home IP, no relay)** — dynamic IP needs DDNS, the router needs port forwarding, CGNAT breaks it entirely, and you end up running your own TLS and an open port exposed to scanners. A ~$5/month relay removes all of it, and hosts only ever dial out.
- **A native folder picker on the host** — useless for remote access: the dialog opens on a machine you cannot reach.
