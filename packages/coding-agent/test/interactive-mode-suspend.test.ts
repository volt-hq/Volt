import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createTuiHarness, type TuiHarness, type TuiModeFixture, waitForScreen } from "./suite/tui-harness.ts";

type ProcessSignalHandler = () => void;

const harnesses: TuiHarness[] = [];

async function startWithSuspendKey(): Promise<TuiModeFixture> {
	const harness = await createTuiHarness();
	harnesses.push(harness);
	// Bind app.suspend explicitly so Ctrl+Z routes to handleCtrlZ on Windows hosts too.
	writeFileSync(join(harness.tempDir, "keybindings.json"), JSON.stringify({ "app.suspend": "ctrl+z" }));
	return harness.startMode();
}

function replaceProcessPlatform(value: NodeJS.Platform): () => void {
	const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", {
		configurable: true,
		value,
	});
	return () => {
		if (platformDescriptor) {
			Object.defineProperty(process, "platform", platformDescriptor);
		}
	};
}

describe("InteractiveMode Ctrl+Z suspend", () => {
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
		vi.restoreAllMocks();
	});

	test("shows a status message and skips suspend on Windows", async () => {
		const tui = await startWithSuspendKey();

		const stopSpy = vi.spyOn(tui.terminal, "stop");
		const processOnSpy = vi.spyOn(process, "on");
		const processOnceSpy = vi.spyOn(process, "once");
		const processKillSpy = vi.spyOn(process, "kill");
		const restorePlatform = replaceProcessPlatform("win32");

		try {
			tui.terminal.sendInput("\x1a");
		} finally {
			restorePlatform();
		}

		await waitForScreen(tui, "Suspend to background is not supported on Windows");
		expect(stopSpy).not.toHaveBeenCalled();
		expect(processOnSpy).not.toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(processOnceSpy).not.toHaveBeenCalledWith("SIGCONT", expect.any(Function));
		expect(processKillSpy).not.toHaveBeenCalled();
	});

	test("keeps the process alive while suspended and restores the TUI on SIGCONT", async () => {
		const tui = await startWithSuspendKey();

		const stopSpy = vi.spyOn(tui.terminal, "stop");
		const startSpy = vi.spyOn(tui.terminal, "start");
		const keepAliveHandle = setTimeout(() => undefined, 0);
		clearTimeout(keepAliveHandle);

		let sigintHandler: ProcessSignalHandler | undefined;
		let sigcontHandler: ProcessSignalHandler | undefined;

		const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(keepAliveHandle);
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
		const processOnSpy = vi.spyOn(process, "on").mockImplementation(((event: string, listener: () => void) => {
			if (event === "SIGINT") sigintHandler = listener;
			return process;
		}) as typeof process.on);
		const processOnceSpy = vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
			if (event === "SIGCONT") sigcontHandler = listener;
			return process;
		}) as typeof process.once);
		const removeListenerSpy = vi
			.spyOn(process, "removeListener")
			.mockImplementation(((_event: string, _listener: () => void) => process) as typeof process.removeListener);
		const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		const restorePlatform = replaceProcessPlatform("linux");

		try {
			tui.terminal.sendInput("\x1a");
		} finally {
			restorePlatform();
		}

		expect(setIntervalSpy).toHaveBeenCalledTimes(1);
		expect(processOnSpy).toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(processOnceSpy).toHaveBeenCalledWith("SIGCONT", expect.any(Function));
		expect(stopSpy).toHaveBeenCalledTimes(1);
		expect(processKillSpy).toHaveBeenCalledWith(0, "SIGTSTP");
		expect(sigintHandler).toBeDefined();
		expect(sigcontHandler).toBeDefined();

		sigcontHandler?.();

		expect(clearIntervalSpy).toHaveBeenCalledWith(keepAliveHandle);
		expect(removeListenerSpy).toHaveBeenCalledWith("SIGINT", sigintHandler);
		expect(startSpy).toHaveBeenCalledTimes(1);
		await tui.terminal.waitForRender();
	});

	test("cleans up the temporary handlers if suspension fails", async () => {
		const tui = await startWithSuspendKey();

		const stopSpy = vi.spyOn(tui.terminal, "stop");
		const startSpy = vi.spyOn(tui.terminal, "start");
		const keepAliveHandle = setTimeout(() => undefined, 0);
		clearTimeout(keepAliveHandle);
		const suspendError = new Error("suspend failed");

		const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(keepAliveHandle);
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
		vi.spyOn(process, "on").mockImplementation(
			((_event: string, _listener: () => void) => process) as typeof process.on,
		);
		const removeListenerSpy = vi
			.spyOn(process, "removeListener")
			.mockImplementation(((_event: string, _listener: () => void) => process) as typeof process.removeListener);
		vi.spyOn(process, "once").mockImplementation(
			((_event: string, _listener: () => void) => process) as typeof process.once,
		);
		vi.spyOn(process, "kill").mockImplementation(() => {
			throw suspendError;
		});
		const restorePlatform = replaceProcessPlatform("linux");

		try {
			expect(() => tui.terminal.sendInput("\x1a")).toThrow(suspendError);
		} finally {
			restorePlatform();
		}

		expect(stopSpy).toHaveBeenCalledTimes(1);
		expect(setIntervalSpy).toHaveBeenCalledTimes(1);
		expect(clearIntervalSpy).toHaveBeenCalledWith(keepAliveHandle);
		expect(removeListenerSpy).toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(startSpy).not.toHaveBeenCalled();
	});
});
