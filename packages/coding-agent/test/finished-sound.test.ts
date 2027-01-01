import type { TerminalFocusState } from "@hansjm10/volt-tui";
import { afterEach, expect, test, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { AlertController } from "../src/modes/interactive/alert-controller.ts";
import * as sound from "../src/modes/interactive/finished-sound.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("the sound setting plays one chime when unfocused and only rings the bell on playback failure", () => {
	vi.useFakeTimers();
	const play = vi.spyOn(sound, "playFinishedSound").mockImplementation(() => {});
	const settings = SettingsManager.inMemory({ terminal: { turnDoneAlert: "sound" } });
	const terminal = { alert: vi.fn(), notify: vi.fn(), focusState: "focused" as TerminalFocusState };
	const alerts = new AlertController({
		mode: () => settings.getTurnDoneAlert(),
		shuttingDown: () => false,
		phase: () => undefined,
		promptCache: () => null,
		planReady: () => false,
		cwd: () => undefined,
		terminal: () => terminal,
	});
	alerts.turnDone(false);
	vi.runOnlyPendingTimers();
	expect(play).not.toHaveBeenCalled();
	terminal.focusState = "unfocused";
	alerts.turnDone(false);
	vi.runOnlyPendingTimers();
	expect(play).toHaveBeenCalledOnce();
	expect(terminal.notify).not.toHaveBeenCalled();
	expect(terminal.alert).not.toHaveBeenCalled();
	play.mock.calls[0][0]();
	expect(terminal.alert).toHaveBeenCalledOnce();
});
