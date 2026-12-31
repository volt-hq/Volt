import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pendingSetupSteps, supportsFirstTimeSetup } from "../src/cli/startup-ui.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.ts";

describe("first-time setup eligibility", () => {
	beforeEach(() => {
		vi.stubEnv("VOLT_EXPERIMENTAL", undefined);
		vi.stubEnv(ENV_AGENT_DIR, undefined);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("supports the default agent directory but not a custom one", () => {
		expect(supportsFirstTimeSetup()).toBe(true);
		vi.stubEnv(ENV_AGENT_DIR, "custom");
		expect(supportsFirstTimeSetup()).toBe(false);
	});

	it("offers the same unanswered questions to new and upgrading users", () => {
		expect(pendingSetupSteps(SettingsManager.inMemory())).toEqual(["theme", "tuiMode"]);
		const upgraded = SettingsManager.inMemory({ lastChangelogVersion: "0.9.0", quietStartup: true });
		expect(pendingSetupSteps(upgraded)).toEqual(["theme", "tuiMode"]);
	});

	it("respects explicit preferences, including regular mode and an analytics opt-out", () => {
		vi.stubEnv("VOLT_EXPERIMENTAL", "1");
		const settings = SettingsManager.inMemory({ tuiMode: "regular", enableAnalytics: false });
		expect(pendingSetupSteps(settings)).toEqual(["theme"]);
	});

	it("respects the active global profile and keeps question history global", () => {
		const settings = SettingsManager.inMemory({
			defaultProfile: "work",
			profiles: { work: { theme: "light" }, personal: {} },
			setupQuestionsAsked: { tuiMode: true },
		});
		expect(pendingSetupSteps(settings)).toEqual([]);
		settings.setActiveProfile("personal");
		expect(pendingSetupSteps(settings)).toEqual(["theme"]);
	});

	it("does not mistake unreadable global settings for an unanswered setup", () => {
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () => "{");
		expect(pendingSetupSteps(SettingsManager.fromStorage(storage))).toEqual([]);
	});
});

describe("analytics settings", () => {
	it("defaults to disabled with no tracking identifier", () => {
		const manager = SettingsManager.inMemory();

		expect(manager.getEnableAnalytics()).toBe(false);
		expect(manager.getTrackingId()).toBeUndefined();
	});

	it("generates a tracking identifier on opt-in", () => {
		const manager = SettingsManager.inMemory();

		manager.setEnableAnalytics(true);

		expect(manager.getEnableAnalytics()).toBe(true);
		expect(manager.getTrackingId()).toMatch(/^[0-9a-f-]{36}$/);
	});

	it("does not generate a tracking identifier on opt-out", () => {
		const manager = SettingsManager.inMemory();

		manager.setEnableAnalytics(false);

		expect(manager.getEnableAnalytics()).toBe(false);
		expect(manager.getTrackingId()).toBeUndefined();
	});

	it("keeps the tracking identifier when toggling analytics", () => {
		const manager = SettingsManager.inMemory();

		manager.setEnableAnalytics(true);
		const trackingId = manager.getTrackingId();
		manager.setEnableAnalytics(false);
		manager.setEnableAnalytics(true);

		expect(manager.getTrackingId()).toBe(trackingId);
	});
});
