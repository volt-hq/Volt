/** Discover paths on disk without installing packages or loading extension code. */
import { type Dirent, existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { globSync } from "glob";
import { minimatch } from "minimatch";
import { createIgnoreMatcher, type IgnoreMatcher } from "../utils/ignore-files.ts";
import { canonicalizePath } from "../utils/paths.ts";
import { declaresPackageExtension, voltFieldDeclaresExtension } from "./extensions/manifest.ts";

export const RESOURCE_TYPES = ["extensions", "skills", "prompts", "themes"] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

function toPosixPath(path: string): string {
	return path.split(sep).join("/");
}

function readDirectory(dir: string): Dirent[] {
	try {
		return readdirSync(dir, { withFileTypes: true });
	} catch {
		// Missing or unreadable discovery roots contribute no resources.
		return [];
	}
}

function statIfAccessible(path: string) {
	try {
		return statSync(path);
	} catch {
		// Skip broken links and inaccessible paths, not the rest of the directory.
		return undefined;
	}
}

function entryKind(
	entry: Dirent,
	path: string,
	root: string,
	ignore: IgnoreMatcher | undefined,
): "file" | "directory" | undefined {
	if (ignore && (entry.name.startsWith(".") || entry.name === "node_modules")) return undefined;
	const stats = entry.isSymbolicLink() ? statIfAccessible(path) : entry;
	if (!stats) return undefined;
	const kind = stats.isDirectory() ? "directory" : stats.isFile() ? "file" : undefined;
	if (!ignore || !kind) return kind;
	const rel = toPosixPath(relative(root, path));
	try {
		return ignore.ignores(kind === "directory" ? `${rel}/` : rel) ? undefined : kind;
	} catch {
		// Ignore patterns compile lazily. Skip entries we cannot safely classify.
		return undefined;
	}
}

/** A SKILL.md owns its directory. Only Volt roots also accept loose Markdown files. */
export function collectSkillEntries(root: string, mode: "volt" | "agents"): string[] {
	const files: string[] = [];
	function visit(dir: string, parent?: IgnoreMatcher): void {
		const entries = readDirectory(dir);
		if (entries.length === 0) return;
		const ignore = createIgnoreMatcher(dir, root, parent);
		const skill = entries.find((entry) => entry.name === "SKILL.md");
		if (skill) {
			const path = join(dir, skill.name);
			if (entryKind(skill, path, root, ignore) === "file") {
				files.push(path);
				return;
			}
		}
		for (const entry of entries) {
			const path = join(dir, entry.name);
			const kind = entryKind(entry, path, root, ignore);
			if (kind === "directory") visit(path, ignore);
			else if (kind === "file" && mode === "volt" && dir === root && entry.name.endsWith(".md")) files.push(path);
		}
	}
	visit(root);
	return files;
}

/** Explicit prompt/theme directories include hidden and ignored files and let the loader report read errors. */
export function collectDocumentFiles(
	root: string,
	suffix: ".md" | ".json",
	mode: "auto" | "recursive" | "explicit",
): string[] {
	const files: string[] = [];
	function visit(dir: string, parent?: IgnoreMatcher): void {
		const entries = mode === "explicit" ? readdirSync(dir, { withFileTypes: true }) : readDirectory(dir);
		if (entries.length === 0) return;
		const ignore = mode === "explicit" ? undefined : createIgnoreMatcher(dir, root, parent);
		for (const entry of entries) {
			const path = join(dir, entry.name);
			const kind = entryKind(entry, path, root, ignore);
			if (kind === "directory" && mode === "recursive") visit(path, ignore);
			else if (kind === "file" && entry.name.endsWith(suffix)) files.push(path);
		}
	}
	visit(root);
	return files;
}

function extensionEntry(dir: string): string | undefined {
	if (declaresPackageExtension(dir)) return dir;
	for (const name of ["index.ts", "index.js"]) {
		const path = join(dir, name);
		if (existsSync(path)) return path;
	}
	return undefined;
}

/** Standard SDK roots are containers. Configured paths and automatic roots can themselves be extensions. */
export function collectExtensionEntries(
	dir: string,
	mode: "auto" | "sdk-standard" | "sdk-configured" = "auto",
): string[] {
	if (!existsSync(dir)) return [];
	if (mode !== "sdk-standard") {
		const root = extensionEntry(dir);
		if (root) return [root];
	}
	const files: string[] = [];
	const ignore = mode === "auto" ? createIgnoreMatcher(dir, dir) : undefined;
	for (const entry of readDirectory(dir)) {
		const path = join(dir, entry.name);
		const moduleName = entry.name.endsWith(".ts") || entry.name.endsWith(".js");
		// The SDK takes module links by name (including broken ones, so the loader reports them).
		const kind =
			mode !== "auto" && entry.isSymbolicLink()
				? moduleName
					? "file"
					: "directory"
				: entryKind(entry, path, dir, ignore);
		if (kind === "directory") {
			const child = extensionEntry(path);
			if (child) files.push(child);
		} else if (kind === "file" && moduleName) {
			files.push(path);
		}
	}
	return files;
}

function collectResourceFiles(dir: string, type: ResourceType): string[] {
	if (type === "extensions") return collectExtensionEntries(dir);
	if (type === "skills") return collectSkillEntries(dir, "volt");
	return collectDocumentFiles(dir, type === "prompts" ? ".md" : ".json", "recursive");
}

export function collectFilesFromPaths(paths: string[], type: ResourceType): string[] {
	const files: string[] = [];
	for (const path of paths) {
		const stats = statIfAccessible(path);
		if (stats?.isFile()) files.push(path);
		else if (stats?.isDirectory()) files.push(...collectResourceFiles(path, type));
	}
	return files;
}

export function isOverridePattern(entry: string): boolean {
	return entry.startsWith("!") || entry.startsWith("+") || entry.startsWith("-");
}

function hasGlobPattern(entry: string): boolean {
	return entry.includes("*") || entry.includes("?");
}

export function splitPatterns(entries: string[]): { plain: string[]; patterns: string[] } {
	const plain: string[] = [];
	const patterns: string[] = [];
	for (const entry of entries) {
		if (isOverridePattern(entry) || hasGlobPattern(entry)) patterns.push(entry);
		else plain.push(entry);
	}
	return { plain, patterns };
}

/** Unlike settings globs, positive manifest globs name the files and directories to search. */
function collectFilesFromManifestEntries(entries: string[], root: string, type: ResourceType): string[] {
	const paths = entries.flatMap((entry) => {
		if (isOverridePattern(entry)) return [];
		if (!hasGlobPattern(entry)) return [resolve(root, entry)];
		return globSync(entry, { cwd: root, absolute: true, dot: false, nodir: false }).map((match) => resolve(match));
	});
	return collectFilesFromPaths(paths, type);
}

/** Skills may also be named by their parent directory. Only globs match a basename alone. */
function matchPaths(path: string, baseDir: string, exact: boolean): string[] {
	const paths = [toPosixPath(relative(baseDir, path)), toPosixPath(path)];
	if (!exact) paths.push(basename(path));
	if (basename(path) === "SKILL.md") {
		const parent = dirname(path);
		paths.push(toPosixPath(relative(baseDir, parent)), toPosixPath(parent));
		if (!exact) paths.push(basename(parent));
	}
	return paths;
}

/** Includes, then ! exclusions, then exact + additions, then exact - removals. */
export function applyPatterns(paths: string[], patterns: string[], baseDir: string): Set<string> {
	if (patterns.length === 0) return new Set(paths);
	const includes: string[] = [];
	const excludes: string[] = [];
	const forceIncludes = new Set<string>();
	const forceExcludes = new Set<string>();
	for (const pattern of patterns) {
		if (pattern.startsWith("+") || pattern.startsWith("-")) {
			const path = pattern.slice(1).replace(/^\.[/\\]/, "");
			const target = pattern.startsWith("+") ? forceIncludes : forceExcludes;
			target.add(toPosixPath(path));
		} else if (pattern.startsWith("!")) {
			excludes.push(toPosixPath(pattern.slice(1)));
		} else {
			includes.push(toPosixPath(pattern));
		}
	}

	const enabled = new Set<string>();
	for (const path of paths) {
		const names = matchPaths(path, baseDir, false);
		const matches = (pattern: string) => names.some((name) => minimatch(name, pattern));
		if ((!includes.length || includes.some(matches)) && !excludes.some(matches)) enabled.add(path);
	}
	// Reinstated paths follow the initial matches, in discovery order.
	if (forceIncludes.size) {
		for (const path of paths) {
			if (matchPaths(path, baseDir, true).some((name) => forceIncludes.has(name))) enabled.add(path);
		}
	}
	if (forceExcludes.size) {
		for (const path of enabled) {
			if (matchPaths(path, baseDir, true).some((name) => forceExcludes.has(name))) enabled.delete(path);
		}
	}
	return enabled;
}

/** Only string lists in the volt field declare non-extension resources. */
export function readResourceLists(volt: unknown): Partial<Record<"skills" | "prompts" | "themes", string[]>> {
	const lists: Partial<Record<"skills" | "prompts" | "themes", string[]>> = {};
	if (typeof volt !== "object" || volt === null || Array.isArray(volt)) return lists;
	for (const type of ["skills", "prompts", "themes"] as const) {
		const entries: unknown = Reflect.get(volt, type);
		if (Array.isArray(entries) && entries.every((entry) => typeof entry === "string")) lists[type] = entries;
	}
	return lists;
}

/**
 * Package candidates before user filters. A manifest, even {}, replaces the conventional layout.
 * For a filtered package, missing lists fall back per type, as do empty lists for filtered types.
 * An empty layout still suppresses the local directory-as-extension fallback.
 */
export function discoverPackageResources(
	root: string,
	volt: unknown,
	filteredTypes?: readonly ResourceType[],
): { paths: Record<ResourceType, string[]>; hasLayout: boolean } {
	const paths: Record<ResourceType, string[]> = { extensions: [], skills: [], prompts: [], themes: [] };
	const hasManifest = volt !== undefined && volt !== null;
	const lists = readResourceLists(volt);
	let hasLayout = hasManifest;
	for (const type of RESOURCE_TYPES) {
		if (type === "extensions" && hasManifest && voltFieldDeclaresExtension(volt)) {
			paths.extensions = [root];
			continue;
		}
		const entries = type === "extensions" ? undefined : lists[type];
		const filtered = filteredTypes?.includes(type);
		if (entries && (!filtered || entries.length > 0)) {
			const files = collectFilesFromManifestEntries(entries, root, type);
			const enabled = applyPatterns(files, entries.filter(isOverridePattern), root);
			// Filtered packages apply user patterns to the manifest's ordered set, including additions.
			paths[type] = filtered ? [...enabled] : files.filter((file) => enabled.has(file));
		} else if (!hasManifest || filteredTypes) {
			const dir = join(root, type);
			if (!existsSync(dir)) continue;
			hasLayout = true;
			paths[type] = collectResourceFiles(dir, type);
		}
	}
	return { paths, hasLayout };
}

/** Keep the first spelling of each file after the caller has established precedence. */
export function uniqueResourcePaths<T>(entries: T[], pathOf: (entry: T) => string): T[] {
	const seen = new Set<string>();
	return entries.filter((entry) => {
		const path = canonicalizePath(pathOf(entry));
		if (seen.has(path)) return false;
		seen.add(path);
		return true;
	});
}
