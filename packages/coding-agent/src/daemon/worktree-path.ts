import { basename, join, relative, resolve } from "node:path";
import { getRuntimeDir, isDevelopmentRuntime } from "../config.ts";
import { canonicalizePath } from "../utils/paths.ts";
import { isPathInside } from "./workspace-directory.ts";

/** The recorded root. Checkout allocation and removal keep the `worktrees` component as spelled. */
export function getWorktreesRoot(agentDir: string): string {
	return join(getRuntimeDir(canonicalizePath(resolve(agentDir))), "worktrees");
}

/** Resolve the folder itself, not the checkout: a terminal's physical cwd can outlive its checkout. */
function rootSpellings(agentDir: string, development: boolean): string[] {
	const base = resolve(agentDir);
	const root = join(getRuntimeDir(canonicalizePath(base), development), "worktrees");
	return [...new Set([join(getRuntimeDir(base, development), "worktrees"), root, canonicalizePath(root)])];
}

/** Both runtimes must recognize a managed path for admission, project trust and lock lookup. */
export function getWorktreesRootSpellings(agentDir: string): string[] {
	return [...rootSpellings(agentDir, false), ...rootSpellings(agentDir, true)];
}

/** Admission and lock lookup only. A physical path is not authority to delete a directory. */
export function worktreesRootForPath(roots: readonly string[], path: string): string | undefined {
	return roots.find((root) => isPathInside(root, path) && relative(root, path) !== "");
}

/** The other runtime's records are private. A local lookup miss cannot authorize using its checkouts. */
export function isOtherRuntimeWorktree(agentDir: string, path: string): boolean {
	return worktreesRootForPath(rootSpellings(agentDir, !isDevelopmentRuntime), path) !== undefined;
}

export function isPathUnderWorktreesRoot(agentDir: string, path: string): boolean {
	return worktreesRootForPath(getWorktreesRootSpellings(agentDir), path) !== undefined;
}

/** Compare paths across root spellings without following links inside a checkout or changing its record. */
export function worktreePathSpellings(agentDir: string, path: string): string[] {
	// Equal suffixes in the two runtimes are different checkouts, never aliases.
	for (const development of [false, true]) {
		const roots = rootSpellings(agentDir, development);
		const root = worktreesRootForPath(roots, path);
		if (root) return roots.map((spelling) => join(spelling, relative(root, path)));
	}
	return [path];
}

export const CHECKOUT_NONCE = /^[0-9a-f]{16}$/;

/** Match the whole generated name, never just an id prefix. */
export function isGeneratedCheckout(path: string, base: string): boolean {
	return path.startsWith(`${base}@`) && CHECKOUT_NONCE.test(path.slice(base.length + 1));
}

/** The private checkout suffix isn't part of a managed worktree's name. */
export function worktreeDisplayName(root: string, id?: string): string {
	const name = basename(root);
	return id !== undefined && isGeneratedCheckout(name, id) ? id : name;
}
