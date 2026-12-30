import { type PlacedInlineButton, placedButtonAt } from "./inline-buttons.ts";
import {
	type CommittedOverlay,
	hitTestBox,
	type LayoutBox,
	type LayoutFrame,
	type ScrollbarGeometry,
} from "./layout.ts";
import type { Scrollable } from "./layout-node.ts";
import type { Component } from "./tui.ts";
import { decorateCells, type LinkSpan } from "./utils.ts";

export interface OverlayTarget {
	component: Component;
	isPopup: boolean;
	onDismiss: (() => void) | undefined;
	onWheel: ((direction: -1 | 1) => void) | undefined;
	committed: CommittedOverlay | undefined;
}

export interface MouseRecipient {
	component: Component;
	x: number;
	y: number;
	button: PlacedInlineButton | undefined;
}

export interface ScrollbarTarget {
	scroller: Scrollable;
	geometry: ScrollbarGeometry;
}

export interface PointerScene {
	layout: LayoutFrame | undefined;
	focusedOverlay: OverlayTarget | undefined;
	overlay: boolean;
	linksEnabled: boolean;
}

/** Identity is meaningful only within one layout. A URL or a button descriptor can occur more than once. */
export type HoverTarget = PlacedInlineButton | LinkSpan["link"];

type Run = { start: number; end: number };

// Painting needs the next possible ownership boundary; individual input events only need one cell.
function boundButtons(run: Run, buttons: readonly PlacedInlineButton[] | undefined, y: number): void {
	if (!buttons) return;
	for (const button of buttons) {
		if (button.row !== y || button.end <= run.start) continue;
		run.end = Math.min(run.end, button.start > run.start ? button.start : button.end);
	}
}

export function thumbAt(hits: readonly LayoutBox[], x: number, y: number, run?: Run): ScrollbarTarget | undefined {
	for (const box of hits) {
		const geometry = box.scrollbar;
		const scroller = box.scrollView ?? box.list;
		if (!scroller || !geometry || y < geometry.thumbTop || y >= geometry.thumbTop + geometry.thumbHeight) continue;
		if (run && x <= geometry.column) run.end = Math.min(run.end, x === geometry.column ? x + 1 : geometry.column);
		if (x === geometry.column) return { scroller, geometry };
	}
	return undefined;
}

/** Pure geometry shared by committed input and next-frame painting. */
export function resolveCellTargets({ layout, focusedOverlay, overlay }: PointerScene, x: number, y: number, run?: Run) {
	if (focusedOverlay) {
		const committed = focusedOverlay.committed;
		if (!layout || !committed) return { kind: "overlay-uncommitted", target: focusedOverlay } as const;
		const { bounds, buttons } = committed;
		const localX = x - bounds.x;
		const localY = y - bounds.y;
		const inside = localX >= 0 && localX < bounds.width && localY >= 0 && localY < bounds.height;
		if (inside || focusedOverlay.isPopup || focusedOverlay.onDismiss) {
			if (run) {
				if (inside) {
					run.end = Math.min(run.end, bounds.x + bounds.width);
					boundButtons(run, buttons, y);
				} else if (y >= bounds.y && y < bounds.y + bounds.height && x < bounds.x) {
					run.end = Math.min(run.end, bounds.x);
				}
			}
			const button = inside ? placedButtonAt(buttons, x, y) : undefined;
			return { kind: "overlay", layout, target: focusedOverlay, x: localX, y: localY, inside, button } as const;
		}
		if (run && y >= bounds.y && y < bounds.y + bounds.height && x < bounds.x) {
			run.end = Math.min(run.end, bounds.x);
		}
	}
	if (!layout) return { kind: "none" } as const;
	const hits = hitTestBox(layout.root, x, y, run);
	const thumb = overlay ? undefined : thumbAt(hits, x, y, run);
	const recipients: MouseRecipient[] = [];
	const pointerDownHandlers: Array<() => void> = [];
	let button: PlacedInlineButton | undefined;
	if (!overlay) {
		// Other hits can belong to covered siblings. Only bubble along the deepest hit's parent chain.
		for (let box: LayoutBox | undefined = hits[0]; box; box = box.parent) {
			const offset = box.list ? 0 : (box.lineOffset ?? 0);
			// Keep the imperative chain, but only the winning registration may receive a move or press.
			if (run) boundButtons(run, box.buttons, y);
			const placed = thumb || button ? undefined : placedButtonAt(box.buttons, x, y);
			button ??= placed;
			recipients.push({ component: box.component, x: x - box.rect.x, y: y - box.rect.y + offset, button: placed });
			if (box.onPointerDown) {
				for (const handler of box.onPointerDown) pointerDownHandlers.push(handler);
			}
		}
	}
	return { kind: "layout", layout, overlay, hits, thumb, recipients, pointerDownHandlers, button } as const;
}

export type CellTargets = ReturnType<typeof resolveCellTargets>;

export function hoverTargetAt(
	scene: PointerScene,
	x: number,
	y: number,
	cells?: CellTargets,
	run?: Run,
): HoverTarget | undefined {
	const { layout } = scene;
	if (!layout || x < 0 || x >= layout.width || y < 0 || y >= layout.height) return undefined;
	const target = cells ?? resolveCellTargets(scene, x, y, run);
	const flash = layout.root.flashStarts?.get(y) ?? layout.width;
	if (run && x < flash) run.end = Math.min(run.end, flash);
	if (target.kind === "overlay") {
		if (target.button) return x < flash ? target.button : undefined;
		if (target.target.isPopup || !target.inside) return undefined;
		if (target.target.component.handleMouse) return undefined;
		return scene.linksEnabled && x < flash ? layout.root.links.at(y, x) : undefined;
	}
	if (target.kind !== "layout" || target.thumb) return undefined;
	for (const recipient of target.recipients) {
		if (recipient.button) return x < flash ? recipient.button : undefined;
		// An earlier handler can consume the click. Never probe it to predict the result.
		if (recipient.component.handleMouse) return undefined;
	}
	return scene.linksEnabled ? layout.root.links.at(y, x) : undefined;
}

/** Only walk ownership boundaries inside this occurrence, not the entire row or screen. */
export function visibleHoverRuns(scene: PointerScene, row: number, target: HoverTarget): Run[] {
	if (!scene.layout) return [];
	const spans = "button" in target ? [target.hoverRange ?? target] : scene.layout.root.links.runs(row, target);
	const runs: Run[] = [];
	for (const span of spans) {
		let start = span.start;
		while (start < span.end) {
			const run = { start, end: span.end };
			if (hoverTargetAt(scene, start, row, undefined, run) === target) {
				const previous = runs.at(-1);
				if (previous?.end === start) previous.end = run.end;
				else runs.push(run);
			}
			start = run.end;
		}
	}
	return runs;
}

export function decorateHover(line: string, scene: PointerScene, row: number, target: HoverTarget): string {
	if (!scene.layout || ("button" in target && target.button.onHover)) return line;
	const style = "button" in target ? target.button.hoverStyle : undefined;
	const runs = visibleHoverRuns(scene, row, target);
	const ranges = style ? runs.map((run) => ({ ...run, style })) : scene.layout.root.links.hoverRanges(row, runs);
	return ranges.length ? decorateCells(line, ranges) : line;
}
