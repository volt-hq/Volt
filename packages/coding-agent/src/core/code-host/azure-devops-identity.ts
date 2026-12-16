import {
	AZURE_DEVOPS_PROVIDER_ID,
	azureDevOpsPullRequestUrl,
	azureDevOpsRepositoryNameOf,
	canonicalAzureDevOpsRepository,
	parseAzureDevOpsPullRequestUrl,
} from "./azure-devops-remote.ts";
import type { CodeHostIdentity, ResolvedPullRequestCheckout } from "./types.ts";

/**
 * A persisted checkout identity is one this provider produced: its URL is the pull request's normalized web URL,
 * its repository is the one that URL names, and its head is in that repository (a fork's is not checked out).
 */
function isCanonicalPullRequestCheckout(
	pullRequest: ResolvedPullRequestCheckout["pullRequest"],
	repositoryId: string,
	headRepositoryId: string,
): boolean {
	const locator =
		pullRequest.provider === AZURE_DEVOPS_PROVIDER_ID ? parseAzureDevOpsPullRequestUrl(pullRequest.url) : undefined;
	if (!locator || locator.url !== pullRequest.url || locator.number !== pullRequest.number) return false;
	const repository = canonicalAzureDevOpsRepository(locator.repository);
	return (
		pullRequest.repository === repository.path &&
		repositoryId === repository.canonicalId &&
		headRepositoryId === repositoryId
	);
}

export const azureDevOpsCodeHostIdentity: CodeHostIdentity = {
	id: AZURE_DEVOPS_PROVIDER_ID,
	displayName: "Azure DevOps",
	// Azure DevOps writes `!` before a pull request id (`#` names a work item), calls one still awaiting its
	// outcome active, and gates merges with branch policies.
	terms: {
		pullRequestPrefix: "!",
		open: "Active",
		check: "Policy",
		checks: "Policies",
		merge: "Complete",
		merged: "Completed",
		issue: "Work Item",
		issues: "Work Items",
	},
	parsePullRequestUrl(url) {
		const locator = parseAzureDevOpsPullRequestUrl(url);
		return locator && { url: locator.url, number: locator.number };
	},
	pullRequestUrl(repository, number) {
		const name = azureDevOpsRepositoryNameOf({
			providerId: AZURE_DEVOPS_PROVIDER_ID,
			host: repository.host,
			path: repository.path,
			canonicalId: `${AZURE_DEVOPS_PROVIDER_ID}:${repository.host}/${repository.path}`,
		});
		const locator = name && parseAzureDevOpsPullRequestUrl(azureDevOpsPullRequestUrl(name, number));
		return locator?.number === number ? locator.url : undefined;
	},
	isCanonicalPullRequestCheckout,
};
