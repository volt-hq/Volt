/**
 * Writes confined to a session's scratch directory (#1200): which write targets lie inside it, for the
 * operation resolvers of `write` and `edit`, and the file I/O that keeps a confined write inside it when it runs.
 *
 * A target qualifies when it is strictly inside the scratch directory, no component from the directory down is a
 * symbolic link or junction, and, when it exists, it is a regular file with no other hard link. A link an earlier
 * turn or another process left there would otherwise lead a confined write into the workspace.
 */

import { constants, lstatSync, realpathSync, type Stats } from "node:fs";
import { type FileHandle, mkdir, open } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { resolveToCwd } from "./path-utils.ts";

/** Where the session confines writes now. */
export interface WriteConfinement {
	/** The only directory writes may land in; undefined when the session has none, which permits no writes. */
	readonly scratchDirectory: string | undefined;
}

/** What the `write` and `edit` resolvers need to tell a scratch write from a workspace write. */
export interface ScratchWriteContext {
	/** The session's own scratch directory. */
	readonly scratchDirectory: string;
	/** The directory the file tools resolve relative paths against. */
	readonly cwd: string;
	/** The bash tool's shell, whose POSIX absolute paths the file tools resolve through its mounts. */
	readonly shellPath: string | undefined;
}

const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;

/** The components of `path` below `root`, or undefined when it is not strictly inside it. */
function componentsBelow(root: string, path: string): string[] | undefined {
	const rel = relative(root, path);
	if (rel === "" || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) return undefined;
	return rel.split(sep);
}

function lstatIfExists(path: string): Stats | undefined {
	try {
		return lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/**
 * Why `absolutePath` is not a write target inside `scratchDirectory`, or undefined when it is. Components that do
 * not exist yet pass: a write creates them inside the directory. Throws when the file system cannot answer.
 */
export function scratchWriteViolation(absolutePath: string, scratchDirectory: string): string | undefined {
	let root = scratchDirectory;
	let components = componentsBelow(root, absolutePath);
	if (components === undefined) {
		// The same directory named through its real path.
		root = realpathSync.native(scratchDirectory);
		components = componentsBelow(root, absolutePath);
	}
	if (components === undefined) return `${absolutePath} is outside the session scratch directory`;
	const rootStats = lstatSync(root);
	if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return `${root} is not a directory`;
	let current = root;
	for (const [index, component] of components.entries()) {
		current = join(current, component);
		const stats = lstatIfExists(current);
		if (stats === undefined) return undefined;
		if (stats.isSymbolicLink()) return `${current} is a symbolic link or junction`;
		if (index < components.length - 1) {
			if (!stats.isDirectory()) return `${current} is not a directory`;
		} else if (!stats.isFile()) {
			return `${current} is not a regular file`;
		} else if (stats.nlink > 1) {
			return `${current} has other hard links`;
		}
	}
	return undefined;
}

/**
 * Whether the tool path `path` names a write target inside the context's scratch directory, resolved as the file
 * tools resolve it. A path that does not resolve is not one.
 */
export function isScratchWriteTarget(path: unknown, context: ScratchWriteContext): boolean {
	if (typeof path !== "string" || path.length === 0) return false;
	try {
		const absolutePath = resolveToCwd(path, context.cwd, { shellPath: context.shellPath });
		return scratchWriteViolation(absolutePath, context.scratchDirectory) === undefined;
	} catch {
		return false;
	}
}

function assertScratchWriteTarget(absolutePath: string, scratchDirectory: string): void {
	const violation = scratchWriteViolation(absolutePath, scratchDirectory);
	if (violation !== undefined) {
		throw new Error(`Writes are limited to the session scratch directory ${scratchDirectory}: ${violation}.`);
	}
}

/**
 * Run `use` on the file `absolutePath` opened for reading and writing, as `confinement` permits. With a scratch
 * directory, the target is checked before the file opens and again after: the handle must be the regular, singly
 * linked file the path names, not a link swapped in meanwhile. The final component is opened without following
 * links where the platform supports it. `create` creates the file and its missing parent directories, and `use`
 * learns whether this call created the file. The file is never truncated on open, so a rejected target is left as
 * it was.
 */
export async function withConfinedFile<T>(
	absolutePath: string,
	confinement: WriteConfinement,
	options: { create: boolean },
	use: (file: FileHandle, opened: { created: boolean }) => Promise<T>,
): Promise<T> {
	const { scratchDirectory } = confinement;
	if (scratchDirectory === undefined) {
		throw new Error("Writes are limited to the session scratch directory, and this session has none.");
	}
	assertScratchWriteTarget(absolutePath, scratchDirectory);
	if (options.create) {
		await mkdir(dirname(absolutePath), { recursive: true });
		assertScratchWriteTarget(absolutePath, scratchDirectory);
	}
	const flags = constants.O_RDWR | NO_FOLLOW;
	let file: FileHandle;
	let created = false;
	if (options.create) {
		// Exclusive creation tells a new file from an existing one without a separate check that could race.
		try {
			file = await open(absolutePath, flags | constants.O_CREAT | constants.O_EXCL);
			created = true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			file = await open(absolutePath, flags);
		}
	} else {
		file = await open(absolutePath, flags);
	}
	try {
		const opened = await file.stat({ bigint: true });
		assertScratchWriteTarget(absolutePath, scratchDirectory);
		const named = lstatSync(absolutePath, { bigint: true });
		if (!opened.isFile() || opened.nlink > 1n || opened.dev !== named.dev || opened.ino !== named.ino) {
			throw new Error(
				`Writes are limited to the session scratch directory ${scratchDirectory}: ${absolutePath} changed while it was opened.`,
			);
		}
		return await use(file, { created });
	} finally {
		await file.close();
	}
}

/** Replace the contents of `file` with `content`, whatever its current position. */
export async function replaceFileContents(file: FileHandle, content: string): Promise<void> {
	const data = Buffer.from(content, "utf-8");
	await file.truncate(0);
	let offset = 0;
	while (offset < data.length) {
		const { bytesWritten } = await file.write(data, offset, data.length - offset, offset);
		offset += bytesWritten;
	}
}
