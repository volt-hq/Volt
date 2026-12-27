// Regression: https://github.com/volt-hq/Volt/issues/1841
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTuiHarness, type TuiHarness, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

const ENTER = "\r";
const BACKSPACE = "\x7f";
const CTRL_R = "\x1b[114;5u";

let harness: TuiHarness | undefined;
afterEach(async () => {
	await harness?.cleanup();
	harness = undefined;
});

/** The TUI on a stored conversation of one finished turn. */
async function start(): Promise<TuiModeFixture> {
	harness = await createTuiHarness({
		globalSettings: { quietStartup: true, lsp: { enabled: false } },
		startup: {
			seed: async (writer) => {
				await writer.appendMessage({ role: "user", content: "a question", timestamp: 1 });
				await writer.appendMessage(fauxAssistantMessage("an answer", { timestamp: 2 }));
			},
		},
	});
	return harness.startMode();
}

function press(tui: TuiModeFixture, ...keys: string[]): void {
	for (const key of keys) tui.terminal.sendInput(key);
}

describe("fields that open with text take keys at its end", () => {
	it("renames a conversation in /resume", async () => {
		const tui = await start();
		await tui.submit("/name Old name");
		await vi.waitFor(() => expect(tui.store.state.name).toBe("Old name"));

		void tui.submit("/resume");
		await waitForScreen(tui, "Resume Session", "› Old name");
		press(tui, CTRL_R);
		await waitForScreen(tui, "Rename Session", "> Old name");
		press(tui, BACKSPACE, "X", ENTER);

		await vi.waitFor(() => expect(tui.store.state.name).toBe("Old namX"));
	});

	it("changes the label of an entry in /tree", async () => {
		const tui = await start();
		void tui.submit("/tree");
		await waitForScreen(tui, "Session Tree", "assistant: an answer");
		press(tui, "L");
		await waitForScreen(tui, "Label (empty to remove)");
		press(tui, "mark", ENTER);
		await waitForScreen(tui, "[mark]");

		press(tui, "L");
		await waitForScreen(tui, "Label (empty to remove)", "> mark");
		press(tui, BACKSPACE, "X", ENTER);

		await waitForScreen(tui, "[marX]");
		await vi.waitFor(() =>
			expect([...tui.store.state.labels.values()].map((label) => label.label)).toEqual(["marX"]),
		);
	});

	it("continues the search that /model opens with", async () => {
		const tui = await start();
		void tui.submit("/model claude");
		await waitForScreen(tui, "> claude");
		press(tui, "-b");
		await waitForScreen(tui, "> claude-b");
	});
});
