import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { vi } from "vitest";

/** Scripted Azure DevOps Services answers for one repository, in the shapes its REST reference documents. */

export const ORGANIZATION = "contoso";
export const PROJECT_ID = "11111111-2222-3333-4444-555555555555";
export const REPOSITORY_ID = "66666666-7777-8888-9999-000000000000";
export const VIEWER_ID = "aaaaaaaa-0000-4000-8000-000000000001";
export const OTHER_ID = "bbbbbbbb-0000-4000-8000-000000000002";
export const TEAM_ID = "cccccccc-0000-4000-8000-000000000003";
export const HEAD = "0123456789abcdef0123456789abcdef01234567";
export const OTHER_HEAD = "fedcba9876543210fedcba9876543210fedcba98";
export const BASE = "89abcdef0123456789abcdef0123456789abcdef";
/** As `git remote` reports it; the canonical repository is `contoso/payments/api`. */
export const REMOTE_URL = "https://dev.azure.com/Contoso/Payments/_git/Api";
export const REPOSITORY_PATH = "contoso/payments/api";
export const PERSONAL_ACCESS_TOKEN = "test-pat";
/** The header a request made with {@link PERSONAL_ACCESS_TOKEN} carries. */
export const AUTHORIZATION = `Basic ${Buffer.from(`:${PERSONAL_ACCESS_TOKEN}`, "utf8").toString("base64")}`;

const POLICY_TYPES = {
	minimumReviewers: "fa4e907d-c16b-4a4c-9dfa-4906e5d171dd",
	requiredReviewers: "fd2167ab-b0be-447a-8ec8-39368250530e",
	build: "0609b952-1397-4640-95ec-e00a01b2c241",
	status: "cbdc66da-9728-4af8-aada-9a5a32e4a226",
	comments: "c6a1889d-b943-4856-b76f-9e46bb6b0df2",
	workItems: "40e92b44-2fe1-4dd6-b3d8-74a9c21d0c6e",
	mergeStrategy: "fa4e907d-c16b-4a4c-9dfa-4916e5d171ab",
} as const;
export type PolicyType = keyof typeof POLICY_TYPES;

const roots: string[] = [];

/** Remove what {@link azureRepository} created. Call after each test. */
export function disposeAzureRepositories(): void {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
}

/**
 * Give the environment no global Git configuration, {@link PERSONAL_ACCESS_TOKEN}, and an Azure CLI that is not
 * signed in, all under `root`, so no test reaches a real account. Undo with `vi.unstubAllEnvs()`.
 */
export function stubAzureDevOpsEnvironment(root: string): void {
	const home = join(root, "home");
	mkdirSync(home);
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
	const bin = join(root, "bin");
	mkdirSync(bin);
	if (process.platform === "win32") {
		writeFileSync(join(bin, "az.cmd"), "@echo off\r\nexit /b 1\r\n");
	} else {
		writeFileSync(join(bin, "az"), "#!/bin/sh\nexit 1\n");
		chmodSync(join(bin, "az"), 0o755);
	}
	vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
	vi.stubEnv("VOLT_ADO_PAT", PERSONAL_ACCESS_TOKEN);
	vi.stubEnv("AZURE_DEVOPS_EXT_PAT", "");
}

/** A repository on an unborn `main` with one remote, in the environment {@link stubAzureDevOpsEnvironment} gives. */
export function azureRepository(origin = REMOTE_URL): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-azure-devops-")));
	roots.push(root);
	stubAzureDevOpsEnvironment(root);
	const cwd = join(root, "repo");
	mkdirSync(cwd);
	execFileSync("git", ["init", "-q", "-b", "main"], { cwd, stdio: ["ignore", "ignore", "pipe"] });
	execFileSync("git", ["remote", "add", "origin", origin], { cwd, stdio: ["ignore", "ignore", "pipe"] });
	return cwd;
}

export function identity(id: string, displayName: string, uniqueName: string): Record<string, unknown> {
	return {
		id,
		displayName,
		uniqueName,
		url: `https://spsprodcus1.vssps.visualstudio.com/_apis/Identities/${id}`,
		imageUrl: `https://dev.azure.com/${ORGANIZATION}/_api/_common/identityImage?id=${id}`,
	};
}

export const VIEWER = identity(VIEWER_ID, "Jordan Hans", "jordan@contoso.test");
export const OTHER = identity(OTHER_ID, "Maria Alvarez", "m.alvarez@contoso.test");

export function reviewer(who: Record<string, unknown>, vote: number, extra: Record<string, unknown> = {}) {
	return { ...who, vote, hasDeclined: false, isFlagged: false, ...extra };
}

/** An active pull request Azure DevOps would complete: not a draft, its branches merging. */
export function pullRequestJson(number: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		repository: {
			id: REPOSITORY_ID,
			name: "Api",
			url: `https://dev.azure.com/${ORGANIZATION}/${PROJECT_ID}/_apis/git/repositories/${REPOSITORY_ID}`,
			project: { id: PROJECT_ID, name: "Payments", state: "unchanged", visibility: "private" },
		},
		pullRequestId: number,
		codeReviewId: number,
		status: "active",
		createdBy: OTHER,
		creationDate: "2026-12-16T15:30:31.6655471Z",
		title: `Pull request ${number}`,
		description: "Text a listing never carries.",
		sourceRefName: `refs/heads/topic-${number}`,
		targetRefName: "refs/heads/main",
		mergeStatus: "succeeded",
		isDraft: false,
		mergeId: "f5fc8381-3fb2-49fe-8a0d-27dcc2d6ef82",
		lastMergeSourceCommit: { commitId: HEAD },
		lastMergeTargetCommit: { commitId: BASE },
		lastMergeCommit: { commitId: "39f52d24533cc712fc845ed9fd1b6c06b3942588" },
		reviewers: [],
		url: `https://dev.azure.com/${ORGANIZATION}/${PROJECT_ID}/_apis/git/repositories/${REPOSITORY_ID}/pullRequests/${number}`,
		supportsIterations: true,
		...overrides,
	};
}

/** One policy's evaluation on a pull request; required unless `isBlocking` says otherwise. */
export function evaluation(
	type: PolicyType,
	status: string,
	configuration: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		evaluationId: "0a8c1b6e-4f1d-4c53-9b1a-000000000000",
		artifactId: "vstfs:///CodeReview/CodeReviewId/artifact",
		startedDate: "2026-12-16T15:31:00Z",
		status,
		configuration: {
			id: 17,
			revision: 2,
			isEnabled: true,
			isBlocking: true,
			isDeleted: false,
			settings: { scope: [{ refName: "refs/heads/main", matchKind: "Exact", repositoryId: REPOSITORY_ID }] },
			type: { id: POLICY_TYPES[type], displayName: type },
			...configuration,
		},
	};
}

export interface FakeAzureDevOps {
	/** The active pull requests, newest first, as the list answers them. */
	pullRequests: Record<string, unknown>[];
	/** Policy evaluations by pull request number; none when absent. */
	evaluations?: Record<number, unknown[]>;
	/** The account the credentials act as; `null` answers without one. */
	viewer?: Record<string, unknown> | null;
	/**
	 * Answers that replace the scripted one, tried in order: the first whose `match` accepts the request and
	 * that has uses left answers it. `error` fails the request without an answer, as a dropped connection does.
	 */
	overrides?: Array<{
		match: (request: RecordedRequest) => boolean;
		status?: number;
		body?: unknown;
		error?: true;
		/** How many requests it answers; every matching one when absent. */
		times?: number;
	}>;
	/** What a completion does to the pull request it names; it completes it when absent. */
	onComplete?: (pullRequest: Record<string, unknown>, body: Record<string, unknown>) => void;
}

export interface RecordedRequest {
	url: URL;
	/** Decoded and lowercase. */
	path: string;
	method: string;
	authorization: string | null;
	body?: unknown;
}

const LIST_PATH = `/${ORGANIZATION}/payments/_apis/git/repositories/api/pullrequests`;

export function isList(request: RecordedRequest): boolean {
	return request.path === LIST_PATH;
}
export function isPullRequest(request: RecordedRequest, method = "GET"): boolean {
	return request.method === method && /\/pullrequests\/\d+$/.test(request.path);
}
export function isEvaluations(request: RecordedRequest): boolean {
	return request.path.endsWith("/_apis/policy/evaluations");
}
export function isViewer(request: RecordedRequest): boolean {
	return request.path.endsWith("/_apis/connectiondata");
}

/** Answer `fetch` as Azure DevOps Services would for `state`, and record every request. */
export function installFakeAzureDevOps(state: FakeAzureDevOps): RecordedRequest[] {
	const requests: RecordedRequest[] = [];
	const json = (body: unknown, status = 200): Response =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json; charset=utf-8; api-version=7.1" },
		});
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		// Like `fetch`, a request whose signal already aborted is not sent.
		if (init?.signal?.aborted) throw init.signal.reason;
		const request: RecordedRequest = {
			url,
			path: decodeURIComponent(url.pathname).toLowerCase(),
			method: init?.method ?? "GET",
			authorization: new Headers(init?.headers).get("authorization"),
			...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {}),
		};
		requests.push(request);
		if (url.hostname !== "dev.azure.com") return json({ message: `Unexpected host ${url.hostname}` }, 500);
		for (const override of state.overrides ?? []) {
			if (override.times === 0 || !override.match(request)) continue;
			if (override.times !== undefined) override.times--;
			if (override.error) throw new TypeError("fetch failed");
			return json(override.body ?? { message: "Scripted failure." }, override.status ?? 500);
		}
		const { path } = request;
		if (isViewer(request)) {
			if (state.viewer === null) return json({ instanceId: "00000000-0000-0000-0000-000000000000" });
			const viewer = state.viewer ?? VIEWER;
			return json({
				authenticatedUser: {
					id: viewer.id,
					descriptor: "Microsoft.IdentityModel.Claims.ClaimsIdentity;tenant\\account",
					providerDisplayName: viewer.displayName,
					isActive: true,
					properties: { Account: { $type: "System.String", $value: viewer.uniqueName } },
				},
				authorizedUser: { id: viewer.id },
				instanceId: "00000000-0000-0000-0000-000000000000",
			});
		}
		if (path === LIST_PATH && request.method === "GET") {
			const top = Number(url.searchParams.get("$top"));
			const value = state.pullRequests.filter((pullRequest) => pullRequest.status === "active").slice(0, top);
			return json({ value, count: value.length });
		}
		const single = /^\/contoso\/payments\/_apis\/git\/repositories\/api\/pullrequests\/(\d+)$/.exec(path);
		if (single?.[1]) {
			const pullRequest = state.pullRequests.find((candidate) => candidate.pullRequestId === Number(single[1]));
			if (!pullRequest) {
				return json({ message: `TF401180: The requested pull request was not found.`, typeKey: "X" }, 404);
			}
			if (request.method === "PATCH") {
				const body = request.body as Record<string, unknown>;
				if (state.onComplete) state.onComplete(pullRequest, body);
				else Object.assign(pullRequest, { status: "completed", closedDate: "2026-12-16T16:00:00Z" });
			}
			return json(pullRequest);
		}
		if (path === `/${ORGANIZATION}/${PROJECT_ID}/_apis/policy/evaluations`) {
			const artifact = /^vstfs:\/\/\/CodeReview\/CodeReviewId\/([0-9a-f-]+)\/(\d+)$/.exec(
				url.searchParams.get("artifactId") ?? "",
			);
			if (artifact?.[1] !== PROJECT_ID) return json({ message: "Unknown artifact." }, 400);
			const value = state.evaluations?.[Number(artifact[2])] ?? [];
			return json({ value, count: value.length });
		}
		return json({ message: `No fixture for ${request.method} ${path}` }, 404);
	});
	return requests;
}
