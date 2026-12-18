import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
	CanonicalCodeHostRepository,
	CodeHostPullRequestDiscoveryOutcome,
	CodeHostPullRequestDiscoveryProvider,
	CodeHostPullRequestDiscoveryRequest,
	CodeHostPullRequestStatus,
	CodeHostPullRequestStatusOutcome,
	CodeHostPullRequestStatusProvider,
	CodeHostPullRequestStatusRequest,
} from "../src/core/code-host/types.ts";
import { ChangeAssociationService } from "../src/daemon/change-association.ts";
import {
	CHANGE_STORE_MAX_BYTES,
	CHANGE_STORE_MAX_REPOSITORIES,
	type ChangeBindingMutationResult,
	ChangeStore,
	type ChangesFileV1,
	parseChangesFile,
} from "../src/daemon/changes-store.ts";

const OID_A = "0123456789abcdef0123456789abcdef01234567";
const OID_B = "abcdef0123456789abcdef0123456789abcdef01";
const PR_REPOSITORY = { host: "github.com", path: "volt-hq/volt" };
const tempDirectories: string[] = [];

function tempDirectory(label: string): string {
	const directory = mkdtempSync(join(tmpdir(), `${label}-`));
	tempDirectories.push(directory);
	return directory;
}

function statePath(label: string): string {
	return join(tempDirectory(label), "daemon", "changes.json");
}

function repository(owner: string, name: string): CanonicalCodeHostRepository {
	return {
		providerId: "github",
		host: "github.com",
		path: `${owner}/${name}`,
		canonicalId: `github:github.com/${owner}/${name}`,
	};
}

function resolved(
	number = 42,
	status: "open" | "draft" | "merged" | "closed" = "open",
): Extract<CodeHostPullRequestDiscoveryOutcome, { state: "resolved" }> {
	return {
		state: "resolved",
		pullRequest: {
			providerId: "github",
			repository: repository("volt-hq", "volt"),
			headRepository: repository("contributor", "fork"),
			number,
			title: `PR ${number}`,
			status,
			headBranch: "feature/work",
			matchedHeadOid: OID_A,
		},
	};
}

class FakeDiscoveryProvider implements CodeHostPullRequestDiscoveryProvider {
	readonly id = "fake";
	readonly requests: CodeHostPullRequestDiscoveryRequest[] = [];
	outcome: CodeHostPullRequestDiscoveryOutcome = { state: "none" };
	resolver?: (request: CodeHostPullRequestDiscoveryRequest) => Promise<CodeHostPullRequestDiscoveryOutcome>;
	active = 0;
	maxActive = 0;

	async discoverPullRequest(
		request: CodeHostPullRequestDiscoveryRequest,
	): Promise<CodeHostPullRequestDiscoveryOutcome> {
		this.requests.push(request);
		this.active++;
		this.maxActive = Math.max(this.maxActive, this.active);
		try {
			return this.resolver ? await this.resolver(request) : this.outcome;
		} finally {
			this.active--;
		}
	}
}

class FakeStatusProvider implements CodeHostPullRequestStatusProvider {
	readonly id = "github";
	readonly requests: CodeHostPullRequestStatusRequest[] = [];
	readonly statuses = new Map<number, CodeHostPullRequestStatus>();
	resolver?: (request: CodeHostPullRequestStatusRequest) => Promise<CodeHostPullRequestStatusOutcome[]>;

	async refreshPullRequestStatuses(
		request: CodeHostPullRequestStatusRequest,
	): Promise<CodeHostPullRequestStatusOutcome[]> {
		this.requests.push(request);
		if (this.resolver) return this.resolver(request);
		return request.pullRequests.map((pullRequest) => ({
			state: "resolved",
			status: this.statuses.get(pullRequest.number) ?? "open",
			title: `PR ${pullRequest.number}`,
		}));
	}
}

function observation(
	overrides: Partial<{
		workspaceName: string;
		workspaceGeneration: number;
		sessionId: string;
		cwd: string;
		commonGitDir: string;
		repositoryDisplayName: string;
		branch: string;
		headOid: string;
		trusted: boolean;
		baseBranches: readonly string[];
	}> = {},
) {
	return {
		workspaceName: overrides.workspaceName ?? "volt",
		workspaceGeneration: overrides.workspaceGeneration ?? 1,
		sessionId: overrides.sessionId ?? "session-a",
		cwd: overrides.cwd ?? "/workspace/volt",
		commonGitDir: overrides.commonGitDir ?? "/workspace/volt/.git",
		repositoryDisplayName: overrides.repositoryDisplayName ?? "Volt",
		worktree: { name: "Volt" },
		branch: overrides.branch ?? "feature/work",
		headOid: overrides.headOid ?? OID_A,
		trusted: overrides.trusted ?? true,
		...(overrides.baseBranches === undefined ? {} : { baseBranches: overrides.baseBranches }),
	};
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
	const started = Date.now();
	while (!condition()) {
		if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for condition");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function statusFixture(label: string) {
	const store = new ChangeStore({ path: statePath(label), writeStateFile: async () => {} });
	await store.load();
	const discovery = new FakeDiscoveryProvider();
	discovery.outcome = resolved(42);
	const status = new FakeStatusProvider();
	const service = new ChangeAssociationService({
		store,
		discoveryProvider: discovery,
		statusProvider: status,
		statusCwd: "/neutral",
	});
	return { store, discovery, status, service };
}

/** Resolve a PR on its branch, then switch the session to `main`, as after a merge. */
async function linkOffBranch(
	service: ChangeAssociationService,
	overrides: Parameters<typeof observation>[0] = {},
): Promise<void> {
	await service.observe(observation(overrides));
	await service.observe(observation({ ...overrides, branch: "main", headOid: OID_B }));
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((innerResolve) => {
		resolve = innerResolve;
	});
	return { promise, resolve };
}

interface ChangesFixtureChange {
	id: string;
	updatedAt: number;
	resolutionState?: "resolved" | "none";
	status?: "open" | "draft" | "merged" | "closed";
	number?: number;
	/** Session ids bound to this change; defaults to one session named after the change. */
	boundSessions?: string[];
}

/** Write a strict changes file directly so unbound and terminal changes can be expressed. */
function writeChangesFixture(path: string, changes: ChangesFixtureChange[]): void {
	mkdirSync(join(path, ".."), { recursive: true });
	const state = {
		version: 1,
		repositoryHashSalt: "a".repeat(64),
		repositories: [
			{
				id: "repository",
				workspaceName: "volt",
				workspaceGeneration: 1,
				commonGitDirHash: "b".repeat(64),
				displayName: "Volt",
				updatedAt: 1,
			},
		],
		changes: changes.map((change) => ({
			id: change.id,
			repositoryId: "repository",
			branch: `feature/${change.id}`,
			headOid: OID_A,
			baseBranch: false,
			resolutionState: change.resolutionState ?? "resolved",
			...((change.resolutionState ?? "resolved") === "resolved"
				? {
						pullRequest: {
							provider: "github",
							repository: PR_REPOSITORY,
							number: change.number ?? 1,
							title: `PR ${change.id}`,
							status: change.status ?? "open",
							matchedHeadOid: OID_A,
						},
					}
				: {}),
			checkedAt: 100,
			nextRefreshAt: 1000,
			failureCount: 2,
			lastRefreshSucceeded: true,
			updatedAt: change.updatedAt,
		})),
		bindings: changes.flatMap((change) =>
			(change.boundSessions ?? [change.id]).map((sessionId) => ({
				workspaceName: "volt",
				workspaceGeneration: 1,
				sessionId,
				bindingGeneration: 1,
				repositoryId: "repository",
				changeId: change.id,
				observedRepositoryId: "repository",
				observedBranch: `feature/${change.id}`,
				observedHeadOid: OID_A,
				updatedAt: change.updatedAt,
			})),
		),
	};
	writeFileSync(path, JSON.stringify(state), { mode: 0o600 });
}

afterEach(() => {
	vi.useRealTimers();
	while (tempDirectories.length > 0) {
		rmSync(tempDirectories.pop()!, { recursive: true, force: true });
	}
});

describe("ChangeStore", () => {
	it("persists owner-only bounded state without checkout paths and reloads it", async () => {
		const path = statePath("changes-reload");
		const store = new ChangeStore({ path });
		await store.load();
		const binding = await store.bindObservation({
			...observation(),
			baseBranch: false,
			now: 100,
		});
		await store.applyDiscovery(
			binding.fence,
			{
				state: "resolved",
				pullRequest: {
					provider: "github",
					repository: PR_REPOSITORY,
					number: 42,
					title: "Exact PR",
					status: "open",
					matchedHeadOid: OID_A,
				},
			},
			{ now: 101, nextRefreshAt: 1000, refreshSucceeded: true },
		);
		await store.close();

		if (process.platform !== "win32") {
			expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);
			expect(statSync(path).mode & 0o777).toBe(0o600);
		}
		const serialized = readFileSync(path, "utf8");
		expect(serialized).not.toContain("/workspace/volt");
		expect(serialized).not.toContain(".git");
		expect(serialized).not.toContain("github:github.com");

		const reopened = new ChangeStore({ path });
		await reopened.load();
		expect(reopened.getChangeContext("volt", 1, "session-a", 200)).toMatchObject({
			changeId: binding.change.id,
			repository: "Volt",
			branch: "feature/work",
			resolutionState: "resolved",
			pullRequest: { number: 42, title: "Exact PR", stale: false },
		});
		await reopened.close();
	});

	it("backs up malformed and oversized state and regenerates a strict empty file", async () => {
		const path = statePath("changes-corrupt");
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, "{malformed", { mode: 0o666 });
		chmodSync(path, 0o666);
		let now = 123;
		const store = new ChangeStore({ path, now: () => now });
		const loaded = await store.load();
		expect(loaded.corruptBackupPath).toBe(`${path}.corrupt-123`);
		expect(loaded.state.repositories).toEqual([]);
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		expect(() =>
			parseChangesFile({
				...loaded.state,
				repositories: Array.from({ length: CHANGE_STORE_MAX_REPOSITORIES + 1 }, () => ({})),
			}),
		).toThrow(/invalid|unsupported/i);
		now++;
		await store.close();
	});

	it("resets persisted resolved pull requests that lack their repository", async () => {
		const path = statePath("changes-missing-repository");
		const store = new ChangeStore({ path });
		await store.load();
		const binding = await store.bindObservation({ ...observation(), baseBranch: false, now: 100 });
		await store.applyDiscovery(
			binding.fence,
			{
				state: "resolved",
				pullRequest: {
					provider: "github",
					repository: PR_REPOSITORY,
					number: 42,
					title: "Exact PR",
					status: "open",
					matchedHeadOid: OID_A,
				},
			},
			{ now: 101, nextRefreshAt: 1000, refreshSucceeded: true },
		);
		await store.close();
		const persisted = JSON.parse(readFileSync(path, "utf8")) as {
			changes: Array<{ pullRequest?: Record<string, unknown> }>;
		};
		expect(persisted.changes[0]?.pullRequest?.repository).toEqual(PR_REPOSITORY);
		delete persisted.changes[0]!.pullRequest!.repository;
		writeFileSync(path, JSON.stringify(persisted), { mode: 0o600 });

		const reopened = new ChangeStore({ path, now: () => 500 });
		const loaded = await reopened.load();
		expect(loaded.corruptBackupPath).toBe(`${path}.corrupt-500`);
		expect(loaded.state.changes).toEqual([]);
		expect(reopened.getChangeContext("volt", 1, "session-a")).toBeUndefined();
		await reopened.close();
	});

	it("round-trips provider-defined repository paths and rejects malformed ones", async () => {
		const path = statePath("changes-repository-path");
		const store = new ChangeStore({ path });
		await store.load();
		const binding = await store.bindObservation({ ...observation(), baseBranch: false, now: 100 });
		const azureRepository = { host: "dev.azure.com", path: "fabrikam/Fabrikam Fiber/fiber" };
		await store.applyDiscovery(
			binding.fence,
			{
				state: "resolved",
				pullRequest: {
					provider: "azure-devops",
					repository: azureRepository,
					number: 7,
					title: "Azure PR",
					status: "open",
					matchedHeadOid: OID_A,
				},
			},
			{ now: 101, nextRefreshAt: 1000, refreshSucceeded: true },
		);
		await store.close();
		const persisted = JSON.parse(readFileSync(path, "utf8")) as ChangesFileV1;
		expect(parseChangesFile(persisted).changes[0]?.pullRequest?.repository).toEqual(azureRepository);

		const withRepository = (repository: unknown): unknown => ({
			...persisted,
			changes: [{ ...persisted.changes[0]!, pullRequest: { ...persisted.changes[0]!.pullRequest!, repository } }],
		});
		for (const malformed of [
			"",
			"fabrikam//fiber",
			"fabrikam/fiber/",
			"fabrikam/fi\u0001ber",
			`${"x".repeat(101)}/fiber`,
			`${"a/".repeat(128)}b`,
		]) {
			expect(() => parseChangesFile(withRepository({ host: "dev.azure.com", path: malformed }))).toThrow(
				/repository/,
			);
		}
		expect(() => parseChangesFile(withRepository({ host: "github.com", owner: "volt-hq", name: "volt" }))).toThrow(
			/repository/,
		);
	});

	it("trims by serialized bytes while retaining the successful mutation", async () => {
		const path = statePath("changes-byte-trim");
		let persisted = "";
		const store = new ChangeStore({
			path,
			writeStateFile: async (_path, content) => {
				persisted = content;
			},
		});
		await store.load();
		const workspaceName = "\u0001界".repeat(128);
		const repositoryDisplayName = "界\u0001".repeat(128);
		const boundedUniqueValue = (maximum: number, index: number): string => {
			const suffix = `-${index}`;
			return `${"\u0001界".repeat(maximum).slice(0, maximum - suffix.length)}${suffix}`;
		};
		let oldestSessionId = "";
		let latestSessionId = "";
		let latestChangeId = "";
		let latestRepositoryId = "";
		let latestResult: ChangeBindingMutationResult | undefined;
		let evictionObserved = false;

		for (let index = 0; index < 1000; index++) {
			latestSessionId = boundedUniqueValue(128, index);
			const result = await store.bindObservation({
				workspaceName,
				workspaceGeneration: 1,
				sessionId: latestSessionId,
				commonGitDir: "/workspace/volt/.git",
				repositoryDisplayName,
				branch: boundedUniqueValue(1024, index),
				headOid: OID_A,
				baseBranch: false,
				now: 1,
			});
			if (index === 0) oldestSessionId = latestSessionId;
			latestChangeId = result.change.id;
			latestRepositoryId = result.repository.id;
			latestResult = result;
			const parsed = parseChangesFile(JSON.parse(persisted) as unknown);
			if (!parsed.bindings.some((binding) => binding.sessionId === oldestSessionId)) {
				evictionObserved = true;
				break;
			}
		}

		expect(evictionObserved).toBe(true);
		expect(Buffer.byteLength(persisted, "utf8")).toBeLessThanOrEqual(CHANGE_STORE_MAX_BYTES);
		const persistedState = parseChangesFile(JSON.parse(persisted) as unknown);
		const latestBinding = persistedState.bindings.find((binding) => binding.sessionId === latestSessionId);
		expect(latestBinding).toMatchObject({
			changeId: latestChangeId,
			repositoryId: latestRepositoryId,
			observedRepositoryId: latestRepositoryId,
		});
		expect(persistedState.changes.some((change) => change.id === latestChangeId)).toBe(true);
		expect(persistedState.repositories.some((repository) => repository.id === latestRepositoryId)).toBe(true);
		if (!latestResult) throw new Error("expected a retained change mutation result");

		expect(
			await store.applyDiscovery(
				latestResult.fence,
				{
					state: "resolved",
					pullRequest: {
						provider: "github",
						repository: PR_REPOSITORY,
						number: 42,
						title: "\u0001界".repeat(256),
						status: "open",
						matchedHeadOid: OID_A,
					},
				},
				{ now: 1, nextRefreshAt: 2, refreshSucceeded: true },
			),
		).toBe(true);
		const crossRepository = await store.bindObservation({
			workspaceName,
			workspaceGeneration: 1,
			sessionId: latestSessionId,
			commonGitDir: "/workspace/other/.git",
			repositoryDisplayName,
			branch: boundedUniqueValue(1024, 1001),
			headOid: OID_B,
			baseBranch: false,
			now: 1,
		});
		expect(crossRepository.binding.repositoryId).toBe(latestRepositoryId);
		expect(crossRepository.binding.observedRepositoryId).toBe(crossRepository.repository.id);
		expect(crossRepository.repository.id).not.toBe(latestRepositoryId);

		const inheritedSessionId = boundedUniqueValue(128, 1002);
		expect(
			await store.inheritSessionBinding({
				workspaceName,
				workspaceGeneration: 1,
				sourceSessionId: latestSessionId,
				targetSessionId: inheritedSessionId,
				now: 1,
			}),
		).toBe(true);
		const finalState = parseChangesFile(JSON.parse(persisted) as unknown);
		expect(finalState.bindings.find((binding) => binding.sessionId === inheritedSessionId)).toMatchObject({
			changeId: latestChangeId,
			repositoryId: latestRepositoryId,
			observedRepositoryId: crossRepository.repository.id,
		});
		expect(finalState.repositories.some((repository) => repository.id === latestRepositoryId)).toBe(true);
		expect(finalState.repositories.some((repository) => repository.id === crossRepository.repository.id)).toBe(true);
		expect(Buffer.byteLength(persisted, "utf8")).toBeLessThanOrEqual(CHANGE_STORE_MAX_BYTES);

		writeFileSync(path, persisted, { mode: 0o600 });
		await store.close();
		const reopened = new ChangeStore({ path });
		await reopened.load();
		expect(reopened.getBinding(workspaceName, 1, inheritedSessionId)).toMatchObject({ changeId: latestChangeId });
		await reopened.close();
	});

	it("shares feature changes, isolates base branches, and rebinds unresolved branch moves", async () => {
		const store = new ChangeStore({ path: statePath("changes-binding") });
		await store.load();
		const featureA = await store.bindObservation({ ...observation({ sessionId: "a" }), baseBranch: false, now: 1 });
		const featureB = await store.bindObservation({ ...observation({ sessionId: "b" }), baseBranch: false, now: 2 });
		expect(featureB.change.id).toBe(featureA.change.id);

		const baseA = await store.bindObservation({
			...observation({ sessionId: "base-a", branch: "main" }),
			baseBranch: true,
			now: 3,
		});
		const baseB = await store.bindObservation({
			...observation({ sessionId: "base-b", branch: "main" }),
			baseBranch: true,
			now: 4,
		});
		expect(baseB.change.id).not.toBe(baseA.change.id);

		const moved = await store.bindObservation({
			...observation({ sessionId: "a", branch: "feature/moved", headOid: OID_B }),
			baseBranch: false,
			now: 5,
		});
		expect(moved.change.id).not.toBe(featureA.change.id);
		expect(moved.binding.bindingGeneration).toBe(2);
		await store.close();
	});

	it("lists bound open and draft pull requests as the watch set, newest first and bounded", async () => {
		const path = statePath("changes-watch-set");
		writeChangesFixture(path, [
			{ id: "open", updatedAt: 10, number: 1 },
			{ id: "shared", updatedAt: 20, number: 2, boundSessions: ["shared-a", "shared-b"] },
			{ id: "draft", updatedAt: 30, number: 3, status: "draft" },
			{ id: "merged", updatedAt: 40, number: 4, status: "merged" },
			{ id: "closed", updatedAt: 50, number: 5, status: "closed" },
			{ id: "unbound", updatedAt: 60, number: 6, boundSessions: [] },
			{ id: "unresolved", updatedAt: 70, resolutionState: "none" },
		]);
		const store = new ChangeStore({ path });
		expect((await store.load()).corruptBackupPath).toBeUndefined();

		expect(store.listWatchedPullRequests(10).map((entry) => entry.changeId)).toEqual(["draft", "shared", "open"]);
		expect(store.listWatchedPullRequests(2).map((entry) => entry.changeId)).toEqual(["draft", "shared"]);
		expect(store.listWatchedPullRequests(10)[0]).toEqual({
			changeId: "draft",
			checkedAt: 100,
			provider: "github",
			number: 3,
			repository: PR_REPOSITORY,
		});
		await store.close();
	});

	it("applies fenced batched status results without touching discovery backoff", async () => {
		const path = statePath("changes-apply-statuses");
		writeChangesFixture(path, [
			{ id: "open", updatedAt: 10, number: 1 },
			{ id: "draft", updatedAt: 20, number: 2, status: "draft" },
			{ id: "moved", updatedAt: 30, number: 3 },
			{ id: "merged", updatedAt: 40, number: 4, status: "merged" },
		]);
		let writes = 0;
		const store = new ChangeStore({
			path,
			writeStateFile: async () => {
				writes++;
			},
		});
		await store.load();
		const watched = new Map(store.listWatchedPullRequests(10).map((entry) => [entry.changeId, entry]));
		expect(await store.applyPullRequestStatuses([], { now: 500, nextRefreshAt: 2000 })).toEqual([]);
		expect(writes).toBe(0);

		const changed = await store.applyPullRequestStatuses(
			[
				{ ...watched.get("open")!, outcome: { state: "resolved", status: "merged", title: "Renamed" } },
				{
					...watched.get("draft")!,
					checkedAt: 99,
					outcome: { state: "resolved", status: "merged", title: "Stale snapshot" },
				},
				{
					...watched.get("moved")!,
					repository: { ...PR_REPOSITORY, path: "someone-else/volt" },
					outcome: { state: "resolved", status: "closed", title: "Wrong repository" },
				},
				{
					changeId: "merged",
					checkedAt: 100,
					provider: "github",
					number: 4,
					repository: PR_REPOSITORY,
					outcome: { state: "resolved", status: "open", title: "Reopened" },
				},
			],
			{ now: 500, nextRefreshAt: 2000 },
		);
		expect(changed).toEqual(["open"]);
		expect(writes).toBe(1);
		expect(store.getChange("open")).toMatchObject({
			checkedAt: 500,
			nextRefreshAt: 2000,
			lastRefreshSucceeded: true,
			failureCount: 2,
			updatedAt: 10,
			headOid: OID_A,
			pullRequest: { status: "merged", title: "Renamed" },
		});
		expect(store.getChange("draft")).toMatchObject({
			checkedAt: 100,
			pullRequest: { status: "draft", title: "PR draft" },
		});
		expect(store.getChange("moved")).toMatchObject({ checkedAt: 100, pullRequest: { status: "open" } });
		expect(store.getChange("merged")).toMatchObject({ checkedAt: 100, pullRequest: { status: "merged" } });
		expect(store.listWatchedPullRequests(10).map((entry) => entry.changeId)).toEqual(["moved", "draft"]);
		expect(store.getChangeContext("volt", 1, "open", 1999)).toMatchObject({
			pullRequest: { status: "merged", stale: false },
		});
		expect(store.getChangeContext("volt", 1, "open", 2000)).toMatchObject({ pullRequest: { stale: true } });

		expect(
			await store.applyPullRequestStatuses(
				[{ ...watched.get("moved")!, outcome: { state: "resolved", status: "open", title: "PR moved" } }],
				{ now: 600, nextRefreshAt: 2100 },
			),
		).toEqual([]);
		expect(store.getChange("moved")).toMatchObject({
			checkedAt: 600,
			nextRefreshAt: 2100,
			lastRefreshSucceeded: true,
		});

		expect(
			await store.applyPullRequestStatuses([{ ...watched.get("draft")!, outcome: { state: "unavailable" } }], {
				now: 700,
				nextRefreshAt: 2200,
			}),
		).toEqual([]);
		expect(store.getChange("draft")).toMatchObject({
			checkedAt: 100,
			nextRefreshAt: 1000,
			lastRefreshSucceeded: false,
			failureCount: 2,
			updatedAt: 20,
			pullRequest: { status: "draft" },
		});
		expect(store.getChangeContext("volt", 1, "draft", 500)).toMatchObject({
			pullRequest: { status: "draft", stale: true },
		});
		await store.close();
	});
});

describe("ChangeAssociationService", () => {
	it("answers a session's linked pull request only while it is on that change's branch", async () => {
		const store = new ChangeStore({ path: statePath("changes-linked-pull-request") });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		const service = new ChangeAssociationService({ store, discoveryProvider: provider });

		await service.observe(observation({ branch: "feature/unlinked" }));
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({ resolutionState: "none" });
		expect(service.getLinkedPullRequest("volt", 1, "session-a")).toBeUndefined();

		provider.outcome = resolved(42);
		await service.observe(observation({ sessionId: "session-b" }));
		expect(service.getLinkedPullRequest("volt", 1, "session-b")).toEqual({
			pullRequest: {
				provider: "github",
				repository: PR_REPOSITORY,
				number: 42,
				title: "PR 42",
				status: "open",
				matchedHeadOid: OID_A,
			},
			branch: "feature/work",
		});
		expect(service.getLinkedPullRequest("volt", 2, "session-b")).toBeUndefined();

		// The link stays with the session, but the session is no longer on its branch.
		await service.observe(observation({ sessionId: "session-b", branch: "main", headOid: OID_B }));
		expect(service.getChangeContext("volt", 1, "session-b")).toMatchObject({ pullRequest: { number: 42 } });
		expect(service.getLinkedPullRequest("volt", 1, "session-b")).toBeUndefined();

		await service.observe(observation({ sessionId: "session-b", headOid: OID_B }));
		expect(service.getLinkedPullRequest("volt", 1, "session-b")).toMatchObject({ pullRequest: { number: 42 } });
		await service.close();
	});

	it("shares slash-delimited feature branches ending in a default base branch name", async () => {
		const store = new ChangeStore({ path: statePath("changes-prefixed-feature") });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		const service = new ChangeAssociationService({ store, discoveryProvider: provider });
		await service.observe(observation({ sessionId: "feature-a", branch: "feature/main" }));
		await service.observe(observation({ sessionId: "feature-b", branch: "feature/main" }));
		expect(service.getChangeContext("volt", 1, "feature-b")?.changeId).toBe(
			service.getChangeContext("volt", 1, "feature-a")?.changeId,
		);
		await service.close();
	});

	it("keeps an exact positive association sticky across checkout changes and branch reuse", async () => {
		let now = 100;
		const store = new ChangeStore({ path: statePath("changes-sticky"), now: () => now });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		provider.outcome = resolved(42);
		const service = new ChangeAssociationService({ store, discoveryProvider: provider, now: () => now });
		await service.observe(observation());
		const initial = service.getChangeContext("volt", 1, "session-a")!;
		expect(initial).toMatchObject({ branch: "feature/work", pullRequest: { number: 42 } });

		now++;
		await service.observe(observation({ branch: "main", headOid: OID_B }));
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			changeId: initial.changeId,
			branch: "feature/work",
			pullRequest: { number: 42 },
		});
		expect(provider.requests.map(({ branch }) => branch)).toEqual(["feature/work", "main"]);
		expect(service.getCheckoutContext("volt", 1, "session-a")).toMatchObject({ branch: "main", pullRequest: null });

		now++;
		provider.outcome = resolved(99);
		provider.outcome.pullRequest.matchedHeadOid = OID_B;
		await service.observe(observation({ sessionId: "session-reuse", headOid: OID_B }));
		expect(service.getCheckoutContext("volt", 1, "session-reuse")?.pullRequest).toEqual({
			number: 99,
			status: "open",
		});
		expect(service.getChangeContext("volt", 1, "session-reuse")).toMatchObject({
			changeId: initial.changeId,
			pullRequest: { number: 42 },
		});
		await service.close();
	});

	it("refreshes and rearms a sticky association after its branch head advances", async () => {
		vi.useFakeTimers({ now: 1000 });
		const store = new ChangeStore({ path: statePath("changes-sticky-head-refresh") });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		provider.resolver = async (request) => {
			const outcome = resolved(42);
			return {
				...outcome,
				pullRequest: { ...outcome.pullRequest, matchedHeadOid: request.headOid },
			};
		};
		const service = new ChangeAssociationService({ store, discoveryProvider: provider });
		await service.observe(observation({ headOid: OID_A }));
		const changeId = service.getChangeContext("volt", 1, "session-a")!.changeId;
		const initialCheckedAt = store.getChange(changeId)!.checkedAt;

		await vi.advanceTimersByTimeAsync(1000);
		await service.observe(observation({ headOid: OID_B }));
		expect(provider.requests.map((request) => request.headOid)).toEqual([OID_A, OID_B]);
		const refreshed = store.getChange(changeId)!;
		expect(refreshed).toMatchObject({ headOid: OID_B, pullRequest: { matchedHeadOid: OID_B } });
		expect(refreshed.checkedAt).toBeGreaterThan(initialCheckedAt);

		await vi.advanceTimersByTimeAsync(5 * 60_000);
		await store.flush();
		expect(provider.requests.map((request) => request.headOid)).toEqual([OID_A, OID_B, OID_B]);
		expect(store.getChange(changeId)!.checkedAt).toBeGreaterThan(refreshed.checkedAt);
		await service.close();
	});

	it("discovers a new PR off the linked branch and clears ambiguous matches without a new observation", async () => {
		vi.useFakeTimers({ now: 1000 });
		const { service, discovery } = await statusFixture("current-branch");
		await service.observe(observation());
		expect(service.getCheckoutContext("volt", 1, "session-a")?.pullRequest).toEqual({ number: 42, status: "open" });
		const moved = { ...observation({ branch: "fix/guard" }), worktree: { name: "output-guard", id: "output-guard" } };
		discovery.outcome = { state: "none" };
		const checkout = () => service.getCheckoutContext("volt", 1, "session-a");
		const moving = service.observe(moved);
		expect(checkout()?.pullRequest).toBeNull();
		await moving;
		expect(checkout()).toEqual({
			workspaceName: "volt",
			repository: "Volt",
			worktree: moved.worktree,
			branch: moved.branch,
			pullRequest: null,
		});
		expect(service.getCheckoutContext("volt", 2, "session-a")).toBeUndefined();
		expect(discovery.requests).toHaveLength(2);
		discovery.outcome = resolved(1403, "draft");
		discovery.outcome.pullRequest.headBranch = moved.branch;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(checkout()?.pullRequest).toEqual({ number: 1403, status: "draft" });
		await service.observe(moved);
		expect(checkout()?.pullRequest).toEqual({ number: 1403, status: "draft" });
		expect(discovery.requests).toHaveLength(3);
		discovery.outcome = { state: "ambiguous" };
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(checkout()?.pullRequest).toBeNull();
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({ pullRequest: { number: 42 } });
		await service.retireSession("volt", 1, "session-a");
		expect(checkout()).toBeUndefined();
		await service.close();
	});

	it("keeps an unchanged checkout's PR while a repeat binds, and its refresh when that write fails", async () => {
		vi.useFakeTimers({ now: 1000 });
		let writeGate: Promise<void> | undefined;
		let failWrites = false;
		const store = new ChangeStore({
			path: statePath("checkout-repeat"),
			writeStateFile: async () => {
				await writeGate;
				if (failWrites) throw new Error("write failed");
			},
		});
		await store.load();
		const discovery = new FakeDiscoveryProvider();
		discovery.outcome = resolved(42);
		const service = new ChangeAssociationService({ store, discoveryProvider: discovery });
		// Like the daemon, each observation supersedes the previous one's revision.
		let revision = 0;
		const observe = (observed: ReturnType<typeof observation>) => {
			const current = ++revision;
			return service.observe(observed, () => revision === current);
		};
		const checkout = () => service.getCheckoutContext("volt", 1, "session-a");
		await observe(observation());
		expect(checkout()?.pullRequest).toEqual({ number: 42, status: "open" });
		// A newer observation still being validated does not hide the current one.
		revision++;
		expect(checkout()?.pullRequest).toEqual({ number: 42, status: "open" });

		const write = createDeferred();
		writeGate = write.promise;
		const repeat = observe(observation());
		expect(checkout()?.pullRequest).toEqual({ number: 42, status: "open" });
		write.resolve();
		await repeat;
		expect(checkout()?.pullRequest).toEqual({ number: 42, status: "open" });
		expect(discovery.requests).toHaveLength(1);

		// A new HEAD on the same branch is another checkout: its old match is gone at once.
		const advance = createDeferred();
		writeGate = advance.promise;
		discovery.outcome = { state: "none" };
		const advancing = observe(observation({ headOid: OID_B }));
		expect(checkout()?.pullRequest).toBeNull();
		advance.resolve();
		await advancing;
		expect(checkout()?.pullRequest).toBeNull();

		discovery.outcome = resolved(42);
		discovery.outcome.pullRequest.matchedHeadOid = OID_B;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(checkout()?.pullRequest).toEqual({ number: 42, status: "open" });
		expect(discovery.requests).toHaveLength(3);

		failWrites = true;
		await expect(observe(observation({ headOid: OID_B }))).rejects.toThrow("write failed");
		failWrites = false;
		expect(checkout()?.pullRequest).toEqual({ number: 42, status: "open" });
		discovery.outcome = resolved(42, "draft");
		discovery.outcome.pullRequest.matchedHeadOid = OID_B;
		await vi.advanceTimersByTimeAsync(5 * 60_000);
		expect(discovery.requests).toHaveLength(4);
		expect(checkout()?.pullRequest).toEqual({ number: 42, status: "draft" });
		await service.close();
	});

	it("backs off failing discovery for a checkout off its linked change's branch", async () => {
		vi.useFakeTimers({ now: 1000 });
		const { service, discovery } = await statusFixture("checkout-backoff");
		await service.observe(observation());
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({ pullRequest: { number: 42 } });
		const moved = observation({ branch: "fix/other", headOid: OID_B });
		discovery.outcome = { state: "unavailable", reason: "provider_error" };
		await service.observe(moved);
		expect(discovery.requests).toHaveLength(2);
		const requestsAfter = async (ms: number): Promise<number> => {
			await vi.advanceTimersByTimeAsync(ms);
			return discovery.requests.length;
		};
		expect(await requestsAfter(30_000)).toBe(3);
		expect(await requestsAfter(59_999)).toBe(3);
		expect(await requestsAfter(1)).toBe(4);
		// Repeats of the unchanged checkout keep the backoff.
		await service.observe(moved);
		expect(await requestsAfter(119_999)).toBe(4);
		expect(await requestsAfter(1)).toBe(5);
		expect(await requestsAfter(240_000)).toBe(6);

		// Any answer resets it.
		discovery.outcome = { state: "none" };
		expect(await requestsAfter(480_000)).toBe(7);
		discovery.outcome = { state: "unavailable", reason: "provider_error" };
		expect(await requestsAfter(60_000)).toBe(8);
		expect(await requestsAfter(30_000)).toBe(9);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({ pullRequest: { number: 42 } });
		await service.close();
	});

	it("uses only the verified review head on a generated branch and drops the badge when the launch no longer applies", async () => {
		const { service, discovery } = await statusFixture("checkout-review");
		const checkout = () => service.getCheckoutContext("volt", 1, "session-a");
		const observed = { ...observation({ branch: "volt/review-123" }), generatedReviewBranch: true };
		await service.observe(observed);
		expect(discovery.requests).toHaveLength(0);
		expect(checkout()?.pullRequest).toBeNull();

		const { pullRequest } = resolved(42);
		const review = {
			workspaceName: observed.workspaceName,
			workspaceGeneration: observed.workspaceGeneration,
			worktreeId: "review-123",
			cwd: observed.cwd,
			sourceCwd: "/source",
			commonDirectory: observed.commonGitDir,
			repositoryId: pullRequest.repository.canonicalId,
			headRepositoryId: pullRequest.headRepository.canonicalId,
			remote: "parent",
			pullRequest: {
				provider: pullRequest.providerId,
				repository: pullRequest.repository.path,
				number: pullRequest.number,
				url: "https://github.com/volt-hq/volt/pull/42",
				title: pullRequest.title,
				headRefName: pullRequest.headBranch,
				headRefOid: OID_A,
			},
		};
		await service.observe({ ...observed, review });
		expect(discovery.requests).toMatchObject([
			{
				branch: "feature/work",
				headOid: OID_A,
				review: {
					number: 42,
					remote: "parent",
					repositoryId: review.repositoryId,
					headRepositoryId: review.headRepositoryId,
				},
			},
		]);
		expect(checkout()).toMatchObject({ branch: observed.branch, pullRequest: { number: 42, status: "open" } });
		await service.observe({ ...observed, headOid: OID_B });
		expect(checkout()?.pullRequest).toBeNull();
		expect(discovery.requests).toHaveLength(1);
		await service.close();
	});

	it("discovers and links a PR on a branch that only shares the generated review prefix", async () => {
		const { service, discovery } = await statusFixture("checkout-review-prefix");
		await service.observe(observation({ branch: "volt/review-auth" }));
		expect(discovery.requests).toMatchObject([{ branch: "volt/review-auth", headOid: OID_A }]);
		expect(discovery.requests[0]).not.toHaveProperty("review");
		expect(service.getCheckoutContext("volt", 1, "session-a")).toMatchObject({
			branch: "volt/review-auth",
			pullRequest: { number: 42, status: "open" },
		});
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			branch: "volt/review-auth",
			pullRequest: { number: 42 },
		});
		// The same checkout classified as generated no longer carries the name-based match.
		await service.observe({ ...observation({ branch: "volt/review-auth" }), generatedReviewBranch: true });
		expect(service.getCheckoutContext("volt", 1, "session-a")?.pullRequest).toBeNull();
		expect(discovery.requests).toHaveLength(1);
		await service.close();
	});

	it("fences a delayed match when only the worktree changes, including detached and unborn checkouts", async () => {
		const { service, discovery } = await statusFixture("checkout-fence");
		const late = Promise.withResolvers<CodeHostPullRequestDiscoveryOutcome>();
		const started = Promise.withResolvers<void>();
		discovery.resolver = () => {
			started.resolve();
			return late.promise;
		};
		const first = service.observe(observation());
		await started.promise;
		discovery.resolver = undefined;
		discovery.outcome = { state: "none" };
		await service.observe({ ...observation(), worktree: { name: "other" } });
		late.resolve(resolved());
		await first;
		const checkout = () => service.getCheckoutContext("volt", 1, "session-a");
		expect(checkout()).toMatchObject({ worktree: { name: "other" }, pullRequest: null });
		await service.observe({ ...observation(), branch: null });
		expect(checkout()).toMatchObject({ branch: null, pullRequest: null });
		await service.observe({ ...observation(), headOid: null });
		expect(checkout()).toMatchObject({ branch: "feature/work", pullRequest: null });
		expect(discovery.requests).toHaveLength(2);
		await service.retireWorkspace("volt");
		expect(checkout()).toBeUndefined();
		await service.close();
	});

	it("inherits the change context for a replacement session without moving or overwriting bindings", async () => {
		const path = statePath("changes-session-inheritance");
		const store = new ChangeStore({ path });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		provider.outcome = resolved(42);
		const service = new ChangeAssociationService({ store, discoveryProvider: provider });
		await service.observe(observation({ sessionId: "source" }));
		const source = service.getChangeContext("volt", 1, "source")!;

		expect(await service.inheritSession("volt", 1, "source", "review-session")).toBe(true);
		await service.retireSession("volt", 1, "source");
		expect(service.getChangeContext("volt", 1, "review-session")).toMatchObject({
			changeId: source.changeId,
			pullRequest: { number: 42 },
		});

		provider.outcome = resolved(99);
		await service.observe(observation({ sessionId: "existing", branch: "feature/other", headOid: OID_B }));
		const existing = service.getChangeContext("volt", 1, "existing")!;
		expect(existing.changeId).not.toBe(source.changeId);
		expect(await service.inheritSession("volt", 1, "source", "existing")).toBe(false);
		expect(service.getChangeContext("volt", 1, "existing")?.changeId).toBe(existing.changeId);
		await service.close();

		const reopened = new ChangeStore({ path });
		await reopened.load();
		expect(reopened.getChangeContext("volt", 1, "source")?.changeId).toBe(source.changeId);
		expect(reopened.getChangeContext("volt", 1, "review-session")?.changeId).toBe(source.changeId);
		await reopened.close();
	});

	it("fences delayed discovery by session binding generation, repository, branch, and OID", async () => {
		const store = new ChangeStore({ path: statePath("changes-cas") });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		const resolvers = new Map<string, (outcome: CodeHostPullRequestDiscoveryOutcome) => void>();
		provider.resolver = (request) => new Promise((resolve) => resolvers.set(request.branch, resolve));
		const service = new ChangeAssociationService({ store, discoveryProvider: provider });
		const first = service.observe(observation());
		await waitFor(() => resolvers.has("feature/work"));
		const second = service.observe(observation({ branch: "feature/new", headOid: OID_B }));
		await waitFor(() => resolvers.has("feature/new"));
		resolvers.get("feature/work")!({
			state: "resolved",
			pullRequest: { ...resolved(1).pullRequest!, headBranch: "feature/work" },
		});
		resolvers.get("feature/new")!({ state: "none" });
		await Promise.all([first, second]);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			branch: "feature/new",
			resolutionState: "none",
		});
		await service.close();
	});

	it("rejects delayed discovery after another session advances the shared change head", async () => {
		const store = new ChangeStore({ path: statePath("changes-shared-head-cas") });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		const resolvers = new Map<string, (outcome: CodeHostPullRequestDiscoveryOutcome) => void>();
		provider.resolver = (request) => new Promise((resolve) => resolvers.set(request.headOid, resolve));
		const service = new ChangeAssociationService({ store, discoveryProvider: provider });

		const older = service.observe(observation({ sessionId: "older", headOid: OID_A }));
		await waitFor(() => resolvers.has(OID_A));
		const newer = service.observe(observation({ sessionId: "newer", headOid: OID_B }));
		await waitFor(() => resolvers.has(OID_B));
		resolvers.get(OID_B)!({ state: "none" });
		await newer;

		const newerContext = service.getChangeContext("volt", 1, "newer");
		const olderContext = service.getChangeContext("volt", 1, "older");
		const changeId = newerContext!.changeId;
		const changeSnapshot = store.getChange(changeId);
		expect(changeSnapshot).toMatchObject({ headOid: OID_B, resolutionState: "none" });
		expect(olderContext).toEqual(newerContext);

		resolvers.get(OID_A)!(resolved(1));
		await older;

		expect(store.getChange(changeId)).toEqual(changeSnapshot);
		expect(service.getChangeContext("volt", 1, "older")).toEqual(olderContext);
		expect(service.getChangeContext("volt", 1, "newer")).toEqual(newerContext);
		await service.close();
	});

	it("skips a guarded binding that becomes stale while queued behind persistence", async () => {
		const writeGate = createDeferred();
		let writeCount = 0;
		let blockingWriteStarted = false;
		const store = new ChangeStore({
			path: statePath("changes-guarded-binding"),
			writeStateFile: async () => {
				writeCount++;
				if (writeCount === 2) {
					blockingWriteStarted = true;
					await writeGate.promise;
				}
			},
		});
		await store.load();
		const blocking = store.bindObservation({
			...observation({ sessionId: "blocking" }),
			baseBranch: false,
			now: 1,
		});
		await waitFor(() => blockingWriteStarted);

		const provider = new FakeDiscoveryProvider();
		const service = new ChangeAssociationService({ store, discoveryProvider: provider });
		let currentRevision = true;
		const stale = service.observe(
			observation({ sessionId: "stale", branch: "feature/stale", headOid: OID_B }),
			() => currentRevision,
		);
		currentRevision = false;
		writeGate.resolve();
		await Promise.all([blocking, stale]);

		expect(writeCount).toBe(2);
		expect(store.getBinding("volt", 1, "stale")).toBeUndefined();
		expect(provider.requests).toEqual([]);
		await service.close();
	});

	it("waits for an admitted guarded persistence mutation before retirement completes", async () => {
		const writeGate = createDeferred();
		let writeCount = 0;
		let observationWriteStarted = false;
		const store = new ChangeStore({
			path: statePath("changes-retirement-drain"),
			writeStateFile: async () => {
				writeCount++;
				if (writeCount === 2) {
					observationWriteStarted = true;
					await writeGate.promise;
				}
			},
		});
		await store.load();
		const provider = new FakeDiscoveryProvider();
		const service = new ChangeAssociationService({ store, discoveryProvider: provider });
		let currentRevision = true;
		const observing = service.observe(observation(), () => currentRevision);
		await waitFor(() => observationWriteStarted);
		currentRevision = false;

		let retirementSettled = false;
		const retirement = service.retireSession("volt", 1, "session-a").then(() => {
			retirementSettled = true;
		});
		await Promise.resolve();
		expect(retirementSettled).toBe(false);
		writeGate.resolve();
		await Promise.all([observing, retirement]);

		expect(retirementSettled).toBe(true);
		expect(provider.requests).toEqual([]);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			branch: "feature/work",
			resolutionState: "unavailable",
		});
		await service.close();
	});

	it("retires active discovery without waiting for the provider or allowing timers to reactivate", async () => {
		vi.useFakeTimers({ now: 1000 });
		const store = new ChangeStore({ path: statePath("changes-retired-discovery") });
		await store.load();
		const discoveryStarted = createDeferred();
		const discoveryGate = createDeferred();
		const provider = new FakeDiscoveryProvider();
		provider.resolver = async () => {
			discoveryStarted.resolve();
			await discoveryGate.promise;
			return { state: "none" };
		};
		const service = new ChangeAssociationService({ store, discoveryProvider: provider });
		const observing = service.observe(observation());
		await discoveryStarted.promise;

		await service.retireSession("volt", 1, "session-a");
		expect(provider.active).toBe(1);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			resolutionState: "unavailable",
		});
		discoveryGate.resolve();
		await observing;
		await vi.advanceTimersByTimeAsync(15 * 60_000);

		expect(provider.requests).toHaveLength(1);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			resolutionState: "unavailable",
		});
		await service.close();
	});

	it("deduplicates in-flight and cached discovery and enforces provider concurrency", async () => {
		const store = new ChangeStore({ path: statePath("changes-dedupe") });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		const pending: Array<(outcome: CodeHostPullRequestDiscoveryOutcome) => void> = [];
		provider.resolver = () => new Promise((resolve) => pending.push(resolve));
		const service = new ChangeAssociationService({
			store,
			discoveryProvider: provider,
			providerConcurrency: 1,
		});
		const first = service.observe(observation({ sessionId: "first" }));
		const second = service.observe(observation({ sessionId: "second" }));
		await waitFor(() => provider.requests.length === 1);
		expect(provider.maxActive).toBe(1);
		pending.shift()!({ state: "none" });
		await Promise.all([first, second]);
		expect(provider.requests).toHaveLength(1);

		await service.observe(observation({ sessionId: "third" }));
		expect(provider.requests).toHaveLength(1);

		const branchA = service.observe(observation({ sessionId: "a", branch: "feature/a", headOid: OID_A }));
		const branchB = service.observe(observation({ sessionId: "b", branch: "feature/b", headOid: OID_B }));
		await waitFor(() => provider.requests.length === 2);
		expect(provider.active).toBe(1);
		pending.shift()!({ state: "none" });
		await waitFor(() => provider.requests.length === 3);
		expect(provider.maxActive).toBe(1);
		pending.shift()!({ state: "none" });
		await Promise.all([branchA, branchB]);
		await service.close();
	});

	it("contains thrown scheduled discovery failures and retries them with backoff", async () => {
		vi.useFakeTimers({ now: 1000 });
		const store = new ChangeStore({ path: statePath("changes-scheduled-provider-failure") });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		let attempts = 0;
		provider.resolver = async () => {
			attempts++;
			if (attempts === 2) throw new Error("scheduled provider failure");
			return { state: "none" };
		};
		const failures: Array<{ phase: string; message: string }> = [];
		const service = new ChangeAssociationService({
			store,
			discoveryProvider: provider,
			onRefreshError: (phase, error) => {
				failures.push({ phase, message: error instanceof Error ? error.message : String(error) });
			},
		});
		await service.observe(observation());

		await vi.advanceTimersByTimeAsync(60_000);
		await store.flush();
		expect(provider.requests).toHaveLength(2);
		expect(failures).toEqual([{ phase: "discovery", message: "scheduled provider failure" }]);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			resolutionState: "unavailable",
		});

		await vi.advanceTimersByTimeAsync(30_000);
		await store.flush();
		expect(provider.requests).toHaveLength(3);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({ resolutionState: "none" });
		await service.close();
	});

	it("contains scheduled persistence failures and retries them with backoff", async () => {
		vi.useFakeTimers({ now: 1000 });
		let failWrites = false;
		let writeAttempts = 0;
		const store = new ChangeStore({
			path: statePath("changes-scheduled-persistence-failure"),
			writeStateFile: async () => {
				writeAttempts++;
				if (failWrites) throw new Error("scheduled persistence failure");
			},
		});
		await store.load();
		const provider = new FakeDiscoveryProvider();
		const failures: Array<{ phase: string; message: string }> = [];
		const service = new ChangeAssociationService({
			store,
			discoveryProvider: provider,
			onRefreshError: (phase, error) => {
				failures.push({ phase, message: error instanceof Error ? error.message : String(error) });
			},
		});
		await service.observe(observation());
		const changeId = service.getChangeContext("volt", 1, "session-a")!.changeId;
		const initialWriteAttempts = writeAttempts;

		failWrites = true;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(writeAttempts).toBe(initialWriteAttempts + 1);
		expect(failures).toEqual([{ phase: "scheduled_refresh", message: "scheduled persistence failure" }]);
		expect(store.getChange(changeId)!.nextRefreshAt).toBeLessThanOrEqual(Date.now());

		failWrites = false;
		await vi.advanceTimersByTimeAsync(30_000);
		expect(writeAttempts).toBe(initialWriteAttempts + 2);
		expect(store.getChange(changeId)!.nextRefreshAt).toBeGreaterThan(Date.now());
		await service.close();
	});

	it("uses unavailable state and backoff while offline, disabled, or untrusted without provider calls", async () => {
		let now = 1000;
		const store = new ChangeStore({ path: statePath("changes-offline"), now: () => now });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		const service = new ChangeAssociationService({
			store,
			discoveryProvider: provider,
			now: () => now,
			isOnline: () => false,
		});
		await service.observe(observation());
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({ resolutionState: "unavailable" });
		expect(provider.requests).toEqual([]);
		now++;
		await service.observe(observation());
		expect(provider.requests).toEqual([]);
		await service.close();

		const disabledStore = new ChangeStore({ path: statePath("changes-disabled") });
		await disabledStore.load();
		const disabled = new ChangeAssociationService({
			store: disabledStore,
			discoveryProvider: provider,
			enabled: false,
		});
		await disabled.observe(observation({ sessionId: "disabled" }));
		await disabled.close();

		const untrustedStore = new ChangeStore({ path: statePath("changes-untrusted") });
		await untrustedStore.load();
		const untrusted = new ChangeAssociationService({ store: untrustedStore, discoveryProvider: provider });
		await untrusted.observe(observation({ sessionId: "untrusted", trusted: false }));
		await untrusted.close();
		expect(provider.requests).toEqual([]);
	});

	it("keeps repositories distinct by registered workspace generation and common Git directory", async () => {
		const store = new ChangeStore({ path: statePath("changes-repositories") });
		await store.load();
		const provider = new FakeDiscoveryProvider();
		const service = new ChangeAssociationService({ store, discoveryProvider: provider });
		await service.observe(observation({ sessionId: "root", cwd: "/workspace/root" }));
		await service.observe(
			observation({
				sessionId: "worktree",
				cwd: "/workspace/worktree",
				commonGitDir: "/workspace/volt/.git",
			}),
		);
		expect(service.getChangeContext("volt", 1, "root")?.changeId).toBe(
			service.getChangeContext("volt", 1, "worktree")?.changeId,
		);
		await service.observe(
			observation({
				workspaceGeneration: 2,
				sessionId: "replacement",
				cwd: "/workspace/root",
			}),
		);
		expect(service.getChangeContext("volt", 2, "replacement")?.changeId).not.toBe(
			service.getChangeContext("volt", 1, "root")?.changeId,
		);
		await service.close();
	});
});

describe("ChangeAssociationService background PR status refresh", () => {
	it("stays dormant until started, then polls immediately and every 15 minutes while idle", async () => {
		vi.useFakeTimers({ now: 1000 });
		const { service, status } = await statusFixture("work-status-idle");
		await linkOffBranch(service);
		await vi.advanceTimersByTimeAsync(30 * 60_000);
		expect(status.requests).toHaveLength(0);

		service.start();
		service.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(status.requests).toHaveLength(1);
		expect(status.requests[0]).toMatchObject({
			cwd: "/neutral",
			host: "github.com",
			pullRequests: [{ path: "volt-hq/volt", number: 42 }],
		});
		await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
		expect(status.requests).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(status.requests).toHaveLength(2);

		await service.close();
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(status.requests).toHaveLength(2);
	});

	it("polls every minute while clients are active and returns to 15 minutes after the activity window", async () => {
		vi.useFakeTimers({ now: 1000 });
		const { service, status } = await statusFixture("work-status-active");
		await linkOffBranch(service);
		service.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(status.requests).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(5_000);
		const release = service.retainClientActivity();
		const releaseSecond = service.retainClientActivity();
		expect(status.requests).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(10_000 - 1);
		expect(status.requests).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(status.requests).toHaveLength(2);

		await vi.advanceTimersByTimeAsync(60_000);
		expect(status.requests).toHaveLength(3);
		release();
		release();
		releaseSecond();
		await vi.advanceTimersByTimeAsync(3 * 60_000);
		expect(status.requests).toHaveLength(6);
		await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
		expect(status.requests).toHaveLength(6);
		await vi.advanceTimersByTimeAsync(1);
		expect(status.requests).toHaveLength(7);
		await service.close();
	});

	it("refreshes a linked PR as soon as its session leaves the PR branch", async () => {
		vi.useFakeTimers({ now: 1000 });
		const { service, status } = await statusFixture("work-status-leave");
		service.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(status.requests).toHaveLength(0);

		await service.observe(observation());
		await service.observe(observation());
		expect(status.requests).toHaveLength(0);
		status.statuses.set(42, "merged");
		await vi.advanceTimersByTimeAsync(20_000);
		await service.observe(observation({ branch: "main", headOid: OID_B }));
		expect(status.requests).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(0);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			branch: "feature/work",
			pullRequest: { number: 42, status: "merged", stale: false },
		});

		await vi.advanceTimersByTimeAsync(20_000);
		await service.observe(observation({ branch: "main", headOid: OID_A }));
		expect(status.requests).toHaveLength(1);
		await service.close();
	});

	it("refreshes a linked PR after its session runtime retires", async () => {
		vi.useFakeTimers({ now: 1000 });
		const { service, status } = await statusFixture("work-status-retire");
		service.start();
		await vi.advanceTimersByTimeAsync(0);
		await service.observe(observation());
		await vi.advanceTimersByTimeAsync(20_000);
		await service.retireSession("volt", 1, "unknown-session");
		expect(status.requests).toHaveLength(0);

		status.statuses.set(42, "merged");
		await service.retireSession("volt", 1, "session-a");
		expect(status.requests).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(0);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			pullRequest: { number: 42, status: "merged", stale: false },
		});
		await service.close();
	});

	it("never polls when pull request discovery is disabled", async () => {
		vi.useFakeTimers({ now: 1000 });
		const path = statePath("changes-status-disabled");
		writeChangesFixture(path, [{ id: "open", updatedAt: 10, number: 42 }]);
		const store = new ChangeStore({ path, writeStateFile: async () => {} });
		await store.load();
		expect(store.listWatchedPullRequests(10)).toHaveLength(1);
		const status = new FakeStatusProvider();
		const service = new ChangeAssociationService({ store, statusProvider: status, enabled: false });
		service.start();
		service.retainClientActivity();
		await service.retireSession("volt", 1, "open");
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(status.requests).toHaveLength(0);
		await service.close();
	});

	it("backs off after polls without a successful result and resets after success", async () => {
		vi.useFakeTimers({ now: 1000 });
		const { service, status } = await statusFixture("work-status-backoff");
		await linkOffBranch(service);
		service.retainClientActivity();
		let failing = true;
		status.resolver = async (request): Promise<CodeHostPullRequestStatusOutcome[]> =>
			request.pullRequests.map(() =>
				failing
					? { state: "unavailable", reason: "rate_limited" }
					: { state: "resolved", status: "open", title: "PR 42" },
			);
		service.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(status.requests).toHaveLength(1);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			pullRequest: { status: "open", stale: true },
		});

		await vi.advanceTimersByTimeAsync(60_000);
		expect(status.requests).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(120_000 - 1);
		expect(status.requests).toHaveLength(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(status.requests).toHaveLength(3);

		failing = false;
		await vi.advanceTimersByTimeAsync(240_000 - 1);
		expect(status.requests).toHaveLength(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(status.requests).toHaveLength(4);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			pullRequest: { status: "open", stale: false },
		});
		await vi.advanceTimersByTimeAsync(60_000);
		expect(status.requests).toHaveLength(5);
		await service.close();
	});

	it("deduplicates a pull request linked from several changes into one batched lookup", async () => {
		vi.useFakeTimers({ now: 1000 });
		const { service, status, discovery } = await statusFixture("work-status-dedupe");
		await linkOffBranch(service, { sessionId: "a", commonGitDir: "/a/.git" });
		await linkOffBranch(service, { sessionId: "b", commonGitDir: "/b/.git" });
		discovery.outcome = resolved(43);
		await linkOffBranch(service, { sessionId: "c", commonGitDir: "/c/.git" });
		expect(service.getChangeContext("volt", 1, "a")?.changeId).not.toBe(
			service.getChangeContext("volt", 1, "b")?.changeId,
		);

		status.statuses.set(42, "merged");
		service.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(status.requests).toHaveLength(1);
		expect(status.requests[0]!.pullRequests.map((pullRequest) => pullRequest.number).sort()).toEqual([42, 43]);
		expect(service.getChangeContext("volt", 1, "a")).toMatchObject({ pullRequest: { status: "merged" } });
		expect(service.getChangeContext("volt", 1, "b")).toMatchObject({ pullRequest: { status: "merged" } });
		expect(service.getChangeContext("volt", 1, "c")).toMatchObject({ pullRequest: { number: 43, status: "open" } });
		await service.close();
	});

	it("settles an in-flight poll on close without marking the pull request stale", async () => {
		vi.useFakeTimers({ now: 1000 });
		const { service, status, store } = await statusFixture("work-status-close");
		await linkOffBranch(service);
		const changeId = service.getChangeContext("volt", 1, "session-a")!.changeId;
		status.resolver = (request) =>
			new Promise((resolve) => {
				request.signal?.addEventListener(
					"abort",
					() => resolve(request.pullRequests.map(() => ({ state: "unavailable", reason: "cancelled" }))),
					{ once: true },
				);
			});
		service.start();
		expect(status.requests).toHaveLength(1);
		await service.close();
		expect(status.requests[0]!.signal?.aborted).toBe(true);
		expect(store.getChange(changeId)).toMatchObject({ lastRefreshSucceeded: true, pullRequest: { status: "open" } });
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(status.requests).toHaveLength(1);
	});

	it("drops cached discovery when a poll changes a pull request status", async () => {
		vi.useFakeTimers({ now: 1000 });
		const { service, status, discovery } = await statusFixture("work-status-cache");
		service.retainClientActivity();
		await service.observe(observation());
		expect(discovery.requests).toHaveLength(1);

		status.statuses.set(42, "merged");
		service.start();
		await vi.advanceTimersByTimeAsync(0);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({ pullRequest: { status: "merged" } });
		expect(service.getCheckoutContext("volt", 1, "session-a")?.pullRequest).toEqual({ number: 42, status: "merged" });

		discovery.outcome = resolved(42, "merged");
		await vi.advanceTimersByTimeAsync(120_000);
		await service.observe(observation());
		expect(discovery.requests).toHaveLength(2);
		expect(service.getChangeContext("volt", 1, "session-a")).toMatchObject({
			pullRequest: { status: "merged", stale: false },
		});
		await service.close();
	});
});
