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
pi install git:github.com/yak3d/pi-claude-remote
```

From a local checkout, run `npm install` there once (local packages don't get their dependencies
installed), then `pi install /path/to/checkout`.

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
  and text prompts are answered by replying. The first answer, from the terminal or the app, wins;
- answer the agent's `ask_user_question` cards in the app's native question card.

It also works in [ThinkRail](https://thinkrail.ai) chats, which run pi in-process. There, app
messages, Stop and card answers go through ThinkRail itself, and settling the chat's workspace turns
Remote Control off. This uses ThinkRail's undocumented local API (tested with v0.5.0).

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

## Disclaimer

This is an unofficial, independent project, not affiliated with or endorsed by Anthropic or pi.
Remote Control's protocol is undocumented and may change without notice. Using it from pi relies on
your claude.ai account, and you are responsible for complying with Anthropic's terms for your plan.
While `/rc` is on, your conversation, including tool calls and results, is sent to Anthropic.

## License

[GPL-3.0-only](LICENSE). `vendor/claude-remote-lib/` is
[claude-remote-lib](https://github.com/clepdn/claude-remote-lib) by its authors, used under the MIT
license ([`vendor/claude-remote-lib/LICENSE`](vendor/claude-remote-lib/LICENSE)), with local patches.
