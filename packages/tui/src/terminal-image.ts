import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { clearImageCompositeCache } from "./line-compositor.ts";
import {
	clampSixelTargetSize,
	decodePngRaster,
	encodePreparedSixelRange,
	type IndexedSixelRaster,
	prepareSixelRaster,
	resizeRgbaRaster,
	SIXEL_LIMITS,
} from "./sixel.ts";
import { terminalEnv, terminalLocal } from "./terminal-context.ts";

export type ImageProtocol = "kitty" | "iterm2" | "sixel" | null;

export interface TerminalCapabilities {
	images: ImageProtocol;
	trueColor: boolean;
	hyperlinks: boolean;
}

export interface CellDimensions {
	widthPx: number;
	heightPx: number;
}

export interface ImageDimensions {
	widthPx: number;
	heightPx: number;
}

export type SixelQuality = "balanced" | "high";

export interface ImageRenderOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	preserveAspectRatio?: boolean;
	/** Kitty image ID. If provided, reuses/replaces existing image with this ID. */
	imageId?: number;
	/** Whether Kitty should apply its default cursor movement after placement. */
	moveCursor?: boolean;
	/** Sixel encoding preset: `"balanced"` (default) favors compact RLE-friendly inline frames; `"high"` uses full 2 MP Floyd-Steinberg output. */
	sixelQuality?: SixelQuality;
}

const SIXEL_BALANCED_MAX_TARGET_PIXELS = 550_000;
const SIXEL_BALANCED_MAX_COLORS = 128;

const images = terminalLocal(() => ({
	cachedCapabilities: null as TerminalCapabilities | null,
	sixelSupportedByDA1: false,
	terminalBackground: undefined as readonly [number, number, number] | undefined,
	imageRenderGeneration: 0,
	cellDimensions: { widthPx: 9, heightPx: 18 },
	sixelImageMetadata: new Map<number, RegisteredSixelImage>(),
	registeredSixelBytes: 0,
	cachedSixelCropBytes: 0,
	cachedSixelCropCount: 0,
	kittyImageMetadata: new Map<number, RegisteredKittyImageMetadata>(),
	kittyTransmissionGeneration: 0,
}));

export function getImageRenderGeneration(): number {
	return images().imageRenderGeneration;
}

export function isSixelSupportedByDA1(): boolean {
	return images().sixelSupportedByDA1;
}

export function getTerminalBackgroundColor(): readonly [number, number, number] | undefined {
	return images().terminalBackground;
}

export function setTerminalBackgroundColor(rgb: readonly [number, number, number] | undefined): void {
	const current = images().terminalBackground;
	if (
		current === rgb ||
		(current !== undefined &&
			rgb !== undefined &&
			current[0] === rgb[0] &&
			current[1] === rgb[1] &&
			current[2] === rgb[2])
	) {
		return;
	}
	images().terminalBackground = rgb ? [rgb[0], rgb[1], rgb[2]] : undefined;
	images().imageRenderGeneration++;
}

export function getCellDimensions(): CellDimensions {
	return images().cellDimensions;
}

export function setCellDimensions(dims: CellDimensions): void {
	if (images().cellDimensions.widthPx === dims.widthPx && images().cellDimensions.heightPx === dims.heightPx) return;
	images().cellDimensions = dims;
	images().imageRenderGeneration++;
}

/**
 * Checks whether the attached tmux client forwards OSC 8 hyperlinks to the
 * outer terminal. tmux only re-emits them when its `client_termfeatures` lists
 * `hyperlinks`, and strips them otherwise. On any error fallbacks `false`.
 */
function probeTmuxHyperlinks(): boolean {
	try {
		const termfeatures = execSync("tmux display-message -p '#{client_termfeatures}'", {
			encoding: "utf8",
			timeout: 250,
			stdio: ["ignore", "pipe", "ignore"],
			// Without it cmd.exe would start a `tmux` of the current folder before the one on PATH.
			...(process.platform === "win32" && { env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" } }),
		});
		return termfeatures
			.split(",")
			.map((feature) => feature.trim())
			.includes("hyperlinks");
	} catch {
		return false;
	}
}

export function detectCapabilities(tmuxForwardsHyperlink: () => boolean = probeTmuxHyperlinks): TerminalCapabilities {
	const termProgram = terminalEnv()["TERM_PROGRAM"]?.toLowerCase() || "";
	const terminalEmulator = terminalEnv()["TERMINAL_EMULATOR"]?.toLowerCase() || "";
	const term = terminalEnv()["TERM"]?.toLowerCase() || "";
	const colorTerm = terminalEnv()["COLORTERM"]?.toLowerCase() || "";
	const hasTrueColorHint = colorTerm === "truecolor" || colorTerm === "24bit";
	const isWindowsConsole = process.platform === "win32";

	// Emit OSC 8 hyperlinks only when tmux confirms it forwards.
	// Image protocols are unreliable under tmux, so leave `images: null`.
	if (terminalEnv()["TMUX"] || term.startsWith("tmux")) {
		return { images: null, trueColor: hasTrueColorHint, hyperlinks: tmuxForwardsHyperlink() };
	}

	// screen does not forward OSC 8 hyperlinks, so keep them off there.
	if (term.startsWith("screen")) {
		return { images: null, trueColor: hasTrueColorHint, hyperlinks: false };
	}

	if (terminalEnv()["KITTY_WINDOW_ID"] || termProgram === "kitty") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (termProgram === "ghostty" || term.includes("ghostty") || terminalEnv()["GHOSTTY_RESOURCES_DIR"]) {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (terminalEnv()["WEZTERM_PANE"] || termProgram === "wezterm") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	// Warp supports the Kitty graphics protocol and OSC 8 hyperlinks.
	if (
		termProgram === "warpterminal" ||
		terminalEnv()["WARP_SESSION_ID"] ||
		terminalEnv()["WARP_TERMINAL_SESSION_UUID"]
	) {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (terminalEnv()["ITERM_SESSION_ID"] || termProgram === "iterm.app") {
		return { images: "iterm2", trueColor: true, hyperlinks: true };
	}

	if (terminalEnv()["WT_SESSION"]) {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	if (termProgram === "vscode") {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	if (termProgram === "alacritty") {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	if (terminalEmulator === "jetbrains-jediterm") {
		return { images: null, trueColor: true, hyperlinks: false };
	}

	// Windows Terminal does not always set WT_SESSION, for example when it hosts
	// a cmd.exe launched directly from Win+R. Modern Windows consoles support
	// truecolor; keep hyperlinks off unless we positively detected support above.
	if (isWindowsConsole) {
		return { images: null, trueColor: true, hyperlinks: false };
	}

	// Unknown terminal: be conservative. OSC 8 is rendered invisibly as "just
	// text" on terminals that swallow it, which means the URL disappears from
	// the rendered output. Default to the legacy `text (url)` behavior unless we
	// have positively identified a hyperlink-capable terminal above.
	return { images: null, trueColor: hasTrueColorHint, hyperlinks: false };
}

export function getCapabilities(): TerminalCapabilities {
	const state = images();
	state.cachedCapabilities ??= detectCapabilities();
	return state.cachedCapabilities;
}

export function resetCapabilitiesCache(): void {
	if (images().cachedCapabilities?.images === "sixel") clearSixelImages();
	images().cachedCapabilities = null;
	images().sixelSupportedByDA1 = false;
	images().imageRenderGeneration++;
}

/** Override the cached capabilities. Useful in tests to exercise both code paths. */
export function setCapabilities(caps: TerminalCapabilities): void {
	const { cachedCapabilities } = images();
	if (images().cachedCapabilities?.images === "sixel" && caps.images !== "sixel") clearSixelImages();
	if (
		cachedCapabilities?.images === caps.images &&
		cachedCapabilities.trueColor === caps.trueColor &&
		cachedCapabilities.hyperlinks === caps.hyperlinks
	) {
		return;
	}
	images().cachedCapabilities = caps;
	images().imageRenderGeneration++;
}

/** Enable negotiated Sixel support when a non-multiplexed terminal reports DA1 attribute 4. */
export function applyDeviceAttributes(attributes: readonly number[], env: NodeJS.ProcessEnv = terminalEnv()): boolean {
	const term = env["TERM"]?.toLowerCase() ?? "";
	if (
		env["TMUX"] ||
		env["STY"] ||
		env["ZELLIJ"] ||
		term.startsWith("tmux") ||
		term.startsWith("screen") ||
		!attributes.includes(4)
	) {
		return false;
	}

	images().sixelSupportedByDA1 = true;
	const capabilities = getCapabilities();
	if (capabilities.images !== null) return false;
	setCapabilities({ ...capabilities, images: "sixel" });
	return true;
}

const KITTY_PREFIX = "\x1b_G";
const ITERM2_PREFIX = "\x1b]1337;File=";
const SIXEL_PREFIX = "\x1bP0;1;0q";

export function isImageLine(line: string): boolean {
	// Fast path: sequence at line start (single-row images)
	if (line.startsWith(KITTY_PREFIX) || line.startsWith(ITERM2_PREFIX) || line.startsWith(SIXEL_PREFIX)) {
		return true;
	}
	// Check the leading prefix before scanning multi-kilobyte/megabyte image payloads.
	if (line.length > 512) {
		const head = line.slice(0, 512);
		if (head.includes(KITTY_PREFIX) || head.includes(ITERM2_PREFIX) || head.includes(SIXEL_PREFIX)) {
			return true;
		}
	}
	// Slow path: sequence elsewhere (multi-row images and Sixel cursor saves have prefixes)
	return line.includes(KITTY_PREFIX) || line.includes(ITERM2_PREFIX) || line.includes(SIXEL_PREFIX);
}

/**
 * Generate a random image ID for Kitty graphics protocol.
 * Uses random IDs to avoid collisions between different module instances
 * (e.g., main app vs extensions).
 */
export function allocateImageId(): number {
	// Use random ID in range [1, 0xffffffff] to avoid collisions
	return Math.floor(Math.random() * 0xfffffffe) + 1;
}

export function encodeKitty(
	base64Data: string,
	options: {
		columns?: number;
		rows?: number;
		imageId?: number;
		/** Whether Kitty should apply its default cursor movement after placement. Default: true. */
		moveCursor?: boolean;
	} = {},
): string {
	const CHUNK_SIZE = 4096;

	const params: string[] = ["a=T", "f=100", "q=2"];

	if (options.moveCursor === false) params.push("C=1");
	if (options.columns) params.push(`c=${options.columns}`);
	if (options.rows) params.push(`r=${options.rows}`);
	if (options.imageId) params.push(`i=${options.imageId}`);

	if (base64Data.length <= CHUNK_SIZE) {
		return `\x1b_G${params.join(",")};${base64Data}\x1b\\`;
	}

	const chunks: string[] = [];
	let offset = 0;
	let isFirst = true;

	while (offset < base64Data.length) {
		const chunk = base64Data.slice(offset, offset + CHUNK_SIZE);
		const isLast = offset + CHUNK_SIZE >= base64Data.length;

		if (isFirst) {
			chunks.push(`\x1b_G${params.join(",")},m=1;${chunk}\x1b\\`);
			isFirst = false;
		} else if (isLast) {
			chunks.push(`\x1b_Gm=0;${chunk}\x1b\\`);
		} else {
			chunks.push(`\x1b_Gm=1;${chunk}\x1b\\`);
		}

		offset += CHUNK_SIZE;
	}

	return chunks.join("");
}

/**
 * Delete a Kitty graphics image by ID.
 * Uses uppercase 'I' to also free the image data.
 */
export function deleteKittyImage(imageId: number): string {
	return `\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`;
}

/**
 * Delete all visible Kitty graphics images.
 * Uses uppercase 'A' to also free the image data.
 */
export function deleteAllKittyImages(): string {
	return "\x1b_Ga=d,d=A,q=2\x1b\\";
}

/** Delete all visible Kitty placements while retaining their uploaded image data. */
export function deleteAllKittyPlacements(): string {
	return "\x1b_Ga=d,d=a,q=2\x1b\\";
}

export function encodeITerm2(
	base64Data: string,
	options: {
		width?: number | string;
		height?: number | string;
		name?: string;
		preserveAspectRatio?: boolean;
		inline?: boolean;
	} = {},
): string {
	const params: string[] = [
		`inline=${options.inline !== false ? 1 : 0}`,
		`size=${Buffer.byteLength(base64Data, "base64")}`,
	];

	if (options.width !== undefined) params.push(`width=${options.width}`);
	if (options.height !== undefined) params.push(`height=${options.height}`);
	if (options.name) {
		const nameBase64 = Buffer.from(options.name).toString("base64");
		params.push(`name=${nameBase64}`);
	}
	if (options.preserveAspectRatio === false) {
		params.push("preserveAspectRatio=0");
	}

	return `\x1b]1337;File=${params.join(";")}:${base64Data}\x07`;
}

export type KittyFitAxis = "native" | "width" | "height";

export interface ImageCellSize {
	columns: number;
	rows: number;
}

export interface KittyImageMetadata extends ImageCellSize {
	imageId: number;
	widthPx: number;
	heightPx: number;
	fitAxis?: KittyFitAxis;
	displayHeightPx?: number;
	cellHeightPx?: number;
}

export interface SixelImageMetadata extends ImageCellSize {
	imageId: number;
	sourceY: number;
	sourceHeight: number;
}

export type TerminalImageMetadata = KittyImageMetadata | SixelImageMetadata;

interface RegisteredSixelImage {
	prepared: IndexedSixelRaster;
	cellHeightPx: number;
	preparedBytes: number;
	cropStreams: Map<string, string>;
}

const MAX_REGISTERED_SIXEL_IMAGES = 64;
const MAX_REGISTERED_SIXEL_BYTES = 64 * 1024 * 1024;
const MAX_CACHED_SIXEL_CROPS = 128;
const MAX_CACHED_SIXEL_CROP_BYTES = 8 * 1024 * 1024;

function removeRegisteredSixelImage(imageId: number): void {
	const existing = images().sixelImageMetadata.get(imageId);
	if (!existing) return;
	images().registeredSixelBytes -= existing.preparedBytes;
	for (const stream of existing.cropStreams.values()) {
		images().cachedSixelCropBytes -= Buffer.byteLength(stream);
		images().cachedSixelCropCount--;
	}
	images().sixelImageMetadata.delete(imageId);
}

export function releaseSixelImage(imageId: number): void {
	removeRegisteredSixelImage(imageId);
}

export function clearSixelImages(): void {
	images().sixelImageMetadata.clear();
	images().registeredSixelBytes = 0;
	images().cachedSixelCropBytes = 0;
	images().cachedSixelCropCount = 0;
	images().imageRenderGeneration++;
	clearImageCompositeCache();
}

export function getSixelRegistryStats(): {
	images: number;
	preparedBytes: number;
	cropStreams: number;
	cropStreamBytes: number;
} {
	return {
		images: images().sixelImageMetadata.size,
		preparedBytes: images().registeredSixelBytes,
		cropStreams: images().cachedSixelCropCount,
		cropStreamBytes: images().cachedSixelCropBytes,
	};
}

function registerSixelImage(imageId: number, prepared: IndexedSixelRaster, cellHeightPx: number): void {
	removeRegisteredSixelImage(imageId);
	const preparedBytes = prepared.indexes.byteLength + prepared.colors.length * 3;
	images().sixelImageMetadata.set(imageId, { prepared, cellHeightPx, preparedBytes, cropStreams: new Map() });
	images().registeredSixelBytes += preparedBytes;
	while (
		images().sixelImageMetadata.size > MAX_REGISTERED_SIXEL_IMAGES ||
		images().registeredSixelBytes > MAX_REGISTERED_SIXEL_BYTES
	) {
		const oldestImageId = images().sixelImageMetadata.keys().next().value;
		if (oldestImageId === undefined) break;
		removeRegisteredSixelImage(oldestImageId);
	}
}

function cacheSixelCrop(imageId: number, key: string, stream: string): void {
	const registered = images().sixelImageMetadata.get(imageId);
	if (!registered || Buffer.byteLength(stream) > MAX_CACHED_SIXEL_CROP_BYTES) return;
	registered.cropStreams.set(key, stream);
	images().cachedSixelCropCount++;
	images().cachedSixelCropBytes += Buffer.byteLength(stream);
	while (
		images().cachedSixelCropCount > MAX_CACHED_SIXEL_CROPS ||
		images().cachedSixelCropBytes > MAX_CACHED_SIXEL_CROP_BYTES
	) {
		let removed = false;
		for (const entry of images().sixelImageMetadata.values()) {
			const oldestKey = entry.cropStreams.keys().next().value;
			if (oldestKey === undefined) continue;
			const oldestStream = entry.cropStreams.get(oldestKey);
			entry.cropStreams.delete(oldestKey);
			if (oldestStream !== undefined) images().cachedSixelCropBytes -= Buffer.byteLength(oldestStream);
			images().cachedSixelCropCount--;
			removed = true;
			break;
		}
		if (!removed) break;
	}
}

function sixelMarker(metadata: SixelImageMetadata): string {
	return `\x1b_pi:s=${metadata.imageId},c=${metadata.columns},r=${metadata.rows},y=${metadata.sourceY},h=${metadata.sourceHeight}\x07`;
}

export function getSixelImageMetadata(line: string): SixelImageMetadata | undefined {
	const markerStart = line.indexOf("\x1b_pi:s=");
	if (markerStart === -1) return undefined;
	const markerEnd = line.indexOf("\x07", markerStart + 7);
	if (markerEnd === -1) return undefined;
	const match = /^\x1b_pi:s=(\d+),c=(\d+),r=(\d+),y=(\d+),h=(\d+)\x07$/.exec(line.slice(markerStart, markerEnd + 1));
	if (!match) return undefined;
	const values = match.slice(1).map((value) => Number.parseInt(value ?? "", 10));
	if (values.some((value) => !Number.isInteger(value) || value < 0)) return undefined;
	const [imageId, columns, rows, sourceY, sourceHeight] = values;
	if (!imageId || !columns || !rows || sourceY === undefined || !sourceHeight) return undefined;
	return { imageId, columns, rows, sourceY, sourceHeight };
}

interface RegisteredKittyImageMetadata extends KittyImageMetadata {
	transmissionGeneration: number;
}

export interface KittyImagePlacement {
	imageId: number;
	transmissionGeneration: number;
	transmissionBytes: number;
	estimatedDecodedBytes: number;
	sequence: string;
	replacementLine: string;
}

export function registerKittyImageMetadata(metadata: KittyImageMetadata): void {
	images().kittyTransmissionGeneration += 1;
	images().kittyImageMetadata.delete(metadata.imageId);
	images().kittyImageMetadata.set(metadata.imageId, {
		...metadata,
		transmissionGeneration: images().kittyTransmissionGeneration,
	});
	if (images().kittyImageMetadata.size > 1000) {
		const oldestImageId = images().kittyImageMetadata.keys().next().value;
		if (oldestImageId !== undefined) images().kittyImageMetadata.delete(oldestImageId);
	}
}

function getRegisteredKittyImageMetadata(line: string): RegisteredKittyImageMetadata | undefined {
	const start = line.indexOf(KITTY_PREFIX);
	if (start === -1) return undefined;
	const semi = line.indexOf(";", start + KITTY_PREFIX.length);
	if (semi === -1) return undefined;
	const controls = line.slice(start + KITTY_PREFIX.length, semi);
	const imageId = /(?:^|,)i=(\d+)(?:,|$)/.exec(controls)?.[1];
	return imageId === undefined ? undefined : images().kittyImageMetadata.get(Number.parseInt(imageId, 10));
}

export function getKittyImageMetadata(line: string): KittyImageMetadata | undefined {
	const metadata = getRegisteredKittyImageMetadata(line);
	if (!metadata) return undefined;
	return {
		imageId: metadata.imageId,
		columns: metadata.columns,
		rows: metadata.rows,
		widthPx: metadata.widthPx,
		heightPx: metadata.heightPx,
		...(metadata.fitAxis === undefined ? {} : { fitAxis: metadata.fitAxis }),
		...(metadata.displayHeightPx === undefined ? {} : { displayHeightPx: metadata.displayHeightPx }),
		...(metadata.cellHeightPx === undefined ? {} : { cellHeightPx: metadata.cellHeightPx }),
	};
}

const KITTY_PLACEMENT_CONTROL_KEYS = new Set([
	"i",
	"p",
	"x",
	"y",
	"w",
	"h",
	"X",
	"Y",
	"c",
	"r",
	"C",
	"U",
	"z",
	"P",
	"Q",
	"H",
	"V",
]);

/** Build a placement-only command for an image line emitted by {@link renderImage}. */
export function getKittyImagePlacement(line: string): KittyImagePlacement | undefined {
	const start = line.indexOf(KITTY_PREFIX);
	if (start === -1) return undefined;
	const semi = line.indexOf(";", start + KITTY_PREFIX.length);
	const metadata = getRegisteredKittyImageMetadata(line);
	if (semi === -1 || !metadata) return undefined;

	const initialControls = line.slice(start + KITTY_PREFIX.length, semi);
	let commandStart = start;
	let commandControls = initialControls;
	let transmissionEnd: number;
	while (true) {
		const terminator = line.indexOf("\x1b\\", commandStart + KITTY_PREFIX.length);
		if (terminator === -1) return undefined;
		transmissionEnd = terminator + 2;
		if (!/(?:^|,)m=1(?:,|$)/.test(commandControls)) break;
		commandStart = transmissionEnd;
		if (!line.startsWith(KITTY_PREFIX, commandStart)) return undefined;
		const controlsEnd = line.indexOf(";", commandStart + KITTY_PREFIX.length);
		if (controlsEnd === -1) return undefined;
		commandControls = line.slice(commandStart + KITTY_PREFIX.length, controlsEnd);
	}

	const controls = initialControls
		.split(",")
		.filter((control) => KITTY_PLACEMENT_CONTROL_KEYS.has(control.split("=", 1)[0] ?? ""));
	const sequence = `\x1b_Ga=p,q=2,${controls.join(",")}\x1b\\`;
	return {
		imageId: metadata.imageId,
		transmissionGeneration: metadata.transmissionGeneration,
		transmissionBytes: transmissionEnd - start,
		estimatedDecodedBytes: metadata.widthPx * metadata.heightPx * 4,
		sequence,
		replacementLine: `${line.slice(0, start)}${sequence}${line.slice(transmissionEnd)}`,
	};
}

export function cropKittyImageLine(line: string, hiddenRows: number, visibleRows: number): string {
	const metadata = getKittyImageMetadata(line);
	const start = line.indexOf(KITTY_PREFIX);
	const semi = start === -1 ? -1 : line.indexOf(";", start + KITTY_PREFIX.length);
	if (!metadata || start === -1 || semi === -1 || hiddenRows < 0 || hiddenRows >= metadata.rows || visibleRows <= 0) {
		return line;
	}
	const croppedRows = Math.min(visibleRows, metadata.rows - hiddenRows);
	if (hiddenRows === 0 && croppedRows === metadata.rows) return line;
	let sourceY: number;
	let sourceHeight: number;
	if (metadata.displayHeightPx && metadata.displayHeightPx > 0 && metadata.cellHeightPx && metadata.cellHeightPx > 0) {
		const dispStart = hiddenRows * metadata.cellHeightPx;
		const dispEnd = Math.min(metadata.displayHeightPx, (hiddenRows + croppedRows) * metadata.cellHeightPx);
		sourceY = Math.min(metadata.heightPx - 1, Math.floor((metadata.heightPx * dispStart) / metadata.displayHeightPx));
		const sourceEnd = Math.min(
			metadata.heightPx,
			Math.ceil((metadata.heightPx * dispEnd) / metadata.displayHeightPx),
		);
		sourceHeight = Math.max(1, sourceEnd - sourceY);
	} else {
		sourceY = Math.floor((metadata.heightPx * hiddenRows) / metadata.rows);
		const sourceEnd = Math.ceil((metadata.heightPx * (hiddenRows + croppedRows)) / metadata.rows);
		sourceHeight = Math.max(1, Math.min(metadata.heightPx, sourceEnd) - sourceY);
	}
	const imageControls = line.slice(start + KITTY_PREFIX.length, semi);
	const controls = imageControls.split(",").filter((control) => !/^[yhr]=/.test(control));
	controls.push(`y=${sourceY}`, `h=${sourceHeight}`);
	if (metadata.fitAxis === undefined || metadata.fitAxis === "height") {
		controls.push(`r=${croppedRows}`);
	}
	return `${line.slice(0, start)}\x1b_G${controls.join(",")};${line.slice(semi + 1)}`;
}

export function getImageMetadata(line: string): TerminalImageMetadata | undefined {
	return getKittyImageMetadata(line) ?? getSixelImageMetadata(line);
}

function removeSixelImage(line: string, markerIndex: number): string {
	const sequenceEnd = line.indexOf("\x1b8", markerIndex);
	return sequenceEnd === -1 ? line.slice(0, markerIndex) : line.slice(0, markerIndex) + line.slice(sequenceEnd + 2);
}

export function cropSixelImageLine(line: string, hiddenRows: number, visibleRows: number): string {
	const metadata = getSixelImageMetadata(line);
	const markerIndex = line.indexOf("\x1b_pi:s=");
	if (!metadata || markerIndex === -1 || hiddenRows < 0 || hiddenRows >= metadata.rows || visibleRows <= 0) {
		return line;
	}
	const croppedRows = Math.min(visibleRows, metadata.rows - hiddenRows);
	if (hiddenRows === 0 && croppedRows === metadata.rows) return line;
	const registered = images().sixelImageMetadata.get(metadata.imageId);
	if (!registered) return removeSixelImage(line, markerIndex);
	// Refresh registry recency so actively cropped transcript images are not evicted.
	images().sixelImageMetadata.delete(metadata.imageId);
	images().sixelImageMetadata.set(metadata.imageId, registered);

	const stepPx = registered.cellHeightPx;
	const maxSourceEnd = metadata.sourceY + metadata.sourceHeight;
	const sourceY = Math.min(maxSourceEnd - 1, metadata.sourceY + hiddenRows * stepPx);
	const sourceEnd = Math.min(maxSourceEnd, metadata.sourceY + (hiddenRows + croppedRows) * stepPx);
	const sourceHeight = Math.max(1, sourceEnd - sourceY);
	if (sourceY < 0 || sourceY + sourceHeight > registered.prepared.height) {
		return removeSixelImage(line, markerIndex);
	}
	const nextMetadata: SixelImageMetadata = {
		imageId: metadata.imageId,
		columns: metadata.columns,
		rows: croppedRows,
		sourceY,
		sourceHeight,
	};
	const cacheKey = `${sourceY}:${sourceHeight}:${metadata.columns}:${croppedRows}`;
	let markedStream = registered.cropStreams.get(cacheKey);
	if (markedStream) {
		registered.cropStreams.delete(cacheKey);
		registered.cropStreams.set(cacheKey, markedStream);
	} else {
		let stream: string;
		try {
			stream = encodePreparedSixelRange(registered.prepared, sourceY, sourceHeight);
		} catch {
			return removeSixelImage(line, markerIndex);
		}
		markedStream = `${sixelMarker(nextMetadata)}${stream}`;
		cacheSixelCrop(metadata.imageId, cacheKey, markedStream);
	}
	const sequenceEnd = line.indexOf("\x1b8", markerIndex);
	if (markerIndex === 0 && (sequenceEnd === -1 || sequenceEnd + 2 === line.length)) {
		return markedStream;
	}
	const suffix = sequenceEnd === -1 ? "" : line.slice(sequenceEnd + 2);
	return `${line.slice(0, markerIndex)}${markedStream}${suffix}`;
}

export function cropImageLine(line: string, hiddenRows: number, visibleRows: number): string {
	if (getKittyImageMetadata(line)) return cropKittyImageLine(line, hiddenRows, visibleRows);
	if (getSixelImageMetadata(line)) return cropSixelImageLine(line, hiddenRows, visibleRows);
	return line;
}

interface ImageLayoutMetrics extends ImageCellSize {
	fitAxis: KittyFitAxis;
	displayWidthPx: number;
	displayHeightPx: number;
}

function calculateImageLayout(
	imageDimensions: ImageDimensions,
	maxWidthCells: number,
	maxHeightCells?: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
): ImageLayoutMetrics {
	const maxWidth = Math.max(1, Math.floor(maxWidthCells));
	const maxHeight = maxHeightCells === undefined ? undefined : Math.max(1, Math.floor(maxHeightCells));
	const imageWidth = Math.max(1, imageDimensions.widthPx);
	const imageHeight = Math.max(1, imageDimensions.heightPx);
	const cellWidth = Math.max(1, cellDimensions.widthPx);
	const cellHeight = Math.max(1, cellDimensions.heightPx);

	const widthScale = (maxWidth * cellWidth) / imageWidth;
	const heightScale = maxHeight === undefined ? Number.POSITIVE_INFINITY : (maxHeight * cellHeight) / imageHeight;
	const scale = Math.min(1, widthScale, heightScale);

	const displayWidthPx = imageWidth * scale;
	const displayHeightPx = imageHeight * scale;
	const columns = Math.ceil(displayWidthPx / cellWidth);
	const rows = Math.ceil(displayHeightPx / cellHeight);

	let fitAxis: KittyFitAxis;
	if (scale >= 1) {
		fitAxis = "native";
	} else if (heightScale < widthScale) {
		fitAxis = "height";
	} else {
		fitAxis = "width";
	}

	return {
		columns: Math.max(1, Math.min(maxWidth, columns)),
		rows: Math.max(1, maxHeight === undefined ? rows : Math.min(maxHeight, rows)),
		fitAxis,
		displayWidthPx,
		displayHeightPx,
	};
}

export function calculateImageCellSize(
	imageDimensions: ImageDimensions,
	maxWidthCells: number,
	maxHeightCells?: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
): ImageCellSize {
	const { columns, rows } = calculateImageLayout(imageDimensions, maxWidthCells, maxHeightCells, cellDimensions);
	return { columns, rows };
}

export function calculateImageRows(
	imageDimensions: ImageDimensions,
	targetWidthCells: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
): number {
	return calculateImageCellSize(imageDimensions, targetWidthCells, undefined, cellDimensions).rows;
}

export function getPngDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 24) {
			return null;
		}

		if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
			return null;
		}

		const width = buffer.readUInt32BE(16);
		const height = buffer.readUInt32BE(20);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

export function getJpegDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 2) {
			return null;
		}

		if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
			return null;
		}

		let offset = 2;
		while (offset < buffer.length - 9) {
			if (buffer[offset] !== 0xff) {
				offset++;
				continue;
			}

			const marker = buffer[offset + 1];
			if (marker === undefined) return null;

			if (marker >= 0xc0 && marker <= 0xc2) {
				const height = buffer.readUInt16BE(offset + 5);
				const width = buffer.readUInt16BE(offset + 7);
				return { widthPx: width, heightPx: height };
			}

			if (offset + 3 >= buffer.length) {
				return null;
			}
			const length = buffer.readUInt16BE(offset + 2);
			if (length < 2) {
				return null;
			}
			offset += 2 + length;
		}

		return null;
	} catch {
		return null;
	}
}

export function getGifDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 10) {
			return null;
		}

		const sig = buffer.slice(0, 6).toString("ascii");
		if (sig !== "GIF87a" && sig !== "GIF89a") {
			return null;
		}

		const width = buffer.readUInt16LE(6);
		const height = buffer.readUInt16LE(8);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

export function getWebpDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 30) {
			return null;
		}

		const riff = buffer.slice(0, 4).toString("ascii");
		const webp = buffer.slice(8, 12).toString("ascii");
		if (riff !== "RIFF" || webp !== "WEBP") {
			return null;
		}

		const chunk = buffer.slice(12, 16).toString("ascii");
		if (chunk === "VP8 ") {
			if (buffer.length < 30) return null;
			const width = buffer.readUInt16LE(26) & 0x3fff;
			const height = buffer.readUInt16LE(28) & 0x3fff;
			return { widthPx: width, heightPx: height };
		} else if (chunk === "VP8L") {
			if (buffer.length < 25) return null;
			const bits = buffer.readUInt32LE(21);
			const width = (bits & 0x3fff) + 1;
			const height = ((bits >> 14) & 0x3fff) + 1;
			return { widthPx: width, heightPx: height };
		} else if (chunk === "VP8X") {
			if (buffer.length < 30) return null;
			const width = buffer.readUIntLE(24, 3) + 1;
			const height = buffer.readUIntLE(27, 3) + 1;
			return { widthPx: width, heightPx: height };
		}

		return null;
	} catch {
		return null;
	}
}

export function getImageDimensions(base64Data: string, mimeType: string): ImageDimensions | null {
	if (mimeType === "image/png") {
		return getPngDimensions(base64Data);
	}
	if (mimeType === "image/jpeg") {
		return getJpegDimensions(base64Data);
	}
	if (mimeType === "image/gif") {
		return getGifDimensions(base64Data);
	}
	if (mimeType === "image/webp") {
		return getWebpDimensions(base64Data);
	}
	return null;
}

export function renderImage(
	base64Data: string,
	imageDimensions: ImageDimensions,
	options: ImageRenderOptions = {},
): { sequence: string; columns: number; rows: number; imageId?: number } | null {
	const caps = getCapabilities();

	if (!caps.images) {
		return null;
	}

	const maxWidth = options.maxWidthCells ?? 80;
	const cellSize = getCellDimensions();
	const layout = calculateImageLayout(imageDimensions, maxWidth, options.maxHeightCells, cellSize);

	if (caps.images === "kitty") {
		if (options.imageId !== undefined) {
			registerKittyImageMetadata({
				imageId: options.imageId,
				columns: layout.columns,
				rows: layout.rows,
				widthPx: imageDimensions.widthPx,
				heightPx: imageDimensions.heightPx,
				fitAxis: layout.fitAxis,
				displayHeightPx: layout.displayHeightPx,
				cellHeightPx: cellSize.heightPx,
			});
		}
		// Pass at most one scaling axis so Kitty preserves native aspect ratio instead of stretching to a cell grid.
		const sequence = encodeKitty(base64Data, {
			...(layout.fitAxis === "width" ? { columns: layout.columns } : {}),
			...(layout.fitAxis === "height" ? { rows: layout.rows } : {}),
			...(options.imageId === undefined ? {} : { imageId: options.imageId }),
			...(options.moveCursor === undefined ? {} : { moveCursor: options.moveCursor }),
		});
		return {
			sequence,
			columns: layout.columns,
			rows: layout.rows,
			...(options.imageId === undefined ? {} : { imageId: options.imageId }),
		};
	}

	if (caps.images === "iterm2") {
		const sequence = encodeITerm2(base64Data, {
			width: layout.fitAxis === "native" ? `${Math.round(layout.displayWidthPx)}px` : layout.columns,
			height: "auto",
			preserveAspectRatio: options.preserveAspectRatio ?? true,
		});
		return { sequence, columns: layout.columns, rows: layout.rows };
	}

	if (caps.images === "sixel") {
		try {
			const source = decodePngRaster(base64Data);
			if (!source) return null;
			const sixelLayout = calculateImageLayout(
				{ widthPx: source.width, heightPx: source.height },
				maxWidth,
				options.maxHeightCells,
				cellSize,
			);
			const rawWidthPx = Math.max(
				1,
				Math.min(sixelLayout.columns * cellSize.widthPx, Math.round(sixelLayout.displayWidthPx)),
			);
			const rawHeightPx = Math.max(
				1,
				Math.min(sixelLayout.rows * cellSize.heightPx, Math.round(sixelLayout.displayHeightPx)),
			);
			const highQuality = options.sixelQuality === "high";
			const { width: widthPx, height: heightPx } = clampSixelTargetSize(
				rawWidthPx,
				rawHeightPx,
				highQuality ? SIXEL_LIMITS.maxTargetPixels : SIXEL_BALANCED_MAX_TARGET_PIXELS,
			);
			const raster = resizeRgbaRaster(source, widthPx, heightPx);
			const background = getTerminalBackgroundColor();
			const prepared = prepareSixelRaster(raster, {
				...(background === undefined ? {} : { background }),
				maxColors: highQuality ? 256 : SIXEL_BALANCED_MAX_COLORS,
				dither: highQuality ? "floyd-steinberg" : "none",
			});
			const sequence = encodePreparedSixelRange(prepared);
			const imageId = options.imageId ?? allocateImageId();
			const metadata: SixelImageMetadata = {
				imageId,
				columns: Math.max(1, Math.ceil(widthPx / cellSize.widthPx)),
				rows: Math.max(1, Math.ceil(heightPx / cellSize.heightPx)),
				sourceY: 0,
				sourceHeight: heightPx,
			};
			registerSixelImage(imageId, prepared, cellSize.heightPx);
			return {
				sequence: `${sixelMarker(metadata)}${sequence}`,
				columns: metadata.columns,
				rows: metadata.rows,
				imageId,
			};
		} catch {
			return null;
		}
	}

	return null;
}

/**
 * Wrap text in an OSC 8 hyperlink sequence.
 * The text is rendered as a clickable hyperlink in terminals that support OSC 8
 * (Ghostty, Kitty, WezTerm, iTerm2, VSCode, and others).
 * In terminals that do not support OSC 8, the escape sequences are ignored
 * and only the plain text is displayed.
 *
 * @param text - The visible text to display
 * @param url - The URL to link to
 */
export function hyperlink(text: string, url: string): string {
	return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

/** Shorten home-prefixed absolute paths to ~/... for compact display. */
function shortenImagePath(filename: string): string {
	const home = homedir();
	if (home && (filename === home || filename.startsWith(`${home}/`) || filename.startsWith(`${home}\\`))) {
		return `~${filename.slice(home.length)}`;
	}
	return filename;
}

/**
 * Text fallback when the terminal cannot render inline images.
 * Absolute paths are shown shortened (~/...) and, when OSC 8 hyperlinks are
 * available, linked to file:// so the full path remains openable.
 */
export function imageFallback(mimeType: string, dimensions?: ImageDimensions, filename?: string): string {
	const parts: string[] = [];
	if (filename) {
		const display = shortenImagePath(filename);
		if (getCapabilities().hyperlinks && isAbsolute(filename)) {
			parts.push(hyperlink(display, pathToFileURL(filename).href));
		} else {
			parts.push(display);
		}
	}
	parts.push(`[${mimeType}]`);
	if (dimensions) parts.push(`${dimensions.widthPx}x${dimensions.heightPx}`);
	return `[Image: ${parts.join(" ")}]`;
}
