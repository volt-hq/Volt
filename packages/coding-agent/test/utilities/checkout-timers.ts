import type { WorktreeRetentionSweeperOptions } from "../../src/daemon/worktree-manager.ts";

/** Only checkout time is controlled. Tests may deliver an already queued callback even after cancellation. */
export function checkoutTimers(now: () => number) {
	const pending = new Map<NodeJS.Timeout, { at: number; fire: () => void }>();
	const options: Pick<WorktreeRetentionSweeperOptions, "now" | "setTimer" | "clearTimer"> = {
		now,
		setTimer(callback, delay) {
			const timer = { unref() {} } as NodeJS.Timeout;
			pending.set(timer, {
				at: now() + delay,
				fire() {
					pending.delete(timer);
					callback();
				},
			});
			return timer;
		},
		clearTimer(timer) {
			pending.delete(timer);
		},
	};
	return { options, pending: () => [...pending.values()].sort((a, b) => a.at - b.at) };
}
