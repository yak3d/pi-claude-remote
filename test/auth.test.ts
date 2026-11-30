// SPDX-License-Identifier: GPL-3.0-only
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuthError, claudeCodeCredentialsPath, readClaudeCodeToken } from "../src/auth.js";

function creds(oauth: unknown): string {
	const dir = mkdtempSync(join(tmpdir(), "rc-auth-"));
	const path = join(dir, ".credentials.json");
	writeFileSync(path, JSON.stringify({ claudeAiOauth: oauth }));
	return path;
}

describe("readClaudeCodeToken", () => {
	const scopes = ["user:inference", "user:sessions:claude_code"];

	it("returns a valid token", () => {
		expect(readClaudeCodeToken(creds({ accessToken: "tok", expiresAt: 10_000_000, scopes }), 0)).toBe("tok");
	});

	it("refuses expired, missing, unscoped and absent logins", () => {
		expect(() => readClaudeCodeToken(creds({ accessToken: "tok", expiresAt: 30_000, scopes }), 0)).toThrow(/expired/);
		expect(() => readClaudeCodeToken(creds({}), 0)).toThrow(AuthError);
		expect(() => readClaudeCodeToken(creds({ accessToken: "tok", scopes: ["user:inference"] }), 0)).toThrow(/scope/);
		expect(() => readClaudeCodeToken("/nonexistent/.credentials.json", 0)).toThrow(/No Claude Code login/);
	});

	it("honors CLAUDE_CONFIG_DIR", () => {
		expect(claudeCodeCredentialsPath({ CLAUDE_CONFIG_DIR: "/x" })).toBe("/x/.credentials.json");
	});
});
