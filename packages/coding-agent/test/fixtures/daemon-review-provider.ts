// Preloaded only in the private daemon harness. Keep provider selection, Git
// and session persistence real, but serve PR metadata and refs entirely locally.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
	type CodeHostOpenPullRequest,
	canonicalizeGitHubRemoteUrl,
	githubCliCodeHostProvider,
	type ReviewCodeHostContextCaptureOptions,
} from "../../src/core/code-host/index.ts";

const remoteUrl = process.env.VOLT_TEST_REVIEW_REMOTE;
if (remoteUrl) {
	const repository = canonicalizeGitHubRemoteUrl("https://github.com/example/project.git")!;
	githubCliCodeHostProvider.canonicalizeRemoteUrl = (url) => (url === remoteUrl ? repository : null);
	githubCliCodeHostProvider.listOpenPullRequests = async ({ cwd, limit, signal }) => {
		const file = join(remoteUrl, "listing");
		const mode = existsSync(file) ? readFileSync(file, "utf8") : "open";
		if (mode === "not_authenticated" || mode === "unsupported_repository") return { ok: false, reason: mode };
		if (mode === "failed") throw new Error(`Private provider error at ${cwd}`);
		if (mode === "hold") {
			writeFileSync(join(remoteUrl, "listing-started"), cwd);
			while (!existsSync(join(remoteUrl, "release"))) await delay(25, undefined, { signal });
		}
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
	githubCliCodeHostProvider.resolvePullRequestCheckout = async ({ number }) => {
		if (number !== "414") throw new Error("Unexpected PR number");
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
					headRefOid: readFileSync(join(remoteUrl, "head-oid"), "utf8"),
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
