import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import {
	ReviewStartedSchema,
	RpcListPullRequestsResponseSchema,
	RpcListRepositoriesResponseSchema,
	RpcPreparePrReviewResponseSchema,
	RpcResolvePrReviewResponseSchema,
} from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { describe, expect, it } from "vitest";
import { openDaemonConversation } from "../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../src/client/protocol-client.ts";
import { PR_CHECKOUT_CHANGED } from "../src/core/pr-review-binding.ts";
import { findSessionLocation, getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import { parseVoltdState } from "../src/daemon/state.ts";
import { connectHeadlessTui, createDaemonHarness, daemonImplementations } from "./suite/daemon-harness.ts";
import { createPrReviewGitSeed } from "./suite/pr-review-git-fixture.ts";
import { nativeIrohAvailable, pairPhone } from "./utilities/daemon-phone.ts";
import type { RemotePhone } from "./utilities/remote-phone.ts";

async function fixture(folder = "app") {
	const harness = await createDaemonHarness({
		implementation: "rust",
		restartable: true,
		loopbackIroh: true,
		remote: { pullRequestDiscovery: false },
	});
	try {
		const source = join(harness.workspacePath, folder);
		const remote = join(harness.agentDir, "remote.git").replaceAll("\\", "/");
		const seed = createPrReviewGitSeed("base\n", "PR head");
		let commits: ReturnType<typeof seed.copyTo>;
		try {
			commits = seed.copyTo(source, remote);
		} finally {
			seed.dispose();
		}
		const { head, base } = commits;
		execFileSync("git", ["remote", "add", "origin", remote], { cwd: source, windowsHide: true });
		writeFileSync(join(remote, "head-oid"), head);
		harness.workerEnv.VOLT_TEST_REVIEW_REMOTE = remote;
		harness.workerEnv.GIT_ALLOW_PROTOCOL = "file";
		harness.workerEnv.NODE_OPTIONS = `--import=${new URL("./fixtures/daemon-review-preload.mjs", import.meta.url).href}`;
		await harness.restart("clean");
		const selector = { number: "414", ...(folder ? { workingDirectory: folder } : {}) };
		const expectedPullRequest = { url: "https://github.com/example/project/pull/414", headRefOid: head };
		const sessionId = randomUUID();
		const input = { ...selector, sessionId, expectedPullRequest };
		const statePath = getDaemonPaths(harness.agentDir).statePath;
		const state = () => parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
		return { harness, source, remote, base, head, selector, input, state, statePath };
	} catch (error) {
		await harness.dispose();
		throw error;
	}
}

async function runReview(phone: RemotePhone, number: string) {
	const accepted = await phone.intent("review", { target: "pr", number });
	if (accepted.type !== "accepted" || !Compile(ReviewStartedSchema).Check(accepted.result)) {
		throw new Error(JSON.stringify(accepted));
	}
	const { workId } = accepted.result;
	const finished = () => {
		for (const frame of phone.frames) {
			if (frame.type !== "entry" || frame.entry.type !== "work_finished") continue;
			const payload = frame.entry.payload as { workId: string };
			if (payload.workId === workId) return payload;
		}
	};
	await expect.poll(finished, { timeout: 45_000 }).toBeDefined();
	return { runId: workId, finished: finished() };
}

const unfenced = { expectedOrdinal: null };
const prepare = "prepare_pr_review";

describe.runIf(daemonImplementations().includes("rust") && nativeIrohAvailable)("Rust Iroh PR reviews", () => {
	it("lists only owned checkouts, preferring root and main copies before limiting the list", async ({
		onTestFinished,
	}) => {
		const harness = await createDaemonHarness({
			implementation: "rust",
			loopbackIroh: true,
			remote: { pullRequestDiscovery: false },
		});
		onTestFinished(() => harness.dispose());
		const { workspacePath, agentDir, workspaceName } = harness;
		const main = join(workspacePath, "app");
		const seed = createPrReviewGitSeed("base\n", "head");
		try {
			seed.copyTo(main, join(agentDir, "remote.git"));
		} finally {
			seed.dispose();
		}
		const template = join(agentDir, "empty");
		execFileSync("git", ["init", "--template=", template], { windowsHide: true });
		function checkout(folder: string, name: string) {
			const cwd = join(workspacePath, folder);
			if (cwd !== main) cpSync(template, cwd, { recursive: true });
			appendFileSync(
				join(cwd, ".git", "config"),
				`\n[remote "origin"]\n\turl = https://github.com/example/${name}.git\n`,
			);
			return cwd;
		}
		checkout("", "root");
		checkout("app", "app");
		execFileSync("git", ["worktree", "add", "--detach", join(workspacePath, "a-link")], {
			cwd: main,
			windowsHide: true,
		});
		checkout("duplicate", "root");
		checkout(".hidden", "hidden");
		checkout("deep/child", "child");
		const nested = checkout("a-foreign", "private");
		expect(
			await harness.control.request({ type: "workspace_register", name: "foreign", path: nested }),
		).toMatchObject({ type: "ok" });
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const review = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		const sessions = (await paired.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
		await Promise.all([review.hello(), sessions.hello()]);
		expect(await sessions.query("repositories")).toMatchObject({
			type: "query_error",
			reason: { code: "unavailable" },
		});
		expect(await review.query("sessions")).toMatchObject({ type: "query_error", reason: { code: "unavailable" } });
		expect(await review.query("repositories", { workingDirectory: "app" })).toMatchObject({
			type: "query_error",
			reason: { code: "invalid_input", message: "request_failed" },
		});
		const schema = Compile(RpcListRepositoriesResponseSchema);
		const result = await review.query("repositories");
		if (result.type !== "result" || !schema.Check(result.data)) throw new Error(JSON.stringify(result));
		expect(result.data).toMatchObject({
			workspaceName,
			truncated: false,
			repositories: [
				{
					repository: "example/root",
					provider: "github",
					codeHost: { name: "GitHub" },
					capabilities: { pullRequests: true, issues: true },
				},
				{ repository: "example/app", workingDirectory: "app" },
			],
		});
		expect(result.data.repositories[0]).not.toHaveProperty("workingDirectory");
		for (let i = 0; i < 31; i++) checkout(`project-${i}`, `project-${i}`);
		review.send({ type: "query", queryId: "many", query: "repositories", params: {} });
		await expect
			.poll(() => review.frames.at(-1), { timeout: 35_000 })
			.toMatchObject({ type: "result", queryId: "many" });
		const many = review.frames.at(-1);
		if (many?.type !== "result" || !schema.Check(many.data)) throw new Error("Invalid repository list");
		expect(many.data.repositories).toHaveLength(32);
		expect(many.data.truncated).toBe(true);
		for (let i = 0; i < 64; i++) mkdirSync(join(workspacePath, `000-${i}`));
		expect(await review.query("repositories")).toMatchObject({
			data: { repositories: [{ repository: "example/root" }], truncated: true },
		});
		expect(await sessions.query("sessions")).toMatchObject({ data: { sessions: [] } });
		expect((await harness.status()).workers).toHaveLength(0);
		expect(parseVoltdState(JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8"))).worktrees).toEqual(
			[],
		);
	}, 90_000);

	it("lists open PRs for an observer and resolves a listed number again before preparing", async ({
		onTestFinished,
	}) => {
		const { harness, state, remote, base, head } = await fixture();
		onTestFinished(() => harness.dispose());
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		expect(
			await harness.control.request({
				type: "client_access_update",
				clientNodeId: paired.nodeId,
				expectedRevision: 1,
				allowedTools: [],
				rpcCapabilities: ["conversation.observe.v1"],
			}),
		).toMatchObject({ type: "client_access_updated" });
		const review = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		await review.hello();
		const source = { workingDirectory: "app" };
		for (const params of [
			{ ...source, sourceWorktreeId: "other" },
			{ number: "414" },
			{ workingDirectory: "../app" },
		]) {
			expect(await review.query("pull_requests", params)).toMatchObject({
				type: "query_error",
				reason: { code: "invalid_input" },
			});
		}
		const schema = Compile(RpcListPullRequestsResponseSchema);
		const result = await review.query("pull_requests", source);
		if (result.type !== "result" || !schema.Check(result.data)) throw new Error(JSON.stringify(result));
		expect(result.data).toMatchObject({
			provider: "github",
			repository: "example/project",
			viewer: { login: "bob", canMerge: true },
			truncated: false,
			pullRequests: [
				{
					number: 414,
					isDraft: true,
					title: "Review /workspace",
					headRefOid: head,
					baseRefName: "main",
					checks: { state: "failing", totalCount: 3, passedCount: 1, failedCount: 1, pendingCount: 1 },
					reviewDecision: "changes_requested",
					mergeBlocker: "draft",
					viewerReviewRequested: true,
				},
				{ number: 400, isDraft: false },
			],
		});
		expect(result.data.pullRequests[1]).not.toHaveProperty("checks");
		expect(JSON.stringify(result)).not.toMatch(/mergeMethods|remoteUrl|repositoryId|remote\.git/);
		const number = String(result.data.pullRequests[0]!.number);
		writeFileSync(join(remote, "head-oid"), base);
		expect(await review.query("pr_review", { ...source, number })).toMatchObject({
			data: { pullRequest: { number: 414, headRefOid: base } },
		});
		writeFileSync(join(remote, "listing"), "large");
		const large = await review.query("pull_requests", source);
		if (large.type !== "result" || !schema.Check(large.data)) throw new Error("Invalid large PR list");
		expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(65_536);
		expect(large.data.pullRequests).toHaveLength(50);
		expect(large.data.truncated).toBe(true);
		expect(state().worktrees).toEqual([]);
		expect((await harness.status()).workers).toHaveLength(0);
	}, 60_000);

	it("lists from root and managed sources, maps provider errors and drops revoked reads", async ({
		onTestFinished,
	}) => {
		const { harness, remote } = await fixture("");
		onTestFinished(() => harness.dispose());
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const review = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await Promise.all([review.hello(), management.hello()]);
		expect(await management.query("pull_requests")).toMatchObject({
			type: "query_error",
			reason: { code: "unavailable" },
		});
		const root = await review.query("pull_requests");
		expect(root).toMatchObject({ type: "result", data: { repository: "example/project" } });
		expect(JSON.stringify(root)).not.toContain("mergeMethods");
		const created = await harness.control.request({
			type: "worktree_create",
			workspaceName: harness.workspaceName,
			worktreeName: "inspect",
		});
		if (created.type !== "worktree_result") throw new Error(JSON.stringify(created));
		const source = { sourceWorktreeId: created.worktree.id };
		expect(await review.query("pull_requests", source)).toMatchObject({
			type: "result",
			data: { repository: "example/project" },
		});
		expect(await review.query("pull_requests", { sourceWorktreeId: "unknown" })).toMatchObject({
			type: "query_error",
			reason: { code: "failed", message: "pull_request_list_failed" },
		});
		for (const [mode, suffix] of [
			["unsupported_repository", "unsupported"],
			["not_authenticated", "not_authenticated"],
			["failed", "failed"],
		] as const) {
			writeFileSync(join(remote, "listing"), mode);
			expect(await review.query("pull_requests")).toMatchObject({
				type: "query_error",
				reason: { code: "failed", message: `pull_request_list_${suffix}` },
			});
		}
		writeFileSync(join(remote, "listing"), "hold");
		review.send({ type: "query", queryId: "held", query: "pull_requests", params: source });
		try {
			const marker = join(remote, "listing-started");
			await expect.poll(() => existsSync(marker)).toBe(true);
			expect(readFileSync(marker, "utf8")).toBe(created.worktree.path);
			expect(await harness.control.request({ type: "client_revoke", clientNodeId: paired.nodeId })).toMatchObject({
				type: "ok",
			});
		} finally {
			writeFileSync(join(remote, "release"), "");
		}
		await review.ended;
		expect(review.frames).not.toContainEqual(expect.objectContaining({ type: "result", queryId: "held" }));
	}, 60_000);

	it("runs a discovered PR review through the worker, persists it and refuses a moved head before inference", async ({
		onTestFinished,
	}) => {
		const { harness, source, base, head, remote } = await fixture();
		onTestFinished(() => harness.dispose());
		new ProjectTrustStore(harness.agentDir).set(source, true);
		writeFileSync(join(remote, "source"), source);
		execFileSync("git", ["update-ref", "refs/heads/main", base], { cwd: remote, windowsHide: true });
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const review = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await Promise.all([review.hello(), management.hello()]);
		const repos = await review.query("repositories", {});
		if (repos.type !== "result" || !Compile(RpcListRepositoriesResponseSchema).Check(repos.data))
			throw new Error(JSON.stringify(repos));
		const { workingDirectory } = repos.data.repositories[0]!;
		expect(workingDirectory).toBe("app");
		const list = await review.query("pull_requests", { workingDirectory });
		if (list.type !== "result" || !Compile(RpcListPullRequestsResponseSchema).Check(list.data))
			throw new Error(JSON.stringify(list));
		const number = String(list.data.pullRequests[0]!.number);
		expect(number).toBe("414");
		const resolved = await review.query("pr_review", { workingDirectory, number });
		if (resolved.type !== "result" || !Compile(RpcResolvePrReviewResponseSchema).Check(resolved.data))
			throw new Error(JSON.stringify(resolved));
		const { url, headRefOid } = resolved.data.pullRequest;
		const prepared = await management.intent(
			prepare,
			{ workingDirectory, number, sessionId: randomUUID(), expectedPullRequest: { url, headRefOid } },
			unfenced,
		);
		if (prepared.type !== "accepted" || !Compile(RpcPreparePrReviewResponseSchema).Check(prepared.result))
			throw new Error(JSON.stringify(prepared));
		const { sessionId, worktreeId } = prepared.result;
		const opened = await paired.openConversation({
			target: "new",
			sessionId,
			worktreeId,
			workingDirectory: prepared.result.workingDirectory,
		});
		expect(opened.handshake).toMatchObject({ success: true });
		const phone = opened.phone!;
		await phone.hello();
		await phone.subscribe(sessionId);
		const inspect = () => [
			fauxAssistantMessage(fauxToolCall("review_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("review_changed_files", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("review_diff", { path: "value.txt" }), { stopReason: "toolUse" }),
		];
		harness.faux.setResponses([
			...inspect(),
			fauxAssistantMessage(
				fauxToolCall("report_review_candidates", { summary: "None", candidates: [], limitations: [] }),
				{ stopReason: "toolUse" },
			),
			...inspect(),
			fauxAssistantMessage(
				fauxToolCall("report_review_verification", {
					summary: "Done",
					assessment: "complete",
					decisions: [],
					priorFindingDecisions: [],
					limitations: [],
				}),
				{ stopReason: "toolUse" },
			),
		]);
		const { runId, finished } = await runReview(phone, number);
		expect(finished, JSON.stringify(finished)).toMatchObject({ workId: runId, outcome: "completed" });
		expect(harness.faux.getPendingResponseCount()).toBe(0);
		await opened.close();
		await harness.restart("clean");
		const next = await pairPhone(harness);
		onTestFinished(() => next.close());
		const resumed = (await next.openConversation({ target: "session", sessionId })).phone!;
		await resumed.hello();
		await resumed.subscribe(sessionId);
		const pullRequest = { provider: "github", number: 414, headRefOid: head };
		const runs = {
			type: "result",
			data: { runs: [{ runId, status: "completed", target: { pullRequest, files: { totalCount: 1 } } }] },
		};
		expect(await resumed.query("review.runs", {})).toMatchObject(runs);
		expect(await resumed.query("review.result", { runId })).toMatchObject({
			type: "result",
			data: {
				runId,
				status: "completed",
				completionStatus: "complete",
				findings: [],
				target: {
					pullRequest,
					identity: { kind: "pr", headCommit: head, baseCommit: base },
					files: { totalCount: 1, items: [{ path: "value.txt", status: "modified", additions: 1, deletions: 1 }] },
				},
				coverage: { context: { discoveryInspectionComplete: true, verificationInspectionComplete: true } },
			},
		});
		const before = harness.faux.state.callCount;
		execFileSync("git", ["update-ref", "refs/pull/414/head", base, head], { cwd: remote, windowsHide: true });
		writeFileSync(join(remote, "head-oid"), base);
		const stale = await runReview(resumed, number);
		expect(stale.finished).toMatchObject({ outcome: "failed", error: PR_CHECKOUT_CHANGED });
		expect(harness.faux.state.callCount).toBe(before);
		expect(await resumed.query("review.result", { runId: stale.runId })).toMatchObject({ type: "query_error" });
		expect(await resumed.query("review.runs", {})).toMatchObject(runs);
	}, 150_000);

	it("prepares a pinned nested checkout and reopens the bound review from the TUI after restart", async ({
		onTestFinished,
	}) => {
		const { harness, source, selector, input, state, head } = await fixture();
		onTestFinished(() => harness.dispose());
		const { workspaceName, agentDir } = harness;
		const { sessionId, expectedPullRequest } = input;
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const discovery = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await Promise.all([discovery.hello(), management.hello()]);
		const resolved = await discovery.query("pr_review", selector);
		expect(resolved).toMatchObject({
			type: "result",
			data: { workspaceName, pullRequest: { ...expectedPullRequest, number: 414, provider: "github" } },
		});
		expect(state().worktrees).toEqual([]);
		const result = await management.intent(prepare, input, unfenced);
		expect(result).toMatchObject({
			type: "accepted",
			ordinals: [],
			result: {
				workspaceName,
				sessionId,
				workingDirectory: "app",
				disposition: "created",
				pullRequest: expectedPullRequest,
			},
		});
		expect(JSON.stringify(result)).not.toMatch(/sourceCwd|commonDirectory|remoteUrl|repositoryId|requestFingerprint/);
		const tree = state().worktrees[0]!;
		const { path, id: worktreeId } = tree;
		const target = { target: "new", sessionId, worktreeId, workingDirectory: "app" };
		expect(tree.prReviewLaunches).toMatchObject([
			{ sessionId, placement: { sourceCwd: source, cwd: path, worktreeId } },
		]);
		expect(tree.prReviewLaunches![0]!.sessionGeneration).toBeUndefined();
		expect(tree.baseRef).toBe(head);
		expect(readFileSync(join(path, "value.txt"), "utf8")).toBe("PR head\n");
		expect(readFileSync(join(source, "value.txt"), "utf8")).toBe("base\n");
		expect((await harness.status()).workers).toHaveLength(0);
		const store = getDefaultSessionDir(agentDir);
		expect(await findSessionLocation(store, sessionId)).toBeUndefined();
		expect(await management.intent(prepare, input, unfenced)).toEqual({ ...result, intentId: expect.any(String) });
		expect(await management.intent(prepare, { ...input, number: "415" }, unfenced)).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "review_preparation_conflict" },
		});
		expect((await paired.openConversation({ ...target, workingDirectory: "other" })).handshake.success).toBe(false);
		expect((await paired.openConversation({ ...target, sessionId: randomUUID() })).handshake.success).toBe(false);
		const opened = await paired.openConversation(target);
		expect(opened.handshake).toMatchObject({
			success: true,
			conversation: { selection: "created", sessionId, worktreeId },
		});
		const saved = await findSessionLocation(store, sessionId);
		expect(saved?.cwd).toBe(path);
		const receipt = state().worktrees[0]!.prReviewLaunches![0]!;
		expect(receipt).toMatchObject({ sessionGeneration: saved!.ref.sessionGeneration, storeId: saved!.ref.storeId });
		await opened.phone!.hello();
		await opened.phone!.subscribe(sessionId);
		harness.faux.setResponses([fauxAssistantMessage("review in progress")]);
		expect(await opened.phone!.intent("prompt", { message: "Review this change" })).toMatchObject({
			type: "accepted",
		});
		await expect.poll(() => JSON.stringify(opened.phone!.frames)).toContain("review in progress");
		expect(await opened.phone!.query("sessions")).toMatchObject({ data: { sessions: [{ sessionId, worktreeId }] } });
		await opened.close();
		await harness.restart("clean");
		const log = await SessionManager.openReadOnly(saved!.ref);
		try {
			expect(log.getPrReviewBinding()).toEqual(receipt.placement);
		} finally {
			await log.closePersistence();
		}
		const next = await pairPhone(harness);
		onTestFinished(() => next.close());
		const retry = (await next.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await retry.hello();
		expect(await retry.intent(prepare, input, unfenced)).toEqual({ ...result, intentId: expect.any(String) });
		const another = randomUUID();
		expect(await retry.intent(prepare, { ...input, sessionId: another }, unfenced)).toMatchObject({
			type: "accepted",
			result: { worktreeId, sessionId: another, disposition: "reused" },
		});
		expect(state().worktrees).toHaveLength(1);
		const tui = await connectHeadlessTui(harness);
		const { transport } = await openDaemonConversation(tui, {
			clientKey: "terminal",
			target: { kind: "session", sessionId },
			spawn: { cwd: harness.workspacePath, env: harness.workerEnv, persist: true, config: {}, session: {} },
		});
		const client = new ProtocolClient({ followMoves: "reconnect" });
		onTestFinished(() => client.stop());
		await client.connect(transport);
		expect(client.live.values.get("work_directory")).toMatchObject({ path });
		expect(JSON.stringify(client.state.entries)).toContain("review in progress");
		const resumed = await next.openConversation({ target: "session", sessionId });
		expect(resumed.handshake).toMatchObject({
			success: true,
			conversation: { selection: "resumed", sessionId, worktreeId },
		});
	}, 120_000);

	it("rejects the wrong stream, a missing grant and an unverified PR head before creating a checkout", async ({
		onTestFinished,
	}) => {
		const { harness, input, base, remote, state } = await fixture();
		onTestFinished(() => harness.dispose());
		const limited = await pairPhone(harness, { access: "chat" });
		onTestFinished(() => limited.close());
		const denied = (await limited.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		const discovery = (await limited.openWorkspace("workspaceDiscovery", "review")).phone!;
		await Promise.all([denied.hello(), discovery.hello()]);
		expect(await denied.intent(prepare, input, unfenced)).toMatchObject({
			type: "rejected",
			reason: { code: "not_allowed", requiredCapability: "worktrees.manage.v1" },
		});
		expect(await discovery.intent(prepare, input, unfenced)).toMatchObject({
			type: "rejected",
			reason: { code: "unavailable" },
		});
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await management.hello();
		expect(await management.intent(prepare, { ...input, sourceWorktreeId: "other" }, unfenced)).toMatchObject({
			type: "rejected",
			reason: { code: "invalid_input" },
		});
		const stale = { ...input, expectedPullRequest: { ...input.expectedPullRequest, headRefOid: base } };
		const failure = { type: "rejected", reason: { code: "failed", message: "review_preparation_stale" } };
		expect(await management.intent(prepare, stale, unfenced)).toMatchObject(failure);
		// Now the provider agrees, but the fetched ref still names the original head.
		writeFileSync(join(remote, "head-oid"), base);
		expect(await management.intent(prepare, stale, unfenced)).toMatchObject(failure);
		expect(state().worktrees).toEqual([]);
		expect((await harness.status()).workers).toHaveLength(0);
	}, 60_000);

	it("recovers an interrupted review binding but never follows a moved head or a replaced log", async ({
		onTestFinished,
	}) => {
		const { harness, input, state, statePath, remote, head, base } = await fixture();
		onTestFinished(() => harness.dispose());
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await management.hello();
		expect(await management.intent(prepare, input, unfenced)).toMatchObject({ type: "accepted" });
		const { path, id: worktreeId } = state().worktrees[0]!;
		const { sessionId } = input;
		const target = { target: "new", sessionId, worktreeId, workingDirectory: "app" };
		const store = getDefaultSessionDir(harness.agentDir);
		const limited = await pairPhone(harness, { access: "chat" });
		onTestFinished(() => limited.close());
		expect((await limited.openConversation(target)).handshake.success).toBe(false);
		writeFileSync(join(remote, "head-oid"), base);
		expect((await paired.openConversation(target)).handshake.success).toBe(false);
		writeFileSync(join(remote, "head-oid"), head);
		writeFileSync(join(path, "value.txt"), "uncommitted\n");
		expect((await paired.openConversation(target)).handshake.success).toBe(false);
		expect(await findSessionLocation(store, sessionId)).toBeUndefined();
		expect((await harness.status()).workers).toHaveLength(0);
		writeFileSync(join(path, "value.txt"), "PR head\n");
		// Crash window: the session exists, but admission has not yet written its binding.
		const pending = await SessionManager.create(path, store, { id: sessionId });
		const ref = pending.getSessionRef()!;
		await pending.closePersistence();
		await harness.restart("clean");
		const owner = await pairPhone(harness);
		onTestFinished(() => owner.close());
		const resume = { target: "session", sessionId };
		const recovered = await owner.openConversation(resume);
		expect(recovered.handshake).toMatchObject({
			success: true,
			conversation: { sessionId, worktreeId, selection: "resumed" },
		});
		await recovered.close();
		await harness.shutdown();
		const snapshot = state();
		const receipt = snapshot.worktrees[0]!.prReviewLaunches![0]!;
		expect(receipt.sessionGeneration).toBe(ref.sessionGeneration);
		const saved = await SessionManager.openReadOnly(ref);
		try {
			expect(saved.getPrReviewBinding()).toEqual(receipt.placement);
		} finally {
			await saved.closePersistence();
		}
		// Completed reviews can have intentional fixes and a stale upstream head.
		writeFileSync(join(path, "value.txt"), "intentional fix\n");
		writeFileSync(join(remote, "head-oid"), base);
		await harness.restart("clean");
		const after = await pairPhone(harness);
		onTestFinished(() => after.close());
		expect((await after.openConversation(resume)).handshake.success).toBe(true);
		await harness.shutdown();
		const changed = state();
		changed.worktrees[0]!.prReviewLaunches![0]!.sessionGeneration = randomUUID();
		writeFileSync(statePath, JSON.stringify(changed));
		await harness.restart("clean");
		const observer = await pairPhone(harness);
		onTestFinished(() => observer.close());
		expect((await observer.openConversation(resume)).handshake.success).toBe(false);
		const browser = (await observer.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
		await browser.hello();
		expect(await browser.query("sessions")).toMatchObject({ data: { sessions: [] } });
		expect(readFileSync(join(path, "value.txt"), "utf8")).toBe("intentional fix\n");
	}, 120_000);
});
