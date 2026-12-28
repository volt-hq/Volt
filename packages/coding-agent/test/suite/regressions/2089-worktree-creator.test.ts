import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDaemonConversation } from "../../../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import type { IrohRemoteWorkspaceWorktree } from "../../../src/core/remote/iroh/state.ts";
import type { WorktreeToolInput } from "../../../src/core/tools/worktree.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { gitFixture } from "../../utilities/git-fixture.ts";
import { createDaemonHarness } from "../daemon-harness.ts";
import { confirmation } from "../delegated-subagents.ts";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.unstubAllEnvs();
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

const repository = gitFixture((cwd) => {
	writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
	git(cwd, "init", "--initial-branch=main");
	git(cwd, "add", ".gitignore");
	git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--no-gpg-sign", "-m", "base");
});

const id = "same-id";
const unconfirmed = "Volt could not confirm this conversation created it";

async function fixture() {
	const h = await createDaemonHarness({ extensions: [createIrohDaemonService({ relayMode: "disabled" })] });
	cleanups.push(() => h.dispose());
	const { workspacePath: home, workspaceName, workers, services, agentDir } = h;
	vi.stubEnv("VOLT_CODING_AGENT_DIR", agentDir);
	repository(home);
	const stores = {
		default: services.workspaceSessions.sessionDir,
		custom: join(agentDir, "custom"),
		other: join(agentDir, "other"),
	};
	const records = () => services.stateManager.listWorktrees(workspaceName);
	let serial = 0;
	async function open(sessionDir?: string, resume = false) {
		const { opened, transport } = await openDaemonConversation(await h.connect("tui"), {
			target:
				sessionDir === undefined
					? { kind: "new" }
					: { kind: resume ? "session" : "new", sessionId: id, sessionDir },
			spawn: { cwd: home, persist: sessionDir !== undefined, env: {}, config: {}, session: {} },
			clientKey: `terminal-${++serial}`,
		});
		const client = new ProtocolClient();
		cleanups.push(() => client.stop());
		await client.connect(transport);
		const { sessionId } = opened;
		const host = workers.host(workspaceName, sessionId)!;
		const ref = workers.sessionRefOf(host.workerId, sessionId);
		if (sessionDir === undefined) expect(ref).toBeNull();
		else expect(ref).toMatchObject({ sessionId: id, sessionDirectory: sessionDir });
		async function tool(input: WorktreeToolInput) {
			const call = fauxToolCall("worktree", input);
			h.faux.setResponses([fauxAssistantMessage(call, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
			await client.promptAndWait(input.action);
			const result = client.state.entries.flatMap((entry) => {
				const message = entry.type === "message" ? entry.payload?.message : undefined;
				return message?.role === "toolResult" && message.toolCallId === call.id ? [message] : [];
			});
			expect(result).toMatchObject([{ toolName: "worktree", isError: false, details: { action: input.action } }]);
			if (input.action === "exit") expect(client.live.values.get("work_directory")).toMatchObject({ path: home });
			return result[0].details;
		}
		async function create(name: string) {
			const entered = await tool({ action: "enter", name });
			const record = (await records()).find((w) => w.id === name)!;
			expect(record).toMatchObject({ createdBySessionId: sessionId, createdBySessionRef: ref });
			expect(entered).toMatchObject({ path: record.path, created: true });
			return record;
		}
		async function close() {
			await client.stop();
			await workers.closeConversation(workspaceName, sessionId, "authority");
			expect(workers.hosts(workspaceName, sessionId)).toBe(false);
		}
		return { client, create, tool, close };
	}
	async function original(directory: string) {
		const creator = await open(directory);
		const record = await creator.create("original");
		mkdirSync(join(record.path, "node_modules"));
		writeFileSync(join(record.path, "node_modules", "dependency"), "installed");
		await creator.close();
		return record;
	}
	async function preserved(record: IrohRemoteWorkspaceWorktree) {
		expect(existsSync(record.path)).toBe(true);
		expect(readFileSync(join(record.path, "node_modules", "dependency"), "utf8")).toBe("installed");
		expect(git(home, "worktree", "list", "--porcelain")).toContain(`branch refs/heads/${record.branch}`);
		expect(await records()).toMatchObject([record]);
	}
	return { h, stores, home, records, open, original, preserved };
}

describe("#2089 worktree exit uses the hosted creator, not just the conversation ID", () => {
	for (const [from, to] of [
		["default", "custom"],
		["custom", "default"],
		["custom", "other"],
	] as const) {
		it.each(["home", "visit", "own"])(
			`${from} to ${to}: exits from %s without removing the original`,
			async (where) => {
				const f = await fixture();
				const original = await f.original(f.stores[from]);
				const visitor = await f.open(f.stores[to]);
				if (where === "visit") await visitor.tool({ action: "enter", path: original.path });
				const own = where === "own" ? await visitor.create("own") : undefined;
				const result = await visitor.tool({ action: "exit" });
				await f.preserved(original);
				expect(result).toEqual({
					action: "exit",
					path: f.home,
					removed: own !== undefined,
					...(where === "visit" ? { worktreeRoot: original.path, kept: unconfirmed } : {}),
					...(own ? { worktreeRoot: own.path } : {}),
				});
				if (own) expect(existsSync(own.path)).toBe(false);
			},
			60_000,
		);
	}

	it("keeps an older checkout when the actual creator resumes there but only its ID was recorded", async () => {
		const f = await fixture();
		const { createdBySessionRef: _ref, ...older } = await f.original(f.stores.default);
		await f.h.services.stateManager.upsertWorktree(older);
		const creator = await f.open(f.stores.default, true);
		expect(creator.client.live.values.get("work_directory")).toMatchObject({ path: older.path });
		expect(await creator.tool({ action: "exit" })).toEqual({
			action: "exit",
			path: f.home,
			worktreeRoot: older.path,
			removed: false,
			kept: unconfirmed,
		});
		await f.preserved(older);
		expect((await f.records())[0].createdBySessionRef).toBeUndefined();
	}, 60_000);

	it("does not close a namesake's finished subagent in a visited checkout", async () => {
		const f = await fixture();
		const original = await f.original(f.stores.custom);
		const visitor = await f.open(f.stores.default);
		await visitor.tool({ action: "enter", path: original.path });
		// The foreground tool leaves the finished child open for viewing; a detached run closes itself.
		const input = { agent: "researcher", task: "survey" };
		f.h.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("subagent", input), { stopReason: "toolUse" }),
			(context) =>
				fauxAssistantMessage(fauxToolCall("subagent", { ...input, confirm: confirmation(context) }), {
					stopReason: "toolUse",
				}),
			fauxAssistantMessage("researched"),
			fauxAssistantMessage("done"),
		]);
		await visitor.client.promptAndWait("research here");
		const work = [...visitor.client.state.work.values()].find((item) => item.kind === "subagent");
		expect(work?.outcome).toBe("completed");
		const { conversation } = work!.child!;
		expect(f.h.workers.hosts(f.h.workspaceName, conversation)).toBe(true);
		const result = await visitor.tool({ action: "exit" });
		expect(f.h.workers.hosts(f.h.workspaceName, conversation)).toBe(true);
		expect(result).toMatchObject({ removed: false, kept: unconfirmed });
		await f.preserved(original);
	}, 60_000);

	it.each(["original store", "alias", "in memory"])(
		"removes the creator's current and earlier checkouts (%s)",
		async (store) => {
			const f = await fixture();
			const directory = store === "in memory" ? undefined : f.stores.custom;
			let creator = await f.open(directory);
			const first = await creator.create("first");
			const second = await creator.create("second");
			if (directory) {
				await creator.close();
				// The private store directory itself must not be a link. Alias its parent.
				const alias = join(dirname(f.h.agentDir), "alias");
				if (store === "alias") symlinkSync(f.h.agentDir, alias, process.platform === "win32" ? "junction" : "dir");
				creator = await f.open(store === "alias" ? join(alias, "custom") : directory, true);
				expect(creator.client.live.values.get("work_directory")).toMatchObject({ path: second.path });
			}
			expect(await creator.tool({ action: "exit" })).toEqual({
				action: "exit",
				path: f.home,
				worktreeRoot: second.path,
				removed: true,
				others: [{ worktreeRoot: first.path, removed: true }],
			});
			expect(await f.records()).toEqual([]);
			for (const record of [first, second]) {
				expect(existsSync(record.path)).toBe(false);
				expect(git(f.home, "branch", "--list", record.branch)).toBe(record.branch);
			}
		},
		60_000,
	);
});
