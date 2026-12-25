/**
 * Regression for #1271: the built-in review and a review on an extension's engine take one path, from the check of the
 * start to the run record. What was missing in the engine's: a phone read the host's own error when the run record
 * could not be written, and a log replaced while the engine ran got its records. What the two still do differently is
 * pinned here where no other test does.
 */

import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { HostFrame } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createLoopbackClient } from "../../../src/client/protocol-client.ts";
import { PR_CHECKOUT_CHANGED } from "../../../src/core/pr-review-binding.ts";
import {
	executeReviewWorkflow,
	prepareReviewWorkflow,
	REMOTE_REVIEW_FAILURE_MESSAGE,
} from "../../../src/core/review.ts";
import {
	type ReviewEngineContext,
	type ReviewEngineDeclaration,
	ReviewStartError,
} from "../../../src/core/review-engine.ts";
import { issueReviewOrigin, prepareProbeAdmission } from "../../../src/core/review-probe/admission.ts";
import type { ConversationReviewOptions } from "../../../src/core/review-start.ts";
import { REVIEW_RUN_CUSTOM_ENTRY_TYPE } from "../../../src/core/review-state.ts";
import { reviewWorkInput } from "../../../src/core/review-work.ts";
import { probeFixture } from "../probe-fixture.ts";
import {
	boundPullRequest,
	connectPhone,
	fixture,
	LOOK,
	nothingFound,
	on,
	PATHS,
	submit,
	UNCOMMITTED,
	watchSnapshots,
} from "../review-start-fixture.ts";

afterEach(() => vi.restoreAllMocks());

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
		const phone = await connectPhone(f);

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
		// Only the capture shows what the review is of, so it ends the review instead of refusing it.
		const { work, record } = await f.review(UNCOMMITTED, { ...on(path), previousRunId: other.workId });
		expect(work).toMatchObject({ outcome: "failed", error: expect.stringContaining("reviewed another target") });
		expect(record).toBeUndefined();
		expect(disposals()).toEqual([1]);
	});
});

it.each(PATHS)("captures nothing for a review on the %s path when three run already", async (path) => {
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
	const { capture } = watchSnapshots();
	await expect(f.start(UNCOMMITTED, on(path))).rejects.toMatchObject({ code: "limit" });
	expect(capture).not.toHaveBeenCalled();
	expect(f.reviews()).toHaveLength(3);
	release.resolve();
});

describe("what the built-in review and an engine's still do differently", () => {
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
		const { capture } = watchSnapshots();
		await expect(f.start(UNCOMMITTED)).rejects.toThrow("No model available for review. Use /model to select one.");
		expect(f.reviews()).toEqual([]);
		expect(capture).not.toHaveBeenCalled();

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
