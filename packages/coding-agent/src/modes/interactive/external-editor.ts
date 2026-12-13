/**
 * Editing a draft in the user's external editor (`$VISUAL`, then `$EDITOR`),
 * shared by the prompt editor and the extension editor dialog.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { writePrivateNewFileSync } from "../../utils/private-files.ts";
import type { TerminalHandoff, TerminalLifecycle } from "./terminal-handoff.ts";

/** Where the draft file lives while the editor runs. */
export interface ExternalEditorScratch {
	/** Create an owner-only directory for the draft. */
	create(): string;
	/** Remove a directory `create` returned. */
	remove(directoryPath: string): void;
}

/** The configured external editor command, with any arguments, or undefined when none is set. */
export function externalEditorCommand(): string | undefined {
	return process.env.VISUAL || process.env.EDITOR || undefined;
}

/**
 * Edit `text` in the external editor, with the TUI stopped while it runs.
 *
 * Resolves the edited text, or undefined when the editor could not start or
 * did not exit with status 0. Rejects when the private draft file cannot be
 * created; the TUI is then left running.
 */
export async function editInExternalEditor(
	lifecycle: TerminalLifecycle,
	editorCommand: string,
	text: string,
	scratch: ExternalEditorScratch,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (!lifecycle.active || signal?.aborted) return undefined;
	let scratchDirectory: string | undefined;
	let handoff: TerminalHandoff | undefined;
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
		handoff = await lifecycle.acquire();
		// The host can dismiss the dialog while the terminal waits for a reply.
		if (!handoff || handoff.signal.aborted || signal?.aborted) return undefined;

		// Split by space to support editor arguments (e.g., "code --wait").
		const [editor, ...editorArgs] = editorCommand.split(" ");
		process.stdout.write(`Launching external editor: ${editorCommand}\nVolt will resume when the editor exits.\n`);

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

		if (handoff.signal.aborted || signal?.aborted || status !== 0) return undefined;
		return fs.readFileSync(draftFile, "utf-8").replace(/\n$/, "");
	} finally {
		try {
			if (scratchDirectory !== undefined) scratch.remove(scratchDirectory);
		} finally {
			handoff?.resume();
		}
	}
}
