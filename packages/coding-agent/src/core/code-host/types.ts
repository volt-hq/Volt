export type ReviewCodeHostContextLimitationCode =
	| "api-error"
	| "invalid-api-response"
	| "text-limit"
	| "linked-issue-limit"
	| "discussion-limit"
	| "aggregate-limit";

export interface ReviewCodeHostContextLimitation {
	code: ReviewCodeHostContextLimitationCode;
	source: string;
	count: number;
}

export type ReviewPullRequestReviewState = "draft" | "ready" | "merged" | "closed";
export type ReviewPullRequestMergeability = "mergeable" | "conflicting" | "unknown";
export type ReviewPullRequestCheckState = "passing" | "pending" | "failing" | "none" | "unknown";

export interface ReviewPullRequestAuthor {
	login: string;
	avatarUrl?: string;
}

export interface ReviewPullRequestCheckSummary {
	state: ReviewPullRequestCheckState;
	totalCount: number;
	passedCount: number;
	pendingCount: number;
	failedCount: number;
	neutralCount: number;
	unknownCount: number;
}

export interface ReviewPullRequestIdentity {
	providerId: string;
	number: number;
	title: string;
	body: string;
	url: string;
	baseRefName: string;
	headRefName: string;
	baseRefOid: string;
	headRefOid: string;
	author?: ReviewPullRequestAuthor;
	reviewState?: ReviewPullRequestReviewState;
	mergeability?: ReviewPullRequestMergeability;
	checks?: ReviewPullRequestCheckSummary;
	/** Host epoch milliseconds when mutable pull-request health was observed. */
	observedAt?: number;
}

export interface ReviewCodeHostActor {
	login: string;
	type: string;
}

export interface ReviewCodeHostLinkedIssue {
	id: string;
	repository: string;
	number: number;
	title: string;
	body: string;
	url: string;
	state: string;
	stateReason?: string;
	relationship: "closing" | "manual" | "unknown";
	author?: ReviewCodeHostActor;
	createdAt?: string;
	updatedAt?: string;
}

export interface ReviewCodeHostDiscussionEntry {
	id: string;
	kind: "pr-comment" | "review-summary" | "review-thread-comment" | "linked-issue-comment";
	body: string;
	url?: string;
	author?: ReviewCodeHostActor;
	authorAssociation?: string;
	createdAt?: string;
	updatedAt?: string;
	state?: string;
	commitOid?: string;
	issue?: { repository: string; number: number };
	thread?: {
		id: string;
		isResolved: boolean;
		isOutdated: boolean;
		path?: string;
		line?: number;
		startLine?: number;
		originalLine?: number;
		originalStartLine?: number;
		diffSide?: string;
	};
	diffHunk?: string;
	isMinimized?: boolean;
	minimizedReason?: string;
	replyToId?: string;
}

export interface ReviewCodeHostContextManifest {
	status: "complete" | "incomplete";
	capturedAt: string;
	linkedIssueCount: number;
	discussionEntryCount: number;
	renderedLinkedIssueCount: number;
	renderedDiscussionEntryCount: number;
	renderedBytes: number;
	limitations: ReviewCodeHostContextLimitation[];
	fingerprint: string;
}

export interface ReviewCodeHostContext {
	manifest: ReviewCodeHostContextManifest;
	linkedIssues: ReviewCodeHostLinkedIssue[];
	discussionEntries: ReviewCodeHostDiscussionEntry[];
	rendered: string;
}

export type ReviewCodeHostContextCaptureResult =
	| {
			ok: true;
			pullRequest: ReviewPullRequestIdentity;
			context: ReviewCodeHostContext;
			fetchPlan: PullRequestFetchPlan;
	  }
	| { ok: false; error: string; remoteError?: string };

/** A pull request's identity and fetch plan, captured without its linked issues and discussion. */
export type ReviewCodeHostIdentityCaptureResult =
	| {
			ok: true;
			pullRequest: ReviewPullRequestIdentity;
			fetchPlan: PullRequestFetchPlan;
			context?: undefined;
	  }
	| { ok: false; error: string; remoteError?: string };

export interface ReviewCodeHostContextCaptureOptions {
	cwd: string;
	/** Host-pinned executable for every local Git lookup in a potentially probe-eligible capture. */
	probeGit?: string;
	number?: string;
	/** For numbered lookups only: the remote a prepared review recorded. Without it, the checkout selects one. */
	remote?: string;
	/** Selected PR identity to verify against workspace resolution, never a repository override. */
	expectedUrl?: string;
	maxPullRequestNumber: number;
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}

export interface CodeHostPullRequestSummary {
	number: number;
	title: string;
	url: string;
}

/** The pull request daemon change association linked a conversation to, while the conversation is on its branch. */
export interface CodeHostLinkedPullRequest {
	/** Registered code-host provider id. */
	provider: string;
	/** The base repository's host and provider-defined path, as in `CanonicalCodeHostRepository`. */
	repository: { host: string; path: string };
	number: number;
	title: string;
	/** The local branch the conversation was observed on. */
	branch: string;
}

/** Host-only normalized repository identity. Never project canonicalId to clients. */
export interface CanonicalCodeHostRepository {
	providerId: string;
	host: string;
	/** Provider-defined `/`-separated repository path under `host`, normalized for comparison (GitHub: `owner/name`). */
	path: string;
	canonicalId: string;
}

/** Host-only checkout identity and validated base repository transport; never project transport to clients. */
export interface ResolvedPullRequestCheckout {
	pullRequest: {
		/** Registered code-host provider id. */
		provider: string;
		url: string;
		number: number;
		title: string;
		repository: string;
		headRefName: string;
		headRefOid: string;
	};
	repository: CanonicalCodeHostRepository;
	headRepository: CanonicalCodeHostRepository;
	remote: string;
	remoteUrl: string;
	/** Provider ref in the selected base repository that resolves to the PR head, including for fork PRs. */
	headRef: string;
}

export type ResolvePullRequestCheckoutOptions = Pick<
	ReviewCodeHostContextCaptureOptions,
	"cwd" | "number" | "remote" | "expectedUrl" | "maxPullRequestNumber" | "signal"
>;

export type ResolvePullRequestCheckoutResult =
	| { ok: true; target: ResolvedPullRequestCheckout }
	| { ok: false; error: string; remoteError?: string };

export type CodeHostPullRequestStatus = "open" | "draft" | "merged" | "closed";

/** Bounded exact match retained by daemon Work association state. */
export interface CodeHostPullRequestAssociation {
	providerId: string;
	repository: CanonicalCodeHostRepository;
	headRepository: CanonicalCodeHostRepository;
	number: number;
	title: string;
	status: CodeHostPullRequestStatus;
	headBranch: string;
	matchedHeadOid: string;
}

export type CodeHostPullRequestDiscoveryUnavailableReason =
	| "unsupported_repository"
	| "repository_ambiguous"
	| "not_authenticated"
	| "rate_limited"
	| "network"
	| "timeout"
	| "output_limited"
	| "invalid_response"
	| "provider_error"
	| "cancelled";

export type CodeHostPullRequestDiscoveryOutcome =
	| { state: "resolved"; pullRequest: CodeHostPullRequestAssociation }
	| { state: "none" }
	| { state: "ambiguous" }
	| { state: "unavailable"; reason: CodeHostPullRequestDiscoveryUnavailableReason };

export interface CodeHostPullRequestDiscoveryRequest {
	cwd: string;
	branch: string;
	headOid: string;
	/** Prepared review: the recorded PR's head branch is not the local branch, and its fork may have no remote. */
	review?: { remote: string; repositoryId: string; headRepositoryId: string; number: number };
	signal?: AbortSignal;
}

export interface CodeHostPullRequestDiscoveryProvider {
	readonly id: string;
	discoverPullRequest(request: CodeHostPullRequestDiscoveryRequest): Promise<CodeHostPullRequestDiscoveryOutcome>;
}

/** A pull request into a base repository from a head branch of the requested name, as its provider lists it. */
export interface CodeHostHeadPullRequest {
	number: number;
	/** Unbounded; discovery bounds it. */
	title: string;
	status: CodeHostPullRequestStatus;
	/** The repository the head branch is in: the base repository, or a fork of it. */
	headRepository: CanonicalCodeHostRepository;
	headBranch: string;
	/** The head commit the provider reports, in any case. */
	headOid: string;
}

export interface CodeHostHeadPullRequestListRequest {
	/** The local checkout the head branch was observed in, for a provider CLI. */
	cwd: string;
	/** The base repository whose pull requests are listed; this provider canonicalized it. */
	repository: CanonicalCodeHostRepository;
	/** The head branch name in the head repository. */
	branch: string;
	signal?: AbortSignal;
}

export type CodeHostHeadPullRequestListResult =
	| { ok: true; pullRequests: CodeHostHeadPullRequest[] }
	| { ok: false; reason: CodeHostPullRequestDiscoveryUnavailableReason };

export type CodeHostPullRequestReviewDecision = "approved" | "changes_requested" | "review_required";

/** What a code host names as blocking a merge. */
export type CodeHostPullRequestMergeBlocker =
	| "draft"
	| "conflicts"
	| "behind"
	| "checks_failing"
	| "checks_pending"
	| "changes_requested"
	| "review_required";

/**
 * An open pull request of a base repository, as its provider lists it. Everything past `isDraft` is optional: a
 * provider leaves out what it cannot say.
 */
export interface CodeHostOpenPullRequest {
	number: number;
	title: string;
	/** The pull request's web URL, normalized as `parsePullRequestUrl` returns it. */
	url: string;
	headRefName: string;
	isDraft: boolean;
	/** The author's login. */
	author?: string;
	/** Epoch milliseconds of the pull request's last update. */
	updatedAt?: number;
	/** Epoch milliseconds of when it was opened: what a code host that keeps no last update answers instead. */
	createdAt?: number;
	/** The branch it merges into. */
	baseRefName?: string;
	/** Its head commit, lowercase: what a merge names so that a head that moved since is not merged. */
	headRefOid?: string;
	checks?: ReviewPullRequestCheckSummary;
	/** Where the code host's reviews of it stand; absent when no review is required or given. */
	reviewDecision?: CodeHostPullRequestReviewDecision;
	/** Whether the code host would merge it now; absent when the code host has not said. */
	mergeState?: "ready" | "blocked";
	/** What blocks a `blocked` merge, when the code host names it. */
	mergeBlocker?: CodeHostPullRequestMergeBlocker;
	/**
	 * The ways this pull request may merge, its default first, where its branch allows fewer than the list's
	 * `mergeMethods`; absent when the list's apply.
	 */
	mergeMethods?: CodeHostPullRequestMergeMethod[];
	/** The viewer wrote it. */
	viewerIsAuthor?: boolean;
	/** The viewer's own review is requested. */
	viewerReviewRequested?: boolean;
}

/** The account a provider's credentials on the host act as. */
export interface CodeHostViewer {
	login: string;
	/** The account may merge pull requests in the listed repository; absent when the code host does not say. */
	canMerge?: boolean;
}

export interface CodeHostOpenPullRequestListRequest {
	/** The source checkout whose review remote names the base repository. */
	cwd: string;
	/** Most pull requests to return; more are reported as `truncated`. */
	limit: number;
	signal?: AbortSignal;
}

export type CodeHostOpenPullRequestListResult =
	| {
			ok: true;
			/** The base repository, in the display format of `ResolvedPullRequestCheckout.pullRequest.repository`. */
			repository: string;
			viewer?: CodeHostViewer;
			/** The ways the repository merges a pull request, its default first; absent when the code host did not say. */
			mergeMethods?: CodeHostPullRequestMergeMethod[];
			/** Newest first. */
			pullRequests: CodeHostOpenPullRequest[];
			truncated: boolean;
	  }
	| { ok: false; reason: CodeHostPullRequestDiscoveryUnavailableReason };

export interface CodeHostIssueLabel {
	name: string;
	/** The repository's RGB color as six hex digits without `#`. */
	color?: string;
}

/**
 * An open issue of a repository, as its provider lists it. Everything past `url` is optional: a provider leaves
 * out what it cannot say. Neither the issue's text nor its comments are part of a listing.
 */
export interface CodeHostOpenIssue {
	number: number;
	title: string;
	/** The issue's web URL. */
	url: string;
	/** The author's login. */
	author?: string;
	/** Epoch milliseconds of the issue's last update. */
	updatedAt?: number;
	/** Its labels, as the code host orders them. */
	labels?: CodeHostIssueLabel[];
	/** The logins it is assigned to. */
	assignees?: string[];
	commentCount?: number;
	/** The viewer wrote it. */
	viewerIsAuthor?: boolean;
	/** It is assigned to the viewer. */
	viewerIsAssigned?: boolean;
}

export interface CodeHostOpenIssueListRequest {
	/** The source checkout whose review remote names the repository, as for `listOpenPullRequests`. */
	cwd: string;
	/** Most issues to return; more are reported as `truncated`. */
	limit: number;
	signal?: AbortSignal;
}

export type CodeHostOpenIssueListResult =
	| {
			ok: true;
			/** The repository, in the display format of `listOpenPullRequests`. */
			repository: string;
			viewer?: CodeHostViewer;
			/** Most recently updated first. */
			issues: CodeHostOpenIssue[];
			truncated: boolean;
			/** How many issues the repository has open, when the code host counts them. */
			openCount?: number;
	  }
	/** `issues_disabled`: the repository has issues turned off. */
	| { ok: false; reason: CodeHostPullRequestDiscoveryUnavailableReason | "issues_disabled" };

/** One way a repository merges a pull request: a stable id, and the code host's label for it in title case. */
export interface CodeHostPullRequestMergeMethod {
	id: string;
	label: string;
}

export interface CodeHostPullRequestMergeRequest {
	/** The source checkout whose review remote names the base repository, as for `listOpenPullRequests`. */
	cwd: string;
	number: number;
	/** The `id` of a method `listOpenPullRequests` answered. */
	method: string;
	/** The head commit the caller saw, lowercase: a pull request on any other head is not merged. */
	headRefOid: string;
	signal?: AbortSignal;
}

/**
 * Why a pull request was not merged. `failed` is the only reason after which it may have merged: the code host
 * was asked and its answer was not understood.
 */
export type CodeHostPullRequestMergeFailure =
	| "head_moved"
	| "not_open"
	| "blocked"
	| "method_not_allowed"
	| "not_permitted"
	| "not_authenticated"
	| "unsupported_repository"
	| "cancelled"
	| "failed";

export type CodeHostPullRequestMergeResult =
	/** `repository` is the base repository, in the display format of `listOpenPullRequests`. */
	{ ok: true; repository: string } | { ok: false; reason: CodeHostPullRequestMergeFailure };

/** One already-associated pull request, identified by its base repository and number. */
export interface CodeHostPullRequestStatusTarget {
	/** The base repository's provider-defined path, as in `CanonicalCodeHostRepository.path`. */
	path: string;
	number: number;
}

export interface CodeHostPullRequestStatusRequest {
	/** Neutral working directory for the provider CLI; never a repository checkout. */
	cwd: string;
	host: string;
	pullRequests: readonly CodeHostPullRequestStatusTarget[];
	signal?: AbortSignal;
}

export type CodeHostPullRequestStatusOutcome =
	| { state: "resolved"; status: CodeHostPullRequestStatus; title: string }
	| { state: "unavailable"; reason: CodeHostPullRequestDiscoveryUnavailableReason };

export interface CodeHostPullRequestStatusProvider {
	readonly id: string;
	/** Returns exactly one outcome per requested pull request, in request order. */
	refreshPullRequestStatuses(request: CodeHostPullRequestStatusRequest): Promise<CodeHostPullRequestStatusOutcome[]>;
}

export interface PullRequestFetchRef {
	remoteRef: string;
	localRef: string;
}

/** Ephemeral host-only transport selected during capture, never persisted in review identity. */
export interface PullRequestFetchPlan {
	/** Selected remote name, used to preserve its scoped Git transport settings. */
	remote: string;
	/** Validated fetch URL with Git URL rewrites already applied. */
	remoteUrl: string;
	base: PullRequestFetchRef;
	head: PullRequestFetchRef;
	diffCommand: string;
}

export interface ReviewCodeHostInlineComment {
	/** The finding the comment posts, unique within its review. */
	findingId: string;
	path: string;
	side: "base" | "head";
	startLine: number;
	endLine: number;
	body: string;
}

/** How a code host's CLI is run for one operation. */
export interface CodeHostCommandOptions {
	/** The command that runs the code host's CLI in place of its default, such as `["volt-agent", "gh"]`. */
	command?: readonly string[];
}

export interface ReviewCodeHostPublishRequest extends CodeHostCommandOptions {
	cwd: string;
	/** The published review run: a provider that posts a review in parts recognizes the parts it already posted by it. */
	runId: string;
	pullRequest: ReviewPullRequestIdentity;
	/** The commit the review read the base side of the diff from: the merge base of the pull request's base and head. */
	mergeBaseCommit?: string;
	body: string;
	comments: ReviewCodeHostInlineComment[];
}

export interface ReviewCodeHostPublishResult {
	reviewId?: number;
	url?: string;
}

/**
 * What a code host calls its things, in title case, for a client that labels them as the provider does. A term
 * left out takes its value in `DEFAULT_CODE_HOST_TERMS`.
 */
export interface CodeHostTerms {
	pullRequest: string;
	pullRequests: string;
	/** Written directly before a pull request number, such as `#`. */
	pullRequestPrefix: string;
	/** What a pull request still awaiting its outcome is, such as `Open`. */
	open: string;
	check: string;
	checks: string;
	/** The verb for landing a pull request, such as `Merge`. */
	merge: string;
	/** What a pull request that landed is, such as `Merged`. */
	merged: string;
	/** What it tracks work to be done as, such as `Issue`. */
	issue: string;
	issues: string;
	/** Written directly before an issue number, such as `#`. */
	issuePrefix: string;
}

/** Pure identity rules for persisted pull request data; must not load provider CLIs or transports. */
export interface CodeHostIdentity {
	readonly id: string;
	readonly displayName: string;
	readonly terms?: Readonly<Partial<CodeHostTerms>>;
	/** Hosts trusted to serve pull request author avatars in addition to the pull request host. */
	readonly avatarHosts?: readonly string[];
	/** The pull request a web URL of this provider names, with the URL normalized; undefined for any other URL. */
	parsePullRequestUrl(url: string): { url: string; number: number } | undefined;
	/**
	 * The normalized web URL of pull request `number` in a repository this provider canonicalized (its host and
	 * path), as `parsePullRequestUrl` returns it; undefined when the repository is not one of this provider's.
	 */
	pullRequestUrl(repository: { host: string; path: string }, number: number): string | undefined;
	/** Host-only consistency check for a persisted checkout identity this provider produced. */
	isCanonicalPullRequestCheckout(
		pullRequest: ResolvedPullRequestCheckout["pullRequest"],
		repositoryId: string,
		headRepositoryId: string,
	): boolean;
}

export interface CodeHostProvider extends CodeHostIdentity {
	/** Parse a credential-free remote URL this provider serves; null selects another provider. */
	canonicalizeRemoteUrl(url: string): CanonicalCodeHostRepository | null;
	probeCurrentPullRequest(cwd: string, signal?: AbortSignal): Promise<CodeHostPullRequestSummary | undefined>;
	resolvePullRequestCheckout(options: ResolvePullRequestCheckoutOptions): Promise<ResolvePullRequestCheckoutResult>;
	capturePullRequestContext(options: ReviewCodeHostContextCaptureOptions): Promise<ReviewCodeHostContextCaptureResult>;
	/**
	 * The pull request's identity and fetch plan only: no linked issues, comments, reviews, or threads are read,
	 * so a snapshot of it carries no code-host context. For a review engine that never reads that text.
	 */
	capturePullRequestIdentity(
		options: ReviewCodeHostContextCaptureOptions,
	): Promise<ReviewCodeHostIdentityCaptureResult>;
	verifyPullRequestHead(
		cwd: string,
		pullRequest: ReviewPullRequestIdentity,
		options?: CodeHostCommandOptions,
	): Promise<void>;
	publishPullRequestReview(request: ReviewCodeHostPublishRequest): Promise<ReviewCodeHostPublishResult>;
	/**
	 * Daemon change association: every pull request in the base repository, open or not, whose head branch has the
	 * requested name. Shared discovery selects the head repository and matches the head commit.
	 */
	listPullRequestsForHeadBranch?(
		request: CodeHostHeadPullRequestListRequest,
	): Promise<CodeHostHeadPullRequestListResult>;
	/**
	 * The open pull requests of the repository a numbered `resolvePullRequestCheckout` in the same checkout
	 * resolves in, so every listed number resolves there, with what the code host says of each.
	 */
	listOpenPullRequests?(request: CodeHostOpenPullRequestListRequest): Promise<CodeHostOpenPullRequestListResult>;
	/**
	 * Merge an open pull request of the repository `listOpenPullRequests` lists in the same checkout, as the
	 * account the host is signed in as. It merges only a pull request that is still on the named head and that
	 * the code host itself reports ready: credentials that could override a branch's rules do not.
	 */
	mergePullRequest?(request: CodeHostPullRequestMergeRequest): Promise<CodeHostPullRequestMergeResult>;
	/**
	 * The open issues of the repository `listOpenPullRequests` lists in the same checkout, most recently updated
	 * first. A listing names each issue; it does not carry what the issue says.
	 */
	listOpenIssues?(request: CodeHostOpenIssueListRequest): Promise<CodeHostOpenIssueListResult>;
	/** Daemon change status refresh for pull requests this provider associated. */
	refreshPullRequestStatuses?(request: CodeHostPullRequestStatusRequest): Promise<CodeHostPullRequestStatusOutcome[]>;
}
