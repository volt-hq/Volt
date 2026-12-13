import * as childProcess from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TuiStopOptions } from "@hansjm10/volt-tui";
import * as tui from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { type ExternalEditorScratch, editInExternalEditor } from "../../../src/modes/interactive/external-editor.ts";
import { TerminalLifecycle } from "../../../src/modes/interactive/terminal-handoff.ts";
import { createTuiHarness, waitForScreen } from "../tui-harness.ts";

// Expose a configurable spawn binding without replacing the real editor in the integration tests.
vi.mock("node:child_process", async (original) => ({ ...(await original<typeof childProcess>()) }));

type UiCall = { stop: TuiStopOptions | undefined } | "start" | { requestRender: boolean | undefined };

function recordingUi(mode: "regular" | "fullscreen") {
	const calls: UiCall[] = [];
	const ui = {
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
	};
	return { calls, ui, lifecycle: new TerminalLifecycle(() => ui) };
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
		const { ui, calls, lifecycle } = recordingUi("regular");
		const command = editorCommand('writeFileSync(file, readFileSync(file, "utf8") + " edited\\n");');

		const pending = Promise.withResolvers<void>();
		const prepare = vi.spyOn(tui, "prepareTuiHandoff").mockReturnValue(pending.promise);
		const result = editInExternalEditor(lifecycle, command, "draft", scratch);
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

	it("cancels a pending launch before shutdown removes the draft", async () => {
		const { lifecycle, calls } = recordingUi("regular");
		const pending = Promise.withResolvers<void>();
		vi.spyOn(tui, "prepareTuiHandoff").mockReturnValue(pending.promise);
		const spawn = vi.spyOn(childProcess, "spawn");
		const result = editInExternalEditor(lifecycle, editorCommand(""), "draft", scratch);
		expect(scratchDirectories).toHaveLength(1);
		lifecycle.beginShutdown();
		scratch.remove(scratchDirectories[0]!);
		pending.resolve();
		await expect(result).resolves.toBeUndefined();
		expect(calls).toEqual([]);
		expect(announced).toBe("");
		expect(spawn).not.toHaveBeenCalled();
	});

	it("does not read a removed draft or restart after a late successful child exit", async () => {
		const { lifecycle, calls } = recordingUi("fullscreen");
		const child = new childProcess.ChildProcess();
		const launched = Promise.withResolvers<void>();
		vi.spyOn(childProcess, "spawn").mockImplementation(() => {
			launched.resolve();
			return child;
		});
		const result = editInExternalEditor(lifecycle, editorCommand(""), "draft", scratch);
		await launched.promise;
		lifecycle.beginShutdown();
		scratch.remove(scratchDirectories[0]!);
		child.emit("close", 0);
		await expect(result).resolves.toBeUndefined();
		expect(calls).toEqual([{ stop: { preserveScreen: true } }]);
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

	it("skips a dismissed extension draft and returns input to the next dialog after draining", async () => {
		const harness = await createTuiHarness();
		const release = Promise.withResolvers<void>();
		try {
			vi.stubEnv("VISUAL", editorCommand(""));
			const mode = await harness.startMode();
			const { terminal } = mode;
			const live = harness.startup.liveState;
			const controller = new AbortController();
			const draft = live.request({ kind: "editor", title: "First draft" }, { signal: controller.signal });
			await waitForScreen(mode, "First draft");
			const next = live.request({ kind: "editor", title: "Next draft" });
			const drain = vi.spyOn(terminal, "drainInput").mockReturnValueOnce(release.promise);
			const start = vi.spyOn(terminal, "start");
			const spawn = vi.spyOn(childProcess, "spawn");
			terminal.sendInput("\x07");
			expect(drain).toHaveBeenCalledOnce();
			controller.abort();
			await expect(draft).resolves.toMatchObject({ status: "cancelled" });
			await waitForScreen(mode, "Next draft");
			release.resolve();
			await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
			expect(spawn).not.toHaveBeenCalled();
			expect(announced).not.toContain("Launching external editor");
			terminal.sendInput("x");
			terminal.sendInput("\r");
			await expect(next).resolves.toMatchObject({ status: "answered", response: { value: "x" } });
		} finally {
			release.resolve();
			await harness.cleanup();
		}
	});

	it("keeps the screen when it stops a fullscreen TUI", async () => {
		const { calls, lifecycle } = recordingUi("fullscreen");

		await editInExternalEditor(lifecycle, editorCommand(""), "draft", scratch);

		expect(calls[0]).toEqual({ stop: { preserveScreen: true } });
	});

	it("returns nothing and restarts the TUI when the editor exits with an error", async () => {
		const { calls, lifecycle } = recordingUi("regular");
		const command = editorCommand('writeFileSync(file, "discarded");\nprocess.exit(3);');

		expect(await editInExternalEditor(lifecycle, command, "draft", scratch)).toBeUndefined();

		expect(calls).toEqual([{ stop: { preserveScreen: false } }, "start", { requestRender: true }]);
		expect(existsSync(scratchDirectories[0] ?? "")).toBe(false);
	});

	it("leaves the TUI running when the draft file cannot be created", async () => {
		const { calls, lifecycle } = recordingUi("regular");
		const failing: ExternalEditorScratch = {
			create: () => {
				throw new Error("no space left");
			},
			remove: () => {},
		};

		await expect(editInExternalEditor(lifecycle, editorCommand(""), "draft", failing)).rejects.toThrow(
			"Failed to create private editor file: no space left",
		);

		expect(calls).toEqual([]);
		expect(announced).toBe("");
	});
});
