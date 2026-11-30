# pi-remote-claude

Claude Code's `/rc` for [pi](https://pi.dev): continue a running pi session from
[claude.ai/code](https://claude.ai/code) or the Claude mobile app. pi keeps running the agent, tools
and model locally; the app is a remote window and keyboard.

## Requirements

- pi ≥ 1.5.2 (tested on 1.5.2; it relies on pi internals, see `architecture.md` → *Dialogs*)
- Node ≥ 22
- Claude Code logged in with a claude.ai account (`claude` → `/login`). The token is read from
  `~/.claude/.credentials.json` (or `$CLAUDE_CONFIG_DIR`) and never refreshed by this extension. If
  it has expired, start `claude` once.

## Install

```bash
npm install            # once, for qrcode-terminal
pi install /path/to/pi-remote-claude
```

## Use

- `/rc [name]`: connect. It shows the link and a QR code, and the footer shows `RC ●`.
- `/rc` again: *Show link* or *Disconnect*.
- Remote Control turns off when pi quits or the session changes (`/new`, `/resume`, `/fork`,
  `/reload`). Run `/rc` again to reconnect.

In the app you can:
- see the conversation, including earlier turns, with replies streaming live;
- send prompts (they steer pi while it's busy), `/commands` and images;
- press Stop;
- switch pi's model;
- answer any pi dialog. Yes/no prompts use allow/deny cards, pick-one prompts use the native picker,
  and text prompts are answered by replying. The first answer, from the terminal or the app, wins.

## Debugging

`PI_REMOTE_CLAUDE_DEBUG=/tmp/rc.log pi` logs lifecycle events and wire message types (never content
or tokens).

## Development

```bash
npm test          # vitest
npm run typecheck
```

The specs (`goal-and-requirements.md`, `architecture.md`) record the decisions. The vendored wire
library's patches are listed in `vendor/claude-remote-lib/UPSTREAM.md`.
