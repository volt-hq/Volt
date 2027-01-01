import { mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { SettingsManager, type TuiMode } from "../../../src/core/settings-manager.ts";
import { createTuiHarness, waitForScreen } from "../tui-harness.ts";

const ENTER = "\r";
const ESC = "\x1b";
const DOWN = "\x1b[B";
const locked = "Lock file is already being held";

async function start(tuiMode: TuiMode) {
	const harness = await createTuiHarness({
		globalSettings: {
			defaultProjectTrust: "ask",
			editorPaddingX: 0,
			images: { blockImages: true },
			warnings: { anthropicExtraUsage: true },
			transport: "auto",
		},
	});
	onTestFinished(() => harness.cleanup());
	const tui = await harness.startMode({ tuiMode });
	const file = join(harness.tempDir, "settings.json");
	const lock = join(harness.tempDir, "settings.json.lock");
	let currentLabel = "";
	return {
		display: (tui.mode as unknown as { settingsManager: SettingsManager }).settingsManager,
		host: harness.startup.session.settingsManager,
		fresh: () => SettingsManager.create(harness.tempDir, harness.tempDir),
		async select(label: string) {
			currentLabel = label;
			void tui.submit("/settings");
			await waitForScreen(tui, "Type to search");
			tui.terminal.sendInput(label.replaceAll(" ", ""));
			const expectedLabel = label === "Warnings" ? "Anthropic extra usage" : label;
			await waitForScreen(tui, `› ${expectedLabel}`);
		},
		change() {
			tui.terminal.sendInput(ENTER);
			if (
				currentLabel === "Default project trust" ||
				currentLabel === "Editor padding" ||
				currentLabel === "Transport"
			) {
				tui.terminal.sendInput(DOWN);
				tui.terminal.sendInput(ENTER);
			}
		},
		close(_label: string) {
			tui.terminal.sendInput(ESC);
		},
		async underLock(attempt: () => Promise<void>) {
			const before = readFileSync(file, "utf8");
			mkdirSync(lock);
			try {
				await attempt();
				expect(readFileSync(file, "utf8")).toBe(before);
			} finally {
				rmdirSync(lock);
			}
		},
	};
}

describe.each(["regular", "fullscreen"] as const)("#1943: failed /settings changes in %s", (mode) => {
	it.each(["ask", "never"])("Editor padding preserves %s after Always trust failed", async (savedTrust) => {
		const { display, fresh, select, change, close, underLock } = await start(mode);
		await select("Default project trust");
		await underLock(async () => {
			change();
			expect(display.getDefaultProjectTrust()).toBe("always");
			await expect(display.flush()).rejects.toThrow(locked);
		});
		close("Default project trust");
		expect(fresh().getDefaultProjectTrust()).toBe("ask");
		if (savedTrust === "never") {
			const other = fresh();
			other.setDefaultProjectTrust("never");
			await other.flush();
		}
		await select("Editor padding");
		change();
		close("Editor padding");
		await display.flush();
		expect(display.getDefaultProjectTrust()).toBe("always");
		expect(fresh().getGlobalSettings()).toMatchObject({ defaultProjectTrust: savedTrust, editorPaddingX: 1 });
	});

	it.each(["Block images", "Warnings"])("Transport does not retry a failed %s toggle", async (label) => {
		const { host, fresh, select, change, close, underLock } = await start(mode);
		const enabled = (manager: SettingsManager) =>
			label === "Block images" ? manager.getBlockImages() : manager.getWarnings().anthropicExtraUsage;
		await select(label);
		await underLock(async () => {
			change();
			await vi.waitFor(() => expect(enabled(host)).toBe(false));
			await expect(host.flush()).rejects.toThrow(locked);
			close(label);
		});
		await select("Transport");
		change();
		close("Transport");
		await vi.waitFor(() => expect(fresh().getTransport()).toBe("sse"));
		expect(enabled(fresh())).toBe(true);
		expect(enabled(host)).toBe(false);

		// The selector starts at the live value. Toggle back, then deliberately repeat the rejected choice.
		await select(label);
		change();
		await vi.waitFor(() => expect(enabled(host)).toBe(true));
		await host.flush();
		change();
		close(label);
		await vi.waitFor(() => expect(enabled(fresh())).toBe(false));
		expect(fresh().getTransport()).toBe("sse");
	});
});
