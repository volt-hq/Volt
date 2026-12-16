import { sleep } from "../../utils/sleep.ts";
import { type GitHubCliResult, runGitHubCli } from "./github-cli.ts";
import { checkSummaryOf } from "./github-cli-context.ts";
import { canonicalizeGitHubRemoteUrl, unavailableReason } from "./github-cli-discovery.ts";
import { isReviewHeadRefName, resolveReviewRemoteRepository } from "./github-cli-review-target.ts";
import { parseGitHubPullRequestUrl } from "./github-identity.ts";
import { selectNumberedReviewRemote } from "./review-remote.ts";
import type {
	CodeHostOpenPullRequest,
	CodeHostOpenPullRequestListRequest,
	CodeHostOpenPullRequestListResult,
	CodeHostPullRequestDiscoveryUnavailableReason,
	CodeHostPullRequestMergeBlocker,
	CodeHostPullRequestMergeMethod,
	CodeHostPullRequestReviewDecision,
	CodeHostViewer,
	ReviewPullRequestCheckSummary,
} from "./types.ts";

const MAX_PULL_REQUEST_NUMBER = 2_147_483_647;
const MAX_OPEN_LIST_LIMIT = 100;
const MAX_TITLE_CHARS = 512;
const MAX_LOGIN_CHARS = 256;
const MAX_REF_CHARS = 1024;
const MAX_CHECK_COUNT = 1_000_000;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const COMMIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
/** GitHub computes mergeability on demand: the first read of a pull request often says it does not know yet. */
export const MERGEABILITY_RETRY_DELAY_MS = 1_200;

/**
 * The ways GitHub merges a pull request, in the order its own menu lists them: the id a merge names, the
 * repository setting that allows it, GitHub's `PullRequestMergeMethod`, and its label.
 */
export const GITHUB_MERGE_METHODS = [
	{ id: "merge", setting: "mergeCommitAllowed", graphql: "MERGE", label: "Create a Merge Commit" },
	{ id: "squash", setting: "squashMergeAllowed", graphql: "SQUASH", label: "Squash and Merge" },
	{ id: "rebase", setting: "rebaseMergeAllowed", graphql: "REBASE", label: "Rebase and Merge" },
] as const;
/** The repository fields {@link gitHubMergeMethods} reads. */
export const GITHUB_MERGE_SETTING_FIELDS = "mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed";

// Check counts by state keep the answer small: one node per check would be thousands for a busy repository.
const OPEN_LIST_QUERY = `query VoltOpenPullRequests($owner: String!, $name: String!, $first: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    viewerPermission viewerDefaultMergeMethod ${GITHUB_MERGE_SETTING_FIELDS}
    pullRequests(states: OPEN, first: $first, orderBy: { field: CREATED_AT, direction: DESC }) {
      totalCount
      nodes {
        number title url isDraft headRefName headRefOid baseRefName updatedAt
        author { login }
        reviewDecision mergeable mergeStateStatus viewerDidAuthor
        reviewRequests(first: 20) {
          nodes { requestedReviewer { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } } }
        }
        statusCheckRollup {
          contexts {
            totalCount
            checkRunCountsByState { state count }
            statusContextCountsByState { state count }
          }
        }
      }
    }
  }
}`;

const PASSED_CHECK_STATES = new Set(["SUCCESS"]);
const NEUTRAL_CHECK_STATES = new Set(["NEUTRAL", "SKIPPED"]);
const PENDING_CHECK_STATES = new Set(["EXPECTED", "IN_PROGRESS", "PENDING", "QUEUED", "WAITING"]);
const FAILED_CHECK_STATES = new Set([
	"ACTION_REQUIRED",
	"CANCELLED",
	"ERROR",
	"FAILURE",
	"STALE",
	"STARTUP_FAILURE",
	"TIMED_OUT",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDisplayText(value: unknown, maxChars: number): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= maxChars && !CONTROL_CHARACTER.test(value);
}

function isCount(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_CHECK_COUNT;
}

/** The checks of a head commit from GitHub's counts by state; undefined when the counts are not coherent. */
function checkSummary(rollup: unknown): ReviewPullRequestCheckSummary | undefined {
	const contexts = isRecord(rollup) ? rollup.contexts : undefined;
	if (!isRecord(contexts) || !isCount(contexts.totalCount)) return undefined;
	const counts = { passedCount: 0, pendingCount: 0, failedCount: 0, neutralCount: 0 };
	for (const group of [contexts.checkRunCountsByState, contexts.statusContextCountsByState]) {
		if (!Array.isArray(group)) return undefined;
		for (const entry of group) {
			if (!isRecord(entry) || typeof entry.state !== "string" || !isCount(entry.count)) return undefined;
			if (PASSED_CHECK_STATES.has(entry.state)) counts.passedCount += entry.count;
			else if (NEUTRAL_CHECK_STATES.has(entry.state)) counts.neutralCount += entry.count;
			else if (PENDING_CHECK_STATES.has(entry.state)) counts.pendingCount += entry.count;
			else if (FAILED_CHECK_STATES.has(entry.state)) counts.failedCount += entry.count;
		}
	}
	// A state not named above (a completed run without a conclusion, or a new one) is counted as unknown.
	const unknownCount =
		contexts.totalCount - counts.passedCount - counts.pendingCount - counts.failedCount - counts.neutralCount;
	return unknownCount < 0 ? undefined : checkSummaryOf({ ...counts, unknownCount });
}

function reviewDecision(value: unknown): CodeHostPullRequestReviewDecision | undefined {
	if (value === "APPROVED") return "approved";
	if (value === "CHANGES_REQUESTED") return "changes_requested";
	return value === "REVIEW_REQUIRED" ? "review_required" : undefined;
}

/**
 * The merge methods a repository's settings allow, the viewer's default first; undefined when GitHub answered
 * none of the settings.
 */
export function gitHubMergeMethods(repository: Record<string, unknown>): CodeHostPullRequestMergeMethod[] | undefined {
	if (GITHUB_MERGE_METHODS.every((method) => typeof repository[method.setting] !== "boolean")) return undefined;
	const allowed = GITHUB_MERGE_METHODS.filter((method) => repository[method.setting] === true);
	const preferred = allowed.find((method) => method.graphql === repository.viewerDefaultMergeMethod);
	return [...(preferred ? [preferred] : []), ...allowed.filter((method) => method !== preferred)].map(
		({ id, label }) => ({ id, label }),
	);
}

/** Whether GitHub would merge the pull request now, and what it names as in the way. */
export function mergeStanding(
	item: Record<string, unknown>,
	decision: CodeHostPullRequestReviewDecision | undefined,
	checks: ReviewPullRequestCheckSummary | undefined,
): Pick<CodeHostOpenPullRequest, "mergeState" | "mergeBlocker"> {
	const blocked = (mergeBlocker?: CodeHostPullRequestMergeBlocker) => ({
		mergeState: "blocked" as const,
		...(mergeBlocker === undefined ? {} : { mergeBlocker }),
	});
	if (item.isDraft === true) return blocked("draft");
	if (item.mergeable === "CONFLICTING" || item.mergeStateStatus === "DIRTY") return blocked("conflicts");
	switch (item.mergeStateStatus) {
		case "BEHIND":
			return blocked("behind");
		case "BLOCKED":
			// GitHub does not say which rule blocks; name the one the pull request visibly fails.
			if (decision === "changes_requested" || decision === "review_required") return blocked(decision);
			if (checks?.state === "failing") return blocked("checks_failing");
			return checks?.state === "pending" ? blocked("checks_pending") : blocked();
		// UNSTABLE merges with a failing or pending check that no rule requires.
		case "CLEAN":
		case "HAS_HOOKS":
		case "UNSTABLE":
			return { mergeState: "ready" };
		default:
			return {};
	}
}

function viewerOf(data: Record<string, unknown>, repository: Record<string, unknown>): CodeHostViewer | undefined {
	const login = isRecord(data.viewer) ? data.viewer.login : undefined;
	if (!isDisplayText(login, MAX_LOGIN_CHARS)) return undefined;
	const permission = repository.viewerPermission;
	// An installation token has no permission level here; leave the question open for it.
	return typeof permission === "string"
		? { login, canMerge: permission === "ADMIN" || permission === "MAINTAIN" || permission === "WRITE" }
		: { login };
}

function isReviewRequestedFrom(login: string, requests: unknown): boolean | undefined {
	const nodes = isRecord(requests) ? requests.nodes : undefined;
	if (!Array.isArray(nodes)) return undefined;
	const expected = login.toLowerCase();
	return nodes.some((node) => {
		const reviewer = isRecord(node) ? node.requestedReviewer : undefined;
		return isRecord(reviewer) && typeof reviewer.login === "string" && reviewer.login.toLowerCase() === expected;
	});
}

interface Listing {
	answer: Extract<CodeHostOpenPullRequestListResult, { ok: true }>;
	/** GitHub has not finished computing whether some listed pull request can merge. */
	mergeabilityPending: boolean;
}

function parseListing(
	data: unknown,
	base: { repository: string; path: string },
	limit: number,
	complete: boolean,
): Listing | undefined {
	const repository = isRecord(data) ? data.repository : undefined;
	const connection = isRecord(repository) ? repository.pullRequests : undefined;
	if (!isRecord(data) || !isRecord(repository) || !isRecord(connection)) return undefined;
	const nodes = connection.nodes;
	if (!Array.isArray(nodes) || nodes.length > limit || !isCount(connection.totalCount)) return undefined;
	const viewer = viewerOf(data, repository);
	const mergeMethods = gitHubMergeMethods(repository);
	const numbers = new Set<number>();
	const pullRequests: CodeHostOpenPullRequest[] = [];
	let mergeabilityPending = false;
	for (const item of nodes) {
		const locator = isRecord(item) && typeof item.url === "string" ? parseGitHubPullRequestUrl(item.url) : undefined;
		if (
			!isRecord(item) ||
			!locator ||
			locator.repository !== base.repository ||
			locator.number !== item.number ||
			locator.number > MAX_PULL_REQUEST_NUMBER ||
			numbers.has(locator.number) ||
			typeof item.title !== "string" ||
			typeof item.headRefName !== "string" ||
			typeof item.isDraft !== "boolean"
		) {
			return undefined;
		}
		numbers.add(locator.number);
		if (!isDisplayText(item.title, MAX_TITLE_CHARS) || !isReviewHeadRefName(item.headRefName)) continue;
		const author = isRecord(item.author) ? item.author.login : undefined;
		const updatedAt = typeof item.updatedAt === "string" ? Date.parse(item.updatedAt) : Number.NaN;
		// Without a rollup the head commit has no checks, unless GitHub withheld part of the answer.
		const checks =
			item.statusCheckRollup === null
				? complete
					? checkSummaryOf({ passedCount: 0, pendingCount: 0, failedCount: 0, neutralCount: 0, unknownCount: 0 })
					: undefined
				: checkSummary(item.statusCheckRollup);
		const decision = reviewDecision(item.reviewDecision);
		const standing = mergeStanding(item, decision, checks);
		if (standing.mergeState === undefined) mergeabilityPending = true;
		const reviewRequested = viewer && isReviewRequestedFrom(viewer.login, item.reviewRequests);
		const headRefOid = typeof item.headRefOid === "string" ? item.headRefOid.toLowerCase() : "";
		pullRequests.push({
			number: locator.number,
			title: item.title,
			url: locator.url,
			headRefName: item.headRefName,
			isDraft: item.isDraft,
			...(isDisplayText(author, MAX_LOGIN_CHARS) ? { author } : {}),
			...(Number.isSafeInteger(updatedAt) && updatedAt >= 0 ? { updatedAt } : {}),
			...(isDisplayText(item.baseRefName, MAX_REF_CHARS) ? { baseRefName: item.baseRefName } : {}),
			...(COMMIT_OID.test(headRefOid) ? { headRefOid } : {}),
			...(checks === undefined ? {} : { checks }),
			...(decision === undefined ? {} : { reviewDecision: decision }),
			...standing,
			...(typeof item.viewerDidAuthor === "boolean" ? { viewerIsAuthor: item.viewerDidAuthor } : {}),
			...(reviewRequested === undefined ? {} : { viewerReviewRequested: reviewRequested }),
		});
	}
	return {
		answer: {
			ok: true,
			repository: base.path,
			...(viewer === undefined ? {} : { viewer }),
			...(mergeMethods === undefined ? {} : { mergeMethods }),
			pullRequests,
			truncated: connection.totalCount > nodes.length,
		},
		mergeabilityPending,
	};
}

/** The GitHub repository a checkout's numbered reviews resolve in, as a GraphQL query addresses it. */
export interface GitHubReviewRepository {
	base: { host: string; path: string };
	owner: string;
	name: string;
	/** The repository's canonical id, as `parseGitHubPullRequestUrl` reports a pull request's. */
	repository: string;
}

/**
 * The repository a numbered review in `cwd` resolves in (its tracking remote, origin, or the only remote), when
 * that is a GitHub repository; undefined otherwise.
 */
export async function resolveGitHubReviewRepository(
	cwd: string,
	signal?: AbortSignal,
): Promise<GitHubReviewRepository | undefined> {
	const selected = await selectNumberedReviewRemote({ cwd, signal });
	if (!selected.ok) return undefined;
	const resolved = await resolveReviewRemoteRepository(selected.remote, { cwd, signal });
	const base = resolved.ok ? canonicalizeGitHubRemoteUrl(resolved.remoteUrl) : null;
	const [owner, name, ...rest] = base?.path.split("/") ?? [];
	if (!resolved.ok || !base || !owner || !name || rest.length > 0 || base.host.startsWith("-")) return undefined;
	return { base: { host: base.host, path: base.path }, owner, name, repository: resolved.repository };
}

/**
 * The open pull requests of the repository a numbered review resolves in (its tracking remote, origin, or the only
 * remote), newest first, with what GitHub says of each: checks, review decision, and whether it would merge. A
 * response that names another repository, or is malformed, fails the whole list; a pull request a review could not
 * check out or show (by its head branch or title) is left out, and so is any detail GitHub did not answer.
 */
export async function listOpenPullRequestsWithGitHubCli(
	request: CodeHostOpenPullRequestListRequest,
): Promise<CodeHostOpenPullRequestListResult> {
	const { cwd, limit, signal } = request;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_OPEN_LIST_LIMIT) {
		return { ok: false, reason: "provider_error" };
	}
	try {
		const target = await resolveGitHubReviewRepository(cwd, signal);
		if (!target) return { ok: false, reason: "unsupported_repository" };
		const { base, owner, name } = target;
		const input = JSON.stringify({ query: OPEN_LIST_QUERY, variables: { owner, name, first: limit } });
		const read = async (): Promise<Listing | CodeHostPullRequestDiscoveryUnavailableReason> => {
			const result: GitHubCliResult = await runGitHubCli(
				["api", "graphql", "--hostname", base.host, "--input", "-"],
				{
					cwd,
					input,
					signal,
					stdoutMaxBytes: 512 * 1024,
					stderrMaxBytes: 32 * 1024,
					timeoutMs: 15_000,
					cancellationMessage: "GitHub pull request listing was cancelled.",
				},
			);
			// `gh api graphql` exits non-zero when GitHub withholds any field, and still prints the rest.
			let parsed: unknown;
			if (!result.outputLimited && !result.timedOut) {
				try {
					parsed = JSON.parse(result.stdout.toString("utf8"));
				} catch {
					parsed = undefined;
				}
			}
			const data = isRecord(parsed) ? parsed.data : undefined;
			if (!isRecord(data) || !isRecord(data.repository)) {
				return result.ok
					? "invalid_response"
					: unavailableReason(result.stderr, result.outputLimited, result.timedOut);
			}
			return (
				parseListing(data, { repository: target.repository, path: base.path }, limit, result.ok) ??
				"invalid_response"
			);
		};
		const listing = await read();
		if (typeof listing === "string") return { ok: false, reason: listing };
		if (!listing.mergeabilityPending) return listing.answer;
		// The first read asked GitHub to compute it; one more read usually has the answer.
		await sleep(MERGEABILITY_RETRY_DELAY_MS, signal);
		const again = await read().catch(() => undefined);
		return again === undefined || typeof again === "string" ? listing.answer : again.answer;
	} catch {
		return { ok: false, reason: signal?.aborted ? "cancelled" : "provider_error" };
	}
}
