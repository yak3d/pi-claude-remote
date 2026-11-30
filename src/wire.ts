// SPDX-License-Identifier: GPL-3.0-only
// Pure translation from pi's transcript shapes to Remote Control wire messages (no I/O).
import type {
	AssistantMessage,
	AssistantMessageEvent,
	ImageContent,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "@earendil-works/pi-ai";
import type {
	ContentBlock,
	ImageSource,
	SDKAssistantMessage,
	SDKPartialAssistantMessage,
	SDKUserMessage,
	TextBlock,
} from "../vendor/claude-remote-lib/index.js";

/** Large tool output is clipped so a single event stays well inside the server's request limits. */
export const MAX_TEXT_CHARS = 40_000;
export const MAX_IMAGE_BASE64_CHARS = 1_500_000;

const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/** Any pi transcript message; roles this module does not know are ignored. */
export type PiMessage = { role: string; [key: string]: unknown };

export function newMessageId(): string {
	return `msg_${crypto.randomUUID().replace(/-/g, "")}`;
}

export function clip(text: string, max = MAX_TEXT_CHARS): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}\n… [${text.length - max} more characters not shown remotely]`;
}

function imageBlock(img: ImageContent): ContentBlock {
	if (!IMAGE_TYPES.has(img.mimeType) || img.data.length > MAX_IMAGE_BASE64_CHARS) {
		return { type: "text", text: `[image ${img.mimeType} not shown remotely]` };
	}
	return { type: "image", source: { type: "base64", media_type: img.mimeType as ImageSource["media_type"], data: img.data } };
}

function textOrImage(block: TextContent | ImageContent): ContentBlock {
	return block.type === "text" ? { type: "text", text: clip(block.text) } : imageBlock(block);
}

export function mapStopReason(reason: AssistantMessage["stopReason"]): string | null {
	switch (reason) {
		case "toolUse":
			return "tool_use";
		case "length":
			return "max_tokens";
		case "pending":
			return null;
		default:
			return "end_turn";
	}
}

export function assistantContent(msg: AssistantMessage): ContentBlock[] {
	const out: ContentBlock[] = [];
	for (const block of msg.content) {
		if (block.type === "text") {
			if (block.text) out.push({ type: "text", text: clip(block.text) });
		} else if (block.type === "thinking") {
			if (block.thinking && !block.redacted) out.push({ type: "thinking", thinking: clip(block.thinking) });
		} else if (block.type === "toolCall") {
			out.push({ type: "tool_use", id: block.id, name: block.name, input: block.arguments ?? {} });
		}
	}
	if (msg.stopReason === "error" && msg.errorMessage) {
		out.push({ type: "text", text: `⚠️ ${msg.errorMessage}` });
	}
	return out;
}

export function assistantToWire(msg: AssistantMessage, id = newMessageId()): SDKAssistantMessage {
	return {
		type: "assistant",
		message: {
			id,
			role: "assistant",
			content: assistantContent(msg),
			model: msg.model,
			stop_reason: mapStopReason(msg.stopReason),
		},
	};
}

export function userText(content: UserMessage["content"]): string {
	return typeof content === "string" ? content : content.filter(b => b.type === "text").map(b => (b as TextContent).text).join("\n");
}

export function userToWire(msg: UserMessage): SDKUserMessage {
	const content = typeof msg.content === "string" ? clip(msg.content) : msg.content.map(textOrImage);
	return { type: "user", message: { role: "user", content } };
}

export function toolResultToWire(msg: ToolResultMessage): SDKUserMessage {
	const parts = msg.content.map(textOrImage);
	const content = parts.length === 1 && parts[0]!.type === "text" ? (parts[0] as TextBlock).text : (parts as (TextBlock | Extract<ContentBlock, { type: "image" }>)[]);
	return {
		type: "user",
		message: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: msg.toolCallId, content, is_error: msg.isError }],
		},
	};
}

export function assistantText(text: string, model = "pi"): SDKAssistantMessage {
	return {
		type: "assistant",
		message: { id: newMessageId(), role: "assistant", content: [{ type: "text", text }], model, stop_reason: "end_turn" },
	};
}

/** Translate one completed transcript message (history replay or `message_end`). */
export function messageToWire(msg: PiMessage): (SDKAssistantMessage | SDKUserMessage)[] {
	switch (msg.role) {
		case "user":
			return [userToWire(msg as unknown as UserMessage)];
		case "assistant":
			return [assistantToWire(msg as unknown as AssistantMessage)];
		case "toolResult":
			return [toolResultToWire(msg as unknown as ToolResultMessage)];
		case "bashExecution": {
			const m = msg as { command?: string; output?: string; exitCode?: number };
			const exit = m.exitCode === undefined || m.exitCode === 0 ? "" : ` (exit ${m.exitCode})`;
			return [{ type: "user", message: { role: "user", content: clip(`$ ${m.command ?? ""}${exit}\n${m.output ?? ""}`) } }];
		}
		case "compactionSummary":
		case "branchSummary":
			return [assistantText(`_Earlier conversation, summarized:_\n\n${clip(String(msg.summary ?? ""))}`)];
		default:
			return [];
	}
}

/**
 * Turns one streaming pi assistant message into Anthropic-style stream frames. `start` opens the
 * stream; `finish` closes it and returns the completed message under the SAME id, so the app replaces
 * the streamed preview instead of showing it twice.
 */
export class StreamTranslator {
	readonly id = newMessageId();
	private open = new Set<number>();

	constructor(private readonly model: string) {}

	start(): SDKPartialAssistantMessage {
		return frame({
			type: "message_start",
			message: {
				id: this.id,
				type: "message",
				role: "assistant",
				content: [],
				model: this.model,
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 0, output_tokens: 0 },
			},
		});
	}

	update(ev: AssistantMessageEvent): SDKPartialAssistantMessage[] {
		switch (ev.type) {
			case "text_start":
				this.open.add(ev.contentIndex);
				return [frame({ type: "content_block_start", index: ev.contentIndex, content_block: { type: "text", text: "" } })];
			case "text_delta":
				return [frame({ type: "content_block_delta", index: ev.contentIndex, delta: { type: "text_delta", text: ev.delta } })];
			case "thinking_start":
				this.open.add(ev.contentIndex);
				return [frame({ type: "content_block_start", index: ev.contentIndex, content_block: { type: "thinking", thinking: "" } })];
			case "thinking_delta":
				return [frame({ type: "content_block_delta", index: ev.contentIndex, delta: { type: "thinking_delta", thinking: ev.delta } })];
			case "toolcall_start": {
				this.open.add(ev.contentIndex);
				const call = ev.partial.content[ev.contentIndex];
				const id = call?.type === "toolCall" && call.id ? call.id : `toolu_pending_${ev.contentIndex}`;
				const name = call?.type === "toolCall" && call.name ? call.name : "tool";
				return [frame({ type: "content_block_start", index: ev.contentIndex, content_block: { type: "tool_use", id, name, input: {} } })];
			}
			case "toolcall_delta":
				return [frame({ type: "content_block_delta", index: ev.contentIndex, delta: { type: "input_json_delta", partial_json: ev.delta } })];
			case "text_end":
			case "thinking_end":
			case "toolcall_end":
				this.open.delete(ev.contentIndex);
				return [frame({ type: "content_block_stop", index: ev.contentIndex })];
			default:
				return [];
		}
	}

	finish(msg: AssistantMessage): (SDKPartialAssistantMessage | SDKAssistantMessage)[] {
		const closing = [...this.open].map(index => frame({ type: "content_block_stop", index }));
		this.open.clear();
		return [
			...closing,
			frame({ type: "message_delta", delta: { stop_reason: mapStopReason(msg.stopReason), stop_sequence: null }, usage: { output_tokens: 0 } }),
			frame({ type: "message_stop" }),
			assistantToWire(msg, this.id),
		];
	}
}

function frame(event: SDKPartialAssistantMessage["event"]): SDKPartialAssistantMessage {
	return { type: "stream_event", event };
}
