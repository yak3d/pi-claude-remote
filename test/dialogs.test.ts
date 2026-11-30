// SPDX-License-Identifier: GPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import type { OutboundMessage, SDKControlResponse } from "../vendor/claude-remote-lib/index.js";
import { DialogBroker, matchOption } from "../src/dialogs.js";

type Pending<T> = { promise: Promise<T>; resolve: (v: T) => void; signal?: AbortSignal };

/** A fake terminal UI: each dialog stays open until resolved by the test or aborted. */
function fakeUi() {
	const open: Pending<unknown>[] = [];
	const show = (fallback: unknown) => (_a?: unknown, _b?: unknown, opts?: { signal?: AbortSignal }) => {
		let resolve!: (v: unknown) => void;
		const promise = new Promise<unknown>(r => (resolve = r));
		opts?.signal?.addEventListener("abort", () => resolve(fallback));
		open.push({ promise, resolve, signal: opts?.signal });
		return promise;
	};
	const ui = {
		select: show(undefined),
		confirm: show(false),
		input: show(undefined),
		editor: (_t: string, _p?: string) => show(undefined)(),
		notify: () => {},
	};
	return { ui: ui as never, open, originalConfirm: ui.confirm };
}

function setup() {
	const sent: OutboundMessage[] = [];
	const states: string[] = [];
	const escape = vi.fn();
	const broker = new DialogBroker({ send: m => sent.push(m), reportState: s => states.push(s), restoreState: () => states.push("restored") }, escape);
	const term = fakeUi();
	broker.install(term.ui);
	return { sent, states, broker, term, escape, ui: term.ui as Record<string, (...a: unknown[]) => Promise<unknown>> };
}

const flush = () => new Promise(r => setTimeout(r, 0));
const controlRequests = (sent: OutboundMessage[]) => sent.filter(m => m.type === "control_request") as { request_id: string; request: Record<string, unknown> }[];
const answer = (request_id: string, response: Record<string, unknown>): SDKControlResponse => ({ type: "control_response", response: { subtype: "success", request_id, response } });

describe("DialogBroker", () => {
	it("app answers a confirm first: terminal dialog is aborted, caller gets the app value", async () => {
		const { sent, broker, term, ui, states } = setup();
		const result = ui.confirm("Delete build/?", "rm -rf build");
		await flush();
		const [req] = controlRequests(sent);
		expect(req!.request).toMatchObject({ subtype: "can_use_tool", tool_name: "Delete build/?", input: { message: "rm -rf build" } });
		broker.onControlResponse(answer(req!.request_id, { behavior: "allow" }));
		expect(await result).toBe(true);
		expect(term.open[0]!.signal!.aborted).toBe(true);
		expect(states).toEqual(["requires_action", "restored"]);
	});

	it("ties a confirm to the single executing tool call", async () => {
		const { sent, broker, ui } = setup();
		broker.noteToolStart("toolu_7", "bash", { command: "rm -rf build" });
		void ui.confirm("Allow bash?", "rm -rf build");
		await flush();
		expect(controlRequests(sent)[0]!.request).toMatchObject({ tool_name: "bash", tool_use_id: "toolu_7", input: { command: "rm -rf build" } });
	});

	it("terminal answers first: the app card is retracted", async () => {
		const { sent, term, ui } = setup();
		const result = ui.confirm("Delete?", "x");
		await flush();
		term.open[0]!.resolve(true);
		expect(await result).toBe(true);
		const [req] = controlRequests(sent);
		expect(sent.at(-1)).toEqual({ type: "control_cancel_request", request_id: req!.request_id });
	});

	it("keeps the caller's own signal working", async () => {
		const { ui } = setup();
		const ac = new AbortController();
		const result = ui.select("Pick", ["a", "b"], { signal: ac.signal });
		ac.abort();
		expect(await result).toBeUndefined();
	});

	it("select with 2-4 options uses the native picker and maps the answer", async () => {
		const { sent, broker, ui } = setup();
		const result = ui.select("Which branch?", ["main", "dev", "feature-x"]);
		await flush();
		const [req] = controlRequests(sent);
		expect(req!.request).toMatchObject({ tool_name: "AskUserQuestion", input: { questions: [{ question: "Which branch?" }] } });
		broker.onControlResponse(answer(req!.request_id, { behavior: "allow", updatedInput: { answers: { "Which branch?": "dev" } } }));
		expect(await result).toBe("dev");
	});

	it("select with many options falls back to a numbered chat reply", async () => {
		const { sent, broker, ui } = setup();
		const result = ui.select("Pick", ["a", "b", "c", "d", "e"]);
		await flush();
		expect(controlRequests(sent)).toHaveLength(0);
		expect(broker.consumeReply("9")).toBe(true); // not a choice: asks again
		expect(broker.consumeReply("5")).toBe(true);
		expect(await result).toBe("e");
	});

	it("input is answered by the next app reply", async () => {
		const { broker, ui } = setup();
		const result = ui.input("Commit message?");
		await flush();
		expect(broker.consumeReply("fix typo")).toBe(true);
		expect(await result).toBe("fix typo");
		expect(broker.consumeReply("unrelated")).toBe(false);
	});

	it("editor answered by the app injects Escape to close the terminal editor", async () => {
		const { broker, ui, escape } = setup();
		const result = ui.editor("Notes", "v1");
		await flush();
		broker.consumeReply("v2");
		expect(await result).toBe("v2");
		expect(escape).toHaveBeenCalledOnce();
	});

	it("editor answered in the terminal injects nothing", async () => {
		const { ui, escape, term } = setup();
		const result = ui.editor("Notes");
		await flush();
		term.open[0]!.resolve("local");
		expect(await result).toBe("local");
		expect(escape).not.toHaveBeenCalled();
	});

	it("uninstall restores the original methods", () => {
		const { broker, term } = setup();
		broker.uninstall();
		expect((term.ui as { confirm: unknown }).confirm).toBe(term.originalConfirm);
		expect(broker.local).toBeNull();
	});
});

describe("matchOption", () => {
	it("matches by number, exact text, then case-insensitively", () => {
		expect(matchOption("2", ["a", "b"])).toBe("b");
		expect(matchOption("B", ["a", "b"])).toBe("b");
		expect(matchOption("z", ["a", "b"])).toBeUndefined();
	});
});
