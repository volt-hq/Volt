import { setImmediate as flush } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import { CollectionGate, type CollectionKind } from "../src/core/lsp/collection-gate.ts";

/** Enter the gate and expose whether the collection has been admitted. */
function enter(gate: CollectionGate, kind: CollectionKind, signal?: AbortSignal) {
	let release: (() => void) | undefined;
	const entered = gate.enter(kind, signal).then((leave) => {
		release = leave;
	});
	return {
		entered,
		get admitted(): boolean {
			return release !== undefined;
		},
		leave(): void {
			if (!release) throw new Error(`${kind} collection was never admitted`);
			release();
		},
	};
}

describe("CollectionGate", () => {
	it("shares the server with the running kind and holds the other kind until it leaves", async () => {
		const gate = new CollectionGate();
		const first = enter(gate, "current");
		const second = enter(gate, "current");
		const baseline = enter(gate, "baseline");
		await flush();
		expect([first.admitted, second.admitted, baseline.admitted]).toEqual([true, true, false]);
		first.leave();
		await flush();
		expect(baseline.admitted).toBe(false);
		second.leave();
		await flush();
		expect(baseline.admitted).toBe(true);
	});

	it.each([
		["current", "baseline"],
		["baseline", "current"],
	] as const)(
		"admits no new %s collection to its running turn while a %s collection waits",
		async (running, other) => {
			const gate = new CollectionGate();
			const first = enter(gate, running);
			await flush();
			const waiting = enter(gate, other);
			const late = enter(gate, running);
			await flush();
			expect([waiting.admitted, late.admitted]).toEqual([false, false]);
			first.leave();
			await flush();
			expect([waiting.admitted, late.admitted]).toEqual([true, false]);
			waiting.leave();
			await flush();
			expect(late.admitted).toBe(true);
		},
	);

	it("admits every waiting collection of the oldest waiter's kind at once", async () => {
		const gate = new CollectionGate();
		const running = enter(gate, "current");
		await flush();
		const firstBaseline = enter(gate, "baseline");
		const current = enter(gate, "current");
		const secondBaseline = enter(gate, "baseline");
		running.leave();
		await flush();
		expect([firstBaseline.admitted, current.admitted, secondBaseline.admitted]).toEqual([true, false, true]);
		firstBaseline.leave();
		secondBaseline.leave();
		await flush();
		expect(current.admitted).toBe(true);
	});

	it("drops a collection cancelled while it waits, without delaying the next waiter or keeping its turn", async () => {
		const gate = new CollectionGate();
		const baseline = enter(gate, "baseline");
		await flush();
		const controller = new AbortController();
		const cancelled = enter(gate, "current", controller.signal);
		const queued = enter(gate, "baseline");
		await flush();
		expect(queued.admitted).toBe(false);
		controller.abort();
		await expect(cancelled.entered).rejects.toMatchObject({ outcome: "cancelled" });
		await flush();
		// Nothing waits ahead of it anymore, so the baseline joins the running turn.
		expect(queued.admitted).toBe(true);
		baseline.leave();
		queued.leave();
		// A turn kept by the cancelled current check would hold this baseline back.
		const later = enter(gate, "baseline");
		await flush();
		expect(later.admitted).toBe(true);
	});
});
