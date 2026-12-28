import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import type { SettingsScope } from "../../../src/core/settings-manager.ts";
import { connectRelayedPhone, createTuiHarness, relayPhone, relayPreamble } from "../tui-harness.ts";

const files = { global: "settings.json", project: join(".volt", "settings.json") };
const marker = "BAD1980";
const broken = `{"theme":${marker}}`;
const reason = { code: "failed", message: "Unexpected token in JSON" };

async function start(scope: SettingsScope) {
	const harness = await createTuiHarness({
		globalSettings: {},
		beforeCreate(manager) {
			const project = join(manager.getCwd(), files.project);
			mkdirSync(dirname(project), { recursive: true });
			writeFileSync(project, "{}");
		},
	});
	onTestFinished(() => harness.cleanup());
	const settings = harness.startup.session.settingsManager;
	expect(settings.isProjectTrusted()).toBe(true);
	expect(settings.getLoadError(scope)).toBeNull();
	return { harness, settings, file: join(harness.tempDir, files[scope]) };
}

describe("#1980: settings files broken after loading", () => {
	it.each([
		{ scope: "global", text: broken, message: reason.message },
		{ scope: "project", text: broken, message: reason.message },
		{
			scope: "global",
			text: `{"theme":"${marker}",}`,
			message: "Expected double-quoted property name in JSON at position 19 (line 1 column 20)",
		},
	] as const)("reports only $message for a $scope write and permits a retry", async ({ scope, text, message }) => {
		const { settings, file } = await start(scope);
		writeFileSync(file, text);
		settings.setExtensionEnabled("demo", scope, false);
		const failure = await settings.flush().catch((error: unknown) => error);
		const diagnostics = settings.drainErrors();
		expect(diagnostics).toMatchObject([{ kind: "write", scope }]);
		for (const error of [failure, diagnostics[0]!.error]) {
			expect(error).toBeInstanceOf(SyntaxError);
			expect(error).toMatchObject({ message });
			expect(error).not.toHaveProperty("cause");
		}
		expect(readFileSync(file, "utf8")).toBe(text);

		writeFileSync(file, '{"quietStartup":true}');
		settings.setExtensionEnabled("demo", scope, false);
		await settings.flush();
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			quietStartup: true,
			extensions: { demo: { enabled: false } },
		});
	});

	it.each([
		["set_default_thinking_level", "global"],
		["set_auto_compaction", "global"],
		["set_compaction_threshold", "global"],
		["set_extension_enabled", "global"],
		["set_extension_enabled", "project"],
	] as const)("rejects a paired %s save without quoting the %s file", async (name, scope) => {
		const { harness, settings, file } = await start(scope);
		const { id, session } = harness.startup;
		const phone = await connectRelayedPhone(relayPhone(harness, relayPreamble(id, harness.tempDir)), id);
		onTestFinished(() => phone.close());
		const model = session.model!;
		const target = {
			provider: model.provider,
			modelId: model.id,
			expectedProfile: settings.getActiveProfile() ?? "",
		};
		const input = {
			set_default_thinking_level: { level: "high" },
			set_auto_compaction: { ...target, enabled: false },
			set_compaction_threshold: { ...target, tokens: 350000 },
			set_extension_enabled: { id: "test-extension", scope, enabled: false },
		}[name];
		writeFileSync(file, broken);
		expect(await phone.intent(name, input)).toMatchObject({ type: "rejected", reason });
		expect(JSON.stringify(phone.frames)).not.toContain(marker);
		expect(readFileSync(file, "utf8")).toBe(broken);
	});

	it("rejects local set_settings without quoting the global file", async () => {
		const { harness, file } = await start("global");
		const client = await harness.connect();
		writeFileSync(file, broken);
		await expect(client.intent("set_settings", { blockImages: true })).rejects.toMatchObject({
			message: reason.message,
			reason,
		});
		expect(readFileSync(file, "utf8")).toBe(broken);
	});
});
