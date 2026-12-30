// A real Volt protocol peer for the Rust process regressions. No provider calls.
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { openDaemonConversation } from "../../coding-agent/src/client/daemon-conversation.ts";
import { ProtocolClient } from "../../coding-agent/src/client/protocol-client.ts";
import { VERSION } from "../../coding-agent/src/config.ts";
import { hashIrohRemotePairingSecret } from "../../coding-agent/src/core/remote/iroh/authorization.ts";
import { parseIrohRemoteHandshakeResponseLine } from "../../coding-agent/src/core/remote/iroh/handshake.ts";
import { decodeIrohRemoteTicketPayload } from "../../coding-agent/src/core/remote/iroh/ticket.ts";
import { findSessionLocation, SessionManager } from "../../coding-agent/src/core/session-manager.ts";
import { getResolvedThemeColors } from "../../coding-agent/src/core/theme/discovery.ts";
import { parseChangesFile } from "../../coding-agent/src/daemon/changes-store.ts";
import { createDaemonClient } from "../../coding-agent/src/daemon/control-client.ts";
import { createHelloProof, PROTOCOL_VERSION } from "../../coding-agent/src/daemon/control-protocol.ts";
import { probeDaemon } from "../../coding-agent/src/daemon/spawn.ts";
import { parseVoltdState } from "../../coding-agent/src/daemon/state.ts";
import { tryAcquireWorktreeLock } from "../../coding-agent/src/daemon/worktree-lock.ts";

const [, , scenario, agentDir, pid] = process.argv;
setTimeout(() => {
	console.error("client deadline exceeded");
	process.exit(1);
}, 60000).unref();
const statePath = join(agentDir, "daemon/state.json");
const checkout = join(agentDir, "..", "checkout");
if (scenario === "seed-claims") {
	const refs = [];
	for (const dir of ["workspace", "elsewhere"]) {
		const manager = await SessionManager.create(
			realpathSync.native(join(agentDir, "..", dir)),
			join(agentDir, "sessions"),
		);
		refs.push(manager.getSessionRef());
		await manager.closePersistence();
	}
	console.log(JSON.stringify({ node: process.execPath, local: refs[0], other: refs[1] }));
	process.exit(0);
}
if (scenario === "seed-checkout") {
	const state = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
	state.worktrees.push({
		id: "fix-login",
		path: realpathSync.native(checkout),
		workspaceName: "ws",
		branch: "volt/fix-login",
		baseRef: "main",
		createdAt: 1,
		sessionIds: [],
		disposable: true,
	});
	writeFileSync(statePath, JSON.stringify(parseVoltdState(state)));
	process.exit(0);
}
const probe = await probeDaemon(agentDir);
assert.equal(probe.healthy, true);
assert.equal(probe.pid, Number(pid));
const { socketPath, authToken } = probe;
const events = [];
const snapshots = [];
const progress = [];
const cli = createDaemonClient({
	socketPath,
	authToken,
	client: "cli",
	version: VERSION,
	reconnect: false,
	onEvent(event) {
		events.push(event.type);
		if (event.type === "theme_snapshot") snapshots.push(event);
		if (event.type === "pairing_progress") progress.push(event);
	},
});
async function gateCheckout() {
	const git = join(agentDir, "..", "workspace", ".git");
	const create = { type: "worktree_create", workspaceName: "ws", worktreeName: "gated" };
	const active = cli.request(create);
	const deadline = Date.now() + 5000;
	while (!existsSync(join(git, "started"))) {
		assert.ok(Date.now() < deadline, "post-checkout did not start");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	assert.equal((await cli.request({ type: "status" })).type, "status_result");
	return { active, create, release: () => writeFileSync(join(git, "released"), "") };
}
async function untilWorkers(expected) {
	const deadline = Date.now() + 5000;
	while (true) {
		const status = await cli.request({ type: "status" });
		const sessions = status.workers.map((w) => w.sessionIds);
		if (Date.now() >= deadline || JSON.stringify(sessions) === JSON.stringify(expected)) {
			assert.deepEqual(sessions, expected);
			return;
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}
const readState = () => parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
async function registerForPairing() {
	// Local readiness does not wait for the asynchronous UDP bind.
	const deadline = Date.now() + 5000;
	while (readState().settings.irohBindPort === undefined && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	const { irohSecretKey, settings } = readState();
	assert.equal(irohSecretKey?.length, 32);
	assert.ok(settings.irohBindPort);
	const path = realpathSync.native(join(agentDir, "..", "workspace"));
	assert.equal((await cli.request({ type: "workspace_register", name: "ws", path })).type, "ok");
}
async function pair(access) {
	const start = progress.length;
	const response = await cli.request({ type: "pair_request", workspaceName: "ws", ...access });
	assert.equal(response.type, "pair_started");
	// FIFO barrier for the ticket and waiting events on the same connection.
	const status = await cli.request({ type: "status" });
	const updates = progress.slice(start);
	assert.deepEqual(updates.map((event) => event.phase), ["ticket", "waiting"]);
	assert.ok(updates.every((event) => event.requestId === response.requestId));
	const payload = decodeIrohRemoteTicketPayload(updates[0].ticket);
	assert.ok(/^[A-Za-z0-9_-]{32}$/.test(payload.secret));
	assert.equal(payload.relayMode, "disabled");
	assert.equal(payload.relayCredentialClaim, undefined);
	assert.equal(payload.relayAuthToken, undefined);
	assert.equal(payload.workspace, "ws");
	const saved = readState().pendingPairingTickets.find((t) => t.secretHash === hashIrohRemotePairingSecret(payload.secret));
	assert.ok(saved);
	assert.equal(payload.expiresAt, saved.createdAt + 600000);
	assert.equal(payload.expiresAt, saved.expiresAt);
	assert.equal(saved.rpcGrant.revision, 1);
	assert.ok(!JSON.stringify(status).includes(saved.secretHash));
	assert.ok(!readFileSync(statePath, "utf8").includes(payload.secret));
	return { requestId: response.requestId, payload, saved };
}
let pending;
if (scenario === "preferences" || scenario === "restored") {
	const enabled = scenario === "preferences";
	const status = await cli.request({ type: "status" });
	assert.equal(status.keepAwake.enabled, !enabled);
	assert.equal(status.environment.reason, "VOLT_DAEMON_INHERIT_ENV is set");
	if (enabled) {
		for (const theme of ["missing", "incomplete"]) {
			assert.equal((await cli.request({ type: "theme_set", theme })).code, "invalid_theme");
		}
		assert.equal(snapshots.length, 0);
		assert.equal(parseVoltdState(JSON.parse(readFileSync(statePath, "utf8"))).settings.themeName, undefined);
		for (const theme of ["dark", "light"]) {
			assert.equal((await cli.request({ type: "theme_set", theme })).type, "ok");
			assert.deepEqual(snapshots.at(-1), {
				type: "theme_snapshot",
				themeName: theme,
				tokens: getResolvedThemeColors(theme),
			});
		}
	}
	const result = await cli.request({ type: "keep_awake_set", enabled });
	assert.equal(result.type, "keep_awake_result");
	assert.equal(result.keepAwake.enabled, enabled);
	assert.ok(events.includes("keep_awake_changed"));
	const { settings } = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
	assert.equal(settings.themeName, "light");
	assert.equal(Boolean(settings.keepAwakeEnabled), enabled);
} else if (scenario === "policy") {
	const { remotePolicy } = await cli.request({ type: "status" });
	assert.deepEqual(remotePolicy.denyTools, ["bash", "deploy"]);
	assert.deepEqual(remotePolicy.toolsBlockedBy, ["remote.allowTools", "profiles.away.remote.allowTools"]);
	assert.ok(!readFileSync(statePath, "utf8").includes("deploy"));
} else if (scenario === "seed-archive") {
	const path = join(agentDir, "..", "workspace");
	assert.equal((await cli.request({ type: "workspace_register", name: "ws", path })).type, "ok");
	const { worktree } = await cli.request({ type: "worktree_create", workspaceName: "ws", worktreeName: "saved" });
	const manager = await SessionManager.create(worktree.path, join(agentDir, "sessions"));
	await manager.logWriter.appendMessage({ role: "user", content: "keep", timestamp: Date.now() });
	writeFileSync(join(agentDir, "saved.json"), JSON.stringify(manager.getSessionRef()));
	await manager.closePersistence();
} else if (scenario === "archived" || scenario === "restore") {
	const sessionRef = JSON.parse(readFileSync(join(agentDir, "saved.json"), "utf8"));
	const result = await cli.request({ type: "worktree_list" });
	const [tree] = result.worktrees;
	assert.equal(tree.available, false);
	assert.deepEqual(tree.sessionIds, [sessionRef.sessionId]);
	const [record] = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8"))).worktrees;
	assert.deepEqual(record.defaultSessionIds, tree.sessionIds);
	assert.ok(existsSync(record.checkoutArchive.quarantinePath));
	assert.ok(!existsSync(tree.path));
	const restore = { type: "worktree_restore", path: tree.path, sessionRef };
	const manage = { workspaceName: tree.workspaceName, worktreeId: tree.id };
	assert.equal((await cli.request({ type: "worktree_bind", ...manage, sessionId: "unverified" })).type, "error");
	assert.equal((await cli.request({ type: "worktree_remove", ...manage, force: true })).type, "error");
	assert.equal(
		(await cli.request({ ...restore, sessionRef: { ...sessionRef, storeId: "other" } })).code,
		"worktree_restore_failed",
	);
	assert.ok(!existsSync(tree.path));
	if (scenario === "restore") {
		assert.equal((await cli.request(restore)).type, "ok");
		assert.ok(existsSync(join(tree.path, ".git")));
		assert.equal(tryAcquireWorktreeLock(agentDir, tree.path, false), undefined);
		const [restored] = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8"))).worktrees;
		assert.equal(restored.checkoutArchive, undefined);
		assert.equal((await findSessionLocation(sessionRef.sessionDirectory, sessionRef.sessionId)).cwdKey, tree.path);
	}
} else if (scenario === "pin") {
	const workspaceName = "topic";
	const worktreeId = "clean-recovery";
	const workspace = join(agentDir, "..", "workspace");
	assert.equal((await cli.request({ type: "workspace_register", name: workspaceName, path: workspace })).type, "ok");
	const { worktree } = await cli.request({ type: "worktree_create", workspaceName, worktreeName: worktreeId });
	const path = worktree.path;
	const session = await SessionManager.create(path, join(agentDir, "sessions"));
	const sessionRef = session.getSessionRef();
	await session.closePersistence();
	const restore = { type: "worktree_restore", path, sessionRef };
	const remove = { type: "worktree_remove", workspaceName, worktreeId };
	const pin = createDaemonClient({ socketPath, authToken, client: "tui", version: VERSION, reconnect: false });
	const wrong = await pin.request({ ...restore, sessionRef: { ...sessionRef, sessionGeneration: "other" } });
	assert.equal(wrong.code, "worktree_restore_failed");
	const exclusive = tryAcquireWorktreeLock(agentDir, path, false);
	assert.ok(exclusive);
	assert.equal((await pin.request(restore)).code, "worktree_busy");
	exclusive.close();
	assert.equal((await pin.request(restore)).type, "ok");
	assert.equal(tryAcquireWorktreeLock(agentDir, path, false), undefined);
	assert.equal((await cli.request(remove)).code, "worktree_busy");
	assert.equal((await cli.request({ ...remove, force: true })).code, "worktree_busy");
	assert.deepEqual((await cli.request({ type: "worktree_list" })).worktrees[0].sessionIds, []);
	await pin.close();
	const dirty = join(path, "keep");
	writeFileSync(dirty, "not disposable");
	assert.equal((await cli.request(remove)).code, "worktree_dirty");
	assert.equal(readFileSync(dirty, "utf8"), "not disposable");
	assert.equal((await cli.request({ type: "worktree_list" })).worktrees[0].dirty, true);
	unlinkSync(dirty);
	assert.equal((await cli.request(remove)).type, "ok");
	assert.equal(existsSync(path), false);
	assert.equal((await cli.request(remove)).code, "worktree_not_found");
	assert.deepEqual(parseVoltdState(JSON.parse(readFileSync(statePath, "utf8"))).worktrees, []);
} else if (scenario === "binding") {
	const state = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
	const [record] = state.worktrees;
	assert.equal(record.sessionIds.length, 1);
	assert.deepEqual(record.defaultSessionIds, record.sessionIds);
	assert.equal(record.disposable, true);
	const listed = await cli.request({ type: "worktree_list", workspaceName: "ws" });
	assert.equal(listed.type, "worktrees_result");
	assert.deepEqual(listed.worktrees[0].sessionIds, record.sessionIds);
	assert.equal(listed.worktrees[0].baseRef, "main");
	assert.equal((await cli.request({ type: "workspace_unregister", name: "ws" })).code, "workspace_has_worktrees");
	const bind = { type: "worktree_bind", workspaceName: "ws", worktreeId: "fix-login", sessionId: "s-unknown" };
	for (let i = 0; i < 2; i++) assert.equal((await cli.request(bind)).type, "ok");
	const [bound] = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8"))).worktrees;
	assert.deepEqual(bound.sessionIds, [...record.sessionIds, "s-unknown"]);
	assert.deepEqual(bound.defaultSessionIds, record.defaultSessionIds);
} else if (scenario === "grants" || scenario === "revoked") {
	const clientNodeId = "phone";
	if (scenario === "grants") {
		const listed = await cli.request({ type: "clients_list" });
		assert.equal(listed.clients[0].clientNodeId, clientNodeId);
		const update = { type: "client_access_update", clientNodeId, access: "coding", expectedRevision: 1 };
		assert.equal((await cli.request(update)).client.rpcGrant.revision, 2);
		assert.equal((await cli.request(update)).code, "revision_conflict");
		assert.equal((await cli.request({ type: "client_revoke", clientNodeId })).type, "ok");
		assert.equal((await cli.request({ type: "client_approve_repair", clientNodeId })).type, "ok");
	}
	const status = await cli.request({ type: "status" });
	assert.deepEqual(status.clients, []);
	assert.ok(status.revokedClients[0].rePairApprovedAtMs);
	assert.equal(parseVoltdState(JSON.parse(readFileSync(statePath, "utf8"))).revokedClients[0].rpcGrant.revision, 2);
} else if (scenario === "checkout-stop") {
	const path = join(agentDir, "..", "workspace");
	assert.equal((await cli.request({ type: "workspace_register", name: "ws", path })).type, "ok");
	const { active, create, release } = await gateCheckout();
	const requests = Promise.allSettled([active, cli.request({ ...create, worktreeName: "cancelled" })]);
	assert.equal((await cli.request({ type: "shutdown" })).type, "ok");
	release();
	await requests;
} else if (scenario === "paired-phone") {
	await registerForPairing();
	const cancelled = await pair({ access: "full" });
	assert.equal((await cli.request({ type: "pair_cancel", requestId: cancelled.requestId })).type, "ok");
	const { requestId, payload, saved } = await pair({ allowedTools: [], rpcCapabilities: ["conversation.observe.v1"] });
	assert.equal(saved.allowedTools, "");
	const { active, create, release } = await gateCheckout();
	const queued = createDaemonClient({ socketPath, authToken, client: "cli", version: VERSION, reconnect: false });
	await queued.connect();
	const abandoned = Promise.allSettled(Array.from({ length: 16 }, (_, i) => queued.request({ ...create, worktreeName: `cancelled-${i}` })));
	assert.equal((await queued.request({ type: "status" })).type, "status_result");
	assert.equal((await cli.request({ type: "worktree_list" })).code, "busy");
	await queued.close();
	await abandoned;
	process.stdout.write(`${payload.irohTicket}\n${payload.secret}\n${cancelled.payload.secret}\n`);
	const lines = [];
	for await (const line of createInterface({ input: process.stdin })) lines.push(line);
	const [host, node, ...frames] = lines;
	assert.equal(host, payload.nodeId);
	const [invalidated, denied, paired, reconnect, replay] = frames.map(parseIrohRemoteHandshakeResponseLine);
	assert.equal(invalidated.outcome, "client_unknown");
	assert.equal(denied.success, false);
	assert.equal(denied.error, "rpc_capability_denied: model.select.v1");
	assert.equal(denied.workspace, "ws");
	assert.equal(denied.hostNodeId, host);
	for (const response of [paired, reconnect]) {
		assert.equal(response.success, true);
		assert.equal(response.clientNodeId, node);
		assert.equal(response.hostNodeId, host);
		assert.deepEqual(response.workspaceDiscovery, { purpose: "list_sessions" });
		assert.deepEqual(response.remoteHost.workspaceNames, ["ws"]);
		assert.equal(response.remoteHost.cwd, "/workspace");
	}
	assert.equal(replay.outcome, "pairing_secret_consumed");
	release();
	assert.equal((await active).type, "worktree_result");
	assert.deepEqual((await cli.request({ type: "worktree_list" })).worktrees.map((t) => t.id), ["gated"]);
	const state = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
	assert.equal(state.pendingPairingTickets.length, 0);
	assert.equal(state.pairingSecretTombstones.length, 1);
	assert.equal(state.pairingSecretTombstones[0].clientNodeId, node);
	const status = await cli.request({ type: "status" });
	assert.deepEqual(progress.filter((event) => event.phase === "completed"), [
		{ type: "pairing_progress", requestId, phase: "completed", clientNodeId: node },
	]);
	assert.equal((await cli.request({ type: "pair_cancel", requestId })).code, "not_found");
	assert.equal(status.phoneConnections, 1);
	assert.equal(status.clients.length, 1);
	assert.equal(status.clients[0].clientNodeId, node);
	assert.deepEqual(status.clients[0].allowedTools, []);
	assert.equal(status.clients[0].usesDefaultTools, false);
	assert.equal((await cli.request({ type: "client_revoke", clientNodeId: node })).type, "ok");
	assert.equal((await cli.request({ type: "status" })).phoneConnections, 0);
} else if (scenario === "no-transport" || scenario === "loopback") {
	const { remoteTransport } = await cli.request({ type: "status" });
	assert.equal(remoteTransport.state, "unavailable");
	const unavailable = [{ type: "relay_credential_check" }];
	if (scenario === "loopback") {
		await registerForPairing();
		assert.equal((await cli.request({ type: "pair_request", workspaceName: "unknown" })).code, "pair_failed");
		const otherProgress = [];
		const other = createDaemonClient({socketPath, authToken, version: VERSION, client: "tui", reconnect: false,
			onEvent(event) {
				if (event.type === "pairing_progress") otherProgress.push(event.phase);
			},
		});
		await other.request({ type: "status" });
		const { requestId, saved } = await pair({});
		assert.equal(saved.allowedTools, undefined);
		assert.ok(saved.rpcGrant.capabilities.includes("worktrees.manage.v1"));
		assert.equal((await other.request({ type: "pair_cancel", requestId })).code, "not_found");
		assert.deepEqual(otherProgress, []);
		assert.equal((await other.request({ type: "pair_request", workspaceName: "ws", access: "chat" })).type, "pair_started");
		await other.request({ type: "status" });
		assert.deepEqual(otherProgress, ["ticket", "waiting"]);
		assert.equal(progress.length, 2);
		assert.equal(readState().pendingPairingTickets.length, 2);
		await other.close();
		const deadline = Date.now() + 5000;
		while (readState().pendingPairingTickets.length > 1 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		assert.deepEqual(readState().pendingPairingTickets, [saved]);
		assert.equal((await cli.request({ type: "workspace_unregister", name: "ws" })).type, "ok");
		assert.equal(progress.at(-1).requestId, requestId);
		assert.equal(progress.at(-1).phase, "failed");
		assert.equal(readState().pendingPairingTickets.length, 0);
		await registerForPairing();
		assert.equal((await pair({ access: "review" })).saved.allowedTools, "read,grep,find,ls");
	} else {
		const state = readState();
		assert.equal(state.irohSecretKey, undefined);
		assert.equal(state.settings.irohBindPort, undefined);
		unavailable.push({ type: "pair_request", workspaceName: "workspace", access: "coding" });
	}
	for (const request of unavailable) {
		const response = await cli.request(request);
		assert.equal(response.code, "iroh_unavailable");
		assert.equal(response.message, remoteTransport.message);
	}
} else if (
	[
		"workers",
		"admission",
		"stop-opening",
		"retention",
		"recover",
		"unregister",
		"trust",
		"options",
		"concurrent",
		"stores",
		"stores-reopen",
		"checkout",
		"repair",
		"fork",
		"fork-reopen",
		"override",
		"unregistered",
		"observed",
		"sibling",
		"resume-tree",
		"move",
	].includes(scenario)
) {
	const question = Promise.withResolvers();
	const tui = createDaemonClient({
		socketPath,
		authToken,
		client: "tui",
		version: VERSION,
		reconnect: false,
		onEvent(event) {
			if (event.type === "conversation_host_request") question.resolve(event);
		},
	});
	const cwd = join(agentDir, "..", "workspace");
	const env = {
		VOLT_SYSTEM_TEMP_DIR: process.env.VOLT_SYSTEM_TEMP_DIR,
		VOLT_TEST_TERMINAL: "fixture-value-not-for-logs",
		OSC7577_TOKEN: "excluded",
		VOLT_PUSH_RELAY_AUTH_TOKEN: "excluded",
	};
	for (const key of ["SystemRoot", "PATH", "HOME", "USERPROFILE", "TMP", "TEMP"]) {
		if (process.env[key]) env[key] = process.env[key];
	}
	const spawn = {
		env,
		cwd,
		config: { trust: false, noExtensions: true, noSkills: true, noContextFiles: true },
		session: {},
		persist: true,
	};
	const request = { target: { kind: "new" }, spawn, clientKey: "one" };
	if (scenario === "stop-opening") {
		await tui.connect();
		const opening = tui.request({ type: "conversation_open", ...request });
		const status = await tui.request({ type: "status" });
		assert.equal(status.workers[0]?.state, "starting");
		assert.equal((await cli.request({ type: "shutdown" })).type, "ok");
		const refusal = await opening;
		assert.equal(refusal.code, "shutting_down");
		assert.equal(refusal.message, "The daemon is shutting down");
	} else if (scenario === "admission") {
		assert.equal((await cli.request({ type: "conversation_open", ...request })).code, "forbidden");
		await assert.rejects(openDaemonConversation(tui, { ...request, spawn: { ...spawn, cwd: "relative" } }), {
			code: "invalid_request",
		});
		for (const patch of [
			{ config: { ...spawn.config, trust: "yes" } },
			{ config: { ...spawn.config, unknown: true } },
			{ config: { ...spawn.config, flags: { "not=valid": false } } },
			{ session: { plan: "yes" } },
			{ session: { thinking: "unbounded" } },
			{ modelScopePatterns: ["bad\npattern"] },
		]) {
			const result = await tui.request({ type: "conversation_open", ...request, spawn: { ...spawn, ...patch } });
			assert.equal(result.code, "invalid_request");
		}
		assert.equal((await cli.request({ type: "worker_ready", sessionId: "not-a-worker" })).code, "forbidden");
		const sensitive = await tui.request({
			type: "conversation_open",
			...request,
			spawn: { ...spawn, cwd: agentDir },
		});
		assert.equal(sensitive.type, "workspace_confirmation_required");
		assert.equal(sensitive.reason, "contains_agent_dir");
		const status = await cli.request({ type: "status" });
		assert.deepEqual(status.workers, []);
		assert.deepEqual(status.workspaces, []);
	} else {
		const clients = [];
		async function open(input) {
			const { opened, transport } = await openDaemonConversation(tui, input);
			const client = new ProtocolClient({ followMoves: "reconnect" });
			clients.push(client);
			await client.connect(transport);
			assert.equal(client.conversation, opened.sessionId);
			return opened;
		}
		if (scenario === "stores" || scenario === "stores-reopen") {
			const sessionId = "daily";
			const [a, b] = ["first", "second"].map((name) => ({ kind: "session", sessionId, sessionDir: join(agentDir, name) }));
			if (scenario === "stores") {
				for (const target of [a, b]) {
					const manager = await SessionManager.create(cwd, target.sessionDir, { id: sessionId });
					await manager.logWriter.appendMessage({ role: "user", content: target.sessionDir, timestamp: Date.now() });
					await manager.closePersistence();
				}
				await tui.connect();
				const [first] = await Promise.all([
					open({ ...request, target: a }),
					assert.rejects(openDaemonConversation(tui, { ...request, target: b }), { code: "conversation_in_use" }),
				]);
				assert.equal(first.sessionDir, a.sessionDir);
				await assert.rejects(openDaemonConversation(tui, { ...request, target: { ...b, kind: "new" } }), { code: "session_exists" });
				const alias = process.platform === "win32" ? a.sessionDir.toUpperCase() : a.sessionDir;
				assert.equal((await open({ ...request, target: { ...a, sessionDir: alias } })).sessionDir, a.sessionDir);
			} else {
				const reopened = await open({ ...request, target: b });
				assert.equal(reopened.sessionDir, b.sessionDir);
				const location = await findSessionLocation(reopened.sessionDir, sessionId);
				const reader = await SessionManager.openReadOnly(location.ref);
				try {
					const { entries } = await reader.readEntries(0, 100);
					assert.equal(entries.find((e) => e.type === "message").message.content, b.sessionDir);
				} finally {
					await reader.closePersistence();
				}
			}
			for (const client of clients) await client.stop();
		} else if (scenario === "fork" || scenario === "fork-reopen") {
			const source = { sessionDir: join(agentDir, "stored"), sessionId: "source" };
			const dest = { sessionDir: join(agentDir, "forks"), sessionId: "requested-fork" };
			const target = { kind: "fork", source, ...dest };
			const input = { ...request, target, spawn: { ...spawn, cwd: checkout } };
			if (scenario === "fork") {
				const manager = await SessionManager.create(cwd, source.sessionDir, { id: source.sessionId });
				const user = (content) => ({ role: "user", content, timestamp: Date.now() });
				const root = await manager.logWriter.appendMessage(user("root"));
				await manager.logWriter.appendMessage(user("abandoned"));
				await manager.logWriter.branch(root);
				const active = await manager.logWriter.appendMessage(user("active"));
				const ref = manager.getSessionRef();
				await manager.closePersistence();
				await assert.rejects(openDaemonConversation(tui, { ...input, spawn: { ...input.spawn, persist: false } }), {
					code: "invalid_request",
				});
				await assert.rejects(
					openDaemonConversation(tui, { ...input, target: { ...target, source: { sessionId: "missing" } } }),
					{
						code: "session_not_found",
					},
				);
				assert.equal(existsSync(dest.sessionDir), false);
				const created = await open(input);
				assert.equal(created.selection, "created");
				assert.equal(created.sessionId, dest.sessionId);
				assert.equal(created.workspaceName, "ws");
				const location = await findSessionLocation(dest.sessionDir, dest.sessionId);
				const fork = await SessionManager.openReadOnly(location.ref);
				try {
					assert.deepEqual(fork.getForkedFrom(), { sessionId: source.sessionId, entryId: active });
					assert.deepEqual(fork.getHeader().parentSession, ref);
					const { entries } = await fork.readEntries(0, 100);
					assert.equal(entries[0].type, "forked_from");
					assert.deepEqual(
						entries.filter((e) => e.type === "message").map((e) => e.message.content),
						["root", "active"],
					);
				} finally {
					await fork.closePersistence();
				}
				await assert.rejects(openDaemonConversation(tui, input), { code: "session_exists" });
			} else {
				await assert.rejects(openDaemonConversation(tui, input), { code: "session_exists" });
				const reopened = await open({ ...request, target: { kind: "session", ...dest } });
				assert.equal(reopened.selection, "resumed");
				assert.equal(reopened.workspaceName, "ws");
			}
			const [tree] = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8"))).worktrees;
			assert.deepEqual(tree.sessionIds, [dest.sessionId]);
			assert.deepEqual(tree.customSessionRefs, [(await findSessionLocation(dest.sessionDir, dest.sessionId)).ref]);
			await clients[0].stop();
		} else if (scenario === "unregistered") {
			const manager = await SessionManager.create(cwd, join(agentDir, "sessions"));
			const ref = manager.getSessionRef();
			await manager.closePersistence();
			assert.deepEqual((await cli.request({ type: "status" })).workspaces, []);
			const resumed = await open({ ...request, target: { kind: "session", sessionId: ref.sessionId } });
			assert.equal(resumed.workspaceName, "workspace");
			assert.equal(resumed.selection, "resumed");
			assert.deepEqual((await findSessionLocation(resumed.sessionDir, resumed.sessionId)).ref, ref);
			await clients[0].stop();
		} else if (scenario === "override") {
			const original = realpathSync.native(join(agentDir, "..", "elsewhere"));
			const manager = await SessionManager.create(original, join(agentDir, "sessions"));
			const ref = manager.getSessionRef();
			await manager.closePersistence();
			const target = { kind: "session", sessionId: ref.sessionId, cwdOverride: cwd };
			await assert.rejects(
				openDaemonConversation(tui, { ...request, target: { ...target, cwdOverride: "relative" } }),
				{
					code: "invalid_request",
				},
			);
			const resumed = await open({ ...request, target });
			assert.equal(resumed.selection, "resumed");
			assert.equal(resumed.workspaceName, "workspace");
			assert.equal((await clients[0].query("conversation_info")).cwd, realpathSync.native(cwd));
			const stored = await findSessionLocation(resumed.sessionDir, resumed.sessionId);
			assert.equal(stored.cwdKey, original);
			assert.deepEqual(stored.ref, ref);
			await clients[0].stop();
		} else if (scenario === "resume-tree") {
			const [tree] = (await cli.request({ type: "worktree_list" })).worktrees;
			assert.equal(tree.available, false);
			const [sessionId] = tree.sessionIds;
			const session = await open({ ...request, target: { kind: "session", sessionId } });
			assert.equal(session.selection, "resumed");
			assert.equal(session.workspaceName, "ws");
			assert.equal((await clients[0].query("conversation_info")).cwd, tree.path);
			assert.equal(tryAcquireWorktreeLock(agentDir, tree.path, false), undefined);
			await clients[0].stop();
		} else if (scenario === "sibling") {
			const manager = await SessionManager.create(cwd, join(agentDir, "sessions"));
			await manager.logWriter.appendMessage({ role: "user", content: "first question", timestamp: Date.now() });
			const { sessionId } = manager.getSessionRef();
			await manager.closePersistence();
			await open({ ...request, target: { kind: "session", sessionId } });
			const next = await open(request);
			assert.equal(next.spawned, false);
			const rename = () => clients[1].intent("set_session_name", { name: "Renamed at once", sessionId });
			await assert.rejects(rename(), (e) => e.reason?.code === "unavailable" && e.message.includes("is in use"));
			await clients[0].stop();
			await rename();
			assert.equal((await findSessionLocation(next.sessionDir, sessionId)).name, "Renamed at once");
			const audit = readFileSync(join(agentDir, "daemon/audit.jsonl"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			const claims = audit.filter(
				(e) => e.type === "worker_hosts" && e.details.sessionId === sessionId && e.details.kind === "sibling",
			);
			assert.deepEqual(
				claims.filter((e) => !e.success).map((e) => e.error),
				["claimed"],
			);
			assert.ok(claims.some((e) => e.success));
			assert.ok(claims.every((e) => e.details.parentSessionId === next.sessionId));
			assert.ok(audit.some((e) => e.type === "worker_close" && e.details.sessionId === sessionId));
			await clients[1].stop();
		} else if (scenario === "observed") {
			const first = await open(request);
			const path = join(agentDir, "daemon/changes.json");
			const deadline = Date.now() + 8000;
			while (
				Date.now() < deadline &&
				(!existsSync(path) || !parseChangesFile(JSON.parse(readFileSync(path, "utf8"))).bindings.length)
			)
				await new Promise((resolve) => setTimeout(resolve, 100));
			const snapshot = parseChangesFile(JSON.parse(readFileSync(path, "utf8")));
			assert.equal(snapshot.bindings[0].sessionId, first.sessionId);
			assert.equal(snapshot.changes[0].branch, "topic");
			assert.equal(snapshot.repositories[0].workspaceName, "workspace");
			const tree = await cli.request({
				type: "worktree_create",
				workspaceName: "workspace",
				worktreeName: "test-topic",
			});
			assert.equal(tree.worktree.branch, "volt/test-topic");
			assert.ok(tree.worktree.available);
			await clients[0].stop();
		} else if (scenario === "move") {
			const first = await open({ ...request, spawn: { ...spawn, persist: false } });
			const moved = await clients[0].intent("new_session", {});
			assert.ok(moved.conversation);
			assert.notEqual(moved.conversation, first.sessionId);
			const target = { kind: "session", sessionId: moved.conversation };
			await assert.rejects(openDaemonConversation(tui, { ...request, target, clientKey: "different" }), {
				code: "conversation_in_use",
			});
			const attached = await open({ ...request, target, cause: { reason: "new" } });
			assert.equal(attached.spawned, false);
			assert.equal(attached.sessionDir, undefined);
			await untilWorkers([[first.sessionId, moved.conversation]]);
			for (const client of clients) await client.stop();
		} else if (scenario === "repair") {
			const stored = JSON.parse(readFileSync(join(agentDir, "reference.json"), "utf8"));
			const target = { kind: "session", sessionId: stored.sessionId, sessionDir: stored.sessionDirectory };
			const repaired = await open({ ...request, target });
			assert.equal(repaired.selection, "resumed");
			assert.deepEqual((await findSessionLocation(repaired.sessionDir, repaired.sessionId)).ref, stored);
			await clients[0].stop();
		} else if (scenario === "checkout") {
			const path = join(checkout, "nested");
			const location = await tui.request({ type: "worktree_resolve", path });
			assert.equal(location.type, "worktree_resolve_result");
			assert.equal(location.workspaceName, "ws");
			assert.equal(location.worktreeId, "fix-login");
			assert.equal(location.worktreePath, realpathSync.native(checkout));
			const opened = await open({ ...request, spawn: { ...spawn, cwd: path } });
			assert.equal(opened.workspaceName, "ws");
			const [record] = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8"))).worktrees;
			assert.deepEqual(record.sessionIds, [opened.sessionId]);
			writeFileSync(
				join(agentDir, "reference.json"),
				JSON.stringify((await findSessionLocation(opened.sessionDir, opened.sessionId)).ref),
			);
			await clients[0].stop();
		} else if (scenario === "concurrent") {
			await tui.connect();
			const sessionId = "parallel-open";
			const [first, second] = await Promise.all([
				open({ ...request, target: { kind: "new", sessionId } }),
				open({ ...request, clientKey: "different", target: { kind: "session", sessionId } }),
			]);
			assert.equal(first.spawned, true);
			assert.equal(second.spawned, false);
			assert.equal(second.selection, "resumed");
			assert.equal(first.sessionId, second.sessionId);
			await untilWorkers([[sessionId]]);
			for (const client of clients) await client.stop();
		} else if (scenario === "trust") {
			const config = { noExtensions: true, noSkills: true, noContextFiles: true };
			const checking = tui.request({
				type: "project_trust_preflight",
				spawn: { ...spawn, config },
				clientKey: "one",
			});
			const prompt = await Promise.race([checking, question.promise]);
			assert.equal(prompt.type, "conversation_host_request");
			assert.equal(prompt.request.kind, "select");
			const answer = {
				type: "conversation_host_response",
				requestId: prompt.requestId,
				response: { value: "Trust (this session only)" },
			};
			const other = createDaemonClient({ socketPath, authToken, client: "tui", version: VERSION, reconnect: false });
			assert.equal((await other.request(answer)).code, "not_found");
			await other.close();
			assert.equal((await cli.request(answer)).code, "forbidden");
			assert.equal((await tui.request(answer)).type, "ok");
			assert.equal((await tui.request(answer)).code, "not_found");
			const checked = await checking;
			assert.equal(checked.type, "project_trust_preflighted");
			assert.equal(checked.projectTrust.trusted, true);
			assert.equal(checked.sessionDir, join(cwd, ".volt/project-sessions"));
			await untilWorkers([]);
			const opened = await open({ ...request, spawn: { ...spawn, config }, projectTrust: checked.projectTrust });
			assert.equal(opened.sessionDir, checked.sessionDir);
			assert.equal((await clients[0].query("conversation_info")).projectTrusted, true);
			assert.ok(await findSessionLocation(checked.sessionDir, opened.sessionId));
			const untrusted = await open(request);
			assert.equal(untrusted.sessionDir, join(agentDir, "sessions"));
			assert.ok(await findSessionLocation(untrusted.sessionDir, untrusted.sessionId));
			assert.equal(await findSessionLocation(checked.sessionDir, untrusted.sessionId), undefined);
			await clients[1].stop();
			await clients[0].stop();
		} else if (scenario === "options") {
			const first = await open({ ...request, spawn: { ...spawn, env: { ...env, WT_SESSION: "A" } } });
			const second = await open({
				...request,
				spawn: {
					...spawn,
					env: { ...env, WT_SESSION: "B" },
					config: { ...spawn.config, flags: {}, noTools: false },
				},
			});
			assert.equal(second.spawned, false);
			const attached = await open({
				...request,
				target: { kind: "session", sessionId: first.sessionId },
				spawn: { ...spawn, config: { ...spawn.config, trust: true, tools: ["read"], flags: {}, lsp: false } },
			});
			assert.deepEqual(attached.ignoredOptions, ["trust", "tools"]);
			const withoutOverride = await open({
				...request,
				spawn: { ...spawn, config: { noExtensions: true, noSkills: true, noContextFiles: true } },
			});
			assert.equal(withoutOverride.spawned, true);
			for (const client of clients) await client.stop();
		} else {
			const first = await open(scenario === "unregister" ? { ...request, workspaceRegistration: "local" } : request);
			assert.equal(first.spawned, true);
			assert.equal(first.workspaceName, "workspace");
			if (scenario === "unregister") {
				assert.equal(first.localOnly, true);
				assert.equal(
					(await cli.request({ type: "workspace_register", name: first.workspaceName, path: cwd })).type,
					"ok",
				);
				assert.equal(parseVoltdState(JSON.parse(readFileSync(statePath, "utf8"))).workspaceGenerationCounter, 1);
				const ticket = await tui.request({
					type: "conversation_open",
					...request,
					target: { kind: "session", sessionId: first.sessionId },
				});
				assert.equal(ticket.type, "conversation_opened");
				assert.equal(ticket.localOnly, undefined);
				const removed = await cli.request({ type: "workspace_unregister", name: first.workspaceName });
				assert.equal(removed.type, "ok");
				const after = await cli.request({ type: "status" });
				assert.deepEqual(after.workspaces, []);
				assert.deepEqual(after.workers, []);
				const closed = readFileSync(join(agentDir, "daemon/audit.jsonl"), "utf8")
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line))
					.find((event) => event.type === "relay_closed");
				assert.ok(closed.details.bytesUp > 0 && closed.details.bytesDown > 0);
				assert.ok(closed.details.durationMs >= 0);
				assert.ok(
					["worker_disconnected", "worker_exited", "workspace_unregistered"].includes(closed.details.reason),
				);
				const socket = createConnection(socketPath);
				const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
				const challenge = JSON.parse((await lines.next()).value).nonce;
				const relayProof = createHelloProof("relay", ticket.relayToken, { socketPath, challenge });
				socket.write(
					`${JSON.stringify({ type: "hello", role: "relay", protocolVersion: PROTOCOL_VERSION, relayId: ticket.relayId, relayProof })}\n`,
				);
				assert.equal(JSON.parse((await lines.next()).value).ok, false);
				socket.destroy();
				await clients[0].stop();
			} else if (scenario === "recover") {
				await clients[0].intent("set_session_name", { name: "before worker exit", sessionId: first.sessionId });
				const stored = await findSessionLocation(first.sessionDir, first.sessionId);
				assert.equal(stored?.name, "before worker exit");
				const [worker] = (await cli.request({ type: "status" })).workers;
				assert.deepEqual(worker.sessionIds, [first.sessionId]);
				process.kill(worker.pid, "SIGKILL");
				await untilWorkers([]);
				await clients[0].stop();
				const reopened = await open({
					...request,
					target: { kind: "session", sessionId: first.sessionId, sessionDir: first.sessionDir },
				});
				assert.equal(reopened.sessionId, first.sessionId);
				assert.equal(reopened.selection, "resumed");
				assert.equal(reopened.spawned, true);
				const current = await findSessionLocation(reopened.sessionDir, reopened.sessionId);
				assert.deepEqual(current.ref, stored.ref);
				assert.equal(current.name, "before worker exit");
				await clients[1].stop();
			} else if (scenario === "retention") {
				assert.equal((await open(request)).spawned, false);
				await clients[1].stop();
				await untilWorkers([[first.sessionId]]);
				await clients[0].stop();
				await untilWorkers([]);
			} else {
				const second = await open(request);
				assert.equal(second.spawned, false);
				const attached = await open({
					...request,
					target: { kind: "session", sessionId: first.sessionId },
					clientKey: "second",
				});
				assert.equal(attached.selection, "resumed");
				assert.equal(attached.spawned, false);
				const ephemeral = await open({ ...request, spawn: { ...spawn, persist: false } });
				assert.equal(ephemeral.spawned, true);
				await assert.rejects(
					openDaemonConversation(tui, {
						...request,
						clientKey: "second",
						target: { kind: "session", sessionId: ephemeral.sessionId },
					}),
					{ code: "conversation_in_use" },
				);
				const status = await cli.request({ type: "status" });
				assert.equal(status.workers.length, 2);
				assert.deepEqual(status.workers[0].sessionIds, [first.sessionId, second.sessionId]);
				assert.equal(status.workers[0].clients.local, 3);
				for (const client of clients) await client.stop();
			}
		}
	}
	await tui.close();
} else if (scenario === "register" || scenario === "reregister") {
	const path = realpathSync.native(join(agentDir, "..", "workspace"));
	if (scenario === "reregister") {
		assert.deepEqual((await cli.request({ type: "status" })).workspaces, [{ name: "ws", path }]);
		assert.equal((await cli.request({ type: "workspace_unregister", name: "ws" })).type, "ok");
	}
	assert.equal((await cli.request({ type: "workspace_register", name: "ws", path })).type, "ok");
	assert.equal(
		(await cli.request({ type: "workspace_register", name: "ws", path: agentDir })).code,
		"workspace_name_taken",
	);
	if (scenario === "reregister") {
		const pruned = await cli.request({ type: "worktree_prune", workspaceName: "ws" });
		assert.equal(pruned.type, "worktree_prune_result");
		assert.deepEqual(pruned.results, [{ workspaceName: "ws", removedRecords: [], orphanCheckouts: [] }]);
	}
	const data = parseVoltdState(JSON.parse(readFileSync(join(agentDir, "daemon/state.json"), "utf8")));
	assert.deepEqual(data.workspaceGenerations, [{ workspaceName: "ws", generation: scenario === "register" ? 1 : 2 }]);
} else if (scenario === "proof") {
	for (const name of [socketPath, `${socketPath}-other`]) {
		const socket = createConnection(socketPath);
		const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
		const challenge = JSON.parse((await lines.next()).value).nonce;
		const controlProof = createHelloProof("control", authToken, {
			socketPath: name,
			challenge: name === socketPath ? "a-different-challenge" : challenge,
		});
		const hello = {
			type: "hello",
			role: "control",
			protocolVersion: PROTOCOL_VERSION,
			pid: 1,
			version: VERSION,
			client: "cli",
			controlProof,
		};
		socket.write(`${JSON.stringify(hello)}\n${JSON.stringify({ type: "shutdown", id: "no" })}\n`);
		const ack = JSON.parse((await lines.next()).value);
		assert.equal(ack.error, "auth_failed");
		assert.equal(ack.daemonProof, undefined);
		assert.equal((await lines.next()).done, true);
	}
	const control = createConnection(socketPath);
	const lines = createInterface({ input: control })[Symbol.asyncIterator]();
	const challenge = JSON.parse((await lines.next()).value).nonce;
	const controlProof = createHelloProof("control", authToken, { socketPath, challenge });
	control.write(
		`${JSON.stringify({ type: "hello", role: "control", protocolVersion: PROTOCOL_VERSION, pid: 1, version: VERSION, client: "cli", controlProof })}\nnull\n{"id":"next","type":"status"}\n`,
	);
	assert.equal(JSON.parse((await lines.next()).value).ok, true);
	assert.equal(JSON.parse((await lines.next()).value).code, "invalid_request");
	assert.equal(JSON.parse((await lines.next()).value).id, "next");
	control.destroy();
	const idle = createConnection(socketPath);
	await once(idle, "data");
	pending = once(idle, "close");
} else {
	assert.equal(scenario, "lifecycle");
	const [status, clients] = await Promise.all([
		cli.request({ type: "status" }),
		cli.request({ type: "clients_list" }),
	]);
	assert.equal(status.type, "status_result");
	assert.equal(status.protocolVersion, PROTOCOL_VERSION);
	assert.equal(status.version, VERSION);
	assert.equal(status.pid, Number(pid));
	assert.deepEqual(status.workers, []);
	assert.equal(clients.type, "clients_result");
	assert.deepEqual(clients.clients, []);
}
if (!["stop-opening", "checkout-stop"].includes(scenario)) assert.equal((await cli.request({ type: "shutdown" })).type, "ok");
await pending;
while (cli.connectionState !== "gone") await new Promise((resolve) => setTimeout(resolve, 10));
assert.ok(events.includes("daemon_shutdown"));
await cli.close();
if (scenario === "loopback") assert.equal(readState().pendingPairingTickets.length, 0);
if (scenario === "seed-archive") {
	const state = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
	state.worktrees[0].createdAt = 1;
	writeFileSync(statePath, JSON.stringify(parseVoltdState(state)));
}
if (scenario === "checkout") {
	// Reproduce the stranded binding: SQLite still records the real checkout cwd.
	const state = parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
	state.worktrees[0].sessionIds = [];
	delete state.worktrees[0].defaultSessionIds;
	writeFileSync(statePath, JSON.stringify(parseVoltdState(state)));
}
