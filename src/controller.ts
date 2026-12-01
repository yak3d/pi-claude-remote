// SPDX-License-Identifier: GPL-3.0-only
// Controller: the off → connecting → on state machine and the one Remote Control session.
import { appendFileSync } from "node:fs";
import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import qrcode from "qrcode-terminal";
import { Bridge, type OutboundMessage, type SDKControlResponse, type SDKUserMessage } from "../vendor/claude-remote-lib/index.js";
import { readClaudeCodeToken } from "./auth.js";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { DialogBroker } from "./dialogs.js";
import { type AskArgs, type AskResult, answerEnvelope, HostQuestions } from "./hostQuestions.js";
import { InboundRouter, type ModelRef, resolveModel } from "./inbound.js";
import { OutboundMirror, type ReplayEntry, type RunState } from "./outbound.js";
import { isSettledSince, ThinkRailHost, ThinkRailTimeout } from "./thinkrail.js";

export type RcState = "off" | "connecting" | "on";

const STATUS_KEY = "rc";
const WIDGET_KEY = "rc-link";
const ARCHIVE_TIMEOUT_MS = 4_000;
/** An app turn that started no model run (a command, a dialog reply) closes after pi is idle this long. */
const TURN_IDLE_TICK_MS = 300;
const TURN_IDLE_TICKS = 2;
/** Fallback answer delivery waits this long for the stopped run to wind down. */
const ABORT_SETTLE_MS = 10_000;

/** `PI_REMOTE_CLAUDE_DEBUG=<file>`: lifecycle and wire message types only, never content or tokens. */
function debug(event: string, data?: unknown): void {
	const file = process.env.PI_REMOTE_CLAUDE_DEBUG;
	if (!file) return;
	try {
		appendFileSync(file, `${JSON.stringify({ t: new Date().toISOString(), event, data })}\n`);
	} catch {
		// diagnostics must never affect pi
	}
}

function describe(msg: OutboundMessage): string {
	if (msg.type === "stream_event") return `stream_event:${msg.event.type}`;
	if (msg.type === "control_request") return `control_request:${String(msg.request.subtype)}`;
	return msg.type;
}

export class RemoteControl {
	state: RcState = "off";
	private bridge: Bridge | null = null;
	private ctx: ExtensionContext | null = null;
	private url: string | null = null;
	/** Watches an app turn that may not start a model run (see closeAppTurnWhenIdle). */
	private turnWatch: ReturnType<typeof setInterval> | null = null;
	/** Counts model runs, so an app turn knows whether one started since its message arrived. */
	private runsStarted = 0;
	/** ThinkRail's RPC when pi runs inside ThinkRail (architecture → ThinkRail host), else null. */
	private host: ThinkRailHost | null = null;
	private readonly mirror: OutboundMirror;
	private readonly dialogs: DialogBroker;
	private readonly questions: HostQuestions;
	private readonly inbound: InboundRouter;

	constructor(private readonly pi: ExtensionAPI) {
		const sink = {
			send: (msg: OutboundMessage) => this.send(msg),
			reportState: (state: RunState) => this.reportState(state),
		};
		this.mirror = new OutboundMirror(sink);
		this.dialogs = new DialogBroker({ ...sink, restoreState: () => this.mirror.restoreState() });
		this.questions = new HostQuestions({ ...sink, restoreState: () => this.mirror.restoreState() }, (id, result, args) =>
			void this.deliverAnswer(id, result, args),
		);
		this.inbound = new InboundRouter({
			isIdle: () => this.ctx?.isIdle() ?? true,
			sendUserMessage: (content, options) => this.sendToPi(content, options),
			consumeReply: text => this.dialogs.consumeReply(text),
			expectEcho: text => this.mirror.expectEcho(text),
			notice: text => this.mirror.notice(text),
		});
	}

	get on(): boolean {
		return this.state === "on";
	}

	/** Event handlers keep the freshest context (its `ui` is live; `abort`/`isIdle` follow the session). */
	track(ctx: ExtensionContext): void {
		this.ctx = ctx;
		if (this.on) this.dialogs.install(ctx.ui);
	}

	get mirrorPart(): OutboundMirror {
		return this.mirror;
	}

	get dialogPart(): DialogBroker {
		return this.dialogs;
	}

	get questionPart(): HostQuestions {
		return this.questions;
	}

	async connect(ctx: ExtensionContext, name: string): Promise<void> {
		if (this.state !== "off") return;
		this.state = "connecting";
		this.ctx = ctx;
		ctx.ui.setStatus(STATUS_KEY, "RC …");
		const title = name || this.pi.getSessionName() || `pi · ${basename(ctx.cwd)}`;
		const bridge = new Bridge({
			getAccessToken: () => readClaudeCodeToken(),
			title,
			log: line => debug("lib", line),
			initializeResponse: () => ({ models: this.appModels() }),
			handlers: {
				onInboundMessage: (msg: SDKUserMessage) => this.guard(() => (debug("in:user"), this.onAppMessage(msg))),
				onPermissionResponse: (resp: SDKControlResponse) =>
					this.guard(() => {
						debug("in:control_response", resp.response.subtype);
						if (!this.questions.onControlResponse(resp)) this.dialogs.onControlResponse(resp);
					}),
				onInterrupt: () => this.guard(() => (debug("in:interrupt"), this.interrupt())),
				onSetModel: (model: string) => this.guard(() => (debug("in:set_model", model), void this.switchModel(model))),
				onDisconnect: (reason: string) => void this.disconnect(`Remote Control connection lost (${reason}).`),
			},
		});
		this.bridge = bridge;
		try {
			await bridge.start();
		} catch (err) {
			debug("start_failed", message(err));
			this.bridge = null;
			this.state = "off";
			ctx.ui.setStatus(STATUS_KEY, undefined);
			ctx.ui.notify(`Remote Control failed to start: ${message(err)}`, "error");
			if (bridge.id) void withTimeout(bridge.archive(), ARCHIVE_TIMEOUT_MS).catch(() => {});
			return;
		}
		if (this.bridge !== bridge) return; // disconnected while connecting
		const host = await ThinkRailHost.connect(ctx.sessionManager.getSessionId()).catch(() => null);
		if (this.bridge !== bridge) return void host?.close();
		this.host = host;
		if (host) {
			host.onClose = () => void (this.host === host && ((this.host = null), debug("host_lost")));
			// Settling this chat's workspace in ThinkRail ends Remote Control (architecture → ThinkRail host).
			const since = Date.now();
			host.onWorkspaceUpdated = ws => {
				if (this.host !== host || !isSettledSince(ws, ctx.cwd, since)) return;
				this.mirror.notice("Remote Control ended: this workspace was settled in ThinkRail.");
				void this.disconnect("Remote Control off: this workspace was settled.");
			};
		}
		this.state = "on";
		this.url = `https://claude.ai/code/${(bridge.id ?? "").replace(/^cse_/, "session_")}`;
		debug("on", { session: bridge.id, title, host: host ? "thinkrail" : "pi" });
		this.announce();
		this.mirror.replay(ctx.sessionManager.buildContextEntries() as unknown as ReplayEntry[]);
		if (!ctx.isIdle()) this.mirror.onAgentStart();
		this.dialogs.install(ctx.ui);
		ctx.ui.setStatus(STATUS_KEY, "RC ●");
		this.showLink(ctx);
		ctx.ui.notify(`Remote Control on: ${this.url}`, "info");
	}

	/** Turn Remote Control off. A `warning` is shown to the user (used for failures). */
	async disconnect(warning?: string): Promise<void> {
		if (this.state === "off") return;
		const bridge = this.bridge;
		this.stopTurnWatch();
		debug("off", { session: bridge?.id, warning });
		this.state = "off";
		this.bridge = null;
		this.url = null;
		this.dialogs.uninstall();
		this.questions.clear();
		this.host?.close();
		this.host = null;
		const ui = this.ctx?.ui;
		try {
			ui?.setStatus(STATUS_KEY, undefined);
			ui?.setWidget(WIDGET_KEY, undefined);
			if (warning) ui?.notify(warning, "warning");
		} catch {
			// The UI can already be gone during shutdown.
		}
		if (bridge) {
			await withTimeout(bridge.archive(), ARCHIVE_TIMEOUT_MS).then(
				() => debug("archived", bridge.id),
				err => debug("archive_failed", message(err)),
			);
		}
	}

	/** `/rc` while on: Remote Control's own menu uses the unwrapped dialogs so it is not mirrored. */
	async menu(ctx: ExtensionContext): Promise<void> {
		if (this.state === "connecting") {
			ctx.ui.notify("Remote Control is connecting…", "info");
			return;
		}
		const select = this.dialogs.local?.select ?? ctx.ui.select;
		const choice = await select("Remote Control is on", ["Show link", "Disconnect", "Cancel"]);
		if (choice === "Show link") this.showLink(ctx);
		else if (choice === "Disconnect") {
			await this.disconnect();
			ctx.ui.notify("Remote Control off.", "info");
		}
	}

	private onAppMessage(msg: SDKUserMessage): void {
		this.ctx?.ui.setWidget(WIDGET_KEY, undefined);
		const idle = this.ctx?.isIdle() ?? true;
		const runsBefore = this.runsStarted;
		const sent = this.inbound.onUserMessage(msg);
		// A run that started meanwhile closes the turn itself (its settle sends the `result`).
		if (idle) void Promise.resolve(sent).finally(() => this.runsStarted === runsBefore && this.closeAppTurnWhenIdle());
	}

	/**
	 * App input enters through ThinkRail's composer path when hosted, else as a pi user message. A
	 * host timeout is NOT a failure: ThinkRail may have delivered the prompt, so it is never resent.
	 */
	private async sendToPi(content: string | (TextContent | ImageContent)[], options: { deliverAs?: "steer"; expandPromptTemplates: true }): Promise<void> {
		const host = this.host;
		if (host?.alive) {
			const text = typeof content === "string" ? content : content.flatMap(b => (b.type === "text" ? [b.text] : [])).join("\n");
			const images = typeof content === "string" ? [] : content.filter((b): b is ImageContent => b.type === "image");
			try {
				await host.prompt(text, images);
				return;
			} catch (err) {
				debug("host_prompt_failed", message(err));
				if (err instanceof ThinkRailTimeout) return;
			}
		}
		// Decide steer vs new turn now: pi's state may have changed while the host was tried.
		const busy = !(this.ctx?.isIdle() ?? true);
		this.pi.sendUserMessage(content, { expandPromptTemplates: options.expandPromptTemplates, ...(busy ? { deliverAs: "steer" as const } : {}) });
	}

	private interrupt(): void {
		const host = this.host;
		if (host?.alive) void host.abort().catch(() => this.ctx?.abort());
		else this.ctx?.abort();
	}

	/**
	 * An app answer to a host question card. Inside ThinkRail it answers the card natively; otherwise
	 * the waiting call can't be answered from here, so the run is stopped and the answers become the
	 * next prompt, the way ThinkRail treats a chat reply.
	 */
	private async deliverAnswer(toolCallId: string, result: AskResult, args: AskArgs): Promise<void> {
		const host = this.host;
		if (host?.alive) {
			try {
				await host.respondToTool(toolCallId, result);
				debug("answered", "thinkrail");
				return;
			} catch (err) {
				debug("host_answer_failed", message(err));
				// The answer may have landed; stopping the run now could discard it.
				if (err instanceof ThinkRailTimeout) return;
			}
		}
		const ctx = this.ctx;
		if (!ctx) return;
		ctx.abort();
		const deadline = Date.now() + ABORT_SETTLE_MS;
		while (!ctx.isIdle() && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
		const text = answerEnvelope(args, result);
		this.mirror.expectEcho(text);
		this.pi.sendUserMessage(text, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		debug("answered", "fallback");
	}

	/**
	 * The app shows a turn as running until it gets a `result`. A model run sends one when it settles,
	 * but an app message that runs a command or answers a dialog may start no run at all, so close the
	 * turn once pi has stayed idle with no dialog open.
	 */
	private closeAppTurnWhenIdle(): void {
		this.stopTurnWatch();
		let idleTicks = 0;
		this.turnWatch = setInterval(() => {
			if (!this.on) return this.stopTurnWatch();
			idleTicks = (this.ctx?.isIdle() ?? true) && !this.dialogs.busy ? idleTicks + 1 : 0;
			if (idleTicks < TURN_IDLE_TICKS) return;
			this.stopTurnWatch();
			this.mirror.onAgentSettled();
		}, TURN_IDLE_TICK_MS);
	}

	/** A model run started: its own settle closes the app turn. */
	agentStarted(): void {
		this.runsStarted++;
		this.stopTurnWatch();
	}

	private stopTurnWatch(): void {
		if (this.turnWatch) clearInterval(this.turnWatch);
		this.turnWatch = null;
	}

	/**
	 * Tell the app pi's state, as Claude Code's `system/init` does, so the app's model picker shows
	 * pi's model instead of its own default. Sent on connect and whenever pi's model changes.
	 */
	announce(): void {
		const ctx = this.ctx;
		if (!ctx) return;
		this.send({
			type: "system",
			subtype: "init",
			cwd: ctx.cwd,
			model: ctx.model?.id ?? "pi",
			tools: this.pi.getActiveTools(),
			mcp_servers: [],
			permissionMode: "default",
			slash_commands: this.pi.getCommands().map(c => c.name),
		});
	}

	/**
	 * The app sends `set_model` while its selection differs from the model the session last reported
	 * (`announce`), so with pi's model announced every `set_model` is a real choice. A switch fires
	 * pi's `model_select`, which announces the new model and stops the re-sends.
	 */
	private async switchModel(requested: string): Promise<void> {
		const available = this.ctx?.modelRegistry.getAvailable() ?? [];
		const current = this.ctx?.model;
		const pick = resolveModel(requested, available, current);
		if (pick && current && pick.id === current.id && pick.provider === current.provider) return;
		const model = pick && available.find(m => m.id === pick.id && m.provider === pick.provider);
		if (!model) {
			this.mirror.notice(`⚠️ pi has no model matching "${requested}"; keeping ${this.ctx?.model?.id ?? "the current model"}.`);
			return;
		}
		const ok = await this.pi.setModel(model);
		this.mirror.notice(ok ? `Switched pi to ${model.provider}/${model.id}.` : `⚠️ pi could not switch to ${model.provider}/${model.id}.`);
	}

	/** pi's usable models from the current provider, in the shape Claude Code's picker uses. */
	private appModels(): { value: string; displayName: string; description: string }[] {
		const ctx = this.ctx;
		if (!ctx) return [];
		const current: ModelRef | undefined = ctx.model;
		const models = ctx.modelRegistry.getAvailable().filter(m => !current || m.provider === current.provider);
		return models.map(m => ({ value: m.id, displayName: m.name || m.id, description: `${m.provider}/${m.id}` }));
	}

	private showLink(ctx: ExtensionContext): void {
		if (!this.url) return;
		const url = this.url;
		let qr = "";
		qrcode.generate(url, { small: true }, s => (qr = s));
		const lines = ["Remote Control on. Open in the Claude app or claude.ai/code:", url, ...qr.trimEnd().split("\n")];
		// A component widget: pi caps string-array widgets at 10 lines, which cuts the QR code off.
		ctx.ui.setWidget(WIDGET_KEY, () => {
			const box = new Container();
			for (const line of lines) box.addChild(new Text(line, 1, 0));
			return box;
		});
	}

	private send(msg: OutboundMessage): void {
		const bridge = this.bridge;
		if (!bridge || this.state !== "on") return;
		debug("out", describe(msg));
		bridge.send(msg).catch(err => void this.disconnect(`Remote Control stopped: ${message(err)}`));
	}

	private reportState(state: RunState): void {
		if (!this.bridge || this.state !== "on") return;
		debug("state", state);
		void this.bridge.reportState(state).catch(() => {});
	}

	/** Containment: a failure inside Remote Control turns it off instead of reaching pi. */
	guard(fn: () => void): void {
		try {
			fn();
		} catch (err) {
			void this.disconnect(`Remote Control stopped: ${message(err)}`);
		}
	}
}

function message(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const t = setTimeout(() => reject(new Error("timeout")), ms);
		p.then(
			v => (clearTimeout(t), resolve(v)),
			e => (clearTimeout(t), reject(e)),
		);
	});
}
