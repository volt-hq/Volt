import { theme } from "../../../../core/theme/runtime.ts";
import { hexToRgb } from "../../../../core/theme/tokens.ts";
import {
	blendRgb,
	clamp,
	isLightTheme,
	isNoColor,
	RESET_FG,
	RESET_STYLE,
	resolveThemeRgb,
	rgbToAnsiFg,
} from "./braille-canvas.ts";

export interface SnapPulseOptions {
	/**
	 * Normalized outward wave progress in [0, 1] across the snap impact window.
	 * When supplied, the electric highlight travels outward from the center toward both ends.
	 * When omitted, the pulse expands radially from the center according to `impact`.
	 */
	readonly progress?: number;
	/** Render calm static text without pulse animation. */
	readonly reducedMotion?: boolean;
	/** Override NO_COLOR detection (defaults to process.env.NO_COLOR). */
	readonly noColor?: boolean;
}

/**
 * Render status text with a center-outward electric pulse synced to a snap impact.
 *
 * When `impact` is 0 (halves apart or holding) or `reducedMotion` is enabled, the text stays
 * calm in the theme's muted color. During the impact window, an electric violet-to-white pulse
 * radiates outward from the center of the label. Under NO_COLOR, falls back to dim / normal / bold.
 */
export function snapPulseText(text: string, impact: number, options: SnapPulseOptions = {}): string {
	if (text.length === 0) return "";

	const noColor = options.noColor ?? isNoColor();
	const reducedMotion = options.reducedMotion ?? false;
	const clampedImpact = clamp(impact, 0, 1);

	if (reducedMotion || clampedImpact <= 0.001) {
		if (noColor) {
			return reducedMotion ? text : `\x1b[2m${text}${RESET_STYLE}`;
		}
		return theme.fg("muted", text);
	}

	const chars = Array.from(text);
	const center = (chars.length - 1) / 2;
	const halfSpan = Math.max(1, chars.length / 2);
	const hasProgress = options.progress !== undefined;
	const progress = hasProgress ? clamp(options.progress!, 0, 1) : 0;

	const intensityAt = (index: number): number => {
		const normDist = Math.abs(index - center) / halfSpan;
		if (hasProgress) {
			const front = progress * 1.4;
			const delta = normDist - front;
			let wave: number;
			if (delta > 0) {
				wave = delta < 0.28 ? 0.5 * (1 + Math.cos((Math.PI * delta) / 0.28)) : 0;
			} else {
				const behind = -delta;
				wave = behind < 1.25 ? 0.5 * (1 + Math.cos((Math.PI * behind) / 1.25)) : 0;
			}
			return clamp(wave * clampedImpact, 0, 1);
		}
		const reach = clampedImpact * 1.35;
		const radial = normDist <= reach ? Math.cos((normDist / Math.max(0.01, reach)) * (Math.PI / 2)) : 0;
		return clamp(clampedImpact * (0.25 + 0.75 * radial), 0, 1);
	};

	if (noColor) {
		let out = "";
		let activeBand = -1;
		for (let i = 0; i < chars.length; i++) {
			const intensity = intensityAt(i);
			const band = intensity > 0.65 ? 2 : intensity > 0.2 ? 1 : 0;
			if (band !== activeBand) {
				if (activeBand !== -1) out += RESET_STYLE;
				if (band === 2) out += "\x1b[1m";
				else if (band === 0) out += "\x1b[2m";
				activeBand = band;
			}
			out += chars[i]!;
		}
		return activeBand !== -1 && activeBand !== 1 ? out + RESET_STYLE : out;
	}

	const mode = theme.getColorMode();
	const light = isLightTheme();
	const muted = resolveThemeRgb("muted", "#808080");
	const accent = resolveThemeRgb("accent", light ? "#7c3aed" : "#bf5af2");
	const violet = light ? blendRgb(accent, hexToRgb("#6d4dc4"), 0.5) : blendRgb(accent, hexToRgb("#9d7cff"), 0.45);
	const peak = light ? hexToRgb("#3b0764") : hexToRgb("#f7f2ff");

	let out = "";
	let activeAnsi = "";
	for (let i = 0; i < chars.length; i++) {
		const intensity = intensityAt(i);
		const rgb =
			intensity <= 0.55
				? blendRgb(muted, violet, intensity / 0.55)
				: blendRgb(violet, peak, (intensity - 0.55) / 0.45);
		const ansi = rgbToAnsiFg(rgb, mode);
		if (ansi !== activeAnsi) {
			out += ansi;
			activeAnsi = ansi;
		}
		out += chars[i]!;
	}
	return activeAnsi ? out + RESET_FG : out;
}
