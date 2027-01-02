/**
 * A review the conversation starts after the `worktree` tool moved it into a worktree reviews that worktree, keeps
 * it locked until the review ends, builds on no review of another checkout, and the conversations that open its
 * findings (a fix, a finding discussion) start in the same worktree.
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
import { HostReviewDiscussionService, type ReviewDiscussionService } from "../../src/core/review-discussions.ts";
import type { ReviewEngineContext } from "../../src/core/review-engine.ts";
import { type ReviewPipeline, type ReviewStartSession, startConversationReview } from "../../src/core/review-start.ts";
import { getReviewRun, type HydratedReviewRunRecord } from "../../src/core/review-state.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { tryAcquireWorktreeLock } from "../../src/daemon/worktree-lock.ts";
import { createHostHarness, type HostHarness } from "./host-harness.ts";

const LOOK = "ext:test-extension/look";
const SLOW = "ext:test-extension/slow";
const FIND = "ext:test-extension/find";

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
	// Remove the worktree last, after the harness closed the conversations working in it: Windows cannot remove a
	// directory a conversation still holds open.
	cleanups.unshift(() => rmSync(parent, { recursive: true, force: true }));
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

/** Report one verified finding on the first changed line. */
async function submitOne(ctx: ReviewEngineContext): Promise<void> {
	const files = ctx.changedFiles();
	ctx.pass().diff(
		files.flatMap((file) => file.hunks.map((hunk) => hunk.id)),
		64 * 1024,
	);
	await ctx.submit({
		candidates: {
			summary: "One defect.",
			limitations: [],
			candidates: [
				{
					candidateId: "c1",
					title: "Value changed",
					body: "The constant changed from 1 to 2.",
					trigger: "Read the constant.",
					impact: "Callers see 2.",
					category: "correctness",
					rootCauseKey: "value-changed",
					priority: 1,
					confidence: 0.9,
					changeLocation: { path: files[0]!.path, side: "head", startLine: 1, endLine: 1 },
					evidenceLocations: [],
				},
			],
		},
		verification: {
			summary: "Verified.",
			assessment: "complete",
			decisions: [
				{ candidateId: "c1", outcome: "accept", method: "Read it.", rationale: "It is 2.", confidence: 0.9 },
			],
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
			volt.registerReviewEngine("find", {
				label: "Find",
				description: "Finds one defect.",
				targets: ["uncommitted"],
				async run(ctx) {
					runs.push(ctx);
					await submitOne(ctx);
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

/** The faux responses of a built-in review that inspects `path`'s diff and completes with nothing found. */
function nothingFound(path: string) {
	return [
		fauxAssistantMessage(
			fauxToolCall("report_review_candidates", { summary: "No candidates.", candidates: [], limitations: [] }),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxToolCall("review_changed_files", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("review_diff", { path }), { stopReason: "toolUse" }),
		fauxAssistantMessage(
			fauxToolCall("report_review_verification", {
				summary: "Complete.",
				assessment: "complete",
				decisions: [],
				priorFindingDecisions: [],
				limitations: [],
			}),
			{ stopReason: "toolUse" },
		),
	];
}

/** Start a review through `client` and wait until its run completes. */
async function completedReview(
	client: Awaited<ReturnType<typeof createLoopbackClient>>,
	source: HostedConversation,
	input: { target: "uncommitted"; engine?: string },
): Promise<HydratedReviewRunRecord> {
	const started = await client.intent("review", input);
	const workId = (started as { result: { workId: string } }).result.workId;
	await vi.waitFor(() => expect(getReviewRun(source.session.sessionManager, workId)?.status).toBe("completed"));
	await vi.waitFor(() => expect(source.session.work.get(workId)?.outcome).toBe("completed"));
	return getReviewRun(source.session.sessionManager, workId)!;
}

/** The review discussions of `source`, with the host a daemon gives them: children open beside it, in its host. */
function discussionsOf(harness: HostHarness, source: HostedConversation): ReviewDiscussionService {
	const service = new HostReviewDiscussionService({
		findRuntime: (ref) =>
			harness.host.list().find((conversation) => {
				const current = conversation.session.sessionRef;
				return (
					current?.storeId === ref.storeId &&
					current.sessionId === ref.sessionId &&
					current.sessionGeneration === ref.sessionGeneration
				);
			}),
		assertCurrent: () => {},
		createSibling: async (parent, ref) => {
			const opened = await harness.host.open({
				kind: "adopt",
				sessionManager: await SessionManager.open(ref),
				cwd: parent.cwd,
			});
			if (opened.cancelled) throw new Error("A review discussion open cannot be cancelled");
			return opened.conversation;
		},
	});
	return service.forRuntime(source);
}

function conversationOf(harness: HostHarness, sessionId: string): HostedConversation {
	const conversation = harness.host.list().find((candidate) => candidate.session.sessionRef?.sessionId === sessionId);
	if (!conversation) throw new Error(`No hosted conversation for session ${sessionId}`);
	return conversation;
}

describe("a review started in a worktree", () => {
	it("reviews the worktree, and the conversation opening its findings starts there", async () => {
		const fixture = await setup();
		const { harness, source, worktree, runs } = fixture;
		await moveWithTool(fixture, { action: "enter", path: worktree });
		expect(real(source.session.workDirectory)).toBe(real(worktree));
		const client = await createLoopbackClient(harness.host, source);
		cleanups.push(() => client.stop());

		const record = await completedReview(client, source, { target: "uncommitted", engine: LOOK });

		// The engine saw the worktree's change, not the home checkout's.
		expect(real(runs[0]!.cwd)).toBe(real(worktree));
		expect(real(runs[0]!.target.root)).toBe(real(worktree));
		expect(runs).toHaveLength(1);
		expect(record.target.files.map((file) => file.path)).toEqual(["src/feature.ts"]);
		expect(record.workDirectory).toMatchObject({ managed: false });
		expect(real(record.workDirectory!.worktreeRoot!)).toBe(real(worktree));
		// Clients never see the host path.
		const result = await client.query("review.result", { runId: record.runId });
		expect(result).not.toHaveProperty("workDirectory");

		await client.intent("review_open_session", { runId: record.runId });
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

	it("on the built-in pipeline records the worktree, and builds on no review of the home checkout", async () => {
		const fixture = await setup();
		const { harness, source, worktree } = fixture;
		const client = await createLoopbackClient(harness.host, source);
		cleanups.push(() => client.stop());

		harness.faux.setResponses(nothingFound("src/home.ts"));
		const home = await completedReview(client, source, { target: "uncommitted" });
		expect(home.workDirectory).toBeUndefined();
		expect(home.result?.completionStatus).toBe("complete");

		await moveWithTool(fixture, { action: "enter", path: worktree });
		harness.faux.setResponses(nothingFound("src/feature.ts"));
		const inWorktree = await completedReview(client, source, { target: "uncommitted" });
		expect(inWorktree.target.files.map((file) => file.path)).toEqual(["src/feature.ts"]);
		expect(inWorktree.workDirectory).toMatchObject({ managed: false });
		expect(real(inWorktree.workDirectory!.worktreeRoot!)).toBe(real(worktree));
		// The home run reviewed the same kind of target at the same base tree, in another checkout.
		expect(inWorktree.target.identity.baseTree).toBe(home.target.identity.baseTree);
		expect(inWorktree.parentRunId).toBeUndefined();
		expect(inWorktree.incrementalFallbackReason).toBe("No compatible prior completed review exists.");

		await client.intent("review_open_session", { runId: inWorktree.runId });
		await vi.waitFor(() => expect(client.conversation).not.toBe(source.id));
		const fix = harness.host.list().find((conversation) => conversation.id === client.conversation);
		expect(real(fix!.session.workDirectory)).toBe(real(worktree));
	});

	it("starts every discussion of its findings in the worktree it reviewed", async () => {
		const fixture = await setup();
		const { harness, source, worktree } = fixture;
		await moveWithTool(fixture, { action: "enter", path: worktree });
		const client = await createLoopbackClient(harness.host, source, { anchor: false });
		cleanups.push(() => client.stop());
		const run = await completedReview(client, source, { target: "uncommitted", engine: FIND });
		const finding = run.result!.findings[0]!;
		expect(finding.changeLocation.path).toBe("src/feature.ts");
		// The conversation leaves the worktree; its discussions still start where the review was.
		await moveWithTool(fixture, { action: "exit" });
		expect(real(source.session.workDirectory)).toBe(real(source.cwd));

		const discussions = discussionsOf(harness, source);
		let kickoff = "";
		harness.faux.setResponses([
			(context) => {
				kickoff = JSON.stringify(context.messages);
				return fauxAssistantMessage("Discussed.");
			},
		]);
		const started = await discussions.start(run.runId, [finding.id], "start");
		expect(started.results).toMatchObject([{ outcome: "created" }]);
		const first = started.results[0]!.discussion!;
		const child = conversationOf(harness, first.sessionId);
		expect(real(child.session.workDirectory)).toBe(real(worktree));
		expect(real(child.cwd)).toBe(real(source.cwd));
		await child.session.waitForIdle();
		expect(kickoff).toContain("This kickoff requests analysis only, not implementation");
		expect(kickoff).toContain("Only when the user asks you to implement a fix");
		expect(kickoff).toContain("one fresh general subagent");
		expect(kickoff).toContain("at most one correction pass");

		const reset = await discussions.reset(first.discussionId, first.sessionId, "reset");
		expect(reset.status).toBe("reset");
		expect(reset.discussion.sessionId).not.toBe(first.sessionId);
		expect(real(conversationOf(harness, reset.discussion.sessionId).session.workDirectory)).toBe(real(worktree));
	});
});

describe("starting a review on the built-in pipeline", () => {
	/** A session working in `workDirectory` (a worktree of `home` when they differ), recording its holds. */
	function session(home: string, workDirectory: string) {
		const holds = { taken: 0, released: 0 };
		const ended: unknown[] = [];
		const state =
			workDirectory === home ? undefined : { path: workDirectory, worktreeRoot: workDirectory, managed: false };
		const fake = {
			workDirectory,
			workDirectoryState: state,
			model: {},
			modelRegistry: { authStorage: {} },
			settingsManager: { getReviewModel: () => undefined, getReviewVerifierModel: () => undefined },
			holdWorkDirectory: () => {
				holds.taken++;
				return () => {
					holds.released++;
				};
			},
			work: {
				settled: async () => {},
				start: async (
					_kind: string,
					_input: unknown,
					execute: (ctx: {
						signal: AbortSignal;
						progress: () => void;
						checkpoint: () => void;
					}) => Promise<unknown>,
				) => {
					ended.push(
						await execute({ signal: new AbortController().signal, progress: () => {}, checkpoint: () => {} }),
					);
				},
			},
		};
		return { session: fake as unknown as ReviewStartSession, holds, ended };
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
					resolution: { description: "uncommitted changes", changedFiles: [], dispose: async () => {} },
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

	it("releases the worktree when the capture fails", async () => {
		const { session: fake, holds, ended } = session("/repo", "/worktree");
		const { pipeline: stub, cwds } = pipeline(true);

		await startConversationReview(fake, environment, stub, { kind: "uncommitted" }, { remote: false });
		expect(ended).toEqual([{ outcome: "failed", error: "No changes to review" }]);
		expect(cwds.execute).toEqual([]);
		expect(holds).toEqual({ taken: 1, released: 1 });
	});

	it("releases the worktree when the review does not start", async () => {
		const { session: fake, holds, ended } = session("/repo", "/worktree");
		const { pipeline: stub, cwds } = pipeline();

		await expect(
			startConversationReview(
				fake,
				environment,
				stub,
				{ kind: "uncommitted" },
				{ remote: false, controls: { focus: "x".repeat(4_001) } },
			),
		).rejects.toThrow("Review focus must be at most");
		expect(ended).toEqual([]);
		expect(cwds.prepare).toEqual([]);
		expect(holds).toEqual({ taken: 1, released: 1 });
	});
});
