import { expect, it, vi } from "vitest";
import type { IrohHomeRelayWatchCallback } from "../../../src/daemon/iroh-native.ts";
import { IrohRelayRecoveryMonitor } from "../../../src/daemon/iroh-relay-recovery.ts";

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
	monitor.start();
	try {
		expect(monitor.connectionState).toBe("unknown");
		observe?.(null, []);
		expect(monitor.connectionState).toBe("disconnected");
		observe?.(null, ["https://relay.example"]);
		expect(monitor.connectionState).toBe("connected");
		observe?.(null, []);
		expect(monitor.connectionState).toBe("disconnected");
		observe?.(null, ["https://relay.example"]);
		expect(monitor.connectionState).toBe("connected");
		expect(recover).not.toHaveBeenCalled();
	} finally {
		await monitor.stop();
	}
	observe?.(null, ["https://relay.example"]);
	expect(monitor.connectionState).toBe("unknown");
});
