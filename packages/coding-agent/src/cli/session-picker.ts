/**
 * TUI session selector for --resume flag
 */

import { ProcessTerminal, setKeybindings, TuiMainScreen } from "@hansjm10/volt-tui";
import { getAgentDir } from "../config.ts";
import { sameFilesystemLocation } from "../core/host/session-summaries.ts";
import { KeybindingsManager } from "../core/keybindings.ts";
import { deleteStoredSession } from "../core/session-delete.ts";
import type { SessionInfo, SessionListProgress, SessionReference } from "../core/session-manager.ts";
import { renameStoredSession } from "../core/session-rename.ts";
import { FittedDialog } from "../modes/interactive/components/fitted-dialog.ts";
import {
	OTHER_FOLDER_DELETE_REFUSAL,
	SessionSelectorComponent,
	type SessionSelectorItem,
} from "../modes/interactive/components/session-selector.ts";
import { terminalView } from "../modes/interactive/terminal-view.ts";
import { canonicalizePath } from "../utils/paths.ts";

type SessionsLoader = (onProgress?: SessionListProgress, query?: string) => Promise<SessionInfo[]>;

/** A stored session's identity across session directories that may name one directory by several paths. */
function sessionRefKey(ref: SessionReference): string {
	return `${canonicalizePath(ref.sessionDirectory)}\0${ref.storeId}\0${ref.sessionId}\0${ref.sessionGeneration}`;
}

/** A stored session as the session selector lists it, keyed by its reference. */
export function sessionSelectorItem(info: SessionInfo): SessionSelectorItem {
	return {
		key: sessionRefKey(info.ref),
		id: info.id,
		...(info.name === undefined ? {} : { name: info.name }),
		cwd: info.cwd,
		created: info.created,
		modified: info.modified,
		messageCount: info.messageCount,
		firstMessage: info.firstMessage,
		...(info.parentSessionRef === undefined ? {} : { parentKey: sessionRefKey(info.parentSessionRef) }),
		location: info.ref.sessionDirectory,
	};
}

/** Show TUI session selector and return the selected stable reference or null if cancelled. */
export async function selectSession(
	currentSessionsLoader: SessionsLoader,
	allSessionsLoader: SessionsLoader,
	/** The scratch root (the `scratch.root` setting), where a deleted session's scratch directory is removed. */
	scratchRoot: string | undefined,
	/** The folder whose sessions can be deleted; one stored without a folder can be too. */
	cwd: string,
): Promise<SessionReference | null> {
	// The selector lists sessions by key; the references they stand for, by the same key.
	const refs = new Map<string, SessionReference>();
	const listed =
		(load: SessionsLoader) =>
		async (onProgress?: SessionListProgress, query?: string): Promise<SessionSelectorItem[]> =>
			(await load(onProgress, query)).map((info) => {
				const item = sessionSelectorItem(info);
				refs.set(item.key, info.ref);
				return item;
			});
	const refOf = (session: SessionSelectorItem): SessionReference => {
		const ref = refs.get(session.key);
		if (!ref) throw new Error(`Session ${session.id} is not listed`);
		return ref;
	};
	return new Promise((resolve) => {
		const view = terminalView();
		const ui = new TuiMainScreen(view?.terminal ?? new ProcessTerminal(), undefined, getAgentDir());
		const keybindings = KeybindingsManager.create();
		setKeybindings(keybindings);
		let resolved = false;
		const cancel = () => {
			if (resolved) return;
			resolved = true;
			view?.disconnected.removeEventListener("abort", cancel);
			ui.stop();
			resolve(null);
		};
		if (view?.disconnected.aborted) return resolve(null);
		view?.disconnected.addEventListener("abort", cancel, { once: true });

		const selector = new SessionSelectorComponent(
			listed(currentSessionsLoader),
			listed(allSessionsLoader),
			(session) => {
				if (!resolved) {
					resolved = true;
					view?.disconnected.removeEventListener("abort", cancel);
					ui.stop();
					resolve(refOf(session));
				}
			},
			cancel,
			() => {
				if (view) return cancel();
				ui.stop();
				process.exit(0);
			},
			() => ui.requestRender(),
			{
				renameSession: (session, name) => renameStoredSession(refOf(session), name),
				keybindings,
				deleteSession: (session) => deleteStoredSession(refOf(session), scratchRoot),
				deleteRefusal: (session) =>
					session.cwd && !sameFilesystemLocation(session.cwd, cwd) ? OTHER_FOLDER_DELETE_REFUSAL : undefined,
			},
		);

		ui.addChild(new FittedDialog(selector, ui));
		ui.setFocus(selector);
		ui.start();
	});
}
