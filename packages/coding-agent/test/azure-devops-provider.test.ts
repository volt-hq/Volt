import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { azureDevOpsCodeHostProvider } from "../src/core/code-host/azure-devops-provider.ts";
import * as azureRemote from "../src/core/code-host/azure-devops-remote.ts";
import { requestAzureDevOps } from "../src/core/code-host/azure-devops-rest.ts";
import { canonicalizeGitHubRemoteUrl } from "../src/core/code-host/github-cli-discovery.ts";
import { findCodeHostIdentity, parseCodeHostPullRequestUrl } from "../src/core/code-host/identity.ts";
import {
	codeHostPullRequestDiscoveryProvider,
	listCodeHostPullRequestStatusProviders,
	type ReviewCodeHostPublishRequest,
	type ReviewPullRequestIdentity,
	resolveCodeHostProvider,
} from "../src/core/code-host/index.ts";
import { probeCurrentBranchPullRequest } from "../src/core/review.ts";
import { resolveReviewSnapshot } from "../src/core/review-snapshot.ts";

const AZURE_REMOTE_URL = "https://fabrikam@dev.azure.com/fabrikam/Fabrikam%20Fiber/_git/Fiber";
const PULL_REQUEST_URL = "https://dev.azure.com/fabrikam/Fabrikam%20Fiber/_git/Fiber/pullrequest/5";
const PROJECT_ID = "11111111-2222-3333-4444-555555555555";
const REPOSITORY_ID = "66666666-7777-8888-9999-000000000000";
const CANONICAL_ID = "azure-devops:dev.azure.com/fabrikam/fabrikam fiber/fiber";
const CREDENTIAL_VARIABLES = ["VOLT_ADO_PAT", "AZURE_DEVOPS_EXT_PAT", "PATH"] as const;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

interface Fixture {
	root: string;
	repository: string;
	remoteUrl: string;
	baseOid: string;
	headOid: string;
}

function createFixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "volt-azure-devops-"));
	const remote = join(root, "remote.git");
	mkdirSync(remote);
	git(remote, "init", "--bare", "--initial-branch=main");
	const repository = join(root, "work");
	mkdirSync(repository);
	git(repository, "init", "--initial-branch=main");
	git(repository, "config", "user.email", "review@example.test");
	git(repository, "config", "user.name", "Review Test");
	git(repository, "config", "commit.gpgsign", "false");
	writeFileSync(join(repository, "value.txt"), "base\n");
	git(repository, "add", "value.txt");
	git(repository, "commit", "-m", "base");
	git(repository, "remote", "add", "origin", remote);
	git(repository, "push", "origin", "main");
	const baseOid = git(repository, "rev-parse", "HEAD");
	git(repository, "checkout", "-b", "topic");
	writeFileSync(join(repository, "value.txt"), "head\n");
	git(repository, "commit", "-am", "head");
	git(repository, "push", "-u", "origin", "topic");
	const headOid = git(repository, "rev-parse", "HEAD");
	return { root, repository, remoteUrl: git(repository, "remote", "get-url", "origin"), baseOid, headOid };
}

const repositoryJson = { id: REPOSITORY_ID, name: "Fiber", project: { id: PROJECT_ID, name: "Fabrikam Fiber" } };

function pullRequestJson(fixture: Fixture, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		pullRequestId: 5,
		codeReviewId: 5,
		status: "active",
		isDraft: false,
		title: "Change value",
		description: "Sets the value to head.",
		sourceRefName: "refs/heads/topic",
		targetRefName: "refs/heads/main",
		mergeStatus: "conflicts",
		createdBy: { displayName: "Pat Author", uniqueName: "author@fabrikam.test" },
		lastMergeSourceCommit: { commitId: fixture.headOid },
		lastMergeTargetCommit: { commitId: fixture.baseOid },
		repository: repositoryJson,
		...overrides,
	};
}

interface FakeAzureDevOps {
	pullRequest: Record<string, unknown>;
	/** The source commit reported after the first metadata read. */
	laterHeadOid?: string;
	pullRequests?: unknown[];
	threads?: unknown[];
	statuses?: unknown[];
	evaluations?: unknown[];
	workItemReferences?: unknown[];
	workItems?: unknown[];
	workItemComments?: Record<string, unknown[]>;
	iterations?: unknown[];
	/** Change entries of every iteration against the common commit, served in pages. */
	changes?: unknown[];
	/** Responses that replace creating a thread, by the 1-based number of the thread POST. */
	postFailures?: Record<number, { status: number; body?: unknown }>;
	/**
	 * An `Authorization` header refused with `status`, by every organization or by `organization` only. With
	 * `connectionData`, the organization still serves its connection data to it, as to a token that only lacks a scope.
	 */
	refused?: { authorization: string; status: number; organization?: string; connectionData?: boolean };
}

interface RecordedRequest {
	url: URL;
	method: string;
	authorization: string | null;
	contentType: string | null;
	body?: unknown;
}

function installFakeAzureDevOps(state: FakeAzureDevOps): RecordedRequest[] {
	const requests: RecordedRequest[] = [];
	let pullRequestReads = 0;
	let threadPosts = 0;
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const headers = new Headers(init?.headers);
		const method = init?.method ?? "GET";
		const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
		// Like `fetch`, a request whose signal already aborted is not sent.
		if (init?.signal?.aborted) throw init.signal.reason;
		requests.push({
			url,
			method,
			authorization: headers.get("authorization"),
			contentType: headers.get("content-type"),
			...(body === undefined ? {} : { body }),
		});
		const path = decodeURIComponent(url.pathname).toLowerCase();
		const refused = state.refused;
		if (
			refused &&
			headers.get("authorization") === refused.authorization &&
			(refused.organization === undefined || path.startsWith(`/${refused.organization}/`)) &&
			!(refused.connectionData && path.endsWith("/_apis/connectiondata"))
		) {
			return new Response(JSON.stringify({ message: "TF400813: The user is not authorized." }), {
				status: refused.status,
				headers: { "content-type": "application/json; charset=utf-8" },
			});
		}
		const json = (body: unknown, status = 200): Response =>
			new Response(JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json; charset=utf-8; api-version=7.1" },
			});
		const byName = "/fabrikam/fabrikam fiber/_apis/git/repositories/fiber/pullrequests";
		const byId = `/fabrikam/${PROJECT_ID}/_apis/git/repositories/${REPOSITORY_ID}/pullrequests/5`;
		if (path === byName) return json({ value: state.pullRequests ?? [] });
		if (path === `${byName}/5`) {
			pullRequestReads++;
			return json(
				pullRequestReads > 1 && state.laterHeadOid
					? { ...state.pullRequest, lastMergeSourceCommit: { commitId: state.laterHeadOid } }
					: state.pullRequest,
			);
		}
		if (path === `${byName}/5/threads` && method === "POST") {
			threadPosts++;
			const failure = state.postFailures?.[threadPosts];
			if (failure) return json(failure.body ?? { message: "Service unavailable" }, failure.status);
			state.threads ??= [];
			const threads = state.threads;
			const id = Math.max(0, ...threads.map((thread) => Number((thread as { id: number }).id))) + 1;
			const thread = { ...(body as Record<string, unknown>), id, isDeleted: false };
			threads.push(thread);
			return json(thread);
		}
		if (path === `${byName}/5/threads`) return json({ value: state.threads ?? [] });
		if (path === `${byName}/5/iterations`) return json({ value: state.iterations ?? [] });
		if (
			/^\/fabrikam\/fabrikam fiber\/_apis\/git\/repositories\/fiber\/pullrequests\/5\/iterations\/\d+\/changes$/.test(
				path,
			)
		) {
			const changes = state.changes ?? [];
			const top = Number(url.searchParams.get("$top"));
			const skip = Number(url.searchParams.get("$skip"));
			const more = skip + top < changes.length;
			return json({
				changeEntries: changes.slice(skip, skip + top),
				nextSkip: more ? skip + top : 0,
				nextTop: more ? top : 0,
			});
		}
		if (/^\/[^/]+\/_apis\/connectiondata$/.test(path)) return json({ authenticatedUser: { id: "user" } });
		if (path === `${byId}/statuses`) return json({ value: state.statuses ?? [] });
		if (path === `${byId}/threads`) return json({ value: state.threads ?? [] });
		if (path === `${byId}/workitems`) return json({ value: state.workItemReferences ?? [] });
		if (path === `/fabrikam/${PROJECT_ID}/_apis/policy/evaluations`) return json({ value: state.evaluations ?? [] });
		if (path === "/fabrikam/_apis/wit/workitems") return json({ value: state.workItems ?? [] });
		const comments = /^\/fabrikam\/fabrikam fiber\/_apis\/wit\/workitems\/(\d+)\/comments$/.exec(path);
		if (comments?.[1]) return json({ comments: state.workItemComments?.[comments[1]] ?? [] });
		return json({ message: `No fixture for ${path}` }, 404);
	});
	return requests;
}

function installAzureCli(directory: string, source: string): string {
	const bin = join(directory, "bin");
	mkdirSync(bin, { recursive: true });
	const script = join(bin, "fake-az.mjs");
	writeFileSync(script, source);
	if (process.platform === "win32") {
		writeFileSync(
			join(bin, "az.cmd"),
			`@echo off\r\n"${process.execPath}" "${script}" %*\r\nexit /b %errorlevel%\r\n`,
		);
	} else {
		const executable = join(bin, "az");
		writeFileSync(executable, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
		chmodSync(executable, 0o755);
	}
	return bin;
}

const MAX_PULL_REQUEST_NUMBER = 2_147_483_647;

function pullRequestIdentity(fixture: Fixture): ReviewPullRequestIdentity {
	return {
		providerId: "azure-devops",
		number: 5,
		title: "Change value",
		body: "",
		url: PULL_REQUEST_URL,
		baseRefName: "main",
		headRefName: "topic",
		baseRefOid: fixture.baseOid,
		headRefOid: fixture.headOid,
	};
}

describe("Azure DevOps code-host provider", () => {
	let fixture: Fixture;
	const saved = new Map<string, string | undefined>();

	beforeEach(() => {
		fixture = createFixture();
		for (const variable of CREDENTIAL_VARIABLES) saved.set(variable, process.env[variable]);
		process.env.VOLT_ADO_PAT = "test-pat";
		// Model the local transport fixture as its Azure DevOps repository; remote selection and fetch use it.
		const canonicalize = azureRemote.canonicalizeAzureDevOpsRemoteUrl;
		vi.spyOn(azureRemote, "canonicalizeAzureDevOpsRemoteUrl").mockImplementation((value) =>
			canonicalize(value === fixture.remoteUrl ? AZURE_REMOTE_URL : value),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		for (const [variable, value] of saved) {
			if (value === undefined) delete process.env[variable];
			else process.env[variable] = value;
		}
		rmSync(fixture.root, { recursive: true, force: true });
	});

	it("recognizes Azure DevOps remote forms that GitHub does not claim", () => {
		vi.restoreAllMocks();
		for (const remote of [
			"https://dev.azure.com/fabrikam/Fabrikam%20Fiber/_git/Fiber",
			AZURE_REMOTE_URL,
			"git@ssh.dev.azure.com:v3/fabrikam/Fabrikam%20Fiber/Fiber",
			"ssh://git@ssh.dev.azure.com/v3/fabrikam/Fabrikam%20Fiber/Fiber",
			"https://fabrikam.visualstudio.com/Fabrikam%20Fiber/_git/Fiber",
			"https://fabrikam.visualstudio.com/DefaultCollection/Fabrikam%20Fiber/_git/Fiber",
			"fabrikam@vs-ssh.visualstudio.com:v3/fabrikam/Fabrikam%20Fiber/Fiber",
		]) {
			expect(azureRemote.canonicalizeAzureDevOpsRemoteUrl(remote)?.canonicalId, remote).toBe(CANONICAL_ID);
			expect(canonicalizeGitHubRemoteUrl(remote), remote).toBeNull();
		}
		for (const remote of [
			"https://fabrikam:secret@dev.azure.com/fabrikam/Fabrikam%20Fiber/_git/Fiber",
			"https://someone@dev.azure.com/fabrikam/Fabrikam%20Fiber/_git/Fiber",
			"http://dev.azure.com/fabrikam/Fabrikam%20Fiber/_git/Fiber",
			"https://dev.azure.com/fabrikam/Fabrikam%20Fiber/_git/Fiber?x=1",
			"https://dev.azure.com/fabrikam/_git/Fiber",
			"https://dev.azure.com/-fabrikam/Fabrikam%20Fiber/_git/Fiber",
			"https://dev.azure.com/fabrikam/Fabrikam%2FFiber/_git/Fiber",
			"git@ssh.dev.azure.com:v2/fabrikam/Fabrikam%20Fiber/Fiber",
			"https://github.com/fabrikam/fiber",
			"git@github.com:fabrikam/fiber.git",
		]) {
			expect(azureRemote.canonicalizeAzureDevOpsRemoteUrl(remote), remote).toBeNull();
		}
		expect(parseCodeHostPullRequestUrl(PULL_REQUEST_URL)).toEqual({ url: PULL_REQUEST_URL, number: 5 });
		expect(parseCodeHostPullRequestUrl("https://github.com/fabrikam/fiber/pull/3")).toMatchObject({ number: 3 });
		for (const url of [
			`${PULL_REQUEST_URL}?_a=files`,
			PULL_REQUEST_URL.replace("/5", "/0"),
			PULL_REQUEST_URL.replace("https:", "http:"),
		]) {
			expect(parseCodeHostPullRequestUrl(url), url).toBeUndefined();
		}
		expect(findCodeHostIdentity("azure-devops")?.isCanonicalPullRequestCheckout).toBe(
			azureDevOpsCodeHostProvider.isCanonicalPullRequestCheckout,
		);
	});

	it("captures a numbered pull request's work items, discussion, checks, and source-branch snapshot", async () => {
		const author = { displayName: "Rae Viewer", uniqueName: "reviewer@fabrikam.test" };
		const requests = installFakeAzureDevOps({
			pullRequest: pullRequestJson(fixture),
			statuses: [
				{ id: 1, state: "pending", context: { genre: "ci", name: "build" } },
				{ id: 2, state: "succeeded", context: { genre: "ci", name: "build" } },
			],
			evaluations: [
				{ status: "running", configuration: { isEnabled: true } },
				{ status: "rejected", configuration: { isEnabled: false } },
				// "Require a merge strategy" is unmet until a completion names one: how to complete, not a check.
				{
					status: "rejected",
					configuration: { isEnabled: true, type: { id: "FA4E907D-C16B-4A4C-9DFA-4916E5D171AB" } },
				},
			],
			threads: [
				{
					id: 2,
					status: "active",
					threadContext: {
						filePath: "/value.txt",
						rightFileStart: { line: 1, offset: 1 },
						rightFileEnd: { line: 1, offset: 5 },
					},
					comments: [
						{ id: 2, parentCommentId: 1, content: "It is the new value.", commentType: "text", author },
						{ id: 1, parentCommentId: 0, content: "Why head?", commentType: "text", author },
					],
				},
				{
					id: 1,
					status: "fixed",
					threadContext: null,
					comments: [{ id: 1, parentCommentId: 0, content: "Looks right.", commentType: "text", author }],
				},
				{
					id: 3,
					status: "active",
					comments: [{ id: 1, content: "Rae Viewer voted 10", commentType: "system", author }],
				},
				{
					id: 4,
					isDeleted: true,
					comments: [{ id: 1, content: "Deleted thread", commentType: "text", author }],
				},
			],
			workItemReferences: [{ id: "42" }],
			workItems: [
				{
					id: 42,
					fields: {
						"System.Title": "Value is wrong",
						"System.Description": "<p>It should be head.</p>",
						"System.State": "Active",
						"System.Reason": "New",
						"System.TeamProject": "Fabrikam Fiber",
						"System.CreatedBy": { displayName: "Pm", uniqueName: "pm@fabrikam.test" },
					},
				},
			],
			workItemComments: { "42": [{ id: 9, text: "Confirmed.", createdBy: author }] },
		});

		const snapshot = await resolveReviewSnapshot({ kind: "pr", number: "5" }, fixture.repository, {
			maxCommitRefBytes: 1_024,
			maxPullRequestNumber: MAX_PULL_REQUEST_NUMBER,
		});
		if ("error" in snapshot) throw new Error(snapshot.error);
		try {
			expect(snapshot.identity).toMatchObject({ baseCommit: fixture.baseOid, headCommit: fixture.headOid });
			expect(snapshot.identity.pullRequest).toEqual({
				providerId: "azure-devops",
				number: 5,
				title: "Change value",
				body: "Sets the value to head.",
				url: PULL_REQUEST_URL,
				baseRefName: "main",
				headRefName: "topic",
				baseRefOid: fixture.baseOid,
				headRefOid: fixture.headOid,
				author: { login: "author@fabrikam.test" },
				reviewState: "ready",
				mergeability: "conflicting",
				checks: {
					state: "pending",
					totalCount: 2,
					passedCount: 1,
					pendingCount: 1,
					failedCount: 0,
					neutralCount: 0,
					unknownCount: 0,
				},
				observedAt: expect.any(Number),
			});
			expect(snapshot.diffCommand).toBe(`git diff ${fixture.baseOid}...${fixture.headOid}`);
			expect(snapshot.changedFiles.map((file) => file.path)).toEqual(["value.txt"]);

			const context = snapshot.codeHostContext;
			expect(context?.manifest).toMatchObject({
				status: "complete",
				linkedIssueCount: 1,
				discussionEntryCount: 4,
				limitations: [],
			});
			expect(context?.linkedIssues).toEqual([
				expect.objectContaining({
					id: "42",
					repository: "Fabrikam Fiber",
					number: 42,
					title: "Value is wrong",
					body: "<p>It should be head.</p>",
					url: "https://dev.azure.com/fabrikam/Fabrikam%20Fiber/_workitems/edit/42",
					state: "Active",
					relationship: "manual",
				}),
			]);
			expect(context?.discussionEntries.map((entry) => [entry.kind, entry.id, entry.replyToId])).toEqual([
				["pr-comment", "thread/1/comment/1", undefined],
				["review-thread-comment", "thread/2/comment/1", undefined],
				["review-thread-comment", "thread/2/comment/2", "thread/2/comment/1"],
				["linked-issue-comment", "workitem/42/comment/9", undefined],
			]);
			expect(context?.discussionEntries[0]?.thread).toMatchObject({ id: "1", isResolved: true });
			expect(context?.discussionEntries[1]?.thread).toMatchObject({
				id: "2",
				isResolved: false,
				path: "value.txt",
				line: 1,
				diffSide: "RIGHT",
			});
			expect(context?.rendered).toMatch(/^# Azure DevOps pull request context\n/);
			expect(context?.rendered).not.toContain("voted");
			expect(context?.rendered).not.toContain("Deleted thread");
		} finally {
			await snapshot.dispose();
		}
		expect(requests.length).toBeGreaterThan(0);
		for (const request of requests) {
			expect(request.url.host).toBe("dev.azure.com");
			expect(request.authorization).toBe(`Basic ${Buffer.from(":test-pat").toString("base64")}`);
		}
	});

	it("resolves the current branch's active pull request through the registry", async () => {
		installFakeAzureDevOps({
			pullRequest: pullRequestJson(fixture),
			pullRequests: [
				{
					pullRequestId: 3,
					status: "abandoned",
					title: "Earlier attempt",
					sourceRefName: "refs/heads/topic",
					repository: repositoryJson,
				},
				{
					pullRequestId: 5,
					status: "active",
					title: "Change value",
					sourceRefName: "refs/heads/topic",
					repository: repositoryJson,
				},
				{
					pullRequestId: 7,
					status: "active",
					title: "From a fork",
					sourceRefName: "refs/heads/topic",
					forkSource: { repository: { id: "fork" } },
					repository: repositoryJson,
				},
			],
		});
		const resolved = await resolveCodeHostProvider({ cwd: fixture.repository });
		expect(resolved.ok && resolved.provider).toBe(azureDevOpsCodeHostProvider);
		await expect(probeCurrentBranchPullRequest(fixture.repository)).resolves.toEqual({
			number: 5,
			title: "Change value",
			url: PULL_REQUEST_URL,
		});
		const captured = await azureDevOpsCodeHostProvider.capturePullRequestIdentity({
			cwd: fixture.repository,
			expectedUrl: PULL_REQUEST_URL,
			maxPullRequestNumber: MAX_PULL_REQUEST_NUMBER,
		});
		expect(captured).toMatchObject({
			ok: true,
			pullRequest: { number: 5, headRefName: "topic", headRefOid: fixture.headOid },
			fetchPlan: {
				remote: "origin",
				remoteUrl: fixture.remoteUrl,
				base: { remoteRef: "refs/heads/main" },
				head: { remoteRef: "refs/heads/topic" },
			},
		});
	});

	it("refuses fork pull requests, a mismatched selection, and a head that moved during capture", async () => {
		const capture = (expectedUrl?: string) =>
			azureDevOpsCodeHostProvider.capturePullRequestIdentity({
				cwd: fixture.repository,
				number: "5",
				...(expectedUrl === undefined ? {} : { expectedUrl }),
				maxPullRequestNumber: MAX_PULL_REQUEST_NUMBER,
			});
		installFakeAzureDevOps({ pullRequest: pullRequestJson(fixture, { forkSource: { repository: { id: "fork" } } }) });
		await expect(capture()).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("Pull requests from Azure DevOps forks are not supported yet"),
		});

		vi.mocked(globalThis.fetch).mockRestore();
		installFakeAzureDevOps({ pullRequest: pullRequestJson(fixture) });
		await expect(capture(PULL_REQUEST_URL.replace("/5", "/6"))).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("does not match the resolved review target"),
		});

		vi.mocked(globalThis.fetch).mockRestore();
		installFakeAzureDevOps({ pullRequest: pullRequestJson(fixture), laterHeadOid: "c".repeat(40) });
		await expect(capture()).resolves.toMatchObject({
			ok: false,
			error: "The pull request moved while Volt captured its Azure DevOps context. Retry the review.",
		});
	});

	it("verifies the head without a CLI", async () => {
		const state: FakeAzureDevOps = { pullRequest: pullRequestJson(fixture) };
		installFakeAzureDevOps(state);
		const identity = pullRequestIdentity(fixture);
		await expect(azureDevOpsCodeHostProvider.verifyPullRequestHead(fixture.repository, identity)).resolves.toBe(
			undefined,
		);
		await expect(
			azureDevOpsCodeHostProvider.verifyPullRequestHead(fixture.repository, identity, { command: ["az"] }),
		).rejects.toThrow("no CLI command applies");
		state.pullRequest = pullRequestJson(fixture, { lastMergeSourceCommit: { commitId: "d".repeat(40) } });
		await expect(azureDevOpsCodeHostProvider.verifyPullRequestHead(fixture.repository, identity)).rejects.toThrow(
			"The pull request head moved after this review was captured.",
		);
	});

	// Regression: #1399
	it("resolves a pull request's checkout as its source branch in the repository itself", async () => {
		const state: FakeAzureDevOps = { pullRequest: pullRequestJson(fixture) };
		const requests = installFakeAzureDevOps(state);
		const resolve = (options: { number?: string; expectedUrl?: string } = { number: "5" }) =>
			azureDevOpsCodeHostProvider.resolvePullRequestCheckout({
				cwd: fixture.repository,
				maxPullRequestNumber: MAX_PULL_REQUEST_NUMBER,
				...options,
			});
		const repository = {
			providerId: "azure-devops",
			host: "dev.azure.com",
			path: "fabrikam/fabrikam fiber/fiber",
			canonicalId: CANONICAL_ID,
		};

		const resolved = await resolve({ number: "5", expectedUrl: PULL_REQUEST_URL.toLowerCase() });
		expect(resolved).toEqual({
			ok: true,
			target: {
				pullRequest: {
					provider: "azure-devops",
					// With the casing Azure DevOps reports, not the selection's.
					url: PULL_REQUEST_URL,
					number: 5,
					title: "Change value",
					repository: repository.path,
					headRefName: "topic",
					headRefOid: fixture.headOid,
				},
				repository,
				headRepository: repository,
				remote: "origin",
				remoteUrl: fixture.remoteUrl,
				headRef: "refs/heads/topic",
			},
		});
		if (!resolved.ok) throw new Error(resolved.error);
		const { target } = resolved;
		// Azure Repos publishes no ref for a pull request's head: the source branch is what a fetch names.
		expect(git(fixture.repository, "ls-remote", target.remoteUrl, target.headRef)).toBe(
			`${fixture.headOid}\trefs/heads/topic`,
		);
		expect(requests.map((request) => `${request.method} ${request.url.pathname}${request.url.search}`)).toEqual([
			"GET /fabrikam/fabrikam%20fiber/_apis/git/repositories/fiber/pullrequests/5?api-version=7.1",
		]);
		const { isCanonicalPullRequestCheckout } = azureDevOpsCodeHostProvider;
		expect(isCanonicalPullRequestCheckout(target.pullRequest, CANONICAL_ID, CANONICAL_ID)).toBe(true);
		for (const pullRequest of [
			{ ...target.pullRequest, url: PULL_REQUEST_URL.replace("/5", "/6") },
			{ ...target.pullRequest, url: `${PULL_REQUEST_URL}?_a=files` },
			{ ...target.pullRequest, repository: "fabrikam/other/fiber" },
			{ ...target.pullRequest, provider: "github" },
		]) {
			expect(isCanonicalPullRequestCheckout(pullRequest, CANONICAL_ID, CANONICAL_ID), pullRequest.url).toBe(false);
		}
		// A head in another repository is a fork's, which is never checked out.
		const other = "azure-devops:dev.azure.com/fabrikam/fabrikam fiber/fork";
		expect(isCanonicalPullRequestCheckout(target.pullRequest, CANONICAL_ID, other)).toBe(false);
		expect(isCanonicalPullRequestCheckout(target.pullRequest, other, other)).toBe(false);

		// The checked-out branch's own pull request, found by its source branch.
		state.pullRequests = [state.pullRequest];
		expect(await resolve({})).toEqual(resolved);
		// Found by the branch, and then read as another branch's: not the checked-out branch's pull request.
		state.pullRequest = pullRequestJson(fixture, { sourceRefName: "refs/heads/main" });
		await expect(resolve({})).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("identity could not be verified"),
		});
		state.pullRequest = pullRequestJson(fixture);

		await expect(resolve({ number: "5", expectedUrl: PULL_REQUEST_URL.replace("/5", "/6") })).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("does not match the resolved checkout target"),
		});
		for (const number of ["0", "05", "2147483648", "five"]) {
			await expect(resolve({ number }), number).resolves.toMatchObject({
				ok: false,
				error: "Specify a valid positive PR number within the supported range.",
			});
		}
		for (const [overrides, message] of [
			[{ forkSource: { repository: { id: "fork" } } }, "forks are not supported yet"],
			[{ sourceRefName: "refs/pull/5/merge" }, "identity could not be verified"],
			[{ sourceRefName: "refs/heads/-topic" }, "identity could not be verified"],
			[{ lastMergeSourceCommit: null }, "identity could not be verified"],
			[{ title: "Change\nvalue" }, "identity could not be verified"],
			[{ pullRequestId: 6 }, "identity could not be verified"],
			[{ repository: { ...repositoryJson, name: "Other" } }, "identity could not be verified"],
		] as const) {
			state.pullRequest = pullRequestJson(fixture, overrides);
			const refused = await resolve();
			expect(refused, message).toMatchObject({ ok: false, error: expect.stringContaining(message) });
			// What a remote client is told is what the host is told.
			if (!refused.ok) expect(refused.remoteError).toBe(refused.error);
		}

		state.pullRequest = pullRequestJson(fixture);
		// No personal access token, and an Azure CLI that is not signed in.
		process.env.VOLT_ADO_PAT = "";
		process.env.AZURE_DEVOPS_EXT_PAT = "";
		process.env.PATH = `${installAzureCli(fixture.root, "process.exit(1);")}${delimiter}${process.env.PATH ?? ""}`;
		await expect(resolve()).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("Check Azure DevOps credentials"),
		});
		const controller = new AbortController();
		controller.abort();
		await expect(
			azureDevOpsCodeHostProvider.resolvePullRequestCheckout({
				cwd: fixture.repository,
				number: "5",
				maxPullRequestNumber: MAX_PULL_REQUEST_NUMBER,
				signal: controller.signal,
			}),
		).resolves.toEqual({
			ok: false,
			error: "Pull request checkout resolution was cancelled.",
			remoteError: "Pull request checkout resolution was cancelled.",
		});
	});

	it("publishes findings and the summary as marked threads, posting only missing ones when published again", async () => {
		const state: FakeAzureDevOps = {
			pullRequest: pullRequestJson(fixture),
			threads: [{ id: 1, status: "active", comments: [{ id: 1, content: "Earlier", commentType: "text" }] }],
			iterations: [
				{ id: 1, sourceRefCommit: { commitId: fixture.baseOid }, commonRefCommit: { commitId: fixture.baseOid } },
				{ id: 2, sourceRefCommit: { commitId: fixture.headOid }, commonRefCommit: { commitId: fixture.baseOid } },
				// Retargeted after the review: the same head against another merge base is not the reviewed diff.
				{ id: 3, sourceRefCommit: { commitId: fixture.headOid }, commonRefCommit: { commitId: "e".repeat(40) } },
			],
			// More changes than one page holds, so the reviewed files are on the second page.
			changes: [
				...Array.from({ length: 2_000 }, (_, index) => ({
					changeTrackingId: index + 10,
					item: { path: `/filler/${index}.txt` },
				})),
				{ changeTrackingId: 3, item: { path: "/other.txt" } },
				{ changeTrackingId: 4, item: { path: "/value.txt" } },
			],
			postFailures: { 2: { status: 400, body: { message: "Line 3 is outside\nthe file." } } },
		};
		const requests = installFakeAzureDevOps(state);
		const publish = () =>
			azureDevOpsCodeHostProvider.publishPullRequestReview({
				cwd: fixture.repository,
				runId: "review:7",
				pullRequest: pullRequestIdentity(fixture),
				mergeBaseCommit: fixture.baseOid,
				body: "Volt review (review:7)",
				comments: [
					{ findingId: "f1", path: "value.txt", side: "head", startLine: 1, endLine: 1, body: "Finding one" },
					{ findingId: "f2", path: "other.txt", side: "base", startLine: 2, endLine: 3, body: "Finding two" },
				],
			});
		const posts = () => requests.filter((request) => request.method === "POST").map((request) => request.body);
		const marker = (value: string) => ({ $type: "System.String", $value: value });
		const reviewed = { firstComparingIteration: 2, secondComparingIteration: 2 };

		await expect(publish()).rejects.toThrow(
			"Azure DevOps did not post a comment thread of the review. Azure DevOps rejected the request. Azure DevOps said: Line 3 is outside the file. 1 of 3 comment threads of this review are on the pull request. Publish the review again to post the rest; threads already posted are not posted again.",
		);
		expect(posts()[0]).toEqual({
			comments: [{ parentCommentId: 0, content: "Finding one", commentType: 1 }],
			status: 1,
			properties: { "Volt.ReviewRunId": marker("review:7"), "Volt.ReviewPart": marker("finding:f1") },
			threadContext: {
				filePath: "/value.txt",
				rightFileStart: { line: 1, offset: 1 },
				rightFileEnd: { line: 1, offset: 1 },
			},
			pullRequestThreadContext: { changeTrackingId: 4, iterationContext: reviewed },
		});
		expect(posts()).toHaveLength(2);

		// Retargeted before the retry, the rest cannot be placed, so publishing this review again is not suggested.
		const iterations = state.iterations ?? [];
		state.iterations = iterations.filter((iteration) => (iteration as { id: number }).id !== 2);
		await expect(publish()).rejects.toThrow(
			new Error(
				"Could not find the reviewed pull request iteration. The pull request's target changed after the review, so the reviewed diff is not one of its iterations. Run a new review. 1 of 3 comment threads of this review are on the pull request.",
			),
		);
		state.iterations = iterations;
		expect(posts()).toHaveLength(2);

		requests.length = 0;
		const result = { reviewId: 4, url: `${PULL_REQUEST_URL}?discussionId=4` };
		await expect(publish()).resolves.toEqual(result);
		expect(posts()).toEqual([
			{
				comments: [{ parentCommentId: 0, content: "Finding two", commentType: 1 }],
				status: 1,
				properties: { "Volt.ReviewRunId": marker("review:7"), "Volt.ReviewPart": marker("finding:f2") },
				threadContext: {
					filePath: "/other.txt",
					leftFileStart: { line: 2, offset: 1 },
					leftFileEnd: { line: 3, offset: 1 },
				},
				pullRequestThreadContext: { changeTrackingId: 3, iterationContext: reviewed },
			},
			{
				comments: [{ parentCommentId: 0, content: "Volt review (review:7)", commentType: 1 }],
				status: 1,
				properties: { "Volt.ReviewRunId": marker("review:7"), "Volt.ReviewPart": marker("summary") },
			},
		]);
		for (const request of requests) {
			expect(request.url.host).toBe("dev.azure.com");
			expect(request.authorization).toBe(`Basic ${Buffer.from(":test-pat").toString("base64")}`);
			if (request.method === "POST") expect(request.contentType).toBe("application/json");
		}

		// Published in full, publishing again posts nothing and reads nothing but the threads.
		requests.length = 0;
		await expect(publish()).resolves.toEqual(result);
		expect(requests.map((request) => [request.method, decodeURIComponent(request.url.pathname)])).toEqual([
			["GET", "/fabrikam/Fabrikam Fiber/_apis/git/repositories/Fiber/pullRequests/5/threads"],
		]);
	});

	it("refuses to post what it cannot place, and reports a post it could not confirm", async () => {
		const state: FakeAzureDevOps = {
			pullRequest: pullRequestJson(fixture),
			iterations: [
				{ id: 1, sourceRefCommit: { commitId: fixture.baseOid }, commonRefCommit: { commitId: fixture.baseOid } },
			],
			changes: [{ changeTrackingId: 1, item: { path: "/value.txt" } }],
		};
		const requests = installFakeAzureDevOps(state);
		const comment = {
			findingId: "f1",
			path: "value.txt",
			side: "head" as const,
			startLine: 1,
			endLine: 1,
			body: "F",
		};
		const publish = (overrides: Partial<ReviewCodeHostPublishRequest> = {}) =>
			azureDevOpsCodeHostProvider.publishPullRequestReview({
				cwd: fixture.repository,
				runId: "review:8",
				pullRequest: pullRequestIdentity(fixture),
				mergeBaseCommit: fixture.baseOid,
				body: "Summary",
				comments: [comment],
				...overrides,
			});

		await expect(publish({ command: ["az"] })).rejects.toThrow("no CLI command applies");
		await expect(
			publish({ pullRequest: { ...pullRequestIdentity(fixture), url: "https://github.com/fabrikam/fiber/pull/5" } }),
		).rejects.toThrow("The captured Azure DevOps pull request identity is invalid.");
		expect(requests).toHaveLength(0);

		await expect(publish()).rejects.toThrow(
			"Could not find the reviewed pull request iteration. None of the pull request's iterations has the reviewed commit as its source. Run a new review. Nothing was published.",
		);
		state.iterations = [
			{ id: 1, sourceRefCommit: { commitId: fixture.headOid }, commonRefCommit: { commitId: "e".repeat(40) } },
		];
		await expect(publish()).rejects.toThrow(
			"The pull request's target changed after the review, so the reviewed diff is not one of its iterations. Run a new review. Nothing was published.",
		);
		await expect(publish({ mergeBaseCommit: undefined })).rejects.toThrow(
			"The review did not record the merge base it compared against, so its findings cannot be placed. Run a new review. Nothing was published.",
		);
		state.iterations.push({
			id: 2,
			sourceRefCommit: { commitId: fixture.headOid },
			commonRefCommit: { commitId: fixture.baseOid },
		});
		await expect(publish({ comments: [{ ...comment, path: "missing.txt" }] })).rejects.toThrow(
			'Azure DevOps does not list "missing.txt" among the reviewed iteration\'s changes, so its finding cannot be placed on its lines. Nothing was published.',
		);
		expect(requests.filter((request) => request.method === "POST")).toHaveLength(0);

		state.postFailures = { 1: { status: 503 } };
		await expect(publish()).rejects.toThrow(
			"Could not confirm a comment thread was posted. Azure DevOps rejected the request. The review may be partly on the pull request. Publish the review again to post the rest; threads already posted are not posted again.",
		);
	});

	it("uses the Azure CLI account when Azure DevOps refuses the personal access token", async () => {
		const basic = (token: string) => `Basic ${Buffer.from(`:${token}`).toString("base64")}`;
		const capture = () =>
			azureDevOpsCodeHostProvider.capturePullRequestIdentity({
				cwd: fixture.repository,
				number: "5",
				maxPullRequestNumber: MAX_PULL_REQUEST_NUMBER,
			});
		const state: FakeAzureDevOps = {
			pullRequest: pullRequestJson(fixture),
			refused: { authorization: basic("expired-pat"), status: 401 },
		};
		const requests = installFakeAzureDevOps(state);
		// A token this close to expiry is never reused from the cache, so each fallback runs `az` again.
		const bin = installAzureCli(
			fixture.root,
			`process.stdout.write(JSON.stringify({ accessToken: "cli-token", expires_on: Math.floor(Date.now() / 1000) + 60 }));\n`,
		);
		process.env.PATH = `${bin}${delimiter}${saved.get("PATH") ?? ""}`;
		delete process.env.VOLT_ADO_PAT;
		process.env.AZURE_DEVOPS_EXT_PAT = "expired-pat";

		// A token the organization refuses, its connection data included, is not sent to it again; the Azure CLI
		// account sends every request from then on.
		await expect(capture()).resolves.toMatchObject({ ok: true, pullRequest: { number: 5 } });
		await expect(capture()).resolves.toMatchObject({ ok: true, pullRequest: { number: 5 } });
		const expired = requests.filter((request) => request.authorization === basic("expired-pat"));
		expect(expired).toHaveLength(2);
		expect(expired[1]?.url.pathname).toBe("/fabrikam/_apis/connectionData");
		expect(requests.filter((request) => request.authorization === "Bearer cli-token").length).toBeGreaterThan(2);

		// A token that only may not do a request is tried again on the next one.
		requests.length = 0;
		process.env.AZURE_DEVOPS_EXT_PAT = "limited-pat";
		state.refused = { authorization: basic("limited-pat"), status: 403 };
		await expect(capture()).resolves.toMatchObject({ ok: true, pullRequest: { number: 5 } });
		const limited = requests.filter((request) => request.authorization === basic("limited-pat"));
		expect(limited.length).toBeGreaterThan(1);
		expect(requests).toHaveLength(limited.length * 2);

		// A 401 to a token the organization still accepts refuses that request only, as for one lacking a scope.
		requests.length = 0;
		process.env.AZURE_DEVOPS_EXT_PAT = "scoped-pat";
		state.refused = { authorization: basic("scoped-pat"), status: 401, connectionData: true };
		await expect(capture()).resolves.toMatchObject({ ok: true, pullRequest: { number: 5 } });
		const scoped = requests.filter(
			(request) =>
				request.authorization === basic("scoped-pat") && request.url.pathname !== "/fabrikam/_apis/connectionData",
		);
		expect(scoped.length).toBeGreaterThan(1);
		// Each request: the token, its check against the organization, and the Azure CLI account.
		expect(requests).toHaveLength(scoped.length * 3);

		// Without an Azure CLI account, a refused token is denied access rather than missing, then and later.
		installAzureCli(fixture.root, "process.exit(1);\n");
		process.env.AZURE_DEVOPS_EXT_PAT = "revoked-pat";
		state.refused = { authorization: basic("revoked-pat"), status: 401 };
		for (let attempt = 0; attempt < 2; attempt++) {
			await expect(capture()).resolves.toMatchObject({
				ok: false,
				error: expect.stringContaining("Azure DevOps denied access."),
			});
		}
		const revoked = requests.filter((request) => request.authorization === basic("revoked-pat"));
		expect(revoked).toHaveLength(2);
		expect(revoked[1]?.url.pathname).toBe("/fabrikam/_apis/connectionData");
	});

	it("sets a refused personal access token aside only for the organization refusing it", async () => {
		const basic = (token: string) => `Basic ${Buffer.from(`:${token}`).toString("base64")}`;
		const requests = installFakeAzureDevOps({
			pullRequest: pullRequestJson(fixture),
			refused: { authorization: basic("fabrikam-pat"), status: 401, organization: "contoso" },
		});
		const bin = installAzureCli(
			fixture.root,
			`process.stdout.write(JSON.stringify({ accessToken: "cli-token", expires_on: Math.floor(Date.now() / 1000) + 60 }));\n`,
		);
		process.env.PATH = `${bin}${delimiter}${saved.get("PATH") ?? ""}`;
		process.env.VOLT_ADO_PAT = "fabrikam-pat";

		await requestAzureDevOps({ organization: "Contoso", path: "/_apis/projects" });
		await expect(
			azureDevOpsCodeHostProvider.capturePullRequestIdentity({
				cwd: fixture.repository,
				number: "5",
				maxPullRequestNumber: MAX_PULL_REQUEST_NUMBER,
			}),
		).resolves.toMatchObject({ ok: true, pullRequest: { number: 5 } });
		await requestAzureDevOps({ organization: "contoso", path: "/_apis/projects" });

		const sentTo = (organization: string) =>
			requests
				.filter((request) => request.url.pathname.toLowerCase().startsWith(`/${organization}/`))
				.map((request) => [request.url.pathname, request.authorization]);
		expect(sentTo("contoso")).toEqual([
			["/Contoso/_apis/projects", basic("fabrikam-pat")],
			["/Contoso/_apis/connectionData", basic("fabrikam-pat")],
			["/Contoso/_apis/projects", "Bearer cli-token"],
			["/contoso/_apis/projects", "Bearer cli-token"],
		]);
		const fabrikam = sentTo("fabrikam");
		expect(fabrikam.length).toBeGreaterThan(0);
		for (const [, authorization] of fabrikam) expect(authorization).toBe(basic("fabrikam-pat"));
	});

	it("gives a request the Azure CLI account sends again a deadline of its own", async () => {
		const basic = (token: string) => `Basic ${Buffer.from(`:${token}`).toString("base64")}`;
		installFakeAzureDevOps({
			pullRequest: pullRequestJson(fixture),
			refused: { authorization: basic("slow-expired-pat"), status: 401 },
		});
		// `az` takes longer than the request's whole deadline to print its token.
		const bin = installAzureCli(
			fixture.root,
			`setTimeout(() => process.stdout.write(JSON.stringify({ accessToken: "cli-token", expires_on: Math.floor(Date.now() / 1000) + 60 })), 600);\n`,
		);
		process.env.PATH = `${bin}${delimiter}${saved.get("PATH") ?? ""}`;
		process.env.VOLT_ADO_PAT = "slow-expired-pat";

		await expect(
			requestAzureDevOps({
				organization: "fabrikam",
				path: "/Fabrikam%20Fiber/_apis/git/repositories/Fiber/pullrequests/5",
				timeoutMs: 300,
			}),
		).resolves.toMatchObject({ ok: true, value: { pullRequestId: 5 } });
	});

	it("falls back to the Azure CLI account's token when no personal access token is set", async () => {
		delete process.env.VOLT_ADO_PAT;
		delete process.env.AZURE_DEVOPS_EXT_PAT;
		const requests = installFakeAzureDevOps({ pullRequest: pullRequestJson(fixture) });
		const log = join(fixture.root, "az-args.json");
		const bin = installAzureCli(fixture.root, "process.exit(1);\n");
		process.env.PATH = `${bin}${delimiter}${saved.get("PATH") ?? ""}`;
		const capture = () =>
			azureDevOpsCodeHostProvider.capturePullRequestIdentity({
				cwd: fixture.repository,
				number: "5",
				maxPullRequestNumber: MAX_PULL_REQUEST_NUMBER,
			});
		await expect(capture()).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("No Azure DevOps credentials are available on the host"),
		});
		expect(requests).toHaveLength(0);

		installAzureCli(
			fixture.root,
			`import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ accessToken: "cli-token", expires_on: Math.floor(Date.now() / 1000) + 3600 }));
`,
		);
		await expect(capture()).resolves.toMatchObject({ ok: true, pullRequest: { number: 5 } });
		expect(JSON.parse(readFileSync(log, "utf8"))).toEqual(
			expect.arrayContaining(["account", "get-access-token", "--resource", "499b84ac-1321-427f-aa17-267ca6975798"]),
		);
		expect(requests.length).toBeGreaterThan(0);
		for (const request of requests) expect(request.authorization).toBe("Bearer cli-token");

		// A personal access token no header can carry is reported missing rather than replaced by the account.
		requests.length = 0;
		process.env.VOLT_ADO_PAT = "not a token";
		await expect(capture()).resolves.toMatchObject({
			ok: false,
			error: expect.stringContaining("No Azure DevOps credentials are available on the host"),
		});
		expect(requests).toHaveLength(0);
	});

	describe("change association", () => {
		const discover = () =>
			codeHostPullRequestDiscoveryProvider.discoverPullRequest({
				cwd: fixture.repository,
				branch: "topic",
				headOid: fixture.headOid,
			});
		const listed = (pullRequestId: number, status: string, overrides: Record<string, unknown> = {}) => ({
			pullRequestId,
			status,
			title: `Pull request ${pullRequestId}`,
			sourceRefName: "refs/heads/topic",
			lastMergeSourceCommit: { commitId: fixture.headOid },
			repository: repositoryJson,
			...overrides,
		});

		it("links the session's branch to its pull request at the exact head commit", async () => {
			const state: FakeAzureDevOps = {
				pullRequest: pullRequestJson(fixture),
				pullRequests: [
					listed(3, "completed"),
					listed(5, "active", { title: "Change value" }),
					listed(7, "active", { forkSource: { repository: { id: "fork" } } }),
				],
			};
			const requests = installFakeAzureDevOps(state);

			expect(await discover()).toEqual({
				state: "resolved",
				pullRequest: {
					providerId: "azure-devops",
					repository: expect.objectContaining({ canonicalId: CANONICAL_ID }),
					headRepository: expect.objectContaining({ canonicalId: CANONICAL_ID }),
					number: 5,
					title: "Change value",
					status: "open",
					headBranch: "topic",
					matchedHeadOid: fixture.headOid,
				},
			});
			expect(requests).toHaveLength(1);
			expect(requests[0]?.url.searchParams.get("searchCriteria.sourceRefName")).toBe("refs/heads/topic");
			expect(requests[0]?.url.searchParams.get("searchCriteria.status")).toBe("all");

			state.pullRequests = [listed(3, "completed"), listed(5, "active", { isDraft: true })];
			expect(await discover()).toMatchObject({ state: "resolved", pullRequest: { number: 5, status: "draft" } });

			state.pullRequests = [listed(5, "active"), listed(6, "active")];
			expect(await discover()).toEqual({ state: "ambiguous" });

			state.pullRequests = [listed(3, "completed"), listed(4, "abandoned", { lastMergeSourceCommit: null })];
			expect(await discover()).toMatchObject({ state: "resolved", pullRequest: { number: 3, status: "merged" } });

			// A pull request from the branch at another commit is not this session's change.
			state.pullRequests = [listed(5, "active", { lastMergeSourceCommit: { commitId: fixture.baseOid } })];
			expect(await discover()).toEqual({ state: "none" });

			state.pullRequests = [listed(5, "draft")];
			expect(await discover()).toEqual({ state: "unavailable", reason: "invalid_response" });
			state.pullRequests = [listed(5, "active", { repository: { ...repositoryJson, name: "Other" } })];
			expect(await discover()).toEqual({ state: "unavailable", reason: "invalid_response" });
			state.pullRequests = Array.from({ length: 100 }, (_, index) => listed(index + 1, "abandoned"));
			expect(await discover()).toEqual({ state: "unavailable", reason: "output_limited" });
		});

		it("reports why Azure DevOps could not be read, without its message or credentials", async () => {
			const state: FakeAzureDevOps = {
				pullRequest: pullRequestJson(fixture),
				refused: { authorization: `Basic ${Buffer.from(":test-pat").toString("base64")}`, status: 429 },
			};
			installFakeAzureDevOps(state);
			expect(await discover()).toEqual({ state: "unavailable", reason: "rate_limited" });

			state.refused = { ...state.refused!, status: 500 };
			expect(await discover()).toEqual({ state: "unavailable", reason: "provider_error" });

			// The account Azure DevOps does not accept, whether its token is cached or read again.
			delete process.env.VOLT_ADO_PAT;
			delete process.env.AZURE_DEVOPS_EXT_PAT;
			const bin = installAzureCli(
				fixture.root,
				`process.stdout.write(JSON.stringify({ accessToken: "cli-token", expires_on: Math.floor(Date.now() / 1000) + 3600 }));\n`,
			);
			process.env.PATH = `${bin}${delimiter}${saved.get("PATH") ?? ""}`;
			state.refused = { authorization: "Bearer cli-token", status: 401 };
			const denied = await discover();
			expect(denied).toEqual({ state: "unavailable", reason: "not_authenticated" });
			expect(JSON.stringify(denied)).not.toMatch(/cli-token|test-pat|TF400813/);
		});

		it("refreshes linked pull request statuses a few at a time, in request order", async () => {
			const replies: Record<number, { status: number; body: unknown }> = {
				1: { status: 200, body: listed(1, "active") },
				2: { status: 200, body: listed(2, "active", { isDraft: true }) },
				3: { status: 200, body: listed(3, "completed", { title: "t".repeat(600) }) },
				4: { status: 200, body: listed(4, "abandoned") },
				5: { status: 404, body: { message: "TF401180: The requested pull request was not found." } },
				6: { status: 200, body: listed(6, "notSet") },
				7: { status: 200, body: listed(8, "active") },
			};
			let inFlight = 0;
			let maxInFlight = 0;
			const requested: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
				const url = new URL(input instanceof Request ? input.url : String(input));
				requested.push(decodeURIComponent(url.pathname));
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				await new Promise((resolve) => setTimeout(resolve, 20));
				inFlight--;
				const reply = replies[Number(url.pathname.split("/").at(-1))]!;
				return new Response(JSON.stringify(reply.body), {
					status: reply.status,
					headers: { "content-type": "application/json; charset=utf-8" },
				});
			});
			const provider = listCodeHostPullRequestStatusProviders().find((candidate) => candidate.id === "azure-devops");
			const path = "fabrikam/fabrikam fiber/fiber";

			const outcomes = await provider?.refreshPullRequestStatuses({
				cwd: fixture.root,
				host: "dev.azure.com",
				pullRequests: [
					...[1, 2, 3, 4, 5, 6, 7].map((number) => ({ path, number })),
					{ path: "fabrikam/fiber", number: 1 },
					{ path, number: 0 },
				],
			});
			expect(outcomes).toEqual([
				{ state: "resolved", status: "open", title: "Pull request 1" },
				{ state: "resolved", status: "draft", title: "Pull request 2" },
				{ state: "resolved", status: "merged", title: "t".repeat(512) },
				{ state: "resolved", status: "closed", title: "Pull request 4" },
				{ state: "unavailable", reason: "provider_error" },
				{ state: "unavailable", reason: "invalid_response" },
				{ state: "unavailable", reason: "invalid_response" },
				{ state: "unavailable", reason: "invalid_response" },
				{ state: "unavailable", reason: "invalid_response" },
			]);
			expect(requested).toHaveLength(7);
			expect(requested[0]).toBe("/fabrikam/fabrikam fiber/_apis/git/repositories/fiber/pullrequests/1");
			expect(maxInFlight).toBe(4);

			await expect(
				provider?.refreshPullRequestStatuses({
					cwd: fixture.root,
					host: "github.com",
					pullRequests: [{ path, number: 1 }],
				}),
			).resolves.toEqual([{ state: "unavailable", reason: "invalid_response" }]);
			expect(requested).toHaveLength(7);
		});
	});
});
