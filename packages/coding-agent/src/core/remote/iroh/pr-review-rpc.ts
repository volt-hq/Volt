import type {
	IssueListErrorCode,
	IssueListRequest,
	IssueListResponse,
	PrReviewPreparationErrorCode,
	PrReviewPrepareRequest,
	PrReviewPrepareResponse,
	PrReviewResolveResponse,
	PrReviewSourceRequest,
	PullRequestListErrorCode,
	PullRequestListRequest,
	PullRequestListResponse,
	PullRequestMergeErrorCode,
	PullRequestMergeRequest,
	PullRequestMergeResponse,
	RepositoryListResponse,
} from "@hansjm10/volt-protocol";

export type {
	IssueListErrorCode,
	IssueListItem,
	IssueListRequest,
	IssueListResponse,
	PrReviewPreparationErrorCode,
	PrReviewPrepareRequest,
	PrReviewPrepareResponse,
	PrReviewPullRequest,
	PrReviewResolveResponse,
	PrReviewSourceRequest,
	PullRequestListErrorCode,
	PullRequestListItem,
	PullRequestListRequest,
	PullRequestListResponse,
	PullRequestMergeErrorCode,
	PullRequestMergeRequest,
	PullRequestMergeResponse,
	RepositoryListResponse,
	WorkspaceRepository,
} from "@hansjm10/volt-protocol";

export interface IrohRemotePrReviewRpcBackend {
	resolvePrReview(workspaceName: string, request: PrReviewSourceRequest): Promise<PrReviewResolveResponse>;
	/** The source repository's open pull requests, to choose one to review; failures throw {@link PullRequestListError}. */
	listPullRequests(workspaceName: string, request: PullRequestListRequest): Promise<PullRequestListResponse>;
	/** The source repository's open issues, to start work from one; failures throw {@link IssueListError}. */
	listIssues(workspaceName: string, request: IssueListRequest): Promise<IssueListResponse>;
	/** The workspace's checkouts on a registered code host, each a `listPullRequests` and `listIssues` source. */
	listRepositories(workspaceName: string): Promise<RepositoryListResponse>;
	/** The host must synchronously fence the grant at each effect and publication boundary. */
	preparePrReview(workspaceName: string, request: PrReviewPrepareRequest): Promise<PrReviewPrepareResponse>;
	/**
	 * Merge an open pull request of the source repository while it is on the named head; failures throw
	 * {@link PullRequestMergeError}. The grant is fenced before the code host is asked, not after: a merge that
	 * happened is reported.
	 */
	mergePullRequest(workspaceName: string, request: PullRequestMergeRequest): Promise<PullRequestMergeResponse>;
}

export class PrReviewPreparationError extends Error {
	readonly code: PrReviewPreparationErrorCode;

	constructor(code: PrReviewPreparationErrorCode, message: string = code) {
		super(message);
		this.name = "PrReviewPreparationError";
		this.code = code;
	}
}

/** A pull request that was not merged, or whose merge is unknown, by the stable code a device sees. */
export class PullRequestMergeError extends Error {
	readonly code: PullRequestMergeErrorCode;

	constructor(code: PullRequestMergeErrorCode = "pull_request_merge_failed") {
		super(code);
		this.name = "PullRequestMergeError";
		this.code = code;
	}
}

/** A failed issue listing, by the stable code a device sees. */
export class IssueListError extends Error {
	readonly code: IssueListErrorCode;

	constructor(code: IssueListErrorCode = "issue_list_failed") {
		super(code);
		this.name = "IssueListError";
		this.code = code;
	}
}

/** A failed pull request listing, by the stable code a device sees. */
export class PullRequestListError extends Error {
	readonly code: PullRequestListErrorCode;

	constructor(code: PullRequestListErrorCode = "pull_request_list_failed") {
		super(code);
		this.name = "PullRequestListError";
		this.code = code;
	}
}
