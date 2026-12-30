import { type PlacedInlineButton, placedButtonAt } from "./inline-buttons.ts";
import { type CommittedPopup, hitTestBox, type LayoutBox, type LayoutFrame, type ScrollbarGeometry } from "./layout.ts";
import type { Scrollable } from "./layout-node.ts";
import type { Component, OverlayOptions } from "./tui.ts";
import { decorateCells, type LinkSpan, sliceByColumn, stripTerminalSequences } from "./utils.ts";

export interface PopupTarget {
	component: Component;
	popup: NonNullable<OverlayOptions["popup"]>;
	committed: CommittedPopup | undefined;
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
	popup: PopupTarget | undefined;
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
export function resolveCellTargets({ layout, popup, overlay }: PointerScene, x: number, y: number, run?: Run) {
	if (popup) {
		const committed = popup.committed;
		if (!layout || !committed) return { kind: "popup-uncommitted", target: popup } as const;
		const { bounds, buttons } = committed;
		const localX = x - bounds.x;
		const localY = y - bounds.y;
		const inside = localX >= 0 && localX < bounds.width && localY >= 0 && localY < bounds.height;
		if (run) boundButtons(run, buttons, y);
		const button = inside ? placedButtonAt(buttons, x, y) : undefined;
		return { kind: "popup", target: popup, x: localX, y: localY, inside, button } as const;
	}
	if (!layout) return { kind: "none" } as const;
	const hits = hitTestBox(layout.root, x, y, run);
	const thumb = overlay ? undefined : thumbAt(hits, x, y, run);
	const recipients: MouseRecipient[] = [];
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
		}
	}
	return { kind: "layout", layout, overlay, hits, thumb, recipients, button } as const;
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
	if (target.kind === "popup") return x < flash ? target.button : undefined;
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
	const spans = "button" in target ? [target] : scene.layout.root.links.runs(row, target);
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
	const runs = visibleHoverRuns(scene, row, target);
	if ("button" in target) {
		// A full-cell underline sticks out past the ink of [ and ]. Keep the frame of a [ label ]
		// button clickable, but trim only its outer edges, never cuts made by other targets.
		const text = stripTerminalSequences(sliceByColumn(line, target.start, target.end - target.start, true));
		if (text.startsWith("[ ") && text.endsWith(" ]")) {
			const first = runs[0];
			const last = runs.at(-1);
			if (first?.start === target.start) first.start++;
			if (last?.end === target.end) last.end--;
		}
	}
	const ranges = scene.layout.root.links.hoverRanges(row, runs);
	return ranges.length ? decorateCells(line, ranges) : line;
}
