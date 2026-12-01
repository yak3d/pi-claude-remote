// SPDX-License-Identifier: GPL-3.0-only
import { afterEach, describe, expect, it, vi } from "vitest";
import { CCRTransport } from "../vendor/claude-remote-lib/transport.js";

/** An SSE response that opens and then ends immediately (a dropped stream). */
function sse(): Response {
	return new Response(new ReadableStream({ start: c => c.close() }), { status: 200 });
}

function transport(onDisconnect: (r: string) => void) {
	return new CCRTransport({ sessionUrl: "https://example.test/v1/code/sessions/cse_x", getAuthToken: () => "jwt", workerEpoch: 1 }, { onPayload: () => {}, onDisconnect });
}

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("vendored CCRTransport (pi-remote-claude patches)", () => {
	it("connect() resolves once the stream opens (read loop runs in the background)", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream(), { status: 200 })));
		const t = transport(() => {});
		await expect(connect(t)).resolves.toBe("resolved");
		t.close();
	});

	it("connect() fails fast when the first open fails", async () => {
		vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).endsWith("/stream") ? new Response("no", { status: 401 }) : new Response("{}"))));
		await expect(transport(() => {}).connect()).rejects.toThrow(/401/);
	});

	it("a stream that keeps failing after connect ends in onDisconnect instead of retrying forever", async () => {
		vi.useFakeTimers();
		let opens = 0;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				if (!String(url).includes("/stream")) return new Response("{}");
				opens++;
				return opens === 1 ? sse() : new Response("down", { status: 503 });
			}),
		);
		const onDisconnect = vi.fn();
		const t = transport(onDisconnect);
		await t.connect();
		await vi.advanceTimersByTimeAsync(10 * 60_000);
		expect(onDisconnect).toHaveBeenCalledOnce();
		expect(opens).toBeLessThanOrEqual(12);
		t.close();
	});
});

describe("vendored CCRTransport flush", () => {
	it("flush() waits until a queued write is posted, so stop() can't drop a final message", async () => {
		const posted: string[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: { body?: string }) => {
				if (String(url).endsWith("/worker/events")) {
					await new Promise(r => setTimeout(r, 50));
					posted.push(String(init?.body));
				}
				return String(url).endsWith("/stream") ? new Response(new ReadableStream(), { status: 200 }) : new Response("{}");
			}),
		);
		const t = transport(() => {});
		await t.connect();
		await t.write({ type: "result", subtype: "success" });
		await t.flush();
		t.close();
		expect(posted).toHaveLength(1);
		expect(posted[0]).toContain('"type":"result"');
	});
});

async function connect(t: CCRTransport): Promise<string> {
	return Promise.race([t.connect().then(() => "resolved"), new Promise<string>(r => setTimeout(() => r("hung"), 1000))]);
}
