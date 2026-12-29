import { realpath, stat } from "node:fs/promises";
import { discoverGitWorktree, getGitRepositoryDisplayName } from "../core/git-repository.ts";
import type { PrReviewPlacement } from "../core/pr-review-placement.ts";
import type { IrohRemoteWorkspaceWorktree } from "../core/remote/iroh/state.ts";
import type { ControlRequest } from "./control-protocol.ts";
import { isPathInside } from "./workspace-directory.ts";
import type { WorkspaceSession } from "./workspace-sessions.ts";
import { worktreeDisplayName } from "./worktree-path.ts";

type GitObservation = NonNullable<Extract<ControlRequest, { type: "change_observe" }>["gitContext"]>;

export interface CheckoutPlacement {
	readonly cwd: string;
	readonly commonGitDir: string;
	readonly repositoryDisplayName: string;
	readonly worktree: NonNullable<GitObservation["worktree"]>;
	/** Recheck the host's id/path pair after filesystem validation. */
	readonly managedPath?: string;
}

/** Resolve only host-owned paths. A session may have created several worktrees without moving into any of them. */
export async function resolveCheckoutPlacement(
	stored: Pick<WorkspaceSession, "cwd" | "placement">,
	move: GitObservation["worktree"],
	worktrees: readonly IrohRemoteWorkspaceWorktree[],
): Promise<CheckoutPlacement | null> {
	let cwd = await realpath(stored.cwd);
	if (!isPathInside(stored.placement.root, cwd) || !(await stat(cwd)).isDirectory()) {
		throw new Error("session working directory escaped its workspace");
	}
	const location = discoverGitWorktree(cwd);
	if (!location) return null;
	const commonGitDir = await realpath(location.commonGitDir);
	let managed = location.worktreeRoot === stored.placement.root ? stored.placement.worktree : undefined;
	let name = worktreeDisplayName(location.worktreeRoot, managed?.id);
	if (move?.id !== undefined) {
		managed = worktrees.find(
			(record) => record.workspaceName === stored.placement.workspace.name && record.id === move.id,
		);
		if (!managed) throw new Error("unknown managed checkout");
		cwd = await realpath(managed.path);
		const target = discoverGitWorktree(cwd);
		if (target?.worktreeRoot !== cwd || (await realpath(target.commonGitDir)) !== commonGitDir) {
			throw new Error("managed checkout does not belong to the session's repository");
		}
		name = worktreeDisplayName(cwd, managed.id);
	} else if (move !== undefined) {
		// An unmanaged move supplies only a display name. Discovery can read the shared refs from home.
		name = move.name;
		managed = undefined;
	}
	return {
		cwd,
		commonGitDir,
		repositoryDisplayName: getGitRepositoryDisplayName(location),
		worktree: { name, ...(managed === undefined ? {} : { id: managed.id }) },
		...(managed === undefined ? {} : { managedPath: managed.path }),
	};
}

/** Only the completed launch of this exact session can identify a review on a generated local branch. */
export function currentCheckoutReview(
	stored: Pick<WorkspaceSession, "ref" | "cwd" | "placement">,
	workspaceGeneration: number,
	worktree: IrohRemoteWorkspaceWorktree | undefined,
	checkout: CheckoutPlacement,
	observation: GitObservation,
): PrReviewPlacement | undefined {
	if (
		!worktree ||
		worktree.id !== stored.placement.worktree?.id ||
		worktree.id !== checkout.worktree.id ||
		worktree.branch !== observation.branch
	) {
		return undefined;
	}
	const { ref } = stored;
	const launch = worktree.prReviewLaunches?.find(
		(entry) =>
			entry.sessionId === ref.sessionId &&
			entry.sessionGeneration === ref.sessionGeneration &&
			entry.storeId === ref.storeId,
	);
	const review = launch?.placement;
	if (
		review?.workspaceName !== stored.placement.workspace.name ||
		review.workspaceGeneration !== workspaceGeneration ||
		review.worktreeId !== worktree.id ||
		review.cwd !== worktree.path ||
		review.cwd !== stored.cwd ||
		review.cwd !== checkout.cwd ||
		review.commonDirectory !== checkout.commonGitDir ||
		review.sourceRootRelativePath !== worktree.sourceRootRelativePath ||
		review.pullRequest.headRefOid !== observation.headOid
	) {
		return undefined;
	}
	return review;
}
