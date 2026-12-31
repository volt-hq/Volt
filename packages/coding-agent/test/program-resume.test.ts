import { homedir, tmpdir } from "node:os";
import { join, win32 } from "node:path";
import type { ConversationInfo } from "@hansjm10/volt-protocol";
import { describe, expect, it } from "vitest";
import { APP_NAME, CONFIG_DIR_NAME } from "../src/config.ts";
import { programResumeOf, programResumeToken } from "../src/modes/interactive/program-resume.ts";

const TOKEN = "abcdefghijklmnopqrstuv";
const DEFAULT_AGENT_DIR = join(homedir(), CONFIG_DIR_NAME, "agent");

function conversationInfo(overrides: Partial<ConversationInfo> = {}): ConversationInfo {
	return {
		id: "0197f6e4-4cf9-7f44-a2d8-f8f7f49ee9d3",
		cwd: process.cwd(),
		projectTrusted: true,
		sessionDir: join(DEFAULT_AGENT_DIR, "sessions"),
		persisted: true,
		defaultSessionDir: true,
		...overrides,
	};
}

describe("programResumeToken", () => {
	it("hands over the token with the default agent dir outside a multiplexer", () => {
		expect(programResumeToken(TOKEN, { TERM: "xterm-256color" }, DEFAULT_AGENT_DIR)).toBe(TOKEN);
		expect(programResumeToken(TOKEN, {}, `~/${CONFIG_DIR_NAME}/agent`)).toBe(TOKEN);
	});

	it("withholds it without a token", () => {
		expect(programResumeToken(undefined, {}, DEFAULT_AGENT_DIR)).toBeUndefined();
		expect(programResumeToken("", {}, DEFAULT_AGENT_DIR)).toBeUndefined();
	});

	it("withholds it inside tmux or screen", () => {
		expect(programResumeToken(TOKEN, { TMUX: "/tmp/tmux-1000/default,1,0" }, DEFAULT_AGENT_DIR)).toBeUndefined();
		expect(programResumeToken(TOKEN, { TERM: "screen-256color" }, DEFAULT_AGENT_DIR)).toBeUndefined();
	});

	it("withholds it with an overridden agent dir", () => {
		expect(programResumeToken(TOKEN, {}, join(tmpdir(), "volt-other-agent"))).toBeUndefined();
	});
});

describe("programResumeOf", () => {
	const settings = { profile: "" };

	it("keeps the last report while a catalog is unread", () => {
		expect(programResumeOf({ info: undefined, settings, token: TOKEN })).toEqual({ type: "keep" });
		expect(programResumeOf({ info: conversationInfo(), settings: undefined, token: TOKEN })).toEqual({
			type: "keep",
		});
	});

	it("clears for a conversation that is not stored", () => {
		expect(programResumeOf({ info: conversationInfo({ persisted: false }), settings, token: TOKEN })).toEqual({
			type: "clear",
		});
	});

	it("reports the session in its directory, without a profile when none is active", () => {
		const info = conversationInfo();
		expect(programResumeOf({ info, settings, token: TOKEN })).toEqual({
			type: "report",
			resume: { argv: [APP_NAME, "--session", info.id], cwd: info.cwd, token: TOKEN },
		});
	});

	it("names the active profile and a session directory that is not the default", () => {
		const info = conversationInfo({ sessionDir: join(tmpdir(), "custom sessions"), defaultSessionDir: false });
		expect(programResumeOf({ info, settings: { profile: "work" }, token: TOKEN })).toEqual({
			type: "report",
			resume: {
				argv: [APP_NAME, "--profile", "work", "--session-dir", info.sessionDir, "--session", info.id],
				cwd: info.cwd,
				token: TOKEN,
			},
		});
	});

	it("keeps the original Windows directory, store and profile as raw arguments", () => {
		const profile = "Sam's work";
		const info = conversationInfo({
			id: "task.jsonl",
			cwd: win32.join("C:\\", "Sam's project"),
			sessionDir: win32.join("D:\\", "Sam's sessions"),
		});
		expect(programResumeOf({ info, settings: { profile }, token: TOKEN })).toEqual({
			type: "report",
			resume: {
				argv: [APP_NAME, "--profile", profile, "--session-dir", info.sessionDir, "--session-id", info.id],
				cwd: info.cwd,
				token: TOKEN,
			},
		});
	});
});
