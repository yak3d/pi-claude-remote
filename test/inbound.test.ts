// SPDX-License-Identifier: GPL-3.0-only
import { describe, expect, it, vi } from "vitest";
import { InboundRouter, inboundContent, resolveModel, type ModelRef } from "../src/inbound.js";

const msg = (content: unknown) => ({ type: "user" as const, message: { role: "user" as const, content: content as string } });

describe("inboundContent", () => {
	it("extracts text and base64 images", () => {
		expect(
			inboundContent(
				msg([
					{ type: "text", text: " look " },
					{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA" } },
				]),
			),
		).toEqual({ text: "look", images: [{ type: "image", data: "AA", mimeType: "image/png" }] });
	});
});

describe("resolveModel", () => {
	const models: ModelRef[] = [
		{ provider: "anthropic", id: "claude-sonnet-5-5" },
		{ provider: "claude-sdk", id: "claude-sonnet-4-6" },
		{ provider: "claude-sdk", id: "claude-sonnet-5-5" },
		{ provider: "claude-sdk", id: "claude-sonnet-5" },
		{ provider: "claude-sdk", id: "claude-opus-5" },
		{ provider: "openai", id: "gpt-6" },
	];
	const current = { provider: "claude-sdk", id: "claude-opus-5" };

	it("matches an exact id, preferring the current provider", () => {
		expect(resolveModel("claude-sonnet-5-5", models, current)).toEqual({ provider: "claude-sdk", id: "claude-sonnet-5-5" });
		expect(resolveModel("claude-sonnet-5-5[1m]", models, current)?.provider).toBe("claude-sdk");
	});

	it("maps an alias to the newest model of that family", () => {
		expect(resolveModel("sonnet", models, current)).toEqual({ provider: "claude-sdk", id: "claude-sonnet-5-5" });
		expect(resolveModel("opus", models, current)?.id).toBe("claude-opus-5");
	});

	it("returns nothing for unknown or default", () => {
		expect(resolveModel("haiku", models, current)).toBeUndefined();
		expect(resolveModel("default", models, current)).toBeUndefined();
		expect(resolveModel("gpt-7", models, current)).toBeUndefined();
	});
});

describe("InboundRouter", () => {
	function setup(idle: boolean, consumes = false) {
		const deps = {
			isIdle: () => idle,
			sendUserMessage: vi.fn(),
			consumeReply: vi.fn(() => consumes),
			expectEcho: vi.fn(),
			notice: vi.fn(),
		};
		return { deps, router: new InboundRouter(deps) };
	}

	it("sends an idle prompt as a new turn with commands expanded", () => {
		const { deps, router } = setup(true);
		router.onUserMessage(msg("/review src"));
		expect(deps.sendUserMessage).toHaveBeenCalledWith("/review src", { expandPromptTemplates: true });
		expect(deps.expectEcho).toHaveBeenCalledWith("/review src");
	});

	it("steers while pi is busy", () => {
		const { deps, router } = setup(false);
		router.onUserMessage(msg("also update the README"));
		expect(deps.sendUserMessage).toHaveBeenCalledWith("also update the README", { deliverAs: "steer", expandPromptTemplates: true });
	});

	it("lets a pending dialog consume the reply", () => {
		const { deps, router } = setup(true, true);
		router.onUserMessage(msg("2"));
		expect(deps.sendUserMessage).not.toHaveBeenCalled();
	});

	it("reports a rejected message to the app instead of throwing", () => {
		const { deps, router } = setup(true);
		deps.sendUserMessage.mockImplementation(() => {
			throw new Error("nope");
		});
		router.onUserMessage(msg("hi"));
		expect(deps.notice).toHaveBeenCalledWith(expect.stringContaining("nope"));
	});
});
