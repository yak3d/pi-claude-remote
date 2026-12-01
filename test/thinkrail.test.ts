// SPDX-License-Identifier: GPL-3.0-only
import { describe, expect, it } from "vitest";
import { type RpcSocket, ThinkRailHost, thinkRailEndpoints } from "../src/thinkrail.js";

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

describe("ThinkRailHost", () => {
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
