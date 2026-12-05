/**
 * The `worktree` tool: the agent moves the conversation's work into a Git
 * worktree of its repository and back. Its built-in tools, shell commands,
 * and Git context follow; its project (instructions, settings, extensions,
 * trust) and system prompt stay with the directory it started in.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitContextObservationBinding } from "../../src/core/git-context-provider.ts";
import type { ConversationFactory } from "../../src/core/host/hosted-conversation.ts";
import { SessionClientInputs } from "../../src/core/session/client-inputs.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SubagentManager } from "../../src/core/subagents/manager.ts";
import type { ControlWorktreeStatus } from "../../src/daemon/control-protocol.ts";
import type { SessionWorktreeCreateOptions, SessionWorktreeDaemon } from "../../src/daemon/session-worktree.ts";
import { tryAcquireWorktreeLock } from "../../src/daemon/worktree-lock.ts";
import { getWorktreesRoot } from "../../src/daemon/worktree-manager.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

const harnesses: Harness[] = [];
const directories: string[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	// Newest first: a reopened session holds the log an earlier harness rereads.
	for (const harness of harnesses.splice(0).reverse()) await harness.cleanupAsync();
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
 * A daemon route that checks managed worktrees out under `root` with Git, and
 * removes one only while it is clean, as the daemon refuses a checkout with changes.
 */
function fakeDaemon(
	home: string,
	root: string,
): SessionWorktreeDaemon & { created: SessionWorktreeCreateOptions[]; removed: string[] } {
	const created: SessionWorktreeCreateOptions[] = [];
	const removed: string[] = [];
	const paths = new Map<string, string>();
	return {
		created,
		removed,
		restore: async () => async () => undefined,
		create: async (_cwd, options) => {
			created.push(options);
			const id = options.name ?? `wt-${created.length}`;
			const branch = options.branch ?? `volt/${id}`;
			const path = join(root, id);
			git(home, "worktree", "add", "-q", "-b", branch, path);
			paths.set(id, path);
			const status: ControlWorktreeStatus = {
				id,
				workspaceName: "repo",
				path,
				branch,
				baseRef: "main",
				createdAt: 1,
				sessionIds: [],
			};
			return status;
		},
		list: async () => [],
		remove: async (_cwd, id) => {
			const path = paths.get(id);
			if (path === undefined) throw new Error(`unknown worktree ${id}`);
			if (git(path, "status", "--porcelain") !== "") throw new Error("checkout has changes");
			git(home, "worktree", "remove", path);
			removed.push(id);
		},
	};
}

async function harnessIn(cwd: string, options: HarnessOptions = {}): Promise<Harness> {
	const harness = await createHarness({ cwd, ...options });
	harnesses.push(harness);
	return harness;
}

function toolResults(harness: Harness): Array<{ toolName: string; text: string; isError: boolean }> {
	return harness.session.messages.flatMap((message) =>
		message.role === "toolResult"
			? [{ toolName: message.toolName, text: getMessageText(message), isError: message.isError }]
			: [],
	);
}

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
			expect(daemon.created).toEqual([{ name: "fix-login", baseRef: "main" }]);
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
				`Kept the worktree ${worktree}: this conversation did not create it.`,
			);
			expect(daemon.removed).toEqual([]);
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
