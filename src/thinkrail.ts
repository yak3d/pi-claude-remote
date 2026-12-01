// SPDX-License-Identifier: GPL-3.0-only
// ThinkRail host adapter: when pi runs inside ThinkRail, talk to ThinkRail's local RPC so app input
// takes ThinkRail's own paths (architecture → ThinkRail host). Undocumented internal API, verified
// against ThinkRail v0.5.0.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";

export const DEFAULT_PORT = 24242;
const HOSTS = ["localhost", "[::1]", "127.0.0.1"];
const CONNECT_TIMEOUT_MS = 3_000;
/**
 * ThinkRail replies to `session.prompt` / `session.respondToTool` when the run they start finishes or
 * after this acknowledgement window, whichever is first (`SEND_ACK_MS`, packages/server/src/host/ackSend.ts).
 */
export const HOST_ACK_WINDOW_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 30_000;

/** The fields of ThinkRail's `Workspace` record (contracts/src/domain.ts) this adapter reads. */
export type WorkspaceRecord = { id?: string; worktreePath?: string; settledOverride?: "settled" | "active"; settledAt?: number };

const WORKSPACE_UPDATED_PREFIX = '{"channel":"workspace.updated"';

/**
 * The user settled this chat's workspace after `since`: an explicit Settle stamps `settledOverride`
 * and `settledAt`. Automatic settling (merged PR, dormancy) is computed by ThinkRail's UI and is not
 * a stamp, so it doesn't count.
 */
export function isSettledSince(ws: WorkspaceRecord, cwd: string, since: number): boolean {
	return (
		ws.settledOverride === "settled" &&
		typeof ws.settledAt === "number" &&
		ws.settledAt >= since &&
		typeof ws.worktreePath === "string" &&
		samePath(ws.worktreePath, cwd)
	);
}

function samePath(a: string, b: string): boolean {
	const real = (p: string) => {
		try {
			return realpathSync(p);
		} catch {
			return resolve(p);
		}
	};
	return real(a) === real(b);
}

/** No reply in time. The request may still have been delivered, so callers must not resend it. */
export class ThinkRailTimeout extends Error {
	override name = "ThinkRailTimeout";
}

/** The slice of the WebSocket API this client uses (global in Bun and Node ≥ 22). */
export interface RpcSocket {
	send(data: string): void;
	close(): void;
	onopen: ((ev: unknown) => void) | null;
	onmessage: ((ev: { data: unknown }) => void) | null;
	onerror: ((ev: unknown) => void) | null;
	onclose: ((ev: unknown) => void) | null;
}

export type SocketFactory = (url: string) => RpcSocket;

const defaultSocket: SocketFactory = url => new WebSocket(url) as unknown as RpcSocket;

/** Candidate RPC endpoints, or none when pi is not running inside ThinkRail. */
export function thinkRailEndpoints(env: NodeJS.ProcessEnv = process.env, pid = process.pid): string[] {
	if (!env.THINKRAIL_DATA_DIR) return [];
	const port = Number(env.THINKRAIL_PORT) || DEFAULT_PORT;
	return HOSTS.map(host => `ws://${host}:${port}/ws?client=pi-remote-claude-${pid}&protocol=0`);
}

export class ThinkRailHost {
	private nextId = 1;
	private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
	private closed = false;
	onClose: (() => void) | null = null;
	/** `workspace.updated` pushes (every socket receives them). */
	onWorkspaceUpdated: ((ws: WorkspaceRecord) => void) | null = null;

	private constructor(
		private readonly socket: RpcSocket,
		readonly sessionId: string,
	) {
		socket.onmessage = ev => this.onMessage(ev.data);
		socket.onclose = () => this.shutdown(new Error("ThinkRail connection closed"));
		socket.onerror = () => this.shutdown(new Error("ThinkRail connection failed"));
	}

	/**
	 * The ThinkRail host that owns `sessionId`, or null when pi isn't in ThinkRail, the host is
	 * unreachable, or the host doesn't know this session (e.g. another ThinkRail instance).
	 */
	static async connect(sessionId: string, opts: { env?: NodeJS.ProcessEnv; socket?: SocketFactory; endpoints?: string[] } = {}): Promise<ThinkRailHost | null> {
		const endpoints = opts.endpoints ?? thinkRailEndpoints(opts.env);
		for (const url of endpoints) {
			const socket = await open(url, opts.socket ?? defaultSocket);
			if (!socket) continue;
			const host = new ThinkRailHost(socket, sessionId);
			try {
				await host.request("session.getStats", { sessionId });
				return host;
			} catch {
				host.close();
				return null; // reachable, but not this session's host
			}
		}
		return null;
	}

	get alive(): boolean {
		return !this.closed;
	}

	/** Like ThinkRail's composer: a new turn when idle; steers and releases waiting cards when busy. */
	prompt(text: string, images?: ImageContent[]): Promise<unknown> {
		return this.request("session.prompt", { sessionId: this.sessionId, text, ...(images?.length ? { images } : {}) });
	}

	abort(): Promise<unknown> {
		return this.request("session.abort", { sessionId: this.sessionId });
	}

	/** Answer an interactive tool's card (e.g. `ask_user_question`) as if it was answered in ThinkRail. */
	respondToTool(toolCallId: string, response: unknown): Promise<unknown> {
		return this.request("session.respondToTool", { sessionId: this.sessionId, toolCallId, response });
	}

	request(method: string, params: unknown): Promise<unknown> {
		if (this.closed) return Promise.reject(new Error("ThinkRail connection closed"));
		const id = `rc-${this.nextId++}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new ThinkRailTimeout(`ThinkRail ${method} timed out`));
			}, REQUEST_TIMEOUT_MS);
			this.pending.set(id, { resolve, reject, timer });
			try {
				this.socket.send(JSON.stringify({ id, method, params }));
			} catch (err) {
				clearTimeout(timer);
				this.pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	close(): void {
		this.shutdown(new Error("ThinkRail connection closed"));
		try {
			this.socket.close();
		} catch {
			// already closed
		}
	}

	private onMessage(data: unknown): void {
		const raw = String(data);
		// The host pushes every chat's events to every socket; only parse what this adapter reads.
		if (raw.startsWith('{"channel"')) {
			if (!raw.startsWith(WORKSPACE_UPDATED_PREFIX) || !this.onWorkspaceUpdated) return;
			try {
				this.onWorkspaceUpdated((JSON.parse(raw) as { data: WorkspaceRecord }).data ?? {});
			} catch {
				// malformed push or a failing listener: ignore
			}
			return;
		}
		let msg: { id?: unknown; ok?: unknown; result?: unknown; error?: unknown };
		try {
			msg = JSON.parse(raw);
		} catch {
			return;
		}
		if (typeof msg.id !== "string") return;
		const waiter = this.pending.get(msg.id);
		if (!waiter) return;
		this.pending.delete(msg.id);
		clearTimeout(waiter.timer);
		// The host keeps each reply for replay until it is acknowledged.
		try {
			this.socket.send(JSON.stringify({ ack: [msg.id] }));
		} catch {
			// acknowledgement is best-effort
		}
		if (msg.ok === true) waiter.resolve(msg.result);
		else waiter.reject(new Error(typeof msg.error === "string" ? msg.error : "ThinkRail request failed"));
	}

	private shutdown(reason: Error): void {
		if (this.closed) return;
		this.closed = true;
		for (const [, w] of this.pending) {
			clearTimeout(w.timer);
			w.reject(reason);
		}
		this.pending.clear();
		this.onClose?.();
	}
}

function open(url: string, make: SocketFactory): Promise<RpcSocket | null> {
	return new Promise(resolve => {
		let socket: RpcSocket;
		try {
			socket = make(url);
		} catch {
			resolve(null);
			return;
		}
		const timer = setTimeout(() => done(null), CONNECT_TIMEOUT_MS);
		const done = (value: RpcSocket | null) => {
			clearTimeout(timer);
			socket.onopen = socket.onerror = socket.onclose = null;
			if (!value) {
				try {
					socket.close();
				} catch {
					// never opened
				}
			}
			resolve(value);
		};
		socket.onopen = () => done(socket);
		socket.onerror = () => done(null);
		socket.onclose = () => done(null);
	});
}
