// SPDX-License-Identifier: GPL-3.0-only
// Inbound router: app input → pi, as if typed in pi's terminal (architecture → Inbound).
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { SDKUserMessage } from "../vendor/claude-remote-lib/index.js";

export type InboundContent = { text: string; images: ImageContent[] };

export function inboundContent(msg: SDKUserMessage): InboundContent {
	const c = msg.message.content;
	if (typeof c === "string") return { text: c.trim(), images: [] };
	const texts: string[] = [];
	const images: ImageContent[] = [];
	for (const block of c) {
		if (block.type === "text") texts.push(block.text);
		else if (block.type === "image" && block.source?.type === "base64") images.push({ type: "image", data: block.source.data, mimeType: block.source.media_type });
	}
	return { text: texts.join("\n").trim(), images };
}

/** The minimal model shape needed to match the app's model picker against pi's models. */
export type ModelRef = { id: string; provider: string; name?: string };

const ALIASES = ["opus", "sonnet", "haiku", "fable"];

/**
 * Resolve the app's model choice (a full id like `claude-sonnet-5-5`, possibly with a `[1m]`-style
 * suffix, or an alias like `sonnet`) to a model pi can use. The current provider wins ties.
 */
export function resolveModel(requested: string, available: readonly ModelRef[], current?: ModelRef): ModelRef | undefined {
	const want = requested.trim().toLowerCase().replace(/\[.*\]$/, "");
	if (!want || want === "default") return undefined;
	const byProvider = (list: readonly ModelRef[]) => {
		const own = list.filter(m => m.provider === current?.provider);
		return own.length ? own : list;
	};
	const exact = byProvider(available.filter(m => m.id.toLowerCase() === want));
	if (exact.length) return exact[0];
	const alias = ALIASES.find(a => want === a || want.startsWith(`${a}-`) || want.startsWith(`claude-${a}`));
	if (!alias) return undefined;
	const family = byProvider(available.filter(m => m.id.toLowerCase().includes(alias)));
	return [...family].sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }))[0];
}

export interface InboundDeps {
	isIdle(): boolean;
	sendUserMessage(content: string | (TextContent | ImageContent)[], options: { deliverAs?: "steer"; expandPromptTemplates: true }): void | Promise<void>;
	/** A pending dialog consumes the reply first. */
	consumeReply(text: string): boolean;
	expectEcho(text: string): void;
	notice(text: string): void;
}

export class InboundRouter {
	constructor(private readonly deps: InboundDeps) {}

	/** Resolves once the message has been handed to pi (or rejected, which is reported to the app). */
	async onUserMessage(msg: SDKUserMessage): Promise<void> {
		const { text, images } = inboundContent(msg);
		if (!text && images.length === 0) return;
		if (images.length === 0 && this.deps.consumeReply(text)) return;
		const content: string | (TextContent | ImageContent)[] = images.length ? [{ type: "text", text }, ...images] : text;
		this.deps.expectEcho(text);
		try {
			await this.deps.sendUserMessage(content, this.deps.isIdle() ? { expandPromptTemplates: true } : { deliverAs: "steer", expandPromptTemplates: true });
		} catch (err) {
			this.deps.notice(`⚠️ pi rejected the message: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
}
