/**
 * The TUI reads its own display settings, themes, and startup notices
 * through its protocol client (architecture rewrite Phase 6, slice 10): its
 * settings where the conversation it shows runs (`conversation_info`'s cwd
 * and project trust, the `settings` profile), following a move into another
 * project and a profile switch; the themes the `resources` query lists; and
 * the model scope under the startup header. Its host closes the language
 * server traces of its conversations as the process exits.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueryResult } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager, type SessionReference } from "../../src/core/session-manager.ts";
import type { SettingsManager } from "../../src/core/settings-manager.ts";
import { getCurrentThemeName } from "../../src/core/theme/runtime.ts";
import type { TuiSettingsScope } from "../../src/modes/interactive/interactive-mode.ts";
import { createTuiHarness, type TuiHarness, type TuiHarnessOptions, waitForScreen } from "./tui-harness.ts";

type ModeAccess = {
	settingsManager: SettingsManager;
	settingsScope: TuiSettingsScope;
	showModelScope(catalog: QueryResult<"models"> | undefined): void;
};

const SETTINGS = { theme: "dark", quietStartup: true, lsp: { enabled: false }, compaction: { enabled: false } };

const harnesses: TuiHarness[] = [];
const directories: string[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
	vi.restoreAllMocks();
});

async function start(options: TuiHarnessOptions = {}) {
	const { globalSettings, ...harnessOptions } = options;
	const harness = await createTuiHarness({ globalSettings: { ...SETTINGS, ...globalSettings }, ...harnessOptions });
	harnesses.push(harness);
	const tui = await harness.startMode({ columns: 110, rows: 40 });
	return { harness, tui, access: tui.mode as unknown as ModeAccess };
}

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "volt-tui-display-"));
	directories.push(directory);
	return directory;
}

/** Store a session of `cwd` in the TUI's session directory, with one user message. */
async function storeSession(harness: TuiHarness, cwd: string): Promise<SessionReference> {
	const manager = await SessionManager.create(cwd, harness.sessionDir);
	await manager.logWriter.appendMessage({ role: "user", content: "a question there", timestamp: Date.now() });
	const ref = manager.getSessionRef();
	if (!ref) throw new Error("The session is not stored");
	await manager.closePersistence();
	return ref;
}

describe("the TUI's display settings through its client", () => {
	it("reads them where the conversation runs, and follows a move into another project", async () => {
		const { harness, tui, access } = await start();
		expect(access.settingsScope).toEqual({ cwd: harness.startup.cwd, projectTrusted: true });
		expect(access.settingsManager.getEditorPaddingX()).toBe(0);

		const other = temporaryDirectory();
		mkdirSync(join(other, ".volt"));
		writeFileSync(join(other, ".volt", "settings.json"), JSON.stringify({ editorPaddingX: 2 }));
		const ref = await storeSession(harness, other);
		expect(await tui.resume(ref)).toMatchObject({ cancelled: false });

		await vi.waitFor(() => expect(access.settingsScope.cwd).toBe(other));
		expect(access.settingsScope.projectTrusted).toBe(true);
		expect(access.settingsManager.getEditorPaddingX()).toBe(2);
		const info = await tui.store.client.query("conversation_info");
		expect(info).toMatchObject({ cwd: other, projectTrusted: true });
	});

	it("follows the project trust its host decided, not what is saved (P7-8b)", async () => {
		const { harness, tui, access } = await start();
		const other = temporaryDirectory();
		mkdirSync(join(other, ".volt"));
		writeFileSync(join(other, ".volt", "settings.json"), JSON.stringify({ editorPaddingX: 2 }));
		const ref = await storeSession(harness, other);
		expect(await tui.resume(ref)).toMatchObject({ cancelled: false });

		// The host trusts the project (its factory decides so); nothing saved does, and the TUI follows the host.
		await vi.waitFor(() => expect(access.settingsScope.cwd).toBe(other));
		expect(await tui.store.client.query("conversation_info")).toMatchObject({ cwd: other, projectTrusted: true });
		expect(access.settingsScope.projectTrusted).toBe(true);
		expect(access.settingsManager.getEditorPaddingX()).toBe(2);
	});

	it("follows the settings profile a switch moves the conversation to", async () => {
		const { tui, access } = await start();
		expect(access.settingsScope.profile).toBeUndefined();

		await tui.store.client.intent("set_profile", { name: "work", create: true });

		await vi.waitFor(() => expect(access.settingsScope.profile).toBe("work"));
		expect((await tui.store.client.query("settings")).profile).toBe("work");
	});

	it("#2062 inherits a file default before the host confirms a selection", async () => {
		const harness = await createTuiHarness({ globalSettings: SETTINGS });
		harnesses.push(harness);
		expect(harness.startup.session.settingsManager.getActiveProfile()).toBeUndefined();
		writeFileSync(
			join(harness.tempDir, "settings.json"),
			JSON.stringify({ ...SETTINGS, defaultProfile: "work", profiles: { work: { editorPaddingX: 2 } } }),
		);
		const tui = await harness.startMode({ connect: false });
		const { settingsManager } = tui.mode as unknown as ModeAccess;
		expect(settingsManager.getActiveProfile()).toBe("work");
		expect(settingsManager.getEditorPaddingX()).toBe(2);
	});

	it.each([
		{ projectDefault: "desk", replace: false },
		{ projectDefault: null, replace: false },
		{ projectDefault: null, replace: true },
	])(
		"#2062 writes only to base (project: $projectDefault, replace: $replace)",
		async ({ projectDefault, replace }) => {
			// Changing the effective extension settings notifies the attached terminal to refetch the host's profile.
			const profiles = { work: {}, desk: { extensions: { demo: { enabled: false } } } };
			const { harness, tui, access } = await start({
				globalSettings: { defaultProfile: "work", profiles },
				beforeCreate(manager) {
					const dir = join(manager.getCwd(), ".volt");
					mkdirSync(dir, { recursive: true });
					writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProfile: projectDefault }));
				},
				extension(volt) {
					volt.registerCommand("reload-all", {
						description: "Reload",
						handler: async (_args, ctx) => {
							await ctx.reload();
						},
					});
				},
			});
			const host = harness.startup.session.settingsManager;
			const file = join(harness.tempDir, "settings.json");
			expect(access.settingsScope.profile).toBe(projectDefault ?? undefined);
			writeFileSync(file, JSON.stringify({ ...SETTINGS, profiles }));
			await host.reload();
			expect(host.getActiveProfile()).toBe(projectDefault ?? undefined);
			expect(access.settingsManager.getGlobalSettings().defaultProfile).toBe("work");

			const mistyped = { ...SETTINGS, profiles, defaultProfile: 42 };
			writeFileSync(file, JSON.stringify(mistyped));
			writeFileSync(join(harness.startup.cwd, ".volt", "settings.json"), "{}");
			await host.reload();
			expect((await tui.store.client.query("settings")).profile).toBe("");
			if (projectDefault === null) await tui.submit("/reload-all");
			await vi.waitFor(() => expect(access.settingsManager.getGlobalSettings().defaultProfile).toBe(42));
			expect(access.settingsScope.profile).toBeUndefined();
			if (replace) {
				host.setProjectTrusted(false);
				await tui.submit("/reload-all");
				await vi.waitFor(() => expect(access.settingsScope.projectTrusted).toBe(false));
				expect(access.settingsManager.isProjectTrusted()).toBe(false);
				expect(access.settingsManager.getGlobalSettings().defaultProfile).toBe(42);
				expect((await tui.store.client.query("settings")).profile).toBe("");
			}
			const mode = tui.ui.mode;
			tui.terminal.sendInput("\x14");
			await waitForScreen(tui, "Thinking blocks: hidden");
			if (tui.ui.mode !== mode) tui.terminal.sendInput("\x1b");
			const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
			tui.terminal.sendInput("\x04");
			await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0));
			expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ ...mistyped, hideThinkingBlock: true });
			expect(access.settingsManager.getActiveProfile()).toBeUndefined();
		},
	);

	it("registers the themes the conversation lists, and applies the one its settings name", async () => {
		const themes = temporaryDirectory();
		const themePath = join(themes, "listed.json");
		const dark = JSON.parse(readFileSync(new URL("../../src/core/theme/dark.json", import.meta.url), "utf8"));
		writeFileSync(themePath, JSON.stringify({ ...dark, name: "listed-theme" }));
		const { tui } = await start({ themePaths: [themePath], globalSettings: { theme: "listed-theme" } });

		const resources = await tui.store.client.query("resources");
		expect(resources.themes).toContainEqual(expect.objectContaining({ name: "listed-theme", path: themePath }));
		await vi.waitFor(() => expect(getCurrentThemeName()).toBe("listed-theme"));
	});

	it("shows the models the cycle keys step through under the startup header", async () => {
		const { tui, access } = await start({
			models: [
				{ id: "faux-1", reasoning: false },
				{ id: "faux-2", reasoning: false },
			],
			globalSettings: { quietStartup: false },
		});
		const { models } = await tui.store.client.query("models");
		const provider = models[0]?.provider ?? "";
		await tui.store.client.intent("set_model_scope", {
			models: [
				{ provider, modelId: "faux-2", thinkingLevel: "off" },
				{ provider, modelId: "faux-1" },
			],
		});

		access.showModelScope(await tui.store.client.query("models"));
		// The header is in scrollback by now, where the app's loading screen keeps it out until startup ends: a
		// redraw shows it as it stands.
		await tui.submit("/redraw");
		await waitForScreen(tui, "Model scope: faux-2:off, faux-1");
	});
});

describe("the TUI's host", () => {
	it("closes the language server traces of its conversations as the process exits, until it is disposed", async () => {
		const before = new Set(process.listeners("exit"));
		const { harness } = await start();
		const close = vi.spyOn(harness.connector.conversation.session, "closeLspTraceSync");
		const added = process.listeners("exit").filter((listener) => !before.has(listener));
		expect(added).toHaveLength(1);
		for (const listener of added) (listener as () => void)();
		expect(close).toHaveBeenCalledOnce();

		await harness.connector.dispose();
		for (const listener of added) expect(process.listeners("exit")).not.toContain(listener);
	});
});
