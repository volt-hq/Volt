/**
 * Regression for #1271: the built-in review and a review on an extension's engine take one path, from the check of the
 * start to the run record. What was missing in the engine's: a phone read the host's own error when the run record
 * could not be written, and a log replaced while the engine ran got its records. What the two still do differently is
 * pinned here where no other test does.
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import type { HostFrame } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createLoopbackClient } from "../../../src/client/protocol-client.ts";
import { githubCliCodeHostProvider } from "../../../src/core/code-host/index.ts";
import { PR_CHECKOUT_CHANGED } from "../../../src/core/pr-review-binding.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import {
	executeReviewWorkflow,
	prepareReviewWorkflow,
	REMOTE_REVIEW_FAILURE_MESSAGE,
	type ReviewTarget,
} from "../../../src/core/review.ts";
import {
	type ReviewEngineContext,
	type ReviewEngineDeclaration,
	ReviewStartError,
} from "../../../src/core/review-engine.ts";
import { issueReviewOrigin, prepareProbeAdmission } from "../../../src/core/review-probe/admission.ts";
import * as snapshots from "../../../src/core/review-snapshot.ts";
import {
	type ConversationReviewOptions,
	type ReviewPipeline,
	startConversationReview,
} from "../../../src/core/review-start.ts";
import { getReviewRun, REVIEW_RUN_CUSTOM_ENTRY_TYPE } from "../../../src/core/review-state.ts";
import { reviewWorkInput } from "../../../src/core/review-work.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone } from "../../utilities/remote-phone.ts";
import { createHostHarness } from "../host-harness.ts";
import { probeFixture } from "../probe-fixture.ts";

const LOOK = "ext:reviewer/look";
const UNCOMMITTED: ReviewTarget = { kind: "uncommitted" };
const PATHS = ["built-in", "engine"] as const;
type ReviewPath = (typeof PATHS)[number];
/** What a start on `path` names besides its target. */
const on = (path: ReviewPath) => (path === "engine" ? { engine: LOOK } : {});

afterEach(() => vi.restoreAllMocks());

/** A trusted project with one uncommitted change, and its conversation. */
async function fixture() {
	const harness = await createHostHarness({ whenUnattached: "keep" });
	onTestFinished(() => harness.cleanup());
	const source = await harness.openStartup();
	const { session, cwd } = source;
	const { work, sessionManager: manager } = session;
	session.settingsManager.setProjectTrusted(true);
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
	const file = join(cwd, "value.ts");
	git("init", "--initial-branch=main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	git("config", "commit.gpgsign", "false");
	git("config", "core.autocrlf", "false");
	// The harness keeps its session database in the working directory.
	writeFileSync(join(cwd, ".gitignore"), "sessions/\n");
	git("add", ".gitignore");
	git("commit", "-m", "initial");
	writeFileSync(file, "export const value = 1;\n");
	git("add", "value.ts");
	git("commit", "-m", "base");
	writeFileSync(file, "export const value = 2;\n");

	const register = (run: ReviewEngineDeclaration["run"], overrides: Partial<ReviewEngineDeclaration> = {}) =>
		session.reviewEngines.register({
			id: LOOK,
			label: "Look",
			description: "Looks once.",
			targets: ["uncommitted", "commit", "pr"],
			remoteSafe: true,
			run,
			...overrides,
		});
	const start = (
		target: ReviewTarget,
		options: Partial<ConversationReviewOptions> = {},
		pipeline: ReviewPipeline = { prepare: prepareReviewWorkflow, execute: executeReviewWorkflow },
	) =>
		startConversationReview(session, { cwd, agentDir: harness.tempDir }, pipeline, target, {
			remote: false,
			...options,
		});
	const ended = async (workId: string) => {
		await work.settled(workId);
		return { workId, work: work.get(workId), record: getReviewRun(manager, workId) };
	};
	return {
		harness,
		source,
		session,
		cwd,
		file,
		git,
		register,
		start,
		ended,
		/** Start a review and wait for its end. */
		review: async (...args: Parameters<typeof start>) => ended((await start(...args)).workId),
		reviews: () => work.list().filter((item) => item.kind === "review"),
	};
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** What each review captured, with how often the host disposed it. */
function watchSnapshots() {
	const captured: Array<{ snapshot: snapshots.ReviewSnapshot; disposals: () => number }> = [];
	const resolve = snapshots.resolveReviewSnapshot;
	const capture = vi.spyOn(snapshots, "resolveReviewSnapshot").mockImplementation(async (...args) => {
		const snapshot = await resolve(...args);
		if (!("error" in snapshot)) {
			const dispose = vi.spyOn(snapshot, "dispose");
			captured.push({ snapshot, disposals: () => dispose.mock.calls.length });
		}
		return snapshot;
	});
	return { capture, captured, disposals: () => captured.map((entry) => entry.disposals()) };
}

/** An engine's review of every hunk: with one finding when `found`, and each previous finding fixed. */
async function submit(ctx: ReviewEngineContext, found = false): Promise<void> {
	const files = ctx.changedFiles();
	ctx.pass().diff(
		files.flatMap((file) => file.hunks.map((hunk) => hunk.id)),
		64 * 1024,
	);
	const checked = { method: "Read it.", rationale: "It is there.", confidence: 0.9 };
	await ctx.submit({
		candidates: {
			summary: "Looked.",
			limitations: [],
			candidates: found
				? [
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
							changeLocation: { path: "value.ts", side: "head", startLine: 1, endLine: 1 },
							evidenceLocations: [],
						},
					]
				: [],
		},
		verification: {
			summary: "Checked.",
			assessment: "complete",
			decisions: found ? [{ candidateId: "c1", outcome: "accept", ...checked }] : [],
			priorFindingDecisions: ctx.previousFindings.map(({ id }) => ({
				findingId: id,
				outcome: "fixed" as const,
				...checked,
			})),
			limitations: [],
		},
	});
}

/** The model's answers in a built-in review that completes with nothing found. */
function nothingFound() {
	const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	return [
		call("report_review_candidates", { summary: "None.", candidates: [], limitations: [] }),
		call("review_changed_files", {}),
		call("review_diff", { path: "value.ts" }),
		call("report_review_verification", {
			summary: "Done.",
			assessment: "complete",
			decisions: [],
			priorFindingDecisions: [],
			limitations: [],
		}),
	];
}

describe("a run record that cannot be written", () => {
	const hostPath = join(homedir(), "volt-1271", "sessions.sqlite");
	const hostError = `EACCES: permission denied, open '${hostPath}'`;

	/** The conversation's log refuses the record of an engine's review. */
	async function refusingRecords() {
		const f = await fixture();
		f.register(async (ctx) => await submit(ctx));
		const writer = f.session.sessionWriter;
		const append = writer.appendCustomEntry.bind(writer);
		vi.spyOn(writer, "appendCustomEntry").mockImplementation(async (type, data) => {
			if (type === REVIEW_RUN_CUSTOM_ENTRY_TYPE) throw new Error(hostError);
			return await append(type, data);
		});
		return f;
	}

	it("ends a phone's review on an engine with the host's sentence, not the error's text", async () => {
		const f = await refusingRecords();
		const pair = createIrohStreamPair();
		const connection = serveIrohRemoteConnection({
			host: f.harness.host,
			conversation: f.source,
			stream: pair.host,
			grant: { schemaVersion: 1, revision: 1, capabilities: ["conversation.observe.v1", "conversation.control.v1"] },
			redaction: { workspacePath: f.cwd },
			redirect: {},
		});
		onTestFinished(() => connection.close());
		const phone = connectRemotePhone(pair.phone);
		await phone.hello();
		await phone.subscribe(f.source.id);

		const accepted = await phone.intent("review", { target: "uncommitted", engine: LOOK });
		if (accepted.type !== "accepted") throw new Error(JSON.stringify(accepted));
		const { workId } = accepted.result as { workId: string };
		const finished = await phone.waitFor(
			(frame): frame is Extract<HostFrame, { type: "entry" }> =>
				frame.type === "entry" && frame.entry.type === "work_finished",
		);
		const failed = { outcome: "failed", error: REMOTE_REVIEW_FAILURE_MESSAGE };
		expect(finished.entry.payload).toMatchObject({ workId, ...failed });
		expect((await f.ended(workId)).work).toMatchObject(failed);
		expect(JSON.stringify(phone.frames)).not.toContain(JSON.stringify(hostPath).slice(1, -1));
	});

	it("shows a local user the error itself", async () => {
		const f = await refusingRecords();
		const client = await createLoopbackClient(f.harness.host, f.source, { anchor: false });
		onTestFinished(() => client.stop());
		const accepted = await client.intent("review", { target: "uncommitted", engine: LOOK });
		const { work, record } = await f.ended(accepted.result!.workId!);
		expect(work).toMatchObject({ outcome: "failed", error: hostError });
		expect(record).toBeUndefined();
	});
});

it.each(["submits its result", "asks a model"])(
	"writes nothing into a log that replaced the review's before its engine %s",
	async (then) => {
		const f = await fixture();
		const manager = f.session.sessionManager;
		let refused: unknown;
		f.register(async (ctx) => {
			if (ctx.previousFindings.length === 0) return await submit(ctx, true);
			const ref = manager.getSessionRef();
			if (!ref) throw new Error("Expected a persisted conversation");
			vi.spyOn(manager, "getSessionRef").mockReturnValue({ ...ref, sessionGeneration: "replacement" });
			if (then === "asks a model") {
				refused = await ctx
					.inferenceAccounting("discovery")(ctx.model!)
					.catch((error: unknown) => error);
			}
			await submit(ctx);
		});
		const first = await f.review(UNCOMMITTED, { engine: LOOK });
		expect(first.record?.result?.findings).toMatchObject([{ status: "open" }]);
		const written = () =>
			manager.getEntries().filter((entry) => entry.type === "custom" || entry.type === "custom_message");
		const before = written();

		const { work, record } = await f.review(UNCOMMITTED, { engine: LOOK, previousRunId: first.workId });
		expect(work).toMatchObject({ outcome: "failed", error: "Review accounting source changed" });
		expect(record).toBeUndefined();
		// No run record, no accounting notice, and the finding the engine found fixed stays open.
		expect(written()).toEqual(before);
		// The engine's next model session does not start.
		if (then === "asks a model") expect(String(refused)).toContain("Review accounting could not be retained");
	},
);

describe("a start that is refused", () => {
	const limited = {
		parameters: {
			type: "object",
			properties: { depth: { type: "integer", minimum: 1, maximum: 3 }, exec: { type: "boolean" } },
		},
		localOnly: ["exec"],
	} satisfies Partial<ReviewEngineDeclaration>;

	it.each<
		[
			string,
			Partial<ConversationReviewOptions>,
			ReviewStartError["code"],
			string,
			{ readonly engine?: Partial<ReviewEngineDeclaration>; readonly untrusted?: boolean }?,
		]
	>([
		["an unknown engine", { engine: "ext:nobody/none" }, "invalid_input", "Unknown review engine: ext:nobody/none"],
		[
			"a target the engine does not review",
			{ engine: LOOK },
			"invalid_input",
			"The Look engine does not review a uncommitted target",
			{ engine: { targets: ["commit"] } },
		],
		[
			"an engine closed to phones",
			{ engine: LOOK, remote: true },
			"not_allowed",
			"The Look engine is not available to remote clients",
			{ engine: { remoteSafe: false } },
		],
		[
			"a run for the engine to build on",
			{ engine: LOOK, parentRunId: "review:parent" },
			"invalid_input",
			"A review on the Look engine does not build on an earlier run",
		],
		[
			"a parameter out of bounds",
			{ engine: LOOK, engineParams: { depth: 9 } },
			"invalid_input",
			"depth must be at most 3",
			{ engine: limited },
		],
		[
			"a phone's local-only parameter",
			{ engine: LOOK, engineParams: { exec: true }, remote: true },
			"not_allowed",
			"exec can only be set by a client at the host",
			{ engine: limited },
		],
		[
			"an unknown standard option",
			{ engineParams: { depth: 1 } },
			"invalid_input",
			"Unknown standard review option; expected streamlined",
		],
		[
			"a streamlined option that is no boolean",
			{ engineParams: { streamlined: "yes" } },
			"invalid_input",
			"streamlined must be a boolean",
		],
		[
			"streamlined verification in an untrusted project",
			{ engineParams: { streamlined: true } },
			"not_allowed",
			"Streamlined verification requires a trusted project.",
			{ untrusted: true },
		],
		["an unavailable tool", { tools: ["bash", "read"] }, "invalid_input", "Not available to reviews: read"],
		[
			"an unavailable tool on an engine",
			{ engine: LOOK, tools: ["teleport"] },
			"invalid_input",
			"Not available to reviews: teleport",
		],
		[
			"a setup without tools",
			{ setup: { command: "npm ci" } },
			"invalid_input",
			"A review's setup applies with auxiliary tools: name them in tools",
		],
	])(
		"for %s captures nothing, creates no work and holds no worktree",
		async (_name, options, code, message, given) => {
			const f = await fixture();
			const run = vi.fn(async () => {});
			f.register(run, given?.engine);
			if (given?.untrusted) f.session.settingsManager.setProjectTrusted(false);
			const { capture } = watchSnapshots();
			const holds = { taken: 0, released: 0 };
			const hold = f.session.holdWorkDirectory.bind(f.session);
			vi.spyOn(f.session, "holdWorkDirectory").mockImplementation(() => {
				const release = hold();
				holds.taken++;
				return () => {
					holds.released++;
					release();
				};
			});

			const refused = await f.start(UNCOMMITTED, options).catch((error: unknown) => error);
			expect(refused).toBeInstanceOf(ReviewStartError);
			expect(refused).toMatchObject({ code, message });
			expect(capture).not.toHaveBeenCalled();
			expect(run).not.toHaveBeenCalled();
			expect(f.reviews()).toEqual([]);
			expect(holds).toEqual({ taken: 1, released: 1 });
		},
	);
});

describe.each(PATHS)("the snapshot of a review on the %s path is disposed once", (path) => {
	it.each(["completed", "failed", "cancelled"] as const)("when it is %s", async (outcome) => {
		const f = await fixture();
		const entered = Promise.withResolvers<void>();
		const cancelled = async (signal: AbortSignal | undefined): Promise<void> => {
			const aborted = new Promise<void>((resolve) =>
				signal?.addEventListener("abort", () => resolve(), { once: true }),
			);
			entered.resolve();
			await aborted;
		};
		f.register(async (ctx) => {
			if (outcome === "cancelled") return await cancelled(ctx.signal);
			if (outcome === "failed") throw new Error("crashed");
			await submit(ctx);
		});
		f.harness.faux.setResponses(
			outcome === "completed"
				? nothingFound()
				: outcome === "failed"
					? [fauxAssistantMessage("No report."), fauxAssistantMessage("Still none.")]
					: [
							async (_context, options) => {
								await cancelled(options?.signal);
								return fauxAssistantMessage("Stopped.");
							},
						],
		);
		const { disposals } = watchSnapshots();
		const { workId } = await f.start(UNCOMMITTED, on(path));
		if (outcome === "cancelled") {
			await entered.promise;
			expect(disposals()).toEqual([0]);
			await f.session.work.cancel(workId);
		}
		const { work, record } = await f.ended(workId);
		expect(work?.outcome).toBe(outcome);
		expect(record?.status).toBe(outcome);
		expect(disposals()).toEqual([1]);
	});

	it("when it follows a run of another target", async () => {
		const f = await fixture();
		f.register(async (ctx) => await submit(ctx));
		const other = await f.review({ kind: "commit", sha: "HEAD" }, { engine: LOOK });
		const { disposals } = watchSnapshots();
		await expect(f.start(UNCOMMITTED, { ...on(path), previousRunId: other.workId })).rejects.toThrow(
			"reviewed another target",
		);
		expect(disposals()).toEqual([1]);
		expect(f.reviews()).toHaveLength(1);
	});

	it("when three reviews run already", async () => {
		const f = await fixture();
		f.register(async (ctx) => await submit(ctx));
		const release = Promise.withResolvers<void>();
		onTestFinished(() => release.resolve());
		for (let running = 0; running < 3; running++) {
			await f.session.work.start("review", reviewWorkInput("review.uncommitted", "changes"), async () => {
				await release.promise;
				return { outcome: "completed" };
			});
		}
		const { disposals } = watchSnapshots();
		await expect(f.start(UNCOMMITTED, on(path))).rejects.toMatchObject({ code: "limit" });
		expect(disposals()).toEqual([1]);
		release.resolve();
	});
});

describe("what the built-in review and an engine's still do differently", () => {
	/** The conversation is bound to a pull request whose head it has checked out; its history is fetched locally. */
	async function boundPullRequest(f: Fixture) {
		f.git("checkout", "-b", "topic");
		f.git("commit", "-am", "change");
		f.git("remote", "add", "origin", "https://github.com/volt-hq/project.git");
		const head = f.git("rev-parse", "topic");
		const pullRequest = {
			providerId: "github",
			number: 1271,
			title: "Change",
			body: "",
			url: "https://github.com/volt-hq/project/pull/1271",
			baseRefName: "main",
			headRefName: "topic",
			baseRefOid: f.git("rev-parse", "main"),
			headRefOid: head,
		};
		const fetchPlan = {
			remote: "origin",
			remoteUrl: f.cwd,
			base: { remoteRef: "refs/heads/main", localRef: "refs/review/base" },
			head: { remoteRef: "refs/heads/topic", localRef: "refs/review/head" },
			diffCommand: "git diff main...topic",
		};
		const manifest = {
			status: "complete" as const,
			capturedAt: new Date().toISOString(),
			linkedIssueCount: 0,
			discussionEntryCount: 0,
			renderedLinkedIssueCount: 0,
			renderedDiscussionEntryCount: 0,
			renderedBytes: 0,
			limitations: [],
			fingerprint: "d".repeat(64),
		};
		const context = vi.spyOn(githubCliCodeHostProvider, "capturePullRequestContext").mockResolvedValue({
			ok: true,
			pullRequest,
			fetchPlan,
			context: { manifest, linkedIssues: [], discussionEntries: [], rendered: "" },
		});
		const identity = vi
			.spyOn(githubCliCodeHostProvider, "capturePullRequestIdentity")
			.mockResolvedValue({ ok: true, pullRequest, fetchPlan });
		const verify = vi.spyOn(githubCliCodeHostProvider, "verifyPullRequestHead").mockResolvedValue();
		await f.session.sessionWriter.recordPrReviewBinding({
			workspaceName: "project",
			workspaceGeneration: 1,
			worktreeId: "review-1271",
			cwd: f.cwd,
			sourceCwd: f.cwd,
			commonDirectory: join(f.cwd, ".git"),
			pullRequest: {
				provider: "github",
				url: pullRequest.url,
				number: pullRequest.number,
				title: pullRequest.title,
				repository: "volt-hq/project",
				headRefName: "topic",
				headRefOid: head,
			},
			repositoryId: "github:github.com/volt-hq/project",
			headRepositoryId: "github:github.com/volt-hq/project",
			remote: "origin",
		});
		return { context, identity, verify };
	}

	it("captures a pull request for an engine by its identity only, without its discussion", async () => {
		const f = await fixture();
		const { context, identity, verify } = await boundPullRequest(f);
		const { captured } = watchSnapshots();
		f.register(async (ctx) => await submit(ctx));
		const { work, record } = await f.review({ kind: "pr" }, { engine: LOOK });
		expect(work).toMatchObject({ outcome: "completed" });
		expect(record?.target).toMatchObject({ identity: { kind: "pr", pullRequest: { number: 1271 } } });
		expect(record?.target.context).toBeUndefined();
		expect(identity).toHaveBeenCalledOnce();
		expect(context).not.toHaveBeenCalled();
		expect(captured[0]!.snapshot.codeHostContext).toBeUndefined();
		// The checkout is checked again before the engine runs.
		expect(verify).toHaveBeenCalledOnce();
	});

	it.each(PATHS)(
		"ends the %s review of a checkout that changed since the capture, disposing it once",
		async (path) => {
			const f = await fixture();
			const { verify } = await boundPullRequest(f);
			verify.mockImplementation(async () => writeFileSync(f.file, "late edit\n"));
			const { disposals } = watchSnapshots();
			const run = vi.fn(async () => {});
			f.register(run);
			const { work, record } = await f.review({ kind: "pr" }, on(path));
			expect(work).toMatchObject({ outcome: "failed", error: PR_CHECKOUT_CHANGED });
			// Only the engine's review keeps a record of it.
			if (path === "engine") {
				expect(record).toMatchObject({ status: "failed", engine: LOOK, errorMessage: PR_CHECKOUT_CHANGED });
			} else expect(record).toBeUndefined();
			expect(run).not.toHaveBeenCalled();
			expect(f.harness.faux.state.callCount).toBe(0);
			expect(disposals()).toEqual([1]);
		},
	);

	it("refuses the built-in review without a model, and starts an engine's", async () => {
		const f = await fixture();
		vi.spyOn(f.session, "model", "get").mockReturnValue(undefined);
		const { disposals } = watchSnapshots();
		await expect(f.start(UNCOMMITTED)).rejects.toThrow("No model available for review. Use /model to select one.");
		expect(f.reviews()).toEqual([]);
		expect(disposals()).toEqual([1]);

		let model: ReviewEngineContext["model"] | "not run" = "not run";
		f.register(async (ctx) => {
			model = ctx.model;
			await submit(ctx);
		});
		expect((await f.review(UNCOMMITTED, { engine: LOOK })).work).toMatchObject({ outcome: "completed" });
		expect(model).toBeUndefined();
	});

	it("builds an engine's review on no earlier run it was not given, where the built-in one says why it is full", async () => {
		const f = await fixture();
		f.register(async (ctx) => await submit(ctx));
		await f.review(UNCOMMITTED, { engine: LOOK });
		const { record } = await f.review(UNCOMMITTED, { engine: LOOK });
		expect(record?.status).toBe("completed");
		expect(record).not.toHaveProperty("parentRunId");
		expect(record).not.toHaveProperty("incrementalFallbackReason");

		f.harness.faux.setResponses(nothingFound());
		const builtIn = await f.review(UNCOMMITTED);
		expect(builtIn.record?.incrementalFallbackReason).toBe("No compatible prior completed review exists.");
	});

	it("shows an engine's own progress and names the engine in the title, whatever its parameters are called", async () => {
		const f = await fixture();
		let params: unknown;
		f.register(
			async (ctx) => {
				params = ctx.params;
				ctx.progress({ text: "Wave 1" });
				const request = await ctx.inferenceAccounting("discovery")(ctx.model!);
				await request.observe(undefined, 0, true, true);
				await submit(ctx);
			},
			{ parameters: { type: "object", properties: { streamlined: { type: "boolean", default: false } } } },
		);
		const shown: unknown[] = [];
		const { work, record } = await f.review(
			UNCOMMITTED,
			{ engine: LOOK, engineParams: { streamlined: true } },
			{
				prepare: prepareReviewWorkflow,
				execute: async (options) => {
					const { progress } = options.work!;
					options.work!.progress = (value, detail) => {
						shown.push([value.text, detail]);
						progress(value, detail);
					};
					return await executeReviewWorkflow(options);
				},
			},
		);
		expect(params).toEqual({ streamlined: true });
		expect(work).toMatchObject({ outcome: "completed", title: "Review uncommitted changes with Look" });
		// Neither the host's stages nor the usage it accounts replace what the engine reports.
		expect(shown).toEqual([
			["Reviewing uncommitted changes with Look", undefined],
			["Wave 1", undefined],
		]);
		expect(record?.usage?.summary.requests).toBe(1);
	});

	it("prepares no native probe for an engine's review, and leaves the origin unredeemed", async () => {
		const { source, host } = await probeFixture();
		const { session } = source;
		const origin = issueReviewOrigin(source, { profile: "local", host, revoked: new AbortController().signal });
		const options = {
			target: UNCOMMITTED,
			cwd: source.cwd,
			sessionManager: session.sessionManager,
			settingsManager: session.settingsManager,
			modelRegistry: session.modelRegistry,
			currentModel: session.model,
		};
		const prepared = await prepareReviewWorkflow({
			...options,
			engine: { id: LOOK, label: "Look" },
			probeOrigin: origin,
		});
		await prepared.resolution.dispose();
		expect(prepared.probe).toBeUndefined();
		// The origin was a valid one: the built-in review's preparation still takes it.
		expect(prepareProbeAdmission(origin, options)).toBeDefined();
	});
});
