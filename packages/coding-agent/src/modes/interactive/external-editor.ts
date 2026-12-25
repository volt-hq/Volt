/**
 * Editing a draft in the user's external editor (`$VISUAL`, then `$EDITOR`),
 * shared by the prompt editor and the extension editor dialog.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { TUI } from "@hansjm10/volt-tui";
import { findWindowsProgram, isBareProgramName } from "../../utils/find-program.ts";
import { createPrivateTempDirectorySync, writePrivateNewFileSync } from "../../utils/private-files.ts";
import { terminalView } from "./terminal-view.ts";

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
 * The editor command for cmd.exe, which looks for a bare program name in Volt's folder before PATH: the program's full
 * path takes its place. Undefined when PATH does not have it.
 */
function windowsEditorCommand(editorCommand: string): string | undefined {
	const [word = ""] = /^\s*(?:"[^"]*"|\S+)/.exec(editorCommand) ?? [];
	const name = word.replaceAll('"', "").trim();
	if (!isBareProgramName(name)) return editorCommand;
	const program = findWindowsProgram(name);
	return program && `"${program}"${editorCommand.slice(word.length)}`;
}

/**
 * Edit `text` in the external editor, with the TUI stopped while it runs.
 *
 * Resolves the edited text, or undefined when the editor could not start or
 * did not exit with status 0. Rejects when the private draft file cannot be
 * created; the TUI is then left running.
 */
export async function editInExternalEditor(
	ui: Pick<TUI, "mode" | "stop" | "start" | "requestRender">,
	editorCommand: string,
	text: string,
	scratch: ExternalEditorScratch = temporaryScratch,
): Promise<string | undefined> {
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
		if (view) {
			return (await view.foreground(draftFile)) ? fs.readFileSync(draftFile, "utf-8").replace(/\n$/, "") : undefined;
		}

		process.stdout.write(`Launching external editor: ${editorCommand}\nVolt will resume when the editor exits.\n`);

		const command = process.platform === "win32" ? windowsEditorCommand(editorCommand) : editorCommand;
		if (command === undefined) return undefined;
		// Split by space to support editor arguments (e.g., "code --wait").
		const [editor, ...editorArgs] = command.split(" ");

		// Do not use spawnSync here. On Windows, synchronous child_process calls can keep
		// Node/libuv's console input read active after ui.stop() pauses stdin, racing
		// vim/nvim for the console input buffer until Ctrl+C cancels the pending read.
		const status = await new Promise<number | null>((resolve) => {
			const child = spawn(editor, [...editorArgs, draftFile], {
				stdio: "inherit",
				shell: process.platform === "win32",
			});
			child.on("error", () => resolve(null));
			child.on("close", (code) => resolve(code));
		});

		return status === 0 ? fs.readFileSync(draftFile, "utf-8").replace(/\n$/, "") : undefined;
	} finally {
		if (scratchDirectory !== undefined) scratch.remove(scratchDirectory);
		if (stopped && !terminalView()?.disconnected.aborted) {
			// External editors use the alternate screen, so the whole frame must be redrawn.
			ui.start();
			ui.requestRender(true);
		}
	}
}
