---
id: pi-remote-claude
type: goal-and-requirements
status: active
title: pi-remote-claude
references: [architecture]
---

# pi-remote-claude

Claude Code's `/rc` for pi: drive a running pi session from claude.ai/code or the Claude app.

## Overview

A personal pi extension that adds a `/rc` command, the pi counterpart of Claude Code's
`/remote-control`. It registers the running pi session with Anthropic's Remote Control bridge so the
session can be continued from claude.ai/code or the Claude mobile app. pi keeps running the agent loop,
tools and model locally; the Claude app is only a remote window and keyboard into it.

## Problem

The maker moved from Claude Code to pi but still relies on Claude Code's `/rc` workflow: start a task
at the desk, then watch and steer it from the phone. pi has no equivalent that works with their setup.
They run Claude models through `pi-claude-subscription`, which uses Claude Code's own login and never
stores an Anthropic token in pi. Every existing pi Remote Control extension needs pi's `/login`
Anthropic credential, so none of them connect.

## Capabilities

- **`/rc [name]` connects** the current pi session and prints the claude.ai/code link and a QR code.
  The app session is named `name`, or the pi session name when none is given. Running `/rc` while
  connected shows the status and offers to disconnect. A footer indicator shows on/off.
- **Signs in with Claude Code's claude.ai login**, the same credential `pi-claude-subscription` uses.
  It never reads or needs pi's `/login`, and it works whichever model pi has selected, Claude or not.
- **Full history on connect:** the earlier turns of the pi conversation are replayed into the app
  session, as Claude Code's `/rc` does.
- **Live mirroring:** user messages, assistant replies (streamed as they are produced), thinking, tool
  calls and tool results appear in the app, along with pi's running/idle state.
- **Prompts from the app** behave as if typed in pi's terminal. While pi is busy they steer the
  current run at the next tool boundary. `/commands`, skills and prompt templates run as pi commands.
  The app's Stop button aborts pi's current turn.
- **Model sync with the app:** the app's model picker shows pi's current model and offers pi's
  models. Choosing one there switches pi. If there is no match, pi keeps its model and the app shows
  a warning. Opening a session never changes pi's model.
- **Every pi dialog is mirrored**, so pi never sits blocked while you are away. A yes/no `confirm`
  (e.g. an extension gating a tool call) uses the app's native allow/deny card. A `select` uses the
  app's native option picker. An `input` or `editor` is posted as a chat message, and the next reply
  in the app answers it. Whichever answer arrives first, terminal or app, wins.
- **Agent question cards are mirrored too.** When the agent asks with an `ask_user_question` card
  (ThinkRail's question tool), every question appears in the app's native question card, including
  descriptions and multi-select. Answering there answers the card. Replying in the app instead
  releases it, and answering in the host first withdraws it from the app.
- **Works inside ThinkRail chats.** ThinkRail runs pi in-process, so `/rc` works there too. App
  messages, Stop and card answers go through ThinkRail itself, exactly as if typed or clicked in
  ThinkRail.
- **Manual and per-run:** Remote Control is off whenever pi starts, restarts or resumes a session,
  until `/rc` is run again. Nothing reconnects on its own. Settling the chat's workspace in ThinkRail
  also turns it off, with a closing note in the app.
- **Never harms pi:** if sign-in fails, the bridge can't start, or it drops mid-session, you get a
  warning, Remote Control turns off, and pi carries on normally.

## Tech Notes

- TypeScript pi extension, loaded from its `package.json` `pi.extensions` manifest.
- Speaks Anthropic's Remote Control protocol (CCR v2 code sessions) through a vendored, patched
  [`claude-remote-lib`](https://github.com/clepdn/claude-remote-lib). A live spike (2026-11-30)
  proved every capability above against production.
- Structure, the auth rule, and the dialog mechanism are in `architecture`.

## Alternatives Considered

- [clepdn/pi-claude-remote](https://github.com/clepdn/pi-claude-remote): needs pi's `/login`
  Anthropic token, auto-denies permission prompts, no token streaming, connects on startup rather
  than via `/rc`.
- [@jameslovespancakes/pi-plus](https://pi.dev/packages/@jameslovespancakes/pi-plus): Remote Control
  is one feature in a large bundle. Needs pi's `/login`, no approvals, no history replay, no
  streaming.
- [dandjo/pi.dev-extensions](https://github.com/dandjo/pi.dev-extensions) (`claude-remote-control.ts`):
  connects only while a Claude model runs on pi's Anthropic login.
- [CleverCloud/pi-remote-control](https://github.com/CleverCloud/pi-remote-control): its own relay and
  iOS app behind a Clever Cloud account, not the Claude app.
