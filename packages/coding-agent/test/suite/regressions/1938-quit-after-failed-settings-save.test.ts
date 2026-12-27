// Regression: https://github.com/volt-hq/Volt/issues/1938
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TuiMode } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { VERSION } from "../../../src/config.ts";
import type { SettingsManager } from "../../../src/core/settings-manager.ts";
import type { TuiSettingsScope } from "../../../src/modes/interactive/interactive-mode.ts";
import { runInTerminalView } from "../../../src/modes/interactive/terminal-host.ts";
import type { TerminalView } from "../../../src/modes/interactive/terminal-view.ts";
import { createCliDirs } from "../../cli-process.ts";
import { choose, createTuiHarness, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

const BROKEN = '{"theme":INVALID_1938}';
const READABLE = JSON.stringify({ lastChangelogVersion: VERSION, profiles: { work: {} } });
const WORK = '{"defaultProfile":"work","profiles":{"work":{}}}';
const BLOCKED = "Host global settings could not be loaded; repair them and reload";
const INVALID = "Unexpected token in JSON";

type ModeAccess = {
	settingsManager: SettingsManager;
	settingsScope: TuiSettingsScope;
	shutdown(options: { fromSignal: boolean }): Promise<void>;
};

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

/** Drive the real editor and shutdown, recording only output outside the renderer. Return the final file bytes. */
async function checkQuit(
	options: {
		tuiMode: TuiMode;
		target: "shared" | "direct";
		initial: string;
		via: "Ctrl+D" | "/quit" | "signal" | "leave running";
		failure?: string;
	},
	edit: (tui: TuiModeFixture, file: string) => Promise<void>,
): Promise<string> {
	const { tuiMode, target, initial, via, failure } = options;
	const home = createCliDirs().root;
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("VOLT_OFFLINE", "1");
	vi.stubEnv("VOLT_PROFILE", undefined);
	const harness = await createTuiHarness({
		beforeCreate: (manager) => writeFileSync(join(manager.getCwd(), "settings.json"), initial),
	});
	const file = join(harness.tempDir, "settings.json");
	const events: string[] = [];
	const view: TerminalView = {
		terminal: new VirtualTerminal(),
		env: process.env,
		disconnected: new AbortController().signal,
		finished: Promise.resolve(),
		finish: (status) => events.push(`finish ${status}`),
		foreground: async () => "failed",
	};
	const run = async () => {
		try {
			const tui = await harness.startMode({ tuiMode, columns: 200, rows: 50 });
			const access = tui.mode as unknown as ModeAccess;
			await edit(tui, file);
			if (via === "leave running") {
				Object.assign(harness.connector, { runsInBackground: true });
				await harness.startup.session.sessionWriter.appendPlanningState({
					mode: "build",
					plan: null,
					goal: {
						id: "goal",
						sessionId: harness.startup.id,
						objective: "Keep working",
						status: "active",
						items: [],
						assumptions: [],
						checks: 0,
					},
				});
				await vi.waitFor(() => expect(tui.store.state.planning?.goal?.status).toBe("active"));
			}

			const sessionId = tui.store.conversation;
			const dispose = harness.connector.dispose.bind(harness.connector);
			vi.spyOn(harness.connector, "dispose").mockImplementation(async (options) => {
				await dispose(options);
				events.push("disposed");
			});
			vi.spyOn(tui.terminal, "drainInput").mockImplementation(async () => {
				events.push("drain");
			});
			const stop = tui.terminal.stop.bind(tui.terminal);
			vi.spyOn(tui.terminal, "stop").mockImplementation(() => {
				stop();
				events.push("stopped");
			});
			const remember = vi.spyOn(access.settingsManager, "rememberActiveProfile");
			const flush = vi.spyOn(access.settingsManager, "flush");
			vi.spyOn(view.terminal, "write").mockImplementation((text) => events.push(`view: ${text}`));
			// A redirected stderr may still be draining after stdout's write callback runs.
			vi.spyOn(process.stderr, "write").mockImplementation((text, ...args: unknown[]) => {
				if (text) events.push(`stderr: ${text}`);
				const done = args.at(-1);
				if (typeof done === "function")
					setImmediate(() => {
						events.push("stderr flushed");
						done();
					});
				return false;
			});
			vi.spyOn(process.stdout, "write").mockImplementation((text, ...args: unknown[]) => {
				if (text) events.push(`stdout: ${text}`);
				const done = args.at(-1);
				if (typeof done === "function")
					queueMicrotask(() => {
						events.push("stdout flushed");
						done();
					});
				return true;
			});
			vi.spyOn(process, "exit").mockImplementation((status) => {
				events.push(`exit ${status}`);
				return undefined as never;
			});

			if (via === "Ctrl+D") {
				tui.terminal.sendInput("\x04");
				await vi.waitFor(() => expect(events.at(-1)).toMatch(/^(finish|exit) /));
			} else if (via === "signal") {
				await Promise.all([access.shutdown({ fromSignal: true }), access.shutdown({ fromSignal: true })]);
			} else {
				const quitting = tui.submit("/quit");
				if (via === "leave running") await choose(tui, "Leave running in background");
				await quitting;
			}
			await access.shutdown({ fromSignal: true });

			const shared = target === "shared";
			const status = failure === undefined ? 0 : 1;
			const expected = via === "signal" ? ["disposed", "drain", "stopped"] : ["drain", "stopped", "disposed"];
			const output = shared ? "view" : "stdout";
			if (via === "leave running")
				expected.push(expect.stringMatching(/^view: .*The goal keeps running in the background\./));
			if (via !== "signal" && (shared || process.stdout.isTTY)) {
				expected.push(
					expect.stringMatching(new RegExp(`^${output}: .*To resume this session:.*--session ${sessionId}`)),
				);
			}
			if (failure !== undefined) {
				const diagnostic = `Volt could not save settings: ${failure}`;
				expected.push(shared ? `view: ${diagnostic}\r\n` : `stderr: ${diagnostic}\n`);
			}
			if (shared) expected.push(`finish ${status}`);
			else {
				expected.push("stdout flushed");
				if (failure !== undefined) expected.push("stderr flushed");
				expected.push(`exit ${status}`);
			}
			expect([...events]).toEqual(expected);
			expect(remember).toHaveBeenCalledOnce();
			expect(flush).toHaveBeenCalledTimes(remember.mock.results[0]?.type === "throw" ? 0 : 1);
			return readFileSync(file, "utf8");
		} finally {
			await harness.cleanup();
		}
	};
	return target === "shared" ? runInTerminalView(view, run) : run();
}

async function toggle(tui: TuiModeFixture): Promise<void> {
	const mode = tui.ui.mode;
	tui.terminal.sendInput("\x14");
	await waitForScreen(tui, "Thinking blocks: hidden");
	// In regular mode with scrollback, Ctrl+T opens the transcript. Return to the empty editor.
	if (tui.ui.mode !== mode) tui.terminal.sendInput("\x1b");
}

function writeInvalidProjectDefault(tui: TuiModeFixture): string {
	const { cwd, projectTrusted } = (tui.mode as unknown as ModeAccess).settingsScope;
	expect(projectTrusted).toBe(true);
	mkdirSync(join(cwd, ".volt"), { recursive: true });
	const project = join(cwd, ".volt", "settings.json");
	writeFileSync(project, '{"defaultProfile":1}');
	return project;
}

async function switchToWork(tui: TuiModeFixture): Promise<void> {
	await tui.submit("/profile work");
	await waitForScreen(tui, "Profile: work.");
	expect((await tui.store.client.query("settings")).profile).toBe("work");
	const access = tui.mode as unknown as ModeAccess;
	await vi.waitFor(() => expect(access.settingsScope.profile).toBe("work"));
	expect(access.settingsManager.getActiveProfile()).toBe("work");
}

async function repair(tui: TuiModeFixture, file: string, settings: string): Promise<void> {
	await toggle(tui);
	await expect((tui.mode as unknown as ModeAccess).settingsManager.flush()).rejects.toThrow(BLOCKED);
	writeFileSync(file, settings);
	await tui.submit("/reload");
	await waitForScreen(tui, "Reloaded keybindings");
	expect((await tui.store.client.query("settings")).profile).toBe(settings === WORK ? "work" : "");
}

describe.each(["regular", "fullscreen"] as const)("#1938 quitting after a settings save (%s)", (tuiMode) => {
	it.each([
		{ via: "Ctrl+D", target: "shared" },
		{ via: "/quit", target: "direct" },
		{ via: "signal", target: "shared" },
		{ via: "signal", target: "direct" },
		{ via: "leave running", target: "shared" },
	] as const)("reports a blocked Ctrl+T save once on $via ($target)", async ({ via, target }) => {
		const final = await checkQuit({ tuiMode, via, target, initial: BROKEN, failure: BLOCKED }, toggle);
		expect(final).toBe(BROKEN);
	});

	it.each(["{}", WORK])("retains the failed toggle across repair to %s and /reload", async (settings) => {
		const final = await checkQuit(
			{ tuiMode, via: "/quit", target: "shared", initial: BROKEN, failure: BLOCKED },
			(tui, file) => repair(tui, file, settings),
		);
		expect(final).toBe(settings);
	});

	it("reports a failed Quiet startup change without quoting malformed settings", async () => {
		const final = await checkQuit(
			{ tuiMode, via: "/quit", target: "direct", initial: READABLE, failure: INVALID },
			async (tui, file) => {
				writeFileSync(file, BROKEN);
				await tui.submit("/settings");
				tui.terminal.sendInput("Quiet");
				await waitForScreen(tui, "Quiet startup");
				tui.terminal.sendInput("\r");
				tui.terminal.sendInput("\x1b");
			},
		);
		expect(final).toBe(BROKEN);
	});

	it("reports a failed exit-time profile save after switching profiles", async () => {
		const final = await checkQuit(
			{ tuiMode, via: "/quit", target: "shared", initial: READABLE, failure: INVALID },
			async (tui, file) => {
				await switchToWork(tui);
				writeFileSync(file, BROKEN);
			},
		);
		expect(final).toBe(BROKEN);
	});

	it("follows /profile work despite a malformed project default and saves under work", async () => {
		const final = await checkQuit({ tuiMode, via: "/quit", target: "direct", initial: READABLE }, async (tui) => {
			expect((tui.mode as unknown as ModeAccess).settingsScope.profile).toBeUndefined();
			const project = writeInvalidProjectDefault(tui);
			await switchToWork(tui);
			await toggle(tui);
			expect(readFileSync(project, "utf8")).toBe('{"defaultProfile":1}');
		});
		expect(JSON.parse(final)).toEqual({
			lastChangelogVersion: VERSION,
			defaultProfile: "work",
			profiles: { work: { hideThinkingBlock: true } },
		});
	});

	it("follows /clear back to no profile after repairing a malformed project default", async () => {
		const final = await checkQuit({ tuiMode, via: "/quit", target: "direct", initial: READABLE }, async (tui) => {
			const access = tui.mode as unknown as ModeAccess;
			await switchToWork(tui);
			const project = writeInvalidProjectDefault(tui);
			await tui.submit("/reload");
			await waitForScreen(tui, "Reloaded keybindings");
			expect(access.settingsManager.getProjectSettings().defaultProfile).toBe(1);
			expect(access.settingsManager.getActiveProfile()).toBe("work");

			writeFileSync(project, "{}");
			await tui.submit("/clear");
			await waitForScreen(tui, "New session started");
			expect((await tui.store.client.query("settings")).profile).toBe("");
			await vi.waitFor(() => expect(access.settingsScope.profile).toBeUndefined());
			expect(access.settingsManager.getActiveProfile()).toBeUndefined();
			await toggle(tui);
			expect(readFileSync(project, "utf8")).toBe("{}");
		});
		expect(JSON.parse(final)).toEqual({ ...JSON.parse(READABLE), hideThinkingBlock: true });
	});

	it("strips terminal controls from a synchronous profile save failure", async () => {
		await checkQuit(
			{ tuiMode, via: "signal", target: "shared", initial: READABLE, failure: "Disk full" },
			async (tui) => {
				vi.spyOn((tui.mode as unknown as ModeAccess).settingsManager, "rememberActiveProfile").mockImplementation(
					() => {
						throw new Error("\x1b[31mDisk full\x1b[0m\x1b]0;INVALID_1938\x07");
					},
				);
			},
		);
	});

	it("quits successfully after a saved toggle", async () => {
		const final = await checkQuit({ tuiMode, via: "/quit", target: "direct", initial: READABLE }, toggle);
		expect(JSON.parse(final).hideThinkingBlock).toBe(true);
	});

	it.each(["{}", WORK])("recovers on the next successful toggle after repair to %s", async (settings) => {
		const final = await checkQuit({ tuiMode, via: "/quit", target: "shared", initial: BROKEN }, async (tui, file) => {
			await repair(tui, file, settings);
			await toggle(tui);
		});
		expect(JSON.parse(final)).toEqual(
			settings === WORK
				? { defaultProfile: "work", profiles: { work: { hideThinkingBlock: true } } }
				: { hideThinkingBlock: true },
		);
	});
});
