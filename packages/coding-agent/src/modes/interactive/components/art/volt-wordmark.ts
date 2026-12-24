import {
	type BakedBrailleFrame,
	BrailleCanvas,
	type BrailleCell,
	type BrailleStyleResolver,
	blendRgb,
	clamp,
	type RenderBrailleOptions,
	type Rgb,
	renderBrailleFrame,
} from "./braille-canvas.ts";
import { BOLT_HALVES, type BoltPalette, getBoltPalette, isInsidePolygon } from "./volt-bolt.ts";

/**
 * Static 2x4 Unicode Braille brand lockups for Volt's startup header and banners:
 * - Full lockup (64x6): two-piece bolt with sparse ambient aura + kerned "VOLT" wordmark.
 * - Side bolt mark (14x6): compact two-piece bolt with ambient aura for side-by-side layouts.
 *
 * Every emitted glyph is strictly 1 terminal cell wide (space or U+2801..U+28FF).
 */

/**
 * Region tags for baked lockup Braille cells:
 * 0 = empty, 1 = ambient aura, 2 = upper/dark bolt half, 3 = lower/light bolt half, 4 = wordmark.
 */
type LockupRegion = 0 | 1 | 2 | 3 | 4;

export interface RenderedBrailleArt {
	readonly lines: string[];
	readonly width: number;
}

export const BRAILLE_LOCKUP_WIDTH = 64;
export const BRAILLE_LOCKUP_ROWS = 6;
export const BRAILLE_BOLT_MARK_WIDTH = 14;
export const BRAILLE_BOLT_MARK_ROWS = 6;

const AURA_DOTS = ["⠂", "⠄", "⠐", "⠠"] as const;
const AURA_ANGLES = [0.35, 1.35, 2.35, 3.25, 4.25, 5.25] as const;

function drawBolt(
	canvas: BrailleCanvas<LockupRegion>,
	occupied: Uint8Array,
	ox: number,
	oy: number,
	widthPx: number,
	heightPx: number,
	auraMaxCol: number,
): void {
	const minX = 12;
	const minY = 2;
	const spanX = 76;
	const spanY = 130;
	const scale = Math.min(widthPx / spanX, heightPx / spanY);
	const padX = ox + (widthPx - spanX * scale) / 2;
	const padY = oy + (heightPx - spanY * scale) / 2;

	const startY = Math.floor(oy);
	const endY = Math.ceil(oy + heightPx);
	const startX = Math.floor(ox);
	const endX = Math.ceil(ox + widthPx);

	for (let py = startY; py < endY; py++) {
		const shade = Math.round(clamp((py - oy) / Math.max(1, heightPx), 0, 1) * 10);
		for (let px = startX; px < endX; px++) {
			const dx = (px + 0.5 - padX) / scale + minX;
			const dy = (py + 0.5 - padY) / scale + minY;
			for (const half of BOLT_HALVES) {
				if (isInsidePolygon(half.points, dx, dy)) {
					canvas.setDot(px, py, half.kind === "dark" ? 2 : 3, shade);
					const col = px >> 1;
					const row = py >> 2;
					if (col >= 0 && row >= 0 && col < canvas.cols && row < canvas.rows) {
						occupied[row * canvas.cols + col] = 1;
					}
				}
			}
		}
	}

	if (auraMaxCol <= 0) return;

	const cx = (ox + widthPx / 2) / 2;
	const cy = (oy + heightPx / 2) / 4;
	const rx = Math.max(3.5, (widthPx / 2) * 0.72);
	const ry = Math.max(2.0, (heightPx / 4) * 0.52);
	const placed: Array<readonly [number, number]> = [];

	for (let i = 0; i < AURA_ANGLES.length; i++) {
		const angle = AURA_ANGLES[i]!;
		const radius = i % 2 === 0 ? 1.0 : 1.18;
		const col = Math.round(cx + Math.cos(angle) * rx * radius);
		const row = Math.round(cy + Math.sin(angle) * ry * radius);
		if (col < 0 || row < 0 || col > auraMaxCol || col >= canvas.cols || row >= canvas.rows) continue;
		if (occupied[row * canvas.cols + col] !== 0) continue;
		if (placed.some(([pc, pr]) => Math.abs(pc - col) <= 1 && Math.abs(pr - row) <= 1)) continue;
		placed.push([col, row]);
		occupied[row * canvas.cols + col] = 1;
		canvas.setCell(col, row, AURA_DOTS[i % AURA_DOTS.length]!, 1, i % 2 === 0 ? 7 : 4);
	}
}

function inLetterV(u: number, v: number): boolean {
	const stroke = 0.24;
	const leftCenter = 0.13 + v * 0.37;
	const rightCenter = 0.87 - v * 0.37;
	if (Math.abs(u - leftCenter) <= stroke / 2) return true;
	if (Math.abs(u - rightCenter) <= stroke / 2) return true;
	return v > 0.84 && Math.abs(u - 0.5) <= 0.13;
}

function inLetterO(u: number, v: number): boolean {
	const dx = Math.abs(u - 0.5) / 0.5;
	const dy = Math.abs(v - 0.5) / 0.5;
	const outer = (dx ** 2.7 + dy ** 2.7) ** (1 / 2.7);
	const ix = Math.abs(u - 0.5) / 0.26;
	const iy = Math.abs(v - 0.5) / 0.29;
	const inner = (ix ** 2.7 + iy ** 2.7) ** (1 / 2.7);
	return outer <= 1.0 && inner >= 1.0;
}

function inLetterL(u: number, v: number): boolean {
	return (u >= 0 && u <= 0.27) || (v >= 0.78 && u <= 0.9);
}

function inLetterT(u: number, v: number): boolean {
	return v <= 0.22 || Math.abs(u - 0.5) <= 0.13;
}

interface LetterSpec {
	readonly test: (u: number, v: number) => boolean;
	readonly widthScale: number;
	readonly kernAfter: number;
}

const VOLT_LETTERS: readonly LetterSpec[] = [
	{ test: inLetterV, widthScale: 1.08, kernAfter: -1 },
	{ test: inLetterO, widthScale: 1.04, kernAfter: 0 },
	{ test: inLetterL, widthScale: 0.84, kernAfter: -5 },
	{ test: inLetterT, widthScale: 1.0, kernAfter: 0 },
];

function drawWordmark(
	canvas: BrailleCanvas<LockupRegion>,
	occupied: Uint8Array,
	ox: number,
	oy: number,
	heightPx: number,
	letterWidth: number,
	gapPx: number,
): void {
	let totalWidth = 0;
	for (let i = 0; i < VOLT_LETTERS.length; i++) {
		const spec = VOLT_LETTERS[i]!;
		totalWidth += letterWidth * spec.widthScale;
		if (i < VOLT_LETTERS.length - 1) totalWidth += gapPx + spec.kernAfter;
	}

	let curX = ox;
	const startY = Math.floor(oy);
	const endY = Math.ceil(oy + heightPx);

	for (const spec of VOLT_LETTERS) {
		const width = letterWidth * spec.widthScale;
		const startX = Math.floor(curX);
		const endX = Math.ceil(curX + width);
		for (let py = startY; py < endY; py++) {
			const v = (py + 0.5 - oy) / heightPx;
			if (v < 0 || v > 1) continue;
			for (let px = startX; px < endX; px++) {
				const u = (px + 0.5 - curX) / width;
				if (u < 0 || u > 1) continue;
				if (spec.test(u, v)) {
					const nx = clamp((px - ox) / Math.max(1, totalWidth), 0, 1);
					const shade = Math.round(clamp(nx * 0.4 + (1 - v) * 0.6, 0, 1) * 10);
					canvas.setDot(px, py, 4, shade);
					const col = px >> 1;
					const row = py >> 2;
					if (col >= 0 && row >= 0 && col < canvas.cols && row < canvas.rows) {
						occupied[row * canvas.cols + col] = 1;
					}
				}
			}
		}
		curX += width + gapPx + spec.kernAfter;
	}
}

function createLockupStyleResolver(): BrailleStyleResolver<LockupRegion> {
	let cachedLight: boolean | undefined;
	let cachedPalette: BoltPalette | undefined;

	const paletteFor = (light: boolean): BoltPalette => {
		if (cachedPalette === undefined || cachedLight !== light) {
			cachedLight = light;
			cachedPalette = getBoltPalette(light);
		}
		return cachedPalette;
	};

	return {
		colorForCell(cell: BrailleCell<LockupRegion>, lightTheme: boolean): Rgb | undefined {
			if (cell.region === 0) return undefined;
			const palette = paletteFor(lightTheme);
			const t = cell.shade / 10;
			if (cell.region === 1) return blendRgb(palette.auraDim, palette.auraBright, t);
			if (cell.region === 2) return blendRgb(palette.boltDarkLo, palette.boltDarkHi, t * 0.85);
			if (cell.region === 3) return blendRgb(palette.boltLightLo, palette.boltLightHi, t * 0.9);
			if (lightTheme) {
				return blendRgb(palette.boltDarkLo, palette.boltLightHi, t * 0.75);
			}
			return blendRgb(palette.boltLightHi, palette.sheen, t * 0.55);
		},
		noColorAnsiForCell(cell: BrailleCell<LockupRegion>): string {
			if (cell.region === 1) return "\x1b[2m";
			if (cell.region === 4) return "\x1b[1m";
			return "";
		},
	};
}

let cachedLockupFrame: BakedBrailleFrame<LockupRegion> | undefined;
let cachedBoltMarkFrame: BakedBrailleFrame<LockupRegion> | undefined;

function getLockupFrame(): BakedBrailleFrame<LockupRegion> {
	if (!cachedLockupFrame) {
		const canvas = new BrailleCanvas<LockupRegion>(BRAILLE_LOCKUP_WIDTH, BRAILLE_LOCKUP_ROWS);
		const occupied = new Uint8Array(BRAILLE_LOCKUP_WIDTH * BRAILLE_LOCKUP_ROWS);
		drawBolt(canvas, occupied, 3, 0, 20, 24, 12);
		drawWordmark(canvas, occupied, 28, 0, 24, 22, 5);
		cachedLockupFrame = canvas.toBakedFrame();
	}
	return cachedLockupFrame;
}

function getBoltMarkFrame(): BakedBrailleFrame<LockupRegion> {
	if (!cachedBoltMarkFrame) {
		const canvas = new BrailleCanvas<LockupRegion>(BRAILLE_BOLT_MARK_WIDTH, BRAILLE_BOLT_MARK_ROWS);
		const occupied = new Uint8Array(BRAILLE_BOLT_MARK_WIDTH * BRAILLE_BOLT_MARK_ROWS);
		drawBolt(canvas, occupied, 4, 0, 20, 24, BRAILLE_BOLT_MARK_WIDTH - 1);
		cachedBoltMarkFrame = canvas.toBakedFrame();
	}
	return cachedBoltMarkFrame;
}

/**
 * Render the 64x6 2x4 Braille Volt lockup (two-piece bolt + kerned "VOLT" wordmark)
 * styled with theme-aware violet-to-lavender gradients (or SGR weight fallback under NO_COLOR).
 */
export function renderBrailleLockup(options: RenderBrailleOptions = {}): RenderedBrailleArt {
	const frame = getLockupFrame();
	return {
		lines: renderBrailleFrame(frame, createLockupStyleResolver(), options),
		width: frame.width,
	};
}

/**
 * Render the 14x6 2x4 Braille Volt bolt emblem with sparse radial aura for side-by-side headers,
 * styled with theme-aware gradients (or SGR dim fallback under NO_COLOR).
 */
export function renderBrailleBoltMark(options: RenderBrailleOptions = {}): RenderedBrailleArt {
	const frame = getBoltMarkFrame();
	return {
		lines: renderBrailleFrame(frame, createLockupStyleResolver(), options),
		width: frame.width,
	};
}
