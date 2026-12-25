/**
 * Editing a draft in the user's external editor (`$VISUAL`, then `$EDITOR`),
 * shared by the prompt editor and the extension editor dialog.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TUI } from "@hansjm10/volt-tui";
import crossSpawn from "cross-spawn";
import { findWindowsProgram, isBareProgramName, type WindowsProgramLookup } from "../../utils/find-program.ts";
import { createPrivateTempDirectorySync, writePrivateNewFileSync } from "../../utils/private-files.ts";
import { type ForegroundOutcome, terminalView } from "./terminal-view.ts";

/** Where the draft file lives while the editor runs. */
export interface ExternalEditorScratch {
	/** Create an owner-only directory for the draft. */
	create(): string;
	/** Remove a directory `create` returned. */
	remove(directoryPath: string): void;
}

const temporaryScratch: ExternalEditorScratch = {
	create: () => createPrivateTempDirectorySync(path.join(os.tmpdir(), "volt-editor-")),
	remove: (directoryPath) => fs.rmSync(directoryPath, { recursive: true, force: true }),
};

/** The configured external editor command, with any arguments, or undefined when none is set. */
export function externalEditorCommand(): string | undefined {
	return process.env.VISUAL || process.env.EDITOR || undefined;
}

/**
 * The program an editor command names and its arguments, for both ways an editor is started: by the native terminal
 * adapter and by Volt itself. Undefined when no such program can be started, as far as that is known beforehand.
 *
 * The command is split at spaces. On Windows, double quotes hold a path with spaces together, and a bare program name
 * is looked up on PATH only.
 */
export function editorLaunch(editorCommand: string, lookup?: WindowsProgramLookup): string[] | undefined {
	if (process.platform !== "win32") return editorCommand.match(/\S+/g) ?? undefined;
	const words = editorCommand.match(/(?:"[^"]*"?|[^\s"])+/g) ?? [];
	const [name, ...args] = words.map((word) => word.replaceAll('"', ""));
	if (!name) return undefined;
	const program = findWindowsProgram(name, lookup);
	// Any other file is a script, for which cross-spawn would look up an interpreter in the current folder first.
	if (program) return /\.(?:exe|com|cmd|bat)$/i.test(program) ? [program, ...args] : undefined;
	// Windows reports an .exe or .com that is not there, and can start one that Volt cannot read, as an app execution
	// alias is. A batch file is started through cmd.exe, which would pass a missing one off as an editor that failed.
	return !isBareProgramName(name) && /\.(?:exe|com)$/i.test(name) ? [name, ...args] : undefined;
}

/**
 * Edit `text` in the external editor, with the TUI stopped while it runs.
 *
 * Resolves the edited text, or undefined when the editor did not exit with
 * status 0. Rejects when the editor could not start, and when the private
 * draft file cannot be created; the TUI is left running, or runs again.
 */
export async function editInExternalEditor(
	ui: Pick<TUI, "mode" | "stop" | "start" | "requestRender">,
	editorCommand: string,
	text: string,
	scratch: ExternalEditorScratch = temporaryScratch,
): Promise<string | undefined> {
	const notStarted = () =>
		new Error(`Could not start the external editor: ${editorCommand}. Check $VISUAL and $EDITOR.`);
	const launch = editorLaunch(editorCommand);
	if (!launch) throw notStarted();
	let scratchDirectory: string | undefined;
	let stopped = false;
	try {
		let draftFile: string;
		try {
			scratchDirectory = scratch.create();
			draftFile = path.join(scratchDirectory, "draft.volt.md");
			writePrivateNewFileSync(draftFile, text);
		} catch (error) {
			throw new Error(
				`Failed to create private editor file: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}

		// Release the terminal without printing a fullscreen transcript.
		ui.stop({ preserveScreen: ui.mode === "fullscreen" });
		stopped = true;

		const view = terminalView();
		let outcome: ForegroundOutcome;
		if (view) {
			outcome = await view.foreground([...launch, draftFile]);
		} else {
			process.stdout.write(`Launching external editor: ${editorCommand}\nVolt will resume when the editor exits.\n`);
			// Do not start it synchronously. On Windows, synchronous child_process calls can keep
			// Node/libuv's console input read active after ui.stop() pauses stdin, racing
			// vim/nvim for the console input buffer until Ctrl+C cancels the pending read.
			// Do not use spawnProcess either: it would hide the window of an editor such as Notepad.
			const [program, ...args] = launch;
			outcome = await new Promise<ForegroundOutcome>((resolve) => {
				const child = crossSpawn(program, [...args, draftFile], { stdio: "inherit" });
				child.on("error", () => resolve("not started"));
				child.on("close", (code) => resolve(code === 0 ? "succeeded" : "failed"));
			}).catch(() => "not started");
		}
		if (outcome === "not started") throw notStarted();
		return outcome === "succeeded" ? fs.readFileSync(draftFile, "utf-8").replace(/\n$/, "") : undefined;
	} finally {
		if (scratchDirectory !== undefined) scratch.remove(scratchDirectory);
		if (stopped && !terminalView()?.disconnected.aborted) {
			// External editors use the alternate screen, so the whole frame must be redrawn.
			ui.start();
			ui.requestRender(true);
		}
	}
}
