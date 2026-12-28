import { realpathSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isPathInside } from "./workspace-directory.ts";

/** join(agentDir, "worktrees") — sibling of sessions/, daemon/, trust.json. */
export function getWorktreesRoot(agentDir: string): string {
	let resolvedAgentDir = resolve(agentDir);
	try {
		resolvedAgentDir = realpathSync.native(resolvedAgentDir);
	} catch {
		// The agent directory may not exist yet during first-run path derivation.
	}
	return join(resolvedAgentDir, "worktrees");
}

export function isPathUnderWorktreesRoot(agentDir: string, path: string): boolean {
	const root = getWorktreesRoot(agentDir);
	return resolve(path) !== root && isPathInside(root, path);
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
