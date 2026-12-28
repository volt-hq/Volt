import { basename, join, relative, resolve } from "node:path";
import type { IrohRemoteWorkspaceWorktree } from "../core/remote/iroh/state.ts";
import { canonicalizePath } from "../utils/paths.ts";
import { isPathInside } from "./workspace-directory.ts";

/** The exact recorded checkout, not just its reusable name. */
export type WorktreeLocation = Pick<IrohRemoteWorkspaceWorktree, "workspaceName" | "id" | "path">;

export function worktreeKey({ workspaceName, id, path }: WorktreeLocation): string {
	return `${workspaceName}\0${id}\0${path}`;
}

/** The recorded root. Checkout allocation and removal keep the `worktrees` component as spelled. */
export function getWorktreesRoot(agentDir: string): string {
	return join(canonicalizePath(resolve(agentDir)), "worktrees");
}

/** Resolve the folder itself, not the checkout: a terminal's physical cwd can outlive its checkout. */
export function getWorktreesRootSpellings(agentDir: string): string[] {
	const root = getWorktreesRoot(agentDir);
	return [...new Set([join(resolve(agentDir), "worktrees"), root, canonicalizePath(root)])];
}

/** Admission and lock lookup only. A physical path is not authority to delete a directory. */
export function worktreesRootForPath(roots: readonly string[], path: string): string | undefined {
	return roots.find((root) => isPathInside(root, path) && relative(root, path) !== "");
}

export function isPathUnderWorktreesRoot(agentDir: string, path: string): boolean {
	return worktreesRootForPath(getWorktreesRootSpellings(agentDir), path) !== undefined;
}

/** Compare paths across root spellings without following links inside a checkout or changing its record. */
export function worktreePathSpellings(agentDir: string, path: string): string[] {
	const roots = getWorktreesRootSpellings(agentDir);
	const root = worktreesRootForPath(roots, path);
	if (!root || roots.length === 1) return [path];
	const suffix = relative(root, path);
	return roots.map((spelling) => join(spelling, suffix));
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
