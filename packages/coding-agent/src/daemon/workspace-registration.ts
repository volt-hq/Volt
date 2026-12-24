import { realpath, stat } from "node:fs/promises";
import { basename } from "node:path";
import { isIrohRemoteWorkspaceName } from "../core/remote/iroh/handshake.ts";
import { getIrohRemoteWorkspaceNameAlias } from "../core/remote/iroh/workspace.ts";
import type { DaemonClient } from "./control-client.ts";

export interface WorkspaceRegistration {
	path: string;
	/** Sent as given, for the daemon to accept or refuse. Without it, the folder keeps the name it has or gets a free one. */
	name?: string;
	/** Called once `path` is known to be a folder. */
	connect(): Promise<Pick<DaemonClient, "request">>;
}

/** Register a folder explicitly, as `volt remote workspace add`, `volt remote pair` and `/remote` do: paired devices may reach it. */
export async function registerWorkspace(registration: WorkspaceRegistration): Promise<{ name: string; path: string }> {
	const directory = await realpath(registration.path);
	if (!(await stat(directory)).isDirectory()) throw new Error(`Not a directory: ${directory}`);
	const client = await registration.connect();
	const worktree = await client.request({ type: "worktree_resolve", path: directory });
	if (worktree.type === "worktree_resolve_result") {
		throw new Error(
			`This directory belongs to managed worktree ${worktree.worktreeId}. Use parent workspace ${worktree.workspaceName}; managed worktrees cannot be registered separately.`,
		);
	}
	if (worktree.type !== "error") throw new Error(`unexpected ${worktree.type} response`);
	if (worktree.code !== "not_found") throw new Error(worktree.message);

	let name = registration.name;
	if (name === undefined) {
		const status = await client.request({ type: "status" });
		if (status.type === "error") throw new Error(status.message);
		if (status.type !== "status_result") throw new Error(`unexpected ${status.type} response`);
		// Explicit registration must not reuse an enclosing workspace. Daemon
		// registration stores canonical paths, so aliases reuse the exact entry.
		const existing = status.workspaces.find((workspace) => workspace.path === directory);
		if (existing && !existing.localOnly) return { name: existing.name, path: existing.path };
		// Registering a local-only entry again shares it.
		name = existing?.name ?? chooseFreeName(directory, status.workspaces);
	}
	const registered = await client.request({ type: "workspace_register", name, path: directory });
	if (registered.type === "error") throw new Error(registered.message);
	if (registered.type !== "ok") throw new Error(`unexpected ${registered.type} response`);
	return { name, path: directory };
}

function chooseFreeName(directory: string, workspaces: readonly { name: string }[]): string {
	const takenNames = new Set(workspaces.map((workspace) => getIrohRemoteWorkspaceNameAlias(workspace.name)));
	const directoryName = basename(directory);
	const base = isIrohRemoteWorkspaceName(directoryName) ? directoryName : "workspace";
	let name = base;
	for (let suffix = 2; takenNames.has(getIrohRemoteWorkspaceNameAlias(name)); suffix++) {
		name = `${base}-${suffix}`;
		if (!isIrohRemoteWorkspaceName(name)) name = `workspace-${suffix}`;
	}
	return name;
}
