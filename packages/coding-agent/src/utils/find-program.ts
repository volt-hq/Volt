/**
 * Finding the program a name stands for. On Windows, the system, Node and cross-spawn look for a bare name in the
 * folder the program starts in before they look on PATH, so a repository with a `git.cmd` in it would run that in place
 * of Git. Volt therefore looks every bare name up here, in the absolute folders on PATH only, and starts what it found
 * by its full path.
 */

import { accessSync, constants, statSync } from "node:fs";
import { posix, win32 } from "node:path";

export type ExecutableProbeResult = "missing" | "unusable" | "executable";
export type ExecutableProbe = (path: string, platform: NodeJS.Platform) => ExecutableProbeResult;

/** What was found on disk: an executable, or else the first candidate that is there but not launchable. */
export interface ProbedCandidates {
	executable?: string;
	unusable?: string;
}

function missingProbeResult(error: unknown): ExecutableProbeResult {
	return typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "ENOTDIR")
		? "missing"
		: "unusable";
}

export function defaultProbeExecutable(path: string, platform: NodeJS.Platform): ExecutableProbeResult {
	try {
		if (!statSync(path).isFile()) return "unusable";
	} catch (error) {
		return missingProbeResult(error);
	}
	if (platform !== "win32") {
		try {
			accessSync(path, constants.X_OK);
		} catch (error) {
			return missingProbeResult(error);
		}
	}
	return "executable";
}

export function environmentValue(
	environment: NodeJS.ProcessEnv,
	name: "PATH" | "PATHEXT",
	platform: NodeJS.Platform,
): string | undefined {
	if (platform !== "win32") return environment[name];
	const entry = Object.entries(environment).find(([key]) => key.toUpperCase() === name);
	return entry?.[1];
}

function windowsExecutableCandidates(path: string, pathExt: string | undefined): string[] {
	const extensions = (pathExt ?? ".COM;.EXE;.BAT;.CMD")
		.split(";")
		.map((extension) => extension.trim())
		.map((extension) => (extension === "" || extension.startsWith(".") ? extension : `.${extension}`));
	const pathExtCandidates = extensions.map((extension) => `${path}${extension}`);
	if (win32.extname(path) === "") {
		return pathExtCandidates;
	}

	const lowerPath = path.toLowerCase();
	return [path, ...pathExtCandidates.filter((candidate) => candidate.toLowerCase() !== lowerPath)];
}

export function executableCandidates(
	path: string,
	platform: NodeJS.Platform,
	environment: NodeJS.ProcessEnv,
): string[] {
	return platform === "win32"
		? windowsExecutableCandidates(path, environmentValue(environment, "PATHEXT", platform))
		: [path];
}

export function probeCandidates(
	candidates: readonly string[],
	platform: NodeJS.Platform,
	probeExecutable: ExecutableProbe,
): ProbedCandidates {
	let unusable: string | undefined;
	for (const candidate of candidates) {
		const result = probeExecutable(candidate, platform);
		if (result === "executable") return { executable: candidate };
		if (result === "unusable" && unusable === undefined) unusable = candidate;
	}
	return unusable ? { unusable } : {};
}

function unquotePathEntry(entry: string): string {
	return entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"') ? entry.slice(1, -1) : entry;
}

/**
 * Probe what `candidatesFor` makes of `name` in each folder on `pathValue`, in order. Relative entries count from
 * `relativeTo`, and are skipped without one. An empty entry is the current folder, except on Windows, which has no such
 * rule: it is skipped there.
 */
export function searchPath(
	name: string,
	pathValue: string | undefined,
	options: {
		platform: NodeJS.Platform;
		candidatesFor: (path: string) => readonly string[];
		probeExecutable: ExecutableProbe;
		relativeTo?: string;
	},
): ProbedCandidates {
	const { platform, candidatesFor, probeExecutable, relativeTo } = options;
	const pathApi = platform === "win32" ? win32 : posix;
	const entries = pathValue ? pathValue.split(platform === "win32" ? ";" : ":") : [];
	let unusable: string | undefined;
	for (const rawEntry of entries) {
		const entry = platform === "win32" ? unquotePathEntry(rawEntry) : rawEntry;
		if (platform === "win32" && entry === "") continue;
		let directory = entry;
		if (!pathApi.isAbsolute(entry)) {
			if (relativeTo === undefined) continue;
			directory = pathApi.resolve(relativeTo, entry);
		}
		const result = probeCandidates(candidatesFor(pathApi.join(directory, name)), platform, probeExecutable);
		if (result.executable) return { executable: result.executable };
		unusable ??= result.unusable;
	}
	return unusable ? { unusable } : {};
}

/** Whether `name` is looked up on PATH: it names no folder and no drive. */
export function isBareProgramName(name: string): boolean {
	return name !== "" && !/[\\/:]/.test(name);
}

/** Where a start on Windows looks for its program. */
export interface WindowsProgramLookup {
	/** The folder an explicit relative path counts from; the process's own by default. */
	cwd?: string;
	/** The environment the program gets; the process's own by default. */
	environment?: NodeJS.ProcessEnv;
	/** Injectable for deterministic cross-platform tests. */
	probeExecutable?: ExecutableProbe;
}

/**
 * The files cross-spawn tries for `path`, which `name` stands for, by the endings in `pathExt`: `path` as it is only
 * when it has one of them. An empty ending in `pathExt` admits every file.
 */
function launchCandidates(path: string, name: string, pathExt: string): string[] {
	const extensions = pathExt.split(";");
	const lowerPath = path.toLowerCase();
	const asItIs = name.includes(".") && extensions.some((extension) => lowerPath.endsWith(extension.toLowerCase()));
	return [...(asItIs ? [path] : []), ...extensions.map((extension) => `${path}${extension}`)];
}

/**
 * The file a start of the bare `name` runs on Windows: the first executable PATH has with an ending from `pathExt`,
 * then, with `exactName`, the first with the very name, such as `server.js`. Failing both it is a file that is there
 * but cannot be read, as an app execution alias of the Microsoft Store is, which Windows can start all the same.
 */
function findOnWindowsPath(
	name: string,
	lookup: WindowsProgramLookup,
	pathExt: string,
	exactName: boolean,
): string | undefined {
	const environment = lookup.environment ?? process.env;
	// Of two spellings (`PATH`, `Path`), cross-spawn takes the last.
	const pathValue = Object.entries(environment).findLast(([key]) => key.toUpperCase() === "PATH")?.[1];
	const search = (candidatesFor: (path: string) => readonly string[]) =>
		searchPath(name, pathValue || process.env.PATH, {
			platform: "win32",
			candidatesFor,
			probeExecutable: lookup.probeExecutable ?? defaultProbeExecutable,
		});
	const byExtension = search((path) => launchCandidates(path, name, pathExt));
	return (
		byExtension.executable ?? (exactName ? search((path) => [path]).executable : undefined) ?? byExtension.unusable
	);
}

/**
 * The file cross-spawn runs on Windows for `name`, by the rule above when it is bare. Any other name is an explicit
 * path, and only the file there counts.
 */
export function findWindowsProgram(name: string, lookup: WindowsProgramLookup = {}): string | undefined {
	const pathExt =
		environmentValue(lookup.environment ?? process.env, "PATHEXT", "win32") ||
		process.env.PATHEXT ||
		".EXE;.CMD;.BAT;.COM";
	if (isBareProgramName(name)) return findOnWindowsPath(name, lookup, pathExt, true);
	const path = win32.resolve(lookup.cwd ?? "", name);
	return probeCandidates(
		[...launchCandidates(path, name, pathExt), path],
		"win32",
		lookup.probeExecutable ?? defaultProbeExecutable,
	).executable;
}

/** The file Node's own `spawn` and `execFile` run on Windows for the bare `name`. They start no batch files. */
export function findNativeWindowsProgram(name: string, lookup: WindowsProgramLookup = {}): string | undefined {
	return findOnWindowsPath(name, lookup, ".com;.exe", false);
}

/**
 * What to give Node's own `spawn` and `execFile` for the program `name`, which gets `environment`. On Windows a bare
 * name becomes the full path of the program on PATH, or a path that cannot exist, so that the start fails as not found.
 * An explicit path, and every name on other systems, stays as it is.
 */
export function programPath(name: string, environment?: NodeJS.ProcessEnv): string {
	if (process.platform !== "win32" || !isBareProgramName(name)) return name;
	return findNativeWindowsProgram(name, { environment }) ?? win32.join(process.execPath, name);
}
