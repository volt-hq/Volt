import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { RpcGitContext } from "@hansjm10/volt-protocol/git-context";
import { describe, expect, it } from "vitest";
import { openDaemonConversation } from "../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../src/client/protocol-client.ts";
import { findSessionLocation, getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import { parseVoltdState } from "../src/daemon/state.ts";
import {
	connectHeadlessTui,
	createDaemonHarness,
	type DaemonClientHarness,
	daemonImplementations,
} from "./suite/daemon-harness.ts";
import { nativeIrohAvailable, pairPhone } from "./utilities/daemon-phone.ts";
import { gitFixture } from "./utilities/git-fixture.ts";

const repository = gitFixture((cwd) => {
	const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true });
	git("init", "-q", "--template=", "--initial-branch=main");
	git("config", "core.hooksPath", "/dev/null");
	mkdirSync(join(cwd, "src"));
	writeFileSync(join(cwd, "src", "tracked.txt"), "base");
	git("add", "src/tracked.txt");
	git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--no-gpg-sign", "-qm", "base");
});

async function managedCheckout(harness: DaemonClientHarness, branch = "topic", workspaceName = harness.workspaceName) {
	const created = await harness.control.request({
		type: "worktree_create",
		workspaceName,
		worktreeName: "topic",
		branch,
	});
	if (created.type !== "worktree_result") throw new Error(`Checkout failed: ${JSON.stringify(created)}`);
	return created.worktree;
}

async function storedSession(dir: string, cwd: string, content: string, context?: RpcGitContext): Promise<string> {
	const manager = await SessionManager.create(cwd, dir);
	try {
		if (context) await manager.logWriter.recordStartingGitContext(context);
		await manager.logWriter.appendMessage({ role: "user", content, timestamp: Date.now() });
		return manager.getSessionId();
	} finally {
		await manager.closePersistence();
	}
}

describe.runIf(daemonImplementations().includes("rust") && nativeIrohAvailable)(
	"Rust Iroh conversation routing",
	() => {
		it("pages only the workspace's stored sessions without starting workers", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const paired = await pairPhone(harness, { access: "chat" });
			onTestFinished(() => paired.close());
			const stream = await paired.openWorkspace("workspaceDiscovery", "list_sessions", {
				type: "hello",
				protocol: 1,
				client: { name: "phone", version: "1" },
				accepts: { hostRequests: [] },
			});
			const phone = stream.phone!;
			await expect.poll(() => phone.frames[0]).toMatchObject({ type: "welcome", protocol: 1, profile: "remote" });
			expect(await phone.query("sessions")).toMatchObject({
				type: "result",
				data: { sessions: [], hasMore: false, nextCursor: null },
			});
			const store = getDefaultSessionDir(harness.agentDir);
			const root = harness.workspacePath;
			const src = join(root, "src");
			const nested = join(root, "private");
			mkdirSync(src);
			mkdirSync(nested);
			const startingGitContext: RpcGitContext = {
				repository: "project",
				head: { kind: "branch", name: "main", oid: "a".repeat(40) },
				upstream: null,
				base: null,
				status: {
					staged: { added: 0, modified: 0, deleted: 0, renamed: 0 },
					unstaged: { added: 0, modified: 0, deleted: 0, renamed: 0 },
					untracked: 0,
					conflicted: 0,
					total: 0,
					clean: true,
				},
				operation: null,
				revision: 1,
				observedAt: new Date().toISOString(),
				stale: false,
			};
			const first = await storedSession(store, root, "first prompt");
			const second = await storedSession(store, src, `look in ${root} ${"x".repeat(200)}`, startingGitContext);
			const other = await storedSession(store, nested, "hidden by a nested workspace", {
				...startingGitContext,
				repository: "private",
			});
			await storedSession(store, harness.agentDir, "not in the workspace");
			await storedSession(join(harness.agentDir, "custom"), root, "private store");
			await harness.createSession();
			expect(
				await harness.control.request({ type: "workspace_register", name: "nested", path: nested }),
			).toMatchObject({ type: "ok" });
			const page = await phone.query("sessions", { limit: 1 });
			expect(page).toMatchObject({
				type: "result",
				data: {
					sessions: [
						{
							sessionId: second,
							workingDirectory: "src",
							messageCount: 1,
							current: false,
							firstMessage: `look in /workspace ${"x".repeat(141)}`,
							startingGitContext,
						},
					],
					hasMore: true,
					nextCursor: "1",
				},
			});
			const json = JSON.stringify(page);
			for (const key of [
				"cwd",
				"sessionDirectory",
				"parentSessionId",
				"storeId",
				"sessionGeneration",
				"runtimeState",
				"runtimeActivity",
			]) {
				expect(json).not.toContain(`"${key}"`);
			}
			expect(await phone.query("sessions", { cursor: "1" })).toMatchObject({
				type: "result",
				data: { sessions: [{ sessionId: first, firstMessage: "first prompt" }], hasMore: false, nextCursor: null },
			});
			for (const params of [{ limit: 0 }, { cursor: "01" }, { cursor: "-1" }, { extra: true }]) {
				expect(await phone.query("sessions", params)).toMatchObject({
					type: "query_error",
					reason: { code: "invalid_input" },
				});
			}
			for (const params of [{ scope: "all" }, { search: "hidden" }]) {
				expect(await phone.query("sessions", params)).toMatchObject({
					type: "query_error",
					reason: { code: "not_allowed" },
				});
			}
			expect(await phone.query("session_contexts", { sessionIds: [second] })).toMatchObject({
				type: "query_error",
				reason: { code: "unavailable" },
			});
			const contexts = (await paired.openWorkspace("workspaceDiscovery", "session_contexts")).phone!;
			await contexts.hello();
			for (const sessionIds of [
				[],
				[first, first],
				["../outside"],
				Array.from({ length: 65 }, () => randomUUID()),
			]) {
				expect(await contexts.query("session_contexts", { sessionIds })).toMatchObject({
					type: "query_error",
					reason: { code: "invalid_input" },
				});
			}
			const sessionIds = [other, "missing", second];
			expect(await contexts.query("session_contexts", { sessionIds })).toMatchObject({
				type: "result",
				data: {
					contexts: sessionIds.map((sessionId) => ({
						sessionId,
						startingGitContext: sessionId === second ? startingGitContext : null,
						changeContext: null,
						checkoutContext: null,
						runtime: null,
					})),
				},
			});
			expect((await harness.status()).workers).toHaveLength(0);
			expect(
				await harness.control.request({ type: "workspace_unregister", name: harness.workspaceName }),
			).toMatchObject({ type: "ok" });
			await Promise.all([phone.ended, contexts.ended]);
			expect(phone.frames.at(-1)).toMatchObject({ type: "fatal", code: "workspace_unregistered" });
		}, 60_000);

		it("reports live checkout and activity through discovery and the serving worker", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({
				implementation: "rust",
				loopbackIroh: true,
				remote: { pullRequestDiscovery: false },
			});
			onTestFinished(() => harness.dispose());
			const root = join(harness.workspacePath, "project");
			mkdirSync(join(root, ".git", "objects"), { recursive: true });
			mkdirSync(join(root, ".git", "refs", "heads"), { recursive: true });
			writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/first-branch\n");
			const sessionId = await storedSession(getDefaultSessionDir(harness.agentDir), root, "from disk");
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const listing = (await paired.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
			const contexts = (await paired.openWorkspace("workspaceDiscovery", "session_contexts")).phone!;
			await Promise.all([listing.hello(), contexts.hello()]);
			const answer = () => contexts.query("session_contexts", { sessionIds: [sessionId] });
			const stream = await paired.openConversation({ target: "session", sessionId });
			const phone = stream.phone!;
			await phone.hello();
			await phone.subscribe(sessionId);
			const item = { sessionId, workingDirectory: "project", runtimeState: "attached", runtimeActivity: "idle" };
			expect(await phone.query("sessions")).toMatchObject({
				type: "result",
				data: { sessions: [{ ...item, current: true }] },
			});
			expect(await listing.query("sessions")).toMatchObject({
				type: "result",
				data: { sessions: [{ ...item, current: false }] },
			});
			const checkoutContext = {
				workspaceName: harness.workspaceName,
				repository: "project",
				worktree: { name: "project" },
				branch: "first-branch",
				pullRequest: null,
			};
			await expect.poll(answer).toMatchObject({
				type: "result",
				data: { contexts: [{ sessionId, checkoutContext, runtime: { state: "attached", activity: "idle" } }] },
			});
			const started = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			onTestFinished(() => finish.resolve());
			harness.faux.setResponses([
				async () => {
					started.resolve();
					await finish.promise;
					return fauxAssistantMessage("done while detached");
				},
			]);
			expect(await phone.intent("prompt", { message: "continue" })).toMatchObject({ type: "accepted" });
			await started.promise;
			await stream.close();
			await expect.poll(answer).toMatchObject({
				type: "result",
				data: {
					contexts: [{ sessionId, checkoutContext, runtime: { state: "detached", activity: "running" } }],
				},
			});
			expect(await listing.query("sessions")).toMatchObject({
				type: "result",
				data: { sessions: [{ sessionId, runtimeState: "detached", runtimeActivity: "running" }] },
			});
			finish.resolve();
			await expect.poll(answer).toMatchObject({
				type: "result",
				data: { contexts: [{ sessionId, runtime: { state: "detached", activity: "idle" } }] },
			});
			expect(await harness.control.request({ type: "client_revoke", clientNodeId: paired.nodeId })).toMatchObject({
				type: "ok",
			});
			await Promise.all([listing.ended, contexts.ended]);
			await expect.poll(async () => (await harness.status()).workers).toHaveLength(0);
			const observer = await pairPhone(harness);
			onTestFinished(() => observer.close());
			const after = (await observer.openWorkspace("workspaceDiscovery", "session_contexts")).phone!;
			await after.hello();
			expect(await after.query("session_contexts", { sessionIds: [sessionId] })).toMatchObject({
				type: "result",
				data: { contexts: [{ sessionId, checkoutContext: null, runtime: null }] },
			});
		}, 75_000);

		it("keeps the phone's checkout and policy when a TUI resumes its session", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({
				implementation: "rust",
				loopbackIroh: true,
				remote: { pullRequestDiscovery: false },
			});
			onTestFinished(() => harness.dispose());
			repository(harness.workspacePath);
			const { path, id } = await managedCheckout(harness);
			const cwd = join(path, "src");
			const sessionId = randomUUID();
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const placement = { sessionId, worktreeId: id, workingDirectory: "src" };
			const opened = await paired.openConversation({ target: "new", ...placement });
			expect(opened.handshake).toMatchObject({
				success: true,
				conversation: { selection: "created", ...placement },
			});
			const saved = await findSessionLocation(getDefaultSessionDir(harness.agentDir), sessionId);
			expect(saved?.cwd).toBe(cwd);
			const phone = opened.phone!;
			await phone.hello();
			await phone.subscribe(sessionId);
			harness.faux.setResponses([
				fauxAssistantMessage("on the topic branch"),
				fauxAssistantMessage("still on topic"),
			]);
			expect(await phone.intent("prompt", { message: `working in ${path}` })).toMatchObject({ type: "accepted" });
			await expect.poll(() => JSON.stringify(phone.frames)).toContain("on the topic branch");
			const page = await phone.query("sessions");
			expect(page).toMatchObject({ type: "result", data: { sessions: [{ ...placement, current: true }] } });
			expect(JSON.stringify(page)).not.toContain(JSON.stringify(path).slice(1, -1));
			const contexts = (await paired.openWorkspace("workspaceDiscovery", "session_contexts")).phone!;
			await contexts.hello();
			await expect
				.poll(() => contexts.query("session_contexts", { sessionIds: [sessionId] }), { timeout: 15000 })
				.toMatchObject({
					type: "result",
					data: { contexts: [{ sessionId, checkoutContext: { worktree: { id }, branch: "topic" } }] },
				});
			const [worker] = (await harness.status()).workers;
			await opened.close();
			const workspaceName = harness.workspaceName;
			expect(await harness.control.request({ type: "worktree_list", workspaceName })).toMatchObject({
				worktrees: [{ id, sessionIds: [sessionId] }],
			});
			expect(
				await harness.control.request({ type: "worktree_remove", workspaceName, worktreeId: id }),
			).toMatchObject({ type: "error", code: "worktree_busy" });
			const limited = await pairPhone(harness, { access: "chat" });
			onTestFinished(() => limited.close());
			expect((await limited.openConversation({ target: "session", sessionId })).handshake).toMatchObject({
				success: false,
				outcome: "conversation_in_use",
			});
			const tui = await connectHeadlessTui(harness);
			const { opened: resumed, transport } = await openDaemonConversation(tui, {
				clientKey: "terminal",
				target: { kind: "session", sessionId },
				spawn: {
					cwd: harness.workspacePath,
					env: harness.workerEnv,
					persist: true,
					config: { tools: ["read"] },
					session: {},
				},
			});
			expect(resumed).toMatchObject({ sessionId, selection: "resumed", spawned: false, ignoredOptions: ["tools"] });
			const client = new ProtocolClient({ followMoves: "reconnect" });
			onTestFinished(() => client.stop());
			await client.connect(transport);
			expect(client.live.values.get("work_directory")).toMatchObject({ path: cwd });
			expect((await client.query("tools")).tools).toContainEqual(
				expect.objectContaining({ name: "bash", active: true }),
			);
			expect(JSON.stringify(client.state.entries)).toContain("on the topic branch");
			await client.promptAndWait("continue from my terminal");
			const last = await paired.openConversation({ target: "last" });
			expect(last.handshake).toMatchObject({ success: true, conversation: { ...placement, selection: "resumed" } });
			await last.phone!.hello();
			await last.phone!.subscribe(sessionId);
			expect(JSON.stringify(last.phone!.frames)).toContain("still on topic");
			expect((await harness.status()).workers).toMatchObject([
				{ workerId: worker!.workerId, clients: { remote: 1, local: 1 } },
			]);
		}, 90_000);

		it("browses an unbound checkout log and restores its archive only on resume", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({
				implementation: "rust",
				restartable: true,
				loopbackIroh: true,
				remote: { pullRequestDiscovery: false },
			});
			onTestFinished(() => harness.dispose());
			repository(harness.workspacePath);
			const { path, id } = await managedCheckout(harness);
			const cwd = join(path, "src");
			const sessionId = await storedSession(getDefaultSessionDir(harness.agentDir), cwd, "saved before restart");
			const placement = { sessionId, worktreeId: id, workingDirectory: "src" };
			const browse = async () => {
				const paired = await pairPhone(harness);
				onTestFinished(() => paired.close());
				const listing = (await paired.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
				await listing.hello();
				expect(await listing.query("sessions")).toMatchObject({ type: "result", data: { sessions: [placement] } });
				expect((await harness.status()).workers).toHaveLength(0);
				return paired;
			};
			await browse();
			expect(await harness.shutdown()).toBe(0);
			// Age the disposable checkout while stopped; let the real startup sweep park it.
			const { statePath } = getDaemonPaths(harness.agentDir);
			const state = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
			state.worktrees = state.worktrees.map((tree) => ({ ...tree, createdAt: 1 }));
			writeFileSync(statePath, JSON.stringify(state));
			await harness.restart("clean");
			expect(existsSync(path)).toBe(false);
			const paired = await browse();
			const fresh = randomUUID();
			expect(
				(await paired.openConversation({ target: "new", sessionId: fresh, worktreeId: id })).handshake,
			).toMatchObject({ success: false });
			expect(await findSessionLocation(getDefaultSessionDir(harness.agentDir), fresh)).toBeUndefined();
			expect(existsSync(path)).toBe(false);
			const resumed = await paired.openConversation({ target: "session", sessionId });
			expect(resumed.handshake).toMatchObject({
				success: true,
				conversation: { ...placement, selection: "resumed" },
			});
			expect(readFileSync(join(cwd, "tracked.txt"), "utf8")).toBe("base");
			await resumed.phone!.hello();
			await resumed.phone!.subscribe(sessionId);
			expect(JSON.stringify(resumed.phone!.frames)).toContain("saved before restart");
		}, 90_000);

		it("refuses missing, reused and foreign checkouts without falling back to the workspace", async ({
			onTestFinished,
		}) => {
			const harness = await createDaemonHarness({
				implementation: "rust",
				loopbackIroh: true,
				remote: { pullRequestDiscovery: false },
			});
			onTestFinished(() => harness.dispose());
			const { workspaceName, workspacePath, control } = harness;
			repository(workspacePath);
			const { path, id } = await managedCheckout(harness);
			const store = getDefaultSessionDir(harness.agentDir);
			const stale = await storedSession(store, path, "previous checkout");
			expect(await control.request({ type: "worktree_remove", workspaceName, worktreeId: id })).toMatchObject({
				type: "ok",
			});
			expect((await managedCheckout(harness, "replacement")).path).toBe(path);
			const missing = await storedSession(store, path, "missing checkout");
			const other = join(workspacePath, "other");
			repository(other);
			expect(await control.request({ type: "workspace_register", name: "other", path: other })).toMatchObject({
				type: "ok",
			});
			const foreign = await managedCheckout(harness, "topic", "other");
			const hidden = await storedSession(store, foreign.path, "foreign checkout");
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const listing = (await paired.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
			await listing.hello();
			expect(await listing.query("sessions", { limit: 1 })).toMatchObject({
				type: "result",
				data: { sessions: [{ sessionId: missing, worktreeId: id }], hasMore: false },
			});
			const reject = async (sessionId: string) => {
				expect((await paired.openConversation({ target: "session", sessionId })).handshake).toMatchObject({
					success: false,
					outcome: "session_unavailable",
				});
			};
			await reject(stale);
			await reject(hidden);
			const fresh = randomUUID();
			for (const worktreeId of ["unknown", "../topic"]) {
				expect(
					(await paired.openConversation({ target: "new", sessionId: fresh, worktreeId })).handshake,
				).toMatchObject({ success: false, outcome: "invalid_conversation_target" });
			}
			renameSync(path, `${path}-away`);
			await reject(missing);
			expect(
				(await paired.openConversation({ target: "new", sessionId: fresh, worktreeId: id })).handshake,
			).toMatchObject({ success: false });
			expect(await findSessionLocation(store, fresh)).toBeUndefined();
			expect(await listing.query("sessions")).toMatchObject({ type: "result", data: { sessions: [] } });
			// A different Git repository at the same path is not the registered linked checkout.
			repository(path);
			await reject(missing);
			expect((await harness.status()).workers).toHaveLength(0);
		}, 60_000);

		it("continues the phone's stored conversation in the same worker from a TUI", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			harness.faux.setResponses([
				fauxAssistantMessage("reply for phone"),
				fauxAssistantMessage("reply for terminal"),
			]);
			const sessionId = randomUUID();
			const opened = await paired.openConversation({ target: "new", sessionId });
			expect(opened.handshake).toMatchObject({
				success: true,
				clientNodeId: paired.nodeId,
				sessionId,
				conversation: { selection: "created", sessionId },
			});
			const saved = await findSessionLocation(getDefaultSessionDir(harness.agentDir), sessionId);
			expect(saved?.cwd).toBe(harness.workspacePath);
			const phone = opened.phone!;
			await phone.hello();
			await phone.subscribe(sessionId);
			expect(await phone.intent("prompt", { message: "from my phone" })).toMatchObject({ type: "accepted" });
			await expect.poll(() => JSON.stringify(phone.frames)).toContain("reply for phone");
			const [worker] = (await harness.status()).workers;
			expect(worker).toMatchObject({ origin: "phone", sessionIds: [sessionId], clients: { remote: 1, local: 0 } });
			await opened.close();
			await expect.poll(async () => (await harness.status()).workers[0]?.clients.remote).toBe(0);

			const tui = await connectHeadlessTui(harness);
			const { opened: resumed, transport } = await openDaemonConversation(tui, {
				clientKey: "terminal",
				target: { kind: "session", sessionId },
				spawn: { cwd: harness.workspacePath, env: harness.workerEnv, persist: true, config: {}, session: {} },
			});
			expect(resumed).toMatchObject({ sessionId, selection: "resumed", spawned: false });
			const client = new ProtocolClient({ followMoves: "reconnect" });
			onTestFinished(() => client.stop());
			await client.connect(transport);
			expect(JSON.stringify(client.state.entries)).toContain("from my phone");
			expect(JSON.stringify(client.state.entries)).toContain("reply for phone");
			await client.promptAndWait("continue from my terminal");
			expect(JSON.stringify(client.state.entries)).toContain("reply for terminal");
			// Pipeline the protocol hello: bytes after the first newline belong to the worker.
			const last = await paired.openConversation({ target: "last" }, undefined, {
				type: "hello",
				protocol: 1,
				client: { name: "phone", version: "1" },
				accepts: { hostRequests: [] },
			});
			expect(last.handshake).toMatchObject({ success: true, sessionId, conversation: { selection: "resumed" } });
			await expect.poll(() => last.phone!.frames[0]?.type).toBe("welcome");
			await last.phone!.subscribe(sessionId);
			expect(JSON.stringify(last.phone!.frames)).toContain("reply for terminal");
			expect((await harness.status()).workers).toMatchObject([
				{ workerId: worker!.workerId, clients: { remote: 1, local: 1 } },
			]);

			// Verify the original writer committed both turns, not just the live projection.
			await client.stop();
			await last.close();
			expect(await harness.shutdown()).toBe(0);
			const log = await SessionManager.open(saved!.ref);
			try {
				const transcript = JSON.stringify(log.getEntries());
				expect(transcript).toContain("reply for phone");
				expect(transcript).toContain("reply for terminal");
			} finally {
				await log.closePersistence();
			}
		}, 60_000);

		it("attaches a phone to a TUI log and ends the relay on an access change", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const paired = await pairPhone(harness, { access: "chat" });
			onTestFinished(() => paired.close());
			const tui = await connectHeadlessTui(harness);
			const { opened, transport } = await openDaemonConversation(tui, {
				clientKey: "terminal",
				target: { kind: "new" },
				spawn: { cwd: harness.workspacePath, env: harness.workerEnv, persist: true, config: {}, session: {} },
			});
			const client = new ProtocolClient({ followMoves: "reconnect" });
			onTestFinished(() => client.stop());
			await client.connect(transport);
			const stream = await paired.openConversation({ target: "session", sessionId: opened.sessionId });
			expect(stream.handshake).toMatchObject({ success: true, sessionId: opened.sessionId });
			await stream.phone!.hello();
			await stream.phone!.subscribe(opened.sessionId);
			expect((await harness.status()).workers).toMatchObject([{ origin: "tui", clients: { remote: 1, local: 1 } }]);
			expect(
				await harness.control.request({
					type: "client_access_update",
					clientNodeId: paired.nodeId,
					expectedRevision: 1,
					allowedTools: [],
					rpcCapabilities: [],
				}),
			).toMatchObject({ type: "client_access_updated" });
			await stream.phone!.ended;
			await expect.poll(async () => (await harness.status()).workers).toHaveLength(0);
			expect(
				(await paired.openConversation({ target: "session", sessionId: opened.sessionId })).handshake,
			).toMatchObject({
				success: false,
				error: "rpc_capability_denied: conversation.observe.v1",
			});
		}, 60_000);

		it("checks the selected log, attaching grant and detached opener's authority", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const owner = await pairPhone(harness);
			onTestFinished(() => owner.close());
			const limited = await pairPhone(harness, { access: "chat" });
			onTestFinished(() => limited.close());
			const store = getDefaultSessionDir(harness.agentDir);
			const missing = randomUUID();
			expect((await owner.openConversation({ target: "session", sessionId: missing })).handshake).toMatchObject({
				success: false,
				outcome: "session_unavailable",
			});
			expect(await findSessionLocation(store, missing)).toBeUndefined();
			const other = await SessionManager.create(harness.agentDir, store);
			const outside = other.getSessionId();
			await other.closePersistence();
			expect((await owner.openConversation({ target: "session", sessionId: outside })).handshake).toMatchObject({
				success: false,
				outcome: "session_unavailable",
			});
			expect((await harness.status()).workers).toHaveLength(0);
			const { sessionId } = await harness.createSession();
			const stream = await owner.openConversation({ target: "session", sessionId });
			expect(stream.handshake).toMatchObject({ success: true, sessionId });
			expect((await limited.openConversation({ target: "session", sessionId })).handshake).toMatchObject({
				success: false,
				outcome: "conversation_in_use",
				sessionId,
			});
			await stream.close();
			await expect.poll(async () => (await harness.status()).workers[0]?.clients.remote).toBe(0);
			expect(await harness.control.request({ type: "client_revoke", clientNodeId: owner.nodeId })).toMatchObject({
				type: "ok",
			});
			await expect.poll(async () => (await harness.status()).workers).toHaveLength(0);
			expect((await owner.openConversation({ target: "session", sessionId })).handshake).toMatchObject({
				success: false,
				outcome: "client_revoked",
			});
		}, 60_000);
	},
);
