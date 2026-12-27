import { execSync } from "node:child_process";
import { homedir } from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type {
	ImageInfo,
	ImageLayoutOptions,
	ImageLayoutResult,
	ImageQuality,
	PreparedTerminalImage,
	PrepareTerminalImageOptions,
} from "@hansjm10/volt-image";
import { isStandaloneBinary, loadNativeAddon, loadOptionalModule, resolveOptionalModulePath } from "./native-loader.ts";
import { terminalEnv, terminalLocal } from "./terminal-context.ts";

interface VoltImageNative {
	probeImage(input: Buffer | Uint8Array): ImageInfo | null;
	calculateImageLayout(options: ImageLayoutOptions): ImageLayoutResult;
	prepareTerminalImageSync(
		input: Buffer | Uint8Array,
		options: PrepareTerminalImageOptions,
	): PreparedTerminalImage | null;
	isNativeAvailable?: () => boolean;
}

let cachedVoltImage: VoltImageNative | null | undefined;

function isVoltImageNative(value: unknown): value is VoltImageNative {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<VoltImageNative>;
	return (
		typeof candidate.probeImage === "function" &&
		typeof candidate.calculateImageLayout === "function" &&
		typeof candidate.prepareTerminalImageSync === "function"
	);
}

function readLinuxGlibcVersionRuntime(): string | undefined {
	const reportApi = process.report as (typeof process.report & { excludeNetwork?: boolean }) | undefined;
	if (!reportApi?.getReport) return undefined;
	const hadExcludeNetwork = "excludeNetwork" in reportApi;
	const previousExcludeNetwork = reportApi.excludeNetwork;
	try {
		if (hadExcludeNetwork) reportApi.excludeNetwork = true;
		const report = reportApi.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined;
		return report?.header?.glibcVersionRuntime;
	} finally {
		if (hadExcludeNetwork && previousExcludeNetwork !== undefined) reportApi.excludeNetwork = previousExcludeNetwork;
	}
}

function voltImagePlatformTargets(): string[] {
	const { platform, arch } = process;
	if (arch !== "x64" && arch !== "arm64") return [];
	if (platform === "darwin") return [`darwin-${arch}`];
	if (platform === "win32") return [`win32-${arch}-msvc`];
	if (platform === "linux") {
		const isMusl = !readLinuxGlibcVersionRuntime();
		return isMusl ? [`linux-${arch}-musl`, `linux-${arch}-gnu`] : [`linux-${arch}-gnu`, `linux-${arch}-musl`];
	}
	return [];
}

function loadVoltImage(): VoltImageNative | null {
	if (cachedVoltImage !== undefined) return cachedVoltImage;

	// Standalone SEA binaries must load exclusively from their staged sidecar beside process.execPath
	// and never walk ancestor node_modules directories or honor NAPI_RS_NATIVE_LIBRARY_PATH.
	if (isStandaloneBinary) {
		const targets = voltImagePlatformTargets();
		const sidecarCandidates = targets.map((target) =>
			path.join(
				path.dirname(process.execPath),
				"native",
				"volt-image",
				"prebuilds",
				target,
				`volt-image.${target}.node`,
			),
		);
		cachedVoltImage = loadNativeAddon(sidecarCandidates, isVoltImageNative) ?? null;
		return cachedVoltImage;
	}

	// On Windows (npm/source), stage the native .node addon outside the install directory before loading so running
	// processes never hold DLL locks that block npm upgrades or self-updates.
	if (process.platform === "win32") {
		const targets = voltImagePlatformTargets();
		const wrapperPkg = resolveOptionalModulePath("@hansjm10/volt-image/package.json");
		const winCandidates = new Set<string>();
		for (const target of targets) {
			const binaryName = `volt-image.${target}.node`;
			const nestedResolved = wrapperPkg
				? resolveOptionalModulePath(`@hansjm10/volt-image-${target}/${binaryName}`, wrapperPkg)
				: undefined;
			if (nestedResolved) winCandidates.add(nestedResolved);
			const pkgResolved = resolveOptionalModulePath(`@hansjm10/volt-image-${target}/${binaryName}`);
			if (pkgResolved) winCandidates.add(pkgResolved);
			if (wrapperPkg) winCandidates.add(path.join(path.dirname(wrapperPkg), binaryName));
		}
		cachedVoltImage = loadNativeAddon([...winCandidates], isVoltImageNative) ?? null;
		return cachedVoltImage;
	}

	const pkg = loadOptionalModule("@hansjm10/volt-image", isVoltImageNative);
	cachedVoltImage = pkg && (pkg.isNativeAvailable ? pkg.isNativeAvailable() : true) ? pkg : null;
	return cachedVoltImage;
}

export type { ImageQuality, PreparedTerminalImage };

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

export interface ImageCellSize {
	columns: number;
	rows: number;
}

/** DoS bounds matching `@hansjm10/volt-image`'s native decode limits. */
export const TERMINAL_IMAGE_LIMITS = {
	maxInputBytes: 16 * 1024 * 1024,
	maxDecodedDimension: 16_384,
	maxDecodedPixels: 16_777_216,
	sixelBalancedMaxPixels: 550_000,
	sixelHighMaxPixels: 2_000_000,
	sixelMaxWidth: 4_096,
	sixelMaxHeight: 2_048,
} as const;

interface RegisteredPreparedImage {
	readonly handle: PreparedTerminalImage;
	readonly bytes: number;
}

const MAX_PREPARED_IMAGES = 64;
const MAX_PREPARED_BYTES = 64 * 1024 * 1024;

const images = terminalLocal(() => ({
	cachedCapabilities: null as TerminalCapabilities | null,
	sixelSupportedByDA1: false,
	terminalBackground: undefined as readonly [number, number, number] | undefined,
	imageRenderGeneration: 0,
	cellDimensions: { widthPx: 9, heightPx: 18 },
	preparedImages: new Map<string, RegisteredPreparedImage>(),
	preparedBytes: 0,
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
	clearPreparedImages();
	images().cachedCapabilities = null;
	images().sixelSupportedByDA1 = false;
	images().terminalBackground = undefined;
	images().imageRenderGeneration++;
}

/** Override the cached capabilities. Useful in tests to exercise both code paths. */
export function setCapabilities(caps: TerminalCapabilities): void {
	const { cachedCapabilities } = images();
	if (
		cachedCapabilities?.images === caps.images &&
		cachedCapabilities.trueColor === caps.trueColor &&
		cachedCapabilities.hyperlinks === caps.hyperlinks
	) {
		return;
	}
	if (cachedCapabilities?.images !== caps.images) clearPreparedImages();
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

/**
 * Generate a random image ID for Kitty graphics protocol and resource tracking.
 * Uses random IDs to avoid collisions between different module instances.
 */
export function allocateImageId(): number {
	return Math.floor(Math.random() * 0xfffffffe) + 1;
}

/** Delete a Kitty graphics image by ID, freeing terminal-side image data. */
export function deleteKittyImage(imageId: number): string {
	return `\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`;
}

/** Delete all visible Kitty graphics images and free their data. */
export function deleteAllKittyImages(): string {
	return "\x1b_Ga=d,d=A,q=2\x1b\\";
}

/** Delete all visible Kitty placements while retaining their uploaded image data. */
export function deleteAllKittyPlacements(): string {
	return "\x1b_Ga=d,d=a,q=2\x1b\\";
}

function estimatedHandleBytes(handle: PreparedTerminalImage): number {
	// Include native RGBA pixel backing for Sixel in addition to encoded byteSize.
	const rasterBytes = handle.protocol === "sixel" ? handle.widthPx * handle.heightPx * 4 : 0;
	return Math.max(1, handle.byteSize + rasterBytes);
}

export function registerPreparedImage(key: string, handle: PreparedTerminalImage): void {
	releasePreparedImage(key);
	const bytes = estimatedHandleBytes(handle);
	const state = images();
	state.preparedImages.set(key, { handle, bytes });
	state.preparedBytes += bytes;
	while (state.preparedImages.size > MAX_PREPARED_IMAGES || state.preparedBytes > MAX_PREPARED_BYTES) {
		const oldestKey = state.preparedImages.keys().next().value;
		if (oldestKey === undefined || oldestKey === key) break;
		releasePreparedImage(oldestKey);
	}
}

export function getRegisteredPreparedImage(key: string): PreparedTerminalImage | undefined {
	const state = images();
	const entry = state.preparedImages.get(key);
	if (!entry) return undefined;
	// Refresh LRU recency.
	state.preparedImages.delete(key);
	state.preparedImages.set(key, entry);
	return entry.handle;
}

export function releasePreparedImage(key: string): void {
	const state = images();
	const existing = state.preparedImages.get(key);
	if (!existing) return;
	state.preparedBytes = Math.max(0, state.preparedBytes - existing.bytes);
	state.preparedImages.delete(key);
	existing.handle.dispose();
}

export function clearPreparedImages(): void {
	const state = images();
	for (const entry of state.preparedImages.values()) {
		entry.handle.dispose();
	}
	state.preparedImages.clear();
	state.preparedBytes = 0;
	state.imageRenderGeneration++;
}

export function getPreparedImageStats(): { images: number; bytes: number } {
	const state = images();
	return { images: state.preparedImages.size, bytes: state.preparedBytes };
}

export function isNativeImageAvailable(): boolean {
	return loadVoltImage() !== null;
}

export function probeImageBytes(bytes: Uint8Array): ImageInfo | null {
	const native = loadVoltImage();
	if (!native) return null;
	try {
		return native.probeImage(bytes);
	} catch {
		return null;
	}
}

export function prepareTerminalImageHandle(
	bytes: Uint8Array,
	options: PrepareTerminalImageOptions,
): PreparedTerminalImage | null {
	const native = loadVoltImage();
	if (!native) return null;
	try {
		return native.prepareTerminalImageSync(bytes, options);
	} catch {
		return null;
	}
}

export function getImageDimensions(base64Data: string, _mimeType?: string): ImageDimensions | null {
	try {
		const probed = probeImageBytes(Buffer.from(base64Data, "base64"));
		return probed ? { widthPx: probed.widthPx, heightPx: probed.heightPx } : null;
	} catch {
		return null;
	}
}

export interface ImageLayoutMetrics {
	columns: number;
	rows: number;
	displayWidthPx: number;
	displayHeightPx: number;
}

export function calculateImageLayout(
	imageDimensions: ImageDimensions,
	maxWidthCells: number,
	maxHeightCells?: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
	maxTargetPixels?: number,
): ImageLayoutMetrics {
	const native = loadVoltImage();
	if (native) {
		const layout = native.calculateImageLayout({
			widthPx: Math.max(1, Math.floor(imageDimensions.widthPx)),
			heightPx: Math.max(1, Math.floor(imageDimensions.heightPx)),
			maxWidthCells: Math.max(1, Math.floor(maxWidthCells)),
			...(maxHeightCells === undefined ? {} : { maxHeightCells: Math.max(1, Math.floor(maxHeightCells)) }),
			cellWidthPx: Math.max(1, Math.floor(cellDimensions.widthPx)),
			cellHeightPx: Math.max(1, Math.floor(cellDimensions.heightPx)),
			...(maxTargetPixels === undefined ? {} : { maxTargetPixels: Math.max(1, Math.floor(maxTargetPixels)) }),
		});
		return {
			columns: layout.columns,
			rows: layout.rows,
			displayWidthPx: layout.displayWidthPx,
			displayHeightPx: layout.displayHeightPx,
		};
	}

	const maxWidth = Math.max(1, Math.floor(maxWidthCells));
	const maxHeight = maxHeightCells === undefined ? undefined : Math.max(1, Math.floor(maxHeightCells));
	const imageWidth = Math.max(1, imageDimensions.widthPx);
	const imageHeight = Math.max(1, imageDimensions.heightPx);
	const cellWidth = Math.max(1, cellDimensions.widthPx);
	const cellHeight = Math.max(1, cellDimensions.heightPx);
	const widthScale = (maxWidth * cellWidth) / imageWidth;
	const heightScale = maxHeight === undefined ? Number.POSITIVE_INFINITY : (maxHeight * cellHeight) / imageHeight;
	let scale = Math.min(1, widthScale, heightScale);
	if (maxTargetPixels !== undefined) {
		const area = imageWidth * scale * (imageHeight * scale);
		if (area > maxTargetPixels) scale *= Math.sqrt(maxTargetPixels / area);
	}
	const displayWidthPx = Math.max(1, imageWidth * scale);
	const displayHeightPx = Math.max(1, imageHeight * scale);
	const columns = Math.max(1, Math.min(maxWidth, Math.ceil(displayWidthPx / cellWidth)));
	const rows = Math.max(
		1,
		maxHeight === undefined
			? Math.ceil(displayHeightPx / cellHeight)
			: Math.min(maxHeight, Math.ceil(displayHeightPx / cellHeight)),
	);
	return { columns, rows, displayWidthPx, displayHeightPx };
}

export function calculateImageCellSize(
	imageDimensions: ImageDimensions,
	maxWidthCells: number,
	maxHeightCells?: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
	maxTargetPixels?: number,
): ImageCellSize {
	const layout = calculateImageLayout(imageDimensions, maxWidthCells, maxHeightCells, cellDimensions, maxTargetPixels);
	return { columns: layout.columns, rows: layout.rows };
}

export function calculateImageRows(
	imageDimensions: ImageDimensions,
	targetWidthCells: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
): number {
	return calculateImageCellSize(imageDimensions, targetWidthCells, undefined, cellDimensions).rows;
}

/**
 * Wrap text in an OSC 8 hyperlink sequence.
 * The text is rendered as a clickable hyperlink in terminals that support OSC 8.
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
		if (getCapabilities().hyperlinks && path.isAbsolute(filename)) {
			parts.push(hyperlink(display, pathToFileURL(filename).href));
		} else {
			parts.push(display);
		}
	}
	parts.push(`[${mimeType}]`);
	if (dimensions) parts.push(`${dimensions.widthPx}x${dimensions.heightPx}`);
	return `[Image: ${parts.join(" ")}]`;
}
