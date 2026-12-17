import {
	type AzureDevOpsPullRequestLocator,
	type AzureDevOpsRepositoryName,
	azureDevOpsPullRequestUrl,
	parseAzureDevOpsPullRequestUrl,
} from "./azure-devops-remote.ts";
import { type AzureDevOpsFailure, isRecord, requestAzureDevOps } from "./azure-devops-rest.ts";
import { sameAzureDevOpsName } from "./azure-devops-review-target.ts";
import type {
	CodeHostPullRequestMergeBlocker,
	CodeHostPullRequestMergeMethod,
	CodeHostPullRequestReviewDecision,
	ReviewPullRequestCheckSummary,
} from "./types.ts";

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const EVALUATION_MAX_BYTES = 1024 * 1024;
const EVALUATION_LIMIT = 1_000;

/**
 * "Require a merge strategy". Azure DevOps evaluates it against the strategy a completion names, so until one is
 * named it reports the policy unmet: it says how a pull request may complete, not whether it may.
 */
export const AZURE_DEVOPS_MERGE_STRATEGY_POLICY = "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab";
/** Policies a reviewer's vote satisfies: "Minimum number of reviewers" and "Required reviewers". */
const REVIEWER_POLICIES = new Set(["fa4e907d-c16b-4a4c-9dfa-4906e5d171dd", "fd2167ab-b0be-447a-8ec8-39368250530e"]);
/** Policies a run satisfies: "Build" validation and "Status" checks. */
const RUN_POLICIES = new Set(["0609b952-1397-4640-95ec-e00a01b2c241", "cbdc66da-9728-4af8-aada-9a5a32e4a226"]);

/**
 * The ways Azure DevOps completes a pull request, in the order its own menu lists them: the id a merge names, its
 * `GitPullRequestMergeStrategy`, the merge strategy policy setting that allows it, and its label.
 */
export const AZURE_DEVOPS_MERGE_STRATEGIES = [
	{ id: "merge", strategy: "noFastForward", setting: "allowNoFastForward", label: "Merge (No Fast Forward)" },
	{ id: "squash", strategy: "squash", setting: "allowSquash", label: "Squash Commit" },
	{ id: "rebase", strategy: "rebase", setting: "allowRebase", label: "Rebase and Fast-Forward" },
	{ id: "rebase_merge", strategy: "rebaseMerge", setting: "allowRebaseMerge", label: "Semi-Linear Merge" },
] as const;
export type AzureDevOpsMergeStrategy = (typeof AZURE_DEVOPS_MERGE_STRATEGIES)[number];

export function azureDevOpsMergeMethods(
	strategies: readonly AzureDevOpsMergeStrategy[] = AZURE_DEVOPS_MERGE_STRATEGIES,
): CodeHostPullRequestMergeMethod[] {
	return strategies.map(({ id, label }) => ({ id, label }));
}

type CheckOutcome = "passed" | "pending" | "failed" | "neutral" | "unknown";

/** A policy evaluation's status as a check outcome. */
export function azureDevOpsPolicyOutcome(status: unknown): CheckOutcome {
	switch (status) {
		case "approved":
			return "passed";
		case "queued":
		case "running":
			return "pending";
		case "rejected":
		case "broken":
			return "failed";
		case "notApplicable":
			return "neutral";
		default:
			return "unknown";
	}
}

/** Whether a policy evaluation is of the merge strategy policy, which is not a check. */
export function isAzureDevOpsMergeStrategyEvaluation(evaluation: Record<string, unknown>): boolean {
	const configuration = evaluation.configuration;
	const type = isRecord(configuration) ? configuration.type : undefined;
	return isRecord(type) && typeof type.id === "string" && type.id.toLowerCase() === AZURE_DEVOPS_MERGE_STRATEGY_POLICY;
}

function checkSummary(outcomes: readonly CheckOutcome[]): ReviewPullRequestCheckSummary {
	const count = (outcome: CheckOutcome): number => outcomes.filter((candidate) => candidate === outcome).length;
	const failedCount = count("failed");
	const pendingCount = count("pending");
	const unknownCount = count("unknown");
	return {
		state:
			outcomes.length === 0
				? "none"
				: failedCount > 0
					? "failing"
					: pendingCount > 0
						? "pending"
						: unknownCount > 0
							? "unknown"
							: "passing",
		totalCount: outcomes.length,
		passedCount: count("passed"),
		pendingCount,
		failedCount,
		neutralCount: count("neutral"),
		unknownCount,
	};
}

/** What a pull request's branch policies say of it. */
export interface AzureDevOpsPolicyStanding {
	/**
	 * Every enabled policy, required or not, but the reviewer policies (where the reviews stand, which the review
	 * decision says) and the merge strategy one.
	 */
	checks: ReviewPullRequestCheckSummary;
	/** A required policy is not met. */
	blocked: boolean;
	/** A required reviewer policy is not met. */
	reviewRequired: boolean;
	/** The kind of required run policy that is not met, a failed one before a pending one. */
	runBlocker?: Extract<CodeHostPullRequestMergeBlocker, "checks_failing" | "checks_pending">;
	/** The strategies its required merge strategy policies allow, in menu order; every strategy without one. */
	strategies: AzureDevOpsMergeStrategy[];
}

/** The strategies one merge strategy policy's settings allow; undefined when they are not understood. */
function allowedStrategies(settings: unknown): Set<AzureDevOpsMergeStrategy["strategy"]> | undefined {
	if (!isRecord(settings)) return undefined;
	const flags = AZURE_DEVOPS_MERGE_STRATEGIES.filter((strategy) => typeof settings[strategy.setting] === "boolean");
	if (flags.length > 0) {
		return new Set(flags.filter((strategy) => settings[strategy.setting] === true).map(({ strategy }) => strategy));
	}
	// The setting older policies carry: squash only, or no-fast-forward only.
	if (typeof settings.useSquashMerge === "boolean") {
		return new Set([settings.useSquashMerge ? "squash" : "noFastForward"]);
	}
	return undefined;
}

/**
 * The standing a pull request's policy evaluations give it; undefined when they are malformed. A disabled or
 * deleted policy says nothing. A policy whose status is not understood counts as not met.
 */
export function azureDevOpsPolicyStanding(evaluations: unknown): AzureDevOpsPolicyStanding | undefined {
	if (!Array.isArray(evaluations) || evaluations.length > EVALUATION_LIMIT) return undefined;
	const outcomes: CheckOutcome[] = [];
	let allowed: Set<AzureDevOpsMergeStrategy["strategy"]> | undefined;
	let blocked = false;
	let reviewRequired = false;
	let runFailed = false;
	let runPending = false;
	for (const evaluation of evaluations) {
		if (!isRecord(evaluation) || !isRecord(evaluation.configuration)) return undefined;
		const configuration = evaluation.configuration;
		if (configuration.isEnabled === false || configuration.isDeleted === true) continue;
		const type =
			isRecord(configuration.type) && typeof configuration.type.id === "string"
				? configuration.type.id.toLowerCase()
				: "";
		const required = configuration.isBlocking === true;
		if (type === AZURE_DEVOPS_MERGE_STRATEGY_POLICY) {
			if (!required) continue;
			const strategies = allowedStrategies(configuration.settings);
			// A required strategy policy that cannot be read allows nothing here: a completion would guess.
			if (!strategies) return undefined;
			allowed =
				allowed === undefined ? strategies : new Set([...allowed].filter((strategy) => strategies.has(strategy)));
			continue;
		}
		const outcome = azureDevOpsPolicyOutcome(evaluation.status);
		const reviewer = REVIEWER_POLICIES.has(type);
		// Waiting for reviewers is not a check that runs: it would read as one on every unapproved pull request.
		if (!reviewer) outcomes.push(outcome);
		if (!required || outcome === "passed" || outcome === "neutral") continue;
		blocked = true;
		if (reviewer) reviewRequired = true;
		else if (RUN_POLICIES.has(type)) {
			// A status that is not understood is in the way without being named as failing or pending.
			if (outcome === "pending") runPending = true;
			else if (outcome === "failed") runFailed = true;
		}
	}
	return {
		checks: checkSummary(outcomes),
		blocked,
		reviewRequired,
		...(runFailed
			? { runBlocker: "checks_failing" as const }
			: runPending
				? { runBlocker: "checks_pending" as const }
				: {}),
		strategies: AZURE_DEVOPS_MERGE_STRATEGIES.filter((strategy) => allowed?.has(strategy.strategy) ?? true),
	};
}

/** A pull request as Azure DevOps returns it, with what later requests and answers name it by. */
export interface AzureDevOpsPullRequestValue {
	value: Record<string, unknown>;
	number: number;
	/** Its web URL, with the project's and repository's casing as Azure DevOps reports them. */
	locator: AzureDevOpsPullRequestLocator;
	projectId: string;
	/** The id its policy evaluations are filed under. */
	codeReviewId: number;
}

/**
 * A pull request Azure DevOps returned for the repository `name`; undefined when it is malformed, or is in
 * another repository.
 */
export function azureDevOpsPullRequestValue(
	value: unknown,
	name: AzureDevOpsRepositoryName,
	maxNumber: number,
): AzureDevOpsPullRequestValue | undefined {
	if (!isRecord(value) || !isRecord(value.repository) || !isRecord(value.repository.project)) return undefined;
	const { repository } = value;
	const project = value.repository.project;
	const number = value.pullRequestId;
	if (
		typeof number !== "number" ||
		!Number.isSafeInteger(number) ||
		number < 1 ||
		number > maxNumber ||
		typeof repository.name !== "string" ||
		typeof project.name !== "string" ||
		!sameAzureDevOpsName(repository.name, name.repository) ||
		!sameAzureDevOpsName(project.name, name.project) ||
		typeof project.id !== "string" ||
		!GUID_PATTERN.test(project.id)
	) {
		return undefined;
	}
	// Parsing the URL back rejects names a URL cannot carry.
	const locator = parseAzureDevOpsPullRequestUrl(
		azureDevOpsPullRequestUrl(
			{ organization: name.organization, project: project.name, repository: repository.name },
			number,
		),
	);
	if (!locator) return undefined;
	const codeReviewId = value.codeReviewId;
	return {
		value,
		number,
		locator,
		projectId: project.id,
		codeReviewId:
			typeof codeReviewId === "number" && Number.isSafeInteger(codeReviewId) && codeReviewId > 0
				? codeReviewId
				: number,
	};
}

/** The branch a `refs/heads/` ref names; undefined for any other ref. */
export function azureDevOpsBranchName(ref: unknown): string | undefined {
	return typeof ref === "string" && ref.startsWith("refs/heads/") && ref.length > "refs/heads/".length
		? ref.slice("refs/heads/".length)
		: undefined;
}

/** The pull request's source commit, lowercase; undefined when Azure DevOps reports none. */
export function azureDevOpsHeadOid(value: Record<string, unknown>): string | undefined {
	const commit = isRecord(value.lastMergeSourceCommit) ? value.lastMergeSourceCommit.commitId : undefined;
	const oid = typeof commit === "string" ? commit.toLowerCase() : "";
	return OID_PATTERN.test(oid) ? oid : undefined;
}

/** Whether the pull request's source branch is in a fork, which no remote of the repository names. */
export function isAzureDevOpsForkPullRequest(value: Record<string, unknown>): boolean {
	return value.forkSource !== undefined && value.forkSource !== null;
}

/**
 * Where the reviewers' votes stand: a vote to reject or to wait for the author asks for changes; otherwise an
 * unmet reviewer policy, or a required reviewer who has not approved, means a review is still required.
 */
export function azureDevOpsReviewDecision(
	reviewers: unknown,
	reviewRequired: boolean,
): CodeHostPullRequestReviewDecision | undefined {
	const votes: Array<{ vote: number; required: boolean }> = [];
	for (const reviewer of Array.isArray(reviewers) ? reviewers : []) {
		if (!isRecord(reviewer) || typeof reviewer.vote !== "number" || reviewer.hasDeclined === true) continue;
		votes.push({ vote: reviewer.vote, required: reviewer.isRequired === true });
	}
	if (votes.some(({ vote }) => vote < 0)) return "changes_requested";
	if (reviewRequired || votes.some(({ vote, required }) => required && vote <= 0)) return "review_required";
	return votes.some(({ vote }) => vote > 0) ? "approved" : undefined;
}

export type AzureDevOpsPolicyRead =
	| { ok: true; standing: AzureDevOpsPolicyStanding }
	| { ok: false; failure: AzureDevOpsFailure };

/** A pull request's policy evaluations. Throws only when `signal` cancels the read. */
export async function readAzureDevOpsPolicyStanding(
	organization: string,
	pullRequest: Pick<AzureDevOpsPullRequestValue, "projectId" | "codeReviewId">,
	options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AzureDevOpsPolicyRead> {
	const response = await requestAzureDevOps({
		organization,
		path: `/${pullRequest.projectId}/_apis/policy/evaluations`,
		query: {
			artifactId: `vstfs:///CodeReview/CodeReviewId/${pullRequest.projectId}/${pullRequest.codeReviewId}`,
		},
		apiVersion: "7.1-preview.1",
		maxBytes: EVALUATION_MAX_BYTES,
		...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
		...(options.signal === undefined ? {} : { signal: options.signal }),
	});
	if (!response.ok) return { ok: false, failure: response.failure };
	const standing = azureDevOpsPolicyStanding(isRecord(response.value) ? response.value.value : undefined);
	return standing ? { ok: true, standing } : { ok: false, failure: "invalid-response" };
}
