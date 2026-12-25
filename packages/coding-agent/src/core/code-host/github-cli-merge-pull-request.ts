import { sleep } from "../../utils/sleep.ts";
import { type GitHubCliResult, runGitHubCli } from "./github-cli.ts";
import { unavailableReason } from "./github-cli-discovery.ts";
import {
	GITHUB_MERGE_METHODS,
	GITHUB_MERGE_SETTING_FIELDS,
	MERGEABILITY_RETRY_DELAY_MS,
	mergeStanding,
	resolveGitHubReviewRepository,
} from "./github-cli-open-pull-requests.ts";
import type {
	CodeHostPullRequestMergeFailure,
	CodeHostPullRequestMergeRequest,
	CodeHostPullRequestMergeResult,
} from "./types.ts";

const MAX_PULL_REQUEST_NUMBER = 2_147_483_647;
const COMMIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

const PULL_REQUEST_QUERY = `query VoltPullRequestToMerge($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    ${GITHUB_MERGE_SETTING_FIELDS}
    pullRequest(number: $number) { id state isDraft headRefOid mergeable mergeStateStatus }
  }
}`;

// `expectedHeadOid` makes GitHub refuse a head that moved after the read below.
const MERGE_MUTATION = `mutation VoltMergePullRequest($id: ID!, $method: PullRequestMergeMethod!, $head: GitObjectID!) {
  mergePullRequest(input: { pullRequestId: $id, mergeMethod: $method, expectedHeadOid: $head }) {
    pullRequest { merged state }
  }
}`;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parse(result: GitHubCliResult): Record<string, unknown> | undefined {
	if (result.outputLimited || result.timedOut) return undefined;
	try {
		const parsed: unknown = JSON.parse(result.stdout.toString("utf8"));
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/** A pull request as GitHub reports it just before a merge. */
interface Read {
	id: string;
	state: string;
	/** Lowercase. */
	headRefOid: string;
	pullRequest: Record<string, unknown>;
	repository: Record<string, unknown>;
}

/**
 * Merge an open pull request of the repository `listOpenPullRequestsWithGitHubCli` lists in the same checkout.
 *
 * GitHub's API merges past a branch's unmet rules for an account allowed to bypass them, without asking. So the
 * pull request is read first and merged only when GitHub itself reports it ready, as the list would: open, on the
 * named head, not a draft, without conflicts, and not blocked by a rule. The mutation then names the head again,
 * so a push between the read and the merge is refused by GitHub.
 */
export async function mergePullRequestWithGitHubCli(
	request: CodeHostPullRequestMergeRequest,
): Promise<CodeHostPullRequestMergeResult> {
	const { cwd, number, signal } = request;
	const failure = (reason: CodeHostPullRequestMergeFailure): CodeHostPullRequestMergeResult => ({ ok: false, reason });
	const method = GITHUB_MERGE_METHODS.find((candidate) => candidate.id === request.method);
	if (!method) return failure("method_not_allowed");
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
		const target = await resolveGitHubReviewRepository(cwd, signal);
		if (!target) return failure("unsupported_repository");
		const graphql = (query: string, variables: Record<string, unknown>, abort?: AbortSignal) =>
			runGitHubCli(["api", "graphql", "--hostname", target.base.host, "--input", "-"], {
				cwd,
				input: JSON.stringify({ query, variables }),
				...(abort === undefined ? {} : { signal: abort }),
				stdoutMaxBytes: 64 * 1024,
				stderrMaxBytes: 32 * 1024,
				timeoutMs: 30_000,
				cancellationMessage: "GitHub pull request merge was cancelled.",
			});
		const read = async (): Promise<Read | CodeHostPullRequestMergeFailure> => {
			const result = await graphql(PULL_REQUEST_QUERY, { owner: target.owner, name: target.name, number }, signal);
			const data = parse(result)?.data;
			const repository = isRecord(data) ? data.repository : undefined;
			if (!isRecord(repository)) {
				return !result.ok &&
					unavailableReason(result.stderr, result.outputLimited, result.timedOut) === "not_authenticated"
					? "not_authenticated"
					: "failed";
			}
			// GitHub answers a number it has no pull request for with null.
			if (repository.pullRequest === null) return "not_open";
			const pullRequest = repository.pullRequest;
			if (
				!isRecord(pullRequest) ||
				typeof pullRequest.id !== "string" ||
				pullRequest.id.length === 0 ||
				typeof pullRequest.state !== "string" ||
				typeof pullRequest.headRefOid !== "string"
			) {
				return "failed";
			}
			return {
				id: pullRequest.id,
				state: pullRequest.state,
				headRefOid: pullRequest.headRefOid.toLowerCase(),
				pullRequest,
				repository,
			};
		};
		/** Why the pull request as read cannot be the one the caller asked to merge, this way. */
		const refusal = (current: Read): CodeHostPullRequestMergeFailure | undefined => {
			if (current.state !== "OPEN") return "not_open";
			if (current.headRefOid !== expectedHead) return "head_moved";
			return current.repository[method.setting] === true ? undefined : "method_not_allowed";
		};

		let current = await read();
		if (typeof current === "string") return failure(current);
		let refused = refusal(current);
		if (refused) return failure(refused);
		let standing = mergeStanding(current.pullRequest, undefined, undefined).mergeState;
		if (standing === undefined) {
			// The first read asked GitHub to compute it; one more read usually has the answer.
			await sleep(MERGEABILITY_RETRY_DELAY_MS, signal);
			current = await read();
			if (typeof current === "string") return failure(current);
			refused = refusal(current);
			if (refused) return failure(refused);
			standing = mergeStanding(current.pullRequest, undefined, undefined).mergeState;
		}
		if (standing !== "ready") return failure("blocked");

		signal?.throwIfAborted();
		// Not cancellable: once GitHub is asked, its answer is the only way to know what happened.
		asked = true;
		const result = await graphql(MERGE_MUTATION, { id: current.id, method: method.graphql, head: expectedHead });
		const answer = parse(result);
		const data = answer?.data;
		const payload = isRecord(data) ? data.mergePullRequest : undefined;
		const merged = isRecord(payload) ? payload.pullRequest : undefined;
		if (isRecord(merged) && (merged.merged === true || merged.state === "MERGED")) {
			return { ok: true, repository: target.base.path };
		}
		const errors = Array.isArray(answer?.errors) ? answer.errors.filter(isRecord) : [];
		// GitHub said neither that it merged nor that it refused: the outcome is not known.
		if (errors.length === 0) return failure("failed");
		if (errors.some((error) => error.type === "FORBIDDEN" || error.type === "INSUFFICIENT_SCOPES")) {
			return failure("not_permitted");
		}
		// GitHub refused. Say so by what changed since the read, when something did.
		const after = await read().catch(() => undefined);
		if (after !== undefined && typeof after !== "string") {
			if (after.state !== "OPEN") return failure("not_open");
			if (after.headRefOid !== expectedHead) return failure("head_moved");
		}
		return failure("blocked");
	} catch {
		return failure(signal?.aborted && !asked ? "cancelled" : "failed");
	}
}
