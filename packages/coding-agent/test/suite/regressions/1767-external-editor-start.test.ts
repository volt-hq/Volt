/**
 * Volt used to say nothing when the program in `VISUAL` or `EDITOR` could not be started, and `/share` without GitHub
 * CLI said that nobody was logged in. The TUI here has no terminal view, so it starts the editor itself, as with
 * `VOLT_SHARED_UI=0`; `terminal-host.test.ts` and `terminal-adapter.test.ts` cover the start by the native adapter.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import crossSpawn from "cross-spawn";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionFactory } from "../../../src/core/extensions/index.ts";
import type { CustomEditor } from "../../../src/modes/interactive/components/custom-editor.ts";
import { editInExternalEditor, editorLaunch } from "../../../src/modes/interactive/external-editor.ts";
import { createTuiHarness, type TuiHarness, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

vi.mock("cross-spawn", async (importOriginal) => {
	const { default: actual } = await importOriginal<{ default: typeof crossSpawn }>();
	return { default: Object.assign(vi.fn(actual), { sync: actual.sync }) };
});

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};
const CTRL_G = "\x07";
const ENTER = "\r";
const onWindows = process.platform === "win32";
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

const harnesses: TuiHarness[] = [];
let folder: string;

beforeEach(() => {
	folder = mkdtempSync(join(tmpdir(), "volt-1767-"));
	vi.spyOn(process.stdout, "write").mockReturnValue(true);
});

afterEach(async () => {
	Object.defineProperty(process, "platform", platform);
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	rmSync(folder, { recursive: true, force: true });
});

async function start(extension?: ExtensionFactory): Promise<{ harness: TuiHarness; tui: TuiModeFixture }> {
	const harness = await createTuiHarness({ globalSettings: SETTINGS, ...(extension && { extension }) });
	harnesses.push(harness);
	return { harness, tui: await harness.startMode({ columns: 110, rows: 40 }) };
}

const promptText = (tui: TuiModeFixture) => (tui.mode as unknown as { editor: CustomEditor }).editor.getText();

const notStarted = (command: string) => `Could not start the external editor: ${command}. Check $VISUAL and $EDITOR.`;

/** An editor that adds a word to the draft. */
function workingEditor(): string {
	const script = join(folder, "editor.mjs");
	writeFileSync(
		script,
		`import { appendFileSync } from "node:fs";\nappendFileSync(process.argv.at(-1), " edited\\n");\n`,
	);
	return `node ${script}`;
}

describe("#1767 Ctrl+G", () => {
	const broken = [
		{ title: "is missing", command: "volt-gone --wait" },
		// Windows has no executable bit.
		...(onWindows ? [] : [{ title: "is not executable", command: "volt-plain --wait" }]),
	];

	beforeEach(() => {
		const plain = join(folder, "volt-plain");
		writeFileSync(plain, "#!/bin/sh\nexit 0\n");
		chmodSync(plain, 0o644);
		vi.stubEnv("PATH", `${folder}${delimiter}${process.env.PATH}`);
	});

	/** Open an extension's editor dialog; resolves what it answers. */
	async function openDialog(): Promise<{ tui: TuiModeFixture; answer: Promise<string | undefined> }> {
		const answered = Promise.withResolvers<string | undefined>();
		const { harness, tui } = await start((volt) => {
			volt.registerCommand("edit-note", {
				handler: async (_args, ctx) => answered.resolve(await ctx.ui.editor("Note", "dialog text")),
			});
		});
		void harness.startup.session.prompt("/edit-note").catch(answered.reject);
		await waitForScreen(tui, "Note", "dialog text");
		return { tui, answer: answered.promise };
	}

	it.each(broken)("in the prompt editor names an editor that $title, and keeps the text", async ({ command }) => {
		vi.stubEnv("VISUAL", command);
		const { tui } = await start();
		tui.terminal.sendInput("my draft");
		tui.terminal.sendInput(CTRL_G);
		await waitForScreen(tui, `Error: ${notStarted(command)}`, "my draft");
		expect(promptText(tui)).toBe("my draft");
	});

	it.each(broken)("in an extension's dialog names an editor that $title, and keeps the text", async ({ command }) => {
		vi.stubEnv("VISUAL", command);
		const { tui, answer } = await openDialog();
		tui.terminal.sendInput(CTRL_G);
		const shown = await waitForScreen(tui, `Error: ${notStarted(command)}`, "dialog text");
		expect(shown.indexOf("Error: ")).toBeGreaterThan(shown.indexOf("dialog text"));
		tui.terminal.sendInput(ENTER);
		expect(await answer).toBe("dialog text");
	});

	it("in an extension's dialog clears the error once an editor starts, and takes its edit over", async () => {
		vi.stubEnv("VISUAL", "volt-gone");
		const { tui, answer } = await openDialog();
		tui.terminal.sendInput(CTRL_G);
		await waitForScreen(tui, notStarted("volt-gone"));
		vi.stubEnv("VISUAL", workingEditor());
		tui.terminal.sendInput(CTRL_G);
		expect(await waitForScreen(tui, "dialog text edited")).not.toContain("Could not start");
		tui.terminal.sendInput(ENTER);
		expect(await answer).toBe("dialog text edited");
	});

	it("does not ask Windows to hide the editor's window, and takes its edit over", async () => {
		vi.stubEnv("VISUAL", workingEditor());
		const { tui } = await start();
		tui.terminal.sendInput("my draft");
		tui.terminal.sendInput(CTRL_G);
		await vi.waitFor(() => expect(promptText(tui)).toBe("my draft edited"));
		const starts = vi.mocked(crossSpawn).mock.calls.filter(([, args]) => args?.at(-1)?.endsWith("draft.volt.md"));
		expect(starts).toHaveLength(1);
		expect(starts[0][2]).toEqual({ stdio: "inherit" });
	});

	it("rejects and starts the TUI again when the start itself throws, as for a file Windows cannot run", async () => {
		vi.mocked(crossSpawn).mockImplementationOnce(() => {
			throw new Error("spawn UNKNOWN");
		});
		const ui = { mode: "regular" as const, stop: vi.fn(), start: vi.fn(), requestRender: vi.fn() };
		await expect(editInExternalEditor(ui, "node", "draft")).rejects.toThrow(notStarted("node"));
		expect(ui.start).toHaveBeenCalledTimes(1);
	});
});

describe("#1767 /share", () => {
	it("says that GitHub CLI is not installed when PATH does not have it", async () => {
		const { tui } = await start();
		vi.stubEnv("PATH", folder);
		await tui.submit("/share");
		const shown = await waitForScreen(
			tui,
			"GitHub CLI (gh) is not installed. Install it from https://cli.github.com/",
		);
		expect(shown).not.toContain("not logged in");
	});

	it.skipIf(onWindows)("says that nobody is logged in when GitHub CLI says so", async () => {
		writeFileSync(join(folder, "gh"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const { tui } = await start();
		vi.stubEnv("PATH", folder);
		await tui.submit("/share");
		const shown = await waitForScreen(tui, "GitHub CLI is not logged in. Run 'gh auth login' first.");
		expect(shown).not.toContain("not installed");
	});
});

describe("#1767 the program and arguments of an editor command", () => {
	const setPlatform = (value: NodeJS.Platform) =>
		Object.defineProperty(process, "platform", { configurable: true, value });
	const files = [
		"C:\\tools\\code.cmd",
		"C:\\Program Files\\Notepad++\\notepad++.exe",
		"C:\\repo\\local.cmd",
		"C:\\git\\start",
	];
	const refused = [
		{ title: "a bare name that lies only in the current folder", command: "local --wait" },
		{ title: "a cmd.exe builtin", command: "start /wait notepad" },
		{ title: "a script that PATH has under the name of a builtin", command: "start /wait notepad", PATH: "C:\\git" },
		{ title: "an explicit path to a batch file that is not there", command: '"C:\\tools\\ed.cmd" --wait' },
		{ title: "nothing but spaces", command: "  " },
	];

	it.each([
		{ title: "a bare name", command: "code --wait", launch: ["C:\\tools\\code.cmd", "--wait"] },
		{
			title: "a quoted path with spaces",
			command: '"C:\\Program Files\\Notepad++\\notepad++.exe" -multiInst',
			launch: ["C:\\Program Files\\Notepad++\\notepad++.exe", "-multiInst"],
		},
		{
			title: "a quoted part of an argument",
			command: 'code  --user-data-dir="C:\\my data" --wait',
			launch: ["C:\\tools\\code.cmd", "--user-data-dir=C:\\my data", "--wait"],
		},
		{
			title: "an explicit path to an .exe that is not there, which Windows reports",
			command: "C:\\tools\\ed.exe --wait",
			launch: ["C:\\tools\\ed.exe", "--wait"],
		},
		...refused.map((row) => ({ ...row, launch: undefined })),
	])("on Windows: $title", ({ command, launch, ...row }) => {
		setPlatform("win32");
		const onDisk = files.map((file) => file.toLowerCase());
		expect(
			editorLaunch(command, {
				cwd: "C:\\repo",
				environment: { PATH: "PATH" in row ? row.PATH : "C:\\tools", PATHEXT: ".com;.exe;.bat;.cmd" },
				probeExecutable: (path) => (onDisk.includes(path.toLowerCase()) ? "executable" : "missing"),
			}),
		).toEqual(launch);
	});

	it.each(refused)("on Windows: $title leaves the TUI running and makes no draft", async ({ command }) => {
		setPlatform("win32");
		vi.stubEnv("PATH", folder);
		const ui = { mode: "regular" as const, stop: vi.fn(), start: vi.fn(), requestRender: vi.fn() };
		const scratch = { create: vi.fn(() => folder), remove: vi.fn() };
		await expect(editInExternalEditor(ui, command, "draft", scratch)).rejects.toThrow(notStarted(command));
		for (const call of [ui.stop, ui.start, scratch.create]) expect(call).not.toHaveBeenCalled();
	});

	it.each(["linux", "darwin"] as const)("splits at spaces and leaves quotes as they are on %s", (system) => {
		setPlatform(system);
		expect(editorLaunch("code --wait")).toEqual(["code", "--wait"]);
		expect(editorLaunch(" vim  -n\t+1 ")).toEqual(["vim", "-n", "+1"]);
		expect(editorLaunch('"/opt/my editor/ed" --wait')).toEqual(['"/opt/my', 'editor/ed"', "--wait"]);
		expect(editorLaunch("  ")).toBeUndefined();
	});
});
