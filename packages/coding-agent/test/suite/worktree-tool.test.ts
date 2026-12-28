/**
 * The `worktree` tool: the agent moves the conversation's work into a Git
 * worktree of its repository and back. Its built-in tools, shell commands,
 * and Git context follow; its project (instructions, settings, extensions,
 * trust) and system prompt stay with the directory it started in.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import type { LiveValue } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentSessionFromServices, createAgentSessionServices } from "../../src/core/agent-session-services.ts";
import { GitContextObservationBinding } from "../../src/core/git-context-provider.ts";
import type { ConversationFactory } from "../../src/core/host/hosted-conversation.ts";
import { feedLiveState } from "../../src/core/host/live-feed.ts";
import type { ResourceLoader } from "../../src/core/resource-loader.ts";
import { SessionClientInputs } from "../../src/core/session/client-inputs.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createSyntheticSourceInfo } from "../../src/core/source-info.ts";
import type { SubagentDefinition } from "../../src/core/subagents/index.ts";
import { SubagentManager } from "../../src/core/subagents/manager.ts";
import type { BashOperations } from "../../src/core/tools/bash.ts";
import * as nativeTools from "../../src/core/tools/index.ts";
import { WORK_DIRECTORY_ENTRY_TYPE } from "../../src/core/work-directory.ts";
import type { ControlWorktreeStatus } from "../../src/daemon/control-protocol.ts";
import {
	closeLocalSessionManager,
	restoreLocalSessionWorktree,
	type SessionWorktreeCreateOptions,
	type SessionWorktreeDaemon,
} from "../../src/daemon/session-worktree.ts";
import { isWorktreeLocked, tryAcquireWorktreeLock } from "../../src/daemon/worktree-lock.ts";
import { getWorktreesRoot } from "../../src/daemon/worktree-manager.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const harnesses: Harness[] = [];
const directories: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	// Newest first: a reopened session holds the log an earlier harness rereads.
	for (const harness of harnesses.splice(0).reverse()) await harness.cleanup();
	// Asynchronously, so handles Windows closes on the event loop (watchers, exited Git processes) are released.
	for (const directory of directories.splice(0)) {
		await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
	}
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Volt Test",
			GIT_AUTHOR_EMAIL: "test@volt.invalid",
			GIT_COMMITTER_NAME: "Volt Test",
			GIT_COMMITTER_EMAIL: "test@volt.invalid",
		},
	}).trim();
}

/** A repository on `main` with a `packages/app` folder, and a worktree of it on `feature` holding a marker file. */
function repository(): { home: string; worktree: string; root: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "volt-wt-")));
	directories.push(root);
	const home = join(root, "repo");
	mkdirSync(join(home, "packages", "app"), { recursive: true });
	git(home, "init", "-q", "-b", "main");
	git(home, "config", "core.autocrlf", "false");
	writeFileSync(join(home, "README.md"), "home\n");
	writeFileSync(join(home, "packages", "app", "index.ts"), "export {};\n");
	git(home, "add", ".");
	git(home, "commit", "-q", "-m", "init");
	const worktree = join(root, "repo-feature");
	git(home, "worktree", "add", "-q", "-b", "feature", worktree);
	writeFileSync(join(worktree, "MARKER.txt"), "only in the worktree\n");
	writeFileSync(join(worktree, "AGENTS.md"), "WORKTREE-ONLY-INSTRUCTIONS\n");
	return { home, worktree, root };
}

/**
 * A daemon route that checks managed worktrees out under `root` with Git, records the conversation
 * that created each, removes one only while it is clean, as the daemon refuses a checkout with
 * changes, and restores the checkout of one it no longer has on disk, as it does an archived one.
 */
function fakeDaemon(
	home: string,
	root: string,
): SessionWorktreeDaemon & { created: SessionWorktreeCreateOptions[]; removed: string[]; restored: string[] } {
	const created: SessionWorktreeCreateOptions[] = [];
	const removed: string[] = [];
	const restored: string[] = [];
	const worktrees = new Map<string, ControlWorktreeStatus>();
	return {
		created,
		removed,
		restored,
		restore: async (_sessionRef, cwd) => {
			const worktree = [...worktrees.values()].find((candidate) => cwd.startsWith(candidate.path));
			if (worktree !== undefined && !existsSync(worktree.path)) {
				git(home, "worktree", "add", "-q", worktree.path, worktree.branch);
				restored.push(worktree.id);
			}
			return async () => undefined;
		},
		create: async (_cwd, options) => {
			created.push(options);
			const id = options.name ?? `wt-${created.length}`;
			const branch = options.branch ?? `volt/${id}`;
			const path = join(root, id);
			git(home, "worktree", "add", "-q", "-b", branch, path);
			const status: ControlWorktreeStatus = {
				id,
				workspaceName: "repo",
				path,
				branch,
				baseRef: "main",
				createdAt: 1,
				sessionIds: [],
				...(options.sessionId === undefined ? {} : { createdBySessionId: options.sessionId }),
			};
			worktrees.set(id, status);
			return status;
		},
		list: async () =>
			[...worktrees.values()].map((worktree) => ({ ...worktree, available: existsSync(worktree.path) })),
		async listCreated(cwd, sessionId) {
			return (await this.list!(cwd)).filter((worktree) => worktree.createdBySessionId === sessionId);
		},
		removeCreated: async (_cwd, id, sessionId) => {
			if (worktrees.get(id)?.createdBySessionId !== sessionId) throw new Error("not the creator");
			const path = worktrees.get(id)?.path;
			if (path === undefined) throw new Error(`unknown worktree ${id}`);
			if (git(path, "status", "--porcelain") !== "") throw new Error("checkout has changes");
			git(home, "worktree", "remove", path);
			worktrees.delete(id);
			removed.push(id);
		},
	};
}

/** Shell operations whose commands run until `finish` is called, recording the directory each ran in. */
function waitingShell(): { operations: BashOperations; cwds: string[]; started: Promise<void>; finish: () => void } {
	const cwds: string[] = [];
	let markStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const operations: BashOperations = {
		exec: async (_command, cwd, options) => {
			cwds.push(cwd);
			markStarted();
			await new Promise<void>((resolve) => {
				void finished.then(resolve);
				options.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return { exitCode: 0 };
		},
	};
	return { operations, cwds, started, finish };
}

/** The native bash tool runs its commands with `operations`; every other definition stays native. */
function useShell(operations: BashOperations): void {
	const createDefinitions = nativeTools.createAllToolDefinitions;
	vi.spyOn(nativeTools, "createAllToolDefinitions").mockImplementation((cwd, options) =>
		createDefinitions(cwd, { ...options, bash: { ...options?.bash, operations } }),
	);
}

async function harnessIn(cwd: string, options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness({ cwd, ...options });
	harnesses.push(harness);
	return harness;
}

const researcher: SubagentDefinition = {
	name: "researcher",
	description: "Research the task",
	systemPrompt: "Research the task.",
	source: "user",
	sourceInfo: createSyntheticSourceInfo(join(tmpdir(), "researcher.md"), { source: "local", scope: "user" }),
	filePath: join(tmpdir(), "researcher.md"),
};

function subagentResources(): ResourceLoader {
	return {
		...createTestResourceLoader({ systemPrompt: "You are a test assistant." }),
		getSubagents: () => ({ definitions: [researcher], diagnostics: [] }),
	};
}

/** A child response that runs until the child's run is aborted. */
const runsUntilStopped: FauxResponseStep = async (_context, options) => {
	const signal = options?.signal;
	await new Promise<void>((resolve) => {
		if (signal?.aborted) resolve();
		signal?.addEventListener("abort", () => resolve(), { once: true });
	});
	return fauxAssistantMessage("", { stopReason: "aborted" });
};

interface SubagentRuntime {
	readonly parent: Harness;
	readonly manager: SubagentManager;
	/** Where each child conversation the manager opened runs, and the project it loads when that is elsewhere. */
	readonly opened: Array<{ cwd: string; projectCwd?: string }>;
	/** How many model requests the children made. */
	readonly childRequests: () => number;
}

/** One process: the parent conversation over `parentLog` in `home`, its subagent manager, and real children. */
async function openSubagentRuntime(
	home: string,
	parentLog: SessionManager,
	childResponses: FauxResponseStep[],
): Promise<SubagentRuntime> {
	const opened: Array<{ cwd: string; projectCwd?: string }> = [];
	let requests = 0;
	const createRuntime: ConversationFactory = async ({ cwd, projectCwd, sessionManager }) => {
		opened.push({ cwd, ...(projectCwd === undefined ? {} : { projectCwd }) });
		const child = await createHarness({ settings: { lsp: { enabled: false }, retry: { enabled: false } } });
		harnesses.push(child);
		child.setResponses(
			childResponses.map((step): FauxResponseStep => {
				return async (context, options, state, model) => {
					requests += 1;
					return typeof step === "function" ? await step(context, options, state, model) : step;
				};
			}),
		);
		const services = await createAgentSessionServices({
			cwd,
			agentDir: child.tempDir,
			authStorage: child.authStorage,
			resourceLoaderOptions: {
				noExtensions: true,
				noSkills: true,
				noPromptTemplates: true,
				noThemes: true,
				noContextFiles: true,
			},
		});
		services.modelRegistry.client.registerProvider(child.faux);
		services.settingsManager.applyOverrides({ lsp: { enabled: false }, retry: { enabled: false } });
		const created = await createAgentSessionFromServices({
			services,
			sessionManager,
			model: child.getModel(),
			noTools: "all",
		});
		return { ...created, services, diagnostics: services.diagnostics };
	};
	const manager = new SubagentManager({
		createRuntime,
		cwd: home,
		agentDir: home,
		resourceLoader: subagentResources(),
		parentSessionManager: parentLog,
	});
	const parent = await harnessIn(home, {
		sessionManager: parentLog,
		subagentToolManager: manager,
		resourceLoader: subagentResources(),
		settings: { lsp: { enabled: false }, compaction: { enabled: false }, retry: { enabled: false } },
	});
	return { parent, manager, opened, childRequests: () => requests };
}

/** A persisted parent conversation in `home`; the children it starts are persisted beside it. */
async function createParentLog(home: string, root: string): Promise<SessionManager> {
	const sessionDir = join(root, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	return await SessionManager.create(home, sessionDir);
}

/** Close the parent's runtime: the subagent it runs stops, and stays open in its log to resume. */
async function closeParent(runtime: SubagentRuntime): Promise<void> {
	runtime.parent.session.dispose();
	await runtime.parent.session.waitForClosed();
}

async function moveParent(runtime: SubagentRuntime, args: { action: "enter" | "exit"; path?: string }): Promise<void> {
	runtime.parent.setResponses([
		fauxAssistantMessage(fauxToolCall("worktree", args), { stopReason: "toolUse" }),
		fauxAssistantMessage("moved"),
	]);
	await runtime.parent.session.prompt("move");
}

async function resumeAndFinish(runtime: SubagentRuntime, workId: string): Promise<void> {
	await runtime.parent.session.work.resume(workId);
	await vi.waitFor(() => expect(runtime.parent.session.work.get(workId)?.outcome).toBe("completed"), {
		timeout: 10_000,
	});
}

function toolResults(harness: Harness): Array<{ toolName: string; text: string; isError: boolean }> {
	return harness.session.messages.flatMap((message) =>
		message.role === "toolResult"
			? [{ toolName: message.toolName, text: getMessageText(message), isError: message.isError }]
			: [],
	);
}

/** What an enter result says when another conversation uses the worktree too. */
const SHARED_NOTICE = "Another conversation, for example a pull request review, is using this worktree too";

describe("worktree tool", () => {
	it("moves the conversation's tools into an existing worktree within the same turn, keeping its system prompt", async () => {
		const { home, worktree } = repository();
		const harness = await harnessIn(home);
		const systemPrompt = harness.session.systemPrompt;
		// The model learns to move instead of prefixing commands with cd.
		const guidelines = harness.session.getAllTools().find((tool) => tool.name === "worktree")?.promptGuidelines;
		expect(guidelines?.join("\n")).toContain(
			"use worktree enter (with path for an existing one) instead of git worktree add",
		);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: "../repo-feature" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("bash", { command: "git branch --show-current" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("read", { path: "MARKER.txt" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("work in the feature worktree");

		const [entered, branch, marker] = toolResults(harness);
		expect(entered).toMatchObject({ toolName: "worktree", isError: false });
		expect(entered?.text).toContain(`now works in ${worktree} (branch feature)`);
		expect(entered?.text).toContain(
			"Project instructions (AGENTS.md), settings, permissions, extensions, and trust stay",
		);
		expect(branch).toMatchObject({ toolName: "bash", isError: false });
		expect(branch?.text.trim()).toBe("feature");
		expect(marker).toMatchObject({ toolName: "read", isError: false });
		expect(marker?.text).toContain("only in the worktree");
		expect(harness.session.workDirectory).toBe(worktree);
		// The prompt names the starting directory and loads none of the worktree's instructions.
		expect(harness.session.systemPrompt).toBe(systemPrompt);
		expect(harness.session.systemPrompt).not.toContain("WORKTREE-ONLY-INSTRUCTIONS");
	});

	it("reports the worktree's branch as the conversation's Git context", async () => {
		const { home, worktree } = repository();
		const harness = await harnessIn(home);
		const branches: Array<string | undefined> = [];
		harness.session.subscribe((event) => {
			if (event.type !== "git_context_changed") return;
			const head = event.gitContext?.head;
			branches.push(head?.kind === "branch" ? head.name : undefined);
		});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("enter");
		const observed = await harness.session.gitContext.refresh();

		const head = observed.gitContext?.head;
		expect(head?.kind === "branch" ? head.name : undefined).toBe("feature");
		expect(branches).toContain("feature");
	});

	it("moves what observers hold on the conversation's Git context into the worktree with it", async () => {
		const { home, worktree } = repository();
		const harness = await harnessIn(home);
		const branches: Array<string | undefined> = [];
		// Bound once, as the daemon worker binds the branch it reports for a hosted conversation.
		const binding = new GitContextObservationBinding(
			(observation) => {
				if (observation.status !== "definitive") return;
				const head = observation.gitContext?.head;
				branches.push(head?.kind === "branch" ? head.name : undefined);
			},
			{ monitor: true },
		);
		binding.bind(harness.session.gitContext);
		try {
			await harness.session.gitContext.refresh();
			expect(branches.at(-1)).toBe("main");
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("enter");
			await harness.session.gitContext.refresh();

			expect(branches.at(-1)).toBe("feature");
		} finally {
			binding.dispose();
		}
	});

	it("refuses a directory of another repository and leaves the conversation where it works", async () => {
		const { home } = repository();
		const { home: other } = repository();
		const harness = await harnessIn(home);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: other }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("enter the other repository");

		const [refused] = toolResults(harness);
		expect(refused).toMatchObject({ toolName: "worktree", isError: true });
		expect(refused?.text).toContain(`${other} is not a worktree of the repository at ${home}`);
		expect(harness.session.workDirectory).toBe(home);
	});

	it("is not offered in Plan mode, since it changes where the conversation writes", async () => {
		const { home } = repository();
		const harness = await harnessIn(home);
		expect(harness.session.getActiveToolNames()).toContain("worktree");

		await harness.session.setAgentMode("plan");

		expect(harness.session.getActiveToolNames()).not.toContain("worktree");
	});

	it("holds the worktree against removal while it works there, until it closes", async () => {
		const { home, worktree } = repository();
		const harness = await harnessIn(home);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("enter");

		// Removal takes the exclusive lock, which the conversation's shared one excludes.
		expect(tryAcquireWorktreeLock(harness.tempDir, worktree, false)).toBeUndefined();
		harness.session.dispose();
		await harness.session.waitForClosed();
		const removal = tryAcquireWorktreeLock(harness.tempDir, worktree, false);
		expect(removal).toBeDefined();
		removal?.close();
	});

	it("works in the recorded worktree again when the conversation reopens, and follows tree navigation", async () => {
		const { home, worktree } = repository();
		const harness = await harnessIn(home, { log: "sqlite" });
		harness.setResponses([
			fauxAssistantMessage("ready"),
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage("entered"),
		]);
		await harness.session.prompt("start");
		const beforeEnter = harness.sessionManager.getLeafId()!;
		await harness.session.prompt("enter");
		const ref = harness.session.sessionRef!;
		harness.session.dispose();
		await harness.session.waitForClosed();

		const reopened = await harnessIn(home, { sessionManager: await SessionManager.open(ref) });
		expect(reopened.session.workDirectory).toBe(worktree);
		reopened.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: "git branch --show-current" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await reopened.session.prompt("where");
		expect(toolResults(reopened).at(-1)?.text.trim()).toBe("feature");

		// Before the move, the branch recorded no worktree: the conversation works at home there.
		await reopened.session.navigateTree(beforeEnter);
		expect(reopened.session.workDirectory).toBe(home);
	});

	it("releases the recorded worktree when the reopened conversation fails to open after moving there", async () => {
		const { home, worktree } = repository();
		const harness = await harnessIn(home, { log: "sqlite" });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage("entered"),
		]);
		await harness.session.prompt("enter");
		const ref = harness.session.sessionRef!;
		harness.session.dispose();
		await harness.session.waitForClosed();
		const agentDir = harness.tempDir;
		const failure = new Error("injected failure after the worktree is restored");
		let lockedAtFailure: boolean | undefined;
		vi.spyOn(SessionClientInputs.prototype, "publishQueue").mockImplementationOnce(() => {
			const removal = tryAcquireWorktreeLock(agentDir, worktree, false);
			lockedAtFailure = removal === undefined;
			removal?.close();
			throw failure;
		});

		await expect(harnessIn(home, { agentDir, sessionManager: await SessionManager.open(ref) })).rejects.toBe(failure);

		// The failed open had locked the worktree it restored, and unlocked it as it failed.
		expect(lockedAtFailure).toBe(true);
		const removal = tryAcquireWorktreeLock(agentDir, worktree, false);
		expect(removal).toBeDefined();
		removal?.close();
	});

	it("works at home again, and says so, when the recorded worktree is gone on reopen", async () => {
		const { home, worktree } = repository();
		const harness = await harnessIn(home, { log: "sqlite" });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage("entered"),
		]);
		await harness.session.prompt("enter");
		const ref = harness.session.sessionRef!;
		harness.session.dispose();
		await harness.session.waitForClosed();
		git(home, "worktree", "remove", "--force", worktree);

		const reopened = await harnessIn(home, { sessionManager: await SessionManager.open(ref) });

		expect(reopened.session.workDirectory).toBe(home);
		const notice = reopened.session.messages.at(-1);
		expect(notice).toMatchObject({ role: "custom", customType: "worktree", display: true });
		expect(getMessageText(notice)).toContain(`worked in the worktree ${worktree}, but it no longer exists`);
		expect(getMessageText(notice)).toContain(`It works in ${home} again`);
	});

	it("warns when a change meant for the worktree lands in the home checkout", async () => {
		const { home, worktree } = repository();
		const harness = await harnessIn(home);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("write", { path: "notes.txt", content: "worktree\n" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("write", { path: join(home, "notes.txt"), content: "home\n" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("write notes");

		const [, inWorktree, inHome] = toolResults(harness);
		expect(inWorktree?.text).not.toContain("Warning");
		expect(inHome?.text).toContain(
			`Warning: ${join(home, "notes.txt")} is in the checkout this conversation started in (${home}), not in the worktree it works in (${worktree}).`,
		);
	});

	it("keeps the declaring write's origin on late diagnostics in a linked worktree", async () => {
		const { home, worktree } = repository();
		const server = join(__dirname, "..", "fixtures", "fake-lsp-server.mjs");
		const harness = await harnessIn(home, {
			settings: {
				lsp: {
					enabled: true,
					inlineDiagnosticsMs: 0,
					servers: {
						fake: {
							command: [process.execPath, server, "--delay", "200"],
							fileExtensions: [".foo"],
							rootMarkers: [],
						},
					},
				},
			},
		});
		const write = fauxToolCall("write", { path: "a.foo", content: "ERROR" });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("read", { path: "MARKER.txt" }), write], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
			fauxAssistantMessage("noted"),
		]);

		await harness.session.prompt("write in the worktree");
		expect(readFileSync(join(worktree, "a.foo"), "utf8")).toBe("ERROR");
		const owner = harness.sessionManager
			.getEntries()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "assistant" &&
					entry.message.content.some((block) => block.type === "toolCall" && block.id === write.id),
			);
		if (!owner) throw new Error("Missing assistant entry for write");
		const report = await vi.waitUntil(
			() =>
				harness.session.messages.find(
					(message) => message.role === "custom" && message.customType === "lsp_diagnostics",
				),
			{ timeout: 15_000 },
		);
		await harness.session.waitForIdle();
		expect(getMessageText(report)).toContain("found ERROR on line 1");
		expect(report).toMatchObject({
			details: { toolCallId: write.id, origin: { assistantEntryId: owner.id, toolCallIndex: 1 } },
		});
	});

	it("does not take the conversation's own work in a worktree for another conversation's", async () => {
		const { home, worktree } = repository();
		const shell = waitingShell();
		useShell(shell.operations);
		const harness = await harnessIn(home);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			// Only the lock of the conversation itself is on the worktree here.
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: join("packages", "app") }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("bash", { command: "npm test", background: true }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
			// Only its background job keeps the lock here.
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("test the app in the worktree, leave, and come back");

		await shell.started;
		expect(shell.cwds).toEqual([join(worktree, "packages", "app")]);
		const entered = toolResults(harness).filter((result) => result.text.includes("now works in"));
		expect(entered.map((result) => result.isError)).toEqual([false, false, false]);
		for (const result of entered) expect(result.text).not.toContain(SHARED_NOTICE);
		expect(harness.session.workDirectory).toBe(worktree);

		shell.finish();
		await harness.session.work.waitForIdle();
	});

	it("refuses a move called beside other tools, which still run where the conversation works", async () => {
		const { home, worktree } = repository();
		const harness = await harnessIn(home);
		const guidelines = harness.session.getAllTools().find((tool) => tool.name === "worktree")?.promptGuidelines;
		expect(guidelines?.join("\n")).toContain("Call worktree on its own");
		harness.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("worktree", { action: "enter", path: worktree }),
					fauxToolCall("write", { path: "notes.txt", content: "beside\n" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("move and write");

		const [refused, wrote, entered] = toolResults(harness);
		expect(refused).toMatchObject({ toolName: "worktree", isError: true });
		expect(refused?.text).toContain("worktree must be the only tool call in its message");
		// The sibling ran at home, where the conversation still worked, as the model expected when it wrote it.
		expect(wrote).toMatchObject({ toolName: "write", isError: false });
		expect(readFileSync(join(home, "notes.txt"), "utf8")).toBe("beside\n");
		expect(existsSync(join(worktree, "notes.txt"))).toBe(false);
		expect(entered).toMatchObject({ toolName: "worktree", isError: false });
		expect(harness.session.workDirectory).toBe(worktree);
	});

	describe("managed worktrees", () => {
		it("creates one through the daemon, works there, and removes it on exit while it is clean", async () => {
			const { home, root } = repository();
			const daemon = fakeDaemon(home, join(root, "managed"));
			const harness = await harnessIn(home, { worktreeDaemon: daemon });
			const worktree = join(root, "managed", "fix-login");
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "fix-login", baseRef: "main" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("bash", { command: "git branch --show-current" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("fix it in a new worktree");

			const [entered, branch, exited] = toolResults(harness);
			// The daemon records the conversation as the worktree's creator.
			expect(daemon.created).toEqual([{ name: "fix-login", baseRef: "main", sessionId: harness.session.sessionId }]);
			expect(entered?.text).toContain(`Created a managed worktree. This conversation now works in ${worktree}`);
			expect(branch?.text.trim()).toBe("volt/fix-login");
			expect(exited?.text).toContain(`Removed the worktree ${worktree} (its branch is kept).`);
			expect(daemon.removed).toEqual(["fix-login"]);
			expect(harness.session.workDirectory).toBe(home);
		});

		it("keeps a worktree with changes, or one kept on request", async () => {
			const { home, root } = repository();
			const daemon = fakeDaemon(home, join(root, "managed"));
			const harness = await harnessIn(home, { worktreeDaemon: daemon });
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "dirty" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("write", { path: "change.txt", content: "work\n" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "kept" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("worktree", { action: "exit", keep: true }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("work and leave");

			const exits = toolResults(harness).filter((result) => result.text.includes("again, where it started"));
			expect(exits[0]?.text).toContain("the daemon refused to remove it (checkout has changes)");
			expect(exits[1]?.text).toContain("keep was requested");
			expect(daemon.removed).toEqual([]);
		});

		it("keeps a worktree a background job still runs in, locked until the job finishes", async () => {
			const { home, root } = repository();
			const daemon = fakeDaemon(home, join(root, "managed"));
			const shell = waitingShell();
			useShell(shell.operations);
			const harness = await harnessIn(home, { worktreeDaemon: daemon });
			const worktree = join(root, "managed", "busy");
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "busy" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("bash", { command: "npm test", background: true }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("test it in a new worktree, then leave");

			await shell.started;
			expect(shell.cwds).toEqual([worktree]);
			const exited = toolResults(harness).at(-1);
			expect(exited?.text).toContain(
				`Kept the worktree ${worktree}: a command or background job of this conversation still runs there.`,
			);
			expect(daemon.removed).toEqual([]);
			expect(harness.session.workDirectory).toBe(home);
			// The conversation left, but the job still holds the worktree against removal.
			expect(tryAcquireWorktreeLock(harness.tempDir, worktree, false)).toBeUndefined();

			shell.finish();
			await harness.session.work.waitForIdle();
			const removal = tryAcquireWorktreeLock(harness.tempDir, worktree, false);
			expect(removal).toBeDefined();
			removal?.close();
		});

		it("keeps a worktree a ! command still runs in, locked until the command finishes", async () => {
			const { home, root } = repository();
			const daemon = fakeDaemon(home, join(root, "managed"));
			const shell = waitingShell();
			const harness = await harnessIn(home, { worktreeDaemon: daemon });
			const worktree = join(root, "managed", "busy");
			let command: Promise<unknown> | undefined;
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "busy" }), {
					stopReason: "toolUse",
				}),
				// The user runs a command in the worktree while the turn goes on, and the agent leaves meanwhile.
				async () => {
					command = harness.session.runUserBash("npm run dev", { operations: shell.operations });
					await shell.started;
					return fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" });
				},
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("work in a new worktree, then leave");

			expect(shell.cwds).toEqual([worktree]);
			expect(toolResults(harness).at(-1)?.text).toContain(
				"a command or background job of this conversation still runs there",
			);
			expect(daemon.removed).toEqual([]);
			expect(tryAcquireWorktreeLock(harness.tempDir, worktree, false)).toBeUndefined();

			shell.finish();
			await command;
			const removal = tryAcquireWorktreeLock(harness.tempDir, worktree, false);
			expect(removal).toBeDefined();
			removal?.close();
		});

		it("keeps the worktree it created when it moves to another, and removes both on exit", async () => {
			const { home, root } = repository();
			const daemon = fakeDaemon(home, join(root, "managed"));
			const harness = await harnessIn(home, { worktreeDaemon: daemon });
			const first = join(root, "managed", "first");
			const second = join(root, "managed", "second");
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "first" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "second" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("moved"),
			]);
			await harness.session.prompt("work in one worktree, then another");

			// Moving on deleted nothing.
			expect(harness.session.workDirectory).toBe(second);
			expect(existsSync(first)).toBe(true);
			expect(daemon.removed).toEqual([]);

			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("leave");

			const exited = toolResults(harness).at(-1);
			expect(exited?.text).toContain(`Removed the worktree ${second} (its branch is kept).`);
			expect(exited?.text).toContain(`Removed the worktree ${first} it created earlier (its branch is kept).`);
			expect(daemon.removed.toSorted()).toEqual(["first", "second"]);
			expect(harness.session.workDirectory).toBe(home);
		});

		it("works in the worktree it created again when the daemon archived it while the conversation was closed", async () => {
			const { home, root } = repository();
			const daemon = fakeDaemon(home, join(root, "managed"));
			const worktree = join(root, "managed", "parked");
			const harness = await harnessIn(home, { log: "sqlite", worktreeDaemon: daemon });
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "parked" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("entered"),
			]);
			await harness.session.prompt("enter");
			const ref = harness.session.sessionRef!;
			harness.session.dispose();
			await harness.session.waitForClosed();
			// The daemon reclaimed the clean checkout of the idle conversation, keeping its branch.
			git(home, "worktree", "remove", worktree);

			const reopened = await harnessIn(home, {
				sessionManager: await SessionManager.open(ref),
				worktreeDaemon: daemon,
			});

			expect(daemon.restored).toEqual(["parked"]);
			expect(reopened.session.workDirectory).toBe(worktree);
			expect(reopened.session.messages.some((message) => message.role === "custom")).toBe(false);
		});

		it("never falls back to explicit extension removal when creator cleanup is unavailable", async () => {
			const { home, root } = repository();
			const daemon = fakeDaemon(home, join(root, "managed"));
			delete daemon.listCreated;
			delete daemon.removeCreated;
			const remove = vi.fn(async () => {});
			const closeSubagents = vi.fn(async () => ({ open: 0, closing: 0 }));
			const harness = await harnessIn(home, { worktreeDaemon: { ...daemon, remove, closeSubagents } });
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "own" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("work and leave");
			expect(harness.session.workDirectory).toBe(home);
			expect(toolResults(harness).at(-1)?.text).toContain("the volt daemon is not reachable to remove it");
			expect(closeSubagents).not.toHaveBeenCalled();
			expect(remove).not.toHaveBeenCalled();
		});

		it("keeps a managed worktree another conversation created", async () => {
			const { home, root } = repository();
			const agentDir = join(root, "agent");
			const worktree = join(getWorktreesRoot(agentDir), "repo", "shared");
			mkdirSync(join(getWorktreesRoot(agentDir), "repo"), { recursive: true });
			git(home, "worktree", "add", "-q", "-b", "shared", worktree);
			const daemon = fakeDaemon(home, join(root, "managed"));
			const harness = await harnessIn(home, { agentDir, worktreeDaemon: daemon });
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("visit the shared worktree");

			expect(toolResults(harness)[1]?.text).toContain(
				`Kept the worktree ${worktree}: Volt could not confirm this conversation created it.`,
			);
			expect(daemon.removed).toEqual([]);
		});

		it.each([
			{ where: "under the daemon", hosted: true, how: "worktree enter without path" },
			{ where: "without the daemon", hosted: false, how: "git worktree add, then worktree enter with path" },
		])("tells the agent when another conversation uses the worktree it enters, $where", async ({ hosted, how }) => {
			const { home, root } = repository();
			const agentDir = join(root, "agent");
			// First, so the worktrees root is spelled the same before and after (Windows short names).
			mkdirSync(agentDir);
			const worktree = join(getWorktreesRoot(agentDir), "repo", "shared");
			git(home, "worktree", "add", "-q", "-b", "shared", worktree);
			const harness = await harnessIn(home, {
				agentDir,
				...(hosted ? { worktreeDaemon: fakeDaemon(home, join(root, "managed")) } : {}),
			});
			const enter = () =>
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), {
					stopReason: "toolUse",
				});
			// A conversation that opened in the worktree, as one opens on a pull request review.
			const occupant = SessionManager.inMemory(worktree);
			try {
				await restoreLocalSessionWorktree(occupant, agentDir);
				expect(isWorktreeLocked(agentDir, worktree)).toBe(true);
				harness.setResponses([enter(), fauxAssistantMessage("entered")]);
				await harness.session.prompt("visit the shared worktree");

				const [entered] = harness.session.messages.filter((message) => message.role === "toolResult");
				expect(entered).toMatchObject({ toolName: "worktree", isError: false });
				expect(getMessageText(entered)).toContain(
					`${SHARED_NOTICE}: its edits and yours share one checkout. Create a new worktree instead (${how}) unless sharing is meant.`,
				);
				// Without the daemon that call fails, so the notice may not recommend it.
				expect(getMessageText(entered).includes("worktree enter without path")).toBe(hosted);
				expect(entered?.details).toEqual({
					action: "enter",
					path: worktree,
					worktreeRoot: worktree,
					branch: "shared",
					created: false,
					managed: true,
				});
				expect(harness.session.workDirectory).toBe(worktree);

				harness.setResponses([
					fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
					fauxAssistantMessage("left"),
				]);
				await harness.session.prompt("leave");
			} finally {
				await closeLocalSessionManager(occupant);
			}

			harness.setResponses([enter(), fauxAssistantMessage("entered")]);
			await harness.session.prompt("visit it again");

			const again = toolResults(harness).at(-1);
			expect(again).toMatchObject({ toolName: "worktree", isError: false });
			expect(again?.text).toContain(`now works in ${worktree}`);
			expect(again?.text).not.toContain(SHARED_NOTICE);
		});

		it("needs the daemon to create one", async () => {
			const { home } = repository();
			const harness = await harnessIn(home);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("new worktree");

			const [refused] = toolResults(harness);
			expect(refused).toMatchObject({ isError: true });
			expect(refused?.text).toContain("Creating a managed worktree needs the volt daemon");
		});
	});

	describe("the work directory clients see", () => {
		/** Feed the session's live state, collecting each `work_directory` value it sets. */
		function liveWorkDirectories(harness: Harness): LiveValue[] {
			const values: LiveValue[] = [];
			feedLiveState(harness.session);
			// Attaching sends the values set so far.
			harness.session.liveState.attach("observer", {
				acceptsHostRequest: () => true,
				apply: (update) => {
					for (const item of update.items) {
						if (item.type === "set" && item.value.kind === "work_directory") values.push(item.value);
					}
				},
			});
			return values;
		}

		/** The work directories the conversation's branch records, oldest first. */
		function recorded(harness: Harness): unknown[] {
			return harness.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "custom" && entry.customType === WORK_DIRECTORY_ENTRY_TYPE ? [entry.data] : [],
				);
		}

		it("names the daemon's id of a managed worktree the conversation creates, and drops it on exit", async () => {
			const { home, root } = repository();
			const daemon = fakeDaemon(home, join(root, "managed"));
			const harness = await harnessIn(home, { worktreeDaemon: daemon });
			const worktree = join(root, "managed", "fix-login");
			const values = liveWorkDirectories(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "fix-login" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("fix it in a new worktree");

			expect(values).toEqual([
				{ kind: "work_directory", path: home },
				{ kind: "work_directory", path: worktree, worktreeRoot: worktree, worktreeId: "fix-login" },
				{ kind: "work_directory", path: home },
			]);
			expect(recorded(harness)).toEqual([
				{ path: worktree, worktreeRoot: worktree, managed: true, worktreeId: "fix-login", baseRef: "main" },
				{ path: home, managed: false },
			]);
		});

		it("names the daemon's id of a managed worktree the conversation enters by path", async () => {
			const { home, root } = repository();
			const agentDir = join(root, "agent");
			const managed = join(getWorktreesRoot(agentDir), "repo");
			mkdirSync(managed, { recursive: true });
			const daemon = fakeDaemon(home, managed);
			// Another conversation created it: this one only enters it.
			await daemon.create?.(home, { name: "shared" });
			const worktree = join(managed, "shared");
			const harness = await harnessIn(home, { agentDir, worktreeDaemon: daemon });
			const values = liveWorkDirectories(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("visit the shared worktree");

			expect(values.at(-1)).toEqual({
				kind: "work_directory",
				path: worktree,
				worktreeRoot: worktree,
				worktreeId: "shared",
			});
			expect(recorded(harness)).toEqual([
				{ path: worktree, worktreeRoot: worktree, managed: true, worktreeId: "shared", baseRef: "main" },
			]);
		});

		it("names no id for a worktree the daemon does not manage", async () => {
			const { home, worktree } = repository();
			const harness = await harnessIn(home);
			const values = liveWorkDirectories(harness);
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("visit the feature worktree");

			expect(values).toEqual([
				{ kind: "work_directory", path: home },
				{ kind: "work_directory", path: worktree, worktreeRoot: worktree },
				{ kind: "work_directory", path: home },
			]);
			expect(recorded(harness)).toEqual([
				{ path: worktree, worktreeRoot: worktree, managed: false },
				{ path: home, managed: false },
			]);
		});

		it("names the managed worktree's id again when the conversation reopens there", async () => {
			const { home, root } = repository();
			const daemon = fakeDaemon(home, join(root, "managed"));
			const worktree = join(root, "managed", "parked");
			const harness = await harnessIn(home, { log: "sqlite", worktreeDaemon: daemon });
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", name: "parked" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("entered"),
			]);
			await harness.session.prompt("enter");
			const ref = harness.session.sessionRef!;
			harness.session.dispose();
			await harness.session.waitForClosed();

			const reopened = await harnessIn(home, {
				sessionManager: await SessionManager.open(ref),
				worktreeDaemon: daemon,
			});

			expect(reopened.session.workDirectoryState?.worktreeId).toBe("parked");
			expect(liveWorkDirectories(reopened)).toEqual([
				{ kind: "work_directory", path: worktree, worktreeRoot: worktree, worktreeId: "parked" },
			]);
		});
	});

	it("starts subagents in the worktree, loading their project where the conversation started", async () => {
		const { home, worktree } = repository();
		const opened: Array<{ cwd: string; projectCwd?: string }> = [];
		const createRuntime: ConversationFactory = async (options) => {
			opened.push({
				cwd: options.cwd,
				...(options.projectCwd === undefined ? {} : { projectCwd: options.projectCwd }),
			});
			throw new Error("child recorded");
		};
		const subagents = new SubagentManager({ createRuntime, cwd: home, agentDir: home });
		const harness = await harnessIn(home, { subagentToolManager: subagents });
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("enter");

		await expect(subagents.start()).rejects.toThrow("child recorded");

		expect(opened).toEqual([{ cwd: worktree, projectCwd: home }]);
	});

	describe("resumed subagents", () => {
		it("resume in the worktree a child inherited, with the conversation's project, after the conversation left it", async () => {
			const { home, worktree, root } = repository();
			const parentLog = await createParentLog(home, root);
			const parentRef = parentLog.getSessionRef()!;
			const first = await openSubagentRuntime(home, parentLog, [runsUntilStopped]);
			await moveParent(first, { action: "enter", path: worktree });
			const { workId } = await first.manager.startWork("researcher", "audit the feature");
			await vi.waitFor(() => expect(first.childRequests()).toBe(1), { timeout: 10_000 });
			expect(first.opened).toEqual([{ cwd: worktree, projectCwd: home }]);
			expect(first.parent.session.work.get(workId)?.input).toEqual({
				agent: "researcher",
				task: "audit the feature",
				conversationProject: true,
			});
			await closeParent(first);

			const second = await openSubagentRuntime(home, await SessionManager.open(parentRef), [
				fauxAssistantMessage("audited"),
			]);
			expect(second.parent.session.workDirectory).toBe(worktree);
			await moveParent(second, { action: "exit" });
			expect(second.parent.session.workDirectory).toBe(home);
			await resumeAndFinish(second, workId);

			expect(second.opened).toEqual([{ cwd: worktree, projectCwd: home }]);
		});

		it("resume a child started in a named directory there, with its own project, after the conversation moved", async () => {
			const { home, worktree, root } = repository();
			const app = join(home, "packages", "app");
			const parentLog = await createParentLog(home, root);
			const parentRef = parentLog.getSessionRef()!;
			const first = await openSubagentRuntime(home, parentLog, [runsUntilStopped]);
			const { workId } = await first.manager.startRun("researcher", "audit the app", { cwd: app });
			await vi.waitFor(() => expect(first.childRequests()).toBe(1), { timeout: 10_000 });
			expect(first.opened).toEqual([{ cwd: app }]);
			expect(first.parent.session.work.get(workId)?.input).toEqual({ agent: "researcher", task: "audit the app" });
			await closeParent(first);

			const second = await openSubagentRuntime(home, await SessionManager.open(parentRef), [
				fauxAssistantMessage("audited"),
			]);
			await moveParent(second, { action: "enter", path: worktree });
			expect(second.parent.session.workDirectory).toBe(worktree);
			await resumeAndFinish(second, workId);

			expect(second.opened).toEqual([{ cwd: app }]);
		});
	});

	it("moves back home on exit and keeps a worktree Volt does not manage", async () => {
		const { home, worktree } = repository();
		const harness = await harnessIn(home);
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("worktree", { action: "enter", path: worktree }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("worktree", { action: "exit" }), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("bash", { command: "git branch --show-current" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("enter and leave");

		const [, exited, branch] = toolResults(harness);
		expect(exited).toMatchObject({ toolName: "worktree", isError: false });
		expect(exited?.text).toContain(`works in ${home} again`);
		expect(exited?.text).toContain(`Kept the worktree ${worktree}: Volt does not manage it.`);
		expect(branch?.text.trim()).toBe("main");
		expect(harness.session.workDirectory).toBe(home);
	});
});
