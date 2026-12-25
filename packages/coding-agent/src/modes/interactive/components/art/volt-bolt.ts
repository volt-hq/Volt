import { theme } from "../../../../core/theme/runtime.ts";
import { hexToRgb } from "../../../../core/theme/tokens.ts";
import {
	AURA_BRAILLE_GLYPHS,
	type BakedBrailleFrame,
	BRAILLE_BITS,
	BrailleCanvas,
	type BrailleCell,
	BrailleFrameBank,
	type BrailleStyleResolver,
	blendRgb,
	clamp,
	isLightTheme,
	isNoColor,
	isReducedMotion,
	RESET_FG,
	type RenderedBrailleFrame,
	type Rgb,
	renderBrailleFrame,
	resolveThemeRgb,
	rgbToAnsiFg,
	type SizeTier,
	selectSizeTier,
	type TierDimensions,
} from "./braille-canvas.ts";

/**
 * Volt's signature two-piece lightning bolt animation rendered in 2x4 Unicode Braille.
 *
 * Preserves the spring-snap cadence from VoltLogoSnapLoopTiming:
 * 350ms apart hold, 1150ms damped spring snap (0.32 bounce), 1100ms joined hold,
 * 550ms ease apart (3150ms total cycle across 36 pre-baked looping frames).
 */

export const APART_HOLD_MS = 350;
const SNAP_MS = 1150;
const JOINED_HOLD_MS = 1100;
const DRIFT_MS = 550;
export const ANIMATION_CYCLE_MS = APART_HOLD_MS + SNAP_MS + JOINED_HOLD_MS + DRIFT_MS;
const SNAP_BOUNCE = 0.32;

/** Number of pre-baked looping frames in the Braille bolt animation bank. */
export const ANIMATION_FRAME_COUNT = 36;
export const ANIMATION_FRAME_INTERVAL_MS = Math.round(ANIMATION_CYCLE_MS / ANIMATION_FRAME_COUNT);
/** Hero frame index: bolt cleanly joined, used for reduced motion and static renders. */
const HERO_FRAME_INDEX = 20;

/** Electric status pulse impact window synced to the halves snapping together. */
export const SNAP_PULSE_START_MS = 640;
export const SNAP_PULSE_END_MS = 1320;
const SNAP_PULSE_DURATION_MS = SNAP_PULSE_END_MS - SNAP_PULSE_START_MS;

export type Point = readonly [x: number, y: number];

export interface BoltHalf {
	readonly kind: "dark" | "light";
	readonly points: readonly Point[];
	readonly center: Point;
	readonly apartOffset: Point;
	readonly apartDegrees: number;
}

/** The Volt lightning bolt halves in 102x134 design space (matching site/public/volt-mark.svg). */
export const BOLT_HALVES: readonly BoltHalf[] = [
	{
		kind: "dark",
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
		kind: "light",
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

/** Design space centered on the joined bolt with room for parted halves and radial aura. */
const FIELD_CANVAS = { left: -24, top: -14, width: 150, height: 162 };

/** Compact 6-row static Braille Volt mark for onboarding and setup banners. */
const COMPACT_VOLT_MARK: readonly string[] = [
	"     ⢀⣴⡄       ",
	"     ⣿⣿⣷⡄     ",
	"  ⢀⣤⣾⣿⣿⣿⣦    ",
	"   ⠙⣿⣿⣿⣿⣿⡿⠁  ",
	"     ⠈⢿⣿⣿     ",
	"       ⠙⠋      ",
];

/**
 * How far apart the bolt's halves are `elapsedMs` into the loop:
 * 1 = apart, 0 = joined, slightly negative during the spring overshoot.
 */
export function boltSeparationAt(elapsedMs: number): number {
	const phase = ((elapsedMs % ANIMATION_CYCLE_MS) + ANIMATION_CYCLE_MS) % ANIMATION_CYCLE_MS;
	if (phase < APART_HOLD_MS) return 1;
	const driftStart = APART_HOLD_MS + SNAP_MS + JOINED_HOLD_MS;
	if (phase < driftStart) {
		const seconds = (phase - APART_HOLD_MS) / 1000;
		const frequency = (2 * Math.PI) / (SNAP_MS / 1000);
		const decay = (1 - SNAP_BOUNCE) * frequency;
		const damped = Math.sqrt(frequency * frequency - decay * decay);
		return Math.exp(-decay * seconds) * (Math.cos(damped * seconds) + (decay / damped) * Math.sin(damped * seconds));
	}
	const progress = Math.min(1, (phase - driftStart) / DRIFT_MS);
	let low = 0;
	let high = 1;
	for (let i = 0; i < 20; i++) {
		const s = (low + high) / 2;
		if (1.26 * s * (1 - s) ** 2 + 1.74 * s ** 2 * (1 - s) + s ** 3 < progress) low = s;
		else high = s;
	}
	const s = (low + high) / 2;
	return 3 * s ** 2 - 2 * s ** 3;
}

/**
 * Normalized progress [0, 1] within the snap-impact pulse window (~640ms-1320ms),
 * or undefined when the bolt is outside the impact window.
 */
export function snapPulseProgressAt(elapsedMs: number): number | undefined {
	const phase = ((elapsedMs % ANIMATION_CYCLE_MS) + ANIMATION_CYCLE_MS) % ANIMATION_CYCLE_MS;
	if (phase < SNAP_PULSE_START_MS || phase > SNAP_PULSE_END_MS) return undefined;
	return (phase - SNAP_PULSE_START_MS) / SNAP_PULSE_DURATION_MS;
}

/**
 * Electric snap impact intensity in [0, 1] at `elapsedMs` into the animation loop.
 * Returns 0 while halves are apart or holding, peaking at 1.0 as the halves snap together
 * inside the 640ms-1320ms impact window.
 */
export function snapImpactAt(elapsedMs: number): number {
	const progress = snapPulseProgressAt(elapsedMs);
	if (progress === undefined) return 0;
	const envelope = Math.sin(Math.PI * progress ** 0.78);
	return clamp(envelope > 0 ? envelope ** 1.25 : 0, 0, 1);
}

export function isInsidePolygon(points: readonly Point[], x: number, y: number): boolean {
	let inside = false;
	for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
		const [xi, yi] = points[i]!;
		const [xj, yj] = points[j]!;
		if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
	}
	return inside;
}

function distanceToSegment(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
	const dx = bx - ax;
	const dy = by - ay;
	const lenSq = dx * dx + dy * dy;
	if (lenSq === 0) return Math.hypot(px - ax, py - ay);
	const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
	return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function distanceToPolygon(points: readonly Point[], x: number, y: number): number {
	if (isInsidePolygon(points, x, y)) return 0;
	let minDist = Infinity;
	for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
		const [ax, ay] = points[j]!;
		const [bx, by] = points[i]!;
		const d = distanceToSegment(x, y, ax, ay, bx, by);
		if (d < minDist) minDist = d;
	}
	return minDist;
}

export interface TransformedHalf {
	readonly kind: "dark" | "light";
	readonly points: readonly Point[];
}

export function transformHalves(separation: number): readonly TransformedHalf[] {
	return BOLT_HALVES.map((half) => {
		const radians = (half.apartDegrees * separation * Math.PI) / 180;
		const cos = Math.cos(radians);
		const sin = Math.sin(radians);
		return {
			kind: half.kind,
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
}

/**
 * Region tags for baked Volt bolt Braille cells:
 * 0 = empty, 1 = radial Braille aura, 2 = upper/dark bolt half, 3 = lower/light bolt half, 4 = highlight sheen.
 */
type BoltRegion = 0 | 1 | 2 | 3 | 4;

export interface BoltPalette {
	readonly auraDim: Rgb;
	readonly auraBright: Rgb;
	readonly boltDarkLo: Rgb;
	readonly boltDarkHi: Rgb;
	readonly boltLightLo: Rgb;
	readonly boltLightHi: Rgb;
	readonly sheen: Rgb;
}

export function getBoltPalette(lightTheme: boolean): BoltPalette {
	const accent = resolveThemeRgb("accent", lightTheme ? "#7c3aed" : "#bf5af2");
	const border = resolveThemeRgb("border", "#7d6bfa");

	if (lightTheme) {
		return {
			auraDim: hexToRgb("#c8bce6"),
			auraBright: hexToRgb("#9378d8"),
			boltDarkLo: hexToRgb("#5b3cc4"),
			boltDarkHi: border,
			boltLightLo: accent,
			boltLightHi: hexToRgb("#9b4dff"),
			sheen: hexToRgb("#4c1d95"),
		};
	}

	return {
		auraDim: hexToRgb("#3a2f59"),
		auraBright: hexToRgb("#6d4dc4"),
		boltDarkLo: hexToRgb("#5b3db8"),
		boltDarkHi: border,
		boltLightLo: hexToRgb("#9d7cff"),
		boltLightHi: accent,
		sheen: hexToRgb("#f3ddff"),
	};
}

function createBoltStyleResolver(): BrailleStyleResolver<BoltRegion> {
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
		colorForCell(cell: BrailleCell<BoltRegion>, lightTheme: boolean): Rgb | undefined {
			if (cell.region === 0) return undefined;
			const palette = paletteFor(lightTheme);
			const t = cell.shade / 10;
			if (cell.region === 1) return blendRgb(palette.auraDim, palette.auraBright, t);
			if (cell.region === 2) return blendRgb(palette.boltDarkLo, palette.boltDarkHi, t);
			if (cell.region === 3) return blendRgb(palette.boltLightLo, palette.boltLightHi, t);
			return blendRgb(palette.boltLightHi, palette.sheen, clamp(t * 0.85 + 0.15, 0, 1));
		},
		noColorAnsiForCell(cell: BrailleCell<BoltRegion>): string {
			if (cell.region === 1) return "\x1b[2m";
			if (cell.region === 4) return "\x1b[1m";
			return "";
		},
	};
}

/** Bake a single 2x4 Braille frame of the Volt bolt and its pulsing radial aura (no seam sparks). */
function bakeVoltBoltFrame(_tier: SizeTier, frameIdx: number, dims: TierDimensions): BakedBrailleFrame<BoltRegion> {
	const { cols, rows } = dims;
	const elapsedMs = (frameIdx / ANIMATION_FRAME_COUNT) * ANIMATION_CYCLE_MS;
	const separation = boltSeparationAt(elapsedMs);
	const halves = transformHalves(separation);
	const phase = frameIdx / ANIMATION_FRAME_COUNT;
	const phaseRad = phase * Math.PI * 2;

	// Subtle diagonal sheen across the bolt surface and gentle brightness lift when joined.
	const sheenPos = -0.35 + phase * 1.7;
	const snapGlow = Math.exp(-((separation * 2.8) ** 2));

	const cellW = FIELD_CANVAS.width / cols;
	const cellH = FIELD_CANVAS.height / rows;
	const canvas = new BrailleCanvas<BoltRegion>(cols, rows);

	for (let r = 0; r < rows; r++) {
		for (let c = 0; c < cols; c++) {
			const u = c / Math.max(1, cols - 1);
			const v = r / Math.max(1, rows - 1);
			const diag = u * 0.62 + v * 0.38;
			const sheenDist = Math.abs(diag - sheenPos);
			const sheen = sheenDist < 0.24 ? 0.5 * (1 + Math.cos((Math.PI * sheenDist) / 0.24)) : 0;

			let mask = 0;
			let darkHits = 0;
			let lightHits = 0;
			for (let sy = 0; sy < 4; sy++) {
				for (let sx = 0; sx < 2; sx++) {
					const px = FIELD_CANVAS.left + (c + (sx + 0.5) / 2) * cellW;
					const py = FIELD_CANVAS.top + (r + (sy + 0.5) / 4) * cellH;
					let hitDark = false;
					let hitLight = false;
					for (const half of halves) {
						if (isInsidePolygon(half.points, px, py)) {
							if (half.kind === "dark") hitDark = true;
							else hitLight = true;
						}
					}
					if (hitDark || hitLight) {
						mask |= BRAILLE_BITS[sy]![sx]!;
						if (hitLight) lightHits++;
						else darkHits++;
					}
				}
			}

			if (mask !== 0) {
				const isLight = lightHits >= darkHits;
				const coverage = (darkHits + lightHits) / 8;
				const energy = clamp(0.45 + coverage * 0.35 + sheen * 0.35 + snapGlow * 0.15, 0, 1);
				const region: BoltRegion = sheen > 0.72 && coverage > 0.5 ? 4 : isLight ? 3 : 2;
				canvas.setCell(c, r, String.fromCodePoint(0x2800 + mask), region, Math.round(energy * 10));
				continue;
			}

			// Subtle pulsing radial Braille aura around the bolt.
			const cx = FIELD_CANVAS.left + (c + 0.5) * cellW;
			const cy = FIELD_CANVAS.top + (r + 0.5) * cellH;
			const d0 = distanceToPolygon(halves[0]!.points, cx, cy);
			const d1 = distanceToPolygon(halves[1]!.points, cx, cy);
			const minDist = Math.min(d0, d1);
			const radial = Math.hypot((u - 0.5) * 1.15, v - 0.5);
			const wave = 0.5 + 0.5 * Math.sin(minDist * 0.24 - phaseRad * 2 + (u - v) * 2.5);
			const aura = clamp((1 - minDist / 34) * (0.45 + 0.55 * wave) * (0.7 + 0.3 * snapGlow) - radial * 0.28, 0, 1);

			if (aura > 0.22) {
				const idx = Math.abs(c * 3 + r * 5 + Math.floor(wave * 4)) % AURA_BRAILLE_GLYPHS.length;
				canvas.setCell(c, r, AURA_BRAILLE_GLYPHS[idx]!, 1, Math.round(clamp(aura * 0.8 + sheen * 0.3, 0, 1) * 10));
			}
		}
	}

	return canvas.toBakedFrame();
}

const voltBoltFrameBank = new BrailleFrameBank<BoltRegion>(ANIMATION_FRAME_COUNT, bakeVoltBoltFrame);

export interface VoltBoltAnimationOptions {
	/** Force reduced-motion static hero mode (defaults to REDUCE_MOTION env check). */
	readonly reducedMotion?: boolean;
}

/**
 * Multi-frame 2x4 Braille player for Volt's snapping bolt mark.
 * Handles responsive size tiers, cached frame banks, deterministic frame lookup,
 * snap-impact synchronization, and static reduced-motion rendering.
 */
export class VoltBoltAnimation {
	readonly reducedMotion: boolean;

	constructor(options: VoltBoltAnimationOptions = {}) {
		this.reducedMotion = isReducedMotion(options.reducedMotion);
	}

	/** Number of pre-baked frames in the looping animation bank. */
	get frameCount(): number {
		return ANIMATION_FRAME_COUNT;
	}

	/** Deterministic frame index for an elapsed duration in milliseconds. */
	frameIndexAt(elapsedMs: number): number {
		if (this.reducedMotion) return HERO_FRAME_INDEX;
		const normalized = ((elapsedMs % ANIMATION_CYCLE_MS) + ANIMATION_CYCLE_MS) % ANIMATION_CYCLE_MS;
		return Math.floor((normalized / ANIMATION_CYCLE_MS) * ANIMATION_FRAME_COUNT) % ANIMATION_FRAME_COUNT;
	}

	/** Snap impact intensity in [0, 1] at `elapsedMs` (always 0 in reduced motion). */
	snapImpactAt(elapsedMs: number): number {
		if (this.reducedMotion) return 0;
		return snapImpactAt(elapsedMs);
	}

	/** Normalized outward wave progress [0, 1] during the snap impact window (undefined outside or in reduced motion). */
	snapPulseProgressAt(elapsedMs: number): number | undefined {
		if (this.reducedMotion) return undefined;
		return snapPulseProgressAt(elapsedMs);
	}

	/** Render the frame for `elapsedMs` fitted into `maxWidth` x `maxRows`, or empty if too small. */
	render(elapsedMs: number, maxWidth: number, maxRows: number): RenderedBrailleFrame {
		const tier = selectSizeTier(maxWidth, maxRows);
		if (!tier) {
			return { lines: [], width: 0, frameIndex: HERO_FRAME_INDEX };
		}
		const idx = this.frameIndexAt(elapsedMs);
		const frame = voltBoltFrameBank.getFrame(tier, idx);
		const lines = renderBrailleFrame(frame, createBoltStyleResolver());
		return { lines, width: frame.width, frameIndex: idx };
	}

	/** Render the deterministic static hero frame (bolt joined) for a specific tier. */
	renderStatic(tier: SizeTier = "medium"): RenderedBrailleFrame {
		const frame = voltBoltFrameBank.getFrame(tier, HERO_FRAME_INDEX);
		const lines = renderBrailleFrame(frame, createBoltStyleResolver());
		return { lines, width: frame.width, frameIndex: HERO_FRAME_INDEX };
	}
}

/**
 * Render a compact 6-row static Braille Volt emblem for onboarding and setup banners,
 * styled with a theme-aware violet-to-lavender gradient (plain text under NO_COLOR).
 */
export function renderCompactVoltMark(): string[] {
	if (isNoColor()) {
		return [...COMPACT_VOLT_MARK];
	}
	const mode = theme.getColorMode();
	const palette = getBoltPalette(isLightTheme());
	return COMPACT_VOLT_MARK.map((line, index) => {
		const t = index / Math.max(1, COMPACT_VOLT_MARK.length - 1);
		const rgb = blendRgb(palette.boltDarkHi, palette.boltLightHi, t);
		return `${rgbToAnsiFg(rgb, mode)}${line}${RESET_FG}`;
	});
}
