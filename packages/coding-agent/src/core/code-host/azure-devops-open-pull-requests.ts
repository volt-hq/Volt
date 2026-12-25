import {
	AZURE_DEVOPS_MERGE_STRATEGIES,
	type AzureDevOpsPolicyStanding,
	type AzureDevOpsPullRequestValue,
	azureDevOpsBranchName,
	azureDevOpsHeadOid,
	azureDevOpsMergeMethods,
	azureDevOpsPullRequestValue,
	azureDevOpsReviewDecision,
	isAzureDevOpsForkPullRequest,
	readAzureDevOpsPolicyStanding,
} from "./azure-devops-pull-request-state.ts";
import { type AzureDevOpsFailure, isRecord, requestAzureDevOps } from "./azure-devops-rest.ts";
import { azureDevOpsRepositoryPath, resolveAzureDevOpsReviewRepository } from "./azure-devops-review-target.ts";
import { isReviewHeadRefName } from "./github-cli-review-target.ts";
import type {
	CodeHostOpenPullRequest,
	CodeHostOpenPullRequestListRequest,
	CodeHostOpenPullRequestListResult,
	CodeHostPullRequestDiscoveryUnavailableReason,
	CodeHostPullRequestMergeBlocker,
	CodeHostPullRequestReviewDecision,
} from "./types.ts";

const MAX_PULL_REQUEST_NUMBER = 2_147_483_647;
const MAX_OPEN_LIST_LIMIT = 100;
const MAX_TITLE_CHARS = 512;
const MAX_NAME_CHARS = 256;
const MAX_REF_CHARS = 1024;
const LIST_MAX_BYTES = 4 * 1024 * 1024;
const LIST_TIMEOUT_MS = 15_000;
const VIEWER_MAX_BYTES = 1024 * 1024;
const VIEWER_TIMEOUT_MS = 10_000;
const POLICY_TIMEOUT_MS = 10_000;
/** Policies are one read for each listed pull request: this many at a time. */
const POLICY_CONCURRENCY = 6;
/** Past this, the pull requests whose policies were not read yet are listed without them. */
const POLICY_DEADLINE_MS = 12_000;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/u;
const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isDisplayText(value: unknown, maxChars: number): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= maxChars && !CONTROL_CHARACTER.test(value);
}

/** A request's failure as the reason a listing is unavailable, never its message. */
export function azureDevOpsUnavailableReason(
	failure: AzureDevOpsFailure,
): CodeHostPullRequestDiscoveryUnavailableReason {
	switch (failure) {
		case "no-credentials":
		case "access-denied":
			return "not_authenticated";
		case "rate-limited":
			return "rate_limited";
		case "network":
			return "network";
		case "timeout":
			return "timeout";
		case "output-limit":
			return "output_limited";
		case "invalid-response":
			return "invalid_response";
		case "not-found":
		case "http-error":
			return "provider_error";
	}
}

/** The account the host's credentials act as in an organization. */
interface Viewer {
	/** Lowercase. */
	id: string;
	/** The account name, else a display name; absent when Azure DevOps reports neither in a form to show. */
	login?: string;
}

/** The viewer, when Azure DevOps says who it is. Throws only when `signal` cancels the read. */
async function readViewer(organization: string, signal?: AbortSignal): Promise<Viewer | undefined> {
	const response = await requestAzureDevOps({
		organization,
		path: "/_apis/connectionData",
		apiVersion: "7.1-preview.1",
		maxBytes: VIEWER_MAX_BYTES,
		timeoutMs: VIEWER_TIMEOUT_MS,
		...(signal === undefined ? {} : { signal }),
	});
	const user = response.ok && isRecord(response.value) ? response.value.authenticatedUser : undefined;
	if (!isRecord(user) || typeof user.id !== "string" || !GUID_PATTERN.test(user.id)) return undefined;
	const account =
		isRecord(user.properties) && isRecord(user.properties.Account) ? user.properties.Account.$value : undefined;
	const login = [account, user.customDisplayName, user.providerDisplayName].find((candidate) =>
		isDisplayText(candidate, MAX_NAME_CHARS),
	);
	return { id: user.id.toLowerCase(), ...(typeof login === "string" ? { login } : {}) };
}

function isViewer(identity: unknown, viewer: Viewer): identity is Record<string, unknown> {
	return isRecord(identity) && typeof identity.id === "string" && identity.id.toLowerCase() === viewer.id;
}

/**
 * The viewer is a reviewer and has not voted or declined. A group the viewer is in is a reviewer of its own,
 * under its own id, so a request to it does not count.
 */
function isReviewRequestedFrom(viewer: Viewer, reviewers: unknown): boolean {
	return (
		Array.isArray(reviewers) &&
		reviewers.some(
			(reviewer: unknown) => isViewer(reviewer, viewer) && reviewer.vote === 0 && reviewer.hasDeclined !== true,
		)
	);
}

/** Whether Azure DevOps would complete the pull request now, and what it names as in the way. */
function mergeStanding(
	value: Record<string, unknown>,
	policy: AzureDevOpsPolicyStanding | undefined,
	decision: CodeHostPullRequestReviewDecision | undefined,
): Pick<CodeHostOpenPullRequest, "mergeState" | "mergeBlocker"> {
	const blocked = (mergeBlocker?: CodeHostPullRequestMergeBlocker) => ({
		mergeState: "blocked" as const,
		...(mergeBlocker === undefined ? {} : { mergeBlocker }),
	});
	if (value.isDraft === true) return blocked("draft");
	if (value.mergeStatus === "conflicts") return blocked("conflicts");
	// A completion Azure DevOps refused stays refused until something changes.
	const refused = value.mergeStatus === "rejectedByPolicy" || value.mergeStatus === "failure";
	if (!policy) return refused ? blocked() : {};
	if (policy.blocked) {
		if (policy.reviewRequired && (decision === "changes_requested" || decision === "review_required")) {
			return blocked(decision);
		}
		return blocked(policy.runBlocker);
	}
	if (refused || policy.strategies.length === 0) return blocked();
	// `queued` and `notSet`: Azure DevOps has not finished merging the branches to see whether they conflict.
	return value.mergeStatus === "succeeded" ? { mergeState: "ready" } : {};
}

/** The policies of each pull request whose evaluations could be read in time, by number. */
async function readPolicies(
	organization: string,
	pullRequests: readonly AzureDevOpsPullRequestValue[],
	signal?: AbortSignal,
): Promise<Map<number, AzureDevOpsPolicyStanding>> {
	const standings = new Map<number, AzureDevOpsPolicyStanding>();
	const deadline = AbortSignal.timeout(POLICY_DEADLINE_MS);
	const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
	let next = 0;
	const readNext = async (): Promise<void> => {
		while (next < pullRequests.length && !stop.aborted) {
			const pullRequest = pullRequests[next++]!;
			// Unread policies leave a pull request listed without them; they do not fail the list.
			const read = await readAzureDevOpsPolicyStanding(organization, pullRequest, {
				signal: stop,
				timeoutMs: POLICY_TIMEOUT_MS,
			}).catch(() => undefined);
			if (read?.ok) standings.set(pullRequest.number, read.standing);
		}
	};
	await Promise.all(Array.from({ length: Math.min(POLICY_CONCURRENCY, pullRequests.length) }, readNext));
	signal?.throwIfAborted();
	return standings;
}

/**
 * The active pull requests of the repository a numbered review resolves in (its tracking remote, origin, or the
 * only remote), newest first, with what Azure DevOps says of each: its policies as checks (but for the reviewer
 * policies, which the review decision speaks for), where its reviewers' votes stand, and whether it would
 * complete. A response that names another repository, or is malformed, fails
 * the whole list. A pull request from a fork, or one a review could not check out or show (by its source branch
 * or title), is left out, and so is any detail Azure DevOps did not answer.
 *
 * Azure DevOps keeps no last-update time for a pull request, so `updatedAt` is never answered; `createdAt` is.
 */
export async function listOpenPullRequestsWithAzureDevOps(
	request: CodeHostOpenPullRequestListRequest,
): Promise<CodeHostOpenPullRequestListResult> {
	const { cwd, limit, signal } = request;
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_OPEN_LIST_LIMIT) {
		return { ok: false, reason: "provider_error" };
	}
	try {
		const target = await resolveAzureDevOpsReviewRepository({ cwd, signal });
		if (!target.ok) return { ok: false, reason: "unsupported_repository" };
		const { name } = target;
		const [listed, viewer] = await Promise.all([
			requestAzureDevOps({
				organization: name.organization,
				path: `${azureDevOpsRepositoryPath(name)}/pullrequests`,
				// One more than asked for says whether there are more.
				query: { "searchCriteria.status": "active", $top: String(limit + 1) },
				maxBytes: LIST_MAX_BYTES,
				timeoutMs: LIST_TIMEOUT_MS,
				...(signal === undefined ? {} : { signal }),
			}),
			readViewer(name.organization, signal),
		]);
		if (!listed.ok) return { ok: false, reason: azureDevOpsUnavailableReason(listed.failure) };
		const values = isRecord(listed.value) ? listed.value.value : undefined;
		if (!Array.isArray(values) || values.length > limit + 1) return { ok: false, reason: "invalid_response" };

		const shown: Array<{ pullRequest: AzureDevOpsPullRequestValue; headRefName: string; title: string }> = [];
		const numbers = new Set<number>();
		for (const value of values.slice(0, limit)) {
			const pullRequest = azureDevOpsPullRequestValue(value, name, MAX_PULL_REQUEST_NUMBER);
			if (
				!pullRequest ||
				numbers.has(pullRequest.number) ||
				pullRequest.value.status !== "active" ||
				typeof pullRequest.value.title !== "string" ||
				typeof pullRequest.value.sourceRefName !== "string"
			) {
				return { ok: false, reason: "invalid_response" };
			}
			numbers.add(pullRequest.number);
			if (isAzureDevOpsForkPullRequest(pullRequest.value)) continue;
			const headRefName = azureDevOpsBranchName(pullRequest.value.sourceRefName);
			const title = pullRequest.value.title;
			if (!isDisplayText(title, MAX_TITLE_CHARS) || !headRefName || !isReviewHeadRefName(headRefName)) continue;
			shown.push({ pullRequest, headRefName, title });
		}

		// A draft cannot complete whatever its policies say.
		const policies = await readPolicies(
			name.organization,
			shown.map(({ pullRequest }) => pullRequest).filter(({ value }) => value.isDraft !== true),
			signal,
		);
		const pullRequests = shown.map(({ pullRequest, headRefName, title }): CodeHostOpenPullRequest => {
			const { value } = pullRequest;
			const policy = policies.get(pullRequest.number);
			const decision = azureDevOpsReviewDecision(value.reviewers, policy?.reviewRequired ?? false);
			const createdBy = isRecord(value.createdBy) ? value.createdBy : undefined;
			const author = [createdBy?.displayName, createdBy?.uniqueName].find((candidate) =>
				isDisplayText(candidate, MAX_NAME_CHARS),
			);
			const createdAt = typeof value.creationDate === "string" ? Date.parse(value.creationDate) : Number.NaN;
			const baseRefName = azureDevOpsBranchName(value.targetRefName);
			const headRefOid = azureDevOpsHeadOid(value);
			const narrowed =
				policy !== undefined &&
				policy.strategies.length > 0 &&
				policy.strategies.length < AZURE_DEVOPS_MERGE_STRATEGIES.length;
			return {
				number: pullRequest.number,
				title,
				url: pullRequest.locator.url,
				headRefName,
				isDraft: value.isDraft === true,
				...(typeof author === "string" ? { author } : {}),
				...(Number.isSafeInteger(createdAt) && createdAt >= 0 ? { createdAt } : {}),
				...(isDisplayText(baseRefName, MAX_REF_CHARS) ? { baseRefName } : {}),
				...(headRefOid === undefined ? {} : { headRefOid }),
				...(policy === undefined ? {} : { checks: policy.checks }),
				...(decision === undefined ? {} : { reviewDecision: decision }),
				...mergeStanding(value, policy, decision),
				...(narrowed ? { mergeMethods: azureDevOpsMergeMethods(policy.strategies) } : {}),
				...(viewer === undefined
					? {}
					: {
							viewerIsAuthor: isViewer(createdBy, viewer),
							viewerReviewRequested: isReviewRequestedFrom(viewer, value.reviewers),
						}),
			};
		});
		return {
			ok: true,
			repository: target.repository.path,
			...(viewer?.login === undefined ? {} : { viewer: { login: viewer.login } }),
			mergeMethods: azureDevOpsMergeMethods(),
			pullRequests,
			truncated: values.length > limit,
		};
	} catch {
		return { ok: false, reason: signal?.aborted ? "cancelled" : "provider_error" };
	}
}
