import { afterEach, expect, test, vi } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";
import * as sound from "../src/modes/interactive/finished-sound.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

test("the sound setting plays one chime when unfocused and only rings the bell on playback failure", () => {
	vi.useFakeTimers();
	const play = vi.spyOn(sound, "playFinishedSound").mockImplementation(() => {});
	const prototype = InteractiveMode.prototype as unknown as {
		scheduleTurnDoneAlert(silent: boolean): void;
		clearTurnDoneAlertTimer(): void;
		scheduleTurnDoneAlertTimer(delayMs: number): void;
	};
	const terminal = { alert: vi.fn(), notify: vi.fn(), focusState: "focused" };
	const mode = {
		settingsManager: SettingsManager.inMemory({ terminal: { turnDoneAlert: "sound" } }),
		ui: { terminal },
		store: {},
		clearTurnDoneAlertTimer: prototype.clearTurnDoneAlertTimer,
		scheduleTurnDoneAlertTimer: prototype.scheduleTurnDoneAlertTimer,
	};
	prototype.scheduleTurnDoneAlert.call(mode, false);
	vi.runOnlyPendingTimers();
	expect(play).not.toHaveBeenCalled();
	terminal.focusState = "unfocused";
	prototype.scheduleTurnDoneAlert.call(mode, false);
	vi.runOnlyPendingTimers();
	expect(play).toHaveBeenCalledOnce();
	expect(terminal.notify).not.toHaveBeenCalled();
	expect(terminal.alert).not.toHaveBeenCalled();
	play.mock.calls[0][0]();
	expect(terminal.alert).toHaveBeenCalledOnce();
});
