import { expect, it, vi } from "vitest";
import type { IrohHomeRelayWatchCallback } from "../../../src/daemon/iroh-native.ts";
import { IROH_RELAY_RECOVERY_DELAY_MS, IrohRelayRecoveryMonitor } from "../../../src/daemon/iroh-relay-recovery.ts";

it("reports only observed registration, including an empty first observation", async () => {
	let observe: IrohHomeRelayWatchCallback | undefined;
	const recover = vi.fn(async () => {});
	const monitor = new IrohRelayRecoveryMonitor({
		watchHomeRelay(callback) {
			observe = callback;
			return { async stop() {} };
		},
		recover,
		log() {},
	});
	vi.useFakeTimers();
	try {
		monitor.start();
		expect(monitor.connectionState).toBe("unknown");
		observe?.(null, []);
		expect(monitor.connectionState).toBe("disconnected");
		await vi.advanceTimersByTimeAsync(IROH_RELAY_RECOVERY_DELAY_MS);
		expect(recover).not.toHaveBeenCalled();
		observe?.(null, ["https://relay.example"]);
		expect(monitor.connectionState).toBe("connected");
		observe?.(null, []);
		expect(monitor.connectionState).toBe("disconnected");
		observe?.(null, ["https://relay.example"]);
		expect(monitor.connectionState).toBe("connected");
		await vi.advanceTimersByTimeAsync(IROH_RELAY_RECOVERY_DELAY_MS);
		expect(recover).not.toHaveBeenCalled();
	} finally {
		await monitor.stop();
		vi.useRealTimers();
	}
	observe?.(null, ["https://relay.example"]);
	expect(monitor.connectionState).toBe("unknown");
});
