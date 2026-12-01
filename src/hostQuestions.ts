// SPDX-License-Identifier: GPL-3.0-only
// Host question cards: an `ask_user_question` tool call (ThinkRail's, or any tool with that contract)
// waits on its host's UI, not on pi's dialogs, so it is mirrored to the app separately
// (architecture → Host question cards).
import type { OutboundMessage, SDKControlResponse } from "../vendor/claude-remote-lib/index.js";

export const ASK_TOOL = "ask_user_question";

/** The app's question card truncates longer headers. */
const APP_HEADER_MAX = 12;

export type AskOption = { label: string; description?: string; recommendedReason?: string };
export type AskItem = { question: string; header?: string; options: AskOption[]; multiSelect?: boolean };
export type AskArgs = { questions: AskItem[] };

/** ThinkRail's `AskUserQuestionResult` (pi-extensions/ask-user-question/src/core.ts). */
export type AskAnswer = {
	questionIndex: number;
	question: string;
	kind: "option" | "custom" | "multi";
	answer: string | null;
	selected?: string[];
};
export type AskResult = { answers: AskAnswer[]; cancelled: boolean };

export function isAskArgs(value: unknown): value is AskArgs {
	const questions = (value as { questions?: unknown } | null)?.questions;
	return (
		Array.isArray(questions) &&
		questions.length > 0 &&
		questions.every(
			q => typeof q?.question === "string" && Array.isArray(q.options) && q.options.every((o: AskOption) => typeof o?.label === "string"),
		)
	);
}

/** The `input` of the app's native `AskUserQuestion` card. */
export function toAppQuestions(args: AskArgs): { questions: Record<string, unknown>[] } {
	return {
		questions: args.questions.map(q => ({
			question: q.question,
			header: (q.header || "Question").slice(0, APP_HEADER_MAX),
			multiSelect: q.multiSelect === true,
			options: q.options.map(o => ({
				label: o.label,
				description: [o.description, o.recommendedReason && `Why: ${o.recommendedReason}`].filter(Boolean).join(" "),
			})),
		})),
	};
}

/** The app card's reply → ThinkRail's result. Unanswered questions are left out (= declined). */
export function toAskResult(args: AskArgs, resp: SDKControlResponse): AskResult {
	const payload = resp.response.subtype === "success" ? resp.response.response : undefined;
	if (payload?.behavior !== "allow") return { answers: [], cancelled: true };
	const raw = ((payload.updatedInput as { answers?: Record<string, unknown> } | undefined)?.answers ?? {}) as Record<string, unknown>;
	const answers: AskAnswer[] = [];
	args.questions.forEach((q, questionIndex) => {
		const value = raw[q.question];
		const text = typeof value === "string" ? value.trim() : Array.isArray(value) ? value.join(", ").trim() : "";
		if (!text) return;
		const labels = q.options.map(o => o.label);
		if (q.multiSelect) {
			const { selected, rest } = pickLabels(text, labels);
			if (selected.length === 0 && !rest) return;
			answers.push({ questionIndex, question: q.question, kind: "multi", answer: rest || null, selected });
		} else if (labels.includes(text)) {
			answers.push({ questionIndex, question: q.question, kind: "option", answer: text });
		} else {
			answers.push({ questionIndex, question: q.question, kind: "custom", answer: text });
		}
	});
	return { answers, cancelled: answers.length === 0 };
}

/** Labels found in a comma-joined multi-select reply (in option order) and any leftover free text. */
function pickLabels(text: string, labels: string[]): { selected: string[]; rest: string } {
	let rest = text;
	const found = new Set<string>();
	for (const label of [...labels].sort((a, b) => b.length - a.length)) {
		if (label && rest.includes(label)) {
			found.add(label);
			rest = rest.replace(label, "");
		}
	}
	rest = rest
		.split(",")
		.map(s => s.trim())
		.filter(Boolean)
		.join(", ");
	return { selected: labels.filter(l => found.has(l)), rest };
}

/** ThinkRail's answer envelope, for hosts that can't take the answer natively (sent as a prompt). */
export function answerEnvelope(args: AskArgs, result: AskResult): string {
	if (result.cancelled) return "User declined to answer questions";
	const segments = result.answers.map(a => {
		const scalar = a.kind === "multi" ? (a.selected ?? []).join(", ") : (a.answer ?? "(no answer)");
		return `"${a.question}"="${scalar}"${a.kind === "multi" && a.answer ? `. user's own answer: "${a.answer}"` : ""}.`;
	});
	const declined = args.questions.filter((_, i) => !result.answers.some(a => a.questionIndex === i)).map(q => `"${q.question}"`);
	const note = declined.length ? ` The user declined to answer: ${declined.join(", ")}.` : "";
	return `User has answered your questions: ${segments.join(" ")}${note} You can now continue with the user's answers in mind.`;
}

export interface QuestionRemote {
	send(msg: OutboundMessage): void;
	reportState(state: "requires_action"): void;
	restoreState(): void;
}

/** Open app cards for pending `ask_user_question` calls, keyed by tool call id. */
export class HostQuestions {
	private readonly pending = new Map<string, { requestId: string; args: AskArgs }>();

	constructor(
		private readonly remote: QuestionRemote,
		private readonly deliver: (toolCallId: string, result: AskResult, args: AskArgs) => void,
	) {}

	/** A question call started: show it in the app, tied to the call's tool card. */
	open(toolCallId: string, args: AskArgs): void {
		if (this.pending.has(toolCallId)) return;
		const requestId = crypto.randomUUID();
		this.pending.set(toolCallId, { requestId, args });
		this.remote.send({
			type: "control_request",
			request_id: requestId,
			request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: toAppQuestions(args), tool_use_id: toolCallId },
		});
		this.remote.reportState("requires_action");
	}

	/** The app answered a card; returns false when the response isn't for one of these cards. */
	onControlResponse(resp: SDKControlResponse): boolean {
		for (const [toolCallId, p] of this.pending) {
			if (p.requestId !== resp.response.request_id) continue;
			this.pending.delete(toolCallId);
			this.remote.restoreState();
			this.deliver(toolCallId, toAskResult(p.args, resp), p.args);
			return true;
		}
		return false;
	}

	/** The call finished (answered in the host, stopped, …): withdraw its card from the app. */
	closed(toolCallId: string): void {
		const p = this.pending.get(toolCallId);
		if (!p) return;
		this.pending.delete(toolCallId);
		this.remote.send({ type: "control_cancel_request", request_id: p.requestId });
		this.remote.restoreState();
	}

	clear(): void {
		this.pending.clear();
	}
}
