/**
 * #1639: registering a second folder under a workspace's name moved the name
 * there without a word: the first folder was no longer registered, a
 * conversation open in it ended, and its worktrees were listed as missing. The
 * daemon refuses that now, unless the first folder is gone.
 *
 * #1669: `volt remote workspace add` without a name was refused with it, though
 * it could have picked a free name as `/remote` does.
 *
 * #1670: so was `volt remote pair` in a folder that no workspace contains, and
 * in a managed worktree it registered the checkout as a workspace of its own.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDaemonConversation } from "../../../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import type { ControlResponse, ControlWorktreeStatus } from "../../../src/daemon/control-protocol.ts";
import type { VoltdServiceExtension } from "../../../src/daemon/main.ts";
import { handleRemoteControlCommand } from "../../../src/daemon/remote-cli.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: "ignore" });
}

interface DaemonWithApi {
	harness: DaemonHarness;
	first: string;
	second: string;
	/** The workspaces a phone was paired with, in order. */
	paired: string[];
}

/** A daemon, and two folders called `api` beside its workspace; the first is a Git repository, registered as `api`. */
async function daemonWithApi(): Promise<DaemonWithApi> {
	const paired: string[] = [];
	/** Phone transport that is ready and pairs at once. Every other request reaches the daemon. */
	const phoneTransport: VoltdServiceExtension = () => ({
		statusExtras: () => ({ remoteTransport: { state: "ready" } }),
		handleRequest(connection, request) {
			if (request.type !== "pair_request") return false;
			paired.push(request.workspaceName);
			const requestId = "pairing";
			connection.send({ type: "pair_started", id: request.id, requestId });
			connection.send({ type: "pairing_progress", requestId, phase: "completed", clientNodeId: "phone" });
			return true;
		},
	});
	const harness = await createDaemonHarness({ extensions: [phoneTransport] });
	cleanups.push(() => harness.dispose());
	const [first, second] = ["work", "play"].map((parent) => {
		const path = join(dirname(harness.workspacePath), parent, "api");
		mkdirSync(path, { recursive: true });
		return realpathSync.native(path);
	});
	writeFileSync(join(first, "README.md"), "repository\n");
	git(first, "init", "-q", "--initial-branch=main");
	git(first, "add", "README.md");
	const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false"];
	git(first, ...identity, "commit", "-q", "-m", "base");
	expect(await register(harness, "api", first)).toMatchObject({ type: "ok" });
	return { harness, first, second, paired };
}

const register = (harness: DaemonHarness, name: string, path: string): Promise<ControlResponse> =>
	harness.control.request({ type: "workspace_register", name, path });

interface CommandResult {
	exitCode: typeof process.exitCode;
	printed: string;
}

/** Run `volt remote <args>` against the harness's daemon, in `folder` when it is given. */
async function remote(harness: DaemonHarness, args: string[], folder?: string): Promise<CommandResult> {
	const exitCode = process.exitCode;
	const cwd = process.cwd();
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	vi.stubEnv(ENV_AGENT_DIR, harness.agentDir);
	process.exitCode = 0;
	try {
		if (folder !== undefined) process.chdir(folder);
		await handleRemoteControlCommand(["remote", ...args]);
		return { exitCode: process.exitCode, printed: error.mock.calls.map((call) => call.join(" ")).join("\n") };
	} finally {
		process.chdir(cwd);
		process.exitCode = exitCode;
		vi.unstubAllEnvs();
		error.mockRestore();
	}
}

const workspaceAdd = (harness: DaemonHarness, path: string, name?: string): Promise<CommandResult> =>
	remote(harness, ["workspace", "add", path, ...(name === undefined ? [] : ["--name", name])]);

const pair = (harness: DaemonHarness, folder: string): Promise<CommandResult> => remote(harness, ["pair"], folder);

async function createWorktree(harness: DaemonHarness): Promise<void> {
	const created = await harness.control.request({
		type: "worktree_create",
		workspaceName: "api",
		worktreeName: "feature",
	});
	expect(created).toMatchObject({ type: "worktree_result" });
}

async function worktrees(harness: DaemonHarness): Promise<ControlWorktreeStatus[]> {
	const listed = await harness.control.request({ type: "worktree_list", workspaceName: "api" });
	if (listed.type !== "worktrees_result") throw new Error(`not listed: ${JSON.stringify(listed)}`);
	return listed.worktrees;
}

function assistantTexts(client: ProtocolClient): string[] {
	return client.state.entries.flatMap((entry) => {
		const message = entry.type === "message" ? entry.payload?.message : undefined;
		if (message?.role !== "assistant") return [];
		return [message.content.map((block) => ("text" in block ? block.text : "")).join("")];
	});
}

describe("#1639 registering a folder under a name another folder has", () => {
	it("is refused while that folder exists, whose conversation and worktree go on", async () => {
		const { harness, first, second } = await daemonWithApi();
		await createWorktree(harness);
		harness.faux.setResponses([fauxAssistantMessage("before"), fauxAssistantMessage("after")]);
		const { transport } = await openDaemonConversation(await harness.connect("tui"), {
			target: { kind: "new" },
			spawn: { env: {}, config: {}, cwd: first, persist: true, session: {} },
			clientKey: "tui-1639",
		});
		const client = new ProtocolClient();
		cleanups.push(() => client.stop());
		await client.connect(transport);
		await client.promptAndWait("first prompt");
		expect(assistantTexts(client)).toEqual(["before"]);
		const workerIds = async () => (await harness.status()).workers.map(({ workerId }) => workerId);
		const state = harness.services.state.getHostState();
		const hosting = await workerIds();
		expect(hosting).toHaveLength(1);

		const { exitCode, printed } = await workspaceAdd(harness, second, "api");
		expect(exitCode).toBe(1);
		expect(printed).toContain(first);
		expect(printed).toContain("volt remote workspace add <path> --name <name>");
		expect(printed).toContain("volt remote workspace remove api");
		expect(await register(harness, "api", second)).toMatchObject({ type: "error", code: "workspace_name_taken" });

		expect(harness.services.state.getHostState()).toEqual(state);
		expect(await worktrees(harness)).toMatchObject([{ id: "feature", available: true }]);
		expect(await workerIds()).toEqual(hosting);
		await client.promptAndWait("second prompt");
		expect(assistantTexts(client)).toEqual(["before", "after"]);
	}, 60_000);

	it("is refused when that folder cannot be read", async () => {
		const { harness, first, second } = await daemonWithApi();
		renameSync(first, join(dirname(first), "aside"));
		writeFileSync(first, "not a folder\n");
		const state = harness.services.state.getHostState();

		expect(await workspaceAdd(harness, second, "api")).toMatchObject({ exitCode: 1 });
		expect(await register(harness, "api", second)).toMatchObject({ type: "error", code: "workspace_name_taken" });
		expect(harness.services.state.getHostState()).toEqual(state);
	}, 60_000);

	it("names the command that frees a name with a space so that it can be copied", async () => {
		const { harness, first, second } = await daemonWithApi();
		await register(harness, "My Project", first);

		const { printed } = await workspaceAdd(harness, second, "My Project");
		expect(printed).toContain('volt remote workspace remove "My Project"');
	}, 60_000);

	it("is refused to one of two folders that ask for a free name at once", async () => {
		const { harness, first, second } = await daemonWithApi();
		const paths = [first, second];
		const { stateManager } = harness.services;
		const registering = vi.spyOn(stateManager, "upsertWorkspace");
		const { promise: released, resolve: release } = Promise.withResolvers<void>();
		cleanups.push(async () => release());
		// Another state change is under way until both requests wait for theirs.
		const changing = stateManager.runWorkspaceWorktreeLifecycle("api", async () => ({ result: await released }));
		const answering = Promise.all(paths.map((path) => register(harness, "free", path)));
		await vi.waitFor(() => expect(registering).toHaveBeenCalledTimes(2));
		release();
		await changing;

		const answers = await answering;
		const refused = answers.filter((answer) => answer.type !== "ok");
		expect(refused).toMatchObject([{ type: "error", code: "workspace_name_taken" }]);
		const registered = (await harness.status()).workspaces.filter(({ name }) => name === "free");
		expect(registered).toMatchObject([{ path: paths[answers.findIndex((answer) => answer.type === "ok")] }]);
	}, 60_000);

	it("moves the name and keeps its worktree records once that folder is gone", async () => {
		const { harness, first } = await daemonWithApi();
		await createWorktree(harness);
		const records = await harness.services.stateManager.listWorktrees("api");
		expect(records).toHaveLength(1);
		const moved = join(dirname(dirname(first)), "moved");
		renameSync(first, moved);

		expect(await workspaceAdd(harness, moved, "api")).toMatchObject({ exitCode: 0 });
		const registered = (await harness.status()).workspaces.filter(({ name }) => name === "api");
		expect(registered).toMatchObject([{ path: moved }]);
		expect(await harness.services.stateManager.listWorktrees("api")).toEqual(records);
	}, 60_000);

	it("changes nothing when that folder is the same one", async () => {
		const { harness, first } = await daemonWithApi();
		const state = harness.services.state.getHostState();

		expect(await workspaceAdd(harness, first, "api")).toMatchObject({ exitCode: 0 });
		expect(harness.services.state.getHostState()).toEqual(state);
	}, 60_000);
});

describe("#1669 workspace add", () => {
	it("gives a second folder of the same name a free name, which it keeps", async () => {
		const { harness, first, second } = await daemonWithApi();
		const added = { exitCode: 0, printed: `registered workspace: api-2 -> ${second}` };

		expect(await workspaceAdd(harness, second)).toEqual(added);
		const registered = (await harness.status()).workspaces.filter(({ path }) => path === first || path === second);
		expect(registered).toEqual([
			{ name: "api", path: first },
			{ name: "api-2", path: second },
		]);

		const state = harness.services.state.getHostState();
		expect(await workspaceAdd(harness, second)).toEqual(added);
		expect(harness.services.state.getHostState()).toEqual(state);
	}, 60_000);

	it("refuses a managed worktree, with and without a name", async () => {
		const { harness } = await daemonWithApi();
		await createWorktree(harness);
		const [{ path }] = await worktrees(harness);
		const state = harness.services.state.getHostState();

		for (const name of [undefined, "other"]) {
			const { exitCode, printed } = await workspaceAdd(harness, path, name);
			expect(exitCode).toBe(1);
			expect(printed).toContain("managed worktree feature");
			expect(printed).toContain("Use parent workspace api");
		}
		expect(harness.services.state.getHostState()).toEqual(state);
	}, 60_000);

	it("refuses to register or adopt a development checkout even through a directory alias", async () => {
		const { harness, first } = await daemonWithApi();
		const checkout = join(harness.agentDir, "dev", "worktrees", "repo", "group", "topic");
		git(first, "worktree", "add", "-q", checkout, "-b", "topic");
		const alias = join(dirname(first), "alias");
		symlinkSync(checkout, alias, "junction");
		mkdirSync(join(checkout, "src"));
		const state = harness.services.state.getHostState();
		const tui = await harness.connect("tui");
		for (const path of [checkout, alias]) {
			expect(await workspaceAdd(harness, join(path, "src"))).toMatchObject({ exitCode: 1 });
			expect(await register(harness, "other", path)).toMatchObject({ type: "error", code: "invalid_workspace" });
			expect(await harness.control.request({ type: "worktree_adopt", workspaceName: "api", path })).toMatchObject({
				type: "error",
				code: "invalid_working_directory",
			});
			const spawn = { cwd: join(path, "src"), persist: false, config: {}, env: {}, session: {} };
			expect(
				await tui.request({ type: "conversation_open", target: { kind: "new" }, spawn, clientKey: "test" }),
			).toMatchObject({ type: "error", code: "session_unavailable" });
		}
		expect(harness.services.state.getHostState()).toEqual(state);
	}, 60_000);

	it("shares a local-only folder under the name it has", async () => {
		const { harness, second } = await daemonWithApi();
		const inserted = harness.services.stateManager.insertWorkspace({
			name: "private",
			path: second,
			localOnly: true,
		});
		expect(await inserted).toBe(true);
		const registered = async () => (await harness.status()).workspaces.filter(({ path }) => path === second);
		expect(await registered()).toEqual([{ name: "private", path: second, localOnly: true }]);

		expect(await workspaceAdd(harness, second)).toEqual({
			exitCode: 0,
			printed: `registered workspace: private -> ${second}`,
		});
		expect(await registered()).toEqual([{ name: "private", path: second }]);
	}, 60_000);
});

describe("#1670 pair", () => {
	it("registers a second folder of the same name under a free name, and pairs with that", async () => {
		const { harness, first, second, paired } = await daemonWithApi();

		expect(await pair(harness, second)).toEqual({
			exitCode: 0,
			printed: `registered workspace: api-2 -> ${second}\npaired: phone`,
		});
		expect(paired).toEqual(["api-2"]);
		const registered = (await harness.status()).workspaces.filter(({ path }) => path === first || path === second);
		expect(registered).toEqual([
			{ name: "api", path: first },
			{ name: "api-2", path: second },
		]);

		const state = harness.services.state.getHostState();
		expect(await pair(harness, second)).toEqual({ exitCode: 0, printed: "paired: phone" });
		expect(paired).toEqual(["api-2", "api-2"]);
		expect(harness.services.state.getHostState()).toEqual(state);
	}, 60_000);

	it("refuses a managed worktree that no workspace contains, and closes its connection", async () => {
		const { harness, paired } = await daemonWithApi();
		await createWorktree(harness);
		const [{ path }] = await worktrees(harness);
		const state = harness.services.state.getHostState();
		const connections = harness.services.controlServer.connections().length;

		const { exitCode, printed } = await pair(harness, path);
		expect(exitCode).toBe(1);
		expect(printed).toMatch(/^Error: workspace register: /);
		expect(printed).toContain("managed worktree feature");
		expect(printed).toContain("Use parent workspace api");
		expect(paired).toEqual([]);
		expect(harness.services.state.getHostState()).toEqual(state);
		await vi.waitFor(() => expect(harness.services.controlServer.connections()).toHaveLength(connections));
	}, 60_000);

	it("pairs with the workspace that contains the folder, also in a worktree adopted inside it", async () => {
		const { harness, first, paired } = await daemonWithApi();
		const subfolder = join(first, "src");
		mkdirSync(subfolder);
		const checkout = join(first, "adopted");
		git(first, "worktree", "add", "-q", checkout, "-b", "adopted");
		const adopted = await harness.control.request({ type: "worktree_adopt", workspaceName: "api", path: checkout });
		expect(adopted).toMatchObject({ type: "worktree_result" });
		const state = harness.services.state.getHostState();

		for (const folder of [subfolder, checkout]) {
			expect(await pair(harness, folder)).toEqual({ exitCode: 0, printed: "paired: phone" });
		}
		expect(paired).toEqual(["api", "api"]);
		expect(harness.services.state.getHostState()).toEqual(state);
	}, 60_000);
});
