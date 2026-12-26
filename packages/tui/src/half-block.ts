/**
 * Truecolor Unicode half-block (`▀`/`▄`) image renderer.
 *
 * Each terminal cell renders two vertically stacked pixels via 24-bit foreground
 * and background ANSI colors, allowing inline image previews in truecolor
 * terminals without native graphics protocols (Alacritty, Apple Terminal, tmux,
 * screen, Zellij, JetBrains, and SSH sessions).
 */

import { decodePngRaster, resizeRgbaRaster } from "./sixel.ts";

export interface HalfBlockOptions {
	readonly maxWidthCells: number;
	readonly maxHeightCells?: number;
	readonly cellDimensions: { readonly widthPx: number; readonly heightPx: number };
	readonly background?: readonly [number, number, number];
}

export interface HalfBlockResult {
	readonly lines: string[];
	readonly columns: number;
	readonly rows: number;
}

const ALPHA_THRESHOLD = 128;

function samplePixel(
	data: Uint8Array,
	offset: number,
	background: readonly [number, number, number] | undefined,
): readonly [number, number, number] | null {
	const a = data[offset + 3] ?? 255;
	const r = data[offset] ?? 0;
	const g = data[offset + 1] ?? 0;
	const b = data[offset + 2] ?? 0;
	if (background) {
		if (a === 0) return null;
		if (a < 255) {
			const inv = 255 - a;
			return [
				Math.round((r * a + background[0] * inv) / 255),
				Math.round((g * a + background[1] * inv) / 255),
				Math.round((b * a + background[2] * inv) / 255),
			];
		}
		return [r, g, b];
	}
	return a < ALPHA_THRESHOLD ? null : [r, g, b];
}

function rgbKey(rgb: readonly [number, number, number] | null): number {
	return rgb === null ? -1 : (rgb[0] << 16) | (rgb[1] << 8) | rgb[2];
}

export function renderHalfBlock(base64Data: string, options: HalfBlockOptions): HalfBlockResult | null {
	try {
		const source = decodePngRaster(base64Data);
		if (!source) return null;

		const maxCols = Math.max(1, Math.floor(options.maxWidthCells));
		const maxRows =
			options.maxHeightCells === undefined ? undefined : Math.max(1, Math.floor(options.maxHeightCells));
		const cellW = Math.max(1, options.cellDimensions.widthPx);
		const cellH = Math.max(1, options.cellDimensions.heightPx);
		// Each half-block pixel has physical aspect (cellW) x (cellH / 2).
		const pixelAspect = cellW / (cellH / 2);

		// Compute target columns & pixel-rows preserving display aspect without upscaling beyond source pixels.
		const nativeCols = Math.min(maxCols, source.width);
		const nativePixelRows = Math.min(
			source.height,
			Math.max(1, Math.round((nativeCols * source.height * pixelAspect) / source.width)),
		);
		let cols = nativeCols;
		let pixelRows = nativePixelRows;
		if (maxRows !== undefined && pixelRows > maxRows * 2) {
			pixelRows = maxRows * 2;
			cols = Math.max(1, Math.min(maxCols, Math.round((pixelRows * source.width) / (source.height * pixelAspect))));
		}
		cols = Math.max(1, Math.min(maxCols, cols));
		pixelRows = Math.max(1, maxRows === undefined ? pixelRows : Math.min(maxRows * 2, pixelRows));

		const raster = resizeRgbaRaster(source, cols, pixelRows);
		const rows = Math.ceil(raster.height / 2);
		const lines: string[] = [];

		for (let row = 0; row < rows; row++) {
			const topY = row * 2;
			const botY = topY + 1;
			let line = "";
			let curFg = -2;
			let curBg = -2;

			for (let x = 0; x < raster.width; x++) {
				const top = samplePixel(raster.data, (topY * raster.width + x) * 4, options.background);
				const bot =
					botY < raster.height
						? samplePixel(raster.data, (botY * raster.width + x) * 4, options.background)
						: null;
				const topKey = rgbKey(top);
				const botKey = rgbKey(bot);

				let ch: string;
				let fg: readonly [number, number, number] | null;
				let bg: readonly [number, number, number] | null;
				if (topKey === -1 && botKey === -1) {
					ch = " ";
					fg = null;
					bg = null;
				} else if (topKey === botKey) {
					ch = " ";
					fg = null;
					bg = top;
				} else if (topKey === -1) {
					ch = "▄";
					fg = bot;
					bg = null;
				} else {
					ch = "▀";
					fg = top;
					bg = bot;
				}

				const nextFg = rgbKey(fg);
				const nextBg = rgbKey(bg);
				if (fg !== null && nextFg !== curFg) {
					line += `\x1b[38;2;${fg[0]};${fg[1]};${fg[2]}m`;
					curFg = nextFg;
				} else if (fg === null && curFg !== -1 && ch !== " ") {
					line += "\x1b[39m";
					curFg = -1;
				}
				if (bg !== null && nextBg !== curBg) {
					line += `\x1b[48;2;${bg[0]};${bg[1]};${bg[2]}m`;
					curBg = nextBg;
				} else if (bg === null && curBg !== -1) {
					line += "\x1b[49m";
					curBg = -1;
				}
				line += ch;
			}
			line += "\x1b[0m";
			lines.push(line);
		}

		return { lines, columns: raster.width, rows };
	} catch {
		return null;
	}
}
