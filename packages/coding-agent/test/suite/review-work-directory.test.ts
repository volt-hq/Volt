/**
 * A review the conversation starts after the `worktree` tool moved it into a worktree reviews that worktree, keeps
 * it locked until the review ends, and the conversation that opens its findings starts in the same worktree.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLoopbackClient } from "../../src/client/protocol-client.ts";
import type { HostedConversation } from "../../src/core/host/hosted-conversation.ts";
import type { ReviewTarget } from "../../src/core/review.ts";
import type { ReviewEngineContext } from "../../src/core/review-engine.ts";
import { type ReviewPipeline, type ReviewStartSession, startConversationReview } from "../../src/core/review-start.ts";
import { getReviewRun } from "../../src/core/review-state.ts";
import { tryAcquireWorktreeLock } from "../../src/daemon/worktree-lock.ts";
import { createHostHarness, type HostHarness } from "./host-harness.ts";

const LOOK = "ext:test-extension/look";
const SLOW = "ext:test-extension/slow";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_AUTHOR_NAME: "Volt Test",
			GIT_AUTHOR_EMAIL: "test@volt.invalid",
			GIT_COMMITTER_NAME: "Volt Test",
			GIT_COMMITTER_EMAIL: "test@volt.invalid",
		},
	});
}

/**
 * A repository at `home` with a worktree of it on `feature`: home changes `src/home.ts`, the worktree changes
 * `src/feature.ts`, both uncommitted.
 */
function repository(home: string): string {
	mkdirSync(join(home, "src"), { recursive: true });
	git(home, "init", "-q", "--initial-branch=main");
	// The harness keeps its session database in the working directory.
	writeFileSync(join(home, ".gitignore"), "sessions/\nworktree-locks/\n");
	writeFileSync(join(home, "src", "home.ts"), "export const home = 1;\n");
	writeFileSync(join(home, "src", "feature.ts"), "export const feature = 1;\n");
	git(home, "add", ".");
	git(home, "commit", "-q", "-m", "initial");
	const parent = mkdtempSync(join(tmpdir(), "volt-review-worktree-"));
	cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
	const worktree = join(parent, "feature");
	git(home, "worktree", "add", "-q", "-b", "feature", worktree);
	writeFileSync(join(home, "src", "home.ts"), "export const home = 2;\n");
	writeFileSync(join(worktree, "src", "feature.ts"), "export const feature = 2;\n");
	return worktree;
}

interface Fixture {
	harness: HostHarness;
	source: HostedConversation;
	worktree: string;
	runs: ReviewEngineContext[];
	/** Lets the `slow` engine's runs submit. */
	finishSlow: () => void;
	slowStarted: Promise<void>;
}

async function submitNothing(ctx: ReviewEngineContext): Promise<void> {
	const hunks = ctx.changedFiles().flatMap((file) => file.hunks.map((hunk) => hunk.id));
	ctx.pass().diff(hunks, 64 * 1024);
	await ctx.submit({
		candidates: { summary: "Nothing found.", candidates: [], limitations: [] },
		verification: {
			summary: "Nothing to verify.",
			assessment: "complete",
			decisions: [],
			priorFindingDecisions: [],
			limitations: [],
		},
	});
}

async function setup(): Promise<Fixture> {
	const runs: ReviewEngineContext[] = [];
	const slow = Promise.withResolvers<void>();
	const slowStarted = Promise.withResolvers<void>();
	const harness = await createHostHarness({
		whenUnattached: "keep",
		extension: (volt) => {
			volt.registerReviewEngine("look", {
				label: "Look",
				description: "Looks once.",
				targets: ["uncommitted"],
				async run(ctx) {
					runs.push(ctx);
					await submitNothing(ctx);
				},
			});
			volt.registerReviewEngine("slow", {
				label: "Slow",
				description: "Waits to be let go.",
				targets: ["uncommitted"],
				async run(ctx) {
					runs.push(ctx);
					slowStarted.resolve();
					await slow.promise;
					await submitNothing(ctx);
				},
			});
		},
	});
	cleanups.push(() => harness.cleanup());
	const source = await harness.openStartup();
	const worktree = repository(source.cwd);
	return {
		harness,
		source,
		worktree,
		runs,
		finishSlow: () => slow.resolve(),
		slowStarted: slowStarted.promise,
	};
}

/** Have the agent call `worktree` with `args`, as the user asking it to would. */
async function moveWithTool(fixture: Fixture, args: { action: "enter" | "exit"; path?: string }): Promise<void> {
	fixture.harness.faux.setResponses([
		fauxAssistantMessage(fauxToolCall("worktree", args), { stopReason: "toolUse" }),
		fauxAssistantMessage("moved"),
	]);
	await fixture.source.session.prompt("move");
}

const real = (path: string): string => realpathSync(path);

describe("a review started in a worktree", () => {
	it("reviews the worktree, and the conversation opening its findings starts there", async () => {
		const fixture = await setup();
		const { harness, source, worktree, runs } = fixture;
		await moveWithTool(fixture, { action: "enter", path: worktree });
		expect(real(source.session.workDirectory)).toBe(real(worktree));
		const client = await createLoopbackClient(harness.host, source);
		cleanups.push(() => client.stop());

		const started = await client.intent("review", { target: "uncommitted", engine: LOOK });
		const workId = (started as { result: { workId: string } }).result.workId;
		await vi.waitFor(() => expect(getReviewRun(source.session.sessionManager, workId)?.status).toBe("completed"));

		// The engine saw the worktree's change, not the home checkout's.
		expect(real(runs[0]!.cwd)).toBe(real(worktree));
		expect(real(runs[0]!.target.root)).toBe(real(worktree));
		expect(runs).toHaveLength(1);
		const record = getReviewRun(source.session.sessionManager, workId)!;
		expect(record.target.files.map((file) => file.path)).toEqual(["src/feature.ts"]);
		expect(record.workDirectory).toMatchObject({ managed: false });
		expect(real(record.workDirectory!.worktreeRoot!)).toBe(real(worktree));
		// Clients never see the host path.
		const result = await client.query("review.result", { runId: workId });
		expect(result).not.toHaveProperty("workDirectory");

		await client.intent("review_open_session", { runId: workId });
		await vi.waitFor(() => expect(client.conversation).not.toBe(source.id));
		const fix = harness.host.list().find((conversation) => conversation.id === client.conversation);
		expect(fix).toBeDefined();
		expect(real(fix!.session.workDirectory)).toBe(real(worktree));
		expect(real(fix!.cwd)).toBe(real(source.cwd));
	});

	it("reviews the home checkout when the conversation works there, and records no worktree", async () => {
		const fixture = await setup();
		const { harness, source, runs } = fixture;
		const client = await createLoopbackClient(harness.host, source, { anchor: false });
		cleanups.push(() => client.stop());

		const started = await client.intent("review", { target: "uncommitted", engine: LOOK });
		const workId = (started as { result: { workId: string } }).result.workId;
		await vi.waitFor(() => expect(getReviewRun(source.session.sessionManager, workId)?.status).toBe("completed"));

		expect(real(runs[0]!.target.root)).toBe(real(source.cwd));
		const record = getReviewRun(source.session.sessionManager, workId)!;
		expect(record.target.files.map((file) => file.path)).toEqual(["src/home.ts"]);
		expect(record.workDirectory).toBeUndefined();
	});

	it("keeps the worktree locked until it ends, also after the conversation leaves it", async () => {
		const fixture = await setup();
		const { harness, source, worktree } = fixture;
		await moveWithTool(fixture, { action: "enter", path: worktree });
		const client = await createLoopbackClient(harness.host, source, { anchor: false });
		cleanups.push(() => client.stop());

		const started = await client.intent("review", { target: "uncommitted", engine: SLOW });
		const workId = (started as { result: { workId: string } }).result.workId;
		await fixture.slowStarted;
		await moveWithTool(fixture, { action: "exit" });
		expect(real(source.session.workDirectory)).toBe(real(source.cwd));
		// The conversation left, but the review still holds the worktree against removal.
		expect(tryAcquireWorktreeLock(harness.tempDir, worktree, false)).toBeUndefined();

		fixture.finishSlow();
		await vi.waitFor(() => expect(getReviewRun(source.session.sessionManager, workId)?.status).toBe("completed"));
		await vi.waitFor(() => expect(source.session.work.get(workId)?.outcome).toBe("completed"));
		const removal = tryAcquireWorktreeLock(harness.tempDir, worktree, false);
		expect(removal).toBeDefined();
		removal?.close();
		expect(getReviewRun(source.session.sessionManager, workId)?.target.files.map((file) => file.path)).toEqual([
			"src/feature.ts",
		]);
	});
});

describe("starting a review on the built-in pipeline", () => {
	/** A session working in `workDirectory` (a worktree of `home` when they differ), recording its holds. */
	function session(home: string, workDirectory: string) {
		const holds = { taken: 0, released: 0 };
		const state =
			workDirectory === home ? undefined : { path: workDirectory, worktreeRoot: workDirectory, managed: false };
		const fake = {
			workDirectory,
			workDirectoryState: state,
			modelRegistry: { authStorage: {} },
			holdWorkDirectory: () => {
				holds.taken++;
				return () => {
					holds.released++;
				};
			},
			work: {
				start: async (
					_kind: string,
					_input: unknown,
					execute: (ctx: { signal: AbortSignal }) => Promise<unknown>,
				) => {
					await execute({ signal: new AbortController().signal });
				},
			},
		};
		return { session: fake as unknown as ReviewStartSession, holds };
	}

	/** A pipeline that records the directory each step ran in, and fails its preparation when asked. */
	function pipeline(failPrepare = false) {
		const cwds: { prepare: string[]; execute: string[]; workDirectory: unknown[] } = {
			prepare: [],
			execute: [],
			workDirectory: [],
		};
		const stub = {
			prepare: async (options: { cwd: string; workDirectory?: unknown }) => {
				cwds.prepare.push(options.cwd);
				cwds.workDirectory.push(options.workDirectory);
				if (failPrepare) throw new Error("No changes to review");
				return {
					workflowId: "review-1",
					action: "review.uncommitted",
					resolution: { description: "uncommitted changes", dispose: async () => {} },
				};
			},
			execute: async (options: { cwd: string }) => {
				cwds.execute.push(options.cwd);
				return { status: "completed", findingsCount: 0, completionStatus: "complete" };
			},
		};
		return { pipeline: stub as unknown as ReviewPipeline, cwds };
	}

	const environment = { cwd: "/repo", agentDir: "/agent" };

	it.each<[string, ReviewTarget, string, boolean]>([
		["an uncommitted review in a worktree runs in the worktree", { kind: "uncommitted" }, "/worktree", true],
		["a commit review in a worktree runs in the worktree", { kind: "commit", sha: "HEAD" }, "/worktree", true],
		["a pull request review stays where the conversation started", { kind: "pr" }, "/repo", false],
	])("%s", async (_name, target, expected, recorded) => {
		const { session: fake, holds } = session("/repo", "/worktree");
		const { pipeline: stub, cwds } = pipeline();

		await startConversationReview(fake, environment, stub, target, { remote: false });

		expect(cwds.prepare).toEqual([expected]);
		expect(cwds.execute).toEqual([expected]);
		expect(cwds.workDirectory).toEqual([
			recorded ? { path: "/worktree", worktreeRoot: "/worktree", managed: false } : undefined,
		]);
		expect(holds).toEqual(recorded ? { taken: 1, released: 1 } : { taken: 0, released: 0 });
	});

	it("releases the worktree when the review does not start", async () => {
		const { session: fake, holds } = session("/repo", "/worktree");
		const { pipeline: stub } = pipeline(true);

		await expect(
			startConversationReview(fake, environment, stub, { kind: "uncommitted" }, { remote: false }),
		).rejects.toThrow("No changes to review");
		expect(holds).toEqual({ taken: 1, released: 1 });
	});
});
