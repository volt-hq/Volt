import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDaemonConversation } from "../../../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import { createIrohRemotePresetAccess } from "../../../src/core/remote/iroh/access-grant.ts";
import type { IrohRemoteWorkspaceWorktree } from "../../../src/core/remote/iroh/state.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { listRemoteWorkspaceSessions } from "../../../src/daemon/remote-intents.ts";
import * as sessions from "../../../src/daemon/workspace-sessions.ts";
import { WorktreeLifecycle } from "../../../src/daemon/worktree-lifecycle.ts";
import { tryAcquireWorktreeLock } from "../../../src/daemon/worktree-lock.ts";
import { WorktreeManager } from "../../../src/daemon/worktree-manager.ts";
import { nativeIrohAvailable, pairPhone } from "../../utilities/daemon-phone.ts";
import { gitFixture } from "../../utilities/git-fixture.ts";
import { plainText } from "../../utilities/live-recorder.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";
import { confirmation } from "../delegated-subagents.ts";

const native = nativeIrohAvailable || process.env.VOLT_TEST_REQUIRE_NATIVE_IROH === "1";
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

const repository = gitFixture((cwd) => {
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: "pipe" });
	mkdirSync(join(cwd, "src"), { recursive: true });
	writeFileSync(join(cwd, "src", "tracked"), "base\n");
	git("init", "--initial-branch=main");
	git("config", "--local", "core.autocrlf", "false");
	git("add", "src");
	git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--no-gpg-sign", "-m", "base");
});

async function pair(h: DaemonHarness) {
	const paired = await pairPhone(h);
	cleanups.push(() => paired.close());
	return paired;
}

async function attach(paired: Awaited<ReturnType<typeof pair>>, sessionId: string) {
	const stream = await paired.openConversation({ target: "session", sessionId });
	expect(stream.handshake).toMatchObject({ success: true, sessionId });
	await stream.phone!.hello();
	await stream.phone!.subscribe(sessionId);
	return stream.phone!;
}

async function fixture(workerExtensions: string[] = []) {
	const h = await createDaemonHarness({
		extensions: [createIrohDaemonService({ relayMode: "disabled" })],
		workerExtensions,
	});
	cleanups.push(() => h.dispose());
	const { agentDir, workspaceName, workspacePath, workers, services } = h;
	vi.stubEnv("VOLT_CODING_AGENT_DIR", agentDir);
	repository(workspacePath);
	const workspace = { name: workspaceName, path: workspacePath };
	const { workspaceSessions, stateManager } = services;
	const stores = {
		default: workspaceSessions.sessionDir,
		custom: join(agentDir, "custom"),
		other: join(agentDir, "other"),
	};
	const manager = new WorktreeManager({
		agentDir,
		stateManager,
		auditLogger: services.auditLogger,
		reserveSessionsForRemoval: () => () => {},
	});
	const create = async (id: string, workingDirectory?: string) => {
		const result = await manager.create(workspace, { id, workingDirectory });
		if (!result.ok) throw new Error(result.error);
		return result.worktree;
	};
	let clientId = 0;
	const open = async (cwd: string, sessionId: string, sessionDir = stores.default) => {
		const tui = await h.connect("tui");
		const terminal = {
			spawn: { cwd, env: {}, config: {}, persist: true, session: {} },
			clientKey: `terminal-${++clientId}`,
		};
		const { opened, transport } = await openDaemonConversation(tui, {
			target: { kind: "new", sessionId, sessionDir },
			...terminal,
		});
		const client = new ProtocolClient({ followMoves: "reconnect" });
		cleanups.push(() => client.stop());
		await client.connect(transport);
		expect(opened.sessionId).toBe(sessionId);
		expect((await client.query("conversation_info")).cwd).toBe(cwd);
		const host = workers.host(workspaceName, sessionId)!;
		const ref = workers.sessionRefOf(host.workerId, sessionId);
		expect(ref).toMatchObject({ sessionId, sessionDirectory: sessionDir });
		const release = async () => {
			await client.stop();
			await workers.closeConversation(workspaceName, sessionId, "authority");
			expect(workers.hosts(workspaceName, sessionId)).toBe(false);
		};
		const reconnect = async (id: string, directory: string) => {
			await vi.waitFor(() => expect(client.moving).toBe(id));
			const moved = await openDaemonConversation(tui, {
				...terminal,
				target: { kind: "session", sessionId: id, sessionDir: directory },
			});
			await client.connect(moved.transport);
		};
		return { client, host, ref, release, reconnect };
	};
	const store = async (cwd: string, id: string, directory = stores.default, binding?: IrohRemoteWorkspaceWorktree) => {
		const log = await SessionManager.create(cwd, directory, { id });
		try {
			await log.logWriter.appendMessage({ role: "user", content: `visible ${id}`, timestamp: Date.now() });
			const ref = log.getSessionRef()!;
			if (binding) await stateManager.bindWorktreeSession(workspaceName, binding.id, ref, stores.default);
			return ref;
		} finally {
			await log.closePersistence();
		}
	};
	const remove = (worktreeId: string, force = false) =>
		h.control.request({ type: "worktree_remove", workspaceName, worktreeId, force });
	const records = () => stateManager.listWorktrees(workspaceName);
	const forced = async () => {
		await services.auditLogger.flush();
		return h.audit().filter((event) => event.type === "worker_close" && event.details?.force === true);
	};
	return { h, workspace, stores, manager, create, open, store, remove, records, forced };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** Watch the actual host and the daemon's close requests, not just whether a terminal reconnects. */
async function survival(f: Fixture, sessionId: string, cwd: string, live: Awaited<ReturnType<Fixture["open"]>>) {
	const { workers, workspaceName, faux } = f.h;
	const released = vi.fn();
	const stop = workers.onHostsChanged((workspace, id, hosted) => {
		if (workspace === workspaceName && id === sessionId && !hosted) released();
	});
	const before = await f.forced();
	return async () => {
		expect(await f.forced()).toEqual(before);
		expect(released).not.toHaveBeenCalled();
		expect(workers.host(workspaceName, sessionId)).toEqual(live.host);
		expect(workers.sessionRefOf(live.host.workerId, sessionId)).toEqual(live.ref);
		expect((await live.client.query("conversation_info")).cwd).toBe(cwd);
		faux.setResponses([fauxAssistantMessage("still here")]);
		await live.client.promptAndWait("continue");
		expect(
			live.client.state.entries.some((entry) => entry.type === "message" && entry.view?.text === "still here"),
		).toBe(true);
		stop();
	};
}

/** A command that could not move its client reports the failure on the source instead of ending its subscription. */
function moveOutcome(client: ProtocolClient): Promise<string> {
	const outcome = Promise.withResolvers<string>();
	const stop = client.onFrame((frame) => {
		if (frame.type === "ended") outcome.resolve(frame.reason);
		if (frame.type !== "live") return;
		for (const item of frame.items) {
			if (item.type === "notice" && item.level === "error") outcome.resolve(plainText(item.message));
		}
	});
	return outcome.promise.finally(stop);
}

const cases = (
	[
		["default", "custom"],
		["custom", "default"],
		["custom", "other"],
	] as const
).flatMap(([from, to]) =>
	["parent", "a"].flatMap((outside) => ["", "src"].map((subdir) => ({ from, to, outside, subdir }))),
);

describe("#2069 checkout removal uses the hosted log, not its ID", () => {
	it.each(cases)(
		"preserves $from → $to in $outside ($subdir)",
		async ({ from, to, outside, subdir }) => {
			const f = await fixture();
			const cwd = join(outside === "parent" ? f.workspace.path : (await f.create("a")).path, subdir);
			for (const force of [false, true]) {
				const b = await f.create(force ? "forced" : "clean");
				const id = `shared-${b.id}`;
				const original = await f.open(join(b.path, subdir), id, f.stores[from]);
				await original.release();
				const live = await f.open(cwd, id, f.stores[to]);
				const check = await survival(f, id, cwd, live);
				const recorded = () => f.manager.findWorktree(f.workspace.name, b.id);
				const before = await recorded();
				expect(before?.sessionIds).toContain(id);
				const tracked = join(b.path, "src", "tracked");
				writeFileSync(tracked, "dirty\n");
				expect(await f.remove(b.id)).toMatchObject({ type: "error", code: "worktree_dirty" });
				expect(await recorded()).toEqual(before);
				expect(readFileSync(tracked, "utf8")).toBe("dirty\n");
				if (force) {
					const started = Promise.withResolvers<void>();
					const reply = Promise.withResolvers<void>();
					f.h.faux.setResponses([
						async () => {
							started.resolve();
							await reply.promise;
							return fauxAssistantMessage("not interrupted");
						},
					]);
					const turn = live.client.promptAndWait("keep working");
					try {
						await started.promise;
						expect(await f.remove(b.id, true)).toMatchObject({ type: "ok" });
					} finally {
						reply.resolve();
						await turn;
					}
					expect(
						live.client.state.entries.some(
							(entry) => entry.type === "message" && entry.view?.text === "not interrupted",
						),
					).toBe(true);
				} else {
					writeFileSync(tracked, "base\n");
					expect(await f.remove(b.id)).toMatchObject({ type: "ok" });
				}
				expect(existsSync(b.path)).toBe(false);
				expect(await recorded()).toBeUndefined();
				await check();
				await live.release();
			}
		},
		60_000,
	);

	it.each(["default", "custom"] as const)(
		"protects and then stops only a genuine %s holder",
		async (store) => {
			const f = await fixture();
			const b = await f.create("topic");
			const original = await f.open(b.path, "namesake", f.stores.other);
			await original.release();
			const outside = await f.open(f.workspace.path, "namesake");
			const lock = tryAcquireWorktreeLock(f.h.agentDir, b.path, true)!;
			try {
				expect(await f.remove(b.id)).toMatchObject({
					code: "worktree_busy",
					message: expect.stringContaining("cannot name"),
				});
			} finally {
				lock.close();
			}
			const holder = await f.open(join(b.path, "src"), "holder", f.stores[store]);
			await holder.client.intent("set_session_name", { sessionId: "holder", name: "Private title" });
			const busy = await f.remove(b.id);
			expect(busy).toMatchObject({
				code: "worktree_busy",
				message: expect.stringContaining(store === "custom" ? "another session directory" : "Private title"),
			});
			expect(JSON.stringify(busy)).not.toContain("namesake");
			if (store === "custom") expect(JSON.stringify(busy)).not.toContain("Private title");
			expect(existsSync(b.path)).toBe(true);
			const before = await f.forced();
			expect(await f.remove(b.id, true)).toMatchObject({ type: "ok" });
			expect((await f.forced()).slice(before.length)).toMatchObject([
				{ details: { sessionId: "holder", workerId: holder.host.workerId } },
			]);
			expect(f.h.workers.hosts(f.workspace.name, "holder")).toBe(false);
			expect((await outside.client.query("conversation_info")).cwd).toBe(f.workspace.path);
			expect(existsSync(b.path)).toBe(false);
		},
		60_000,
	);

	it.each(["missing", "failed", "generation"])(
		"protects a holder with a %s exact lookup without forcing its group closed",
		async (failure) => {
			const f = await fixture();
			const b = await f.create("topic");
			const id = "uncertain";
			await f.store(f.workspace.path, id);
			const live = await f.open(b.path, id, f.stores.custom);
			const check = await survival(f, id, b.path, live);
			const read = sessions.findStoredSessionLocation;
			const lookup = vi
				.spyOn(sessions, "findStoredSessionLocation")
				.mockImplementation(async (directory, sessionId) => {
					if (directory !== f.stores.custom || sessionId !== id) return read(directory, sessionId);
					if (failure === "failed") throw new Error(directory);
					if (failure === "missing") return undefined;
					const location = (await read(directory, sessionId))!;
					return { ...location, ref: { ...location.ref, sessionGeneration: "different" } };
				});
			for (const force of [false, true]) {
				expect(await f.remove(b.id, force)).toMatchObject({
					code: "worktree_busy",
					message: expect.stringContaining("cannot name"),
				});
			}
			lookup.mockRestore();
			expect(existsSync(b.path)).toBe(true);
			await check();
		},
		60_000,
	);

	it("explains a moved-in checkout lock without using the creator or observation to force a close", async () => {
		const f = await fixture();
		const id = "creator";
		const live = await f.open(f.workspace.path, id);
		f.h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "tool" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("entered"),
		]);
		await live.client.promptAndWait("enter the checkout");
		const [created] = await f.records();
		expect(created.createdBySessionRef).toEqual(live.ref);
		await f.h.services.stateManager.bindWorktreeSession(f.workspace.name, created.id, id);
		await expect
			.poll(() => f.h.services.changes.getCheckoutContext(f.workspace.name, f.h.generation(), id)?.worktree.id)
			.toBe(created.id);
		for (const force of [false, true]) {
			expect(await f.remove(created.id, force)).toMatchObject({
				code: "worktree_busy",
				message: expect.stringContaining("enter the checkout"),
			});
		}
		expect(await f.forced()).toEqual([]);
		expect(f.h.workers.host(f.workspace.name, id)).toEqual(live.host);
		expect(existsSync(created.path)).toBe(true);
	}, 60_000);

	it.each([false, true])(
		"does not close a replacement host during qualification (shared worker: %s)",
		async (shared) => {
			const f = await fixture();
			const b = await f.create("topic");
			if (shared) await f.open(f.workspace.path, "keeper");
			const original = await f.open(b.path, "shared");
			const gate = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const read = sessions.findStoredSessionLocation;
			vi.spyOn(sessions, "findStoredSessionLocation").mockImplementation(async (directory, id) => {
				const result = await read(directory, id);
				if (id === "shared" && directory === f.stores.default) {
					held.resolve();
					await gate.promise;
				}
				return result;
			});
			const removal = f.remove(b.id, true);
			let check: () => Promise<void>;
			try {
				await Promise.race([
					held.promise,
					removal.then(() => {
						throw new Error("Removed before qualification");
					}),
				]);
				await original.release();
				const next = await f.open(f.workspace.path, "shared", f.stores.other);
				expect(next.host.workerId === original.host.workerId).toBe(shared);
				check = await survival(f, "shared", f.workspace.path, next);
			} finally {
				gate.resolve();
			}
			expect(await removal).toMatchObject({ type: "ok" });
			expect(existsSync(b.path)).toBe(false);
			await check();
		},
		60_000,
	);

	it.each(["new holder", "replacement checkout"])(
		"rechecks a %s at the locked reservation",
		async (change) => {
			const f = await fixture();
			const b = await f.create("topic");
			const held = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const remove = WorktreeManager.prototype.remove;
			vi.spyOn(WorktreeManager.prototype, "remove").mockImplementationOnce(async function (
				this: WorktreeManager,
				...args
			) {
				held.resolve();
				await gate.promise;
				return remove.call(this, ...args);
			});
			const removal = f.remove(b.id, true);
			let current = b;
			try {
				await held.promise;
				if (change === "new holder") {
					await f.store(b.path, "late", f.stores.custom);
					await f.open(b.path, "late", f.stores.custom);
					expect((await f.records())[0].sessionIds).toEqual([]);
				} else {
					expect(await f.manager.remove(f.workspace, b.id)).toEqual({ ok: true });
					const created = await f.manager.create(f.workspace, { id: b.id, branch: "replacement" });
					if (!created.ok) throw new Error(created.error);
					current = created.worktree;
					expect(current.path).not.toBe(b.path);
				}
			} finally {
				gate.resolve();
			}
			expect(await removal).toMatchObject({
				code: change === "new holder" ? "worktree_busy" : "worktree_not_found",
			});
			expect(await f.records()).toEqual([current]);
			expect(existsSync(current.path)).toBe(true);
			expect(await f.forced()).toEqual([]);
		},
		60_000,
	);

	it("protects an unbound checkout until the daemon confirms or refuses the switch target", async () => {
		const f = await fixture([fileURLToPath(new URL("../../fixtures/switch-command-extension.ts", import.meta.url))]);
		const { agentDir, workers, workspaceName, services } = f.h;
		// An adopted checkout outside the managed root has no independent checkout lock during this switch.
		const path = join(agentDir, "external");
		execFileSync("git", ["-c", "core.hooksPath=/dev/null", "worktree", "add", "-b", "b", path], {
			cwd: f.workspace.path,
			stdio: "pipe",
		});
		const adopted = await f.manager.adopt(f.workspace, { id: "b", path });
		if (!adopted.ok) throw new Error(adopted.error);
		const b = adopted.worktree;
		const id = "switch-target";
		await f.store(f.workspace.path, id);
		const target = await f.store(b.path, id, f.stores.custom);
		const source = await f.open(f.workspace.path, "source");
		const check = await survival(f, "source", f.workspace.path, source);
		const held = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const find = services.workspaceSessions.find.bind(services.workspaceSessions);
		vi.spyOn(services.workspaceSessions, "find").mockImplementation(async (workspace, sessionId, directory) => {
			if (sessionId !== id || directory !== target.sessionDirectory) return find(workspace, sessionId, directory);
			held.resolve();
			await gate.promise;
			return undefined;
		});
		const outcome = moveOutcome(source.client);
		const command = source.client.prompt(`/switch-to ${JSON.stringify(target)}`);
		try {
			expect(await Promise.race([held.promise, outcome])).toBeUndefined();
			expect(b.sessionIds).toEqual([]);
			expect(await f.records()).toEqual([b]);
			const probe = tryAcquireWorktreeLock(agentDir, b.path, false);
			expect(probe).toBeDefined();
			probe!.close();
			expect(workers.host(workspaceName, id)).toMatchObject({ kind: "moved", workerId: source.host.workerId });
			expect(workers.sessionRefOf(source.host.workerId, id)).toBeUndefined();
			expect(workers.openedSessions(workspaceName).map((session) => session.sessionId)).toEqual(["source"]);
			for (const force of [false, true]) {
				const busy = await f.remove(b.id, force);
				expect(busy).toMatchObject({
					code: "worktree_busy",
					message: expect.stringContaining("a Volt session the daemon cannot name may be using the worktree"),
				});
				expect(JSON.stringify(busy)).not.toContain(id);
				expect(source.client.moving).toBeUndefined();
				expect(workers.host(workspaceName, "source")).toEqual(source.host);
				expect(await f.forced()).toEqual([]);
				expect(await f.records()).toEqual([b]);
				expect(readFileSync(join(b.path, "src", "tracked"), "utf8")).toBe("base\n");
			}
		} finally {
			gate.resolve();
			await command;
		}
		expect(await outcome).toContain("cannot confirm the move target log");
		expect(workers.hosts(workspaceName, id)).toBe(false);
		expect(source.client.moving).toBeUndefined();
		await check();
		expect(await f.remove(b.id)).toMatchObject({ type: "ok" });
		expect(await f.records()).toEqual([]);
		expect(existsSync(b.path)).toBe(false);
	}, 60_000);

	it("releases a locally created handoff target when the daemon refuses readiness", async () => {
		const f = await fixture([fileURLToPath(new URL("../../fixtures/handoff-command-extension.ts", import.meta.url))]);
		const { workers, workspaceName } = f.h;
		const source = await f.open(f.workspace.path, "source");
		const check = await survival(f, "source", f.workspace.path, source);
		const handle = workers.handleWorkerRequest.bind(workers);
		let refused: string | undefined;
		vi.spyOn(workers, "handleWorkerRequest").mockImplementation(async (connection, request) => {
			if (request.type === "worker_ready" && workers.host(workspaceName, request.sessionId)?.kind === "moved") {
				refused = request.sessionId;
				return { type: "error", id: request.id, code: "invalid_sessions", message: "handoff refused" };
			}
			return handle(connection, request);
		});
		const outcome = moveOutcome(source.client);
		await source.client.prompt("/handoff");
		expect(await outcome).toContain("handoff refused");
		expect(refused).toBeDefined();
		expect(workers.hosts(workspaceName, refused!)).toBe(false);
		expect(workers.openedSessions(workspaceName).map((session) => session.sessionId)).toEqual(["source"]);
		expect(source.client.moving).toBeUndefined();
		await check();
	}, 60_000);

	it("uses the log ctx.switchSession opened, not its namesake in the parent's store", async () => {
		const f = await fixture([fileURLToPath(new URL("../../fixtures/switch-command-extension.ts", import.meta.url))]);
		const b = await f.create("topic");
		const id = "switch-target";
		await f.store(b.path, id, f.stores.default, b);
		const target = await f.store(f.workspace.path, id, f.stores.custom);
		const parent = await f.open(b.path, "parent");
		await parent.client.intent("set_session_name", { sessionId: "parent", name: "parent in B" });
		await parent.client.prompt(`/switch-to ${JSON.stringify(target)}`);
		await parent.reconnect(id, target.sessionDirectory);
		const { workers, workspaceName } = f.h;
		expect(workers.host(workspaceName, id)?.kind).toBe("moved");
		expect((await parent.client.query("conversation_info")).cwd).toBe(f.workspace.path);
		await vi.waitFor(() =>
			expect(workers.openedSessions(workspaceName)).toContainEqual({
				sessionId: id,
				sessionRef: target,
				worktree: undefined,
			}),
		);
		const busy = await f.remove(b.id);
		expect(busy).toMatchObject({ code: "worktree_busy", message: expect.stringContaining("parent") });
		expect(JSON.stringify(busy)).not.toContain(id);
		expect(workers.sessionRefOf(parent.host.workerId, id)).toEqual(target);
		expect(await f.remove(b.id, true)).toMatchObject({ code: "worktree_busy" });
		expect(await f.forced()).toEqual([]);
		expect(workers.host(workspaceName, "parent")).toEqual(parent.host);
		expect((await parent.client.query("conversation_info")).cwd).toBe(f.workspace.path);
		expect(existsSync(b.path)).toBe(true);
	}, 60_000);

	it("protects a rename in the switched conversation's store until the editor releases its claim", async () => {
		const f = await fixture([fileURLToPath(new URL("../../fixtures/switch-command-extension.ts", import.meta.url))]);
		const { workers, workspaceName, services } = f.h;
		const b = await f.create("topic");
		await f.store(f.workspace.path, "editor");
		const editor = await f.store(f.workspace.path, "editor", f.stores.custom);
		await f.store(f.workspace.path, "edited");
		const edited = await f.store(b.path, "edited", f.stores.custom, b);
		const source = await f.open(f.workspace.path, "source");
		await source.client.prompt(`/switch-to ${JSON.stringify(editor)}`);
		await source.reconnect(editor.sessionId, editor.sessionDirectory);
		const check = await survival(f, editor.sessionId, f.workspace.path, {
			...source,
			host: workers.host(workspaceName, editor.sessionId)!,
			ref: editor,
		});
		const held = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const handle = workers.handleWorkerRequest.bind(workers);
		vi.spyOn(workers, "handleWorkerRequest").mockImplementation(async (connection, request) => {
			if (request.type === "worker_released" && request.sessionId === edited.sessionId) {
				held.resolve();
				await gate.promise;
			}
			return handle(connection, request);
		});
		const rename = source.client.intent("set_session_name", { sessionId: edited.sessionId, name: "renamed" });
		try {
			expect(await Promise.race([held.promise, rename])).toBeUndefined();
			expect(workers.host(workspaceName, edited.sessionId)?.kind).toBe("sibling");
			expect(workers.sessionRefOf(source.host.workerId, edited.sessionId)).toEqual(edited);
			for (const force of [false, true]) {
				expect(await f.remove(b.id, force)).toMatchObject({ code: "worktree_busy" });
				expect(existsSync(b.path)).toBe(true);
			}
		} finally {
			gate.resolve();
			await rename;
		}
		expect(workers.hosts(workspaceName, edited.sessionId)).toBe(false);
		expect(await services.workspaceSessions.find(workspaceName, edited.sessionId, f.stores.custom)).toMatchObject({
			ref: edited,
			name: "renamed",
		});
		expect((await services.workspaceSessions.locate(edited.sessionId))?.name).toBeUndefined();
		expect(await f.remove(b.id)).toMatchObject({ type: "ok" });
		expect(existsSync(b.path)).toBe(false);
		await check();
	}, 60_000);

	it.each([true, false])(
		"forces a subagent's group closed only when every member is in B (parent outside: %s)",
		async (outside) => {
			const f = await fixture();
			const b = await f.create("b");
			const home = outside ? await f.create("a") : b;
			const parent = await f.open(home.path, "parent");
			const { faux, workers, workspaceName } = f.h;
			if (outside) {
				faux.setResponses([
					fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: b.path }), {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("entered"),
				]);
				await parent.client.promptAndWait("enter B");
			}
			const input = { agent: "researcher", task: "survey B" };
			faux.setResponses([
				fauxAssistantMessage(fauxToolCall("subagent", input), { stopReason: "toolUse" }),
				(context) =>
					fauxAssistantMessage(fauxToolCall("subagent", { ...input, confirm: confirmation(context) }), {
						stopReason: "toolUse",
					}),
				fauxAssistantMessage("surveyed"),
				fauxAssistantMessage("done"),
			]);
			await parent.client.promptAndWait("run a researcher");
			const child = [...parent.client.state.work.values()].find((work) => work.kind === "subagent")!.child!
				.conversation;
			expect(workers.host(workspaceName, child)?.kind).toBe("child");
			expect((await f.h.services.workspaceSessions.locate(child))?.cwdKey).toBe(b.path);
			if (outside) {
				faux.setResponses([
					fauxAssistantMessage(fauxToolCall("worktree", { action: "exit", keep: true }), {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("back in A"),
				]);
				await parent.client.promptAndWait("leave B");
			}
			const paired = native ? await pair(f.h) : undefined;
			const phones = paired ? [await attach(paired, "parent"), await attach(paired, child)] : [];
			expect(await f.remove(b.id)).toMatchObject({
				code: "worktree_busy",
				message: expect.stringContaining("a subagent of"),
			});
			if (outside) {
				const check = await survival(f, "parent", home.path, parent);
				expect(await f.remove(b.id, true)).toMatchObject({ code: "worktree_busy" });
				expect(existsSync(b.path)).toBe(true);
				expect(workers.host(workspaceName, child)?.kind).toBe("child");
				for (const phone of phones) expect(await phone.query("sessions")).toMatchObject({ type: "result" });
				await check();
			} else {
				if (paired) {
					const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
					await management.hello();
					expect(await management.intent("remove_worktree", { worktreeId: b.id, force: true })).toMatchObject({
						type: "accepted",
						result: { stoppedRuntimeCount: 1, closedStreamCount: 2 },
					});
					await Promise.all(phones.map((phone) => phone.ended));
				} else {
					expect(await f.remove(b.id, true)).toMatchObject({ type: "ok" });
				}
				expect(await f.forced()).toMatchObject([{ details: { sessionId: "parent" } }]);
				expect(workers.openedSessions(workspaceName)).toEqual([]);
				expect(existsSync(b.path)).toBe(false);
			}
		},
		60_000,
	);

	it.runIf(native)(
		"counts the genuine runtime and its phone stream, not an attached namesake",
		async () => {
			const f = await fixture();
			const b = await f.create("topic");
			await (await f.open(b.path, "shared", f.stores.custom)).release();
			const live = await f.open(f.workspace.path, "shared");
			const paired = await pair(f.h);
			const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
			await management.hello();
			const phone = await attach(paired, "shared");
			const check = await survival(f, "shared", f.workspace.path, live);
			const remove = (worktreeId: string) => management.intent("remove_worktree", { worktreeId, force: true });
			expect(await remove(b.id)).toMatchObject({
				type: "accepted",
				result: { stoppedRuntimeCount: 0, closedStreamCount: 0 },
			});
			expect(existsSync(b.path)).toBe(false);
			expect(await phone.query("sessions")).toMatchObject({ type: "result" });
			await check();
			const other = await f.create("held");
			await f.open(other.path, "actual");
			const actual = await attach(paired, "actual");
			expect(await remove(other.id)).toMatchObject({
				type: "accepted",
				result: { stoppedRuntimeCount: 1, closedStreamCount: 1 },
			});
			await actual.ended;
			expect(f.h.workers.hosts(f.workspace.name, "actual")).toBe(false);
			expect(existsSync(other.path)).toBe(false);
			expect(await phone.query("sessions")).toMatchObject({ type: "result" });
		},
		60_000,
	);
});

/** A real archive with a custom log, plus a live checkout that may have a namesake. */
async function archived(order: "a-first" | "b-first" | "single") {
	const f = await fixture();
	const { manager, workspace, stores, h } = f;
	// Archiving writes B at the end of the record list. Create A on either side of that write.
	const first = order === "a-first" ? await f.create("a") : undefined;
	const b = await f.create("b");
	const id = "shared";
	await f.store(b.path, id, stores.custom, b);
	expect(await manager.archiveDisposable(workspace.name, b.id)).toEqual({ removed: true });
	const a = first ?? (await f.create("a"));
	if (order !== "single") await f.store(a.path, id, stores.other, a);
	expect(await h.services.workspaceSessions.locate(id)).toBeUndefined();
	const before = await f.records();
	expect(before.map((record) => record.id)).toEqual(first ? [a.id, b.id] : [b.id, a.id]);
	expect(before.find((record) => record.id === b.id)?.checkoutArchive).toBeDefined();
	expect(existsSync(b.path)).toBe(false);
	const restore = vi.spyOn(WorktreeLifecycle.prototype, "restore");
	const reclaim = vi.spyOn(WorktreeLifecycle.prototype, "archive");
	const admission = vi.spyOn(h.workers, "open");
	const unchanged = async () => {
		expect(admission).not.toHaveBeenCalled();
		expect(restore).not.toHaveBeenCalled();
		expect(reclaim).not.toHaveBeenCalled();
		expect(await f.records()).toEqual(before);
		expect(existsSync(b.path)).toBe(false);
		expect(readFileSync(join(a.path, "src", "tracked"), "utf8")).toBe("base\n");
		expect(await h.services.workspaceSessions.locate(id)).toBeUndefined();
	};
	return { ...f, a, b, id, unchanged };
}

const orders = ["a-first", "b-first", "single"] as const;

describe("#2069 explicit phone creation", () => {
	it.each(orders)(
		"checks every binding before restoring a confirmed miss (%s)",
		async (order) => {
			const f = await archived(order);
			for (const requested of [undefined, f.a.id, ...(order === "single" ? [] : [f.b.id])]) {
				expect(await f.manager.resolveNewSessionWorktree(f.workspace.name, f.id, requested)).toBe("conflict");
				await f.unchanged();
			}
			if (order === "single") {
				expect(await f.manager.resolveNewSessionWorktree(f.workspace.name, f.id, f.b.id)).toMatchObject({
					path: f.b.path,
				});
				expect(existsSync(f.b.path)).toBe(true);
			}
		},
		60_000,
	);

	it.runIf(native).each(orders)(
		"rejects conflicting targets before admission or restoration (%s)",
		async (order) => {
			const f = await archived(order);
			const paired = await pair(f.h);
			for (const worktreeId of [undefined, f.a.id, ...(order === "single" ? [] : [f.b.id])]) {
				const { handshake } = await paired.openConversation({ target: "new", sessionId: f.id, worktreeId });
				expect(handshake).toMatchObject({ success: false, outcome: "invalid_conversation_target" });
				expect(JSON.stringify(handshake)).not.toContain(JSON.stringify(f.h.agentDir).slice(1, -1));
				await f.unchanged();
			}
		},
		60_000,
	);

	it.runIf(native)(
		"keeps failed and ineligible lookups out of binding recovery and keeps errors private",
		async () => {
			const f = await archived("single");
			const paired = await pair(f.h);
			const lookup = vi.spyOn(WorktreeManager.prototype, "resolveNewSessionWorktree");
			vi.spyOn(f.h.services.workspaceSessions, "locate").mockRejectedValueOnce(new Error(f.h.agentDir));
			const target = { target: "new", sessionId: f.id };
			const failure = await paired.openConversation(target);
			expect(failure.handshake).toMatchObject({ success: false, outcome: "session_unavailable" });
			expect(JSON.stringify(failure.handshake)).not.toContain(JSON.stringify(f.h.agentDir).slice(1, -1));
			await f.unchanged();
			const outside = join(f.h.agentDir, "not-registered");
			mkdirSync(outside);
			await f.store(outside, f.id);
			const ineligible = await paired.openConversation(target);
			expect(ineligible.handshake).toMatchObject({ success: false, outcome: "invalid_conversation_target" });
			expect(lookup).not.toHaveBeenCalled();
			expect(existsSync(f.b.path)).toBe(false);
		},
		60_000,
	);

	it.runIf(native)(
		"resumes the default log despite conflicting bindings, creates and retries, then recovers a deleted last log",
		async () => {
			const f = await archived("b-first");
			const { h, a, b, id, stores, workspace } = f;
			const cwd = join(a.path, "src");
			const ref = await f.store(cwd, id, stores.default, a);
			const archive = await f.manager.findWorktree(workspace.name, b.id);
			const paired = await pair(h);
			const open = async (target: Record<string, unknown>, selection: string, expectedCwd: string) => {
				const stream = await paired.openConversation(target);
				expect(stream.handshake).toMatchObject({ success: true, conversation: { selection, worktreeId: a.id } });
				const sessionId = String(stream.handshake.sessionId);
				expect(h.workers.workingDirectoryOf(sessionId)).toBe(expectedCwd);
				const current = await h.services.workspaceSessions.locate(sessionId);
				expect(current?.cwdKey).toBe(expectedCwd);
				await stream.close();
				await h.workers.closeConversation(workspace.name, sessionId, "authority");
				return current!.ref;
			};
			expect(await open({ target: "session", sessionId: id }, "resumed", cwd)).toEqual(ref);
			expect(
				await open({ target: "new", sessionId: id, worktreeId: a.id, workingDirectory: "src" }, "resumed", cwd),
			).toEqual(ref);
			const fresh = { target: "new", sessionId: "fresh", worktreeId: a.id };
			const created = await open(fresh, "created", a.path);
			expect(await open(fresh, "resumed", a.path)).toEqual(created);
			expect(await SessionManager.delete(created)).toBe(true);
			const replacement = await open({ target: "last" }, "created_missing_last", a.path);
			expect(replacement.sessionId).not.toBe(created.sessionId);
			expect((await f.manager.findWorktree(workspace.name, a.id))?.sessionIds).toContain(replacement.sessionId);
			expect(await f.manager.findWorktree(workspace.name, b.id)).toEqual(archive);
			expect(existsSync(b.path)).toBe(false);
		},
		60_000,
	);
});

async function listing(conflictFirst: boolean) {
	const f = await fixture();
	const { workspace, h, stores } = f;
	repository(join(workspace.path, "nested"));
	const first = conflictFirst ? await f.create("unrelated") : undefined;
	const a = await f.create("actual");
	const nested = await f.create("inner", "nested");
	const unrelated = first ?? (await f.create("unrelated"));
	const expected = new Map<string, { worktreeId?: string; workingDirectory?: string }>();
	for (const checkout of [undefined, a, nested]) {
		for (const subdir of ["", "src"]) {
			const id = `${checkout?.id ?? "parent"}-${subdir || "root"}`;
			await f.store(join(checkout?.path ?? workspace.path, subdir), id, stores.default, checkout);
			await f.store(unrelated.path, id, stores.custom, unrelated);
			const workingDirectory = checkout === nested ? posix.join("nested", subdir) : subdir || undefined;
			expected.set(id, { worktreeId: checkout?.id, workingDirectory });
		}
	}
	const before = await f.records();
	type Rows = Awaited<ReturnType<typeof listRemoteWorkspaceSessions>>["sessions"];
	const check = async (rows: Rows) => {
		expect(rows).toHaveLength(expected.size);
		for (const [id, placement] of expected) {
			const row = rows.find((item) => item.sessionId === id)!;
			expect(row.worktreeId, id).toBe(placement.worktreeId);
			expect(row.workingDirectory, id).toBe(placement.workingDirectory);
			if (!placement.worktreeId) expect(row).not.toHaveProperty("worktreeId");
			if (!placement.workingDirectory) expect(row).not.toHaveProperty("workingDirectory");
		}
		for (const path of [h.agentDir, workspace.path])
			expect(JSON.stringify(rows)).not.toContain(JSON.stringify(path).slice(1, -1));
		expect(await f.records()).toEqual(before);
	};
	const { name } = workspace;
	const { sessions: rows } = await listRemoteWorkspaceSessions(
		{
			agentDir: h.agentDir,
			stateManager: h.services.stateManager,
			workspaceSessions: h.services.workspaceSessions,
		},
		{
			ok: true,
			allowTools: "read",
			paired: false,
			pairingSecretConsumed: false,
			workspace,
			workspaceNames: [name],
			workspaces: [{ name, status: "available" }],
			client: {
				nodeId: "test",
				label: "phone",
				allowedWorkspaces: [name],
				allowedTools: "read",
				rpcGrant: createIrohRemotePresetAccess("full").rpcGrant,
				pairedAt: 1,
				lastSeenAt: 2,
			},
		},
		{ start: 0 },
	);
	await check(rows);
	return { h, check };
}

describe("#2069 phone listings keep the registered placement", () => {
	it.each([true, false])(
		"lists roots and subdirectories without rewriting bindings (conflict first: %s)",
		async (first) => {
			await listing(first);
		},
		60_000,
	);

	it.runIf(native).each([true, false])(
		"preserves the same rows through discovery (conflict first: %s)",
		async (first) => {
			const { h, check } = await listing(first);
			const paired = await pair(h);
			const stream = await paired.openWorkspace("workspaceDiscovery", "list_sessions");
			await stream.phone!.hello();
			const result = await stream.phone!.query("sessions");
			if (result.type !== "result") throw new Error(JSON.stringify(result));
			await check((result.data as { sessions: Parameters<typeof check>[0] }).sessions);
		},
		60_000,
	);
});
