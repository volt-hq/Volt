import { runGitHubCli } from "./github-cli.ts";
import { resolvePullRequestCheckoutWithGitHubCli } from "./github-cli-checkout.ts";
import {
	capturePullRequestContextWithGitHubCli,
	capturePullRequestIdentityWithGitHubCli,
} from "./github-cli-context.ts";
import {
	canonicalizeGitHubRemoteUrl,
	listPullRequestsForHeadBranchWithGitHubCli,
	refreshPullRequestStatusesWithGitHubCli,
} from "./github-cli-discovery.ts";
import { mergePullRequestWithGitHubCli } from "./github-cli-merge-pull-request.ts";
import { listOpenIssuesWithGitHubCli } from "./github-cli-open-issues.ts";
import { listOpenPullRequestsWithGitHubCli } from "./github-cli-open-pull-requests.ts";
import { resolveCurrentReviewPullRequest } from "./github-cli-review-target.ts";
import { githubCodeHostIdentity, parseGitHubPullRequestUrl } from "./github-identity.ts";
import type {
	CodeHostCommandOptions,
	CodeHostProvider,
	ReviewCodeHostInlineComment,
	ReviewCodeHostPublishRequest,
	ReviewPullRequestIdentity,
} from "./types.ts";

function parseJsonObject(text: string, label: string): Record<string, unknown> {
	try {
		const parsed = JSON.parse(text) as unknown;
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error();
		return parsed as Record<string, unknown>;
	} catch {
		throw new Error(`${label} returned malformed JSON.`);
	}
}

function githubPullRequestLocator(pullRequest: ReviewPullRequestIdentity) {
	if (pullRequest.providerId !== "github") {
		throw new Error(`GitHub CLI cannot operate on code-host provider ${JSON.stringify(pullRequest.providerId)}.`);
	}
	const locator = parseGitHubPullRequestUrl(pullRequest.url);
	if (!locator || locator.number !== pullRequest.number) {
		throw new Error("The captured GitHub pull request identity is invalid. Run a new review before publishing.");
	}
	return locator;
}

function githubInlineComment(comment: ReviewCodeHostInlineComment): Record<string, unknown> {
	const side = comment.side === "head" ? "RIGHT" : "LEFT";
	return {
		path: comment.path,
		line: comment.endLine,
		side,
		...(comment.startLine === comment.endLine ? {} : { start_line: comment.startLine, start_side: side }),
		body: comment.body,
	};
}

async function probeCurrentPullRequest(cwd: string, signal?: AbortSignal) {
	try {
		const target = await resolveCurrentReviewPullRequest({
			cwd,
			signal,
			maxPullRequestNumber: Number.MAX_SAFE_INTEGER,
		});
		return target.ok ? { number: target.number, title: target.title, url: target.url } : undefined;
	} catch {
		return undefined;
	}
}

async function verifyPullRequestHead(
	cwd: string,
	pullRequest: ReviewPullRequestIdentity,
	options: CodeHostCommandOptions = {},
): Promise<void> {
	const locator = githubPullRequestLocator(pullRequest);
	const result = await runGitHubCli(["pr", "view", locator.url, "--json", "headRefOid"], {
		cwd,
		...(options.command === undefined ? {} : { command: options.command }),
	});
	if (!result.ok) throw new Error(`Could not verify the pull request head: ${result.stderr.trim()}`);
	const current = parseJsonObject(result.stdout.toString("utf8"), "gh pr view");
	if (current.headRefOid !== pullRequest.headRefOid) {
		throw new Error(
			"The pull request head moved after this review was captured. Run a new review before publishing.",
		);
	}
}

async function publishPullRequestReview(request: ReviewCodeHostPublishRequest) {
	const locator = githubPullRequestLocator(request.pullRequest);
	// The canonical repository includes its host; REST paths need only owner/name.
	const repository = locator.repository.slice(locator.repository.indexOf("/") + 1);
	const payload = JSON.stringify({
		commit_id: request.pullRequest.headRefOid,
		body: request.body,
		event: "COMMENT",
		comments: request.comments.map(githubInlineComment),
	});
	const published = await runGitHubCli(
		[
			"api",
			"--method",
			"POST",
			`repos/${repository}/pulls/${locator.number}/reviews`,
			"--hostname",
			locator.hostname,
			"--input",
			"-",
		],
		{ cwd: request.cwd, input: payload, ...(request.command === undefined ? {} : { command: request.command }) },
	);
	if (!published.ok) {
		throw new Error(`GitHub rejected the review; nothing was marked published: ${published.stderr.trim()}`);
	}
	const response = parseJsonObject(published.stdout.toString("utf8"), "gh api");
	return {
		...(typeof response.id === "number" ? { reviewId: response.id } : {}),
		...(typeof response.html_url === "string" ? { url: response.html_url } : {}),
	};
}

export const githubCliCodeHostProvider: CodeHostProvider = {
	...githubCodeHostIdentity,
	// Call through the module binding so remote canonicalization stays replaceable in tests.
	canonicalizeRemoteUrl: (url) => canonicalizeGitHubRemoteUrl(url),
	probeCurrentPullRequest,
	resolvePullRequestCheckout: resolvePullRequestCheckoutWithGitHubCli,
	capturePullRequestContext: capturePullRequestContextWithGitHubCli,
	capturePullRequestIdentity: capturePullRequestIdentityWithGitHubCli,
	verifyPullRequestHead,
	publishPullRequestReview,
	listPullRequestsForHeadBranch: listPullRequestsForHeadBranchWithGitHubCli,
	listOpenPullRequests: listOpenPullRequestsWithGitHubCli,
	mergePullRequest: mergePullRequestWithGitHubCli,
	listOpenIssues: listOpenIssuesWithGitHubCli,
	refreshPullRequestStatuses: refreshPullRequestStatusesWithGitHubCli,
};
