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
    In --> Dlg
    Out & In & Dlg --> Lib["vendor/claude-remote-lib\nCCR v2 bridge"]
  end
  Lib <-->|"HTTPS: SSE + POST\n(outbound only)"| API["api.anthropic.com\n/v1/code/sessions"]
  API <--> App["Claude app /\nclaude.ai/code"]
```

| Part | Owns | May use |
|---|---|---|
| **entry** | Registers `/rc`, the footer indicator, and the pi lifecycle hooks; nothing else. | controller |
| **controller** | The on/off state machine and the one bridge instance. Starts parts on connect, tears them down and archives the session on disconnect. | auth, outbound, inbound, dialogs, lib |
| **auth** | Reading the claude.ai OAuth token. | (filesystem only) |
| **outbound mirror** | Translating pi's transcript and run state into wire messages: history replay, streaming, tool cards, `idle`/`running`/`requires_action`. | lib |
| **inbound router** | Turning app input into pi actions: prompts, Stop, model switch. A reply that answers a pending dialog goes to the dialog broker first. | dialogs, lib |
| **dialog broker** | Mirroring every `select`/`confirm`/`input`/`editor` dialog and settling it from whichever side answers first. | lib |
| **vendor/claude-remote-lib** | The wire protocol only. It knows nothing about pi. | (none) |

The edges point one way. Parts never import `entry`, and only the controller creates or destroys the
bridge.

## Lifecycle

- `/rc [name]` → **connecting**: auth reads the token, the lib creates the session and opens the
  stream, and outbound replays the active branch. Only then → **on**: the footer turns on and the
  claude.ai/code link and QR code are printed.
- **on → off**, by `/rc` → disconnect, a bridge failure, or pi's `session_shutdown` (quit, `/new`,
  `/resume`, `/fork`, `/reload`). Off means: restore the original `ctx.ui` methods, archive the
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

`claude-remote-lib` is copied into `vendor/`, with `UPSTREAM.md` recording the source commit and our
patches. The spike (2026-11-30) proved the protocol against production but found that `Bridge.start()`
never resolves (the SSE read loop is awaited, so the heartbeat never starts). Our patches: run the read
loop in the background, add `archive()`, and type `control_request` as an outbound message.

### Outbound: pi's transcript is the source of truth

- **History replay:** on connect, the active branch (`sessionManager.buildContextEntries()`, with
  compaction applied) is sent as completed `user` / `assistant` / `tool_result` messages, before any
  live traffic.
- **Streaming:** `message_update` events are translated into Anthropic-style `stream_event` frames
  (`message_start` → `content_block_*` → `message_stop`). On `message_end`, the completed `assistant`
  message is sent with the **same message id**, so the app replaces the stream instead of
  duplicating it (verified in the spike).
- **Tool cards:** pi's `toolCallId` is used as the wire `tool_use` id everywhere: the assistant's
  `tool_use` block, the `tool_result`, and any approval card for that call.
- **Run state:** `agent_start` → `running`; `agent_settled` → a `result` message, then `idle`; an open
  mirrored dialog → `requires_action`.
- **Echo rule:** a user message that came from the app is not mirrored back, because the app already
  shows it. The inbound router records each injected prompt, and outbound drops the next matching pi
  user message. Prompts typed in the terminal are always mirrored.

### Inbound: the app acts like typing in pi's terminal

- **Prompts** go through `pi.sendUserMessage` with `expandPromptTemplates: true`, so `/commands`, skills
  and templates run as if typed in pi. While pi is busy they are delivered with `deliverAs: "steer"`,
  the same as pressing Enter in pi's terminal mid-run. Image blocks pass through.
- **Stop:** an `interrupt` control request → `ctx.abort()`.
- **Model switch:** `set_model` is matched to a model pi can use. The current provider is preferred,
  e.g. `claude-sdk/<id>`, then any provider in pi's scoped models. A match calls `pi.setModel()`; no
  match leaves the model unchanged and posts a warning into the app session. *Unconfirmed:* the
  identifiers the app sends (full ids or aliases), and whether the `initialize` reply must list pi's
  Claude models for the app's picker to offer them.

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
  answer comes back as `updatedInput.answers[title]`, the chosen label.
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

*Risks:* this depends on pi internals (the shared object, its writable methods, and Escape closing
the editor), not a public API, so it has to be re-checked on pi upgrades. *Unconfirmed:* a
tool-tied card raised from inside a real `tool_call` gate. The card shape was proven in the first
spike; the attribution logic is local.

## Invariants

- **Containment.** No bridge, auth or network failure may throw into pi, block a pi event handler,
  or leave a dialog unanswerable. Every failure becomes a warning and **off**. Event handlers only
  enqueue work, and the lib's write queue sends it.
- **One session.** At most one Remote Control session per pi process. `/rc` while on shows the status
  instead of opening a second one.
- **Off is clean.** When off, there is no stream, no heartbeat, no patched `ctx.ui`, and no
  unarchived session we created.
- **Secrets stay local.** Tokens and worker JWTs are never logged, persisted, or shown.
