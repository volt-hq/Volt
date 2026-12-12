import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TuiStopOptions } from "@hansjm10/volt-tui";
import * as tui from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { type ExternalEditorScratch, editInExternalEditor } from "../../../src/modes/interactive/external-editor.ts";
import { createTuiHarness } from "../tui-harness.ts";

type UiCall = { stop: TuiStopOptions | undefined } | "start" | { requestRender: boolean | undefined };

function recordingUi(mode: "regular" | "fullscreen") {
	const calls: UiCall[] = [];
	return {
		calls,
		ui: {
			terminal: new VirtualTerminal(),
			mode,
			stop: (options?: TuiStopOptions) => {
				calls.push({ stop: options });
			},
			start: () => {
				calls.push("start");
			},
			requestRender: (force?: boolean) => {
				calls.push({ requestRender: force });
			},
		},
	};
}

describe("issue #1267 external editor launch", () => {
	let root: string;
	let announced: string;
	let scratchDirectories: string[];
	let scratch: ExternalEditorScratch;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "volt-external-editor-"));
		announced = "";
		scratchDirectories = [];
		scratch = {
			create: () => {
				const directory = mkdtempSync(join(root, "draft-"));
				scratchDirectories.push(directory);
				return directory;
			},
			remove: (directoryPath) => rmSync(directoryPath, { recursive: true, force: true }),
		};
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			announced += String(chunk);
			return true;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	/** An editor command that runs `body` with the draft file path in `file`. */
	function editorCommand(body: string): string {
		const script = join(root, "editor.mjs");
		writeFileSync(
			script,
			`import { readFileSync, writeFileSync } from "node:fs";\nconst file = process.argv.at(-1);\n${body}\n`,
		);
		return `node ${script}`;
	}

	it("returns the edited draft and names Volt while the editor runs", async () => {
		const { ui, calls } = recordingUi("regular");
		const command = editorCommand('writeFileSync(file, readFileSync(file, "utf8") + " edited\\n");');

		const pending = Promise.withResolvers<void>();
		const prepare = vi.spyOn(tui, "prepareTuiHandoff").mockReturnValue(pending.promise);
		const result = editInExternalEditor(ui, command, "draft", scratch);
		expect(prepare).toHaveBeenCalledExactlyOnceWith(ui.terminal);
		expect(calls).toEqual([]);
		expect(announced).toBe("");
		pending.resolve();
		expect(await result).toBe("draft edited");

		expect(announced).toContain("Volt will resume when the editor exits.");
		expect(announced).not.toContain("Pi ");
		expect(calls).toEqual([{ stop: { preserveScreen: false } }, "start", { requestRender: true }]);
		expect(scratchDirectories).toHaveLength(1);
		expect(existsSync(scratchDirectories[0] ?? "")).toBe(false);
	});

	it("does not submit the draft or launch twice after the editor shortcut", async () => {
		const harness = await createTuiHarness();
		try {
			vi.stubEnv("VISUAL", editorCommand('writeFileSync(file, readFileSync(file, "utf8") + " edited");'));
			const { terminal, ui } = await harness.startMode();
			const editor = ui.getFocusedComponent();
			if (!(editor instanceof tui.Editor)) throw new Error("Expected a focused prompt editor");
			editor.setText("draft");
			const submit = vi.fn();
			editor.onSubmit = submit;
			const stop = vi.spyOn(terminal, "stop");
			terminal.sendInput("\x07");
			terminal.sendInput("\r");
			terminal.sendInput("\x07");
			await vi.waitFor(() => expect(editor.getText()).toBe("draft edited"));
			expect(submit).not.toHaveBeenCalled();
			expect(stop).toHaveBeenCalledOnce();
			terminal.sendInput("!");
			expect(editor.getText()).toBe("draft edited!");
		} finally {
			await harness.cleanup();
		}
	});

	it("keeps the screen when it stops a fullscreen TUI", async () => {
		const { ui, calls } = recordingUi("fullscreen");

		await editInExternalEditor(ui, editorCommand(""), "draft", scratch);

		expect(calls[0]).toEqual({ stop: { preserveScreen: true } });
	});

	it("returns nothing and restarts the TUI when the editor exits with an error", async () => {
		const { ui, calls } = recordingUi("regular");
		const command = editorCommand('writeFileSync(file, "discarded");\nprocess.exit(3);');

		expect(await editInExternalEditor(ui, command, "draft", scratch)).toBeUndefined();

		expect(calls).toEqual([{ stop: { preserveScreen: false } }, "start", { requestRender: true }]);
		expect(existsSync(scratchDirectories[0] ?? "")).toBe(false);
	});

	it("leaves the TUI running when the draft file cannot be created", async () => {
		const { ui, calls } = recordingUi("regular");
		const failing: ExternalEditorScratch = {
			create: () => {
				throw new Error("no space left");
			},
			remove: () => {},
		};

		await expect(editInExternalEditor(ui, editorCommand(""), "draft", failing)).rejects.toThrow(
			"Failed to create private editor file: no space left",
		);

		expect(calls).toEqual([]);
		expect(announced).toBe("");
	});
});
