import { type Static, Type } from "typebox";
import { openStringEnum, stringEnum } from "./helpers.ts";
import { RpcEpochMillisecondsSchema, RpcSafeNonNegativeIntegerSchema } from "./primitives.ts";
import { RPC_GIT_CONTEXT_OID_PATTERN } from "./wire-limits.ts";

export const RPC_PR_REVIEW_ERROR_CODES = [
	"review_preparation_failed",
	"review_preparation_stale",
	"review_preparation_conflict",
	"worktree_limit_reached",
] as const;
export type PrReviewPreparationErrorCode = (typeof RPC_PR_REVIEW_ERROR_CODES)[number];

/**
 * Why a `pull_requests` query failed, as its `query_error` message:
 * - `pull_request_list_unsupported`: the source's remote is not one a code-host provider lists pull requests for.
 * - `pull_request_list_not_authenticated`: the host's code-host credentials are missing or rejected.
 * - `pull_request_list_failed`: any other failure.
 */
export const RPC_PULL_REQUEST_LIST_ERROR_CODES = [
	"pull_request_list_unsupported",
	"pull_request_list_not_authenticated",
	"pull_request_list_failed",
] as const;
export type PullRequestListErrorCode = (typeof RPC_PULL_REQUEST_LIST_ERROR_CODES)[number];

/**
 * Why an `issues` query failed, as its `query_error` message:
 * - `issue_list_unsupported`: the source's remote is not one a code-host provider lists issues for.
 * - `issue_list_disabled`: the repository has issues turned off.
 * - `issue_list_not_authenticated`: the host's code-host credentials are missing or rejected.
 * - `issue_list_failed`: any other failure.
 */
export const RPC_ISSUE_LIST_ERROR_CODES = [
	"issue_list_unsupported",
	"issue_list_disabled",
	"issue_list_not_authenticated",
	"issue_list_failed",
] as const;
export type IssueListErrorCode = (typeof RPC_ISSUE_LIST_ERROR_CODES)[number];

/**
 * Why a `merge_pull_request` intent failed, as its rejection message:
 * - `pull_request_merge_head_moved`: the pull request's head is no longer the commit the client named.
 * - `pull_request_merge_not_open`: it is already merged or closed, or the number names no pull request.
 * - `pull_request_merge_blocked`: the code host would not merge it now (checks, reviews, conflicts, a merge queue).
 * - `pull_request_merge_method_not_allowed`: the repository does not merge that way.
 * - `pull_request_merge_not_permitted`: the account the host is signed in as may not merge there.
 * - `pull_request_merge_not_authenticated`: the host's code-host credentials are missing or rejected.
 * - `pull_request_merge_unsupported`: no provider merges pull requests for the source's remote.
 * - `pull_request_merge_failed`: any other failure; whether it merged is unknown, so list again before retrying.
 */
export const RPC_PULL_REQUEST_MERGE_ERROR_CODES = [
	"pull_request_merge_head_moved",
	"pull_request_merge_not_open",
	"pull_request_merge_blocked",
	"pull_request_merge_method_not_allowed",
	"pull_request_merge_not_permitted",
	"pull_request_merge_not_authenticated",
	"pull_request_merge_unsupported",
	"pull_request_merge_failed",
] as const;
export type PullRequestMergeErrorCode = (typeof RPC_PULL_REQUEST_MERGE_ERROR_CODES)[number];

/** Most pull requests one `pull_requests` answer carries. */
export const PULL_REQUEST_LIST_MAX_ITEMS = 50;

/** Most issues one `issues` answer carries: a repository often has more open issues than open pull requests. */
export const ISSUE_LIST_MAX_ITEMS = 100;
/** Most labels one listed issue carries. */
export const ISSUE_LABEL_MAX_ITEMS = 20;
/** Most assignees one listed issue carries. */
export const ISSUE_ASSIGNEE_MAX_ITEMS = 10;

/** Most repositories one `repositories` answer carries. */
export const REPOSITORY_LIST_MAX_ITEMS = 32;

/** Most base branches one `review_refs` answer carries. */
export const REVIEW_REFS_BASE_BRANCH_MAX_ITEMS = 50;
/** Most commits one `review_refs` answer carries: the recent ones a commit review is chosen from. */
export const REVIEW_REFS_COMMIT_MAX_ITEMS = 30;

// JavaScript's $ also matches before a final newline; the lookahead requires actual end of input.
const workspaceName = Type.String({
	minLength: 1,
	maxLength: 255,
	pattern: "^[^\\u0000-\\u001f\\u007f]+$(?![\\s\\S])",
});
const sessionId = Type.String({ minLength: 1, maxLength: 128, pattern: "^[a-z0-9_-]{1,128}$(?![\\s\\S])" });
const worktreeId = Type.String({ minLength: 1, maxLength: 64, pattern: "^[a-z0-9][a-z0-9._-]{0,63}$(?![\\s\\S])" });
const workingDirectory = Type.String({
	minLength: 1,
	maxLength: 4096,
	pattern:
		"^(?![A-Za-z]:)(?!.*(?:^|/)(?:\\.{1,2}|\\.[gG][iI][tT])(?:/|$))[^/\\\\\\u0000-\\u001f\\u007f]+(?:/[^/\\\\\\u0000-\\u001f\\u007f]+)*$(?![\\s\\S])",
});
// Canonical positive decimal, bounded to the provider's signed 32-bit PR number domain.
const number = Type.String({
	minLength: 1,
	maxLength: 10,
	pattern:
		"^(?:[1-9][0-9]{0,8}|1[0-9]{9}|20[0-9]{8}|21[0-3][0-9]{7}|214[0-6][0-9]{6}|2147[0-3][0-9]{5}|21474[0-7][0-9]{4}|214748[0-2][0-9]{3}|2147483[0-5][0-9]{2}|21474836[0-3][0-9]|214748364[0-7])$(?![\\s\\S])",
});
const headRefOid = Type.String({ maxLength: 64, pattern: `${RPC_GIT_CONTEXT_OID_PATTERN}(?![\\s\\S])` });
const url = Type.String({ minLength: 1, maxLength: 2048, pattern: "^https://[^\\s]+$(?![\\s\\S])" });
// Registered code-host provider id, e.g. "github".
const provider = Type.String({ minLength: 1, maxLength: 64, pattern: "^[^\\s\\x00-\\x1f\\x7f]+$(?![\\s\\S])" });
/** Non-empty display text without control characters. */
const displayText = (maxLength: number) =>
	Type.String({ minLength: 1, maxLength, pattern: "^[^\\u0000-\\u001f\\u007f]+$(?![\\s\\S])" });
const repositorySource = {
	workingDirectory: Type.Optional(workingDirectory),
	sourceWorktreeId: Type.Optional(worktreeId),
};
const sourceProperties = { ...repositorySource, number: Type.Optional(number) };
const sourceOptions = {
	additionalProperties: false,
	not: { required: ["workingDirectory", "sourceWorktreeId"] },
};

export const RpcPrReviewSourceRequestSchema = Type.Object(sourceProperties, sourceOptions);
export const RpcPrReviewExpectedPullRequestSchema = Type.Object({ url, headRefOid }, { additionalProperties: false });
export const RpcPrReviewPrepareRequestSchema = Type.Object(
	{
		...sourceProperties,
		sessionId,
		expectedPullRequest: RpcPrReviewExpectedPullRequestSchema,
	},
	sourceOptions,
);
export const RpcPrReviewPullRequestSchema = Type.Object(
	{
		provider,
		url,
		number: Type.Integer({ minimum: 1, maximum: 2147483647 }),
		title: Type.String({ maxLength: 512 }),
		repository: Type.String({ minLength: 1, maxLength: 256 }),
		headRefName: Type.String({ minLength: 1, maxLength: 1024 }),
		headRefOid,
	},
	{ additionalProperties: false },
);
export const RpcResolvePrReviewResponseSchema = Type.Object(
	{ workspaceName, pullRequest: RpcPrReviewPullRequestSchema },
	{ additionalProperties: false },
);
/** Written directly before a number, such as `#`. */
const numberPrefix = Type.String({
	minLength: 1,
	maxLength: 4,
	pattern: "^[^\\s\\u0000-\\u001f\\u007f]+$(?![\\s\\S])",
});
/**
 * What a code host calls its things, in title case, so a client labels them as that provider does. A client
 * lowercases a term it writes inside a sentence.
 */
export const RpcCodeHostTermsSchema = Type.Object(
	{
		pullRequest: displayText(48),
		pullRequests: displayText(48),
		/** Written directly before a pull request number, such as `#`. */
		pullRequestPrefix: numberPrefix,
		/** What a pull request still awaiting its outcome is, such as `Open`. */
		open: displayText(48),
		check: displayText(48),
		checks: displayText(48),
		/** The verb for landing a pull request, such as `Merge`. */
		merge: displayText(48),
		/** What a pull request that landed is, such as `Merged`. */
		merged: displayText(48),
		/** What it tracks work to be done as, such as `Issue`. */
		issue: displayText(48),
		issues: displayText(48),
		/** Written directly before an issue number, such as `#`. */
		issuePrefix: numberPrefix,
	},
	{ additionalProperties: false },
);
/** The code host serving a repository: its display name and vocabulary. */
export const RpcCodeHostSchema = Type.Object(
	{ name: displayText(64), terms: RpcCodeHostTermsSchema },
	{ additionalProperties: false },
);
/** The checks of a pull request's head commit, counted by outcome. */
export const RpcPullRequestChecksSchema = Type.Object(
	{
		state: stringEnum(["passing", "pending", "failing", "none", "unknown"]),
		totalCount: RpcSafeNonNegativeIntegerSchema,
		passedCount: RpcSafeNonNegativeIntegerSchema,
		pendingCount: RpcSafeNonNegativeIntegerSchema,
		failedCount: RpcSafeNonNegativeIntegerSchema,
		neutralCount: RpcSafeNonNegativeIntegerSchema,
		unknownCount: RpcSafeNonNegativeIntegerSchema,
	},
	{ additionalProperties: false },
);
/** What a code host names as blocking a merge. */
export const RPC_PULL_REQUEST_MERGE_BLOCKERS = [
	"draft",
	"conflicts",
	"behind",
	"checks_failing",
	"checks_pending",
	"changes_requested",
	"review_required",
] as const;
/** Most merge methods one `pull_requests` answer, or one of its pull requests, carries. */
export const PULL_REQUEST_MERGE_METHOD_MAX_ITEMS = 8;
/** One way a repository merges a pull request: the id a `merge_pull_request` names, and the code host's label for it. */
export const RpcPullRequestMergeMethodSchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 32, pattern: "^[a-z][a-z0-9_]*$(?![\\s\\S])" }),
		/** In title case, such as `Squash and Merge`. */
		label: displayText(64),
	},
	{ additionalProperties: false },
);
export const RpcPullRequestListRequestSchema = Type.Object(repositorySource, sourceOptions);
export const RpcPullRequestListItemSchema = Type.Object(
	{
		number: Type.Integer({ minimum: 1, maximum: 2147483647 }),
		title: displayText(512),
		url,
		headRefName: displayText(1024),
		isDraft: Type.Boolean(),
		/** The author's login on the code host, or their name where the code host has no logins. */
		author: Type.Optional(displayText(256)),
		updatedAt: Type.Optional(RpcEpochMillisecondsSchema),
		/** When it was opened: what a code host that keeps no last update answers instead of `updatedAt`. */
		createdAt: Type.Optional(RpcEpochMillisecondsSchema),
		/** The branch it merges into. */
		baseRefName: Type.Optional(displayText(1024)),
		/** Its head commit: what a `merge_pull_request` names so that a head that moved since is not merged. */
		headRefOid: Type.Optional(headRefOid),
		checks: Type.Optional(RpcPullRequestChecksSchema),
		/** Where the code host's reviews of it stand; absent when no review is required or given. */
		reviewDecision: Type.Optional(stringEnum(["approved", "changes_requested", "review_required"])),
		/** Whether the code host would merge it now; absent when the code host has not said. */
		mergeState: Type.Optional(stringEnum(["ready", "blocked"])),
		/** What blocks a `blocked` merge, when the code host names it. */
		mergeBlocker: Type.Optional(openStringEnum(RPC_PULL_REQUEST_MERGE_BLOCKERS)),
		/**
		 * The ways this pull request may merge, its default first, where its branch allows fewer than the answer's
		 * `mergeMethods`. Absent when the answer's apply, and whenever the answer carries none.
		 */
		mergeMethods: Type.Optional(
			Type.Array(RpcPullRequestMergeMethodSchema, { maxItems: PULL_REQUEST_MERGE_METHOD_MAX_ITEMS }),
		),
		/** The viewer wrote it. */
		viewerIsAuthor: Type.Optional(Type.Boolean()),
		/** The viewer's own review is requested; a request to a team the viewer is in does not count. */
		viewerReviewRequested: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
/** The account the host is signed in to the code host as. */
export const RpcCodeHostViewerSchema = Type.Object(
	{
		login: displayText(256),
		/** The account may merge pull requests in the repository; absent when the code host does not say. */
		canMerge: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export const RpcListPullRequestsResponseSchema = Type.Object(
	{
		workspaceName,
		provider,
		codeHost: RpcCodeHostSchema,
		/** The base repository, in the display format of `pr_review`'s `pullRequest.repository`. */
		repository: Type.String({ minLength: 1, maxLength: 256 }),
		viewer: Type.Optional(RpcCodeHostViewerSchema),
		/**
		 * The ways the repository merges a pull request, the code host's default first. Absent when this client
		 * cannot merge there through the host: its grant lacks `code_host.write.v1`, the provider does not merge
		 * through the host, or the code host did not say. A pull request whose branch allows fewer carries its own.
		 */
		mergeMethods: Type.Optional(
			Type.Array(RpcPullRequestMergeMethodSchema, { maxItems: PULL_REQUEST_MERGE_METHOD_MAX_ITEMS }),
		),
		/** Newest first, as the code host orders them. */
		pullRequests: Type.Array(RpcPullRequestListItemSchema, { maxItems: PULL_REQUEST_LIST_MAX_ITEMS }),
		/** More open pull requests exist than the list carries. */
		truncated: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export const RpcIssueListRequestSchema = Type.Object(repositorySource, sourceOptions);
const issueLabel = Type.Object(
	{
		name: displayText(128),
		/** The repository's RGB color, without a leading `#`. */
		color: Type.Optional(Type.String({ minLength: 6, maxLength: 6, pattern: "^[0-9a-fA-F]{6}$" })),
	},
	{ additionalProperties: false },
);
export const RpcIssueListItemSchema = Type.Object(
	{
		number: Type.Integer({ minimum: 1, maximum: 2147483647 }),
		title: displayText(512),
		url,
		/** The author's login on the code host. */
		author: Type.Optional(displayText(256)),
		updatedAt: Type.Optional(RpcEpochMillisecondsSchema),
		/** Its labels, as the code host orders them. */
		labels: Type.Optional(Type.Array(issueLabel, { maxItems: ISSUE_LABEL_MAX_ITEMS })),
		/** The logins it is assigned to. */
		assignees: Type.Optional(Type.Array(displayText(256), { maxItems: ISSUE_ASSIGNEE_MAX_ITEMS })),
		commentCount: Type.Optional(RpcSafeNonNegativeIntegerSchema),
		/** The viewer wrote it. */
		viewerIsAuthor: Type.Optional(Type.Boolean()),
		/** It is assigned to the viewer. */
		viewerIsAssigned: Type.Optional(Type.Boolean()),
	},
	{ additionalProperties: false },
);
export const RpcListIssuesResponseSchema = Type.Object(
	{
		workspaceName,
		provider,
		codeHost: RpcCodeHostSchema,
		/** The repository, in the display format of `pull_requests`' `repository`. */
		repository: Type.String({ minLength: 1, maxLength: 256 }),
		viewer: Type.Optional(RpcCodeHostViewerSchema),
		/** Most recently updated first. Neither an issue's text nor its comments are listed. */
		issues: Type.Array(RpcIssueListItemSchema, { maxItems: ISSUE_LIST_MAX_ITEMS }),
		/** More open issues exist than the list carries. */
		truncated: Type.Boolean(),
		/** How many issues the repository has open, when the code host counts them. */
		openCount: Type.Optional(RpcSafeNonNegativeIntegerSchema),
	},
	{ additionalProperties: false },
);
/** Merge one open pull request of the source repository, only while `headRefOid` is still its head. */
export const RpcMergePullRequestRequestSchema = Type.Object(
	{
		...repositorySource,
		number,
		/** The `id` of one of the `mergeMethods` a `pull_requests` answer listed. */
		method: RpcPullRequestMergeMethodSchema.properties.id,
		headRefOid,
	},
	sourceOptions,
);
export const RpcMergePullRequestResponseSchema = Type.Object(
	{
		workspaceName,
		/** The base repository, in the display format of `pull_requests`' `repository`. */
		repository: Type.String({ minLength: 1, maxLength: 256 }),
		number: Type.Integer({ minimum: 1, maximum: 2147483647 }),
		merged: Type.Literal(true),
	},
	{ additionalProperties: false },
);
/** A checkout in a workspace whose review remote names a repository on a registered code host. */
export const RpcWorkspaceRepositorySchema = Type.Object(
	{
		/**
		 * The checkout's folder under the workspace root, as a `pull_requests` or `issues` source; absent for the
		 * root itself.
		 */
		workingDirectory: Type.Optional(workingDirectory),
		provider,
		codeHost: RpcCodeHostSchema,
		/** The repository, in the display format of `pull_requests`' `repository`. */
		repository: Type.String({ minLength: 1, maxLength: 256 }),
		/** What the provider serves for it. */
		capabilities: Type.Object(
			{ pullRequests: Type.Boolean(), issues: Type.Boolean() },
			{ additionalProperties: false },
		),
	},
	{ additionalProperties: false },
);
export const RpcListRepositoriesResponseSchema = Type.Object(
	{
		workspaceName,
		/** The workspace root first, then its folders by name; each repository once. */
		repositories: Type.Array(RpcWorkspaceRepositorySchema, { maxItems: REPOSITORY_LIST_MAX_ITEMS }),
		/** The workspace has more folders or repositories than the answer covers. */
		truncated: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export const RpcReviewRefsRequestSchema = Type.Object(repositorySource, sourceOptions);
/** A commit as the `review` intent completes `ref` with it. */
const reviewRefsCommit = Type.Object(
	{
		/** Abbreviated: what a `review` takes as its `ref`. */
		sha: Type.String({ minLength: 1, maxLength: 64, pattern: "^[0-9a-f]+$(?![\\s\\S])" }),
		/** Absent when the commit has none. */
		subject: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
		/** Git's relative text, such as `2 days ago`. */
		date: Type.Optional(Type.String({ minLength: 1, maxLength: 80 })),
	},
	{ additionalProperties: false },
);
export const RpcReviewRefsResponseSchema = Type.Object(
	{
		workspaceName,
		/** In the order the `review` intent completes `base` with; empty for a folder outside Git. */
		baseBranches: Type.Array(displayText(80), { maxItems: REVIEW_REFS_BASE_BRANCH_MAX_ITEMS }),
		/**
		 * The most recent commits, newest first. Empty without `conversation.control.v1`, in a project the host does
		 * not trust, before a repository's first commit, and outside Git.
		 */
		commits: Type.Array(reviewRefsCommit, { maxItems: REVIEW_REFS_COMMIT_MAX_ITEMS }),
		/** More base branches exist than the list carries. */
		truncated: Type.Boolean(),
	},
	{ additionalProperties: false },
);
export const RpcPreparePrReviewResponseSchema = Type.Object(
	{
		workspaceName,
		sessionId,
		worktreeId,
		workingDirectory: Type.Optional(workingDirectory),
		pullRequest: RpcPrReviewPullRequestSchema,
		disposition: stringEnum(["created", "reused"]),
	},
	{ additionalProperties: false },
);

export type PrReviewSourceRequest = Static<typeof RpcPrReviewSourceRequestSchema>;
export type PrReviewPrepareRequest = Static<typeof RpcPrReviewPrepareRequestSchema>;
export type PrReviewPullRequest = Static<typeof RpcPrReviewPullRequestSchema>;
export type PrReviewResolveResponse = Static<typeof RpcResolvePrReviewResponseSchema>;
export type PrReviewPrepareResponse = Static<typeof RpcPreparePrReviewResponseSchema>;
export type PullRequestListRequest = Static<typeof RpcPullRequestListRequestSchema>;
export type PullRequestListItem = Static<typeof RpcPullRequestListItemSchema>;
export type PullRequestListResponse = Static<typeof RpcListPullRequestsResponseSchema>;
export type PullRequestMergeBlocker = (typeof RPC_PULL_REQUEST_MERGE_BLOCKERS)[number];
export type PullRequestMergeMethod = Static<typeof RpcPullRequestMergeMethodSchema>;
export type PullRequestMergeRequest = Static<typeof RpcMergePullRequestRequestSchema>;
export type PullRequestMergeResponse = Static<typeof RpcMergePullRequestResponseSchema>;
export type IssueListRequest = Static<typeof RpcIssueListRequestSchema>;
export type IssueListItem = Static<typeof RpcIssueListItemSchema>;
export type IssueListResponse = Static<typeof RpcListIssuesResponseSchema>;
export type CodeHostDescription = Static<typeof RpcCodeHostSchema>;
export type WorkspaceRepository = Static<typeof RpcWorkspaceRepositorySchema>;
export type RepositoryListResponse = Static<typeof RpcListRepositoriesResponseSchema>;
export type ReviewRefsRequest = Static<typeof RpcReviewRefsRequestSchema>;
export type ReviewRefsResponse = Static<typeof RpcReviewRefsResponseSchema>;
