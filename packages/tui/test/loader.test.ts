import assert from "node:assert";
import { describe, it, type TestContext } from "node:test";
import { ANIMATION_INTERVAL_MS } from "../src/animation-clock.ts";
import { Loader, type LoaderIndicatorOptions } from "../src/components/loader.ts";
import type { TUI } from "../src/tui.ts";

/** Loaders in mocked time, which `tick` moves on by one tick of the animation clock. */
function mockTime(t: TestContext) {
	t.mock.timers.enable({ apis: ["setInterval"] });
	let now = 5000;
	t.mock.method(performance, "now", () => now);
	const tick = () => {
		now += ANIMATION_INTERVAL_MS;
		t.mock.timers.tick(ANIMATION_INTERVAL_MS);
	};
	const createLoader = (indicator: LoaderIndicatorOptions) => {
		let requests = 0;
		const ui = { requestRender: () => requests++ } as unknown as TUI;
		const loader = new Loader(ui, String, String, "Working...", indicator);
		t.after(() => loader.stop());
		return {
			loader,
			requests: () => requests,
			frame: () => loader.render(40).lines[1]!.trim().split(" ")[0],
		};
	};
	return { tick, createLoader };
}

const letters = (count: number) => Array.from({ length: count }, (_, i) => String.fromCharCode(97 + i));

describe("Loader", () => {
	it("changes a slow indicator's frame with the first tick after its interval, and asks for no render in between", (t) => {
		const { tick, createLoader } = mockTime(t);
		const { requests, frame } = createLoader({ frames: letters(3), intervalMs: 200 });
		assert.strictEqual(frame(), "a");
		const changes: [elapsed: number, frame: string | undefined, requests: number][] = [];
		for (let elapsed = ANIMATION_INTERVAL_MS; elapsed <= 800; elapsed += ANIMATION_INTERVAL_MS) {
			const before = { frame: frame(), requests: requests() };
			tick();
			if (frame() === before.frame && requests() === before.requests) continue;
			changes.push([elapsed, frame(), requests() - before.requests]);
		}
		assert.deepStrictEqual(changes, [
			[240, "b", 1],
			[400, "c", 1],
			[640, "a", 1],
			[800, "b", 1],
		]);
	});

	it("keeps the speed of an indicator faster than the clock, and skips frames", (t) => {
		const { tick, createLoader } = mockTime(t);
		const { frame } = createLoader({ frames: letters(10), intervalMs: 40 });
		const shown = [frame()];
		for (let i = 0; i < 6; i++) {
			tick();
			shown.push(frame());
		}
		assert.deepStrictEqual(shown, ["a", "c", "e", "g", "i", "a", "c"]);
	});

	it("takes 24 frames of 85 ms through their cycle in 2.04 seconds", (t) => {
		const { tick, createLoader } = mockTime(t);
		const { frame } = createLoader({ frames: letters(24), intervalMs: 85 });
		for (let elapsed = 0; elapsed < 2000; elapsed += ANIMATION_INTERVAL_MS) tick();
		assert.strictEqual(frame(), "x");
		tick();
		assert.strictEqual(frame(), "a");
	});

	it("shares one interval among loaders, and clears it when the last one stops", (t) => {
		const { tick, createLoader } = mockTime(t);
		const set = t.mock.method(globalThis, "setInterval");
		const clear = t.mock.method(globalThis, "clearInterval");
		const first = createLoader({ frames: letters(3) });
		const second = createLoader({ frames: letters(3) });
		assert.strictEqual(set.mock.callCount(), 1);
		tick();
		assert.deepStrictEqual([first.frame(), second.frame()], ["b", "b"]);

		first.loader.stop();
		assert.strictEqual(clear.mock.callCount(), 0);
		tick();
		assert.deepStrictEqual([first.frame(), second.frame()], ["b", "c"]);

		second.loader.stop();
		assert.strictEqual(clear.mock.callCount(), 1);
		const requests = second.requests();
		tick();
		assert.strictEqual(second.requests(), requests);
	});
});
