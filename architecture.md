---
id: architecture
type: architecture-design
title: pi-remote-claude architecture
status: active
parent: pi-remote-claude
---

# pi-remote-claude architecture

How the `/rc` extension is built. The goal doc (`pi-remote-claude`) owns what it does. This doc
covers how one pi session becomes one Claude app session, and the rules that keep that link safe.

## Topology

pi-remote-claude is a single pi extension package. It runs inside the pi process, so there is no
daemon or separate process. While `/rc` is on, it owns exactly one **Remote Control session**
(`cse_*`). Pi events flow out to that session through the vendored wire library, and app input flows
back in as pi API calls.

```mermaid
flowchart LR
  subgraph pi["pi process"]
    Entry["entry\n/rc · footer · lifecycle"] --> Ctl["controller\noff → connecting → on"]
    Ctl --> Auth["auth\nClaude Code credentials"]
    Ctl --> Out["outbound mirror\npi events → wire"]
    Ctl --> In["inbound router\nwire → pi"]
    Ctl --> Dlg["dialog broker\nshared ctx.ui wrap"]
    Ctl --> Q["host question cards\nask_user_question"]
    Ctl --> TR["ThinkRail host\nlocal RPC client"]
    In --> Dlg
    Out & In & Dlg & Q --> Lib["vendor/claude-remote-lib\nCCR v2 bridge"]
  end
  Lib <-->|"HTTPS: SSE + POST\n(outbound only)"| API["api.anthropic.com\n/v1/code/sessions"]
  API <--> App["Claude app /\nclaude.ai/code"]
  TR <-->|"ws://localhost/ws\n(only inside ThinkRail)"| Host["ThinkRail server"]
```

| Part | Owns | May use |
|---|---|---|
| **entry** | Registers `/rc`, the footer indicator, and the pi lifecycle hooks; nothing else. | controller |
| **controller** | The on/off state machine, the one bridge instance and the optional ThinkRail host. Starts parts on connect, tears them down and archives the session on disconnect. | auth, outbound, inbound, dialogs, host questions, ThinkRail host, lib |
| **auth** | Reading the claude.ai OAuth token. | (filesystem only) |
| **outbound mirror** | Translating pi's transcript and run state into wire messages: history replay, streaming, tool cards, `idle`/`running`/`requires_action`. | lib |
| **inbound router** | Turning app input into pi actions: prompts, Stop, model switch. A reply that answers a pending dialog goes to the dialog broker first. | dialogs, lib |
| **dialog broker** | Mirroring every `select`/`confirm`/`input`/`editor` dialog and settling it from whichever side answers first. | lib |
| **host question cards** | Mirroring `ask_user_question` tool calls, which wait on their host's UI rather than on pi's dialogs, as the app's native question card, and mapping the app's answers to the tool's result shape. | lib |
| **ThinkRail host** | The client for ThinkRail's local RPC: detection, session ownership, prompt / abort / answer-card calls, and workspace pushes. It knows nothing about the bridge. | (none) |
| **vendor/claude-remote-lib** | The wire protocol only. It knows nothing about pi. | (none) |

Each part is one file under `src/` (entry is `index.ts`). The pure pi → wire translation that
outbound uses lives in `wire.ts`, so it can be unit-tested without pi. The edges point one way. Parts
never import `entry`, and only the controller creates or destroys the bridge.

## Lifecycle

- `/rc [name]` → **connecting**: auth reads the token, the lib creates the session and opens the
  stream, and outbound announces pi's state and then replays the active branch. Only then → **on**:
  the footer shows `RC ●`, and a widget above the editor shows the claude.ai/code link and QR code
  until the first app message arrives. The widget is a component, because pi caps string-list
  widgets at 10 lines.
- **on → off**, by `/rc` → disconnect, a bridge failure, pi's `session_shutdown` (quit, `/new`,
  `/resume`, `/fork`, `/reload`), or, inside ThinkRail, settling the chat's workspace (see
  *ThinkRail host*). Off means: restore the original `ctx.ui` methods, archive the
  session (`POST /v1/code/sessions/{id}/archive`), stop the lib, and update the footer. Each step is
  best-effort, and none of them can throw into pi.
- Nothing starts from the extension factory or from `session_start`. Remote Control is per-run and
  manual (goal doc), so a fresh session always starts **off**.

## Cross-cutting decisions

### Auth: read Claude Code's login, never refresh it

The token is re-read from `~/.claude/.credentials.json` → `claudeAiOauth` on every OAuth use. It is
never cached across uses, never written, and never refreshed. Claude Code refreshes under its own
cross-process lock with rotating refresh tokens, so an independent refresh could log Claude Code out.
OAuth is needed only to connect, rename, archive, and renew the 13-hour worker JWT. Messaging uses
the worker JWT. An expired token at one of those points is a bridge failure (see the containment
invariant below). *Unconfirmed:* whether a cheap Claude Code command can make it refresh on demand.
`claude auth status` appears to be a plain read. Check by running it once after a token expires
naturally.

### Wire library: vendored with local fixes

`claude-remote-lib` is copied into `vendor/`. `vendor/claude-remote-lib/UPSTREAM.md` records the
source commit and every patch, and each patch is marked `PATCH(pi-remote-claude)` in the source. Two of
the patches are what make containment hold:
- `Bridge.start()` never resolved, because the SSE read loop was awaited and the heartbeat never
  started.
- `reconnect()` reset its attempt counter before retrying, so a dead stream retried forever and the
  disconnect was never reported. `test/transport.test.ts` guards this; a mutation check confirmed the
  test fails on upstream's code.

The other patches add fail-fast first open, `archive()`, outbound control-request types, an
`initialize` hook, and a bounded write flush in `stop()` so a final message isn't dropped.

### Outbound: pi's transcript is the source of truth

- **History replay:** on connect, the active branch (`sessionManager.buildContextEntries()`, with
  compaction applied) is sent as completed `user` / `assistant` / `tool_result` messages, before any
  live traffic.
- **Model sync:** pi announces its state with a Claude Code-style `system/init` message (`model`,
  `cwd`, `tools`, `slash_commands`), on connect and again on every pi `model_select`. Without it,
  the app syncs its *own* default model into the session, and a fresh session silently switched pi
  to Opus in live testing.
- **Streaming:** `message_update` events are translated into Anthropic-style `stream_event` frames
  (`message_start` → `content_block_*` → `message_stop`) with **incremental** `text_delta`s, which
  were verified to render live. On `message_end`, the completed `assistant` message is sent with the
  **same message id**, so the app replaces the stream instead of duplicating it. Text blocks are
  clipped at 40k characters, and unsupported or oversized images become a short note.
- **Tool cards:** pi's `toolCallId` is used as the wire `tool_use` id everywhere: the assistant's
  `tool_use` block, the `tool_result`, and any approval card for that call.
- **Run state:** `agent_start` → `running`; `agent_settled` → a `result` message, then `idle`; an open
  mirrored dialog → `requires_action`.
- **Closing app turns:** the app shows a turn as running until it receives a `result`. An app message
  that starts no model run (a `/command`, a dialog reply) would otherwise spin forever. So when an app
  message arrives while pi is idle, the controller closes the turn itself once pi has stayed idle with
  no dialog open for about 0.6 s. A run that does start closes its own turn.
- **Echo rule:** a user message that came from the app is not mirrored back, because the app already
  shows it. The inbound router records each injected prompt, and outbound drops the next matching pi
  user message. Prompts typed in the terminal are always mirrored.

### Inbound: the app acts like typing in pi's terminal

- **Prompts** go through `pi.sendUserMessage` with `expandPromptTemplates: true`, so `/commands`, skills
  and templates run as if typed in pi. While pi is busy they are delivered with `deliverAs: "steer"`,
  the same as pressing Enter in pi's terminal mid-run. Image blocks pass through.
- **Stop:** an `interrupt` control request → `ctx.abort()`.
- **Inside ThinkRail**, prompts and Stop go through ThinkRail instead (see *ThinkRail host*).
- **Model switch:** the `initialize` reply lists the current provider's available models as the
  app's picker choices (`value` = pi's model id). The app sends `set_model` only while its selection
  differs from the model the session last announced (see *Model sync*). That makes each `set_model`
  a real choice. It is resolved to a usable pi model: exact id first, with suffixes like `[1m]`
  stripped, else the newest model of an alias family, preferring the current provider. A match calls
  `pi.setModel()`, whose `model_select` re-announces the model and stops the re-sends. A value equal
  to the current model does nothing. No match keeps the model and posts a warning to the app.

### Dialogs: wrap the shared `ctx.ui`, race both sides

pi has no public hook for answering another extension's dialog: `ui_prompt_start` only notifies. But
every extension's `ctx.ui` resolves to the same runner-owned object, a plain object with writable
methods, and every dialog accepts an `AbortSignal`. So while `/rc` is on, the dialog broker replaces
`select` / `confirm` / `input` / `editor` on that object. Each wrapped call:

1. Shows the terminal dialog with a fresh signal merged into the caller's own
   (`AbortSignal.any`), and mirrors the dialog to the app at the same time.
2. Settles from whichever answer arrives first.
   - If the app wins, it aborts the terminal dialog. pi resolves the aborted dialog with its cancel
     value (`false` / `undefined`), which is ignored.
   - If the terminal wins, it retracts the app prompt. The caller's own `timeout` and `signal` count
     as terminal answers, so their behavior is unchanged.

How a dialog appears in the app:
- **`confirm`** → native allow/deny card: an outbound `can_use_tool` control request, answered by
  the inbound `control_response` (`behavior`). If exactly one tool call is executing (tracked from
  `tool_execution_start`/`end`), the card uses that call's `toolCallId`, tool name and input, as with
  a permission gate. Otherwise `tool_name` is the dialog title and `input` is `{message}`, which
  renders readably.
- **`select`** → the app's native option picker: `can_use_tool` for `tool_name: "AskUserQuestion"`
  with `input.questions = [{question: title, header, multiSelect: false, options: [{label}]}]`. The
  answer comes back as `updatedInput.answers[title]`, the chosen label. The picker is used only for
  2–4 distinct options, the range Claude Code's question card is built for. Any other count falls
  back to a numbered chat message, where an invalid reply is asked again.
- **`input` / `editor`** → an assistant message asking for text. The next app reply answers it
  instead of being sent as a prompt.
- **Retraction**: a `{type: "control_cancel_request", request_id}` removes a pending card from the
  app (the same message Claude Code sends). A chat-style prompt gets a follow-up message saying it
  was answered in the terminal.
- **`custom()`** (TUI components) can't be mirrored. The app is told pi is waiting at the terminal,
  using the title from `ui_prompt_start`.

`editor()` is the exception: it takes no `AbortSignal`, so when the app wins, the terminal editor
would stay open as an orphan. The broker closes it by injecting an Escape keypress into pi's stdin.
It does this only while that editor's own call is still unsettled, because a stray Escape would abort
pi's running agent instead.

Off restores the original methods. If pi replaces its UI object (`setUIContext`), the patch is lost
along with it, so the broker re-checks before each mirror.

Verified by a dialog spike on pi 1.5.2 (2026-11-30): in the TUI against a fake remote (interception
across extensions, dismissal both ways, caller timeout and signal, unwrap on off), and live in the
Claude app (untied confirm card, `AskUserQuestion` picker, input by reply, retraction).

Verified again end to end in the built extension: a real `tool_call` permission gate raised a
tool-tied card ("bash: ls"), and Allow released the call.

*Risks:* this depends on pi internals (the shared object, its writable methods, and Escape closing
the editor), not a public API, so it has to be re-checked on pi upgrades. *Known gap:* dialogs
opened from an extension's keyboard *shortcut* get a fresh UI object from pi. They are not wrapped
and stay terminal-only.

### Host question cards

`ask_user_question` (ThinkRail's question tool) is not a pi dialog. Its `execute` waits on
ThinkRail's own channel (`session.awaitToolResponse`), so the dialog broker never sees it. Before
this part existed, a question asked under `/rc` never reached the app and the run hung. On
`tool_execution_start` for that tool, the call is mirrored as the app's native `AskUserQuestion`
card, tied to the tool call id:
- every question and option is kept, headers are cut to 12 characters, and recommendations are
  folded into option descriptions;
- the app's `updatedInput.answers[question]` maps to ThinkRail's `AskUserQuestionResult`: an option
  label → `option`, other text → `custom`, multi-select → `multi` with comma-joined labels (labels
  containing commas are matched whole) and leftover text as `answer`; deny or no answers →
  declined;
- `tool_execution_end` before an app answer withdraws the card.

Inside ThinkRail, the answer goes back with `session.respondToTool`, which is native and leaves the
run running. Elsewhere, nothing outside the host's UI can answer the call, so the run is stopped and
ThinkRail's answer envelope ("User has answered your questions: …") is sent as the next prompt.

### ThinkRail host

ThinkRail runs pi in-process and loads the user's pi packages, so `/rc` also runs inside ThinkRail
chats. ThinkRail only releases a waiting question card for messages that come through its own
composer path (`steerEntry` → `toolResponseWaiters.supersede()`), and `pi.sendUserMessage` bypasses
that path. So inside ThinkRail, app input must go through ThinkRail. The SDK for ThinkRail
extensions can't answer another tool's card or steer a chat, which rules it out. Instead `/rc`
uses ThinkRail's local RPC, the same one its UI uses.

- **Transport:** `ws://<host>:<port>/ws?client=…&protocol=0`. Requests are `{id, method, params}`,
  replies are `{id, ok, result|error}`, and each reply is acknowledged with `{ack:[id]}`. There is no
  auth and no handshake.
- **Detection:** `THINKRAIL_DATA_DIR`, which the host sets in its own process. The port comes from
  `THINKRAIL_PORT`, else the default 24242, tried on localhost, `[::1]` and 127.0.0.1.
- **Ownership:** pi's session id *is* ThinkRail's chat id, and `session.getStats({sessionId})` must
  succeed. Otherwise there is no host (plain pi, or another ThinkRail instance), and everything
  takes the pi path.
- **Methods:**
  - `session.prompt`: a new turn when idle; when busy it steers and supersedes a waiting card.
  - `session.abort`: Stop.
  - `session.respondToTool`: answers a card.

  If the host fails before delivery, each falls back to the pi path.
- **Timeouts are not failures.** ThinkRail replies to `prompt` / `respondToTool` only when the run
  ends, or after its 10 s acknowledgement window (`SEND_ACK_MS`). The client waits 30 s and treats a
  timeout as "probably delivered": it never resends a prompt or stops the run after one. An earlier
  10 s timeout raced the window and fell back to a second `sendUserMessage` ("Agent is already
  processing", or a double send). Fallbacks decide `deliverAs` at send time.
- **Settle ends `/rc`.** Every socket receives `workspace.updated` pushes; only those are parsed, by
  prefix, because every chat's events are pushed too. An explicit Settle stamps
  `settledOverride: "settled"` and `settledAt`. When it hits the workspace whose `worktreePath` is the
  chat's directory, and `settledAt` is after `/rc` started, a closing note is sent and `/rc` turns
  off. Auto-settling (a merged PR, dormancy) is computed in ThinkRail's UI and doesn't count.

*Risks:* this is ThinkRail's internal, undocumented API. It was verified against ThinkRail v0.5.0
and its source at v0.6-nightly (`packages/contracts/src/wsProtocol.ts`,
`packages/server/src/host/`). A ThinkRail update can break it, and the pi path is the fallback.

## Invariants

- **Containment.** No bridge, auth or network failure may throw into pi, block a pi event handler,
  or leave a dialog unanswerable. Every failure becomes a warning and **off**. Event handlers only
  enqueue work, and the lib's write queue sends it.
- **One session.** At most one Remote Control session per pi process. `/rc` while on shows the status
  instead of opening a second one.
- **Off is clean.** When off, there is no stream, no heartbeat, no patched `ctx.ui`, and no
  unarchived session we created.
- **Secrets stay local.** Tokens and worker JWTs are never logged, persisted, or shown. The opt-in
  diagnostic log (`PI_REMOTE_CLAUDE_DEBUG=<file>`) records lifecycle events and wire message *types*
  only, never content.
