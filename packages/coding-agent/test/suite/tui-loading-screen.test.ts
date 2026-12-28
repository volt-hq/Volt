/**
 * The TUI's full-screen loading animation: it shows from startup until the
 * conversation does, and covers the conversation while the TUI moves to a new
 * session (`/clear`) and while it reloads (`/reload`), animating meanwhile.
 * The conversation shows again once the load ended.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Component, createRenderFrame, setKeybindings } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import type { ConversationConnector } from "../../src/client/conversation-connector.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { getCurrentThemeName, stopThemeWatcher } from "../../src/core/theme/runtime.ts";
import { createInteractiveTui, InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import type * as ToolsManager from "../../src/utils/tools-manager.ts";
import { createCliDirs } from "../cli-process.ts";
import {
	createTuiHarness,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "./tui-harness.ts";

// Startup looks for fd and rg, and downloads them where they are missing.
vi.mock("../../src/utils/tools-manager.ts", async (importOriginal) => ({
	...(await importOriginal<typeof ToolsManager>()),
	ensureTool: vi.fn(async () => undefined),
}));

type ModeAccess = {
	editor: Component & { getText(): string };
	showLoadingScreen(message: string, focus: Component): (focus?: Component) => Promise<void>;
	showExtensionSelector(title: string, options: string[]): Promise<string | undefined>;
};

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};
const EDITOR_PLACEHOLDER = "Type a request or / for commands";
const BOLT = /[\u2801-\u28ff]/;

const harnesses: TuiHarness[] = [];
/** The modes a test started itself, through `init` as the volt CLI starts one. */
const modes: InteractiveMode[] = [];

afterEach(async () => {
	for (const mode of modes.splice(0)) {
		mode.stop("resume-hint");
		stopThemeWatcher();
		setKeybindings(new KeybindingsManager());
	}
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

async function start(
	tuiMode: "regular" | "fullscreen",
	columns = 100,
	rows = 30,
): Promise<{ harness: TuiHarness; tui: TuiModeFixture }> {
	const harness = await createTuiHarness({ globalSettings: SETTINGS });
	harnesses.push(harness);
	return { harness, tui: await harness.startMode({ tuiMode, columns, rows }) };
}

/** A mode over the harness's connector that starts through `init`, as the volt CLI starts the TUI. */
async function startup(
	tuiMode: "regular" | "fullscreen",
	options: TuiHarnessOptions = {},
): Promise<{
	harness: TuiHarness;
	mode: InteractiveMode;
	terminal: VirtualTerminal;
	/** The terminal's visible rows once it rendered. */
	shown(): Promise<string>;
}> {
	const harness = await createTuiHarness({ globalSettings: SETTINGS, ...options });
	harnesses.push(harness);
	vi.stubEnv("VOLT_CODING_AGENT_DIR", harness.tempDir);
	const mode = new InteractiveMode(harness.connector, {
		tuiMode,
		settingsScope: {
			cwd: harness.startup.cwd,
			projectTrusted: harness.startup.session.settingsManager.isProjectTrusted(),
		},
	});
	modes.push(mode);
	const terminal = new VirtualTerminal(100, 30);
	(mode as unknown as { renderer: unknown }).renderer = createInteractiveTui({
		tuiMode,
		showHardwareCursor: false,
		logDirectory: harness.tempDir,
		terminal,
	});
	const shown = async (): Promise<string> => {
		await terminal.waitForRender();
		return terminal.getViewport().join("\n");
	};
	return { harness, mode, terminal, shown };
}

/** Keep the conversation from opening or failing until the user has typed on the startup screen. */
async function startWithDraft(
	{ harness, mode, terminal, shown }: Awaited<ReturnType<typeof startup>>,
	draft: string,
	failure?: Error,
): Promise<void> {
	const open = harness.connector.open.bind(harness.connector);
	vi.spyOn(harness.connector, "open").mockImplementationOnce(async (...opening) => {
		await vi.waitFor(async () => {
			const loading = await shown();
			expect(loading).toContain("Starting Volt");
			expect(loading).toMatch(BOLT);
			expect(loading).not.toContain(EDITOR_PLACEHOLDER);
		});
		terminal.sendInput(draft);
		if (failure) throw failure;
		return open(...opening);
	});
	await mode.init();
}

describe("the TUI's loading screen", () => {
	it.each(["regular", "fullscreen"] as const)(
		"shows from startup until the conversation does, keeping what is typed meanwhile (%s)",
		async (tuiMode) => {
			const fixture = await startup(tuiMode);
			await startWithDraft(fixture, "typed early");

			await vi.waitFor(
				async () => {
					const conversation = await fixture.shown();
					expect(conversation).toContain("typed early");
					expect(conversation).not.toContain("Starting Volt");
					expect(conversation).not.toMatch(BOLT);
				},
				{ timeout: 5_000 },
			);
		},
	);

	it("applies the detected theme without saving over broken global settings and reports the file once (#1884)", async () => {
		const home = createCliDirs().root;
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv("COLORFGBG", "0;15");
		const broken = '{"theme":';
		const { harness, mode, terminal, shown } = await startup("regular", {
			beforeCreate: (manager) => writeFileSync(join(manager.getCwd(), "settings.json"), broken),
		});
		terminal.resize(200, 50);
		await mode.init();
		await vi.waitFor(async () => expect(await shown()).toContain(EDITOR_PLACEHOLDER), { timeout: 5_000 });
		const path = join(harness.tempDir, "settings.json");
		const output = terminal.getScrollBuffer().join("\n");
		expect(output.split("settings.json error: Unexpected end of JSON input")).toHaveLength(2);
		expect(output.split(`File: ${path}`)).toHaveLength(2);
		expect(getCurrentThemeName()).toBe("light");
		expect(readFileSync(path, "utf8")).toBe(broken);
	});

	it("reports the settings error once when the daemon cannot start and returns the draft (#1884)", async () => {
		const fixture = await startup("regular");
		const { harness, terminal } = fixture;
		terminal.resize(200, 50);
		const reason = "Expected double-quoted property name in JSON";
		const path = join(harness.tempDir, "settings.json");
		const message = `The Volt daemon does not start. settings.json error: ${reason}\n\nFile: ${path}`;
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		vi.spyOn(process, "exit").mockImplementation((code) => {
			throw new Error(`exit ${code}`);
		});

		await expect(startWithDraft(fixture, "unsent draft", new Error(message))).rejects.toThrow("exit 1");
		await terminal.flush();
		const written = stderr.mock.calls.map(([chunk]) => chunk).join("");
		expect(written).toContain(`Volt could not open its conversation: ${message}\n`);
		expect(written).toContain("Unsent input (not submitted before volt exited):\nunsent draft\n");
		const output = [...terminal.getScrollBuffer(), written].join("\n");
		expect(output.split(reason)).toHaveLength(2);
		expect(output.split(path)).toHaveLength(2);
	});

	it("stays at startup until the conversation's host finished starting, showing what it waits for", async () => {
		const { harness, mode, shown } = await startup("regular");
		// A daemon serves the TUI before it finished starting: its connector says when it has.
		const hostStarted = Promise.withResolvers<void>();
		(harness.connector as ConversationConnector).started = async (options) => {
			options?.onStatus?.("Starting the Volt daemon's phone transport");
			await hostStarted.promise;
			options?.onStatus?.(undefined);
		};

		// The conversation is ready, and the screen's own minimum has long passed.
		await mode.init();
		await new Promise((resolve) => setTimeout(resolve, 1_500));
		const waiting = await shown();
		expect(waiting).toMatch(BOLT);
		expect(waiting).toContain("Starting Volt");
		expect(waiting).toContain("Starting the Volt daemon's phone transport...");
		expect(waiting).not.toContain(EDITOR_PLACEHOLDER);

		hostStarted.resolve();
		await vi.waitFor(async () => {
			const conversation = await shown();
			expect(conversation).toContain(EDITOR_PLACEHOLDER);
			expect(conversation).not.toContain("Starting the Volt daemon's phone transport");
			expect(conversation).not.toMatch(BOLT);
		});
	});

	it.each<{ cause: string; options: TuiHarnessOptions; shows: string }>([
		{
			cause: "an extension sets a theme as the session starts",
			options: { extension: (volt) => volt.on("session_start", (_event, ctx) => void ctx.ui.setTheme("light")) },
			shows: "light",
		},
		{
			cause: "the theme in the settings cannot be loaded",
			options: { globalSettings: { ...SETTINGS, theme: "no-such-theme" } },
			shows: "dark",
		},
	])("leaves what the shell printed in the terminal's scrollback when $cause", async ({ options, shows }) => {
		const { harness, mode, terminal, shown } = await startup("regular", options);
		terminal.write("printed by the shell\r\n");
		// The loading screen shows before a daemon has opened the conversation.
		const open = harness.connector.open.bind(harness.connector);
		vi.spyOn(harness.connector, "open").mockImplementation(async (...opening) => {
			await vi.waitFor(async () => expect(await shown()).toContain("Starting Volt"));
			return open(...opening);
		});

		await mode.init();
		await vi.waitFor(async () => expect(await shown()).toContain(EDITOR_PLACEHOLDER), { timeout: 5_000 });
		expect(terminal.getScrollBuffer().filter((row) => row === "printed by the shell")).toHaveLength(1);
		expect(getCurrentThemeName()).toBe(shows);
	});

	it.each(["regular", "fullscreen"] as const)(
		"covers the conversation while /clear moves to a new session (%s)",
		async (tuiMode) => {
			const { tui } = await start(tuiMode);
			await waitForScreen(tui, EDITOR_PLACEHOLDER);
			const before = tui.store.conversation;

			const cleared = tui.submit("/clear");
			const loading = await waitForScreen(tui, "Starting a new session");
			expect(loading).toMatch(BOLT);
			expect(loading).not.toContain(EDITOR_PLACEHOLDER);
			expect(tui.terminal.getViewport()).toHaveLength(30);

			await cleared;
			const shown = await waitForScreen(tui, "New session started", EDITOR_PLACEHOLDER);
			expect(shown).not.toContain("Starting a new session");
			expect(shown).not.toMatch(BOLT);
			expect(tui.store.conversation).not.toBe(before);
		},
	);

	it.each(["regular", "fullscreen"] as const)(
		"animates through /reload at 60×16, accepting input only after it finishes (%s, #2049)",
		async (tuiMode) => {
			vi.stubEnv("REDUCE_MOTION", undefined);
			const { harness, tui } = await start(tuiMode, 60, 16);
			const access = tui.mode as unknown as ModeAccess;
			const entered = Promise.withResolvers<void>();
			const released = Promise.withResolvers<void>();
			vi.spyOn(harness.startup.session, "reload").mockImplementation(async () => {
				entered.resolve();
				await released.promise;
			});

			const renderBolt = async () => {
				tui.ui.renderNow();
				await tui.terminal.flush();
				const rows = tui.terminal.getViewport();
				expect(rows.filter((row) => row && !BOLT.test(row))).toEqual([
					"Reloading keybindings, extensions, skills, prompts, themes..",
				]);
				const bolt = rows.filter((row) => BOLT.test(row));
				expect(bolt.length).toBeGreaterThan(0);
				return bolt;
			};
			let now = performance.now();
			vi.spyOn(performance, "now").mockImplementation(() => now);
			const reloading = tui.submit("/reload");
			try {
				await entered.promise;
				const first = await renderBolt();
				now += 650; // Loading starts 350 ms into the loop; the reported pulse frame is at 1000 ms.
				expect(await renderBolt()).not.toEqual(first);
				tui.terminal.sendInput("typed while reloading");
				await tui.terminal.waitForRender();
				expect(access.editor.getText()).toBe("");
			} finally {
				released.resolve();
				await reloading;
			}
			const shown = await waitForScreen(
				tui,
				"Reloaded keybindings, extensions, skills, prompts, themes",
				EDITOR_PLACEHOLDER,
			);
			expect(shown).not.toMatch(BOLT);
			tui.terminal.sendInput("draft after reload");
			await waitForScreen(tui, "draft after reload");
		},
	);

	it("still rejects a line that grows beyond the regular terminal width (#2049)", async () => {
		const terminal = new VirtualTerminal(60, 16);
		const ui = createInteractiveTui({
			tuiMode: "regular",
			showHardwareCursor: false,
			logDirectory: createCliDirs().root,
			terminal,
		});
		let line = "x".repeat(60);
		ui.addChild({ render: () => createRenderFrame([line]), invalidate() {} });
		ui.start();
		try {
			ui.renderNow();
			expect(await terminal.flushAndGetViewport()).toContain(line);
			line += "x";
			expect(() => ui.renderNow()).toThrow("exceeds terminal width (61 > 60)");
		} finally {
			ui.stop();
		}
	});

	it("does not stay on the main screen when the TUI stops while it shows", async () => {
		const { tui } = await start("regular");
		const access = tui.mode as unknown as ModeAccess;
		void access.showLoadingScreen("Loading a while", access.editor);
		expect(await waitForScreen(tui, "Loading a while")).toMatch(BOLT);

		tui.mode.stop("resume-hint");
		await tui.terminal.flush();
		const left = tui.screen();
		expect(left).toContain(EDITOR_PLACEHOLDER);
		expect(left).not.toContain("Loading a while");
		expect(left).not.toMatch(BOLT);
	});

	it("leaves a dialog that opened over it, which returns to the conversation once the load ended", async () => {
		const { tui } = await start("regular");
		const access = tui.mode as unknown as ModeAccess;
		const loaded = access.showLoadingScreen("Loading a while", access.editor);
		await waitForScreen(tui, "Loading a while");

		const answer = access.showExtensionSelector("Pick one", ["first", "second"]);
		const asked = await waitForScreen(tui, "Pick one", "first", "second");
		expect(asked).not.toContain("Loading a while");
		await loaded();
		expect(await waitForScreen(tui, "Pick one")).not.toContain(EDITOR_PLACEHOLDER);

		tui.terminal.sendInput("\r");
		expect(await answer).toBe("first");
		const shown = await waitForScreen(tui, EDITOR_PLACEHOLDER);
		expect(shown).not.toContain("Loading a while");
		expect(shown).not.toMatch(BOLT);
	});
});
