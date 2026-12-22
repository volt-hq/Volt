/**
 * #1459: a daemon-hosted conversation keeps the subagents its `subagent` tool
 * ran open after they finished, so clients can view them, and an open
 * conversation holds a shared lock on its worktree. `worktree exit` closes the
 * conversation's own finished subagents in the worktree it leaves, those they
 * started included, and removes it. One that still runs, or that a client is
 * viewing, is not closed, and the worktree stays.
 *
 * #1481: that close waits for the subagent's `session_shutdown` handlers. When
 * one does not settle, `worktree exit` answers all the same, and says that the
 * worktree stays for a subagent that has not finished closing.
 *
 * #1480: when another conversation holds the worktree, the exit's result names
 * it, unless it is stored outside the default session directory: phones that
 * see the result do not list that conversation.
 */

import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FauxResponseFactory, type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ConversationOpenRequest, openDaemonConversation } from "../../../src/client/daemon-conversation.ts";
import { type ConversationObservation, ProtocolClient } from "../../../src/client/protocol-client.ts";
import { getDefaultSessionDir, SessionManager } from "../../../src/core/session-manager.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { holdShutdowns } from "../../fixtures/held-shutdown-extension.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";

const KEPT_FOR_SUBAGENT = "a subagent of this conversation is running there, or a client is viewing it";
const WAIT = { timeout: 20_000 };
/** Longer than `worktree exit` waits for a subagent to close. */
const EXIT_WAIT = { timeout: 40_000 };
const HELD_SHUTDOWN_EXTENSION_PATH = realpathSync.native(
	fileURLToPath(new URL("../../fixtures/held-shutdown-extension.ts", import.meta.url)),
);

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
		cwd,
		stdio: "ignore",
	});
}

interface Fixture {
	readonly harness: DaemonHarness;
	readonly client: ProtocolClient;
	/** The conversation the client is on. */
	readonly sessionId: string;
}

/** Open `target` in `cwd` from a TUI of its own, which stays attached until the test ends. */
async function openTui(
	harness: DaemonHarness,
	target: ConversationOpenRequest["target"],
	cwd: string,
	clientKey: string,
): Promise<Omit<Fixture, "harness">> {
	const { opened, transport } = await openDaemonConversation(await harness.connect("tui"), {
		target,
		spawn: { env: {}, config: {}, cwd, persist: true, session: {} },
		clientKey,
	});
	const client = new ProtocolClient();
	cleanups.push(() => client.stop());
	await client.connect(transport);
	return { client, sessionId: opened.sessionId };
}

/** A TUI's conversation a daemon worker hosts, in a workspace that is a Git repository. */
async function fixture(workerExtensions: readonly string[] = []): Promise<Fixture> {
	const harness = await createDaemonHarness({
		extensions: [createIrohDaemonService({ relayMode: "disabled" })],
		workerExtensions,
	});
	cleanups.push(() => harness.dispose());
	const workspace = harness.workspacePath;
	writeFileSync(join(workspace, "README.md"), "workspace\n");
	git(workspace, "init", "--initial-branch=main");
	git(workspace, "add", ".");
	git(workspace, "-c", "commit.gpgsign=false", "commit", "-m", "base");
	return { harness, ...(await openTui(harness, { kind: "new" }, workspace, "tui-1459")) };
}

function callTool(name: string, input: Parameters<typeof fauxToolCall>[1]): ReturnType<typeof fauxAssistantMessage> {
	return fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
}

const ENTER = callTool("worktree", { action: "enter", name: "work" });
const EXIT = callTool("worktree", { action: "exit" });

/** The confirmation token the subagent tool answered last in `context`. */
function confirmation(context: Parameters<FauxResponseFactory>[0]): string {
	const result = context.messages.findLast(
		(message) => message.role === "toolResult" && message.toolName === "subagent",
	);
	const token = /"confirm": "([^"]+)"/.exec(JSON.stringify(result?.content).replaceAll('\\"', '"'))?.[1];
	if (token === undefined) throw new Error("Expected a subagent spawn confirmation in the preflight result");
	return token;
}

/** The two calls that run a researcher: the first answers with a token, which the second confirms. */
function runResearcher(task: string): FauxResponseStep[] {
	const input = { agent: "researcher", task };
	return [
		callTool("subagent", input),
		(context) => callTool("subagent", { ...input, confirm: confirmation(context) }),
	];
}

/** The text of each message of `role` in what a client holds of a conversation. */
function texts(state: ProtocolClient["state"], role: "assistant" | "toolResult", toolName?: string): string[] {
	return state.entries.flatMap((entry) => {
		const message = entry.type === "message" ? entry.payload?.message : undefined;
		if (message?.role !== role) return [];
		if (message.role === "toolResult" && message.toolName !== toolName) return [];
		return [message.content.map((part) => ("text" in part ? part.text : "")).join("")];
	});
}

/** The path of the one managed worktree, which the conversation entered. */
async function worktreePath({ harness }: Fixture): Promise<string> {
	const listed = await harness.control.request({ type: "worktree_list", workspaceName: harness.workspaceName });
	if (listed.type !== "worktrees_result" || listed.worktrees.length !== 1) {
		throw new Error(`Expected one worktree: ${JSON.stringify(listed)}`);
	}
	return listed.worktrees[0]!.path;
}

/** The conversations the daemon's workers host. */
async function hostedSessions({ harness }: Fixture): Promise<string[]> {
	return ((await harness.status()).workers ?? []).flatMap((worker) => worker.sessionIds);
}

/** The conversation of the subagent the client's conversation ran. */
function subagentOf({ client }: Fixture): string {
	const work = [...client.state.work.values()].find((item) => item.kind === "subagent");
	if (work?.child === undefined) throw new Error("Expected the subagent's work record");
	return work.child.conversation;
}

/** Prompt `worktree exit`, and resolve with its result once the client has it. */
async function exitWorktree({ harness, client }: Fixture): Promise<string> {
	const before = texts(client.state, "toolResult", "worktree").length;
	harness.faux.setResponses([EXIT, fauxAssistantMessage("back home")]);
	await client.prompt("leave the worktree");
	await vi.waitFor(() => expect(texts(client.state, "toolResult", "worktree")).toHaveLength(before + 1), EXIT_WAIT);
	return texts(client.state, "toolResult", "worktree").at(-1)!;
}

async function ended(observation: ConversationObservation): Promise<void> {
	await vi.waitFor(() => expect(observation.ended).toBeDefined(), WAIT);
}

describe("#1459 worktree exit after a subagent ran in the worktree", () => {
	it("closes the finished subagents, nested ones too, and removes the worktree; their transcripts still open", async () => {
		const f = await fixture();
		f.harness.faux.setResponses([
			ENTER,
			...runResearcher("survey the workspace"),
			...runResearcher("read the README"),
			fauxAssistantMessage("nested result"),
			fauxAssistantMessage("subagent result"),
			fauxAssistantMessage("researched"),
		]);
		await f.client.promptAndWait("research in a worktree");
		expect(texts(f.client.state, "assistant").at(-1)).toBe("researched");
		const path = await worktreePath(f);
		expect(existsSync(path)).toBe(true);
		// Both finished, and the worker still hosts them.
		const subagent = subagentOf(f);
		const retained = (await hostedSessions(f)).filter((id) => id !== f.sessionId);
		expect(retained).toHaveLength(2);
		expect(retained).toContain(subagent);
		const nested = retained.find((id) => id !== subagent)!;

		const result = await exitWorktree(f);
		expect(result).toContain("Removed the worktree");
		expect(result).not.toContain("Kept the worktree");
		expect(existsSync(path)).toBe(false);
		expect(await hostedSessions(f)).toEqual([f.sessionId]);

		for (const [id, reply] of [
			[subagent, "subagent result"],
			[nested, "nested result"],
		] as const) {
			const observation = f.client.observe(id);
			await ended(observation);
			expect(observation.received).toBe(true);
			expect(observation.ended).toBe("closed");
			expect(texts(observation.state, "assistant").at(-1)).toBe(reply);
		}
	}, 120_000);

	it("keeps the worktree while a client is viewing a finished subagent, and removes it on the next exit after", async () => {
		const f = await fixture();
		f.harness.faux.setResponses([
			ENTER,
			...runResearcher("survey the workspace"),
			fauxAssistantMessage("subagent result"),
			fauxAssistantMessage("researched"),
		]);
		await f.client.promptAndWait("research in a worktree");
		const path = await worktreePath(f);
		const subagent = subagentOf(f);
		const observation = f.client.observe(subagent);
		await vi.waitFor(() => expect(observation.caughtUp).toBe(true), WAIT);

		const kept = await exitWorktree(f);
		expect(kept).toContain("Kept the worktree");
		expect(kept).toContain(KEPT_FOR_SUBAGENT);
		expect(existsSync(path)).toBe(true);
		expect(observation.ended).toBeUndefined();
		expect(await hostedSessions(f)).toContain(subagent);
		await f.client.waitForIdle();

		observation.stop();
		const removed = await exitWorktree(f);
		expect(removed).toMatch(/Removed the worktree .* it created earlier/);
		expect(existsSync(path)).toBe(false);
		expect(await hostedSessions(f)).toEqual([f.sessionId]);
	}, 120_000);

	it("keeps the worktree while a subagent runs there, which goes on to finish", async () => {
		const f = await fixture();
		f.harness.faux.setResponses([ENTER, fauxAssistantMessage("entered")]);
		await f.client.promptAndWait("work in a worktree");
		const path = await worktreePath(f);

		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		cleanups.push(async () => release.resolve());
		f.harness.faux.setResponses([
			async () => {
				started.resolve();
				await release.promise;
				return fauxAssistantMessage("late result");
			},
		]);
		const accepted = await f.client.intent("start_subagent", { agent: "researcher", prompt: "survey slowly" });
		const { workId, conversation: subagent } = accepted.result!;
		// The subagent took its response: the next ones are the conversation's.
		await started.promise;

		const kept = await exitWorktree(f);
		expect(kept).toContain("Kept the worktree");
		expect(kept).toContain(KEPT_FOR_SUBAGENT);
		expect(existsSync(path)).toBe(true);
		expect(await hostedSessions(f)).toContain(subagent);

		release.resolve();
		await vi.waitFor(() => expect(f.client.state.work.get(workId)?.outcome).toBe("completed"), WAIT);
		expect(await f.client.query("work_output", { workId })).toMatchObject({ text: "late result", final: true });
	}, 120_000);
});

describe("#1480 worktree exit while another conversation is open in the worktree", () => {
	const NAME = "Payroll migration";
	const FIRST_MESSAGE = "move the salary records";
	const UNNAMED = "a conversation in another session directory";

	it.each([
		{ store: "custom", name: NAME, holder: UNNAMED, hidden: [NAME, FIRST_MESSAGE] },
		{ store: "custom", name: undefined, holder: UNNAMED, hidden: [FIRST_MESSAGE] },
		{ store: "default", name: NAME, holder: `the conversation "${NAME}"`, hidden: [] },
	])(
		"says what holds the worktree ($store store, name: $name)",
		async ({ store, name, holder, hidden }) => {
			const f = await fixture();
			f.harness.faux.setResponses([ENTER, fauxAssistantMessage("entered")]);
			await f.client.promptAndWait("work in a worktree");
			const path = await worktreePath(f);

			const { agentDir } = f.harness;
			const sessionDir = store === "custom" ? join(agentDir, "custom-sessions") : getDefaultSessionDir(agentDir);
			const manager = await SessionManager.create(path, sessionDir);
			const sessionId = manager.getSessionId();
			await manager.logWriter.appendMessage({ role: "user", content: FIRST_MESSAGE, timestamp: Date.now() });
			if (name !== undefined) await manager.logWriter.appendSessionInfo(name);
			await manager.closePersistence();
			await openTui(f.harness, { kind: "session", sessionId, sessionDir }, path, "tui-1480");

			const kept = await exitWorktree(f);
			expect(kept).toContain("Kept the worktree");
			expect(kept).toContain(`${holder} is open there`);
			expect(existsSync(path)).toBe(true);
			// The result's text, its details and the card a phone shows are all in what a client holds.
			const entries = JSON.stringify(f.client.state.entries);
			expect(entries).toContain(`Kept ${JSON.stringify(path).slice(1, -1)}`);
			for (const text of hidden) expect(entries).not.toContain(text);
		},
		120_000,
	);
});

describe("#1481 worktree exit while a finished subagent does not close", () => {
	it("answers and keeps the worktree, and removes it on a later exit once the subagent closed", async () => {
		const f = await fixture([HELD_SHUTDOWN_EXTENSION_PATH]);
		f.harness.faux.setResponses([
			ENTER,
			...runResearcher("survey the workspace"),
			fauxAssistantMessage("subagent result"),
			fauxAssistantMessage("researched"),
		]);
		await f.client.promptAndWait("research in a worktree");
		const path = await worktreePath(f);
		const subagent = subagentOf(f);
		const release = holdShutdowns();
		cleanups.push(async () => release());

		const kept = await exitWorktree(f);
		expect(kept).toContain(`This conversation works in ${f.harness.workspacePath} again, where it started.`);
		expect(kept).toContain("Kept the worktree");
		expect(kept).toContain("a subagent of this conversation has not finished closing");
		expect(existsSync(path)).toBe(true);
		expect(await hostedSessions(f)).toContain(subagent);
		await f.client.waitForIdle();
		expect(texts(f.client.state, "assistant").at(-1)).toBe("back home");

		release();
		await vi.waitFor(async () => expect(await hostedSessions(f)).toEqual([f.sessionId]), WAIT);
		const removed = await exitWorktree(f);
		expect(removed).toMatch(/Removed the worktree .* it created earlier/);
		expect(existsSync(path)).toBe(false);
	}, 120_000);
});
