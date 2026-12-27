import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getKeybindings } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import type { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import { createTuiHarness, renderedScreen, type TuiHarness, waitForScreen } from "../tui-harness.ts";

type KeybindingsExample = Record<string, string | string[]>;

/** The JSON of the keybindings doc's Vim Example, as a user copies it into keybindings.json. */
function vimExample(): string {
	const doc = readFileSync(new URL("../../../docs/keybindings.md", import.meta.url), "utf-8");
	const block = /### Vim Example\n\n```json\n([\s\S]*?)\n```/.exec(doc);
	if (!block?.[1]) throw new Error("keybindings.md has no Vim Example");
	return block[1];
}

/** The legacy terminal input for the `alt+<letter>` key the example binds to `action`. */
function altLetterInput(example: KeybindingsExample, action: string): string {
	const key = [example[action] ?? []].flat().find((candidate) => /^alt\+[a-z]$/.test(candidate));
	if (!key) throw new Error(`The Vim Example binds no alt+<letter> key to ${action}`);
	return `\x1b${key.slice("alt+".length)}`;
}

/**
 * The keybindings doc's Vim Example works as written: each alt+<letter> key it
 * binds to cursor movement reaches the editor, including alt+j, which the work
 * tabs and the work inspector claim by default, and the work inspector opens on
 * the key the example moves it to.
 */
describe.each(["at startup", "after /reload"])("regression #792: the keybindings doc's Vim Example %s", (when) => {
	const json = vimExample();
	const example = JSON.parse(json) as KeybindingsExample;
	let harness: TuiHarness | undefined;

	afterEach(async () => {
		await harness?.cleanup();
		harness = undefined;
	});

	it.each([
		["as written", json],
		["with a trailing object comma", json.replace(/\s*}$/, ",\n}")],
		["with a trailing list comma", json.replace("]", ",]")],
		["with a line comment", json.replace("{", "{ // Vim keys")],
	])("moves the cursor and opens the work inspector %s", async (_variant, contents) => {
		harness = await createTuiHarness({
			globalSettings: { theme: "dark", quietStartup: true, lsp: { enabled: false }, retry: { enabled: false } },
		});
		const path = join(harness.tempDir, "keybindings.json");
		if (when === "at startup") writeFileSync(path, contents);
		const tui = await harness.startMode({ columns: 100, rows: 30 });
		if (when === "after /reload") {
			writeFileSync(path, contents);
			await tui.submit("/reload");
		}
		expect(await renderedScreen(tui)).not.toContain("keybindings.json");
		const editor = (tui.mode as unknown as { defaultEditor: CustomEditor }).defaultEditor;

		// The key that moves the cursor down is one the TUI handles before the editor, unless the example takes it away.
		const down = altLetterInput(example, "tui.editor.cursorDown");
		const actions = ["app.work.open", "app.work.tab.next"] as const;
		expect(actions.filter((action) => new KeybindingsManager().matches(down, action))).toEqual([...actions]);
		expect(actions.filter((action) => getKeybindings().matches(down, action))).toEqual([]);

		editor.setText("abc def\nghi jkl");
		expect(editor.getCursor()).toEqual({ line: 1, col: 7 });
		const moves: Array<[action: string, cursor: { line: number; col: number }]> = [
			["tui.editor.cursorUp", { line: 0, col: 7 }],
			["tui.editor.cursorDown", { line: 1, col: 7 }],
			["tui.editor.cursorLeft", { line: 1, col: 6 }],
			["tui.editor.cursorRight", { line: 1, col: 7 }],
			["tui.editor.cursorWordLeft", { line: 1, col: 4 }],
			["tui.editor.cursorWordRight", { line: 1, col: 7 }],
		];
		for (const [action, cursor] of moves) {
			tui.terminal.sendInput(altLetterInput(example, action));
			await vi.waitFor(() => expect(editor.getCursor(), action).toEqual(cursor));
			expect(await renderedScreen(tui), action).not.toContain("─ Work ");
		}

		tui.terminal.sendInput(altLetterInput(example, "app.work.open"));
		await waitForScreen(tui, "─ Work ");
	});
});
