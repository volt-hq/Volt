import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { describe, expect, it } from "vitest";
import { openDaemonConversation } from "../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../src/client/protocol-client.ts";
import { findSessionLocation, getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import { parseVoltdState } from "../src/daemon/state.ts";
import { connectHeadlessTui, createDaemonHarness, daemonImplementations } from "./suite/daemon-harness.ts";
import { createPrReviewGitSeed } from "./suite/pr-review-git-fixture.ts";
import { nativeIrohAvailable, pairPhone } from "./utilities/daemon-phone.ts";

async function fixture() {
	const harness = await createDaemonHarness({
		implementation: "rust",
		restartable: true,
		loopbackIroh: true,
		remote: { pullRequestDiscovery: false },
	});
	try {
		const source = join(harness.workspacePath, "app");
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
		harness.workerEnv.NODE_OPTIONS = `--import=${new URL("./fixtures/daemon-review-provider.ts", import.meta.url).href}`;
		await harness.restart("clean");
		const selector = { number: "414", workingDirectory: "app" };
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

const unfenced = { expectedOrdinal: null };
const prepare = "prepare_pr_review";

describe.runIf(daemonImplementations().includes("rust") && nativeIrohAvailable)("Rust Iroh PR reviews", () => {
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
