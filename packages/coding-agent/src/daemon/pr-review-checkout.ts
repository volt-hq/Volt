import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ISSUE_LIST_MAX_ITEMS, PULL_REQUEST_LIST_MAX_ITEMS, REPOSITORY_LIST_MAX_ITEMS } from "@hansjm10/volt-protocol";
import {
	type CodeHostOpenIssueListResult,
	type CodeHostProvider,
	type CodeHostPullRequestDiscoveryUnavailableReason,
	type CodeHostPullRequestMergeFailure,
	describeCodeHost,
	findCodeHostProvider,
	type ResolvedPullRequestCheckout,
	resolveCodeHostProvider,
} from "../core/code-host/index.ts";
import type { PrReviewLaunch, PrReviewPlacement } from "../core/pr-review-placement.ts";
import { hasIrohRemoteRpcCapability } from "../core/remote/iroh/access-grant.ts";
import type { IrohRemoteClientAuthorizationSuccess } from "../core/remote/iroh/authorization.ts";
import type { IrohRemoteHello } from "../core/remote/iroh/handshake.ts";
import {
	IssueListError,
	type IssueListErrorCode,
	type IssueListRequest,
	type IssueListResponse,
	PrReviewPreparationError,
	type PrReviewPreparationErrorCode,
	PullRequestListError,
	type PullRequestListErrorCode,
	type PullRequestListRequest,
	type PullRequestListResponse,
	PullRequestMergeError,
	type PullRequestMergeErrorCode,
	type PullRequestMergeRequest,
	type PullRequestMergeResponse,
	type RepositoryListResponse,
	type WorkspaceRepository,
} from "../core/remote/iroh/pr-review-rpc.ts";
import { isIrohRemoteWorkingDirectory } from "../core/remote/iroh/protocol.ts";
import {
	bindIrohRemoteWorktreeSessionReference,
	type IrohRemoteWorkspace,
	type IrohRemoteWorkspaceWorktree,
} from "../core/remote/iroh/state.ts";
import type { IrohRemoteHostStateManager } from "../core/remote/iroh/state-manager.ts";
import { getDefaultSessionDirPath, SessionManager } from "../core/session-manager.ts";
import type { SessionWriter } from "../core/session-writer.ts";
import { isPrReviewCheckoutClean } from "../utils/pr-review-clean-checkout.ts";
import { readPrReviewOperationPaths, readPrReviewRepositoryPaths } from "../utils/pr-review-git-paths.ts";
import { getResolvedTargetSessionId } from "./conversation-open.ts";
import { runPrReviewGit } from "./pr-review-git.ts";
import { listWorkspaceDirectories } from "./workspace-directory.ts";
import { isWorktreeLocked } from "./worktree-lock.ts";
import {
	getWorktreeCheckoutPath,
	WorktreeCapacityError,
	type WorktreeGitRunner,
	type WorktreeManager,
} from "./worktree-manager.ts";

export interface PrReviewSource {
	workingDirectory?: string;
	sourceWorktreeId?: string;
	number?: string;
}
export interface PrReviewPreparationRequest extends PrReviewSource {
	sessionId: string;
	expectedPullRequest: { url: string; headRefOid: string };
}
export interface PrReviewPreparationAuthority {
	workspaceGeneration: number;
	assertCurrent(): void;
	signal?: AbortSignal;
}
export interface PreparedPrReview {
	workspaceName: string;
	sessionId: string;
	worktreeId: string;
	workingDirectory?: string;
	pullRequest: ResolvedPullRequestCheckout["pullRequest"];
	disposition: "created" | "reused";
}

/** Safe codes only; utility routing translates these without exposing Git stderr. */
export class PrReviewCheckoutError extends Error {
	readonly code: PrReviewPreparationErrorCode;
	constructor(code: PrReviewCheckoutError["code"] = "review_preparation_failed") {
		super(code);
		this.code = code;
	}
}

/** The device-visible code of a provider's listing failure: credentials and repository support, else failed. */
function pullRequestListFailure(reason: CodeHostPullRequestDiscoveryUnavailableReason): PullRequestListErrorCode {
	switch (reason) {
		case "not_authenticated":
			return "pull_request_list_not_authenticated";
		case "unsupported_repository":
		case "repository_ambiguous":
			return "pull_request_list_unsupported";
		default:
			return "pull_request_list_failed";
	}
}

/** The device-visible code of a provider's issue listing failure. */
function issueListFailure(reason: Extract<CodeHostOpenIssueListResult, { ok: false }>["reason"]): IssueListErrorCode {
	switch (reason) {
		case "issues_disabled":
			return "issue_list_disabled";
		case "not_authenticated":
			return "issue_list_not_authenticated";
		case "unsupported_repository":
		case "repository_ambiguous":
			return "issue_list_unsupported";
		default:
			return "issue_list_failed";
	}
}

/**
 * The device-visible code of a provider's merge failure. A cancelled merge is answered as one whose outcome is
 * not known: whoever still hears it lists again.
 */
function pullRequestMergeFailure(reason: CodeHostPullRequestMergeFailure): PullRequestMergeErrorCode {
	switch (reason) {
		case "head_moved":
		case "not_open":
		case "blocked":
		case "method_not_allowed":
		case "not_permitted":
		case "not_authenticated":
			return `pull_request_merge_${reason}`;
		case "unsupported_repository":
			return "pull_request_merge_unsupported";
		default:
			return "pull_request_merge_failed";
	}
}

interface Source {
	cwd: string;
	root: string;
	rootRelativePath?: string;
	commonDirectory: string;
}

/** First-level folders of a workspace examined for checkouts, by name. */
const REPOSITORY_SCAN_MAX_FOLDERS = 64;
const REPOSITORY_SCAN_CONCURRENCY = 8;
const REPOSITORY_NAME_MAX_CHARS = 256;
/** The branch a created review checkout gets: `volt/<id>`, its id `review-` and 24 hex digits. */
const GENERATED_BRANCH_PATTERN = /^volt\/(review-[0-9a-f]{24})$/;

/** Where a created review checkout's PR head is fetched, before its branch exists. It is never removed. */
function reviewHeadRef(id: string): string {
	return `refs/volt/reviews/${id}/head`;
}

/** A workspace checkout on a code host, with what decides which checkout lists a repository found more than once. */
interface RepositoryCandidate {
	canonicalId: string;
	/** A linked worktree or a submodule: its `.git` is a file. */
	linked: boolean;
	entry: WorkspaceRepository;
}

export class PrReviewCheckoutManager {
	private readonly options: {
		agentDir: string;
		stateManager: IrohRemoteHostStateManager;
		worktrees: WorktreeManager;
		hasActiveSession(workspaceName: string, sessionId: string): boolean;
		provider?: CodeHostProvider;
		runGit?: WorktreeGitRunner;
	};
	private readonly lanes = new Map<string, Promise<unknown>>();
	constructor(options: PrReviewCheckoutManager["options"]) {
		this.options = options;
	}

	/**
	 * Whether this manager created `branch` for a review checkout of the repository at `commonDirectory`. The
	 * checkout's head ref stays after the checkout and its record are removed, and every workspace on the repository
	 * shares it; a user's `volt/review-...` branch has none. A Git failure answers false.
	 */
	async isGeneratedBranch(commonDirectory: string, branch: string | null): Promise<boolean> {
		const id = branch === null ? undefined : GENERATED_BRANCH_PATTERN.exec(branch)?.[1];
		if (id === undefined) return false;
		try {
			const args = ["show-ref", "--verify", "--quiet", reviewHeadRef(id)];
			return (await (this.options.runGit ?? runPrReviewGit)(args, commonDirectory)).ok;
		} catch {
			return false;
		}
	}

	private async git(args: string[], cwd: string, signal?: AbortSignal, trimOutput = true): Promise<string> {
		const result = await (this.options.runGit ?? runPrReviewGit)(args, cwd, { signal });
		signal?.throwIfAborted();
		if (!result.ok) throw new PrReviewCheckoutError();
		return trimOutput ? result.stdout.trim() : result.stdout;
	}

	private async source(
		workspace: IrohRemoteWorkspace,
		request: PrReviewSource,
		signal?: AbortSignal,
	): Promise<Source> {
		if (request.workingDirectory !== undefined && request.sourceWorktreeId !== undefined)
			throw new PrReviewCheckoutError();
		const worktree =
			request.sourceWorktreeId === undefined
				? undefined
				: await this.options.worktrees.findWorktree(workspace.name, request.sourceWorktreeId);
		if (request.sourceWorktreeId !== undefined && !worktree) throw new PrReviewCheckoutError();
		const selected = await this.options.worktrees.validateWorkingDirectory(
			workspace,
			worktree?.sourceRootRelativePath ?? request.workingDirectory,
		);
		if (!selected.ok) throw new PrReviewCheckoutError();
		const paths = await readPrReviewRepositoryPaths((args) =>
			this.git(args, selected.directory.absolutePath, signal, false),
		);
		const root = await realpath(paths.root);
		const workspaceRoot = await realpath(workspace.path);
		const rootRelative = relative(workspaceRoot, root);
		if (isAbsolute(rootRelative) || rootRelative === ".." || rootRelative.startsWith(`..${sep}`))
			throw new PrReviewCheckoutError();
		const commonDirectory = await realpath(paths.commonDirectory);
		const cwd = worktree ? await realpath(worktree.path) : root;
		if (
			(await realpath(resolve(cwd, await this.git(["rev-parse", "--git-common-dir"], cwd, signal)))) !==
			commonDirectory
		)
			throw new PrReviewCheckoutError();
		return {
			cwd,
			root,
			commonDirectory,
			...(rootRelative ? { rootRelativePath: rootRelative.split(sep).join("/") } : {}),
		};
	}

	/** Resolve through a placement's provider and remote when given, otherwise through those the source selects. */
	private async target(
		source: Source,
		request: PrReviewSource,
		signal?: AbortSignal,
		placement?: PrReviewPlacement,
	): Promise<ResolvedPullRequestCheckout> {
		let provider =
			this.options.provider ??
			(placement === undefined ? undefined : findCodeHostProvider(placement.pullRequest.provider));
		if (!provider && placement === undefined) {
			const resolved = await resolveCodeHostProvider({ cwd: source.cwd, number: request.number, signal }).catch(
				() => undefined,
			);
			if (resolved?.ok) provider = resolved.provider;
		}
		if (!provider) throw new PrReviewCheckoutError();
		const result = await provider.resolvePullRequestCheckout({
			cwd: source.cwd,
			number: request.number,
			remote: placement?.remote,
			maxPullRequestNumber: 2147483647,
			signal,
		});
		if (!result.ok || result.target.pullRequest.provider !== provider.id) throw new PrReviewCheckoutError();
		return result.target;
	}

	async resolve(workspace: IrohRemoteWorkspace, request: PrReviewSource, authority: PrReviewPreparationAuthority) {
		authority.assertCurrent();
		const source = await this.source(workspace, request, authority.signal);
		const target = await this.target(source, request, authority.signal);
		authority.assertCurrent();
		return { workspaceName: workspace.name, pullRequest: target.pullRequest };
	}

	/**
	 * The source repository's open pull requests, through the provider and remote a numbered review there resolves
	 * with, so each listed number resolves to the same repository. Failures throw {@link PullRequestListError}.
	 */
	async listPullRequests(
		workspace: IrohRemoteWorkspace,
		request: PullRequestListRequest,
		authority: PrReviewPreparationAuthority,
	): Promise<PullRequestListResponse> {
		authority.assertCurrent();
		const source = await this.source(workspace, request, authority.signal).catch(() => {
			throw new PullRequestListError();
		});
		let provider = this.options.provider;
		if (!provider) {
			const resolved = await resolveCodeHostProvider({
				cwd: source.cwd,
				numbered: true,
				signal: authority.signal,
			}).catch(() => undefined);
			if (resolved?.ok) provider = resolved.provider;
		}
		if (!provider?.listOpenPullRequests) throw new PullRequestListError("pull_request_list_unsupported");
		const listed = await provider
			.listOpenPullRequests({
				cwd: source.cwd,
				limit: PULL_REQUEST_LIST_MAX_ITEMS,
				...(authority.signal === undefined ? {} : { signal: authority.signal }),
			})
			.catch(() => undefined);
		authority.assertCurrent();
		if (!listed) throw new PullRequestListError();
		if (!listed.ok) throw new PullRequestListError(pullRequestListFailure(listed.reason));
		// Offered only where a merge through this host can follow.
		const mergeable = listed.mergeMethods !== undefined && provider.mergePullRequest !== undefined;
		return {
			workspaceName: workspace.name,
			provider: provider.id,
			codeHost: describeCodeHost(provider),
			repository: listed.repository,
			...(listed.viewer === undefined ? {} : { viewer: listed.viewer }),
			...(mergeable ? { mergeMethods: listed.mergeMethods } : {}),
			// A pull request's own methods narrow the list's, so they go where the list's do.
			pullRequests: mergeable
				? listed.pullRequests
				: listed.pullRequests.map(({ mergeMethods: _mergeMethods, ...pullRequest }) => pullRequest),
			truncated: listed.truncated,
		};
	}

	/**
	 * The source repository's open issues, through the provider and remote `listPullRequests` lists it with, so both
	 * lists are of one repository. Failures throw {@link IssueListError}.
	 */
	async listIssues(
		workspace: IrohRemoteWorkspace,
		request: IssueListRequest,
		authority: PrReviewPreparationAuthority,
	): Promise<IssueListResponse> {
		authority.assertCurrent();
		const source = await this.source(workspace, request, authority.signal).catch(() => {
			throw new IssueListError();
		});
		let provider = this.options.provider;
		if (!provider) {
			const resolved = await resolveCodeHostProvider({
				cwd: source.cwd,
				numbered: true,
				signal: authority.signal,
			}).catch(() => undefined);
			if (resolved?.ok) provider = resolved.provider;
		}
		if (!provider?.listOpenIssues) throw new IssueListError("issue_list_unsupported");
		const listed = await provider
			.listOpenIssues({
				cwd: source.cwd,
				limit: ISSUE_LIST_MAX_ITEMS,
				...(authority.signal === undefined ? {} : { signal: authority.signal }),
			})
			.catch(() => undefined);
		authority.assertCurrent();
		if (!listed) throw new IssueListError();
		if (!listed.ok) throw new IssueListError(issueListFailure(listed.reason));
		return {
			workspaceName: workspace.name,
			provider: provider.id,
			codeHost: describeCodeHost(provider),
			repository: listed.repository,
			...(listed.viewer === undefined ? {} : { viewer: { login: listed.viewer.login } }),
			issues: listed.issues,
			truncated: listed.truncated,
			...(listed.openCount === undefined ? {} : { openCount: listed.openCount }),
		};
	}

	/**
	 * Merge an open pull request of the source repository, through the provider `listPullRequests` lists it with
	 * and as the account the host is signed in as, while it is still on the head the device saw. Failures throw
	 * {@link PullRequestMergeError}.
	 */
	async mergePullRequest(
		workspace: IrohRemoteWorkspace,
		request: PullRequestMergeRequest,
		authority: PrReviewPreparationAuthority,
	): Promise<PullRequestMergeResponse> {
		authority.assertCurrent();
		const source = await this.source(workspace, request, authority.signal).catch(() => {
			throw new PullRequestMergeError();
		});
		let provider = this.options.provider;
		if (!provider) {
			const resolved = await resolveCodeHostProvider({
				cwd: source.cwd,
				numbered: true,
				signal: authority.signal,
			}).catch(() => undefined);
			if (resolved?.ok) provider = resolved.provider;
		}
		if (!provider?.mergePullRequest) throw new PullRequestMergeError("pull_request_merge_unsupported");
		const number = Number(request.number);
		// The last point the grant can stop it: the code host is asked next.
		authority.assertCurrent();
		const merged = await provider
			.mergePullRequest({
				cwd: source.cwd,
				number,
				method: request.method,
				headRefOid: request.headRefOid.toLowerCase(),
				...(authority.signal === undefined ? {} : { signal: authority.signal }),
			})
			.catch(() => undefined);
		// Not fenced again: a merge that happened is reported, whatever became of the grant meanwhile.
		if (!merged) throw new PullRequestMergeError();
		if (!merged.ok) throw new PullRequestMergeError(pullRequestMergeFailure(merged.reason));
		return { workspaceName: workspace.name, repository: merged.repository, number, merged: true };
	}

	/** The checkout rooted at a workspace folder (the root when absent), when its review remote names a repository. */
	private async repositoryCandidate(
		workspace: IrohRemoteWorkspace,
		workingDirectory: string | undefined,
		signal?: AbortSignal,
	): Promise<RepositoryCandidate | undefined> {
		const selected = await this.options.worktrees.validateWorkingDirectory(workspace, workingDirectory);
		if (!selected.ok) return undefined;
		const cwd = selected.directory.absolutePath;
		// Only a checkout's own root: a folder inside one is served by the entry for its root.
		const gitEntry = await lstat(join(cwd, ".git")).catch(() => undefined);
		if (!gitEntry || (!gitEntry.isDirectory() && !gitEntry.isFile())) return undefined;
		const resolved = await resolveCodeHostProvider({ cwd, numbered: true, signal }).catch(() => undefined);
		if (!resolved?.ok || !resolved.repository) return undefined;
		const repository = resolved.repository.path;
		if (!repository || repository.length > REPOSITORY_NAME_MAX_CHARS || /[\u0000-\u001f\u007f]/u.test(repository)) {
			return undefined;
		}
		return {
			canonicalId: resolved.repository.canonicalId,
			linked: gitEntry.isFile(),
			entry: {
				...(workingDirectory === undefined ? {} : { workingDirectory }),
				provider: resolved.provider.id,
				codeHost: describeCodeHost(resolved.provider),
				repository,
				capabilities: {
					pullRequests: resolved.provider.listOpenPullRequests !== undefined,
					issues: resolved.provider.listOpenIssues !== undefined,
				},
			},
		};
	}

	/**
	 * The workspace's checkouts on a registered code host: its root and its first-level folders, read from Git
	 * configuration alone. A repository checked out more than once is listed once: by the workspace root, else by a
	 * main checkout before a linked worktree, else by the first folder name. Each entry is a `listPullRequests` and
	 * `listIssues` source.
	 */
	async listRepositories(
		workspace: IrohRemoteWorkspace,
		authority: PrReviewPreparationAuthority,
	): Promise<RepositoryListResponse> {
		authority.assertCurrent();
		const listed = await listWorkspaceDirectories(workspace.path);
		authority.assertCurrent();
		if (!listed.ok) throw new PrReviewCheckoutError();
		const folders = listed.directories
			.filter((directory) => !directory.name.startsWith(".") && isIrohRemoteWorkingDirectory(directory.path))
			.map((directory) => directory.path);
		const sources: Array<string | undefined> = [undefined, ...folders.slice(0, REPOSITORY_SCAN_MAX_FOLDERS)];
		const found: Array<RepositoryCandidate | undefined> = new Array(sources.length);
		let next = 0;
		const examine = async (): Promise<void> => {
			while (next < sources.length && !authority.signal?.aborted) {
				const index = next++;
				found[index] = await this.repositoryCandidate(workspace, sources[index], authority.signal).catch(
					() => undefined,
				);
			}
		};
		await Promise.all(Array.from({ length: Math.min(REPOSITORY_SCAN_CONCURRENCY, sources.length) }, examine));
		authority.signal?.throwIfAborted();
		authority.assertCurrent();
		const candidates = found.filter((candidate) => candidate !== undefined);
		const rank = (candidate: RepositoryCandidate): number =>
			candidate.entry.workingDirectory === undefined ? 0 : candidate.linked ? 2 : 1;
		const chosen = new Map<string, RepositoryCandidate>();
		// `found` is in listing order, so the first of equal rank is the first folder name.
		for (const candidate of candidates) {
			const current = chosen.get(candidate.canonicalId);
			if (!current || rank(candidate) < rank(current)) chosen.set(candidate.canonicalId, candidate);
		}
		const repositories = candidates.filter((candidate) => chosen.get(candidate.canonicalId) === candidate);
		return {
			workspaceName: workspace.name,
			repositories: repositories.slice(0, REPOSITORY_LIST_MAX_ITEMS).map((candidate) => candidate.entry),
			truncated: folders.length > REPOSITORY_SCAN_MAX_FOLDERS || repositories.length > REPOSITORY_LIST_MAX_ITEMS,
		};
	}

	async prepare(
		workspace: IrohRemoteWorkspace,
		request: PrReviewPreparationRequest,
		authority: PrReviewPreparationAuthority,
	): Promise<PreparedPrReview> {
		const operation = (this.lanes.get(workspace.name) ?? Promise.resolve())
			.catch(() => {})
			.then(() => this.prepareExclusive(workspace, request, authority));
		this.lanes.set(workspace.name, operation);
		try {
			return await operation;
		} catch (error) {
			if (error instanceof WorktreeCapacityError) throw new PrReviewCheckoutError(error.code);
			throw error;
		} finally {
			if (this.lanes.get(workspace.name) === operation) this.lanes.delete(workspace.name);
		}
	}

	private response(launch: PrReviewLaunch): PreparedPrReview {
		return {
			workspaceName: launch.placement.workspaceName,
			sessionId: launch.sessionId,
			worktreeId: launch.placement.worktreeId,
			...(launch.placement.sourceRootRelativePath === undefined
				? {}
				: { workingDirectory: launch.placement.sourceRootRelativePath }),
			pullRequest: structuredClone(launch.placement.pullRequest),
			disposition: launch.disposition,
		};
	}

	private async cleanHead(
		path: string,
		commonDirectory: string,
		head: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		try {
			const paths = await readPrReviewRepositoryPaths((args) => this.git(args, path, signal, false));
			if ((await realpath(path)) !== (await realpath(paths.root))) return false;
			if ((await realpath(paths.commonDirectory)) !== commonDirectory) return false;
			if ((await this.git(["rev-parse", "--verify", "HEAD"], path, signal)) !== head) return false;
			if (!(await isPrReviewCheckoutClean(path, (cwd, args) => this.git(args, cwd, signal), signal))) return false;
			const listed = await this.git(["worktree", "list", "--porcelain", "-z"], path, signal);
			const roots = listed
				.split("\0")
				.filter((field) => field.startsWith("worktree "))
				.map((field) => field.slice(9));
			if (!(await Promise.all(roots.map((root) => realpath(root).catch(() => "")))).includes(await realpath(path)))
				return false;
			const operationPaths = await readPrReviewOperationPaths((args) => this.git(args, path, signal, false));
			if (operationPaths.some((operationPath) => existsSync(operationPath))) return false;
			return true;
		} catch {
			signal?.throwIfAborted();
			return false;
		}
	}

	private busy(worktree: IrohRemoteWorkspaceWorktree, allowedSessionId?: string): boolean {
		return (
			this.options.worktrees.isRuntimePreparing(worktree.workspaceName, worktree.id) ||
			worktree.sessionIds.some(
				(id) => id !== allowedSessionId && this.options.hasActiveSession(worktree.workspaceName, id),
			) ||
			(worktree.prReviewLaunches ?? []).some(
				(launch) => launch.sessionGeneration === undefined && launch.sessionId !== allowedSessionId,
			)
		);
	}

	private async prepareExclusive(
		workspace: IrohRemoteWorkspace,
		request: PrReviewPreparationRequest,
		authority: PrReviewPreparationAuthority,
	): Promise<PreparedPrReview> {
		authority.assertCurrent();
		if (!/^[a-z0-9_-]{1,128}$/.test(request.sessionId)) throw new PrReviewCheckoutError();
		const fingerprint = createHash("sha256")
			.update(
				JSON.stringify({
					workspace: workspace.name,
					generation: authority.workspaceGeneration,
					workingDirectory: request.workingDirectory ?? null,
					sourceWorktreeId: request.sourceWorktreeId ?? null,
					number: request.number ?? null,
					expected: request.expectedPullRequest,
				}),
			)
			.digest("hex");
		const records = await this.options.stateManager.listWorktrees(workspace.name);
		const matches = records
			.flatMap((record) => record.prReviewLaunches ?? [])
			.filter((launch) => launch.sessionId === request.sessionId);
		if (matches.length > 1) throw new PrReviewCheckoutError("review_preparation_conflict");
		const prior = matches[0];
		if (prior) {
			if (prior.requestFingerprint !== fingerprint) throw new PrReviewCheckoutError("review_preparation_conflict");
			const worktree =
				prior.sessionGeneration === undefined
					? records.find((record) => record.id === prior.placement.worktreeId)
					: await this.options.worktrees.resolveSessionWorktree(workspace.name, prior.sessionId);
			if (!worktree || (await realpath(worktree.path).catch(() => "")) !== prior.placement.cwd)
				throw new PrReviewCheckoutError("review_preparation_stale");
			if (!prior.sessionGeneration) await this.validatePlacement(workspace, prior.placement, authority);
			authority.assertCurrent();
			return this.response(prior);
		}
		if (await SessionManager.findForResume(getDefaultSessionDirPath(this.options.agentDir), request.sessionId))
			throw new PrReviewCheckoutError("review_preparation_conflict");
		const releaseSource =
			request.sourceWorktreeId === undefined
				? undefined
				: await this.options.worktrees.reserveReviewSource(workspace.name, request.sourceWorktreeId);
		if (request.sourceWorktreeId !== undefined && !releaseSource) throw new PrReviewCheckoutError();
		try {
			return await this.prepareFromSource(workspace, request, authority, fingerprint);
		} finally {
			// A prepared review no longer needs the worktree it was started from; failures must not leak the reservation.
			releaseSource?.();
		}
	}

	private async prepareFromSource(
		workspace: IrohRemoteWorkspace,
		request: PrReviewPreparationRequest,
		authority: PrReviewPreparationAuthority,
		fingerprint: string,
	): Promise<PreparedPrReview> {
		const source = await this.source(workspace, request, authority.signal);
		const target = await this.target(source, request, authority.signal);
		if (
			target.pullRequest.url !== request.expectedPullRequest.url ||
			target.pullRequest.headRefOid !== request.expectedPullRequest.headRefOid
		)
			throw new PrReviewCheckoutError("review_preparation_stale");
		authority.assertCurrent();
		const placement = (worktree: IrohRemoteWorkspaceWorktree): PrReviewPlacement => ({
			workspaceName: workspace.name,
			workspaceGeneration: authority.workspaceGeneration,
			worktreeId: worktree.id,
			cwd: worktree.path,
			sourceCwd: source.root,
			...(source.rootRelativePath === undefined ? {} : { sourceRootRelativePath: source.rootRelativePath }),
			commonDirectory: source.commonDirectory,
			pullRequest: target.pullRequest,
			repositoryId: target.repository.canonicalId,
			headRepositoryId: target.headRepository.canonicalId,
			remote: target.remote,
		});
		const reused = await this.options.stateManager.runWorkspaceWorktreeLifecycle(workspace.name, async (current) => {
			authority.assertCurrent();
			for (const candidate of [...current.worktrees].sort((a, b) => a.id.localeCompare(b.id))) {
				if (
					candidate.sourceRootRelativePath !== source.rootRelativePath ||
					(candidate.prReviewLaunches?.length ?? 0) >= 64 ||
					this.busy(candidate)
				)
					continue;
				const previous = candidate.prReviewLaunches ?? [];
				if (previous.some((entry) => entry.placement.pullRequest.url !== target.pullRequest.url)) continue;
				if (
					!(await this.cleanHead(
						candidate.path,
						source.commonDirectory,
						target.pullRequest.headRefOid,
						authority.signal,
					))
				)
					continue;
				const branch = await this.git(["symbolic-ref", "--short", "HEAD"], candidate.path, authority.signal).catch(
					() => "",
				);
				if (
					branch !== target.pullRequest.headRefName &&
					!previous.some((entry) => entry.placement.pullRequest.url === target.pullRequest.url)
				)
					continue;
				authority.assertCurrent();
				// The lock shows conversations that moved in from elsewhere. Not in `busy`, whose first call runs before
				// the checkout is known to exist: the lock helper throws when its parent directory is gone.
				if (this.busy(candidate) || isWorktreeLocked(this.options.agentDir, candidate.path)) continue;
				const launch: PrReviewLaunch = {
					sessionId: request.sessionId,
					requestFingerprint: fingerprint,
					placement: placement(candidate),
					disposition: "reused",
				};
				return { result: launch, worktree: { ...candidate, prReviewLaunches: [...previous, launch] } };
			}
			return { result: undefined as PrReviewLaunch | undefined };
		});
		if (reused) return this.response(reused);
		const id = `review-${createHash("sha256").update(request.sessionId).digest("hex").slice(0, 24)}`;
		const headRef = reviewHeadRef(id);
		authority.assertCurrent();
		await this.git(
			[
				"fetch",
				"--no-tags",
				"--no-write-fetch-head",
				"--no-recurse-submodules",
				target.remoteUrl,
				`+${target.headRef}:${headRef}`,
			],
			source.root,
			authority.signal,
		);
		if (
			(await this.git(["rev-parse", "--verify", `${headRef}^{commit}`], source.root, authority.signal)) !==
			target.pullRequest.headRefOid
		)
			throw new PrReviewCheckoutError("review_preparation_stale");
		authority.assertCurrent();
		const candidate: IrohRemoteWorkspaceWorktree = {
			id,
			workspaceName: workspace.name,
			path: getWorktreeCheckoutPath(this.options.agentDir, workspace.path, id),
			branch: `volt/${id}`,
			createdAt: Date.now(),
			sessionIds: [],
			sourceRootRelativePath: source.rootRelativePath,
		};
		const launch: PrReviewLaunch = {
			sessionId: request.sessionId,
			requestFingerprint: fingerprint,
			placement: placement(candidate),
			disposition: "created",
		};
		const created = await this.options.worktrees.create(workspace, {
			id,
			branch: candidate.branch,
			baseRef: target.pullRequest.headRefOid,
			workingDirectory: source.rootRelativePath,
			signal: authority.signal,
			prReviewLaunch: launch,
			assertCurrent: authority.assertCurrent,
		});
		if (!created.ok)
			throw new PrReviewCheckoutError(
				created.error === "worktree_limit_reached" ? created.error : "review_preparation_failed",
			);
		authority.assertCurrent();
		await this.validatePlacement(workspace, launch.placement, authority);
		return this.response(launch);
	}

	async validatePlacement(
		workspace: IrohRemoteWorkspace,
		placement: PrReviewPlacement,
		authority: PrReviewPreparationAuthority,
	): Promise<void> {
		authority.assertCurrent();
		if (
			placement.workspaceName !== workspace.name ||
			placement.workspaceGeneration !== authority.workspaceGeneration ||
			!(await this.cleanHead(
				placement.cwd,
				placement.commonDirectory,
				placement.pullRequest.headRefOid,
				authority.signal,
			))
		)
			throw new PrReviewCheckoutError("review_preparation_stale");
		const root = await this.source(
			workspace,
			{ workingDirectory: placement.sourceRootRelativePath },
			authority.signal,
		);
		if (root.commonDirectory !== placement.commonDirectory)
			throw new PrReviewCheckoutError("review_preparation_stale");
		const current = await this.target(
			{ ...root, cwd: placement.sourceCwd },
			{ number: String(placement.pullRequest.number) },
			authority.signal,
			placement,
		);
		if (
			current.repository.canonicalId !== placement.repositoryId ||
			current.headRepository.canonicalId !== placement.headRepositoryId ||
			current.remote !== placement.remote ||
			current.pullRequest.url !== placement.pullRequest.url ||
			current.pullRequest.headRefOid !== placement.pullRequest.headRefOid
		)
			throw new PrReviewCheckoutError("review_preparation_stale");
		authority.assertCurrent();
	}

	/** Recover interrupted launches on resume, with the same pre-publication binding as a new attach. */
	async prepareSession(
		authorization: IrohRemoteClientAuthorizationSuccess,
		hello: IrohRemoteHello,
		authority: PrReviewPreparationAuthority,
	): Promise<((writer: SessionWriter) => Promise<void>) | undefined> {
		if (hello.mode !== "conversation") return undefined;
		const sessionId = getResolvedTargetSessionId(hello, authorization);
		if (sessionId === undefined) return undefined;
		let target: { worktreeId?: string; workingDirectory?: string };
		if (hello.conversation.target === "new") {
			target = hello.conversation;
		} else {
			const records = await this.options.stateManager.listWorktrees(authorization.workspace.name);
			const launch = records
				.flatMap((record) => record.prReviewLaunches ?? [])
				.find((entry) => entry.sessionId === sessionId);
			// Completed launches may contain intentional fixes. Only pending admission
			// needs recovery; ordinary resumes must not revalidate checkout cleanliness.
			if (!launch || launch.sessionGeneration !== undefined) return undefined;
			target = {
				worktreeId: launch.placement.worktreeId,
				workingDirectory: launch.placement.sourceRootRelativePath,
			};
		}
		const placement = await this.admit(
			authorization.workspace,
			sessionId,
			target.worktreeId,
			target.workingDirectory,
			authority,
		);
		if (!placement) return undefined;
		for (const capability of ["conversation.control.v1", "worktrees.manage.v1"] as const) {
			if (!hasIrohRemoteRpcCapability(authorization.client.rpcGrant, capability))
				throw new PrReviewPreparationError("review_preparation_failed");
		}
		return (writer) => this.bind(authorization.workspace, writer, placement, authority);
	}

	async admit(
		workspace: IrohRemoteWorkspace,
		sessionId: string,
		worktreeId: string | undefined,
		workingDirectory: string | undefined,
		authority: PrReviewPreparationAuthority,
	): Promise<PrReviewPlacement | undefined> {
		const records = await this.options.stateManager.listWorktrees(workspace.name);
		const launch = records
			.flatMap((record) => record.prReviewLaunches ?? [])
			.find((entry) => entry.sessionId === sessionId);
		if (!launch) return undefined;
		const placement = launch.placement;
		if (
			placement.workspaceName !== workspace.name ||
			placement.worktreeId !== worktreeId ||
			placement.sourceRootRelativePath !== workingDirectory ||
			placement.workspaceGeneration !== authority.workspaceGeneration
		)
			throw new PrReviewCheckoutError("review_preparation_conflict");
		if (!launch.sessionGeneration) await this.validatePlacement(workspace, placement, authority);
		authority.assertCurrent();
		return structuredClone(placement);
	}

	async bind(
		workspace: IrohRemoteWorkspace,
		writer: SessionWriter,
		placement: PrReviewPlacement,
		authority: PrReviewPreparationAuthority,
	): Promise<void> {
		authority.assertCurrent();
		const manager = writer.sessionManager;
		const ref = manager.getSessionRef();
		if (!ref || manager.getCwd() !== placement.cwd) throw new PrReviewCheckoutError("review_preparation_conflict");
		await this.options.stateManager.runWorkspaceWorktreeLifecycle(workspace.name, async ({ worktrees }) => {
			const record = worktrees.find((entry) => entry.id === placement.worktreeId);
			const launch = record?.prReviewLaunches?.find((entry) => entry.sessionId === ref.sessionId);
			if (
				!record ||
				!launch ||
				!isDeepStrictEqual(launch.placement, placement) ||
				(launch.sessionGeneration !== undefined &&
					(launch.sessionGeneration !== ref.sessionGeneration || launch.storeId !== ref.storeId))
			)
				throw new PrReviewCheckoutError("review_preparation_conflict");
			if (launch.sessionGeneration === undefined) await this.validatePlacement(workspace, placement, authority);
			authority.assertCurrent();
			if (!isDeepStrictEqual(manager.getSessionRef(), ref))
				throw new PrReviewCheckoutError("review_preparation_conflict");
			await writer.recordPrReviewBinding(placement);
			authority.assertCurrent();
			return {
				result: undefined,
				worktree: {
					...bindIrohRemoteWorktreeSessionReference(record, ref, getDefaultSessionDirPath(this.options.agentDir)),
					prReviewLaunches: record.prReviewLaunches!.map((entry) =>
						entry === launch
							? { ...entry, sessionGeneration: ref.sessionGeneration, storeId: ref.storeId }
							: entry,
					),
				},
			};
		});
	}
}
