import { flushTuiProfiles, prepareTuiHandoff, type TUI } from "@hansjm10/volt-tui";

/** A startup prompt or selector may be followed immediately by another UI or process.exit(). */
export async function finishCliTui(ui: TUI, clear?: (ui: TUI) => Promise<void>): Promise<void> {
	try {
		await prepareTuiHandoff(ui.terminal);
		if (clear) await clear(ui);
	} finally {
		ui.stop();
		await flushTuiProfiles();
	}
}

/** Begin draining in the callback itself, before another key can reach the selector. */
export function runCliSelector<T>(ui: TUI, show: (finish: (result: T) => void) => void): Promise<T> {
	return new Promise((resolve) => {
		let settled = false;
		show((result) => {
			if (settled) return;
			settled = true;
			resolve(finishCliTui(ui).then(() => result));
		});
	});
}
