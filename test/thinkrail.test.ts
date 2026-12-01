// SPDX-License-Identifier: GPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import { HOST_ACK_WINDOW_MS, isSettledSince, REQUEST_TIMEOUT_MS, type RpcSocket, ThinkRailHost, ThinkRailTimeout, thinkRailEndpoints } from "../src/thinkrail.js";

/** A fake ThinkRail /ws endpoint: welcome push on open, replies via `handle`, records acks. */
class FakeHost {
	readonly sent: Record<string, unknown>[] = [];
	readonly acks: string[] = [];
	constructor(
		private readonly handle: (method: string, params: Record<string, unknown>) => { ok: boolean; result?: unknown; error?: string },
		private readonly reachable = true,
	) {}

	socket = (_url: string): RpcSocket => {
		const host = this;
		const s: RpcSocket = {
			onopen: null,
			onmessage: null,
			onerror: null,
			onclose: null,
			send(data: string) {
				const msg = JSON.parse(data);
				if (msg.ack) return void host.acks.push(...msg.ack);
				host.sent.push(msg);
				const reply = host.handle(msg.method, msg.params);
				queueMicrotask(() => s.onmessage?.({ data: JSON.stringify({ id: msg.id, ...reply }) }));
			},
			close() {
				queueMicrotask(() => s.onclose?.({}));
			},
		};
		queueMicrotask(() => {
			if (!host.reachable) return s.onerror?.({});
			s.onopen?.({});
			s.onmessage?.({ data: JSON.stringify({ channel: "server.welcome", data: {} }) });
		});
		return s;
	};
}

const ours = (method: string, params: Record<string, unknown>) =>
	params.sessionId === "s1" ? { ok: true, result: { method } } : { ok: false, error: `Unknown session: ${String(params.sessionId)}` };

describe("thinkRailEndpoints", () => {
	it("is empty outside ThinkRail and uses THINKRAIL_PORT or the default inside", () => {
		expect(thinkRailEndpoints({})).toEqual([]);
		expect(thinkRailEndpoints({ THINKRAIL_DATA_DIR: "/d" }, 7)[0]).toBe("ws://localhost:24242/ws?client=pi-remote-claude-7&protocol=0");
		expect(thinkRailEndpoints({ THINKRAIL_DATA_DIR: "/d", THINKRAIL_PORT: "5000" }, 7)).toHaveLength(3);
		expect(thinkRailEndpoints({ THINKRAIL_DATA_DIR: "/d", THINKRAIL_PORT: "5000" }, 7)[1]).toContain("[::1]:5000");
	});
});

describe("isSettledSince", () => {
	const cwd = process.cwd();
	it("is true only for an explicit settle of this chat's worktree after /rc started", () => {
		expect(isSettledSince({ worktreePath: cwd, settledOverride: "settled", settledAt: 200 }, cwd, 100)).toBe(true);
		expect(isSettledSince({ worktreePath: `${cwd}/.`, settledOverride: "settled", settledAt: 200 }, cwd, 100)).toBe(true);
		expect(isSettledSince({ worktreePath: cwd, settledOverride: "settled", settledAt: 50 }, cwd, 100)).toBe(false);
		expect(isSettledSince({ worktreePath: cwd, settledOverride: "active", settledAt: 200 }, cwd, 100)).toBe(false);
		expect(isSettledSince({ worktreePath: "/elsewhere", settledOverride: "settled", settledAt: 200 }, cwd, 100)).toBe(false);
		expect(isSettledSince({ worktreePath: cwd }, cwd, 100)).toBe(false);
	});
});

describe("ThinkRailHost", () => {
	it("delivers workspace.updated pushes and ignores other channels", async () => {
		let socket!: RpcSocket;
		const fake = new FakeHost(ours);
		const host = await ThinkRailHost.connect("s1", { endpoints: ["ws://x/ws"], socket: url => (socket = fake.socket(url)) });
		const seen: unknown[] = [];
		host!.onWorkspaceUpdated = ws => seen.push(ws);
		socket.onmessage?.({ data: JSON.stringify({ channel: "pi.event", data: { huge: true } }) });
		socket.onmessage?.({ data: JSON.stringify({ channel: "workspace.updated", data: { id: "w1", settledOverride: "settled" } }) });
		expect(seen).toEqual([{ id: "w1", settledOverride: "settled" }]);
		host!.close();
	});

	it("connects only to the host that owns the session, and acknowledges replies", async () => {
		const fake = new FakeHost(ours);
		const host = await ThinkRailHost.connect("s1", { endpoints: ["ws://x/ws"], socket: fake.socket });
		expect(host?.alive).toBe(true);
		expect(fake.sent[0]).toMatchObject({ method: "session.getStats", params: { sessionId: "s1" } });
		expect(fake.acks).toEqual([fake.sent[0]!.id]);
		await expect(host!.respondToTool("toolu_1", { answers: [], cancelled: true })).resolves.toEqual({ method: "session.respondToTool" });
		expect(fake.sent[1]).toMatchObject({ params: { sessionId: "s1", toolCallId: "toolu_1", response: { cancelled: true } } });
		host!.close();
	});

	it("returns null for another host's session", async () => {
		const fake = new FakeHost(ours);
		expect(await ThinkRailHost.connect("other", { endpoints: ["ws://x/ws"], socket: fake.socket })).toBeNull();
	});

	it("tries the next endpoint when one is unreachable", async () => {
		const dead = new FakeHost(ours, false);
		const live = new FakeHost(ours);
		const host = await ThinkRailHost.connect("s1", {
			endpoints: ["ws://a/ws", "ws://b/ws"],
			socket: url => (url.includes("a") ? dead.socket(url) : live.socket(url)),
		});
		expect(host).not.toBeNull();
		host!.close();
	});

	it("waits past ThinkRail's acknowledgement window, and marks a late reply as a timeout, not a failure", async () => {
		expect(REQUEST_TIMEOUT_MS).toBeGreaterThan(HOST_ACK_WINDOW_MS);
		const silent = new FakeHost(ours);
		const host = await ThinkRailHost.connect("s1", { endpoints: ["ws://x/ws"], socket: silent.socket });
		vi.useFakeTimers();
		try {
			// Swallow the reply so the request can only time out.
			(host as unknown as { onMessage: () => void }).onMessage = () => {};
			const prompt = host!.prompt("long run");
			const settled = prompt.then(
				() => "resolved",
				err => err,
			);
			await vi.advanceTimersByTimeAsync(HOST_ACK_WINDOW_MS + 1);
			expect(await Promise.race([settled, Promise.resolve("pending")])).toBe("pending");
			await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS);
			expect(await settled).toBeInstanceOf(ThinkRailTimeout);
		} finally {
			vi.useRealTimers();
			host!.close();
		}
	});

	it("rejects pending and future requests once the connection closes", async () => {
		const fake = new FakeHost((method, params) => (method === "session.prompt" ? { ok: false, error: "nope" } : ours(method, params)));
		let closed = false;
		const host = await ThinkRailHost.connect("s1", { endpoints: ["ws://x/ws"], socket: fake.socket });
		host!.onClose = () => (closed = true);
		await expect(host!.prompt("hi")).rejects.toThrow("nope");
		host!.close();
		await expect(host!.abort()).rejects.toThrow(/closed/);
		expect(closed).toBe(true);
		expect(host!.alive).toBe(false);
	});
});
