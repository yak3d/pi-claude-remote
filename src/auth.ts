// SPDX-License-Identifier: GPL-3.0-only
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Expired-or-nearly tokens are refused so a call never starts with a token that dies mid-flight. */
const EXPIRY_MARGIN_MS = 60_000;

export class AuthError extends Error {
	override name = "AuthError";
}

export function claudeCodeCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), ".credentials.json");
}

/**
 * Claude Code's claude.ai access token, read fresh on every call and never refreshed or written
 * (see architecture → Auth).
 */
export function readClaudeCodeToken(path = claudeCodeCredentialsPath(), now = Date.now()): string {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		throw new AuthError(`No Claude Code login found at ${path}. Run \`claude\` and /login first.`);
	}
	let oauth: { accessToken?: unknown; expiresAt?: unknown; scopes?: unknown } | undefined;
	try {
		oauth = JSON.parse(raw)?.claudeAiOauth;
	} catch {
		throw new AuthError(`Claude Code's credentials file is not valid JSON: ${path}`);
	}
	if (!oauth || typeof oauth.accessToken !== "string" || !oauth.accessToken) {
		throw new AuthError("Claude Code is not logged in with a claude.ai account. Run `claude` and /login.");
	}
	if (Array.isArray(oauth.scopes) && !oauth.scopes.includes("user:sessions:claude_code")) {
		throw new AuthError("Claude Code's login lacks the Remote Control scope. Run `claude` and /login again.");
	}
	if (typeof oauth.expiresAt === "number" && oauth.expiresAt - EXPIRY_MARGIN_MS <= now) {
		throw new AuthError("Claude Code's login has expired. Start `claude` once so it renews, then retry /rc.");
	}
	return oauth.accessToken;
}
