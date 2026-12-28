// Regression: https://github.com/volt-hq/Volt/issues/1925
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { VERSION } from "../../../src/config.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { createCliDirs } from "../../cli-process.ts";
import { createTuiHarness, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

const BROKEN = '{"theme":';
const ERROR = "settings.json error: Unexpected end of JSON input";
const CHANGELOG = /Updated to v|What's New/;

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

async function quit(tui: TuiModeFixture): Promise<void> {
	const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
	await tui.submit("/quit");
	expect(exit).toHaveBeenCalledExactlyOnceWith(0);
}

describe.each(["regular", "fullscreen"] as const)("#1925 startup settings and quit (%s)", (tuiMode) => {
	async function start(
		settings: string | undefined,
		options: { project?: string; profile?: string; resumed?: boolean } = {},
	) {
		const home = createCliDirs().root;
		vi.stubEnv("HOME", home);
		vi.stubEnv("USERPROFILE", home);
		vi.stubEnv("VOLT_OFFLINE", "1");
		const harness = await createTuiHarness({
			beforeCreate: (manager) => {
				const dir = manager.getCwd();
				if (settings !== undefined) writeFileSync(join(dir, "settings.json"), settings);
				if (options.project !== undefined) {
					mkdirSync(join(dir, ".volt"), { recursive: true });
					writeFileSync(join(dir, ".volt", "settings.json"), options.project);
				}
			},
			startup: {
				seed: async (writer) => {
					if (options.resumed)
						await writer.appendMessage({ role: "user", content: "Prior message", timestamp: 1 });
				},
			},
		});
		onTestFinished(() => harness.cleanup());
		if (options.profile) harness.startup.session.settingsManager.setActiveProfile(options.profile);
		const setVersion = vi.spyOn(SettingsManager.prototype, "setLastChangelogVersion");
		const tui = await harness.startMode({ tuiMode, columns: 200, rows: 50 });
		return {
			tui,
			setVersion,
			globalPath: join(harness.tempDir, "settings.json"),
			projectPath: join(harness.startup.services.projectCwd, ".volt", "settings.json"),
		};
	}

	it.each(["left broken", "repaired", "removed"])("quits when malformed global settings are %s", async (outcome) => {
		const { tui, setVersion, globalPath } = await start(BROKEN);
		await waitForScreen(tui, ERROR, `File: ${globalPath}`);
		const output = tui.terminal.getScrollBuffer().join("\n");
		expect(output.split(ERROR)).toHaveLength(2);
		expect(output.split(globalPath)).toHaveLength(2);
		expect(output).not.toMatch(CHANGELOG);
		expect(readFileSync(globalPath, "utf8")).toBe(BROKEN);

		if (outcome !== "left broken") {
			if (outcome === "repaired") writeFileSync(globalPath, "{}");
			else rmSync(globalPath);
			await tui.submit("/reload");
			await waitForScreen(tui, "Reloaded keybindings");
			const { notices } = await tui.store.client.query("resources");
			expect(notices.filter(({ message }) => message.startsWith("settings.json error:"))).toEqual([]);
		}

		await quit(tui);
		expect(setVersion).not.toHaveBeenCalled();
		if (outcome === "removed") expect(existsSync(globalPath)).toBe(false);
		else expect(readFileSync(globalPath, "utf8")).toBe(outcome === "repaired" ? "{}" : BROKEN);
	});

	it("quits cleanly with a trusted project profile and unreadable global settings", async () => {
		const project = JSON.stringify({ profiles: { review: {} } });
		const { tui, setVersion, globalPath, projectPath } = await start(BROKEN, { project, profile: "review" });
		await waitForScreen(tui, ERROR, `File: ${globalPath}`);
		expect((await tui.store.client.query("conversation_info")).projectTrusted).toBe(true);
		expect((await tui.store.client.query("settings")).profile).toBe("review");
		const stderr = vi.spyOn(process.stderr, "write");
		await quit(tui);
		expect(stderr).not.toHaveBeenCalledWith(expect.stringContaining("Volt could not save settings:"));
		expect(setVersion).not.toHaveBeenCalled();
		expect(readFileSync(globalPath, "utf8")).toBe(BROKEN);
		expect(readFileSync(projectPath, "utf8")).toBe(project);
	});

	it.each([
		{ scope: "absent global settings", settings: undefined, project: undefined },
		{ scope: "readable global settings", settings: "{}", project: undefined },
		{ scope: "only project settings broken", settings: "{}", project: BROKEN },
	])("records the first version with $scope", async ({ settings, project }) => {
		const { tui, globalPath, projectPath } = await start(settings, { project });
		if (project) await waitForScreen(tui, ERROR, `File: ${projectPath}`);
		expect(tui.screen()).not.toMatch(CHANGELOG);
		await quit(tui);
		expect(JSON.parse(readFileSync(globalPath, "utf8")).lastChangelogVersion).toBe(VERSION);
		if (project) expect(readFileSync(projectPath, "utf8")).toBe(project);
	});

	it("shows the collapsed changelog and advances an older recorded version", async () => {
		const { tui, globalPath } = await start(
			JSON.stringify({ lastChangelogVersion: "0.0.0", collapseChangelog: true }),
		);
		await waitForScreen(tui, "Updated to v");
		await quit(tui);
		expect(JSON.parse(readFileSync(globalPath, "utf8")).lastChangelogVersion).toBe(VERSION);
	});

	it.each([BROKEN, "{}"])("resumes and quits without recording a version in %s", async (settings) => {
		const { tui, setVersion, globalPath } = await start(settings, { resumed: true });
		expect(await waitForScreen(tui, "Prior message")).not.toMatch(CHANGELOG);
		await quit(tui);
		expect(setVersion).not.toHaveBeenCalled();
		expect(readFileSync(globalPath, "utf8")).toBe(settings);
	});
});
