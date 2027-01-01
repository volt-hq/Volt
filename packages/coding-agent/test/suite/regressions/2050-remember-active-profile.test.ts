// Regression: https://github.com/volt-hq/Volt/issues/2050
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { expect, it, onTestFinished, vi } from "vitest";
import type { Settings, SettingsManager } from "../../../src/core/settings-manager.ts";
import { encodeSolidPng } from "../../utilities/test-images.ts";
import { createTuiHarness, waitForScreen } from "../tui-harness.ts";

it.each(["regular", "fullscreen"] as const)(
	"remembers the host's first global profile save on Ctrl+D in %s mode",
	async (tuiMode) => {
		const harness = await createTuiHarness({
			models: [{ id: "faux-1", input: ["text", "image"] }],
			beforeCreate(manager) {
				const dir = join(manager.getCwd(), ".volt");
				const path = join(dir, "settings.json");
				if (existsSync(path)) return;
				mkdirSync(dir, { recursive: true });
				writeFileSync(path, JSON.stringify({ profiles: { review: {} } }));
			},
		});
		onTestFinished(() => harness.cleanup());
		const host = harness.startup.session.settingsManager;
		expect(host.isProjectTrusted()).toBe(true);
		host.setActiveProfile("review");
		const tui = await harness.startMode({ tuiMode });
		const display = (tui.mode as unknown as { settingsManager: SettingsManager }).settingsManager;
		expect(display).not.toBe(host);
		expect(display.getActiveProfile()).toBe("review");
		expect(display.getGlobalSettings().profiles?.review).toBeUndefined();

		await tui.submit("/settings");
		await waitForScreen(tui, "Type to search");
		tui.terminal.sendInput("block");
		expect(await waitForScreen(tui, "› Block images")).toMatch(/› Block images +○ Off/);
		tui.terminal.sendInput("\r");
		await vi.waitFor(() => expect(host.getBlockImages()).toBe(true));
		await host.flush();
		tui.terminal.sendInput("\x1b");
		const saved = (): Settings => JSON.parse(readFileSync(join(harness.tempDir, "settings.json"), "utf8"));
		expect(saved().profiles?.review?.images?.blockImages).toBe(true);
		expect(saved().defaultProfile).toBeUndefined();

		const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
		onTestFinished(() => exit.mockRestore());
		tui.terminal.sendInput("\x04");
		await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0));
		expect(saved()).toMatchObject({
			defaultProfile: "review",
			profiles: { review: { images: { blockImages: true } } },
		});

		const fresh = await harness.openStartup();
		expect(fresh.session.settingsManager.getActiveProfile()).toBe("review");
		writeFileSync(join(harness.tempDir, "swatch.png"), encodeSolidPng(2, 2));
		const read = fauxToolCall("read", { path: "swatch.png" });
		let messages: Context["messages"] = [];
		harness.faux.setResponses([
			fauxAssistantMessage(read, { stopReason: "toolUse" }),
			(context) => {
				messages = context.messages;
				return fauxAssistantMessage("Done");
			},
		]);
		await fresh.session.prompt("check swatch");
		const result = messages.find((message) => message.role === "toolResult" && message.toolCallId === read.id);
		if (result?.role !== "toolResult") throw new Error("Missing read result");
		expect(result.isError).toBe(false);
		expect(result.content).toContainEqual({ type: "text", text: "Image reading is disabled." });
		expect(result.content).not.toContainEqual(expect.objectContaining({ type: "image" }));
	},
);
