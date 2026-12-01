// SPDX-License-Identifier: GPL-3.0-only
// Entry: registers /rc and wires pi's lifecycle and transcript events to the controller.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RemoteControl } from "./controller.js";
import { ASK_TOOL, isAskArgs } from "./hostQuestions.js";
import type { PiMessage } from "./wire.js";

export default function piRemoteClaude(pi: ExtensionAPI): void {
	const rc = new RemoteControl(pi);

	/** Forward an event only while on; containment keeps any failure out of pi. */
	const when = (ctx: ExtensionContext, fn: () => void) => {
		if (!rc.on) return;
		rc.track(ctx);
		rc.guard(fn);
	};

	pi.registerCommand("rc", {
		description: "Remote Control: continue this session from claude.ai/code or the Claude app",
		handler: async (args, ctx) => {
			if (rc.state === "off") await rc.connect(ctx, args.trim());
			else await rc.menu(ctx);
		},
	});

	pi.on("message_start", (e, ctx) => when(ctx, () => rc.mirrorPart.onMessageStart(e.message as PiMessage)));
	pi.on("message_update", (e, ctx) => when(ctx, () => rc.mirrorPart.onMessageUpdate(e.message as PiMessage, e.assistantMessageEvent)));
	pi.on("message_end", (e, ctx) => when(ctx, () => rc.mirrorPart.onMessageEnd(e.message as PiMessage)));
	pi.on("agent_start", (_e, ctx) =>
		when(ctx, () => {
			rc.agentStarted();
			rc.mirrorPart.onAgentStart();
		}),
	);
	pi.on("agent_settled", (_e, ctx) => when(ctx, () => rc.mirrorPart.onAgentSettled()));
	pi.on("tool_execution_start", (e, ctx) =>
		when(ctx, () => {
			rc.dialogPart.noteToolStart(e.toolCallId, e.toolName, e.args);
			if (e.toolName === ASK_TOOL && isAskArgs(e.args)) rc.questionPart.open(e.toolCallId, e.args);
		}),
	);
	pi.on("tool_execution_end", (e, ctx) =>
		when(ctx, () => {
			rc.dialogPart.noteToolEnd(e.toolCallId);
			rc.questionPart.closed(e.toolCallId);
		}),
	);
	pi.on("ui_prompt_start", (e, ctx) =>
		when(ctx, () => {
			if (e.kind === "custom") rc.mirrorPart.notice(`pi is waiting for you at the terminal${e.title ? `: ${e.title}` : ""}.`);
		}),
	);
	pi.on("model_select", (_e, ctx) => when(ctx, () => rc.announce()));
	pi.on("session_shutdown", async () => {
		await rc.disconnect();
	});
}
