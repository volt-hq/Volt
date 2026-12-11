import { prepareTuiHandoff, type TUI } from "@hansjm10/volt-tui";

const handingOff = new WeakSet<TUI["terminal"]>();

/** A second shortcut in the same stdin chunk must not start a second handoff. */
export async function pauseForHandoff(ui: Pick<TUI, "terminal" | "stop" | "mode">): Promise<boolean> {
	const { terminal } = ui;
	if (handingOff.has(terminal)) return false;
	handingOff.add(terminal);
	try {
		await prepareTuiHandoff(terminal);
		ui.stop({ preserveScreen: ui.mode === "fullscreen" });
		return true;
	} finally {
		handingOff.delete(terminal);
	}
}
