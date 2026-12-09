import { posix, win32 } from "node:path";
import { spawnProcessSync } from "./child-process.ts";
import { getShellConfig } from "./shell.ts";

/** A mount of an MSYS or Cygwin shell: a POSIX directory and the Windows directory it names. */
interface ShellMount {
	posix: string;
	windows: string;
}

/** How an MSYS or Cygwin shell maps POSIX absolute paths to Windows paths. */
export interface ShellPathMapping {
	/** MSYS (Git Bash) rewrites POSIX-looking arguments when it starts a Windows program; Cygwin does not. */
	kind: "msys" | "cygwin";
	/** Mounts other than `/`, longest POSIX directory first. */
	mounts: ShellMount[];
	/** The Windows directory `/` names, when the shell reported one. */
	root: string | undefined;
	/** The directory whose one-letter children name drives: `/` for Git Bash, `/cygdrive` for Cygwin. */
	cygdrivePrefix: string;
}

/** Prints the shell's kind, its cygdrive prefix, and its mount table. */
const PROBE_SCRIPT = 'export PATH="/usr/bin:/bin:$PATH"; uname -s; mount -p; mount';
const PROBE_TIMEOUT_MS = 10_000;
const MOUNT_LINE = /^(.+?) on (\/.*?) type \S+ \(.*\)$/;
const PREFIX_LINE = /^(\/\S*)\s+(?:user|system)\b/;

function toWindowsDirectory(path: string): string {
	const windows = path.replace(/\//g, "\\");
	// `C:` alone is the drive's current directory to Windows; the mount names its root.
	return /^[A-Za-z]:$/.test(windows) ? `${windows}\\` : windows;
}

/**
 * Parse the output of {@link PROBE_SCRIPT}: `uname -s`, then `mount -p`, then `mount`.
 * Returns undefined unless the shell is MSYS (Git Bash) or Cygwin, so WSL and other shells keep Windows path rules.
 */
export function parseShellPathMapping(output: string): ShellPathMapping | undefined {
	const lines = output.split(/\r?\n/).map((line) => line.trimEnd());
	const system = lines[0] ?? "";
	if (!/^(?:MSYS|MINGW|CYGWIN)/i.test(system)) return undefined;
	let root: string | undefined;
	let cygdrivePrefix = "/cygdrive";
	const mounts: ShellMount[] = [];
	for (const line of lines.slice(1)) {
		const mount = MOUNT_LINE.exec(line);
		if (mount) {
			const posix = mount[2] === "/" ? "/" : mount[2].replace(/\/+$/, "");
			const windows = toWindowsDirectory(mount[1]);
			if (posix === "/") root = windows;
			else mounts.push({ posix, windows });
			continue;
		}
		const prefix = PREFIX_LINE.exec(line);
		if (prefix) cygdrivePrefix = prefix[1] === "/" ? "/" : prefix[1].replace(/\/+$/, "");
	}
	mounts.sort((a, b) => b.posix.length - a.posix.length);
	return { kind: /^CYGWIN/i.test(system) ? "cygwin" : "msys", mounts, root, cygdrivePrefix };
}

function underDirectory(path: string, directory: string): string | undefined {
	if (directory === "/") return path.slice(1);
	if (path === directory) return "";
	return path.startsWith(`${directory}/`) ? path.slice(directory.length + 1) : undefined;
}

function joinWindows(directory: string, rest: string): string {
	return rest === "" ? win32.normalize(directory) : win32.join(directory, rest);
}

/**
 * The Windows path a POSIX absolute path names in the shell `mapping` describes, matched the way the shell does:
 * the longest mount, then a drive under the cygdrive prefix, then the root mount. Undefined for a path that is not
 * POSIX absolute (relative, `C:/...`, `C:\...`, or a `//server/share` UNC path), or when the shell reported no root.
 */
export function mapShellPath(mapping: ShellPathMapping, input: string): string | undefined {
	if (!input.startsWith("/") || input.startsWith("//")) return undefined;
	// The shell drops `.` and `..` before it matches mounts: `/tmp/../x` is `/x`.
	const path = posix.normalize(input);
	for (const mount of mapping.mounts) {
		const rest = underDirectory(path, mount.posix);
		if (rest !== undefined) return joinWindows(mount.windows, rest);
	}
	const underPrefix = underDirectory(path, mapping.cygdrivePrefix);
	const drive = underPrefix === undefined ? undefined : /^([A-Za-z])(?:\/(.*))?$/.exec(underPrefix);
	if (drive) return joinWindows(`${drive[1].toUpperCase()}:\\`, drive[2] ?? "");
	return mapping.root === undefined ? undefined : joinWindows(mapping.root, path.slice(1));
}

const mappings = new Map<string, ShellPathMapping | undefined>();

function probeShellPathMapping(shellPath: string | undefined): ShellPathMapping | undefined {
	let shell: string;
	try {
		shell = getShellConfig(shellPath).shell;
	} catch {
		return undefined;
	}
	const result = spawnProcessSync(shell, ["-c", PROBE_SCRIPT], {
		encoding: "utf-8",
		timeout: PROBE_TIMEOUT_MS,
		env: { ...process.env, LC_ALL: "C.UTF-8" },
		stdio: ["ignore", "pipe", "ignore"],
	});
	return result.status === 0 && typeof result.stdout === "string" ? parseShellPathMapping(result.stdout) : undefined;
}

/**
 * The path mapping of the bash tool's shell (`shellPath`, or the default shell when undefined), or undefined when it
 * is not an MSYS or Cygwin shell. Only on Windows; read from the shell once per `shellPath` and process.
 */
export function getShellPathMapping(shellPath: string | undefined): ShellPathMapping | undefined {
	if (process.platform !== "win32") return undefined;
	const key = shellPath ?? "";
	if (!mappings.has(key)) mappings.set(key, probeShellPathMapping(shellPath));
	return mappings.get(key);
}

/**
 * The Windows path that `path`, a POSIX absolute path, names in the bash tool's shell, or undefined when the path
 * keeps Node's rules: not on Windows, not POSIX absolute, or the shell is not MSYS or Cygwin.
 * The shell is probed only for a POSIX absolute path.
 */
export function toShellWindowsPath(path: string, shellPath: string | undefined): string | undefined {
	if (process.platform !== "win32" || !path.startsWith("/") || path.startsWith("//")) return undefined;
	const mapping = getShellPathMapping(shellPath);
	return mapping === undefined ? undefined : mapShellPath(mapping, path);
}
