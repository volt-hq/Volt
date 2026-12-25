/** The one clock of everything that moves while Volt works: what changes in the same tick is drawn in the same frame. */
export const ANIMATION_INTERVAL_MS = 80;

const listeners = new Set<() => void>();
let timer: NodeJS.Timeout | undefined;

/**
 * Call `listener` at every tick of the clock until the returned function is called. Ticks come late at times, and the
 * first one can come at once: a listener takes its picture from the time, and does not count ticks.
 */
export function onAnimationTick(listener: () => void): () => void {
	listeners.add(listener);
	timer ??= setInterval(() => {
		for (const tick of listeners) tick();
	}, ANIMATION_INTERVAL_MS).unref();
	return () => {
		listeners.delete(listener);
		if (listeners.size > 0) return;
		clearInterval(timer);
		timer = undefined;
	};
}
