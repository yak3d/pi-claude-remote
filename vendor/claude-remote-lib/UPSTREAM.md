# Vendored: claude-remote-lib

- Source: https://github.com/clepdn/claude-remote-lib @ `8ee032b3e6907f7ca34bff0a5d508d03db63d2fe` (v0.2.0), `src/` only
- License: MIT, declared in upstream's `package.json`. Upstream ships no license file, so its terms
  are reproduced in `LICENSE` here. The vendored files stay under MIT, and the rest of this
  repository is GPL-3.0-only.
- Why vendored: see `architecture` → *Wire library*.

Local patches, each marked `PATCH(pi-remote-claude)` in the source:

1. `transport.ts`: the SSE read loop runs in the background, so `connect()` / `Bridge.start()` resolve
   and the heartbeat starts. Upstream awaited the loop, so `start()` never resolved.
2. `transport.ts`: the first stream open fails fast (`connect()` throws) instead of quietly entering
   the reconnect loop.
3. `transport.ts`: `reconnect()` resets its attempt counter only after a successful open. Upstream
   reset it first, so a dead stream retried forever and `onDisconnect` never fired.
4. `types.ts` / `index.ts`: `OutboundMessage` includes `SDKControlRequest` and the new
   `SDKControlCancelRequest`, because the worker sends permission and question cards and retracts them.
5. `codeSessionApi.ts` / `bridge.ts`: `archiveCodeSession()` and `Bridge.archive()` (stop, then
   `POST /v1/code/sessions/{id}/archive`).
6. `bridge.ts`: a `BridgeOptions.initializeResponse` hook merges host fields (such as `models`) into
   the auto-acknowledged `initialize` reply.
7. `transport.ts` / `bridge.ts`: `stop()` first flushes queued writes (bounded to 2 s) through
   `CCRTransport.flush()`. Upstream dropped them on close, which lost a final message sent just
   before stopping.
