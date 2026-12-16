import { sleep } from "../../utils/sleep.ts";
import {
	AZURE_DEVOPS_MERGE_STRATEGIES,
	type AzureDevOpsPullRequestValue,
	azureDevOpsHeadOid,
	azureDevOpsPullRequestValue,
	isAzureDevOpsForkPullRequest,
	readAzureDevOpsPolicyStanding,
} from "./azure-devops-pull-request-state.ts";
import { type AzureDevOpsFailure, isRecord, requestAzureDevOps } from "./azure-devops-rest.ts";
import { azureDevOpsRepositoryPath, resolveAzureDevOpsReviewRepository } from "./azure-devops-review-target.ts";
import type {
	CodeHostPullRequestMergeFailure,
	CodeHostPullRequestMergeRequest,
	CodeHostPullRequestMergeResult,
} from "./types.ts";

const MAX_PULL_REQUEST_NUMBER = 2_147_483_647;
const COMMIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const PULL_REQUEST_MAX_BYTES = 1024 * 1024;
const READ_TIMEOUT_MS = 10_000;
const COMPLETE_TIMEOUT_MS = 20_000;
const OUTCOME_READ_TIMEOUT_MS = 5_000;
/** Azure DevOps merges the branches in the background after a push: a read may say it does not know yet. */
export const AZURE_DEVOPS_MERGEABILITY_RETRY_DELAY_MS = 1_200;
/** Azure DevOps completes in the background. The waits between reads of what became of a completion. */
export const AZURE_DEVOPS_COMPLETION_POLL_DELAYS_MS = [1_000, 1_000, 2_000, 2_000, 3_000, 3_000, 4_000, 4_000];
/** Past this long after asking, what became of a completion is reported as unknown. */
const COMPLETION_DEADLINE_MS = 25_000;

/**
 * Complete an active pull request of the repository `listOpenPullRequestsWithAzureDevOps` lists in the same
 * checkout, with the merge strategy the caller chose.
 *
 * The pull request is read first and completed only when Azure DevOps itself reports nothing in the way, as the
 * list would: active, on the named head, not a draft, its branches merging, every required policy met, and the
 * strategy one its branch allows. The completion names the head again, so Azure DevOps refuses a push between
 * the read and the completion. It never asks to bypass a policy, so an account allowed to bypass does not.
 *
 * A completion merges and does nothing else: the source branch is kept and linked work items are not
 * transitioned. Azure DevOps completes in the background, so its answer is read until it says the pull request
 * completed or says why not; when it says neither in time, the outcome is reported as not known.
 */
export async function mergePullRequestWithAzureDevOps(
	request: CodeHostPullRequestMergeRequest,
): Promise<CodeHostPullRequestMergeResult> {
	const { cwd, number, signal } = request;
	const failure = (reason: CodeHostPullRequestMergeFailure): CodeHostPullRequestMergeResult => ({ ok: false, reason });
	const strategy = AZURE_DEVOPS_MERGE_STRATEGIES.find((candidate) => candidate.id === request.method);
	if (!strategy) return failure("method_not_allowed");
	const expectedHead = request.headRefOid.toLowerCase();
	if (
		!Number.isSafeInteger(number) ||
		number < 1 ||
		number > MAX_PULL_REQUEST_NUMBER ||
		!COMMIT_OID.test(expectedHead)
	) {
		return failure("failed");
	}
	let asked = false;
	try {
		const target = await resolveAzureDevOpsReviewRepository({ cwd, signal });
		if (!target.ok) return failure("unsupported_repository");
		const { name } = target;
		const path = `${azureDevOpsRepositoryPath(name)}/pullrequests/${number}`;
		const read = async (
			timeoutMs: number,
			abort?: AbortSignal,
		): Promise<AzureDevOpsPullRequestValue | AzureDevOpsFailure> => {
			const response = await requestAzureDevOps({
				organization: name.organization,
				path,
				maxBytes: PULL_REQUEST_MAX_BYTES,
				timeoutMs,
				...(abort === undefined ? {} : { signal: abort }),
			});
			if (!response.ok) return response.failure;
			const pullRequest = azureDevOpsPullRequestValue(response.value, name, MAX_PULL_REQUEST_NUMBER);
			return pullRequest?.number === number && typeof pullRequest.value.status === "string"
				? pullRequest
				: "invalid-response";
		};
		/** Why a pull request could not be read, before anything was asked of Azure DevOps. */
		const unread = (reason: AzureDevOpsFailure): CodeHostPullRequestMergeResult => {
			if (reason === "no-credentials" || reason === "access-denied") return failure("not_authenticated");
			// Azure DevOps answers a number it has no pull request for as not found.
			return failure(reason === "not-found" ? "not_open" : "failed");
		};
		/** Why the pull request as read cannot be the one the caller asked to complete. */
		const refusal = (current: AzureDevOpsPullRequestValue): CodeHostPullRequestMergeFailure | undefined => {
			if (current.value.status !== "active") return "not_open";
			if (azureDevOpsHeadOid(current.value) !== expectedHead) return "head_moved";
			// A pull request the list leaves out is not completed either.
			return current.value.isDraft === true || isAzureDevOpsForkPullRequest(current.value) ? "blocked" : undefined;
		};

		let current = await read(READ_TIMEOUT_MS, signal);
		if (typeof current === "string") return unread(current);
		let refused = refusal(current);
		if (refused) return failure(refused);
		if (current.value.mergeStatus === "queued" || current.value.mergeStatus === "notSet") {
			// Azure DevOps is still merging the branches; one more read usually has the answer.
			await sleep(AZURE_DEVOPS_MERGEABILITY_RETRY_DELAY_MS, signal);
			current = await read(READ_TIMEOUT_MS, signal);
			if (typeof current === "string") return unread(current);
			refused = refusal(current);
			if (refused) return failure(refused);
		}
		if (current.value.mergeStatus !== "succeeded") return failure("blocked");
		const policy = await readAzureDevOpsPolicyStanding(name.organization, current, {
			timeoutMs: READ_TIMEOUT_MS,
			...(signal === undefined ? {} : { signal }),
		});
		if (!policy.ok) return unread(policy.failure === "not-found" ? "http-error" : policy.failure);
		if (!policy.standing.strategies.includes(strategy)) return failure("method_not_allowed");
		if (policy.standing.blocked) return failure("blocked");

		signal?.throwIfAborted();
		// Not cancellable: once Azure DevOps is asked, its answer is the only way to know what happened.
		asked = true;
		const head = isRecord(current.value.lastMergeSourceCommit) ? current.value.lastMergeSourceCommit.commitId : "";
		const response = await requestAzureDevOps({
			organization: name.organization,
			path,
			method: "PATCH",
			body: {
				status: "completed",
				// Azure DevOps refuses a completion whose source commit is no longer the branch's.
				lastMergeSourceCommit: { commitId: head },
				completionOptions: { mergeStrategy: strategy.strategy, bypassPolicy: false },
			},
			maxBytes: PULL_REQUEST_MAX_BYTES,
			timeoutMs: COMPLETE_TIMEOUT_MS,
		});
		const askedAt = Date.now();
		/** What a pull request read after asking says became of the completion; undefined while it says nothing. */
		const outcome = (value: Record<string, unknown>): CodeHostPullRequestMergeResult | undefined => {
			if (value.status === "completed") return { ok: true, repository: target.repository.path };
			if (value.status === "abandoned") return failure("not_open");
			const merge = value.mergeStatus;
			return value.status === "active" &&
				(merge === "rejectedByPolicy" || merge === "conflicts" || merge === "failure")
				? failure("blocked")
				: undefined;
		};
		if (response.ok) {
			const answered = azureDevOpsPullRequestValue(response.value, name, MAX_PULL_REQUEST_NUMBER);
			const result = answered?.number === number ? outcome(answered.value) : undefined;
			if (result) return result;
		} else {
			if (response.failure === "no-credentials") return failure("not_authenticated");
			if (response.failure === "access-denied") return failure("not_permitted");
			// Turned away unread: nothing was completed, and nothing says the pull request could not be.
			if (response.failure === "rate-limited") return failure("failed");
			const status = response.status ?? 0;
			if (response.failure === "not-found" || (status >= 400 && status < 500)) {
				// Azure DevOps refused. Say so by what changed since the read, when something did.
				const after = await read(READ_TIMEOUT_MS).catch(() => undefined);
				if (after !== undefined && typeof after !== "string") {
					if (after.value.status !== "active") return failure("not_open");
					if (azureDevOpsHeadOid(after.value) !== expectedHead) return failure("head_moved");
				}
				return failure("blocked");
			}
			// No answer, or one that says nothing of the request: it may have reached Azure DevOps.
		}
		for (const delay of AZURE_DEVOPS_COMPLETION_POLL_DELAYS_MS) {
			const remaining = COMPLETION_DEADLINE_MS - (Date.now() - askedAt);
			if (remaining <= 0) break;
			await sleep(Math.min(delay, remaining));
			const after = await read(OUTCOME_READ_TIMEOUT_MS).catch(() => undefined);
			const result = after !== undefined && typeof after !== "string" ? outcome(after.value) : undefined;
			if (result) return result;
		}
		// Azure DevOps said neither that it completed nor that it refused: the outcome is not known.
		return failure("failed");
	} catch {
		return failure(signal?.aborted && !asked ? "cancelled" : "failed");
	}
}
