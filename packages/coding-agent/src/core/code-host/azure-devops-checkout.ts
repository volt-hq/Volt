import {
	azureDevOpsBranchName,
	azureDevOpsHeadOid,
	azureDevOpsPullRequestValue,
	isAzureDevOpsForkPullRequest,
} from "./azure-devops-pull-request-state.ts";
import { parseAzureDevOpsPullRequestUrl } from "./azure-devops-remote.ts";
import { requestAzureDevOps } from "./azure-devops-rest.ts";
import {
	azureDevOpsRepositoryPath,
	resolveCurrentAzureDevOpsPullRequest,
	resolveNumberedAzureDevOpsPullRequest,
} from "./azure-devops-review-target.ts";
import { isReviewHeadRefName } from "./github-cli-review-target.ts";
import type { ResolvePullRequestCheckoutOptions, ResolvePullRequestCheckoutResult } from "./types.ts";

const MAX_TITLE_CHARS = 512;

function failure(error: string): ResolvePullRequestCheckoutResult {
	return { ok: false, error, remoteError: error };
}

/**
 * Resolve only checkout metadata. No review capture, agent initialization, or Git fetch.
 *
 * Azure Repos publishes no ref for a pull request's head, only one for its merge with the target, so the head is
 * fetched as the source branch, which must still be at the commit Azure DevOps reports. A pull request from a
 * fork has its source branch in the fork, which no remote of the repository names.
 */
export async function resolvePullRequestCheckoutWithAzureDevOps(
	options: ResolvePullRequestCheckoutOptions,
): Promise<ResolvePullRequestCheckoutResult> {
	try {
		if (options.signal?.aborted) return failure("Pull request checkout resolution was cancelled.");
		if (
			!Number.isSafeInteger(options.maxPullRequestNumber) ||
			options.maxPullRequestNumber < 1 ||
			(options.number !== undefined &&
				(!/^[1-9]\d*$/.test(options.number) ||
					!Number.isSafeInteger(Number(options.number)) ||
					Number(options.number) > options.maxPullRequestNumber))
		) {
			return failure("Specify a valid positive PR number within the supported range.");
		}
		const selected =
			options.number !== undefined
				? await resolveNumberedAzureDevOpsPullRequest(options)
				: await resolveCurrentAzureDevOpsPullRequest(options);
		if (!selected.ok) return selected;
		if (options.expectedUrl !== undefined) {
			const expected = parseAzureDevOpsPullRequestUrl(options.expectedUrl);
			if (!expected || expected.url.toLowerCase() !== selected.url.toLowerCase()) {
				return failure(
					"The selected pull request does not match the resolved checkout target. Reopen the review picker and select it again.",
				);
			}
		}
		const response = await requestAzureDevOps({
			organization: selected.name.organization,
			path: `${azureDevOpsRepositoryPath(selected.name)}/pullrequests/${selected.number}`,
			maxBytes: 1024 * 1024,
			timeoutMs: 15_000,
			...(options.signal === undefined ? {} : { signal: options.signal }),
		});
		if (!response.ok) {
			return failure(
				"Could not load the pull request checkout target. Check Azure DevOps credentials, repository access, and connectivity on the host, then retry.",
			);
		}
		const pullRequest = azureDevOpsPullRequestValue(response.value, selected.name, options.maxPullRequestNumber);
		const title = pullRequest?.value.title;
		const headRefName = azureDevOpsBranchName(pullRequest?.value.sourceRefName);
		const headRefOid = pullRequest && azureDevOpsHeadOid(pullRequest.value);
		if (pullRequest && isAzureDevOpsForkPullRequest(pullRequest.value)) {
			return failure(
				"Pull requests from Azure DevOps forks are not supported yet: their source branch is in the fork. Review the change from the fork's repository instead.",
			);
		}
		if (
			!pullRequest ||
			pullRequest.number !== selected.number ||
			pullRequest.locator.url.toLowerCase() !== selected.url.toLowerCase() ||
			typeof title !== "string" ||
			title.length > MAX_TITLE_CHARS ||
			/[\u0000-\u001f\u007f]/u.test(title) ||
			!headRefOid ||
			!headRefName ||
			!isReviewHeadRefName(headRefName) ||
			(selected.kind === "current" && headRefName !== selected.headBranch)
		) {
			return failure(
				"Pull request checkout identity could not be verified. Check the target on the host and retry.",
			);
		}
		return {
			ok: true,
			target: {
				pullRequest: {
					provider: selected.repository.providerId,
					url: pullRequest.locator.url,
					number: pullRequest.number,
					title,
					repository: selected.repository.path,
					headRefName,
					headRefOid,
				},
				repository: selected.repository,
				// The source branch of a pull request that is not from a fork is in the repository itself.
				headRepository: selected.repository,
				remote: selected.remote,
				remoteUrl: selected.remoteUrl,
				headRef: `refs/heads/${headRefName}`,
			},
		};
	} catch {
		return failure(
			options.signal?.aborted
				? "Pull request checkout resolution was cancelled."
				: "Could not resolve the pull request checkout safely. Check Git tracking configuration and Azure DevOps access on the host, then retry.",
		);
	}
}
