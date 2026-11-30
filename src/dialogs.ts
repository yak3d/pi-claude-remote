// SPDX-License-Identifier: GPL-3.0-only
// Dialog broker: while Remote Control is on, every pi dialog is raced between the terminal and the
// app (architecture → Dialogs). Relies on pi internals: ctx.ui is one shared object with writable
// dialog methods, verified on pi 1.5.2.
import type { ExtensionUIContext, ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";
import type { OutboundMessage, SDKControlResponse } from "../vendor/claude-remote-lib/index.js";
import { assistantText } from "./wire.js";

type DialogMethods = Pick<ExtensionUIContext, "select" | "confirm" | "input" | "editor">;

export interface DialogRemote {
	send(msg: OutboundMessage): void;
	reportState(state: "requires_action"): void;
	/** Return to running/idle once no dialog is open. */
	restoreState(): void;
}

/** Remote side of one open dialog. `promise` never rejects; it may never resolve. */
type RemotePrompt = { promise: Promise<unknown>; cancel: (terminalValue: unknown) => void };

const ASK_MIN_OPTIONS = 2;
const ASK_MAX_OPTIONS = 4;

export class DialogBroker {
	private ui: (ExtensionUIContext & Record<string, unknown>) | null = null;
	private originals: DialogMethods | null = null;
	private readonly executing = new Map<string, { toolName: string; args: unknown }>();
	private readonly pendingControl = new Map<string, (resp: SDKControlResponse) => void>();
	private pendingReply: { kind: "select" | "input" | "editor"; options?: string[]; resolve: (v: unknown) => void } | null = null;
	private open = 0;

	constructor(
		private readonly remote: DialogRemote,
		private readonly injectEscape: () => void = () => process.stdin.emit("data", Buffer.from("\x1b")),
	) {}

	get installed(): boolean {
		return this.ui !== null;
	}

	/** A mirrored dialog is waiting for an answer. */
	get busy(): boolean {
		return this.open > 0;
	}

	/** Unwrapped dialogs, for Remote Control's own menus (which must not be mirrored). */
	get local(): DialogMethods | null {
		return this.originals;
	}

	install(ui: ExtensionUIContext): void {
		if (this.ui === ui) return;
		this.uninstall();
		const target = ui as ExtensionUIContext & Record<string, unknown>;
		const o: DialogMethods = { select: ui.select, confirm: ui.confirm, input: ui.input, editor: ui.editor };
		this.ui = target;
		this.originals = o;
		target.select = (title: string, options: string[], opts?: ExtensionUIDialogOptions) =>
			this.race("select", s => o.select(title, options, withSignal(opts, s)), () => this.remoteSelect(title, options)) as Promise<string | undefined>;
		target.confirm = (title: string, message: string, opts?: ExtensionUIDialogOptions) =>
			this.race("confirm", s => o.confirm(title, message, withSignal(opts, s)), () => this.remoteConfirm(title, message)) as Promise<boolean>;
		target.input = (title: string, placeholder?: string, opts?: ExtensionUIDialogOptions) =>
			this.race("input", s => o.input(title, placeholder, withSignal(opts, s)), () =>
				this.remoteReply("input", `**pi asks:** ${title}${placeholder ? `\n\n_${placeholder}_` : ""}\n\nYour next reply is the answer.`),
			) as Promise<string | undefined>;
		target.editor = (title: string, prefill?: string) =>
			this.race("editor", () => o.editor(title, prefill), () =>
				this.remoteReply("editor", `**pi asks:** ${title}${prefill ? `\n\nCurrent text:\n\`\`\`\n${prefill}\n\`\`\`` : ""}\n\nYour next reply is the new text.`),
			) as Promise<string | undefined>;
	}

	/** Restore pi's dialogs. Dialogs still open keep racing, but only the terminal can answer them. */
	uninstall(): void {
		if (this.ui && this.originals) Object.assign(this.ui, this.originals);
		this.ui = null;
		this.originals = null;
		this.pendingControl.clear();
		this.pendingReply = null;
	}

	noteToolStart(toolCallId: string, toolName: string, args: unknown): void {
		this.executing.set(toolCallId, { toolName, args });
	}

	noteToolEnd(toolCallId: string): void {
		this.executing.delete(toolCallId);
	}

	/** An app message answers a pending select/input/editor; returns false when none is pending. */
	consumeReply(text: string): boolean {
		const p = this.pendingReply;
		if (!p) return false;
		this.pendingReply = null;
		if (p.kind === "select" && p.options) {
			const pick = matchOption(text, p.options);
			if (pick === undefined) {
				this.pendingReply = p;
				this.remote.send(assistantText(`"${text}" isn't one of the choices. Reply with a number from 1 to ${p.options.length}.`));
				return true;
			}
			p.resolve(pick);
		} else {
			p.resolve(text);
		}
		return true;
	}

	onControlResponse(resp: SDKControlResponse): void {
		const id = resp.response.request_id;
		const resolve = this.pendingControl.get(id);
		if (!resolve) return;
		this.pendingControl.delete(id);
		resolve(resp);
	}

	private async race(kind: string, showLocal: (signal: AbortSignal) => Promise<unknown>, openRemote: () => RemotePrompt): Promise<unknown> {
		if (!this.ui) return showLocal(new AbortController().signal);
		const ac = new AbortController();
		let localSettled = false;
		const local = showLocal(ac.signal).then(v => {
			localSettled = true;
			return { from: "terminal" as const, v };
		});
		let remote: RemotePrompt;
		try {
			remote = openRemote();
		} catch {
			return (await local).v;
		}
		this.open++;
		this.remote.reportState("requires_action");
		try {
			const winner = await Promise.race([local, remote.promise.then(v => ({ from: "app" as const, v }))]);
			if (winner.from === "app") {
				ac.abort();
				// editor() takes no AbortSignal; Escape closes it, but only while it is still open,
				// because a stray Escape would abort pi's running agent instead.
				if (kind === "editor" && !localSettled) this.injectEscape();
			} else {
				remote.cancel(winner.v);
			}
			return winner.v;
		} finally {
			if (--this.open === 0) this.remote.restoreState();
		}
	}

	private controlPrompt(request: Record<string, unknown>, parse: (resp: SDKControlResponse) => unknown): RemotePrompt {
		const requestId = crypto.randomUUID();
		const promise = new Promise<unknown>(resolve => this.pendingControl.set(requestId, resp => resolve(parse(resp))));
		this.remote.send({ type: "control_request", request_id: requestId, request: request as never });
		return {
			promise,
			cancel: () => {
				this.pendingControl.delete(requestId);
				this.remote.send({ type: "control_cancel_request", request_id: requestId });
			},
		};
	}

	private remoteConfirm(title: string, message: string): RemotePrompt {
		const tied = this.executing.size === 1 ? [...this.executing][0]! : null;
		const request = tied
			? { subtype: "can_use_tool", tool_name: tied[1].toolName, input: tied[1].args ?? {}, tool_use_id: tied[0], description: `${title}: ${message}` }
			: { subtype: "can_use_tool", tool_name: title, input: { message }, tool_use_id: `toolu_${crypto.randomUUID().replace(/-/g, "")}`, description: message };
		return this.controlPrompt(request, resp => successPayload(resp)?.behavior === "allow");
	}

	private remoteSelect(title: string, options: string[]): RemotePrompt {
		const distinct = new Set(options).size === options.length;
		if (!distinct || options.length < ASK_MIN_OPTIONS || options.length > ASK_MAX_OPTIONS) {
			const list = options.map((o, i) => `${i + 1}. ${o}`).join("\n");
			return this.remoteReply("select", `**pi asks:** ${title}\n\n${list}\n\nReply with a number or the option text.`, options);
		}
		const questions = [{ question: title, header: "pi", multiSelect: false, options: options.map(label => ({ label, description: "" })) }];
		const toolUseId = `toolu_${crypto.randomUUID().replace(/-/g, "")}`;
		return this.controlPrompt({ subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions }, tool_use_id: toolUseId }, resp => {
			const payload = successPayload(resp);
			if (payload?.behavior !== "allow") return undefined;
			const answers = (payload.updatedInput as { answers?: Record<string, unknown> } | undefined)?.answers;
			const answer = answers?.[title] ?? (answers ? Object.values(answers)[0] : undefined);
			return typeof answer === "string" ? matchOption(answer, options) : undefined;
		});
	}

	private remoteReply(kind: "select" | "input" | "editor", text: string, options?: string[]): RemotePrompt {
		let mine: ((v: unknown) => void) | null = null;
		const promise = new Promise<unknown>(resolve => {
			mine = resolve;
			this.pendingReply = { kind, options, resolve };
		});
		this.remote.send(assistantText(text));
		return {
			promise,
			cancel: v => {
				if (this.pendingReply?.resolve === mine) this.pendingReply = null;
				const shown = typeof v === "string" ? `"${v}"` : v === undefined ? "dismissed" : String(v);
				this.remote.send(assistantText(`_Answered in the terminal: ${shown}._`));
			},
		};
	}
}

function withSignal(opts: ExtensionUIDialogOptions | undefined, signal: AbortSignal): ExtensionUIDialogOptions {
	return { ...opts, signal: opts?.signal ? AbortSignal.any([opts.signal, signal]) : signal };
}

function successPayload(resp: SDKControlResponse): Record<string, unknown> | undefined {
	return resp.response.subtype === "success" ? resp.response.response : undefined;
}

export function matchOption(text: string, options: string[]): string | undefined {
	const t = text.trim();
	const n = Number(t);
	if (Number.isInteger(n) && n >= 1 && n <= options.length) return options[n - 1];
	return options.find(o => o === t) ?? options.find(o => o.toLowerCase() === t.toLowerCase());
}
