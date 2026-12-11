import { flushTuiProfiles, prepareTuiHandoff, type TUI } from "@hansjm10/volt-tui";

/** A startup prompt or selector may be followed immediately by another UI or process.exit(). */
export async function finishCliTui(ui: TUI): Promise<void> {
	try {
		await prepareTuiHandoff(ui.terminal);
	} finally {
		ui.stop();
		await flushTuiProfiles();
	}
}
