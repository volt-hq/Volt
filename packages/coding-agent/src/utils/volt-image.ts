import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { ClipboardImageResult, ResizedImageResult, ResizeImageOptions } from "@hansjm10/volt-image";
import { isStandaloneBinary } from "../config.ts";

export interface VoltImageNative {
	resizeImage(bytes: Buffer | Uint8Array, options?: ResizeImageOptions): Promise<ResizedImageResult | null>;
	convertToPng(bytes: Buffer | Uint8Array): Promise<Buffer | null>;
	readClipboardImage?: () => Promise<ClipboardImageResult | null>;
	isNativeAvailable?: () => boolean;
}

const moduleUrl: string | undefined = import.meta.url;
const isStandalone = isStandaloneBinary || !moduleUrl;
const cjsRequire = createRequire(moduleUrl || pathToFileURL(process.execPath).href);
const WINDOWS_NATIVE_CACHE_DIRECTORY = path.join(os.tmpdir(), "volt-image-native");

let cachedVoltImage: VoltImageNative | null | undefined;

function isVoltImageNative(value: unknown): value is VoltImageNative {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<VoltImageNative>;
	return typeof candidate.resizeImage === "function" && typeof candidate.convertToPng === "function";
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

/**
 * Copy a Windows native addon outside its install/worktree path before loading it so
 * running processes never hold DLL locks that block package managers or self-updates.
 */
function stageWindowsNativeAddon(sourcePath: string): string {
	const source = fs.readFileSync(sourcePath);
	const digest = createHash("sha256").update(source).digest("hex");
	const basename = path.basename(sourcePath, path.extname(sourcePath));
	const cachedPath = path.join(WINDOWS_NATIVE_CACHE_DIRECTORY, `${basename}-${digest}.node`);
	fs.mkdirSync(WINDOWS_NATIVE_CACHE_DIRECTORY, { recursive: true, mode: 0o700 });

	try {
		fs.writeFileSync(cachedPath, source, { flag: "wx", mode: 0o600 });
		return cachedPath;
	} catch {
		if (source.equals(fs.readFileSync(cachedPath))) return cachedPath;
	}

	const fallbackPath = path.join(
		WINDOWS_NATIVE_CACHE_DIRECTORY,
		`${basename}-${digest}-${process.pid}-${randomUUID()}.node`,
	);
	fs.writeFileSync(fallbackPath, source, { flag: "wx", mode: 0o600 });
	return fallbackPath;
}

function loadNativeAddon(candidates: readonly string[]): VoltImageNative | undefined {
	for (const sourcePath of candidates) {
		try {
			const modulePath = process.platform === "win32" ? stageWindowsNativeAddon(sourcePath) : sourcePath;
			const addon = cjsRequire(modulePath) as unknown;
			if (isVoltImageNative(addon)) return addon;
		} catch {
			// Try the next possible packaging location.
		}
	}
	return undefined;
}

function resolveOptionalModulePath(specifier: string, fromPath?: string): string | undefined {
	try {
		const resolver = fromPath ? createRequire(fromPath) : cjsRequire;
		return resolver.resolve(specifier);
	} catch {
		return undefined;
	}
}

function loadOptionalModule(specifier: string): VoltImageNative | undefined {
	try {
		const loaded = cjsRequire(specifier) as unknown;
		if (isVoltImageNative(loaded)) return loaded;
	} catch {
		// Optional package is unavailable in this environment (e.g. --omit=optional).
	}
	return undefined;
}

/**
 * Lazily load `@hansjm10/volt-image` with standalone SEA sidecar isolation and
 * Windows DLL-lock staging.
 */
export function loadVoltImage(): VoltImageNative | null {
	if (cachedVoltImage !== undefined) return cachedVoltImage;

	// Standalone SEA binaries must load exclusively from their staged sidecar beside process.execPath
	// and never walk ancestor node_modules directories or honor NAPI_RS_NATIVE_LIBRARY_PATH.
	if (isStandalone) {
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
		cachedVoltImage = loadNativeAddon(sidecarCandidates) ?? null;
		return cachedVoltImage;
	}

	// On Windows (npm/source), stage the native .node addon outside the install directory before loading.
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
		cachedVoltImage = loadNativeAddon([...winCandidates]) ?? null;
		return cachedVoltImage;
	}

	const pkg = loadOptionalModule("@hansjm10/volt-image");
	cachedVoltImage = pkg && (pkg.isNativeAvailable ? pkg.isNativeAvailable() : true) ? pkg : null;
	return cachedVoltImage;
}
