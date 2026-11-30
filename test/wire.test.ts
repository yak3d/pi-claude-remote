// SPDX-License-Identifier: GPL-3.0-only
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { clip, MAX_TEXT_CHARS, messageToWire, StreamTranslator } from "../src/wire.js";

const assistant = (content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage =>
	({ role: "assistant", content, model: "claude-sonnet-5-5", stopReason, api: "x", provider: "claude-sdk", usage: {} as never, timestamp: 0 }) as AssistantMessage;

describe("messageToWire", () => {
	it("maps assistant text, thinking and tool calls; drops redacted thinking", () => {
		const [m] = messageToWire(
			assistant(
				[
					{ type: "thinking", thinking: "plan" },
					{ type: "thinking", thinking: "", redacted: true },
					{ type: "text", text: "Listing" },
					{ type: "toolCall", id: "toolu_1", name: "bash", arguments: { command: "ls" } },
				],
				"toolUse",
			) as never,
		);
		expect(m).toMatchObject({
			type: "assistant",
			message: {
				stop_reason: "tool_use",
				content: [
					{ type: "thinking", thinking: "plan" },
					{ type: "text", text: "Listing" },
					{ type: "tool_use", id: "toolu_1", name: "bash", input: { command: "ls" } },
				],
			},
		});
	});

	it("maps a tool result to a user tool_result keyed by the pi toolCallId", () => {
		const [m] = messageToWire({ role: "toolResult", toolCallId: "toolu_1", toolName: "bash", content: [{ type: "text", text: "a.txt" }], isError: false, timestamp: 0 });
		expect(m).toEqual({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "a.txt", is_error: false }] } });
	});

	it("maps user images and skips unsupported image types", () => {
		const [m] = messageToWire({
			role: "user",
			timestamp: 0,
			content: [
				{ type: "text", text: "look" },
				{ type: "image", data: "AAAA", mimeType: "image/png" },
				{ type: "image", data: "AAAA", mimeType: "image/tiff" },
			],
		});
		expect((m as { message: { content: unknown[] } }).message.content).toEqual([
			{ type: "text", text: "look" },
			{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
			{ type: "text", text: "[image image/tiff not shown remotely]" },
		]);
	});

	it("ignores unknown roles and renders summaries", () => {
		expect(messageToWire({ role: "custom", content: "x" })).toEqual([]);
		expect(messageToWire({ role: "compactionSummary", summary: "S" })[0]).toMatchObject({ type: "assistant" });
	});

	it("surfaces an assistant error message", () => {
		const [m] = messageToWire({ ...assistant([], "error"), errorMessage: "rate limited" } as never);
		expect((m as { message: { content: unknown[] } }).message.content).toEqual([{ type: "text", text: "⚠️ rate limited" }]);
	});
});

describe("clip", () => {
	it("keeps short text and clips long text with a note", () => {
		expect(clip("abc")).toBe("abc");
		const long = clip("x".repeat(MAX_TEXT_CHARS + 10));
		expect(long.startsWith("x".repeat(MAX_TEXT_CHARS))).toBe(true);
		expect(long).toContain("10 more characters");
	});
});

describe("StreamTranslator", () => {
	it("streams incremental deltas and finishes with the same message id", () => {
		const s = new StreamTranslator("m");
		const partial = assistant([]);
		const start = s.start();
		const frames = [
			...s.update({ type: "text_start", contentIndex: 0, partial }),
			...s.update({ type: "text_delta", contentIndex: 0, delta: "Hel", partial }),
			...s.update({ type: "text_delta", contentIndex: 0, delta: "lo", partial }),
			...s.update({ type: "text_end", contentIndex: 0, content: "Hello", partial }),
		];
		expect(start.event).toMatchObject({ message: { id: s.id } });
		expect(frames.map(f => f.event.type)).toEqual(["content_block_start", "content_block_delta", "content_block_delta", "content_block_stop"]);
		expect(frames[2]!.event).toMatchObject({ delta: { type: "text_delta", text: "lo" } });
		const end = s.finish(assistant([{ type: "text", text: "Hello" }]));
		expect(end.map(f => (f.type === "stream_event" ? f.event.type : f.type))).toEqual(["message_delta", "message_stop", "assistant"]);
		expect((end[2] as { message: { id: string } }).message.id).toBe(s.id);
	});

	it("closes blocks left open by an aborted stream", () => {
		const s = new StreamTranslator("m");
		const partial = assistant([{ type: "toolCall", id: "toolu_9", name: "bash", arguments: {} }]);
		const [startFrame] = s.update({ type: "toolcall_start", contentIndex: 0, partial });
		expect(startFrame!.event).toMatchObject({ content_block: { type: "tool_use", id: "toolu_9", name: "bash" } });
		const end = s.finish(assistant([], "aborted"));
		expect(end[0]).toMatchObject({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
	});
});
