// SPDX-License-Identifier: GPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import type { OutboundMessage, SDKControlResponse } from "../vendor/claude-remote-lib/index.js";
import { type AskArgs, answerEnvelope, HostQuestions, isAskArgs, toAppQuestions, toAskResult } from "../src/hostQuestions.js";

const args: AskArgs = {
	questions: [
		{
			question: "Which branch?",
			header: "Branch selection",
			options: [
				{ label: "main (Recommended)", description: "stable", recommendedReason: "safest" },
				{ label: "dev", description: "" },
			],
		},
		{ question: "Which checks?", header: "Checks", multiSelect: true, options: [{ label: "lint" }, { label: "unit, fast" }, { label: "e2e" }] },
		{ question: "Anything else?", header: "Other", options: [{ label: "No" }, { label: "Yes" }] },
	],
};

const allow = (answers: Record<string, string>): SDKControlResponse => ({
	type: "control_response",
	response: { subtype: "success", request_id: "r", response: { behavior: "allow", updatedInput: { answers } } },
});

describe("isAskArgs", () => {
	it("accepts the ask_user_question contract only", () => {
		expect(isAskArgs(args)).toBe(true);
		expect(isAskArgs({ questions: [] })).toBe(false);
		expect(isAskArgs({ questions: [{ question: "q", options: [{}] }] })).toBe(false);
		expect(isAskArgs(null)).toBe(false);
	});
});

describe("toAppQuestions", () => {
	it("keeps every question and option, fits headers, folds recommendations into descriptions", () => {
		const card = toAppQuestions(args);
		expect(card.questions).toHaveLength(3);
		expect(card.questions[0]).toMatchObject({
			question: "Which branch?",
			header: "Branch selec",
			multiSelect: false,
			options: [{ label: "main (Recommended)", description: "stable Why: safest" }, { label: "dev", description: "" }],
		});
		expect(card.questions[1]).toMatchObject({ multiSelect: true });
	});
});

describe("toAskResult", () => {
	it("maps options, custom text and multi-select (labels with commas, leftover text)", () => {
		const result = toAskResult(args, allow({ "Which branch?": "dev", "Which checks?": "lint, unit, fast, also smoke", "Anything else?": "ship it friday" }));
		expect(result).toEqual({
			cancelled: false,
			answers: [
				{ questionIndex: 0, question: "Which branch?", kind: "option", answer: "dev" },
				{ questionIndex: 1, question: "Which checks?", kind: "multi", answer: "also smoke", selected: ["lint", "unit, fast"] },
				{ questionIndex: 2, question: "Anything else?", kind: "custom", answer: "ship it friday" },
			],
		});
	});

	it("leaves unanswered questions out and treats deny or no answers as declined", () => {
		expect(toAskResult(args, allow({ "Which branch?": "main (Recommended)" })).answers).toHaveLength(1);
		expect(toAskResult(args, allow({}))).toEqual({ answers: [], cancelled: true });
		const deny: SDKControlResponse = { type: "control_response", response: { subtype: "success", request_id: "r", response: { behavior: "deny", message: "no" } } };
		expect(toAskResult(args, deny)).toEqual({ answers: [], cancelled: true });
	});
});

describe("answerEnvelope", () => {
	it("matches ThinkRail's answer format, noting declined questions", () => {
		const text = answerEnvelope(args, toAskResult(args, allow({ "Which branch?": "dev", "Which checks?": "e2e" })));
		expect(text).toBe(
			'User has answered your questions: "Which branch?"="dev". "Which checks?"="e2e". The user declined to answer: "Anything else?". You can now continue with the user\'s answers in mind.',
		);
		expect(answerEnvelope(args, { answers: [], cancelled: true })).toBe("User declined to answer questions");
	});
});

describe("HostQuestions", () => {
	function setup() {
		const sent: OutboundMessage[] = [];
		const states: string[] = [];
		const deliver = vi.fn();
		const q = new HostQuestions({ send: m => sent.push(m), reportState: s => states.push(s), restoreState: () => states.push("restored") }, deliver);
		return { sent, states, deliver, q };
	}

	it("opens a native card tied to the tool call and delivers the mapped answer", () => {
		const { sent, states, deliver, q } = setup();
		q.open("toolu_1", args);
		q.open("toolu_1", args); // duplicate start is ignored
		expect(sent).toHaveLength(1);
		const req = sent[0] as { request_id: string; request: Record<string, unknown> };
		expect(req.request).toMatchObject({ subtype: "can_use_tool", tool_name: "AskUserQuestion", tool_use_id: "toolu_1" });
		expect(q.onControlResponse({ type: "control_response", response: { subtype: "success", request_id: "other", response: {} } })).toBe(false);
		const resp = allow({ "Which branch?": "dev" });
		resp.response.request_id = req.request_id;
		expect(q.onControlResponse(resp)).toBe(true);
		expect(deliver).toHaveBeenCalledWith("toolu_1", expect.objectContaining({ cancelled: false }), args);
		expect(states).toEqual(["requires_action", "restored"]);
	});

	it("withdraws the card when the call ends first, and only then", () => {
		const { sent, q, deliver } = setup();
		q.open("toolu_2", args);
		q.closed("toolu_9");
		expect(sent).toHaveLength(1);
		q.closed("toolu_2");
		expect(sent[1]).toEqual({ type: "control_cancel_request", request_id: (sent[0] as { request_id: string }).request_id });
		q.closed("toolu_2");
		expect(sent).toHaveLength(2);
		expect(deliver).not.toHaveBeenCalled();
	});
});
