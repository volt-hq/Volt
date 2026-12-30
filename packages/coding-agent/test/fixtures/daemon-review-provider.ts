// Preloaded only in the private daemon harness. Keep provider selection, Git
// and session persistence real, but serve PR metadata and refs entirely locally.
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	type CodeHostOpenPullRequest,
	canonicalizeGitHubRemoteUrl,
	githubCliCodeHostProvider,
	type ReviewCodeHostContextCaptureOptions,
} from "../../src/core/code-host/index.ts";
import { runPrReviewGit as runGit } from "../../src/daemon/pr-review-git.ts";

const remoteUrl = process.env.VOLT_TEST_REVIEW_REMOTE;
const hold = remoteUrl && join(remoteUrl, "hold");
const held = hold && existsSync(hold) ? readFileSync(hold, "utf8") : undefined;

async function waitForCancellation(remote: string, stage: string, cwd: string, signal?: AbortSignal) {
	writeFileSync(join(remote, `${stage}-started`), cwd);
	try {
		await delay(30_000, undefined, { signal });
	} finally {
		if (signal?.aborted) writeFileSync(join(remote, `${stage}-cancelled`), "");
	}
}

// Gate only the adapter's Git runner, keeping the real local operations and process lifecycle.
if (held === "fetch" || held === "create" || held === "created") {
	registerHooks({
		resolve(specifier, context, nextResolve) {
			if (specifier === "./src/daemon/pr-review-git.ts") return { url: import.meta.url, shortCircuit: true };
			return nextResolve(specifier, context);
		},
	});
}
export const runPrReviewGit: typeof runGit = async (args, cwd, options) => {
	if (
		remoteUrl &&
		((held === "fetch" && args[0] === "fetch") || (held === "create" && args.includes("--git-common-dir")))
	) {
		await waitForCancellation(remoteUrl, held, cwd, options?.signal);
	}
	const result = await runGit(args, cwd, options);
	if (remoteUrl && held === "created" && args[0] === "read-tree" && result.ok) {
		// Pause after Git populated the checkout, before Rust can see the outcome.
		const disconnected = once(process.stdin, "end", { signal: AbortSignal.timeout(15_000) });
		writeFileSync(join(remoteUrl, "created-started"), cwd);
		await disconnected;
	}
	return result;
};

if (remoteUrl) {
	const repository = canonicalizeGitHubRemoteUrl("https://github.com/example/project.git")!;
	githubCliCodeHostProvider.canonicalizeRemoteUrl = (url) => (url === remoteUrl ? repository : null);
	githubCliCodeHostProvider.listOpenIssues = async ({ cwd, limit, signal }) => {
		const file = join(remoteUrl, "issues");
		const mode = existsSync(file) ? readFileSync(file, "utf8") : "open";
		if (mode === "issues_disabled" || mode === "not_authenticated" || mode === "repository_ambiguous") {
			return { ok: false, reason: mode };
		}
		if (mode === "failed") throw new Error(`Private provider error at ${cwd}`);
		if (mode === "hold") {
			writeFileSync(join(remoteUrl, "issues-started"), cwd);
			try {
				await delay(30_000, undefined, { signal });
			} finally {
				if (signal?.aborted) writeFileSync(join(remoteUrl, "issues-cancelled"), "");
			}
		}
		const issues = Array.from({ length: mode === "large" ? 101 : 1 }, (_, i) => ({
			number: 505 - i,
			title: mode === "large" ? "a".repeat(500) : `Issue ${cwd}`,
			url: `https://github.com/example/project/issues/${505 - i}`,
			author: "alice",
			updatedAt: 1795168800000,
			labels: [
				{ name: "bug", color: "F0a0b1", description: "private" },
				{ name: "help", color: "invalid" },
			],
			assignees: ["bob"],
			viewerIsAuthor: false,
			viewerIsAssigned: true,
			commentCount: 2,
			body: "private body",
		}));
		return {
			ok: true,
			repository: repository.path,
			viewer: { login: "bob", canMerge: true },
			issues: issues.slice(0, limit),
			openCount: issues.length,
			truncated: issues.length > limit,
		};
	};
	// Existing review-only fixtures model a provider that lists but cannot merge.
	// Never leave a real merge implementation installed in this harness.
	const mergeMode = join(remoteUrl, "merge");
	if (!existsSync(mergeMode)) {
		delete githubCliCodeHostProvider.mergePullRequest;
	} else {
		githubCliCodeHostProvider.mergePullRequest = async ({ cwd, number, method, headRefOid, signal }) => {
			const mode = readFileSync(mergeMode, "utf8");
			writeFileSync(join(remoteUrl, "merge-request"), JSON.stringify({ cwd, number, method, headRefOid }));
			if (mode === "failed") throw new Error(`Private provider error at ${cwd}`);
			if (mode === "hold" || mode === "sent") {
				// Simulate preflight versus a write already sent: only the former can be aborted.
				while (!existsSync(join(remoteUrl, "release"))) {
					if (signal?.aborted) {
						writeFileSync(join(remoteUrl, "merge-cancelled"), "");
						if (mode === "hold") return { ok: false, reason: "cancelled" };
						break;
					}
					await delay(25);
				}
			}
			if (number !== 414) return { ok: false, reason: "not_open" };
			if (headRefOid !== readFileSync(join(remoteUrl, "head-oid"), "utf8")) {
				return { ok: false, reason: "head_moved" };
			}
			if (method !== "squash") return { ok: false, reason: "method_not_allowed" };
			return { ok: true, repository: mode === "invalid" ? "" : repository.path };
		};
	}
	githubCliCodeHostProvider.listOpenPullRequests = async ({ cwd, limit, signal }) => {
		const file = join(remoteUrl, "listing");
		const mode = existsSync(file) ? readFileSync(file, "utf8") : "open";
		if (mode === "not_authenticated" || mode === "unsupported_repository") return { ok: false, reason: mode };
		if (mode === "failed") throw new Error(`Private provider error at ${cwd}`);
		if (mode === "hold") await waitForCancellation(remoteUrl, "listing", cwd, signal);
		const mergeMethods = [{ id: "squash", label: "Squash and Merge" }];
		const pullRequests: CodeHostOpenPullRequest[] = [
			{
				number: 414,
				title: `Review ${cwd}`,
				url: "https://github.com/example/project/pull/414",
				headRefName: "topic",
				headRefOid: readFileSync(join(remoteUrl, "head-oid"), "utf8"),
				isDraft: true,
				author: "alice",
				baseRefName: "main",
				updatedAt: 1795168800000,
				checks: {
					state: "failing",
					totalCount: 3,
					passedCount: 1,
					failedCount: 1,
					pendingCount: 1,
					neutralCount: 0,
					unknownCount: 0,
				},
				reviewDecision: "changes_requested",
				mergeState: "blocked",
				mergeBlocker: "draft",
				mergeMethods,
				viewerIsAuthor: false,
				viewerReviewRequested: true,
			},
			{
				number: 400,
				title: "Ready",
				url: "https://github.com/example/project/pull/400",
				headRefName: "other",
				isDraft: false,
			},
		];
		if (mode === "large") {
			for (let number = 399; number >= 350; number--) {
				pullRequests.push({
					number,
					title: "a".repeat(500),
					url: `https://github.com/example/project/pull/${number}`,
					headRefName: "b".repeat(950),
					isDraft: false,
				});
			}
		}
		return {
			ok: true,
			repository: repository.path,
			viewer: { login: "bob", canMerge: true },
			mergeMethods,
			pullRequests: pullRequests.slice(0, limit),
			truncated: pullRequests.length > limit,
		};
	};
	const url = "https://github.com/example/project/pull/414";
	const ref = (name: string) =>
		execFileSync("git", ["rev-parse", "--verify", name], {
			cwd: remoteUrl,
			encoding: "utf8",
			windowsHide: true,
		}).trim();
	const capture = ({ cwd, number, remote, expectedUrl }: ReviewCodeHostContextCaptureOptions) => {
		if (
			cwd !== readFileSync(join(remoteUrl, "source"), "utf8") ||
			number !== "414" ||
			remote !== "origin" ||
			expectedUrl !== url
		) {
			throw new Error("Capture did not use the prepared source");
		}
		return {
			ok: true as const,
			pullRequest: {
				providerId: "github",
				number: 414,
				url,
				title: "Review the change",
				body: "Change value.txt",
				baseRefName: "main",
				headRefName: "topic",
				baseRefOid: ref("refs/heads/main"),
				headRefOid: ref("refs/pull/414/head"),
			},
			fetchPlan: {
				remote,
				remoteUrl,
				base: { remoteRef: "refs/heads/main", localRef: "refs/review/base" },
				head: { remoteRef: "refs/pull/414/head", localRef: "refs/review/head" },
				diffCommand: "git diff main...topic",
			},
		};
	};
	githubCliCodeHostProvider.capturePullRequestIdentity = async (options) => capture(options);
	githubCliCodeHostProvider.capturePullRequestContext = async (options) => ({
		...capture(options),
		context: {
			manifest: {
				status: "complete",
				capturedAt: new Date().toISOString(),
				linkedIssueCount: 0,
				discussionEntryCount: 0,
				renderedLinkedIssueCount: 0,
				renderedDiscussionEntryCount: 0,
				renderedBytes: 0,
				limitations: [],
				fingerprint: "d".repeat(64),
			},
			linkedIssues: [],
			discussionEntries: [],
			rendered: "",
		},
	});
	githubCliCodeHostProvider.verifyPullRequestHead = async (_cwd, pr) => {
		if (pr.number !== 414 || pr.url !== url || pr.headRefOid !== ref("refs/pull/414/head"))
			throw new Error("PR moved");
	};
	githubCliCodeHostProvider.resolvePullRequestCheckout = async ({ cwd, number, remote, signal }) => {
		if (number !== "414") throw new Error("Unexpected PR number");
		const stage = remote === "origin" ? "validate" : "resolve";
		if (held === stage) await waitForCancellation(remoteUrl, stage, cwd, signal);
		// Only placement validation supplies the pinned remote. Advance the provider
		// independently of the fetched ref so local checks alone still pass.
		const recheck = join(remoteUrl, "recheck-head-oid");
		const headFile = remote === "origin" && existsSync(recheck) ? recheck : join(remoteUrl, "head-oid");
		return {
			ok: true,
			target: {
				pullRequest: {
					provider: "github",
					number: 414,
					url,
					title: "Review the change",
					repository: repository.path,
					headRefName: "topic",
					headRefOid: readFileSync(headFile, "utf8"),
				},
				repository,
				headRepository: repository,
				remote: "origin",
				remoteUrl,
				headRef: "refs/pull/414/head",
			},
		};
	};
}
