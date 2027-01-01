import type { RpcPromptCacheStatus } from "@hansjm10/volt-protocol";
import type { TerminalFocusState } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { TurnDoneAlert } from "../src/core/settings-manager.ts";
import { AlertController } from "../src/modes/interactive/alert-controller.ts";

const now = Date.UTC(2026, 8, 23, 20, 30);
const retained = { kind: "retained", lastRequestAt: now, keepAliveUntil: now + 100, expiresAt: now + 90_000 } as const;
const busy = {
	run: { run: { startedAt: now } },
	compaction: { compaction: { reason: "threshold", startedAt: now } },
	retry: { retry: { attempt: 1, maxAttempts: 3 } },
} as const;

function fixture(mode: TurnDoneAlert = "bell") {
	const terminal = { focusState: "unknown" as TerminalFocusState, alert: vi.fn(), notify: vi.fn() };
	const state = {
		mode,
		shuttingDown: false,
		phase: undefined as (typeof busy)[keyof typeof busy] | undefined,
		cache: retained as RpcPromptCacheStatus | null,
		planReady: false,
		cwd: "/work/project",
		terminal,
	};
	const alerts = new AlertController({
		mode: () => state.mode,
		shuttingDown: () => state.shuttingDown,
		phase: () => state.phase,
		promptCache: () => state.cache,
		planReady: () => state.planReady,
		cwd: () => state.cwd,
		terminal: () => state.terminal,
	});
	return { alerts, state, terminal };
}

beforeEach(() => {
	vi.useFakeTimers({ now });
});

afterEach(() => {
	vi.useRealTimers();
});

describe("turn completion", () => {
	test.each(["unfocused", "unknown"] as const)("defers one bell when focus is %s", (focus) => {
		const { alerts, terminal } = fixture();
		terminal.focusState = focus;
		alerts.turnDone(false);
		expect(terminal.alert).not.toHaveBeenCalled();
		vi.advanceTimersByTime(0);
		expect(terminal.alert).toHaveBeenCalledOnce();
		expect(terminal.notify).not.toHaveBeenCalled();
	});

	test("skips an interrupted turn", () => {
		const { alerts, terminal } = fixture();
		alerts.turnDone(true);
		vi.advanceTimersByTime(0);
		expect(terminal.alert).not.toHaveBeenCalled();
	});

	test.each([
		[true, "Plan ready for approval · project"],
		[false, "Finished responding · project"],
	] as const)("names a plan decision only when ready at delivery (%s)", (ready, message) => {
		const { alerts, state, terminal } = fixture("notify");
		alerts.turnDone(false);
		state.planReady = ready;
		vi.advanceTimersByTime(0);
		expect(terminal.notify).toHaveBeenCalledExactlyOnceWith("Volt", message);
		expect(terminal.alert).not.toHaveBeenCalled();
	});

	test.each(["run", "compaction", "retry"] as const)("waits for a %s to end before alerting", (kind) => {
		const { alerts, state, terminal } = fixture();
		state.phase = busy[kind];
		terminal.focusState = "focused";
		alerts.turnDone(false);
		vi.advanceTimersByTime(250);
		state.phase = undefined;
		terminal.focusState = "unfocused";
		vi.advanceTimersByTime(249);
		expect(terminal.alert).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(terminal.alert).toHaveBeenCalledOnce();
	});

	test("a silent completion cancels a pending retry", () => {
		const { alerts, state, terminal } = fixture();
		state.phase = busy.compaction;
		alerts.turnDone(false);
		vi.advanceTimersByTime(0);
		alerts.turnDone(true);
		state.phase = undefined;
		vi.advanceTimersByTime(250);
		expect(terminal.alert).not.toHaveBeenCalled();
	});

	test("only the latest completion alerts, naming the goal before a ready plan", () => {
		const { alerts, state, terminal } = fixture("notify");
		state.planReady = true;
		alerts.turnDone(false);
		alerts.turnDone(false, "incomplete");
		vi.advanceTimersByTime(0);
		expect(terminal.notify).toHaveBeenCalledExactlyOnceWith("Volt", "Goal incomplete · project");
	});
});

describe("prompt-cache keepalive", () => {
	test("replaces a pending deadline and uses the latest expiry exactly once", () => {
		const { alerts, state, terminal } = fixture("notify");
		alerts.syncPromptCache();
		state.cache = { ...retained, keepAliveUntil: now + 200 };
		alerts.syncPromptCache();
		state.cache = { ...state.cache, expiresAt: now + 200 + 120_001 };
		alerts.syncPromptCache();
		vi.advanceTimersByTime(199);
		expect(terminal.notify).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(terminal.notify).toHaveBeenCalledExactlyOnceWith("Volt", "Prompt cache expires in 3m · project");
	});

	test("removing keepalive cancels the deadline even if the cache is still retained", () => {
		const { alerts, state, terminal } = fixture();
		alerts.syncPromptCache();
		state.cache = { kind: "retained", lastRequestAt: now, expiresAt: retained.expiresAt };
		alerts.syncPromptCache();
		vi.advanceTimersByTime(100);
		expect(terminal.alert).not.toHaveBeenCalled();
	});

	test.each([
		null,
		{ kind: "model_changed" },
		{ kind: "retained", lastRequestAt: now },
		{ ...retained, expiresAt: retained.keepAliveUntil },
	] as const)("does not warn for a missing or expired cache: %j", (cache) => {
		const { alerts, state, terminal } = fixture();
		alerts.syncPromptCache();
		state.cache = cache;
		vi.advanceTimersByTime(100);
		expect(terminal.alert).not.toHaveBeenCalled();
	});

	test("drops the warning during a run instead of retrying when idle", () => {
		const { alerts, state, terminal } = fixture();
		alerts.syncPromptCache();
		state.phase = busy.run;
		vi.advanceTimersByTime(100);
		state.phase = undefined;
		vi.advanceTimersByTime(250);
		expect(terminal.alert).not.toHaveBeenCalled();
	});
});

describe("independent alerts", () => {
	test("compaction delays the turn but not the cache warning", () => {
		const { alerts, state, terminal } = fixture("notify");
		state.phase = busy.compaction;
		alerts.syncPromptCache();
		alerts.turnDone(false);
		vi.advanceTimersByTime(100);
		expect(terminal.notify).toHaveBeenCalledExactlyOnceWith("Volt", "Prompt cache expires in 2m · project");
		state.phase = undefined;
		vi.advanceTimersByTime(150);
		expect(terminal.notify).toHaveBeenNthCalledWith(2, "Volt", "Finished responding · project");
	});

	test.each(["off", "focused", "shutdown"])("suppresses both pending alerts on %s", (change) => {
		const { alerts, state, terminal } = fixture();
		alerts.turnDone(false);
		alerts.syncPromptCache();
		if (change === "off") state.mode = "off";
		if (change === "focused") terminal.focusState = "focused";
		if (change === "shutdown") state.shuttingDown = true;
		vi.advanceTimersByTime(100);
		expect(terminal.alert).not.toHaveBeenCalled();
		expect(terminal.notify).not.toHaveBeenCalled();
	});

	test("turning alerts on does not revive events from when they were off", () => {
		const { alerts, state, terminal } = fixture("off");
		alerts.turnDone(false);
		alerts.syncPromptCache();
		state.mode = "bell";
		vi.advanceTimersByTime(100);
		expect(terminal.alert).not.toHaveBeenCalled();
	});

	test("delivers through the current mode, terminal and directory", () => {
		const { alerts, state, terminal } = fixture();
		alerts.turnDone(false);
		alerts.syncPromptCache();
		state.mode = "notify";
		state.cwd = "/work/other";
		state.terminal = { focusState: "unfocused", alert: vi.fn(), notify: vi.fn() };
		vi.advanceTimersByTime(100);
		expect(terminal.alert).not.toHaveBeenCalled();
		expect(terminal.notify).not.toHaveBeenCalled();
		expect(state.terminal.notify.mock.calls).toEqual([
			["Volt", "Finished responding · other"],
			["Volt", "Prompt cache expires in 2m · other"],
		]);
	});

	test("clearing the cache leaves the turn pending and a silent turn leaves the cache pending", () => {
		const { alerts, terminal } = fixture();
		alerts.syncPromptCache();
		alerts.turnDone(false);
		alerts.clearPromptCache();
		vi.advanceTimersByTime(0);
		expect(terminal.alert).toHaveBeenCalledOnce();
		alerts.syncPromptCache();
		alerts.turnDone(true);
		vi.advanceTimersByTime(100);
		expect(terminal.alert).toHaveBeenCalledTimes(2);
	});

	test("reset cancels a queued retry and cache warning without disabling later alerts", () => {
		const { alerts, state, terminal } = fixture();
		state.phase = busy.retry;
		alerts.turnDone(false);
		alerts.syncPromptCache();
		vi.advanceTimersByTime(0);
		alerts.reset();
		state.phase = undefined;
		vi.advanceTimersByTime(250);
		expect(terminal.alert).not.toHaveBeenCalled();
		alerts.turnDone(false);
		alerts.syncPromptCache();
		vi.advanceTimersByTime(0);
		expect(terminal.alert).toHaveBeenCalledTimes(2);
	});
});
