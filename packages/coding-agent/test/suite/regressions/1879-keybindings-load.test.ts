import * as fs from "node:fs";
import { join } from "node:path";
import { getKeybindings } from "@hansjm10/volt-tui";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import type { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
} from "../tui-harness.ts";

// Deny only the fixture read, including on Windows and when the test runner owns the file as root.
const denied = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof fs>();
	return {
		...actual,
		readFileSync(...args: Parameters<typeof actual.readFileSync>) {
			if (args[0] === denied.path) throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
			return actual.readFileSync(...args);
		},
	};
});

const CUSTOM = JSON.stringify({ "tui.editor.cursorUp": "alt+k", "tui.editor.cursorLeft": "alt+h" });
const MISSING_COMMA = CUSTOM.replace(",", " ");
const SUCCESS = "Reloaded keybindings, extensions, skills, prompts, themes";
const PARTIAL = "Reloaded extensions, skills, prompts, themes";

function malformed(name: string, text: string) {
	try {
		JSON.parse(text);
	} catch (error) {
		if (error instanceof SyntaxError) return { name, text, reason: error.message };
		throw error;
	}
	throw new Error(`Expected malformed JSON: ${name}`);
}

const failures = [
	malformed("missing comma", MISSING_COMMA),
	malformed("missing brace", CUSTOM.slice(0, -1)),
	malformed("lone comma in an object", "{,}"),
	malformed("lone comma in a shortcut list", '{"tui.input.submit":[,]}'),
	malformed("empty file", ""),
	{ name: "array", text: "[]", reason: "Expected a JSON object" },
	{ name: "unreadable file", text: undefined, reason: "EACCES: permission denied" },
];

/** Move up and left in a two-line draft, then insert a letter there. */
async function checkShortcuts(tui: TuiModeFixture, up: string, left: string): Promise<void> {
	const editor = tui.ui.getFocusedComponent();
	assert.instanceOf(editor, CustomEditor);
	editor.setText("ab\ncd");
	for (const input of [up, left, "x"]) tui.terminal.sendInput(input);
	await vi.waitFor(() => expect(editor.getText()).toBe("axb\ncd"));
	editor.setText("");
}

async function reload(tui: TuiModeFixture, expected: string): Promise<string> {
	await tui.submit("/reload");
	const screen = await renderedScreen(tui);
	const status = screen.split("\n").find((line) => line.trimStart().startsWith("Reloaded "));
	expect.soft(status?.trim()).toBe(expected);
	return screen;
}

describe("regression #1879: reading keybindings.json", () => {
	let harness: TuiHarness;
	let path: string;

	async function setup(options: TuiHarnessOptions = {}) {
		harness = await createTuiHarness({
			...options,
			globalSettings: {
				theme: "dark",
				quietStartup: true,
				lsp: { enabled: false },
				retry: { enabled: false },
				...options.globalSettings,
			},
		});
		path = join(harness.tempDir, "keybindings.json");
	}

	afterEach(async () => {
		denied.path = undefined;
		await harness?.cleanup();
	});

	async function startWithCustomKeys(options?: TuiHarnessOptions): Promise<TuiModeFixture> {
		await setup(options);
		fs.writeFileSync(path, CUSTOM);
		const tui = await harness.startMode({ columns: 240 });
		await checkShortcuts(tui, "\x1bk", "\x1bh");
		return tui;
	}

	function breakFile(text: string | undefined): void {
		fs.writeFileSync(path, text ?? CUSTOM);
		if (text === undefined) denied.path = path;
	}

	function expectError(screen: string, reason: string): void {
		expect(screen).toContain("Error:");
		expect(screen).toContain(reason);
		expect(screen).toContain(path);
	}

	describe.each(failures)("$name", ({ text, reason }) => {
		it.each(["regular", "fullscreen"] as const)(
			"reports the problem and starts with defaults in %s mode",
			async (tuiMode) => {
				await setup();
				breakFile(text);
				const tui = await harness.startMode({ columns: 240, tuiMode });
				expectError(await renderedScreen(tui), reason);
				await checkShortcuts(tui, "\x1b[A", "\x1b[D");
			},
		);

		it("keeps both shortcuts and reports only the resources /reload loaded", async () => {
			const tui = await startWithCustomKeys();
			breakFile(text);
			const screen = await reload(tui, PARTIAL);
			expect(getKeybindings().matches("\r", "tui.input.submit")).toBe(true);
			await checkShortcuts(tui, "\x1bk", "\x1bh");
			expectError(screen, reason);
		});
	});

	it("reports the original offset and column after a comment and trailing commas", async () => {
		const tui = await startWithCustomKeys();
		const line = '  "tui.editor.cursorUp": ["alt+k",], "tui.editor.cursorLeft": ["alt+h",], bad: []';
		const text = `{ // shortcuts\r\n${line}\r\n}`;
		fs.writeFileSync(path, text);
		expectError(
			await reload(tui, PARTIAL),
			`position ${text.indexOf("bad")} (line 2 column ${line.indexOf("bad") + 1})`,
		);
	});

	it("replaces the old shortcuts and clears the error after a correction", async () => {
		const tui = await startWithCustomKeys();
		fs.writeFileSync(path, MISSING_COMMA);
		expect(await reload(tui, PARTIAL)).toContain(path);
		fs.writeFileSync(path, JSON.stringify({ "tui.editor.cursorUp": "alt+u", "tui.editor.cursorLeft": "alt+l" }));
		expect(await reload(tui, SUCCESS)).not.toContain("keybindings.json");
		expect(getKeybindings().matches("\x1bk", "tui.editor.cursorUp")).toBe(false);
		expect(getKeybindings().matches("\x1bh", "tui.editor.cursorLeft")).toBe(false);
		await checkShortcuts(tui, "\x1bu", "\x1bl");
	});

	it("starts with defaults and no error without a file", async () => {
		await setup();
		const tui = await harness.startMode({ columns: 240 });
		expect(await renderedScreen(tui)).not.toContain("keybindings.json");
		await checkShortcuts(tui, "\x1b[A", "\x1b[D");
	});

	it.each(["valid", "failed"])(
		"restores defaults without an error after deletion following a %s read",
		async (read) => {
			const tui = await startWithCustomKeys();
			if (read === "failed") {
				fs.writeFileSync(path, MISSING_COMMA);
				expect(await reload(tui, PARTIAL)).toContain(path);
			}
			fs.unlinkSync(path);
			expect(await reload(tui, SUCCESS)).not.toContain("keybindings.json");
			await checkShortcuts(tui, "\x1b[A", "\x1b[D");
		},
	);

	it("ignores individual bad entries without discarding valid bindings", async () => {
		await setup();
		fs.writeFileSync(
			path,
			JSON.stringify({ "tui.editor.cursorUp": "alt+k", "tui.editor.cursorLeft": 5, "app.unknown": "alt+h" }),
		);
		const tui = await harness.startMode({ columns: 240 });
		expect(await renderedScreen(tui)).not.toContain("keybindings.json");
		expect(getKeybindings().findKeybindings("\x1bh")).toEqual([]);
		await checkShortcuts(tui, "\x1bk", "\x1b[D");
	});

	it.each(["/profile work", "/reload-all"])("keeps both shortcuts when %s reloads a broken file", async (command) => {
		const tui = await startWithCustomKeys({
			globalSettings: { profiles: { work: {} } },
			extension: (volt) =>
				volt.registerCommand("reload-all", { description: "Reload", handler: (_args, ctx) => ctx.reload() }),
		});
		fs.writeFileSync(path, MISSING_COMMA);
		await tui.submit(command);
		await vi.waitFor(() => expect((getKeybindings() as KeybindingsManager).getError()).toContain(path));
		const screen = await renderedScreen(tui);
		expect(screen).not.toContain("keybindings.json");
		if (command === "/profile work") expect(screen).toContain(`Profile: work. ${SUCCESS}`);
		await checkShortcuts(tui, "\x1bk", "\x1bh");
	});
});
