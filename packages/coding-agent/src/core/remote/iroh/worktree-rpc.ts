import type { IrohRemoteWorktreeSummary as ProtocolIrohRemoteWorktreeSummary } from "@hansjm10/volt-protocol";
import type { IrohRemoteWorkspaceWorktree } from "./state.ts";

/**
 * Wire shape for a worktree on the iroh remote protocol. NOTE: no host path
 * ever crosses the wire; checkout paths stay host-local.
 */
export type IrohRemoteWorktreeSummary = ProtocolIrohRemoteWorktreeSummary;

/** A worktree as the daemon's backend returns it, with the source repository under its host record's name. */
export type IrohRemoteWorktreeRpcRecord = Omit<IrohRemoteWorktreeSummary, "repositoryPath"> &
	Pick<IrohRemoteWorkspaceWorktree, "sourceRootRelativePath">;

/** The daemon's worktree operations for one workspace, behind the `create_worktree`, `remove_worktree`, and `worktrees` intents and query. */
export interface IrohRemoteWorktreeRpcBackend {
	createWorktree(
		workspaceName: string,
		options: { id?: string; branch?: string; baseRef?: string; workingDirectory?: string },
	): Promise<{ ok: true; worktree: IrohRemoteWorktreeRpcRecord } | { ok: false; error: string; detail?: string }>;
	listWorktrees(
		workspaceName: string,
	): Promise<{ ok: true; worktrees: IrohRemoteWorktreeRpcRecord[] } | { ok: false; error: string; detail?: string }>;
	removeWorktree(
		workspaceName: string,
		worktreeId: string,
		force: boolean,
	): Promise<
		| { ok: true; stoppedRuntimeCount: number; closedStreamCount: number }
		| { ok: false; error: string; detail?: string }
	>;
}
