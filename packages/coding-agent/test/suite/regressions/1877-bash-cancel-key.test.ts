/**
 * #1877: the card of a running `!` command, and the warning about sending a
 * second one, name the user's key for `app.interrupt`, which cancels it. The
 * card used to name Ctrl+C too, which does not, and the warning a fixed Esc.
 */

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import { createTuiHarness, type TuiHarness, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};

const CASES = (["regular", "fullscreen"] as const).flatMap((tuiMode) => [
	{ tuiMode, key: "escape", input: "\x1b", keybindings: undefined },
	{ tuiMode, key: "ctrl+x", input: "\x18", keybindings: { "app.interrupt": "ctrl+x" } },
]);

let harness: TuiHarness | undefined;

afterEach(async () => {
	await harness?.cleanup();
	harness = undefined;
});

/** Type `text` and press Enter. */
function send(tui: TuiModeFixture, text: string): void {
	tui.terminal.sendInput(text);
	tui.terminal.sendInput("\r");
}

describe("the key that cancels a running `!` command (#1877)", () => {
	it.each(CASES)("is named and works in $tuiMode mode: $key", async ({ tuiMode, key, input, keybindings }) => {
		harness = await createTuiHarness({ globalSettings: SETTINGS });
		const { session } = harness.startup;
		if (keybindings) writeFileSync(join(harness.tempDir, "keybindings.json"), JSON.stringify(keybindings));
		const tui = await harness.startMode({ tuiMode });
		const { editor } = tui.mode as unknown as { editor: CustomEditor };

		send(tui, "!sleep 60");
		await waitForScreen(tui, "$ sleep 60 [running]", `Running (${key} to cancel)`);

		send(tui, "!echo again");
		await waitForScreen(tui, `A bash command is already running. Press ${key} to cancel it first.`);
		expect(editor.getText()).toBe("!echo again");

		tui.terminal.sendInput(input);
		await waitForScreen(tui, "$ sleep 60 [cancelled]");
		await vi.waitFor(() =>
			expect(session.messages.at(-1)).toMatchObject({
				role: "bashExecution",
				command: "sleep 60",
				cancelled: true,
			}),
		);
	});
});
