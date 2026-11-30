// SPDX-License-Identifier: GPL-3.0-only
// Outbound mirror: pi's transcript and run state → the Remote Control session.
import type { AssistantMessage, AssistantMessageEvent, UserMessage } from "@earendil-works/pi-ai";
import type { OutboundMessage } from "../vendor/claude-remote-lib/index.js";
import { assistantText, messageToWire, type PiMessage, StreamTranslator, userText } from "./wire.js";

export type RunState = "idle" | "running" | "requires_action";

/** Where outbound traffic goes. Implementations must never throw. */
export interface RemoteSink {
	send(msg: OutboundMessage): void;
	reportState(state: RunState): void;
}

/** A replayable session entry (the subset of pi's SessionEntry this module reads). */
export type ReplayEntry = { type: string; message?: PiMessage; summary?: string };

/** App prompts are matched against pi's resulting user message for this long. */
const ECHO_TTL_MS = 10 * 60_000;

export class OutboundMirror {
	private stream: StreamTranslator | null = null;
	private echoes: { text: string; at: number }[] = [];
	private running = false;

	constructor(private readonly sink: RemoteSink, private readonly now: () => number = Date.now) {}

	/** Send the active branch as completed history, before any live traffic. */
	replay(entries: ReplayEntry[]): void {
		let any = false;
		for (const entry of entries) {
			if (entry.type === "message" && entry.message) {
				for (const msg of messageToWire(entry.message)) {
					this.sink.send(msg);
					any = true;
				}
			} else if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.summary) {
				this.sink.send(assistantText(`_Earlier conversation, summarized:_\n\n${entry.summary}`));
				any = true;
			}
		}
		if (any) this.sink.send(result());
	}

	/** An app prompt was handed to pi; pi's matching user message must not be mirrored back. */
	expectEcho(text: string): void {
		this.pruneEchoes();
		this.echoes.push({ text: text.trim(), at: this.now() });
	}

	private consumeEcho(text: string): boolean {
		this.pruneEchoes();
		const i = this.echoes.findIndex(e => e.text === text.trim());
		if (i < 0) return false;
		this.echoes.splice(i, 1);
		return true;
	}

	private pruneEchoes(): void {
		const cutoff = this.now() - ECHO_TTL_MS;
		this.echoes = this.echoes.filter(e => e.at >= cutoff);
	}

	onMessageStart(msg: PiMessage): void {
		if (msg.role !== "assistant") return;
		this.stream = new StreamTranslator(String((msg as unknown as AssistantMessage).model ?? "pi"));
		this.sink.send(this.stream.start());
	}

	onMessageUpdate(msg: PiMessage, ev: AssistantMessageEvent): void {
		if (msg.role !== "assistant" || !this.stream) return;
		for (const f of this.stream.update(ev)) this.sink.send(f);
	}

	onMessageEnd(msg: PiMessage): void {
		if (msg.role === "assistant" && this.stream) {
			for (const f of this.stream.finish(msg as unknown as AssistantMessage)) this.sink.send(f);
			this.stream = null;
			return;
		}
		if (msg.role === "user" && this.consumeEcho(userText((msg as unknown as UserMessage).content))) return;
		for (const m of messageToWire(msg)) this.sink.send(m);
	}

	onAgentStart(): void {
		this.running = true;
		this.sink.reportState("running");
	}

	onAgentSettled(): void {
		this.running = false;
		this.stream = null;
		this.sink.send(result());
		this.sink.reportState("idle");
	}

	/** Back to the run state after a mirrored dialog settles. */
	restoreState(): void {
		this.sink.reportState(this.running ? "running" : "idle");
	}

	notice(text: string): void {
		this.sink.send(assistantText(text));
	}
}

function result(): OutboundMessage {
	return { type: "result", subtype: "success", is_error: false, num_turns: 1, result: "" };
}
