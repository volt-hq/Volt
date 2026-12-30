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
import { nativeIrohAvailable, type PairedPhone, pairPhone } from "./utilities/daemon-phone.ts";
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

async function bindId(
	harness: DaemonClientHarness,
	worktreeId: string,
	sessionId: string,
	workspaceName = harness.workspaceName,
) {
	const result = await harness.control.request({ type: "worktree_bind", workspaceName, worktreeId, sessionId });
	expect(result).toMatchObject({ type: "ok" });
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
		it("moves only the requesting phone and resumes each destination after restart", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true, restartable: true });
			onTestFinished(() => harness.dispose());
			const a = await pairPhone(harness);
			onTestFinished(() => a.close());
			const b = await pairPhone(harness);
			onTestFinished(() => b.close());
			const { sessionId } = await harness.createSession();
			const source = { target: "session", sessionId };
			const [left, right] = await Promise.all([a.openConversation(source), b.openConversation(source)]);
			expect(left.handshake).toMatchObject({ success: true, sessionId, clientNodeId: a.nodeId });
			expect(right.handshake).toMatchObject({ success: true, sessionId, clientNodeId: b.nodeId });
			expect((await harness.status()).workers).toMatchObject([{ sessionIds: [sessionId], clients: { remote: 2 } }]);
			const first = left.phone!;
			const second = right.phone!;
			for (const phone of [first, second]) {
				await phone.hello();
				await phone.subscribe(sessionId);
			}
			const store = getDefaultSessionDir(harness.agentDir);
			const outside = await storedSession(store, harness.agentDir, "not in the workspace");
			expect(await first.intent("switch_session", { sessionId: outside })).toMatchObject({ type: "rejected" });
			for (const intent of ["fork", "clone"]) {
				expect(await first.intent(intent, intent === "fork" ? { entryId: randomUUID() } : {})).toMatchObject({
					type: "rejected",
					reason: { code: "not_allowed" },
				});
			}
			const created = await first.intent("new_session", {});
			if (created.type !== "accepted" || !created.conversation) throw new Error(JSON.stringify(created));
			expect(created.conversation).not.toBe(sessionId);
			await first.ended;
			expect(first.frames.at(-1)).toMatchObject({ type: "ended", reason: "moved", target: created.conversation });
			harness.faux.setResponses([fauxAssistantMessage("still here")]);
			expect(await second.intent("prompt", { message: "source" })).toMatchObject({ type: "accepted" });
			await expect.poll(() => JSON.stringify(second.frames)).toContain("still here");
			const next = await a.openConversation({ target: "last" });
			expect(next.handshake).toMatchObject({ success: true, sessionId: created.conversation });
			expect(await harness.control.request({ type: "status", sessionId })).toMatchObject({
				workers: [{ clients: { remote: 2 }, sessionClients: { sessionId, local: 0, remote: 1 } }],
			});
			await next.phone!.hello();
			await next.phone!.subscribe(created.conversation);
			const subdir = join(harness.workspacePath, "subdir");
			mkdirSync(subdir);
			const saved = await storedSession(store, subdir, "switch across directories");
			expect(await next.phone!.intent("switch_session", { sessionId: saved })).toMatchObject({
				type: "accepted",
				conversation: saved,
			});
			await next.phone!.ended;
			const moved = (previousSessionId: string, destination: string) => ({
				type: "session_changed",
				clientNodeId: a.nodeId,
				workspace: harness.workspaceName,
				timestamp: expect.any(Number),
				success: true,
				details: { reason: "conversation_moved", previousSessionId, sessionId: destination },
			});
			await expect
				.poll(() => harness.audit().filter((event) => event.type === "session_changed"))
				.toEqual([moved(sessionId, created.conversation), moved(created.conversation, saved)]);
			expect((await harness.status()).workers.flatMap((w) => w.sessionIds)).not.toContain(saved);
			expect(await harness.shutdown()).toBe(0);
			await harness.restart("clean");
			for (const [paired, id, text] of [
				[a, saved, "switch across directories"],
				[b, sessionId, "still here"],
			] as const) {
				await paired.refreshAddress();
				const resumed = await paired.openConversation({ target: "last" });
				expect(resumed.handshake).toMatchObject({ success: true, sessionId: id });
				await resumed.phone!.hello();
				await resumed.phone!.subscribe(id);
				expect(JSON.stringify(resumed.phone!.frames)).toContain(text);
			}
		}, 100_000);

		it("shares one new writer across five simultaneous phone opens and replaces it on fresh pairing", async ({
			onTestFinished,
		}) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const devices: PairedPhone[] = [];
			for (let i = 0; i < 5; i++) {
				const device = await pairPhone(harness);
				onTestFinished(() => device.close());
				devices.push(device);
			}
			const nodes = new Set(devices.map((device) => device.nodeId));
			expect(nodes.size).toBe(5);
			const sessionId = randomUUID();
			const target = { target: "new", sessionId };
			const start = harness.audit().length;
			const streams = await Promise.all(devices.map((device) => device.openConversation(target)));
			for (const [i, stream] of streams.entries()) {
				expect(stream.handshake).toMatchObject({ success: true, sessionId, clientNodeId: devices[i]!.nodeId });
				await stream.phone!.hello();
				await stream.phone!.subscribe(sessionId);
			}
			const audit = harness.audit().slice(start);
			const firstOffer = audit.findIndex((event) => event.type === "session_created");
			const connected = audit.slice(0, firstOffer).filter((event) => event.type === "client_connected");
			expect(new Set(connected.map((event) => event.clientNodeId))).toEqual(nodes);
			expect(audit.filter((event) => event.type === "session_created")).toHaveLength(1);
			expect(audit.filter((event) => event.type === "session_resumed")).toHaveLength(4);
			expect((await harness.status()).workers).toMatchObject([{ sessionIds: [sessionId], clients: { remote: 5 } }]);
			harness.faux.setResponses([fauxAssistantMessage("shared phone reply")]);
			expect(await streams[4]!.phone!.intent("prompt", { message: "from phone five" })).toMatchObject({
				type: "accepted",
			});
			await expect
				.poll(() => streams.every((stream) => JSON.stringify(stream.phone!.frames).includes("shared phone reply")))
				.toBe(true);
			const store = getDefaultSessionDir(harness.agentDir);
			const saved = await findSessionLocation(store, sessionId);
			expect(saved?.cwd).toBe(harness.workspacePath);
			// A new ticket presented on the conversation stream replaces the wider
			// phone policy instead of inheriting it or rejecting the new pairing.
			const fresh = await pairPhone(harness, { access: "chat", pairOnFirstConversation: true });
			onTestFinished(() => fresh.close());
			const replacement = await fresh.openConversation({ target: "session", sessionId });
			expect(replacement.handshake).toMatchObject({ success: true, sessionId, clientNodeId: fresh.nodeId });
			await replacement.phone!.hello();
			await replacement.phone!.subscribe(sessionId);
			await Promise.all(streams.map((stream) => stream.phone!.ended));
			expect(harness.audit()).toContainEqual({
				type: "session_resumed",
				clientNodeId: fresh.nodeId,
				workspace: harness.workspaceName,
				timestamp: expect.any(Number),
				success: true,
				details: { requestedSessionId: sessionId, sessionId },
			});
			expect((await findSessionLocation(store, sessionId))?.ref).toEqual(saved!.ref);
			expect((await harness.status()).workers.flatMap((w) => w.sessionIds)).toEqual([sessionId]);
		}, 120_000);

		it("creates a caller-named log only in its explicitly selected ID-only checkout", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({
				implementation: "rust",
				loopbackIroh: true,
				remote: { pullRequestDiscovery: false },
			});
			onTestFinished(() => harness.dispose());
			repository(harness.workspacePath);
			const { id: worktreeId, path } = await managedCheckout(harness);
			const sessionId = randomUUID();
			await bindId(harness, worktreeId, sessionId);
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const store = getDefaultSessionDir(harness.agentDir);
			for (const target of ["session", "new"]) {
				expect((await paired.openConversation({ target, sessionId })).handshake).toMatchObject({ success: false });
				expect(await findSessionLocation(store, sessionId)).toBeUndefined();
			}
			const target = { target: "new", sessionId, worktreeId, workingDirectory: "src" };
			const created = await paired.openConversation(target);
			expect(created.handshake).toMatchObject({ success: true, conversation: { ...target, selection: "created" } });
			await created.phone!.hello();
			await created.phone!.subscribe(sessionId);
			const saved = await findSessionLocation(store, sessionId);
			expect(saved?.cwd).toBe(join(path, "src"));
			const { statePath } = getDaemonPaths(harness.agentDir);
			const state = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
			expect(state.worktrees).toMatchObject([
				{ id: worktreeId, sessionIds: [sessionId], defaultSessionIds: [sessionId] },
			]);
			await created.close();
			const retry = await paired.openConversation(target);
			expect(retry.handshake).toMatchObject({ success: true, conversation: { ...target, selection: "resumed" } });
			await retry.phone!.hello();
			expect((await findSessionLocation(store, sessionId))?.ref).toEqual(saved!.ref);
		}, 90_000);

		it.for(["defaultSessionIds", "sessionIds only"])(
			"replaces a deleted last log inside the same managed checkout (%s)",
			{ timeout: 120_000 },
			async (binding, { onTestFinished }) => {
				const harness = await createDaemonHarness({
					implementation: "rust",
					loopbackIroh: true,
					restartable: true,
					remote: { pullRequestDiscovery: false },
				});
				onTestFinished(() => harness.dispose());
				repository(harness.workspacePath);
				const { id: worktreeId, path } = await managedCheckout(harness);
				const store = getDefaultSessionDir(harness.agentDir);
				const paired = await pairPhone(harness);
				onTestFinished(() => paired.close());
				const sessionId = randomUUID();
				const opened = await paired.openConversation({ target: "new", sessionId, worktreeId });
				expect(opened.handshake).toMatchObject({ success: true, sessionId });
				await opened.phone!.hello();
				await opened.close();
				expect(await harness.shutdown()).toBe(0);
				const saved = await findSessionLocation(store, sessionId);
				expect(saved?.cwd).toBe(path);
				expect(await SessionManager.delete(saved!.ref)).toBe(true);
				if (binding === "sessionIds only") {
					// An ID-only worktree_bind leaves the same cursor but no store qualification.
					const { statePath } = getDaemonPaths(harness.agentDir);
					const state = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
					expect(state.worktrees).toMatchObject([{ id: worktreeId, sessionIds: [sessionId] }]);
					delete state.worktrees[0]!.defaultSessionIds;
					writeFileSync(statePath, JSON.stringify(state));
				}
				await harness.restart("clean");
				await paired.refreshAddress();
				const last = await paired.openConversation({ target: "last" });
				expect(last.handshake).toMatchObject({
					success: true,
					conversation: { target: "last", worktreeId, selection: "created_missing_last" },
				});
				const replacement = last.handshake.sessionId;
				if (typeof replacement !== "string") throw new Error("Missing replacement ID");
				expect(replacement).not.toBe(sessionId);
				expect((await findSessionLocation(store, replacement))?.cwd).toBe(path);
				expect(await findSessionLocation(store, sessionId)).toBeUndefined();
				await last.phone!.hello();
				await last.phone!.subscribe(replacement);
				const caller = {
					clientNodeId: paired.nodeId,
					workspace: harness.workspaceName,
					timestamp: expect.any(Number),
				};
				expect(
					harness.audit().filter((event) => ["session_created", "session_missing_on_resume"].includes(event.type)),
				).toEqual([
					{
						...caller,
						type: "session_created",
						success: true,
						details: { reason: "new_client_connection", sessionId },
					},
					{
						...caller,
						type: "session_missing_on_resume",
						success: false,
						error: "session not found",
						details: { requestedSessionId: sessionId },
					},
					{
						...caller,
						type: "session_created",
						success: true,
						details: { reason: "missing_on_resume", sessionId: replacement },
					},
				]);
				expect(
					await harness.control.request({ type: "worktree_list", workspaceName: harness.workspaceName }),
				).toMatchObject({
					worktrees: [{ id: worktreeId, sessionIds: expect.arrayContaining([replacement]) }],
				});
			},
		);

		it("rejects a new target naming another workspace's stored or live log", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const path = join(harness.workspacePath, "other");
			mkdirSync(path);
			expect(await harness.control.request({ type: "workspace_register", name: "other", path })).toMatchObject({
				type: "ok",
			});
			const store = getDefaultSessionDir(harness.agentDir);
			const sessionId = await storedSession(store, path, "other workspace");
			const saved = await findSessionLocation(store, sessionId);
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const reject = async () => {
				const refused = await paired.openConversation({ target: "new", sessionId });
				expect(refused.handshake).toMatchObject({
					success: false,
					outcome: "invalid_conversation_target",
					sessionId,
				});
				expect((await findSessionLocation(store, sessionId))?.ref).toEqual(saved!.ref);
			};
			await reject();
			expect((await harness.status()).workers).toHaveLength(0);
			const owner = await paired.openConversation({ target: "session", sessionId }, { workspace: "other" });
			expect(owner.handshake).toMatchObject({ success: true, sessionId });
			await owner.phone!.hello();
			await reject();
			expect((await harness.status()).workers).toMatchObject([{ sessionIds: [sessionId], clients: { remote: 1 } }]);
		}, 60_000);

		it("requires the nested repository path on a new target resuming a checkout-root log", async ({
			onTestFinished,
		}) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			repository(join(harness.workspacePath, "app"));
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const trees = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
			await trees.hello();
			expect(
				await trees.intent("create_worktree", { worktreeName: "topic", workingDirectory: "app" }),
			).toMatchObject({ type: "accepted" });
			const target = { target: "new", sessionId: randomUUID(), worktreeId: "topic" };
			const first = await paired.openConversation(target);
			expect(first.handshake).toMatchObject({ success: true, sessionId: target.sessionId });
			await first.phone!.hello();
			const retry = await pairPhone(harness);
			onTestFinished(() => retry.close());
			expect((await retry.openConversation(target)).handshake).toMatchObject({
				success: false,
				outcome: "invalid_conversation_target",
			});
			const resumed = await retry.openConversation({ ...target, workingDirectory: "app" });
			expect(resumed.handshake).toMatchObject({
				success: true,
				sessionId: target.sessionId,
				conversation: { workingDirectory: "app", worktreeId: "topic" },
			});
			await resumed.phone!.hello();
		}, 90_000);

		it("scopes folder browsing and worktree management to the grant and workspace", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const { workspaceName, workspacePath } = harness;
			const app = join(workspacePath, "app");
			repository(app);
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const reader = await pairPhone(harness, { access: "chat" });
			onTestFinished(() => reader.close());
			const manage = async (purpose: string, device = paired) => {
				const stream = await device.openWorkspace("workspaceManagement", purpose);
				if (!stream.phone) throw new Error(JSON.stringify(stream.handshake));
				await stream.phone.hello();
				return stream.phone;
			};
			const folders = await manage("list_workspace_directories", reader);
			expect(await folders.query("workspace_directories", { path: "app" })).toMatchObject({
				data: { path: "app", directories: [{ name: "src", path: "app/src" }] },
			});
			for (const path of ["..", "app/.git", workspacePath]) {
				expect(await folders.query("workspace_directories", { path })).toMatchObject({ type: "query_error" });
			}
			const input = { workingDirectory: "app", worktreeName: "phone", branch: "topic" };
			const observe = await manage("manage_worktrees", reader);
			expect(await observe.intent("create_worktree", input)).toMatchObject({
				type: "rejected",
				reason: { code: "not_allowed" },
			});
			expect(await folders.intent("create_worktree", input)).toMatchObject({
				type: "rejected",
				reason: { code: "unavailable" },
			});
			const trees = await manage("manage_worktrees");
			const summary = { id: "phone", branch: "topic", repositoryPath: "app", sessionIds: [] };
			const created = await trees.intent("create_worktree", input);
			expect(created).toMatchObject({ type: "accepted", result: { worktree: summary } });
			expect(created).not.toHaveProperty("result.worktree.path");
			const listed = await observe.query("worktrees");
			expect(listed).toMatchObject({
				type: "result",
				data: { worktrees: [{ ...summary, available: true, dirty: false }] },
			});
			expect(JSON.stringify(listed)).not.toContain(harness.agentDir.split(/[/\\]/).at(-1));
			const registration = await manage("unregister_workspace");
			expect(await registration.intent("unregister_workspace", { workspaceName: "other" })).toMatchObject({
				type: "rejected",
				reason: { code: "invalid_input" },
			});
			expect(await registration.intent("unregister_workspace", { workspaceName })).toMatchObject({
				type: "rejected",
				reason: { message: "workspace_has_worktrees" },
			});
			expect(await trees.intent("remove_worktree", { worktreeId: "phone" })).toMatchObject({
				type: "accepted",
				result: { removed: true, worktreeId: "phone" },
			});
			expect(await registration.intent("unregister_workspace", { workspaceName })).toMatchObject({
				type: "accepted",
				result: { workspaceName, unregistered: true },
			});
			await Promise.all([registration.ended, trees.ended, folders.ended]);
			expect((await harness.status()).workspaces).toEqual([]);
		}, 60_000);

		it("invalidates host status on open discovery streams when theme sharing is enabled", async ({
			onTestFinished,
		}) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true, restartable: true });
			onTestFinished(() => harness.dispose());
			expect(await harness.shutdown()).toBe(0);
			const { statePath } = getDaemonPaths(harness.agentDir);
			const state = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
			state.settings.themeTokenPush = true;
			writeFileSync(statePath, JSON.stringify(state));
			await harness.restart("clean");
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const discovery = (await paired.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
			await discovery.hello();
			expect(await harness.status()).toMatchObject({
				remoteTransport: { state: "ready" },
				relayEnvironment: { inUse: "disabled" },
			});
			expect(await harness.control.request({ type: "theme_set", theme: "light" })).toMatchObject({ type: "ok" });
			await expect.poll(() => discovery.frames.at(-1)).toMatchObject({ type: "changed", catalog: "host" });
			expect(await discovery.query("sessions")).toMatchObject({ type: "result", data: { sessions: [] } });
		}, 45_000);

		it("forwards only authorized conversation services and drains a self-unregister", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({
				implementation: "rust",
				loopbackIroh: true,
				remote: { pullRequestDiscovery: false },
			});
			onTestFinished(() => harness.dispose());
			const { workspacePath, workspaceName } = harness;
			repository(workspacePath);
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const { sessionId } = await harness.createSession();
			const phone = (await paired.openConversation({ target: "session", sessionId })).phone!;
			await phone.hello();
			await phone.subscribe(sessionId);
			expect(await phone.query("host_status")).toMatchObject({ data: { keepAwake: { enabled: false } } });
			expect(await phone.intent("set_keep_awake", { enabled: false })).toMatchObject({
				type: "accepted",
				result: { state: "disabled" },
			});
			expect(await phone.intent("set_web_search_key", { apiKey: "test-only-search" })).toMatchObject({
				type: "accepted",
				result: { configured: true },
			});
			expect(await phone.query("web_search_status")).toMatchObject({ data: { webSearch: { configured: true } } });
			expect(await phone.intent("set_web_search_key", { apiKey: null })).toMatchObject({
				result: { configured: false },
			});
			const content = "sample log";
			expect(await phone.intent("upload_device_logs", { content, fileName: "phone.log" })).toMatchObject({
				type: "accepted",
				result: { path: ".volt/device-logs/phone.log", byteCount: content.length },
			});
			expect(readFileSync(join(workspacePath, ".volt", "device-logs", "phone.log"), "utf8")).toBe(content);
			expect(await phone.intent("upload_device_logs", { content, fileName: "../outside" })).toMatchObject({
				type: "rejected",
			});
			expect(await phone.intent("request_relay_access", {})).toMatchObject({
				type: "rejected",
				reason: { code: "unavailable" },
			});
			const push = {
				provider: "fcm",
				platform: "ios",
				pushTargetId: "test-id",
				pushTargetAuthToken: "test-only-notifications",
				enabled: false,
			};
			expect(await phone.intent("register_push_target", push)).toMatchObject({
				type: "accepted",
				result: { status: "registered", pushTargetId: "test-id" },
			});
			expect(JSON.stringify([phone.frames, await harness.status(), harness.audit()])).not.toMatch(
				/test-only-(search|notifications)/,
			);
			expect(await phone.intent("create_worktree", { worktreeName: "chat" })).toMatchObject({
				type: "accepted",
				result: { worktree: { id: "chat" } },
			});
			expect(await phone.query("worktrees")).toMatchObject({ data: { worktrees: [{ id: "chat" }] } });
			expect(await phone.intent("remove_worktree", { worktreeId: "chat" })).toMatchObject({ type: "rejected" });
			expect(
				await harness.control.request({ type: "worktree_remove", workspaceName, worktreeId: "chat" }),
			).toMatchObject({ type: "ok" });
			expect(await phone.intent("unregister_workspace", { workspaceName })).toMatchObject({
				type: "accepted",
				result: { unregistered: true },
			});
			await phone.ended;
			await expect.poll(async () => (await harness.status()).workers).toHaveLength(0);
		}, 90_000);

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
			repository(root);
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
			// A binding can badge a workspace log but cannot pull a nested workspace's log into the page.
			const { id: worktreeId } = await managedCheckout(harness);
			for (const sessionId of [first, second, other]) await bindId(harness, worktreeId, sessionId);
			const badged = await phone.query("sessions", { limit: 2 });
			expect(badged).toMatchObject({
				type: "result",
				data: {
					sessions: [
						{ sessionId: second, worktreeId },
						{ sessionId: first, worktreeId },
					],
					hasMore: false,
					nextCursor: null,
				},
			});
			expect(badged).not.toHaveProperty("data.sessions.0.workingDirectory");
			const mismatch = await paired.openConversation({ target: "new", sessionId: first, worktreeId });
			expect(mismatch.handshake).toMatchObject({ success: false, outcome: "invalid_conversation_target" });
			expect((await findSessionLocation(store, first))?.cwd).toBe(root);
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
				await harness.control.request({
					type: "worktree_remove",
					workspaceName: harness.workspaceName,
					worktreeId,
				}),
			).toMatchObject({ type: "ok" });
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

		for (const origin of ["local", "phone"]) {
			it(`drains only the forced checkout from ${origin} management`, async ({ onTestFinished }) => {
				const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
				onTestFinished(() => harness.dispose());
				repository(harness.workspacePath);
				const { path, id: worktreeId } = await managedCheckout(harness);
				const paired = await pairPhone(harness);
				onTestFinished(() => paired.close());
				const sessionId = randomUUID();
				const checkout = (await paired.openConversation({ target: "new", sessionId, worktreeId })).phone!;
				await checkout.hello();
				await checkout.subscribe(sessionId);
				const other = randomUUID();
				const sibling = (await paired.openConversation({ target: "new", sessionId: other })).phone!;
				await sibling.hello();
				await sibling.subscribe(other);
				const trees = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
				await trees.hello();
				expect(await trees.intent("remove_worktree", { worktreeId })).toMatchObject({
					type: "rejected",
					reason: { message: "worktree_busy" },
				});
				writeFileSync(join(path, "dirty"), "uncommitted");
				if (origin === "local") {
					expect(
						await harness.control.request({
							type: "worktree_remove",
							workspaceName: harness.workspaceName,
							worktreeId,
							force: true,
						}),
					).toMatchObject({ type: "ok" });
				} else {
					expect(await trees.intent("remove_worktree", { worktreeId, force: true })).toMatchObject({
						type: "accepted",
						result: { worktreeId, removed: true, closedStreamCount: 1, stoppedRuntimeCount: 1 },
					});
				}
				await checkout.ended;
				expect(existsSync(path)).toBe(false);
				expect((await harness.status()).workers.flatMap((worker) => worker.sessionIds)).toEqual([other]);
				expect(await sibling.query("worktrees")).toMatchObject({ data: { worktrees: [] } });
			}, 90_000);
		}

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
			// The control endpoint is ready before background retention finishes.
			await expect.poll(() => existsSync(path), { timeout: 15_000 }).toBe(false);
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
			const { path: previous, id } = await managedCheckout(harness);
			const store = getDefaultSessionDir(harness.agentDir);
			const stale = await storedSession(store, previous, "previous checkout");
			expect(await control.request({ type: "worktree_remove", workspaceName, worktreeId: id })).toMatchObject({
				type: "ok",
			});
			const { path } = await managedCheckout(harness, "replacement");
			expect(path).not.toBe(previous);
			const missing = await storedSession(store, path, "missing checkout");
			const other = join(workspacePath, "other");
			repository(other);
			expect(await control.request({ type: "workspace_register", name: "other", path: other })).toMatchObject({
				type: "ok",
			});
			const foreign = await managedCheckout(harness, "topic", "other");
			const hidden = await storedSession(store, foreign.path, "foreign checkout");
			const foreignBinding = await storedSession(store, workspacePath, "bound to another workspace");
			await bindId(harness, foreign.id, foreignBinding, "other");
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
			await bindId(harness, id, foreignBinding);
			expect(await listing.query("sessions")).toMatchObject({
				type: "result",
				data: { sessions: [{ sessionId: missing }], hasMore: false },
			});
			const fresh = randomUUID();
			for (const worktreeId of ["unknown", "../topic"]) {
				expect(
					(await paired.openConversation({ target: "new", sessionId: fresh, worktreeId })).handshake,
				).toMatchObject({ success: false, outcome: "invalid_conversation_target" });
			}
			const rejectBound = async (sessionId: string) => {
				for (const worktreeId of [id, undefined]) {
					const refused = await paired.openConversation({ target: "new", sessionId, worktreeId });
					expect(refused.handshake).toMatchObject({ success: false });
					expect(await findSessionLocation(store, sessionId)).toBeUndefined();
				}
			};
			const conflict = randomUUID();
			for (const name of ["other", workspaceName]) {
				await bindId(harness, id, conflict, name);
				await rejectBound(conflict);
			}
			await bindId(harness, id, fresh);
			renameSync(path, `${path}-away`);
			await reject(missing);
			await rejectBound(fresh);
			expect(await listing.query("sessions")).toMatchObject({ type: "result", data: { sessions: [] } });
			// A different Git repository at the same path is not the registered linked checkout.
			repository(path);
			await reject(missing);
			await rejectBound(fresh);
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

		it("reports an unavailable store as retryable without losing session identity", async ({ onTestFinished }) => {
			const harness = await createDaemonHarness({ implementation: "rust", loopbackIroh: true });
			onTestFinished(() => harness.dispose());
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const { sessionId } = await harness.createSession();
			const store = getDefaultSessionDir(harness.agentDir);
			const path = join(store, "sessions.sqlite");
			renameSync(path, `${path}.saved`);
			mkdirSync(path);
			const target = { target: "session", sessionId };
			const failed = await paired.openConversation(target);
			expect(failed.handshake).toMatchObject({
				success: false,
				outcome: "workspace_unavailable",
				retryAfterMs: 5000,
			});
			expect(failed.handshake).not.toHaveProperty("sessionId");
			expect(JSON.stringify(failed.handshake)).not.toContain("sessions.sqlite");
			expect((await harness.status()).workers).toHaveLength(0);
			renameSync(path, `${path}.blocked`);
			renameSync(`${path}.saved`, path);
			expect((await paired.openConversation(target)).handshake).toMatchObject({ success: true, sessionId });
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
