import type * as Fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import type { ConversationInfo } from "@hansjm10/volt-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_NAME } from "../src/config.ts";
import { formatResumeCommand } from "../src/modes/interactive/interactive-mode.ts";
import { parseResumeHint } from "./utilities/resume-hint.ts";

// Only the synthetic Windows and control-character paths can't be created on every test platform.
vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof Fs>();
	return { ...fs, existsSync: vi.fn(fs.existsSync) };
});

const originalStdoutIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const quotedPrefix = process.platform === "win32" ? "in Git Bash, run " : "";

beforeEach(() => {
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: true });
});

afterEach(() => {
	if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
	if (originalStdoutIsTTY) {
		Object.defineProperty(process.stdout, "isTTY", originalStdoutIsTTY);
	} else {
		Reflect.deleteProperty(process.stdout, "isTTY");
	}
});

function conversationInfo(overrides: Partial<ConversationInfo> = {}): ConversationInfo {
	return {
		id: "test-session",
		cwd: process.cwd(),
		projectTrusted: true,
		sessionDir: join(tmpdir(), "volt-sessions"),
		persisted: true,
		defaultSessionDir: true,
		...overrides,
	};
}

describe("formatResumeCommand", () => {
	it("returns a concise local command for the default store", () => {
		expect(formatResumeCommand(conversationInfo())).toBe(`${APP_NAME} --session test-session`);
	});

	it("treats an alias of the launch directory as local", () => {
		const root = mkdtempSync(join(tmpdir(), "volt-resume-"));
		try {
			const cwd = join(root, "alias");
			symlinkSync(process.cwd(), cwd, process.platform === "win32" ? "junction" : "dir");
			expect(formatResumeCommand(conversationInfo({ cwd }))).toBe(`${APP_NAME} --session test-session`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("leaves safe non-default session dirs unquoted", () => {
		const sessionDir = posix.join("/", "tmp", "custom-volt-sessions");
		const info = conversationInfo({ sessionDir, defaultSessionDir: false });
		expect(formatResumeCommand(info)).toBe(`${APP_NAME} --session-dir ${sessionDir} --session test-session`);
	});

	it.each(["custom volt sessions", "custom volt's sessions"])("quotes a custom store named %s", (name) => {
		const info = conversationInfo({ sessionDir: join(tmpdir(), name), defaultSessionDir: false });
		const hint = formatResumeCommand(info)!;
		expect(hint).toContain(`${quotedPrefix}${APP_NAME} --session-dir '`);
		expect(parseResumeHint(hint, process.cwd())).toEqual({
			cwd: info.cwd,
			argv: [APP_NAME, "--session-dir", info.sessionDir, "--session", info.id],
		});
	});

	it("names the settings profile, quoted when needed", () => {
		const info = conversationInfo();
		expect(formatResumeCommand(info, "work")).toBe(`${APP_NAME} --profile work --session test-session`);
		expect(formatResumeCommand(info, "my work")).toBe(
			`${quotedPrefix}${APP_NAME} --profile 'my work' --session test-session`,
		);
		expect(formatResumeCommand(info, "")).toBe(`${APP_NAME} --session test-session`);
	});

	it("quotes the destination, profile and default store when leaving another project", ({ onTestFinished }) => {
		const cwd = mkdtempSync(join(tmpdir(), "Sam's project-"));
		onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
		const sessionDir = join(tmpdir(), "Sam's sessions");
		const profile = "Sam's work";
		const hint = formatResumeCommand(conversationInfo({ cwd, sessionDir }), profile)!;
		expect(hint).toMatch(/^(?:in Git Bash, )?from '.+', run /);
		expect(parseResumeHint(hint, process.cwd())).toEqual({
			cwd,
			argv: [APP_NAME, "--profile", profile, "--session-dir", sessionDir, "--session", "test-session"],
		});
	});

	it.each(["draft", "task.jsonl"])(
		"points to the picker here when a worker still reports the old folder of %s",
		(id) => {
			const previous = process.cwd();
			const root = mkdtempSync(join(tmpdir(), "volt-resume-"));
			try {
				const cwd = join(root, "old project");
				const renamed = join(root, "new project");
				const sessionDir = join(root, "Sam's sessions");
				const profile = "Sam's work";
				mkdirSync(cwd);
				renameSync(cwd, renamed);
				process.chdir(renamed);
				const hint = formatResumeCommand(conversationInfo({ id, cwd, sessionDir }), profile)!;
				expect(hint).not.toContain(cwd);
				const [command, instructions] = hint.split(" — ");
				const shell = process.platform === "win32" ? "in Git Bash, " : "";
				expect(command).toContain(`${shell}from the current folder, run ${APP_NAME} -r `);
				expect(parseResumeHint(command.replace("from the current folder, ", ""), process.cwd())).toEqual({
					cwd: process.cwd(),
					argv: [APP_NAME, "-r", "--profile", profile, "--session-dir", sessionDir],
				});
				expect(instructions).toBe(`switch to All (Tab) and search for "${id}" (include the quotes).`);
			} finally {
				process.chdir(previous);
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("identifies Git Bash on Windows and preserves backslashes and apostrophes", () => {
		const cwd = win32.join("C:\\", "Sam's project");
		const sessionDir = win32.join("D:\\", "Sam's sessions");
		const profile = "Sam's work";
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
		vi.mocked(existsSync).mockReturnValueOnce(true);
		const hint = formatResumeCommand(conversationInfo({ cwd, sessionDir, id: "task.jsonl" }), profile)!;
		expect(hint).toBe(
			`in Git Bash, from 'C:\\Sam'\\''s project', run ${APP_NAME} --profile 'Sam'\\''s work' --session-dir 'D:\\Sam'\\''s sessions' --session-id task.jsonl`,
		);
		expect(formatResumeCommand(conversationInfo(), profile)).toBe(
			`in Git Bash, run ${APP_NAME} --profile 'Sam'\\''s work' --session test-session`,
		);
		if (originalPlatform) Object.defineProperty(process, "platform", originalPlatform);
		expect(parseResumeHint(hint, process.cwd())).toEqual({
			cwd,
			argv: [APP_NAME, "--profile", profile, "--session-dir", sessionDir, "--session-id", "task.jsonl"],
		});
	});

	it("shows controls as visible text rather than terminal sequences or line breaks", () => {
		const info = conversationInfo({
			cwd: join(tmpdir(), "bad\x1b]0;title\x07"),
			sessionDir: join(tmpdir(), "a\r\nb\u009b"),
		});
		vi.mocked(existsSync).mockReturnValueOnce(true);
		const hint = formatResumeCommand(info, "work\u2028here")!;
		expect(hint).not.toMatch(/[\p{Cc}\p{Zl}\p{Zp}]/u);
		expect(hint).toContain("bad\\u001b]0;title\\u0007");
		expect(hint).toContain("a\\u000d\\u000ab\\u009b");
		expect(hint).toContain("work\\u2028here");
	});

	it("returns undefined when stdout is not a TTY", () => {
		Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
		expect(formatResumeCommand(conversationInfo())).toBeUndefined();
	});

	it("returns undefined for in-memory sessions", () => {
		expect(formatResumeCommand(conversationInfo({ persisted: false }))).toBeUndefined();
	});
});
