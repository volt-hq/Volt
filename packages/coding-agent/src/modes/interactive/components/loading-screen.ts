import {
	type Component,
	createRenderFrame,
	type RenderFrame,
	sliceByColumn,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { APP_NAME } from "../../../config.ts";
import { theme } from "../../../core/theme/runtime.ts";
import { snapPulseText } from "./art/pulse.ts";
import { ANIMATION_FRAME_INTERVAL_MS, APART_HOLD_MS, boltSeparationAt, VoltBoltAnimation } from "./art/volt-bolt.ts";

/** How far apart the bolt's halves are `elapsedMs` into the loop: 1 apart, 0 joined, below 0 while the snap overshoots. */
export function boltSeparation(elapsedMs: number): number {
	return boltSeparationAt(elapsedMs);
}

type Point = readonly [x: number, y: number];

interface BoltHalf {
	/** Its pixel in the half-block pixel map: the bolt's dark or light half. */
	readonly pixel: "d" | "l";
	readonly points: readonly Point[];
	/** What it turns about as it parts: the center of its bounding box. */
	readonly center: Point;
	/** Where it sits, and how far it turns, when apart. */
	readonly apartOffset: Point;
	readonly apartDegrees: number;
}

/** The bolt's halves in the logo's 102x134 design space, as the app draws them (VoltLogo.swift). */
const BOLT_HALVES: readonly BoltHalf[] = [
	{
		pixel: "d",
		points: [
			[48.4, 62.2],
			[42.4, 4.2],
			[86.4, 70.2],
			[54.4, 70.2],
		],
		center: [64.4, 37.2],
		apartOffset: [14, -9],
		apartDegrees: 4,
	},
	{
		pixel: "l",
		points: [
			[52, 72],
			[58, 130],
			[14, 64],
			[46, 64],
		],
		center: [36, 97],
		apartOffset: [-14, 9],
		apartDegrees: -4,
	},
];

/** The design space the animation moves in: the joined bolt at its center, with room for the halves apart. */
const CANVAS = { left: -3, top: -8, width: 108, height: 150 };
/** Samples per pixel side; a pixel shows the half that covers most of it, when one covers at least half. */
const SAMPLES = 3;

function isInside(points: readonly Point[], x: number, y: number): boolean {
	let inside = false;
	for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
		const [xi, yi] = points[i]!;
		const [xj, yj] = points[j]!;
		if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
	}
	return inside;
}

/**
 * Draw the bolt with its halves `separation` apart as a pixel map `pixelRows` high:
 * "d" and "l" are its dark and light halves.
 */
export function rasterizeBolt(separation: number, pixelRows: number): string[] {
	const unitsPerPixel = CANVAS.height / pixelRows;
	const pixelColumns = Math.max(1, Math.round(CANVAS.width / unitsPerPixel));
	const halves = BOLT_HALVES.map((half) => {
		const radians = (half.apartDegrees * separation * Math.PI) / 180;
		const cos = Math.cos(radians);
		const sin = Math.sin(radians);
		return {
			pixel: half.pixel,
			points: half.points.map(([x, y]): Point => {
				const dx = x - half.center[0];
				const dy = y - half.center[1];
				return [
					half.center[0] + dx * cos - dy * sin + half.apartOffset[0] * separation,
					half.center[1] + dx * sin + dy * cos + half.apartOffset[1] * separation,
				];
			}),
		};
	});
	const rows: string[] = [];
	for (let row = 0; row < pixelRows; row++) {
		let pixels = "";
		for (let column = 0; column < pixelColumns; column++) {
			let pixel = " ";
			let most = (SAMPLES * SAMPLES) / 2;
			for (const half of halves) {
				let covered = 0;
				for (let sample = 0; sample < SAMPLES * SAMPLES; sample++) {
					const x = CANVAS.left + (column + ((sample % SAMPLES) + 0.5) / SAMPLES) * unitsPerPixel;
					const y = CANVAS.top + (row + (Math.floor(sample / SAMPLES) + 0.5) / SAMPLES) * unitsPerPixel;
					if (isInside(half.points, x, y)) covered++;
				}
				if (covered > most) {
					most = covered;
					pixel = half.pixel;
				}
			}
			pixels += pixel;
		}
		rows.push(pixels);
	}
	return rows;
}

/** Tick interval for smooth snap-synced text pulse + 36-frame Braille playback (~20 fps). */
const TICK_INTERVAL_MS = Math.min(50, ANIMATION_FRAME_INTERVAL_MS);
const PULSE_STEP_MS = 50;

export interface LoadingScreenOptions {
	/** Render a static hero frame without scheduling animation timers. */
	readonly reducedMotion?: boolean;
}

/**
 * The full-screen loading animation: plays Volt's 2x4 Unicode Braille snapping bolt over a
 * status message that pulses outward from center in sync with the halves snapping together.
 */
export class LoadingScreenComponent implements Component {
	private readonly ui: TUI;
	private readonly animation: VoltBoltAnimation;
	private message = "";
	private detail: string | undefined;
	private startedAt = 0;
	private timer: NodeJS.Timeout | undefined;
	/** The last rendered composite tick key (art frame + snap pulse step). */
	private shownTick: string | undefined;
	private cache: { key: string; lines: string[] } | undefined;

	constructor(ui: TUI, options: LoadingScreenOptions = {}) {
		this.ui = ui;
		this.animation = new VoltBoltAnimation({ reducedMotion: options.reducedMotion });
	}

	/** Start the animation at its snap, over `message`. */
	start(message: string): void {
		this.stop();
		this.message = message;
		// The loop holds its halves apart first; a load starts where they snap together.
		this.startedAt = performance.now() - APART_HOLD_MS;
		this.shownTick = undefined;
		if (this.animation.reducedMotion) {
			this.ui.requestRender();
			return;
		}
		this.timer = setInterval(() => {
			if (this.tickKey(this.elapsedMs()) !== this.shownTick) {
				this.ui.requestRender();
			}
		}, TICK_INTERVAL_MS);
		this.timer.unref();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
	}

	/** What the TUI waits for meanwhile, under the message: none when undefined. */
	setDetail(detail: string | undefined): void {
		if (detail === this.detail) return;
		this.detail = detail;
		if (this.timer !== undefined || this.animation.reducedMotion) {
			this.ui.requestRender();
		}
	}

	invalidate(): void {
		this.cache = undefined;
	}

	render(width: number): RenderFrame {
		if (width <= 0) return createRenderFrame([]);
		const rows = Math.max(1, this.ui.terminal.rows);
		const elapsed = this.elapsedMs();
		const tick = this.tickKey(elapsed);
		const key = `${width}:${rows}:${tick}:${this.message}\n${this.detail ?? ""}`;
		if (this.cache?.key !== key) {
			this.cache = { key, lines: this.compose(width, rows, elapsed) };
		}
		this.shownTick = tick;
		return createRenderFrame(this.cache.lines);
	}

	private elapsedMs(): number {
		return performance.now() - this.startedAt;
	}

	private tickKey(elapsed: number): string {
		if (this.animation.reducedMotion) return "static";
		const frameIdx = this.animation.frameIndexAt(elapsed);
		const impact = this.animation.snapImpactAt(elapsed);
		if (impact > 0) {
			const pulseStep = Math.floor(elapsed / PULSE_STEP_MS);
			return `${frameIdx}:p${pulseStep}`;
		}
		return `${frameIdx}:calm`;
	}

	private compose(width: number, rows: number, elapsed: number): string[] {
		const centered = (line: string, lineWidth = visibleWidth(line)): string =>
			" ".repeat(Math.max(0, Math.floor((width - lineWidth) / 2))) + line;

		const messageText = sliceByColumn(this.message, 0, width, true);
		const impact = this.animation.snapImpactAt(elapsed);
		const styledMessage = snapPulseText(messageText, impact, {
			progress: this.animation.snapPulseProgressAt(elapsed),
			reducedMotion: this.animation.reducedMotion,
		});
		const text: string[] = [centered(styledMessage, visibleWidth(messageText))];
		if (this.detail !== undefined) {
			const detailLine = theme.fg("dim", truncateToWidth(this.detail, width, ""));
			text.push(centered(detailLine));
		}

		// The bolt is the Volt mark: an app renamed via voltConfig.name shows its text alone.
		const maxArtRows = Math.max(0, Math.min(Math.floor(rows * 0.65), rows - 4));
		const art =
			APP_NAME === "volt"
				? this.animation.render(elapsed, width, maxArtRows)
				: { lines: [], width: 0, frameIndex: 0 };

		const body: string[] = [];
		for (const line of art.lines) {
			body.push(centered(line, art.width));
		}
		if (art.lines.length > 0) {
			body.push("");
		}
		for (const line of text) {
			body.push(line);
		}

		// The bolt and the message sit in the middle; the detail hangs below without moving them.
		const top = Math.max(0, Math.floor((rows - (body.length - (text.length - 1))) / 2));
		const lines: string[] = [];
		for (let i = 0; i < top && lines.length < rows; i++) {
			lines.push("");
		}
		for (const line of body) {
			if (lines.length >= rows) break;
			lines.push(line);
		}
		while (lines.length < rows) lines.push("");
		return lines;
	}
}
