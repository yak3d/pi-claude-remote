// SPDX-License-Identifier: GPL-3.0-only
import { describe, expect, it } from "vitest";
import type { OutboundMessage } from "../vendor/claude-remote-lib/index.js";
import { OutboundMirror, type RunState } from "../src/outbound.js";

function setup(now = () => 0) {
	const sent: OutboundMessage[] = [];
	const states: RunState[] = [];
	const mirror = new OutboundMirror({ send: m => sent.push(m), reportState: s => states.push(s) }, now);
	return { sent, states, mirror };
}

const user = (content: string) => ({ role: "user", content, timestamp: 0 });

describe("OutboundMirror", () => {
	it("replays history, including compaction summaries, then a result", () => {
		const { sent, mirror } = setup();
		mirror.replay([
			{ type: "compaction", summary: "earlier" },
			{ type: "message", message: user("hi") },
			{ type: "model_change" },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "hello" }], model: "m", stopReason: "stop" } },
		]);
		expect(sent.map(m => m.type)).toEqual(["assistant", "user", "assistant", "result"]);
	});

	it("sends nothing for an empty session", () => {
		const { sent, mirror } = setup();
		mirror.replay([]);
		expect(sent).toEqual([]);
	});

	it("does not mirror an app prompt back, but mirrors terminal prompts", () => {
		const { sent, mirror } = setup();
		mirror.expectEcho("from the app");
		mirror.onMessageEnd(user("from the app"));
		mirror.onMessageEnd(user("typed in the terminal"));
		mirror.onMessageEnd(user("from the app"));
		expect(sent).toHaveLength(2);
	});

	it("forgets expected echoes after the TTL", () => {
		let t = 0;
		const { sent, mirror } = setup(() => t);
		mirror.expectEcho("late");
		t = 11 * 60_000;
		mirror.onMessageEnd(user("late"));
		expect(sent).toHaveLength(1);
	});

	it("streams an assistant message and reports run state", () => {
		const { sent, states, mirror } = setup();
		const msg = { role: "assistant", content: [], model: "m", stopReason: "stop" };
		mirror.onAgentStart();
		mirror.onMessageStart(msg);
		mirror.onMessageUpdate(msg, { type: "text_start", contentIndex: 0, partial: msg as never });
		mirror.onMessageEnd({ ...msg, content: [{ type: "text", text: "ok" }] });
		mirror.onAgentSettled();
		expect(sent.map(m => (m.type === "stream_event" ? m.event.type : m.type))).toEqual([
			"message_start",
			"content_block_start",
			"content_block_stop",
			"message_delta",
			"message_stop",
			"assistant",
			"result",
		]);
		expect(states).toEqual(["running", "idle"]);
	});

	it("restores the right state after a dialog", () => {
		const { states, mirror } = setup();
		mirror.restoreState();
		mirror.onAgentStart();
		mirror.restoreState();
		expect(states).toEqual(["idle", "running", "running"]);
	});
});
