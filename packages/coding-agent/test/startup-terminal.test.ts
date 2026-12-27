import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostResponse } from "@hansjm10/volt-protocol";
import type * as VoltTui from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { flushTuiProfiles } from "../../tui/src/tui-profile.ts";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { selectConfig } from "../src/cli/config-selector.ts";
import { selectSession } from "../src/cli/session-picker.ts";
import { StartupTerminal, showFirstTimeSetup } from "../src/cli/startup-ui.ts";
import { answerHostPrompt } from "../src/client/host-prompt.ts";
import { ENV_AGENT_DIR, getAgentDir } from "../src/config.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";
import { HOST_PROMPT_CASES } from "./utilities/host-prompt-cases.ts";

interface RecordingTerminal extends VirtualTerminal {
	readonly index: number;
	started: boolean;
	stopped: boolean;
}

/** Every terminal a startup prompt takes, in order, and when each started and stopped. */
const { terminals, events } = vi.hoisted(() => ({ terminals: [] as RecordingTerminal[], events: [] as string[] }));

vi.mock("@hansjm10/volt-tui", async (importOriginal) => ({
	...(await importOriginal<typeof VoltTui>()),
	ProcessTerminal: class extends VirtualTerminal implements RecordingTerminal {
		readonly index = terminals.length;
		started = false;
		stopped = false;

		constructor() {
			super();
			terminals.push(this);
		}

		override start(onInput: (data: string) => void, onResize: () => void): void {
			this.started = true;
			events.push(`start ${this.index}`);
			super.start(onInput, onResize);
		}

		override stop(): void {
			this.stopped = true;
			events.push(`stop ${this.index}`);
			super.stop();
		}
	},
}));

const ENTER = "\r";
const ESCAPE = "\x1b";

function createTerminal(): StartupTerminal {
	return new StartupTerminal(SettingsManager.inMemory());
}

/** Wait until the `index`th terminal shows a prompt. */
async function shown(index: number): Promise<RecordingTerminal> {
	await vi.waitFor(() => expect(terminals[index]?.started).toBe(true));
	return terminals[index] as RecordingTerminal;
}

afterEach(() => {
	terminals.length = 0;
	events.length = 0;
});

const DISMISSED = { kind: "dismissed" };

it("writes startup prompt, resume and config profiles to the same expanded agent directory", async () => {
	const cwd = process.cwd();
	const root = mkdtempSync(join(tmpdir(), "volt-startup-profile-"));
	try {
		process.chdir(root);
		vi.stubEnv("HOME", root);
		vi.stubEnv("USERPROFILE", root);
		vi.stubEnv(ENV_AGENT_DIR, "~/volt");
		vi.stubEnv("VOLT_TUI_PROFILE", "1");
		const agentDir = getAgentDir();
		expect(agentDir).toBe(join(root, "volt"));

		const terminal = createTerminal();
		const prompt = terminal.select("Pick", ["Only"]);
		(await shown(0)).sendInput(ENTER);
		await prompt;
		await terminal.dispose();

		const resume = selectSession(
			async () => [],
			async () => [],
			undefined,
			root,
		);
		(await shown(1)).sendInput(ESCAPE);
		await resume;

		const config = selectConfig({
			resolvedPaths: { extensions: [], skills: [], prompts: [], themes: [] },
			settingsManager: SettingsManager.inMemory(),
			cwd: root,
			agentDir,
		});
		(await shown(2)).sendInput(ESCAPE);
		await config;
		await flushTuiProfiles();

		expect(existsSync(join(root, "~"))).toBe(false);
		const profile = readFileSync(join(agentDir, `tui-profile-${process.pid}.jsonl`), "utf8");
		expect(profile.trim().split("\n").length).toBeGreaterThanOrEqual(3);
	} finally {
		process.chdir(cwd);
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	}
});

describe("showFirstTimeSetup", () => {
	it.each(["theme", "analytics", "success", "cancel"])("stops before settling: %s", async (outcome) => {
		const storage = new InMemorySettingsStorage();
		const withLock = storage.withLock.bind(storage);
		const writes = vi.spyOn(storage, "withLock").mockImplementation((scope, update) => {
			const field = writes.mock.calls.length === 1 ? "theme" : "analytics";
			if (outcome === field) throw new Error(`${field} save failed`);
			withLock(scope, update);
		});
		const setup = showFirstTimeSetup(SettingsManager.fromStorage(storage));
		const terminal = await shown(0);
		await vi.waitFor(() => expect(terminal.getViewport().join("\n")).toContain("Pick a theme."));
		if (outcome === "cancel") {
			terminal.sendInput(ESCAPE);
		} else {
			terminal.sendInput("\x1b[B"); // Light
			terminal.sendInput(ENTER);
			await vi.waitFor(() => expect(terminal.getViewport().join("\n")).toContain("Share anonymous usage data"));
			terminal.sendInput(ENTER);
		}
		if (outcome === "success" || outcome === "cancel") await setup;
		else await expect(setup).rejects.toThrow(`${outcome} save failed`);
		expect(events).toEqual(["start 0", "stop 0"]);
		expect(writes).toHaveBeenCalledTimes(outcome === "cancel" ? 0 : 2);
		const saved = SettingsManager.fromStorage(storage);
		expect(saved.getTheme()).toBe(outcome === "success" || outcome === "analytics" ? "light" : undefined);
		expect(saved.getEnableAnalytics()).toBe(outcome === "success" || outcome === "theme");
	});
});

describe("StartupTerminal", () => {
	it("resolves the label picked, a cancel, and frees the terminal on dispose", async () => {
		const terminal = createTerminal();
		const answer = terminal.select("Pick", ["First", "Second"]);
		(await shown(0)).sendInput(ENTER);
		await expect(answer).resolves.toEqual({ kind: "answered", value: "First" });
		const cancelled = terminal.input("Name");
		(await shown(1)).sendInput(ESCAPE);
		await expect(cancelled).resolves.toEqual({ kind: "cancelled" });
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0", "start 1", "stop 1"]);
	});

	it("dismisses a prompt whose signal aborts, and never shows one whose signal already aborted", async () => {
		const terminal = createTerminal();
		const question = new AbortController();
		const answer = terminal.select("Pick", ["Only"], { signal: question.signal });
		await shown(0);
		question.abort();
		await expect(answer).resolves.toEqual(DISMISSED);

		await expect(terminal.input("Name", undefined, { signal: AbortSignal.abort() })).resolves.toEqual(DISMISSED);
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0"]);
	});

	it("cancels a prompt once its timeout passes", async () => {
		const terminal = createTerminal();
		await expect(terminal.input("Name", undefined, { timeout: 50 })).resolves.toEqual({ kind: "cancelled" });
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0"]);
	});

	it("shows a newer prompt in place of the shown one, only once its terminal stopped", async () => {
		const terminal = createTerminal();
		const first = terminal.select("First", ["A"]);
		await shown(0);
		const second = terminal.select("Second", ["B"]);
		await expect(first).resolves.toEqual(DISMISSED);
		(await shown(1)).sendInput(ENTER);
		await expect(second).resolves.toEqual({ kind: "answered", value: "B" });
		await terminal.dispose();
		expect(events).toEqual(["start 0", "stop 0", "start 1", "stop 1"]);
	});

	it("ends the shown prompt on dispose and resolves once the terminal is free", async () => {
		const terminal = createTerminal();
		const answer = terminal.select("Pick", ["Only"]);
		const ui = await shown(0);
		await terminal.dispose();
		expect(ui.stopped).toBe(true);
		await expect(answer).resolves.toEqual(DISMISSED);
		await expect(terminal.select("Later", ["Only"])).resolves.toEqual(DISMISSED);
		expect(terminals).toHaveLength(1);
	});
});

describe("host prompts on the startup terminal", () => {
	it("answers each prompt as the TUI answers it (test/suite/tui-open-questions.test.ts)", async () => {
		const terminal = createTerminal();
		const answers: Array<HostResponse | undefined> = [];
		for (const [index, prompt] of HOST_PROMPT_CASES.entries()) {
			const question = new AbortController();
			const answer = answerHostPrompt(terminal, prompt.request, question.signal);
			const ui = await shown(index);
			if (prompt.abort === true) question.abort();
			for (const key of prompt.keys) ui.sendInput(key);
			answers.push(await answer);
		}
		await terminal.dispose();
		expect(answers).toEqual(HOST_PROMPT_CASES.map((prompt) => prompt.expected));
		expect(terminals.every((ui) => ui.stopped)).toBe(true);
	}, 30_000);
});
