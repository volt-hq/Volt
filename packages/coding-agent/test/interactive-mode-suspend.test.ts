import * as tui from "@hansjm10/volt-tui";
import { afterEach, describe, expect, test, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";

import { TerminalLifecycle } from "../src/modes/interactive/terminal-handoff.ts";

type FakeUi = {
	mode: "regular";
	terminal: VirtualTerminal;
	start: () => void;
	stop: () => void;
	requestRender: (force?: boolean) => void;
};

type HandleCtrlZThis = {
	terminalLifecycle: TerminalLifecycle;
};

type ProcessSignalHandler = () => void;

type InteractiveModePrototypeWithHandleCtrlZ = {
	handleCtrlZ(this: HandleCtrlZThis): Promise<void>;
};

function callHandleCtrlZ(context: HandleCtrlZThis): Promise<void> {
	return (interactiveModePrototype as InteractiveModePrototypeWithHandleCtrlZ).handleCtrlZ.call(context);
}

const interactiveModePrototype = InteractiveMode.prototype as unknown;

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

describe("InteractiveMode.handleCtrlZ", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	test("shows a status message and skips suspend on Windows", async () => {
		const ui: FakeUi = {
			mode: "regular",
			terminal: new VirtualTerminal(),
			start: vi.fn(),
			stop: vi.fn(),
			requestRender: vi.fn(),
		};
		const showStatus = vi.fn();
		const context: HandleCtrlZThis & { showStatus: (message: string) => void } = {
			terminalLifecycle: new TerminalLifecycle(() => ui),
			showStatus,
		};
		const restorePlatform = replaceProcessPlatform("win32");
		const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
		const processOnSpy = vi.spyOn(process, "on");
		const processOnceSpy = vi.spyOn(process, "once");
		const processKillSpy = vi.spyOn(process, "kill");

		try {
			await callHandleCtrlZ(context);
		} finally {
			restorePlatform();
		}

		expect(showStatus).toHaveBeenCalledWith("Suspend to background is not supported on Windows");
		expect(ui.stop).not.toHaveBeenCalled();
		expect(setIntervalSpy).not.toHaveBeenCalled();
		expect(processOnSpy).not.toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(processOnceSpy).not.toHaveBeenCalledWith("SIGCONT", expect.any(Function));
		expect(processKillSpy).not.toHaveBeenCalled();
	});

	test.each([false, true])("restores on SIGCONT unless shutdown revoked suspend (shutdown=%s)", async (shutdown) => {
		const ui: FakeUi = {
			mode: "regular",
			terminal: new VirtualTerminal(),
			start: vi.fn(),
			stop: vi.fn(),
			requestRender: vi.fn(),
		};
		const context: HandleCtrlZThis = { terminalLifecycle: new TerminalLifecycle(() => ui) };
		const keepAliveHandle = setTimeout(() => undefined, 0);
		clearTimeout(keepAliveHandle);

		let sigintHandler: ProcessSignalHandler | undefined;
		let sigcontHandler: ProcessSignalHandler | undefined;

		const setIntervalSpy = vi.spyOn(globalThis, "setInterval").mockReturnValue(keepAliveHandle);
		const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval").mockImplementation(() => undefined);
		const processOnSpy = vi.spyOn(process, "on").mockImplementation(((event: string, listener: () => void) => {
			if (event === "SIGINT") {
				sigintHandler = listener;
			}
			return process;
		}) as typeof process.on);
		const processOnceSpy = vi.spyOn(process, "once").mockImplementation(((event: string, listener: () => void) => {
			if (event === "SIGCONT") {
				sigcontHandler = listener;
			}
			return process;
		}) as typeof process.once);
		const removeListenerSpy = vi
			.spyOn(process, "removeListener")
			.mockImplementation(((_event: string, _listener: () => void) => process) as typeof process.removeListener);
		const processKillSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
		const restorePlatform = replaceProcessPlatform("linux");
		const pending = Promise.withResolvers<void>();
		const prepare = vi.spyOn(tui, "prepareTuiHandoff").mockReturnValue(pending.promise);

		try {
			const suspended = callHandleCtrlZ(context);
			await callHandleCtrlZ(context);
			expect(prepare).toHaveBeenCalledExactlyOnceWith(ui.terminal);
			expect(ui.stop).not.toHaveBeenCalled();
			expect(processKillSpy).not.toHaveBeenCalled();
			pending.resolve();
			await suspended;
		} finally {
			restorePlatform();
		}

		expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 2 ** 30);
		expect(processOnSpy).toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(processOnceSpy).toHaveBeenCalledWith("SIGCONT", expect.any(Function));
		expect(ui.stop).toHaveBeenCalledTimes(1);
		expect(processKillSpy).toHaveBeenCalledWith(0, "SIGTSTP");
		expect(sigintHandler).toBeDefined();
		expect(sigcontHandler).toBeDefined();

		if (shutdown) {
			context.terminalLifecycle.beginShutdown();
			expect(removeListenerSpy).toHaveBeenCalledWith("SIGCONT", sigcontHandler);
			expect(clearIntervalSpy).toHaveBeenCalledWith(keepAliveHandle);
		}
		sigcontHandler?.();

		expect(clearIntervalSpy).toHaveBeenCalledWith(keepAliveHandle);
		expect(removeListenerSpy).toHaveBeenCalledWith("SIGINT", sigintHandler);
		expect(ui.start).toHaveBeenCalledTimes(shutdown ? 0 : 1);
		if (shutdown) expect(ui.requestRender).not.toHaveBeenCalled();
		else expect(ui.requestRender).toHaveBeenCalledWith(true);
	});

	test("cleans up the temporary handlers and restores the TUI if suspension fails", async () => {
		const ui: FakeUi = {
			mode: "regular",
			terminal: new VirtualTerminal(),
			start: vi.fn(),
			stop: vi.fn(),
			requestRender: vi.fn(),
		};
		const context: HandleCtrlZThis = { terminalLifecycle: new TerminalLifecycle(() => ui) };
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
			await expect(callHandleCtrlZ(context)).rejects.toThrow(suspendError);
		} finally {
			restorePlatform();
		}
		expect(ui.stop).toHaveBeenCalledTimes(1);
		expect(setIntervalSpy).toHaveBeenCalledTimes(1);
		expect(clearIntervalSpy).toHaveBeenCalledWith(keepAliveHandle);
		expect(removeListenerSpy).toHaveBeenCalledWith("SIGINT", expect.any(Function));
		expect(removeListenerSpy).toHaveBeenCalledWith("SIGCONT", expect.any(Function));
		expect(ui.start).toHaveBeenCalledTimes(1);
		expect(ui.requestRender).toHaveBeenCalledExactlyOnceWith(true);
	});
});
