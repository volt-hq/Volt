import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_HTTP_IDLE_TIMEOUT_MS } from "../src/core/http-dispatcher.ts";
import {
	InMemorySettingsStorage,
	type Settings,
	SettingsManager,
	type SettingsScope,
	type SettingsStorage,
} from "../src/core/settings-manager.ts";

function failWriteStorage(failAt: number | number[], global?: string, project?: string): SettingsStorage {
	const failures = new Set(Array.isArray(failAt) ? failAt : [failAt]);
	const stored = { global, project };
	let writes = 0;
	return {
		readCurrent: (scope) => stored[scope],
		withLock(scope, update) {
			const next = update(stored[scope]);
			if (next === undefined) return;
			if (failures.has(++writes)) throw new Error("injected settings write failure");
			stored[scope] = next;
		},
	};
}

function observeWrites(storage: SettingsStorage, family: string) {
	const manager = SettingsManager.fromStorage(storage);
	const observed: Settings[] = [];
	const listener = () => observed.push(SettingsManager.fromStorage(storage).getGlobalSettings());
	const compaction = family === "compaction";
	if (compaction) manager.subscribeCompactionSettings(listener);
	else manager.subscribeExtensionSettings(listener);
	const edit = (count: number) =>
		compaction
			? manager.setCompactionThresholdTokens("faux/demo", count)
			: manager.setExtensionSettings("demo", "global", { count });
	const disable = () =>
		compaction ? manager.setCompactionEnabled(false) : manager.setExtensionEnabled("demo", "global", false);
	return { manager, observed, compaction, edit, disable };
}

describe("SettingsManager", () => {
	const testDir = join(process.cwd(), "test-settings-tmp");
	const agentDir = join(testDir, "agent");
	const projectDir = join(testDir, "project");

	beforeEach(() => {
		// Clean up and create fresh directories
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(projectDir, ".volt"), { recursive: true });
	});

	afterEach(() => {
		if (existsSync(testDir)) {
			rmSync(testDir, { recursive: true });
		}
	});

	describe("preserves externally added settings", () => {
		it("should preserve enabledModels when changing thinking level", async () => {
			// Create initial settings file
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					defaultModel: "claude-sonnet",
				}),
			);

			// Create SettingsManager (simulates volt starting up)
			const manager = SettingsManager.create(projectDir, agentDir);

			// Simulate user editing settings.json externally to add enabledModels
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.enabledModels = ["claude-opus-4-5", "gpt-5.2-codex"];
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// User changes thinking level via Shift+Tab
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			// Verify enabledModels is preserved
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.enabledModels).toEqual(["claude-opus-4-5", "gpt-5.2-codex"]);
			expect(savedSettings.defaultThinkingLevel).toBe("high");
			expect(savedSettings.theme).toBe("dark");
			expect(savedSettings.defaultModel).toBe("claude-sonnet");
		});

		it("should preserve custom settings when changing theme", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					defaultModel: "claude-sonnet",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			// User adds custom settings externally
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.shellPath = "/bin/zsh";
			currentSettings.extensionPaths = ["/path/to/extension.ts"];
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// User changes theme
			manager.setTheme("light");
			await manager.flush();

			// Verify all settings preserved
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellPath).toBe("/bin/zsh");
			expect(savedSettings.extensionPaths).toEqual(["/path/to/extension.ts"]);
			expect(savedSettings.theme).toBe("light");
		});

		it("should let in-memory changes override file changes for same key", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			// User externally sets thinking level to "low"
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.defaultThinkingLevel = "low";
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			// But then changes it via UI to "high"
			manager.setDefaultThinkingLevel("high");
			await manager.flush();

			// In-memory change should win
			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.defaultThinkingLevel).toBe("high");
		});

		it("should preserve externally added fields in an active profile", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					defaultProfile: "work",
					profiles: {
						work: {
							packages: ["npm:before"],
						},
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.profiles.work.defaultModel = "claude-sonnet";
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			manager.setPackages(["npm:after"]);
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.profiles.work.defaultModel).toBe("claude-sonnet");
			expect(savedSettings.profiles.work.packages).toEqual(["npm:after"]);
		});

		it("should preserve externally added fields in an active project profile", async () => {
			const settingsPath = join(projectDir, ".volt", "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					profiles: {
						work: {
							packages: ["npm:before"],
						},
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { profile: "work" });

			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.profiles.work.defaultModel = "claude-sonnet";
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			manager.setProjectPackages(["npm:after"]);
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.profiles.work.defaultModel).toBe("claude-sonnet");
			expect(savedSettings.profiles.work.packages).toEqual(["npm:after"]);
		});
	});

	describe("resource paths", () => {
		it("warns about invalid lists and keeps valid paths and exclusions without rewriting the file", async () => {
			const path = join(agentDir, "settings.json");
			const settings = {
				extensionPaths: ["-extensions/disabled.ts", 1, "./custom.ts"],
				skills: "./skills",
				prompts: {},
				themes: ["./theme.json"],
			};
			writeFileSync(path, JSON.stringify(settings));

			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getExtensionPaths()).toEqual(["-extensions/disabled.ts", "./custom.ts"]);
			expect(manager.getSkillPaths()).toEqual([]);
			expect(manager.getPromptTemplatePaths()).toEqual([]);
			expect(manager.getThemePaths()).toEqual(settings.themes);
			expect(manager.getLoadError("global")).toBeNull();
			expect(manager.drainErrors().map(({ kind, scope, error }) => [kind, scope, error.message])).toEqual([
				["warning", "global", expect.stringContaining('"extensionPaths"')],
				["warning", "global", expect.stringContaining('"skills"')],
				["warning", "global", expect.stringContaining('"prompts"')],
			]);

			manager.setTheme("light");
			await manager.flush();
			expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ ...settings, theme: "light" });
		});

		it("validates trusted project profiles before merging, preserving explicit clears", () => {
			writeFileSync(
				join(projectDir, ".volt", "settings.json"),
				JSON.stringify({
					skills: ["./base"],
					themes: ["./theme.json"],
					profiles: { work: { skills: null, themes: false } },
				}),
			);
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });
			expect(manager.drainErrors()).toEqual([]);
			manager.setProjectTrusted(true);
			expect(manager.getLoadError("project")).toBeNull();
			expect(manager.drainErrors().map(({ kind, scope, error }) => [kind, scope, error.message])).toEqual([
				["warning", "project", expect.stringContaining('"profiles.work.themes"')],
			]);
			manager.setActiveProfile("work");
			expect(manager.getProjectEffectiveSettings().themes).toEqual(["./theme.json"]);
			expect(manager.getSkillPaths()).toEqual([]);
		});
	});

	describe("packages migration", () => {
		it("should keep local-only extensions in the extensionPaths array", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					extensionPaths: ["/local/ext.ts", "./relative/ext.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getPackages()).toEqual([]);
			expect(manager.getExtensionPaths()).toEqual(["/local/ext.ts", "./relative/ext.ts"]);
		});

		it("should handle packages with filtering objects", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					packages: [
						"npm:simple-pkg",
						{
							source: "npm:shitty-extensions",
							extensions: ["extensions/oracle.ts"],
							skills: [],
						},
					],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			const packages = manager.getPackages();
			expect(packages).toHaveLength(2);
			expect(packages[0]).toBe("npm:simple-pkg");
			expect(packages[1]).toEqual({
				source: "npm:shitty-extensions",
				extensions: ["extensions/oracle.ts"],
				skills: [],
			});
		});
	});

	describe("profiles", () => {
		it("should apply selected global and project profile overlays", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					theme: "dark",
					defaultModel: "base-model",
					profiles: {
						development: {
							theme: "light",
							defaultModel: "global-profile-model",
							packages: ["npm:global-profile"],
						},
					},
				}),
			);
			writeFileSync(
				join(projectDir, ".volt", "settings.json"),
				JSON.stringify({
					defaultModel: "project-base-model",
					profiles: {
						development: {
							defaultThinkingLevel: "high",
							packages: ["npm:project-profile"],
						},
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { profile: "development" });

			expect(manager.getActiveProfile()).toBe("development");
			expect(manager.getTheme()).toBe("light");
			expect(manager.getDefaultModel()).toBe("project-base-model");
			expect(manager.getDefaultThinkingLevel()).toBe("high");
			expect(manager.getPackages()).toEqual(["npm:project-profile"]);
			expect(manager.getGlobalEffectiveSettings().packages).toEqual(["npm:global-profile"]);
			expect(manager.getProjectEffectiveSettings().packages).toEqual(["npm:project-profile"]);
		});

		it("should use defaultProfile when no explicit profile is selected", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					defaultProfile: "work",
					profiles: {
						work: { theme: "light" },
					},
					theme: "dark",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getActiveProfile()).toBe("work");
			expect(manager.getTheme()).toBe("light");
		});

		it("should remember the active profile as the global defaultProfile", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					defaultProfile: "work",
					profiles: {
						dev: { theme: "dark" },
						work: { theme: "light" },
					},
					shellPath: "/bin/zsh",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setActiveProfile("dev");
			manager.rememberActiveProfile();
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.defaultProfile).toBe("dev");
			expect(savedSettings.profiles).toEqual({ dev: { theme: "dark" }, work: { theme: "light" } });
			expect(savedSettings.shellPath).toBe("/bin/zsh");

			const reloadedManager = SettingsManager.create(projectDir, agentDir);
			expect(reloadedManager.getActiveProfile()).toBe("dev");
			expect(reloadedManager.getTheme()).toBe("dark");
		});

		it.each(["project-only", "already the default"])(
			"remembers the original selection after another writer saves preferences (initially %s)",
			async (initial) => {
				const settingsPath = join(agentDir, "settings.json");
				const projectPath = join(projectDir, ".volt", "settings.json");
				const project = JSON.stringify({ profiles: { review: {} } });
				writeFileSync(projectPath, project);
				const global =
					initial === "project-only"
						? { defaultProfile: "work", profiles: { work: {} } }
						: { defaultProfile: "review", profiles: { work: {}, review: { theme: "light" } } };
				writeFileSync(settingsPath, JSON.stringify(global));
				const display = SettingsManager.create(projectDir, agentDir, { profile: "review" });
				const host = SettingsManager.create(projectDir, agentDir, { profile: "review" });
				host.setTransport("sse");
				host.setActiveProfile("work");
				host.setTheme("dark");
				host.rememberActiveProfile();
				await host.flush();
				const saved = JSON.parse(readFileSync(settingsPath, "utf8"));
				expect(saved).toMatchObject({ defaultProfile: "work", profiles: { review: { transport: "sse" } } });

				display.rememberActiveProfile();
				display.setActiveProfile("work");
				await display.flush();
				expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ ...saved, defaultProfile: "review" });
				expect(readFileSync(projectPath, "utf8")).toBe(project);
				expect(display.getGlobalSettings().defaultProfile).toBe("review");
				expect(display.getActiveProfile()).toBe("work");
			},
		);

		it("does not rewrite a matching normalized default saved by another writer", async () => {
			const profiles = { review: {} };
			const storage = failWriteStorage(2, JSON.stringify({ profiles }));
			const manager = SettingsManager.fromStorage(storage, { profile: "review" });
			const saved = JSON.stringify({ profiles, defaultProfile: " review " });
			storage.withLock("global", () => saved);
			manager.rememberActiveProfile();
			await manager.flush();
			expect(storage.readCurrent("global")).toBe(saved);
			expect(manager.getGlobalSettings().defaultProfile).toBe("review");
		});

		it.each([false, true])(
			"adopts another manager's matching default without rewriting it (earlier failed edit: %s)",
			async (failedEdit) => {
				const initial = { defaultProfile: "work", profiles: { work: {}, review: {} } };
				// An extra write by the second remember would make the final Transport save fail.
				const storage = failWriteStorage(failedEdit ? [2, 4] : 3, JSON.stringify(initial));
				const first = SettingsManager.fromStorage(storage, { profile: "review" });
				const second = SettingsManager.fromStorage(storage, { profile: "review" });
				first.rememberActiveProfile();
				await first.flush();
				if (failedEdit) {
					second.setEditorPaddingX(2);
					await expect(second.flush()).rejects.toThrow("injected settings write failure");
				}

				second.rememberActiveProfile();
				if (failedEdit) await expect(second.flush()).rejects.toThrow("injected settings write failure");
				else await second.flush();
				expect(second.drainErrors()).toMatchObject(failedEdit ? [{ kind: "write", scope: "global" }] : []);
				expect(second.getGlobalSettings().defaultProfile).toBe("review");
				second.setActiveProfile(undefined);
				expect(second.getActiveProfile()).toBe("review");
				second.setTransport("sse");
				await second.flush();
				expect(SettingsManager.fromStorage(storage).getGlobalSettings()).toEqual({
					defaultProfile: "review",
					profiles: { work: {}, review: { transport: "sse" } },
				});
			},
		);

		it.each([true, false])(
			"publishes a remembered profile once after the final write (preferences queued: %s)",
			async (queued) => {
				const disabled = { compaction: { enabled: false }, extensions: { demo: { enabled: false } } };
				const initial = { defaultProfile: "work", profiles: { work: {}, review: queued ? {} : disabled } };
				const storage = new InMemorySettingsStorage();
				storage.withLock("global", () => JSON.stringify(initial));
				const manager = SettingsManager.fromStorage(storage, { profile: "review" });
				const snapshot = (enabled: boolean) => ({
					profile: manager.getActiveProfile(),
					enabled,
					saved: SettingsManager.fromStorage(storage).getGlobalSettings(),
				});
				const compactions: ReturnType<typeof snapshot>[] = [];
				const extensions: ReturnType<typeof snapshot>[] = [];
				manager.subscribeCompactionSettings(() => compactions.push(snapshot(manager.getCompactionEnabled())));
				manager.subscribeExtensionSettings(() => extensions.push(snapshot(manager.getExtensionEnabled("demo"))));

				manager.rememberActiveProfile();
				if (queued) {
					manager.setCompactionEnabled(false);
					manager.setExtensionEnabled("demo", "global", false);
				}
				manager.setActiveProfile(undefined);
				const work = { profile: "work", enabled: true, saved: initial };
				expect(compactions).toEqual([work]);
				expect(extensions).toEqual([work]);

				await manager.flush();
				const saved = { defaultProfile: "review", profiles: { work: {}, review: disabled } };
				const review = { profile: "review", enabled: false, saved };
				expect(compactions).toEqual([work, review]);
				expect(extensions).toEqual([work, review]);
			},
		);

		it.each([
			{ profile: "review", value: undefined },
			{ profile: "review", value: null },
			{ profile: "review", value: [] },
			{ profile: "review", value: 1 },
			{ profile: "__proto__", value: undefined },
		])("does not remember a cached $profile replaced by $value", async ({ profile, value }) => {
			const path = join(agentDir, "settings.json");
			writeFileSync(path, JSON.stringify({ profiles: { [profile]: {} } }));
			const manager = SettingsManager.create(projectDir, agentDir, { profile });
			const saved = JSON.stringify({ profiles: { [profile]: value } });
			writeFileSync(path, saved);
			manager.rememberActiveProfile();
			await manager.flush();
			expect(readFileSync(path, "utf8")).toBe(saved);
			expect(manager.getGlobalSettings().defaultProfile).toBeUndefined();
		});

		it("updates the cached default only after a successful profile save", async () => {
			const global = JSON.stringify({ profiles: { review: {} } });
			const storage = failWriteStorage(1, global);
			const manager = SettingsManager.fromStorage(storage, { profile: "review" });
			manager.rememberActiveProfile();
			await expect(manager.flush()).rejects.toThrow("injected settings write failure");
			expect(storage.readCurrent("global")).toBe(global);
			expect(manager.getGlobalSettings().defaultProfile).toBeUndefined();
			manager.rememberActiveProfile();
			await manager.flush();
			expect(manager.getGlobalSettings().defaultProfile).toBe("review");
			expect(SettingsManager.fromStorage(storage).getActiveProfile()).toBe("review");
		});

		it("should not create settings when there is no active profile to remember", async () => {
			const settingsPath = join(agentDir, "settings.json");
			const manager = SettingsManager.create(projectDir, agentDir);

			manager.rememberActiveProfile();
			await manager.flush();

			expect(existsSync(settingsPath)).toBe(false);
		});

		it("should not remember an undefined selected profile", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ profiles: { work: { theme: "light" } } }));
			const manager = SettingsManager.create(projectDir, agentDir, { profile: "missing" });

			manager.rememberActiveProfile();
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.defaultProfile).toBeUndefined();
		});

		it("should not remember a project-only profile as the global default", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				join(projectDir, ".volt", "settings.json"),
				JSON.stringify({
					defaultProfile: "project-only",
					profiles: {
						"project-only": { theme: "project-theme" },
					},
				}),
			);
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getActiveProfile()).toBe("project-only");
			expect(manager.getTheme()).toBe("project-theme");

			manager.rememberActiveProfile();
			await manager.flush();

			expect(existsSync(settingsPath)).toBe(false);
		});

		it.each([undefined, JSON.stringify({ defaultProfile: "work", profiles: { work: {} } })])(
			"does not remember a project-only profile after a failed global edit (global: %s)",
			async (global) => {
				const project = JSON.stringify({ defaultProfile: "project-only", profiles: { "project-only": {} } });
				const storage = failWriteStorage(1, global, project);
				const manager = SettingsManager.fromStorage(storage);
				expect(manager.getActiveProfile()).toBe("project-only");
				manager.setEditorPaddingX(2);
				await expect(manager.flush()).rejects.toThrow("injected settings write failure");
				expect(manager.getEditorPaddingX()).toBe(2);
				manager.rememberActiveProfile();
				await expect(manager.flush()).rejects.toThrow("injected settings write failure");
				expect(manager.drainErrors()).toMatchObject([{ kind: "write", scope: "global" }]);
				expect(storage.readCurrent("global")).toBe(global);
				expect(storage.readCurrent("project")).toBe(project);
			},
		);

		it("keeps a pending failure and publishes earlier saves when remembering an unchanged default", async () => {
			const global = { defaultProfile: "review", profiles: { review: {} } };
			const storage = failWriteStorage(2, JSON.stringify(global));
			const { manager, observed, disable } = observeWrites(storage, "compaction");
			disable();
			manager.setEditorPaddingX(2);
			manager.rememberActiveProfile();
			await expect(manager.flush()).rejects.toThrow("injected settings write failure");
			expect(manager.drainErrors()).toMatchObject([{ kind: "write", scope: "global" }]);
			expect(observed).toEqual([
				{ defaultProfile: "review", profiles: { review: { compaction: { enabled: false } } } },
			]);
			manager.setTransport("sse");
			await manager.flush();
			expect(SettingsManager.fromStorage(storage).getGlobalSettings().profiles?.review).toEqual({
				compaction: { enabled: false },
				transport: "sse",
			});
		});

		it("should persist active profile setting updates into the profile overlay", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					defaultProfile: "work",
					enabledModels: ["base-model"],
					profiles: {
						work: { enabledModels: ["profile-model"] },
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setEnabledModels(["updated-profile-model"]);
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(manager.getEnabledModels()).toEqual(["updated-profile-model"]);
			expect(savedSettings.enabledModels).toEqual(["base-model"]);
			expect(savedSettings.profiles.work.enabledModels).toEqual(["updated-profile-model"]);
		});

		it("should persist active profile clears for inherited optional settings", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					defaultProfile: "work",
					enabledModels: ["base-model"],
					reviewModel: "base-review-model",
					profiles: {
						work: {},
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getEnabledModels()).toEqual(["base-model"]);
			expect(manager.getReviewModel()).toBe("base-review-model");

			manager.setEnabledModels(undefined);
			manager.setReviewModel(undefined);
			await manager.flush();

			expect(manager.getEnabledModels()).toBeUndefined();
			expect(manager.getReviewModel()).toBeUndefined();
			const reloadedManager = SettingsManager.create(projectDir, agentDir);
			expect(reloadedManager.getEnabledModels()).toBeUndefined();
			expect(reloadedManager.getReviewModel()).toBeUndefined();
		});

		it("keeps the engine /review runs on, trimmed, and clears it with an empty value", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getReviewEngine()).toBeUndefined();

			manager.setReviewEngine("  swarm ");
			await manager.flush();
			expect(manager.getReviewEngine()).toBe("swarm");
			expect(JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).reviewEngine).toBe("swarm");
			expect(SettingsManager.create(projectDir, agentDir).getReviewEngine()).toBe("swarm");

			// A stored blank or non-string value is no engine.
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ reviewEngine: "   " }));
			expect(SettingsManager.create(projectDir, agentDir).getReviewEngine()).toBeUndefined();
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ reviewEngine: 3 }));
			expect(SettingsManager.create(projectDir, agentDir).getReviewEngine()).toBeUndefined();

			manager.setReviewEngine("swarm");
			manager.setReviewEngine("");
			await manager.flush();
			expect(manager.getReviewEngine()).toBeUndefined();
		});

		it("remembers the launcher's last review options per engine, and forgets an engine's with none", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getReviewLastOptions("standard")).toEqual({});

			manager.setReviewLastOptions("standard", { effort: "high", includeOptional: false });
			manager.setReviewLastOptions("ext:swarm-review/swarm", { workers: 10 });
			await manager.flush();
			const reloaded = SettingsManager.create(projectDir, agentDir);
			expect(reloaded.getReviewLastOptions("standard")).toEqual({ effort: "high", includeOptional: false });
			expect(reloaded.getReviewLastOptions("ext:swarm-review/swarm")).toEqual({ workers: 10 });

			// Another writer's engine survives a write of this one.
			reloaded.setReviewLastOptions("ext:other/deep", { depth: 2 });
			await reloaded.flush();
			manager.setReviewLastOptions("standard", {});
			await manager.flush();
			const stored = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8")).reviewLastOptions;
			expect(stored).toEqual({ "ext:swarm-review/swarm": { workers: 10 }, "ext:other/deep": { depth: 2 } });

			// Values that are not text, booleans, or finite numbers are left out, as is an entry that is not an object.
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					reviewLastOptions: { standard: { effort: "low", scope: ["src"], depth: null }, other: 3 },
				}),
			);
			const odd = SettingsManager.create(projectDir, agentDir);
			expect(odd.getReviewLastOptions("standard")).toEqual({ effort: "low" });
			expect(odd.getReviewLastOptions("other")).toEqual({});
			expect(odd.getReviewLastOptions("toString")).toEqual({});
		});

		it("reads the review setup as a command and a timeout in bounds, and nothing else", () => {
			const setupOf = (reviewSetup: unknown) => {
				writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ reviewSetup }));
				return SettingsManager.create(projectDir, agentDir).getReviewSetup();
			};
			expect(setupOf(undefined)).toBeUndefined();
			expect(setupOf({ command: "  npm ci --ignore-scripts ", timeoutMs: 900_000 })).toEqual({
				command: "npm ci --ignore-scripts",
				timeoutMs: 900_000,
			});
			// A timeout out of bounds is left out, so the default applies.
			for (const timeoutMs of [0, 1.5, 7_200_000, "600000"]) {
				expect(setupOf({ command: "npm ci", timeoutMs })).toEqual({ command: "npm ci" });
			}
			// No command, a blank one, or one too long is no setup.
			for (const reviewSetup of [
				"npm ci",
				{ timeoutMs: 1000 },
				{ command: "   " },
				{ command: "x".repeat(10_001) },
			]) {
				expect(setupOf(reviewSetup)).toBeUndefined();
			}
		});

		it("should let project profile clears override inherited global settings", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					reviewModel: "global-review-model",
					enabledModels: ["global-model"],
				}),
			);
			writeFileSync(
				join(projectDir, ".volt", "settings.json"),
				JSON.stringify({
					profiles: {
						work: {
							reviewModel: null,
							enabledModels: null,
						},
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { profile: "work" });

			expect(manager.getGlobalEffectiveSettings().reviewModel).toBe("global-review-model");
			expect(manager.getGlobalEffectiveSettings().enabledModels).toEqual(["global-model"]);
			expect(manager.getProjectEffectiveSettings().reviewModel).toBeUndefined();
			expect(manager.getProjectEffectiveSettings().enabledModels).toBeUndefined();
			expect(manager.getReviewModel()).toBeUndefined();
			expect(manager.getEnabledModels()).toBeUndefined();
		});

		it("should preserve externally added nested fields when updating an active profile setting", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					defaultProfile: "work",
					profiles: {
						work: { terminal: { showImages: true } },
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);
			const currentSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			currentSettings.profiles.work.terminal.imageWidthCells = 100;
			writeFileSync(settingsPath, JSON.stringify(currentSettings, null, 2));

			manager.setShowImages(false);
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(manager.getShowImages()).toBe(false);
			expect(savedSettings.profiles.work.terminal).toEqual({ showImages: false, imageWidthCells: 100 });
			expect(savedSettings.terminal).toBeUndefined();
		});

		it("should recursively merge partial nested profile overlays", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					retry: {
						provider: {
							timeoutMs: 1000,
							maxRetries: 2,
							maxRetryDelayMs: 3000,
						},
					},
					profiles: {
						work: {
							retry: {
								provider: {
									timeoutMs: 5000,
								},
							},
						},
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { profile: "work" });

			expect(manager.getProviderRetrySettings()).toEqual({
				timeoutMs: 5000,
				maxRetries: 2,
				maxRetryDelayMs: 3000,
			});
		});

		it("should let explicit profile override defaultProfile", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					defaultProfile: "work",
					profiles: {
						development: { theme: "dark" },
						work: { theme: "light" },
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { profile: "development" });

			expect(manager.getActiveProfile()).toBe("development");
			expect(manager.getTheme()).toBe("dark");
		});

		it("should list global and trusted project profiles", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					profiles: {
						global: { theme: "dark" },
						shared: { defaultModel: "global-model" },
					},
				}),
			);
			writeFileSync(
				join(projectDir, ".volt", "settings.json"),
				JSON.stringify({
					profiles: {
						project: { theme: "light" },
						shared: { defaultModel: "project-model" },
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getProfileNames()).toEqual(["global", "project", "shared"]);
			expect(manager.hasProfile("project")).toBe(true);
		});

		it("should not list project profiles when project is not trusted", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ profiles: { global: { theme: "dark" } } }));
			writeFileSync(
				join(projectDir, ".volt", "settings.json"),
				JSON.stringify({ profiles: { project: { theme: "light" } } }),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(manager.getProfileNames()).toEqual(["global"]);
			expect(manager.hasProfile("project")).toBe(false);
		});

		it("should create empty global profiles without removing existing fields", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					profiles: {
						work: { theme: "dark" },
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);
			const profileName = manager.ensureGlobalProfile(" new-work ");
			await manager.flush();

			expect(profileName).toBe("new-work");
			expect(manager.getProfileNames()).toEqual(["new-work", "work"]);
			expect(JSON.parse(readFileSync(settingsPath, "utf-8"))).toEqual({
				profiles: {
					work: { theme: "dark" },
					"new-work": {},
				},
			});
		});

		it("should reject empty profile names", () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(() => manager.ensureGlobalProfile("   ")).toThrow("Profile name cannot be empty");
		});

		it("should skip project profile overlays when project is not trusted", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					profiles: {
						work: { theme: "global-profile" },
					},
				}),
			);
			writeFileSync(
				join(projectDir, ".volt", "settings.json"),
				JSON.stringify({
					profiles: {
						work: { theme: "project-profile" },
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false, profile: "work" });

			expect(manager.getTheme()).toBe("global-profile");
			expect(manager.getProjectEffectiveSettings()).toEqual({});
		});

		it("should ignore profile sessionDir until profile storage isolation is implemented", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					sessionDir: "/base/sessions",
					profiles: {
						work: { sessionDir: "/profile/sessions" },
					},
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir, { profile: "work" });

			expect(manager.getSessionDir()).toBe("/base/sessions");
		});

		it("should not use inherited object properties as selected profiles", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					defaultProfile: "toString",
					profiles: {},
					theme: "dark",
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);
			const errors = manager.drainErrors();

			expect(manager.getActiveProfile()).toBe("toString");
			expect(manager.getTheme()).toBe("dark");
			expect(errors).toHaveLength(1);
			expect(errors[0]?.scope).toBe("global");
			expect(errors[0]?.error.message).toBe('Profile "toString" was selected but is not defined');
		});
	});

	describe("malformed defaultProfile (#2062)", () => {
		const invalid = { marker: "private-value" };
		const malformed = [{ value: 2062 }, { value: false }, { value: ["private-value"] }, { value: invalid }];
		const storage = new InMemorySettingsStorage();
		function store(global: unknown, project: unknown) {
			storage.withLock("global", () => JSON.stringify(global));
			storage.withLock("project", () => JSON.stringify(project));
		}

		describe.each(["global", "project", "both"])("invalid in %s", (scope) => {
			it.each(malformed)("applies both updates, warns and leaves $value alone on save", async ({ value }) => {
				store({}, {});
				const manager = SettingsManager.fromStorage(storage);
				const global = { defaultProvider: "faux", ...(scope !== "project" && { defaultProfile: value }) };
				const project = { defaultModel: "fresh", ...(scope !== "global" && { defaultProfile: value }) };
				store(global, project);
				await manager.reload();
				expect(manager.getDefaultProvider()).toBe("faux");
				expect(manager.getDefaultModel()).toBe("fresh");
				expect(manager.getLoadError("global")).toBeNull();
				expect(manager.getLoadError("project")).toBeNull();
				const warnings = manager.drainErrors();
				expect(warnings.map((w) => w.scope)).toEqual(scope === "both" ? ["global", "project"] : [scope]);
				for (const { kind, error } of warnings) {
					expect(kind).toBe("warning");
					expect(error.message).toContain("defaultProfile");
					expect(error.message).not.toMatch(/private-value|2062|false|trim/);
				}
				expect(manager.getGlobalSettings()).toEqual(global);
				expect(manager.getProjectSettings()).toEqual(project);
				manager.setTheme("light");
				manager.setProjectPackages(["npm:demo"]);
				await manager.flush();
				expect(JSON.parse(storage.readCurrent("global")!)).toEqual({ ...global, theme: "light" });
				expect(JSON.parse(storage.readCurrent("project")!)).toEqual({ ...project, packages: ["npm:demo"] });
				expect(manager.drainErrors()).toEqual([]);
			});
		});

		const global = {
			theme: "base",
			extensions: { demo: { remoteSafeCommands: ["run"] } },
			profiles: {
				work: { theme: "work" },
				review: { theme: "review", extensions: { demo: { remoteSafeCommands: [] } } },
			},
		};
		const project = { profiles: { review: { images: { blockImages: true } }, work: { defaultModel: "project" } } };
		function effective(manager: SettingsManager) {
			return {
				profile: manager.getActiveProfile(),
				global: manager.getGlobalEffectiveSettings(),
				project: manager.getProjectEffectiveSettings(),
				commands: manager.getExtensionRemoteSafeCommands("demo"),
				images: manager.getBlockImages(),
			};
		}

		it.each([
			{ before: [" review ", "work"], after: [invalid, undefined] },
			{ before: ["review", undefined], after: [invalid, "work"] },
			{ before: ["work", undefined], after: ["review", invalid] },
			{ before: ["work", " review "], after: [undefined, invalid] },
			{ before: [undefined, "work"], after: [invalid, undefined] },
			{ before: [null, "work"], after: [invalid, undefined] },
			{ before: ["  ", "work"], after: [invalid, undefined] },
			{ before: ["work", null], after: ["review", invalid] },
			{ before: ["work", "  "], after: ["review", invalid] },
			{ before: ["review", "work"], after: [invalid, null] },
			{ before: ["review", "work"], after: [invalid, "  "] },
			{ before: ["review", undefined], after: [invalid, invalid] },
			{ before: ["work", "review"], after: [invalid, invalid] },
		])("retains the previous default only where mistyped: $before to $after", async ({ before, after }) => {
			const profiles = { work: {}, review: {} };
			store({ defaultProfile: before[0], profiles }, { defaultProfile: before[1] });
			const manager = SettingsManager.fromStorage(storage, { profile: " work " });
			const update = (defaults: unknown[]) =>
				store({ ...global, defaultProfile: defaults[0] }, { ...project, defaultProfile: defaults[1] });
			update(after.map((value, i) => (value === invalid ? before[i] : value)));
			const control = SettingsManager.fromStorage(storage);
			update(after);
			await manager.reload();
			expect(manager.getActiveProfile()).toBe("work");
			expect(manager.getDefaultModel()).toBe("project");
			manager.setActiveProfile(undefined);
			expect(effective(manager)).toEqual(effective(control));
			await manager.reload();
			expect(effective(manager)).toEqual(effective(control));
			manager.drainErrors();

			update([" review ", undefined]);
			await manager.reload();
			expect(manager.drainErrors()).toEqual([]);
			expect(manager.getActiveProfile()).toBe("review");
			expect(manager.getExtensionRemoteSafeCommands("demo")).toEqual([]);
			expect(manager.getBlockImages()).toBe(true);
			update([invalid, invalid]);
			await manager.reload();
			expect(manager.getActiveProfile()).toBe("review");
		});

		it.each(["global", "project"])(
			"refuses an unsafe initial %s choice unless explicitly selected",
			async (scope) => {
				store(
					{ ...global, defaultProfile: scope === "global" ? invalid : "work" },
					{ ...project, defaultProfile: scope === "project" ? invalid : undefined },
				);
				const refusal = new RegExp(
					`^(?!.*(?:private-value|trim)).*${scope}.*defaultProfile.*(?:repair|remove|set)`,
				);
				expect(() => SettingsManager.fromStorage(storage)).toThrow(refusal);
				const manager = SettingsManager.fromStorage(storage, { profile: "review" });
				expect(manager.getActiveProfile()).toBe("review");
				expect(manager.getExtensionRemoteSafeCommands("demo")).toEqual([]);
				expect(manager.getBlockImages()).toBe(true);
				expect(manager.drainErrors()).toMatchObject([{ kind: "warning", scope }]);
				expect(() => manager.setActiveProfile(undefined)).toThrow(refusal);
				expect(manager.getRequestedProfile()).toBe("review");
				await manager.reload();
				expect(manager.getActiveProfile()).toBe("review");
			},
		);

		it.each([" review ", null, " "])("lets project default %j mask an invalid global default", (defaultProfile) => {
			store({ ...global, defaultProfile: invalid }, { ...project, defaultProfile });
			const manager = SettingsManager.fromStorage(storage);
			expect(manager.getActiveProfile()).toBe(defaultProfile?.trim() || undefined);
			expect(manager.drainErrors()).toMatchObject([{ kind: "warning", scope: "global" }]);
		});

		it.each(["global", "project"] as const)(
			"refreshes the last safe selection when %s has no valid default history",
			async (scope) => {
				const initial = { profiles: { review: {}, work: {} } };
				if (scope === "global") store({ ...initial, defaultProfile: invalid }, { defaultProfile: "review" });
				else store({ ...initial, defaultProfile: "review" }, []);
				const manager = SettingsManager.fromStorage(storage);
				expect(manager.getActiveProfile()).toBe("review");
				manager.drainErrors();
				store(
					{ ...global, defaultProfile: scope === "global" ? invalid : "work" },
					{ ...project, defaultProfile: scope === "project" ? invalid : undefined },
				);
				await manager.reload();
				expect(manager.getLoadError(scope)).toBeNull();
				expect(manager.drainErrors()).toMatchObject([{ kind: "warning", scope }]);
				expect(manager.getActiveProfile()).toBe("review");
				expect(manager.getExtensionRemoteSafeCommands("demo")).toEqual([]);
				expect(manager.getBlockImages()).toBe(true);
				manager.setTheme("dark");
				await manager.flush();
				await manager.reload();
				expect(manager.getTheme()).toBe("dark");
				store({ ...global, defaultProfile: "work" }, project);
				await manager.reload();
				expect(manager.getActiveProfile()).toBe("work");
			},
		);

		it("drops both project-selected overlays but publishes global restrictions before refusing a default", () => {
			const extensions = (mode: string) => ({ demo: { settings: { mode } } });
			store(
				{
					defaultProfile: invalid,
					images: { blockImages: true },
					extensions: extensions("base"),
					profiles: { work: { theme: "work", extensions: extensions("work") } },
				},
				{ ...project, defaultProfile: "work" },
			);
			const manager = SettingsManager.fromStorage(storage);
			manager.applyOverrides({ editorPaddingX: 2 });
			const revision = manager.getExtensionSettingsRevision();
			const observed: unknown[] = [];
			manager.subscribeExtensionSettings(() => observed.push(manager.getExtensionSettings("demo", "global")));
			expect(manager.getDefaultModel()).toBe("project");
			expect(manager.getExtensionSettings("demo", "global")).toEqual({ mode: "work" });
			expect(manager.getBlockImages()).toBe(true);
			expect(() => manager.setProjectTrusted(false)).toThrow(/global.*defaultProfile/);
			expect(manager.isProjectTrusted()).toBe(false);
			expect(manager.getActiveProfile()).toBeUndefined();
			expect(manager.getDefaultModel()).toBeUndefined();
			expect(manager.getProjectEffectiveSettings()).toEqual({});
			expect(manager.getBlockImages()).toBe(true);
			expect(manager.getEditorPaddingX()).toBe(2);
			expect(manager.getExtensionSettingsRevision()).toBe(revision + 1);
			expect(observed).toEqual([{ mode: "base" }]);
			manager.setActiveProfile("work");
			expect(manager.getTheme()).toBe("work");
			expect(manager.getBlockImages()).toBe(true);
			expect(manager.getExtensionSettingsRevision()).toBe(revision + 2);
			expect(observed).toEqual([{ mode: "base" }, { mode: "work" }]);
		});

		it("keeps applying global restrictions after withdrawing trust exposes an invalid default", async () => {
			const initial = { ...global, defaultProfile: invalid };
			const trusted = { ...project, defaultProfile: "work" };
			store(initial, trusted);
			const manager = SettingsManager.fromStorage(storage);
			manager.applyOverrides({ editorPaddingX: 2 });
			expect(manager.getActiveProfile()).toBe("work");
			expect(() => manager.setProjectTrusted(false)).toThrow(/global.*defaultProfile/);
			expect(manager.getActiveProfile()).toBeUndefined();
			expect(manager.getExtensionRemoteSafeCommands("demo")).toEqual(["run"]);
			expect(manager.getBlockImages()).toBe(false);

			const revision = manager.getExtensionSettingsRevision();
			const observed: string[][] = [];
			manager.subscribeExtensionSettings(() => observed.push(manager.getExtensionRemoteSafeCommands("demo")));
			const restricted = { ...initial, extensions: {}, images: { blockImages: true } };
			store(restricted, trusted);
			await manager.reload();
			expect(manager.getActiveProfile()).toBeUndefined();
			expect(manager.getProjectSettings()).toEqual({});
			expect(manager.getProjectEffectiveSettings()).toEqual({});
			expect(manager.getGlobalSettings().defaultProfile).toEqual(invalid);
			expect(manager.getExtensionRemoteSafeCommands("demo")).toEqual([]);
			expect(manager.getBlockImages()).toBe(true);
			expect(manager.getEditorPaddingX()).toBe(2);
			expect(manager.getExtensionSettingsRevision()).toBe(revision + 1);
			expect(observed).toEqual([[]]);
			await manager.reload();
			expect(manager.getExtensionSettingsRevision()).toBe(revision + 1);
			expect(observed).toEqual([[]]);

			store({ ...restricted, defaultProfile: "review" }, trusted);
			await manager.reload();
			expect(manager.getActiveProfile()).toBe("review");
			expect(manager.getTheme()).toBe("review");
		});

		it("forgets the project selection across a loss of trust", async () => {
			store({ ...global, defaultProfile: "work" }, { ...project, defaultProfile: "review" });
			const manager = SettingsManager.fromStorage(storage);
			expect(manager.getBlockImages()).toBe(true);
			manager.setProjectTrusted(false);
			store({ ...global, defaultProfile: "work" }, { ...project, defaultProfile: invalid });
			await manager.reload();
			expect(manager.getActiveProfile()).toBe("work");
			expect(manager.getBlockImages()).toBe(false);
			expect(manager.getProjectSettings()).toEqual({});
			expect(manager.drainErrors()).toEqual([]);
			expect(() => manager.setProjectTrusted(true)).toThrow(/project.*defaultProfile/);
			expect(manager.getActiveProfile()).toBe("work");
			// The global scope can still supply a valid selector while the project needs repair.
			store({ ...global, defaultProfile: "review" }, { ...project, defaultProfile: invalid });
			await expect(manager.reload()).rejects.toThrow(/project.*defaultProfile/);
			store({ ...global, defaultProfile: invalid }, project);
			await manager.reload();
			expect(manager.getActiveProfile()).toBe("review");
		});

		it.each(malformed)("remembers a saved profile over $value under the lock", async ({ value }) => {
			const projectBytes = JSON.stringify(project);
			store({ ...global, defaultProfile: "work" }, project);
			const manager = SettingsManager.fromStorage(storage, { profile: "review" });
			const intervening = { ...global, defaultProfile: value, editorPaddingX: 3 };
			storage.withLock("global", () => JSON.stringify(intervening));
			manager.rememberActiveProfile();
			await manager.flush();
			expect(JSON.parse(storage.readCurrent("global")!)).toEqual({ ...intervening, defaultProfile: "review" });
			expect(storage.readCurrent("project")).toBe(projectBytes);
			expect(manager.getGlobalSettings().defaultProfile).toBe("review");
			storage.withLock("global", () => JSON.stringify(intervening));
			await manager.reload();
			manager.setActiveProfile(undefined);
			expect(manager.getActiveProfile()).toBe("review");
		});

		it("does not advance the retained selector if replacing a malformed default fails", async () => {
			const failing = failWriteStorage(2, JSON.stringify({ ...global, defaultProfile: "work" }));
			const manager = SettingsManager.fromStorage(failing, { profile: "review" });
			const malformed = JSON.stringify({ ...global, defaultProfile: invalid });
			failing.withLock("global", () => malformed);
			await manager.reload();
			manager.rememberActiveProfile();
			await expect(manager.flush()).rejects.toThrow("injected settings write failure");
			expect(failing.readCurrent("global")).toBe(malformed);
			expect(manager.getGlobalSettings().defaultProfile).toEqual(invalid);
			manager.setActiveProfile(undefined);
			expect(manager.getActiveProfile()).toBe("work");
		});
	});

	describe("reload", () => {
		it("should reload global settings from disk", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "dark",
					extensionPaths: ["/before.ts"],
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(
				settingsPath,
				JSON.stringify({
					theme: "light",
					extensionPaths: ["/after.ts"],
					defaultModel: "claude-sonnet",
				}),
			);

			await manager.reload();

			expect(manager.getTheme()).toBe("light");
			expect(manager.getExtensionPaths()).toEqual(["/after.ts"]);
			expect(manager.getDefaultModel()).toBe("claude-sonnet");
		});

		it("keeps previous settings when the JSON root is not an object", async () => {
			const path = join(agentDir, "settings.json");
			writeFileSync(path, JSON.stringify({ prompts: ["./review.md"] }));
			const manager = SettingsManager.create(projectDir, agentDir);
			writeFileSync(path, "null");
			await manager.reload();
			expect(manager.getPromptTemplatePaths()).toEqual(["./review.md"]);
			expect(manager.drainErrors()).toMatchObject([
				{ kind: "load", scope: "global", error: { message: expect.stringContaining("object") } },
			]);
			expect(manager.getLoadError("global")?.message).toContain("object");
			expect(manager.getLoadError("project")).toBeNull();
		});

		it("should keep previous settings when file is invalid", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			writeFileSync(settingsPath, "{ invalid json");
			await manager.reload();

			expect(manager.getTheme()).toBe("dark");
		});
	});

	describe.each([true, false])("failed edits (next save queued: %s)", (queued) => {
		async function saveAfterFailure(manager: SettingsManager, scope: SettingsScope, save: () => void) {
			const failed = manager.flush();
			if (queued) save();
			await expect(failed).rejects.toThrow("injected settings write failure");
			if (!queued) save();
			await manager.flush();
			expect(manager.drainErrors()).toMatchObject([
				{ kind: "write", scope, error: { message: "injected settings write failure" } },
			]);
		}

		describe.each([undefined, "work"])("profile: %s", (profile) => {
			const seed = JSON.stringify({ profiles: { work: {} } });
			it("keeps a rejected scalar live but saves only the model and provider", async () => {
				const storage = failWriteStorage(1, seed);
				const manager = SettingsManager.fromStorage(storage, { profile });
				manager.setTheme("light");
				await saveAfterFailure(manager, "global", () => manager.setDefaultModelAndProvider("faux", "one"));
				expect(manager.getTheme()).toBe("light");
				const saved = SettingsManager.fromStorage(storage, { profile });
				expect(saved.getTheme()).toBeUndefined();
				expect(saved.getGlobalEffectiveSettings()).toMatchObject({ defaultProvider: "faux", defaultModel: "one" });
			});

			it("keeps rejected project packages out of a project resource save", async () => {
				const storage = failWriteStorage(1, undefined, seed);
				const manager = SettingsManager.fromStorage(storage, { profile });
				manager.setProjectPackages(["npm:rejected"]);
				await saveAfterFailure(manager, "project", () => manager.setProjectSkillPaths(["skills"]));
				expect(manager.getPackages()).toEqual(["npm:rejected"]);
				expect(storage.readCurrent("global")).toBeUndefined();
				const saved = SettingsManager.fromStorage(storage, { profile });
				expect(saved.getPackages()).toEqual([]);
				expect(saved.getSkillPaths()).toEqual(["skills"]);
			});

			it.each(["terminal", "images"] as const)("saves only the edited %s member", async (field) => {
				const storage = failWriteStorage(1, seed);
				const manager = SettingsManager.fromStorage(storage, { profile });
				if (field === "terminal") manager.setShowImages(false);
				else manager.setBlockImages(true);
				await saveAfterFailure(manager, "global", () => {
					if (field === "terminal") manager.setImageWidthCells(80);
					else manager.setImageAutoResize(false);
				});
				if (field === "terminal") expect(manager.getShowImages()).toBe(false);
				else expect(manager.getBlockImages()).toBe(true);
				const saved = SettingsManager.fromStorage(storage).getGlobalSettings();
				const target = profile ? saved.profiles?.[profile] : saved;
				expect(target?.[field]).toEqual(field === "terminal" ? { imageWidthCells: 80 } : { autoResize: false });
			});

			it.each(["global", "project"] as const)("isolates %s extension settings from enablement", async (scope) => {
				const storage = failWriteStorage(1, seed, seed);
				const manager = SettingsManager.fromStorage(storage, { profile });
				manager.setExtensionEnabled("demo", scope, false);
				await saveAfterFailure(manager, scope, () => manager.setExtensionSettings("demo", scope, { mode: "fast" }));
				expect(manager.getExtensionEnabled("demo")).toBe(false);
				const saved = SettingsManager.fromStorage(storage, { profile });
				expect(saved.getStoredExtensionEnabled("demo", scope)).toBeUndefined();
				expect(saved.getExtensionSettings("demo", scope)).toEqual({ mode: "fast" });
				saved.setExtensionSettings("demo", scope, { other: 1 });
				await saved.flush();
				manager.setExtensionEnabled("demo", scope, false);
				await manager.flush();
				await saved.reload();
				expect(saved.getExtensionEnabled("demo")).toBe(false);
				expect(saved.getExtensionSettings("demo", scope)).toEqual({ other: 1 });
			});

			it("preserves stored extension settings when granting commands after a failed clear", async () => {
				const storage = failWriteStorage(
					1,
					JSON.stringify({ extensions: { demo: { settings: { mode: "safe" } } }, profiles: { work: {} } }),
				);
				const manager = SettingsManager.fromStorage(storage, { profile });
				manager.setExtensionSettings("demo", "global", undefined);
				await saveAfterFailure(manager, "global", () => manager.setExtensionRemoteSafeCommands("demo", ["status"]));
				const saved = SettingsManager.fromStorage(storage, { profile });
				expect(saved.getExtensionSettings("demo", "global")).toEqual({ mode: "safe" });
				expect(saved.getExtensionRemoteSafeCommands("demo")).toEqual(["status"]);
				manager.setExtensionSettings("demo", "global", undefined);
				await manager.flush();
				await saved.reload();
				expect(saved.getExtensionSettings("demo", "global")?.mode).toBeUndefined();
				expect(saved.getExtensionRemoteSafeCommands("demo")).toEqual(["status"]);
			});

			it("does not persist a rejected remote command grant through the same extension", async () => {
				const storage = failWriteStorage(1, seed);
				const manager = SettingsManager.fromStorage(storage, { profile });
				manager.setExtensionRemoteSafeCommands("demo", ["run"]);
				await saveAfterFailure(manager, "global", () => manager.setExtensionEnabled("demo", "global", true));
				expect(manager.getExtensionRemoteSafeCommands("demo")).toEqual(["run"]);
				const saved = SettingsManager.fromStorage(storage, { profile });
				expect(saved.getExtensionRemoteSafeCommands("demo")).toEqual([]);
				expect(saved.getStoredExtensionEnabled("demo", "global")).toBe(true);
			});
		});

		it.each(["compaction", "extensions"])("only notifies on a successful retry of %s", async (family) => {
			const storage = failWriteStorage(1);
			const { manager, observed, compaction, disable } = observeWrites(storage, family);
			disable();
			await saveAfterFailure(manager, "global", () => manager.setTransport("sse"));
			expect(compaction ? manager.getCompactionEnabled() : manager.getExtensionEnabled("demo")).toBe(false);
			expect(SettingsManager.fromStorage(storage).getGlobalSettings()).toEqual({ transport: "sse" });
			expect(observed).toEqual([]);
			disable();
			await manager.flush();
			expect(observed).toEqual([
				{
					transport: "sse",
					...(compaction ? { compaction: { enabled: false } } : { extensions: { demo: { enabled: false } } }),
				},
			]);
		});

		it.each(["compaction", "extensions"])(
			"keeps a failed %s edit separate from sibling notifications",
			async (family) => {
				const sibling = (count: number): Settings =>
					family === "compaction"
						? { compaction: { modelThresholds: { "faux/other": count } } }
						: { extensions: { other: { settings: { count } } } };
				const storage = failWriteStorage(1, JSON.stringify(sibling(1)));
				const { manager, observed, compaction } = observeWrites(storage, family);
				const edit = () =>
					compaction
						? manager.setCompactionThresholdTokens("faux/demo", 3)
						: manager.setExtensionEnabled("demo", "global", false);
				const editSibling = (count: number) =>
					compaction
						? manager.setCompactionThresholdTokens("faux/other", count)
						: manager.setExtensionSettings("other", "global", { count });
				edit();
				await saveAfterFailure(manager, "global", () => editSibling(1));
				expect(observed).toEqual([]);
				editSibling(2);
				await manager.flush();
				expect(observed).toEqual([sibling(2)]);
				edit();
				await manager.flush();
				expect(observed).toEqual([
					sibling(2),
					compaction
						? { compaction: { modelThresholds: { "faux/other": 2, "faux/demo": 3 } } }
						: { extensions: { other: { settings: { count: 2 } }, demo: { enabled: false } } },
				]);
				edit();
				await manager.flush();
				expect(observed).toHaveLength(2);
			},
		);
	});

	describe.each(["extensions", "compaction"])("queued %s notifications", (family) => {
		const saved = (count: number, enabled: boolean): Settings =>
			family === "compaction"
				? { compaction: { enabled, modelThresholds: { "faux/demo": count } } }
				: { extensions: { demo: { enabled, settings: { count } } } };

		it("publishes a withheld value only on a successful return to it", async () => {
			const storage = failWriteStorage([2, 4], JSON.stringify(saved(3, false)));
			const { manager, observed, edit, disable } = observeWrites(storage, family);
			edit(1);
			edit(2);
			await expect(manager.flush()).rejects.toThrow("injected settings write failure");
			expect(SettingsManager.fromStorage(storage).getGlobalSettings()).toEqual(saved(1, false));
			expect(observed).toEqual([]);

			disable(); // Already disabled: a successful but unchanged sibling cannot release the count.
			await manager.flush();
			expect(observed).toEqual([]);
			edit(1);
			await expect(manager.flush()).rejects.toThrow("injected settings write failure");
			expect(observed).toEqual([]);
			edit(1);
			await manager.flush();
			expect(observed).toEqual([saved(1, false)]);
			edit(1);
			await manager.flush();
			expect(observed).toHaveLength(1);
		});

		it.each([1, 3])("retires the withheld count when disabling, then saves %i", async (count) => {
			const storage = failWriteStorage(2, JSON.stringify(saved(3, true)));
			const { manager, observed, edit, disable } = observeWrites(storage, family);
			edit(1);
			edit(2);
			await expect(manager.flush()).rejects.toThrow("injected settings write failure");
			expect(observed).toEqual([]);
			disable();
			await manager.flush();
			expect(observed).toEqual([saved(1, false)]);
			edit(count);
			await manager.flush();
			expect(observed).toEqual(count === 1 ? [saved(1, false)] : [saved(1, false), saved(3, false)]);
		});

		it.each(["duplicate", "sibling", "superseding"])(
			"checks the durable value after a failed %s edit",
			async (kind) => {
				const storage = failWriteStorage(2);
				const { manager, observed, compaction, edit, disable } = observeWrites(storage, family);
				edit(1);
				if (kind === "sibling") disable();
				else edit(kind === "duplicate" ? 1 : 2);
				const failed = manager.flush();
				manager.setTransport("sse");
				await expect(failed).rejects.toThrow("injected settings write failure");
				await manager.flush();
				const saved = (count: number) => ({
					transport: "sse",
					...(compaction
						? { compaction: { modelThresholds: { "faux/demo": count } } }
						: { extensions: { demo: { settings: { count } } } }),
				});
				expect(SettingsManager.fromStorage(storage).getGlobalSettings()).toEqual(saved(1));
				if (kind === "superseding") {
					expect(observed).toEqual([]);
					edit(2);
					await manager.flush();
					expect(observed).toEqual([saved(2)]);
				} else expect(observed).toEqual([saved(1)]);
			},
		);
	});

	it.each([false, true])(
		"publishes both durable observer changes once at the last unrelated write (fails: %s)",
		async (fails) => {
			const storage = fails ? failWriteStorage(3) : new InMemorySettingsStorage();
			const manager = SettingsManager.fromStorage(storage);
			const compactions: Settings[] = [];
			const extensions: Settings[] = [];
			manager.subscribeCompactionSettings(() =>
				compactions.push(SettingsManager.fromStorage(storage).getGlobalSettings()),
			);
			manager.subscribeExtensionSettings(() =>
				extensions.push(SettingsManager.fromStorage(storage).getGlobalSettings()),
			);
			manager.setCompactionEnabled(false);
			manager.setExtensionEnabled("demo", "global", false);
			manager.setTransport("sse");
			if (fails) await expect(manager.flush()).rejects.toThrow("injected settings write failure");
			else await manager.flush();
			const expected = {
				compaction: { enabled: false },
				extensions: { demo: { enabled: false } },
				...(fails ? {} : { transport: "sse" }),
			};
			expect(compactions).toEqual([expected]);
			expect(extensions).toEqual([expected]);
		},
	);

	it.each([true, false])("only persists a rejected tracking ID on explicit opt-in (retry: %s)", async (retry) => {
		const storage = failWriteStorage(1);
		const manager = SettingsManager.fromStorage(storage);
		manager.setEnableAnalytics(true);
		await expect(manager.flush()).rejects.toThrow("injected settings write failure");
		const id = manager.getTrackingId();
		expect(id).toBeTruthy();
		manager.setTransport("sse");
		await manager.flush();
		const saved = SettingsManager.fromStorage(storage);
		expect(saved.getEnableAnalytics()).toBe(false);
		expect(saved.getTrackingId()).toBeUndefined();
		manager.setEnableAnalytics(retry);
		await manager.flush();
		await saved.reload();
		expect(saved.getEnableAnalytics()).toBe(retry);
		expect(saved.getTrackingId()).toBe(retry ? id : undefined);
	});

	it("keeps a tracking ID already saved by a second writer", async () => {
		const storage = new InMemorySettingsStorage();
		const first = SettingsManager.fromStorage(storage);
		const second = SettingsManager.fromStorage(storage);
		first.setEnableAnalytics(true);
		await first.flush();
		second.setEnableAnalytics(true);
		await second.flush();
		expect(SettingsManager.fromStorage(storage).getTrackingId()).toBe(first.getTrackingId());
	});

	describe("error tracking", () => {
		it("should reject a failed write watermark while allowing a later settings write", async () => {
			const storage = failWriteStorage(1);
			const manager = SettingsManager.fromStorage(storage);

			manager.setTheme("first");
			await expect(manager.flush()).rejects.toThrow("injected settings write failure");
			expect(manager.drainErrors()).toMatchObject([
				{ kind: "write", scope: "global", error: { message: "injected settings write failure" } },
			]);
			expect(manager.getLoadError("global")).toBeNull();

			manager.setTheme("second");
			await expect(manager.flush()).resolves.toBeUndefined();
			expect(SettingsManager.fromStorage(storage).getTheme()).toBe("second");
		});

		it.each([
			{ profile: undefined, queued: false },
			{ profile: "work", queued: false },
			{ profile: "work", queued: true },
		])(
			"does not retry a failed Fast default on a steering save ($profile, queued: $queued)",
			async ({ profile, queued }) => {
				const storage = failWriteStorage(1, JSON.stringify({ profiles: { work: {} } }));
				const manager = SettingsManager.fromStorage(storage, { profile });
				manager.setDefaultFastMode(true);
				const fastWrite = manager.flush();
				if (queued) manager.setSteeringMode("all");
				await expect(fastWrite).rejects.toThrow("injected settings write failure");
				if (!queued) manager.setSteeringMode("all");
				await manager.flush();

				const saved = SettingsManager.fromStorage(storage, { profile });
				expect(saved.getSteeringMode()).toBe("all");
				expect(saved.getGlobalEffectiveSettings()).not.toHaveProperty("defaultFastMode");
				expect(manager.getDefaultFastMode()).toBe(false);

				manager.setDefaultFastMode(true);
				await manager.flush();
				expect(manager.getDefaultFastMode()).toBe(true);
				expect(SettingsManager.fromStorage(storage, { profile }).getDefaultFastMode()).toBe(true);
			},
		);

		it("publishes a queued Fast change only after saving it in the original profile", async () => {
			const manager = SettingsManager.inMemory(
				{ defaultFastMode: true, profiles: { work: {} } },
				{ profile: "work" },
			);
			manager.setDefaultFastMode(false);
			expect(manager.getDefaultFastMode()).toBe(true);
			manager.setSteeringMode("all");
			manager.setActiveProfile(undefined);
			await manager.flush();
			expect(manager.getDefaultFastMode()).toBe(true);
			expect(manager.getGlobalSettings().profiles?.work).toEqual({ defaultFastMode: false, steeringMode: "all" });
			await manager.reload();
			expect(manager.getGlobalSettings().profiles?.work).toEqual({ defaultFastMode: false, steeringMode: "all" });
		});

		it.each(["global", "project"] as const)("rejects blocked %s saves until repair and reload", async (scope) => {
			const globalPath = join(agentDir, "settings.json");
			const projectPath = join(projectDir, ".volt", "settings.json");
			const brokenPath = scope === "global" ? globalPath : projectPath;
			const otherPath = scope === "global" ? projectPath : globalPath;
			writeFileSync(brokenPath, "[]");
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.drainErrors()).toMatchObject([{ kind: "load", scope }]);
			await expect(manager.flush()).resolves.toBeUndefined();
			expect(manager.drainErrors()).toEqual([]);

			const save = (target: "global" | "project", source: string) => {
				if (target === "global") manager.setPackages([source]);
				else manager.setProjectPackages([source]);
			};
			save(scope, "npm:blocked");
			await expect(manager.flush()).rejects.toThrow(`${scope} settings could not be loaded; repair them and reload`);
			expect(manager.drainErrors()).toMatchObject([{ kind: "write", scope }]);
			save(scope === "global" ? "project" : "global", "npm:other");
			await manager.flush();
			expect(JSON.parse(readFileSync(otherPath, "utf8")).packages).toEqual(["npm:other"]);
			expect(readFileSync(brokenPath, "utf8")).toBe("[]");

			writeFileSync(brokenPath, "{}");
			await manager.reload();
			expect(manager.getLoadError(scope)).toBeNull();
			save(scope, "npm:recovered");
			await manager.flush();
			expect(JSON.parse(readFileSync(brokenPath, "utf8")).packages).toEqual(["npm:recovered"]);
		});

		it("should collect and clear load errors via drainErrors", () => {
			const globalSettingsPath = join(agentDir, "settings.json");
			const projectSettingsPath = join(projectDir, ".volt", "settings.json");
			writeFileSync(globalSettingsPath, "{ invalid global json");
			writeFileSync(projectSettingsPath, "{ invalid project json");

			const manager = SettingsManager.create(projectDir, agentDir);
			const errors = manager.drainErrors();

			expect(errors).toHaveLength(2);
			expect(errors.map((e) => e.scope).sort()).toEqual(["global", "project"]);
			expect(manager.drainErrors()).toEqual([]);
			for (const { kind, scope, error } of errors) {
				expect(kind).toBe("load");
				expect(manager.getLoadError(scope)).toBe(error);
			}
		});
	});

	describe("project trust", () => {
		it("should skip project settings when project is not trusted", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, ".volt", "settings.json"), JSON.stringify({ theme: "project" }));

			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(manager.isProjectTrusted()).toBe(false);
			expect(manager.getTheme()).toBe("global");
			expect(manager.getProjectSettings()).toEqual({});
		});

		it("should reload project settings after trust changes to true", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "global" }));
			writeFileSync(join(projectDir, ".volt", "settings.json"), JSON.stringify({ theme: "project" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			manager.setProjectTrusted(true);

			expect(manager.isProjectTrusted()).toBe(true);
			expect(manager.getTheme()).toBe("project");
		});

		it("should fail project settings writes when project is not trusted", async () => {
			const projectSettingsPath = join(projectDir, ".volt", "settings.json");
			writeFileSync(projectSettingsPath, JSON.stringify({ packages: ["npm:existing"] }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });

			expect(() => manager.setProjectPackages(["npm:new"])).toThrow(
				"Project is not trusted; refusing to write project settings",
			);
			await manager.flush();

			expect(manager.getProjectSettings()).toEqual({});
			expect(JSON.parse(readFileSync(projectSettingsPath, "utf-8"))).toEqual({ packages: ["npm:existing"] });
		});

		it("should read default project trust from global settings only", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
			writeFileSync(join(projectDir, ".volt", "settings.json"), JSON.stringify({ defaultProjectTrust: "never" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getDefaultProjectTrust()).toBe("always");
		});

		it("should default invalid project trust settings to ask", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "sometimes" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getDefaultProjectTrust()).toBe("ask");
		});
	});

	describe("project settings directory creation", () => {
		it("should not create .volt folder when only reading project settings", () => {
			// Create agent dir with global settings, but NO .volt folder in project
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the .volt folder that beforeEach created
			rmSync(join(projectDir, ".volt"), { recursive: true });

			// Create SettingsManager (reads both global and project settings)
			const manager = SettingsManager.create(projectDir, agentDir);

			// .volt folder should NOT have been created just from reading
			expect(existsSync(join(projectDir, ".volt"))).toBe(false);

			// Settings should still be loaded from global
			expect(manager.getTheme()).toBe("dark");
		});

		it("should create .volt folder when writing project settings", async () => {
			// Create agent dir with global settings, but NO .volt folder in project
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			// Delete the .volt folder that beforeEach created
			rmSync(join(projectDir, ".volt"), { recursive: true });

			const manager = SettingsManager.create(projectDir, agentDir);

			// .volt folder should NOT exist yet
			expect(existsSync(join(projectDir, ".volt"))).toBe(false);

			// Write a project-specific setting
			manager.setProjectPackages([{ source: "npm:test-pkg" }]);
			await manager.flush();

			// Now .volt folder should exist
			expect(existsSync(join(projectDir, ".volt"))).toBe(true);

			// And settings file should be created
			expect(existsSync(join(projectDir, ".volt", "settings.json"))).toBe(true);
		});
	});

	describe("httpIdleTimeoutMs", () => {
		it("should default to 5 minutes", () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getHttpIdleTimeoutMs()).toBe(DEFAULT_HTTP_IDLE_TIMEOUT_MS);
		});

		it("should use merged global and project settings", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 300000 }));
			writeFileSync(join(projectDir, ".volt", "settings.json"), JSON.stringify({ httpIdleTimeoutMs: 0 }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getHttpIdleTimeoutMs()).toBe(0);
		});

		it("should reject invalid timeout values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ httpIdleTimeoutMs: -1 }));
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(() => manager.getHttpIdleTimeoutMs()).toThrow("Invalid httpIdleTimeoutMs setting");
		});
	});

	describe("TUI mode", () => {
		it("defaults to regular and persists fullscreen mode", async () => {
			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getTuiMode()).toBe("regular");

			manager.setTuiMode("fullscreen");
			await manager.flush();

			expect(manager.getTuiMode()).toBe("fullscreen");
			const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
			expect(savedSettings.tuiMode).toBe("fullscreen");
		});

		it("falls back to regular for unsupported values", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ tuiMode: "other" }));
			expect(SettingsManager.create(projectDir, agentDir).getTuiMode()).toBe("regular");
		});
	});

	it("validates and persists fullscreen settings", async () => {
		const manager = SettingsManager.create(projectDir, agentDir);
		expect(manager.getFullscreenExitOutput()).toBe("transcript");
		expect(manager.getFullscreenScrollbar()).toBe("auto");

		manager.setFullscreenExitOutput("resume-hint");
		manager.setFullscreenScrollbar("hidden");
		await manager.flush();
		const savedSettings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf-8"));
		expect(savedSettings.fullscreenExitOutput).toBe("resume-hint");
		expect(savedSettings.fullscreenScrollbar).toBe("hidden");

		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ fullscreenExitOutput: "nothing", fullscreenScrollbar: "sometimes" }),
		);
		const reloadedManager = SettingsManager.create(projectDir, agentDir);
		expect(reloadedManager.getFullscreenExitOutput()).toBe("transcript");
		expect(reloadedManager.getFullscreenScrollbar()).toBe("auto");
	});

	describe("shellCommandPrefix", () => {
		it("should load shellCommandPrefix from settings", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellCommandPrefix()).toBe("shopt -s expand_aliases");
		});

		it("should return undefined when shellCommandPrefix is not set", () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getShellCommandPrefix()).toBeUndefined();
		});

		it("should preserve shellCommandPrefix when saving unrelated settings", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ shellCommandPrefix: "shopt -s expand_aliases" }));

			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setTheme("light");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.shellCommandPrefix).toBe("shopt -s expand_aliases");
			expect(savedSettings.theme).toBe("light");
		});
	});

	describe("getSessionDir", () => {
		it("should return undefined when not set", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ theme: "dark" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBeUndefined();
		});

		it("should return global sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/tmp/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe("/tmp/sessions");
		});

		it("should return project sessionDir, overriding global", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/global/sessions" }));
			writeFileSync(join(projectDir, ".volt", "settings.json"), JSON.stringify({ sessionDir: "./sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe("./sessions");
		});

		it("should ignore project sessionDir when the project is not trusted", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "/global/sessions" }));
			writeFileSync(join(projectDir, ".volt", "settings.json"), JSON.stringify({ sessionDir: "./sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir, { projectTrusted: false });
			expect(manager.getSessionDir()).toBe("/global/sessions");
		});

		it("should expand ~ in sessionDir", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "~/sessions" }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getSessionDir()).toBe(join(homedir(), "sessions"));
		});
	});

	describe("turnDoneAlert", () => {
		it("should default to off", () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getTurnDoneAlert()).toBe("off");
		});

		it("should persist the terminal bell setting without dropping sibling terminal settings", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ terminal: { showImages: false } }));

			const manager = SettingsManager.create(projectDir, agentDir);
			manager.setTurnDoneAlert("bell");
			await manager.flush();

			const savedSettings = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(savedSettings.terminal).toEqual({ showImages: false, turnDoneAlert: "bell" });
			expect(manager.getTurnDoneAlert()).toBe("bell");
		});
	});

	describe("promptCache.retention", () => {
		it("defaults to short", () => {
			const manager = SettingsManager.inMemory();
			expect(manager.getPromptCacheRetention()).toBe("short");
			expect(manager.drainErrors()).toEqual([]);
		});

		it.each(["short", "long"] as const)("reads %s without reporting an error", (retention) => {
			const manager = SettingsManager.inMemory({ promptCache: { retention } });
			expect(manager.getPromptCacheRetention()).toBe(retention);
			expect(manager.drainErrors()).toEqual([]);
		});

		it.each(["LONG", "1h", "none", 1, null])("reports %j when settings load and applies short", (retention) => {
			const globalSettingsPath = join(agentDir, "settings.json");
			writeFileSync(globalSettingsPath, JSON.stringify({ promptCache: { retention } }));

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getPromptCacheRetention()).toBe("short");
			expect(manager.drainErrors().map(({ scope, error }) => [scope, error.message])).toEqual([
				["global", `"promptCache.retention" must be "short" or "long"; ${JSON.stringify(retention)} is ignored`],
			]);
		});

		it("reports an invalid value in the active profile, naming the profile, and applies short", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					promptCache: { retention: "long" },
					defaultProfile: "work",
					profiles: { work: { promptCache: { retention: "forever" } } },
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getPromptCacheRetention()).toBe("short");
			expect(manager.drainErrors().map(({ scope, error }) => [scope, error.message])).toEqual([
				["global", '"profiles.work.promptCache.retention" must be "short" or "long"; "forever" is ignored'],
			]);
		});

		it("reports an invalid value in a profile that is not active, in either scope", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					profiles: { dev: { promptCache: { retention: 1 } }, ok: { promptCache: { retention: "long" } } },
				}),
			);
			writeFileSync(
				join(projectDir, ".volt", "settings.json"),
				JSON.stringify({ profiles: { ci: { promptCache: { retention: "LONG" } } } }),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getPromptCacheRetention()).toBe("short");
			expect(manager.drainErrors().map(({ scope, error }) => [scope, error.message])).toEqual([
				["global", '"profiles.dev.promptCache.retention" must be "short" or "long"; 1 is ignored'],
				["project", '"profiles.ci.promptCache.retention" must be "short" or "long"; "LONG" is ignored'],
			]);
		});

		it("reports an invalid profile value again when settings reload", async () => {
			const globalSettingsPath = join(agentDir, "settings.json");
			writeFileSync(globalSettingsPath, JSON.stringify({ defaultProfile: "work", profiles: { work: {} } }));
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.drainErrors()).toEqual([]);

			writeFileSync(
				globalSettingsPath,
				JSON.stringify({ defaultProfile: "work", profiles: { work: { promptCache: { retention: "forever" } } } }),
			);
			await manager.reload();

			expect(manager.getPromptCacheRetention()).toBe("short");
			expect(manager.drainErrors().map(({ error }) => error.message)).toEqual([
				'"profiles.work.promptCache.retention" must be "short" or "long"; "forever" is ignored',
			]);
		});

		it("reports an invalid value again when settings reload", async () => {
			const globalSettingsPath = join(agentDir, "settings.json");
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.drainErrors()).toEqual([]);

			writeFileSync(globalSettingsPath, JSON.stringify({ promptCache: { retention: "forever" } }));
			await manager.reload();

			expect(manager.getPromptCacheRetention()).toBe("short");
			expect(manager.drainErrors()).toHaveLength(1);

			writeFileSync(globalSettingsPath, JSON.stringify({ promptCache: { retention: "long" } }));
			await manager.reload();

			expect(manager.getPromptCacheRetention()).toBe("long");
			expect(manager.drainErrors()).toEqual([]);
		});
	});

	describe("extensions.<id>.remoteSafeCommands", () => {
		it("reads the global list, with the active profile's", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					extensions: { goal: { remoteSafeCommands: ["goal-pause"] }, other: { enabled: false } },
					defaultProfile: "phone",
					profiles: { phone: { extensions: { goal: { remoteSafeCommands: ["goal-pause", "goal-resume"] } } } },
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getExtensionRemoteSafeCommands("goal")).toEqual(["goal-pause", "goal-resume"]);
			expect(manager.getExtensionRemoteSafeCommands("other")).toEqual([]);
			expect(manager.getExtensionRemoteSafeCommands("missing")).toEqual([]);
			expect(manager.drainErrors()).toEqual([]);
		});

		it("lets a profile clear the global list", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({
					extensions: { goal: { remoteSafeCommands: ["goal-pause"] } },
					defaultProfile: "desk",
					profiles: { desk: { extensions: { goal: { remoteSafeCommands: null } } } },
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getExtensionRemoteSafeCommands("goal")).toEqual([]);
			expect(manager.drainErrors()).toEqual([]);
		});

		it("ignores a trusted project's list, with a warning", () => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ extensions: { goal: { remoteSafeCommands: ["goal-pause"] } } }),
			);
			writeFileSync(
				join(projectDir, ".volt", "settings.json"),
				JSON.stringify({
					extensions: { goal: { remoteSafeCommands: ["goal", "goal-resume"] } },
					profiles: { ci: { extensions: { goal: { remoteSafeCommands: ["goal"] } } } },
				}),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getExtensionRemoteSafeCommands("goal")).toEqual(["goal-pause"]);
			expect(manager.drainErrors().map(({ scope, error }) => [scope, error.message])).toEqual([
				[
					"project",
					'"extensions.goal.remoteSafeCommands" is ignored in project settings; set it in the global settings',
				],
				[
					"project",
					'"profiles.ci.extensions.goal.remoteSafeCommands" is ignored in project settings; set it in the global settings',
				],
			]);
		});

		it.each(["goal-pause", ["goal-pause", 1], { "goal-pause": true }])("reports %j and grants nothing", (value) => {
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ extensions: { goal: { remoteSafeCommands: value } } }),
			);

			const manager = SettingsManager.create(projectDir, agentDir);

			expect(manager.getExtensionRemoteSafeCommands("goal")).toEqual([]);
			expect(manager.drainErrors().map(({ scope, error }) => [scope, error.message])).toEqual([
				["global", '"extensions.goal.remoteSafeCommands" must be a list of command names; it is ignored'],
			]);
		});

		it("replaces the global list, keeping the entry's other keys, and removes an empty one", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({ extensions: { goal: { enabled: true, remoteSafeCommands: ["goal"] }, other: {} } }),
			);
			const manager = SettingsManager.create(projectDir, agentDir);

			manager.setExtensionRemoteSafeCommands("goal", ["goal-pause", "goal-status", "goal-pause"]);
			await manager.flush();
			expect(JSON.parse(readFileSync(settingsPath, "utf-8")).extensions).toEqual({
				goal: { enabled: true, remoteSafeCommands: ["goal-pause", "goal-status"] },
				other: {},
			});
			expect(manager.getExtensionRemoteSafeCommands("goal")).toEqual(["goal-pause", "goal-status"]);

			manager.setExtensionRemoteSafeCommands("goal", []);
			await manager.flush();
			expect(JSON.parse(readFileSync(settingsPath, "utf-8")).extensions).toEqual({
				goal: { enabled: true },
				other: {},
			});
			expect(manager.getExtensionRemoteSafeCommands("goal")).toEqual([]);
		});

		it("writes the active profile's list, where an empty one overrides the base list", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(
				settingsPath,
				JSON.stringify({
					extensions: { goal: { remoteSafeCommands: ["goal-pause"] } },
					defaultProfile: "desk",
					profiles: { desk: {} },
				}),
			);
			const manager = SettingsManager.create(projectDir, agentDir);

			manager.setExtensionRemoteSafeCommands("goal", []);
			await manager.flush();

			const saved = JSON.parse(readFileSync(settingsPath, "utf-8"));
			expect(saved.extensions).toEqual({ goal: { remoteSafeCommands: ["goal-pause"] } });
			expect(saved.profiles.desk).toEqual({ extensions: { goal: { remoteSafeCommands: [] } } });
			expect(manager.getExtensionRemoteSafeCommands("goal")).toEqual([]);
		});

		it("is kept when the extension's settings or enablement are written", async () => {
			const settingsPath = join(agentDir, "settings.json");
			writeFileSync(settingsPath, JSON.stringify({ extensions: { goal: { remoteSafeCommands: ["goal-pause"] } } }));
			const manager = SettingsManager.create(projectDir, agentDir);

			manager.setExtensionSettings("goal", "global", { mode: "fast" });
			manager.setExtensionEnabled("goal", "global", false);
			await manager.flush();

			expect(JSON.parse(readFileSync(settingsPath, "utf-8")).extensions.goal).toEqual({
				remoteSafeCommands: ["goal-pause"],
				settings: { mode: "fast" },
				enabled: false,
			});
			expect(manager.getExtensionRemoteSafeCommands("goal")).toEqual(["goal-pause"]);
		});
	});

	describe("contextWarningTokens", () => {
		it("should default to 350k tokens", () => {
			const manager = SettingsManager.create(projectDir, agentDir);
			expect(manager.getContextWarningTokens()).toBe(350_000);
		});

		it("should use a configured threshold and allow zero to disable it", () => {
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ warnings: { contextTokens: 425_500 } }));
			const configured = SettingsManager.create(projectDir, agentDir);
			expect(configured.getContextWarningTokens()).toBe(425_500);

			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ warnings: { contextTokens: 0 } }));
			const disabled = SettingsManager.create(projectDir, agentDir);
			expect(disabled.getContextWarningTokens()).toBe(0);
		});
	});
});
