import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall, type Usage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExtensionRuntime, loadExtensions } from "../../src/core/extensions/loader.ts";
import { closeExtensionGroup } from "../../src/core/extensions/thread-host.ts";
import * as review from "../../src/core/review.ts";
import { REMOTE_REVIEW_FAILURE_MESSAGE, type ReviewCheckoutSetup } from "../../src/core/review.ts";
import {
	type ReviewEngineCheckout,
	type ReviewEngineContext,
	type ReviewEngineDeclaration,
	ReviewEngineDeclarationError,
	ReviewEngineParametersError,
	ReviewEngineRegistry,
	type ReviewEngineResult,
	ReviewEngineSubmissionError,
	resolveReviewEngineParameters,
	validateReviewEngine,
} from "../../src/core/review-engine.ts";
import { startEngineReview } from "../../src/core/review-engine-run.ts";
import { projectReviewRun } from "../../src/core/review-projection.ts";
import type { ReviewCandidateReport, ReviewVerificationReport } from "../../src/core/review-report.ts";
import * as reviewSnapshots from "../../src/core/review-snapshot.ts";
import { listReviewRuns, recordReviewFindingOutcome } from "../../src/core/review-state.ts";
import type { ReviewUsageAttempt } from "../../src/core/review-usage.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { SettingsManager } from "../../src/core/settings-manager.ts";
import { commitUnwrittenFiles, TOO_LONG_NAME } from "../utilities/byte-review-repository.ts";
import { gitFixture } from "../utilities/git-fixture.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

const SWARM = "ext:swarm-review/swarm";

function git(cwd: string, ...args: string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8" });
	if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
	return result.stdout.trim();
}

const initializeBaseRepository = gitFixture((cwd) => {
	mkdirSync(join(cwd, "src"), { recursive: true });
	git(cwd, "init", "--initial-branch=main");
	git(cwd, "config", "user.email", "review@example.com");
	git(cwd, "config", "user.name", "Review Test");
	writeFileSync(
		join(cwd, "src", "value.ts"),
		"export function divide(amount: number, divisor: number) {\n\treturn amount / divisor;\n}\n",
	);
	git(cwd, "add", ".");
	git(cwd, "commit", "-m", "initial");
});

/** A repository whose working tree changes `src/value.ts` (line 2) and adds an unsupported binary file. */
function initializeRepository(cwd: string): void {
	initializeBaseRepository(cwd);
	writeFileSync(
		join(cwd, "src", "value.ts"),
		"export function divide(amount: number, divisor: number) {\n\tif (divisor === 0) return amount;\n\treturn amount / divisor;\n}\n",
	);
}

/** The change of {@link initializeRepository} as a commit that also adds a file whose name no system here can hold. */
function commitTooLongName(cwd: string): { kind: "commit"; sha: string } {
	git(cwd, "add", "src");
	return { kind: "commit", sha: commitUnwrittenFiles(cwd, [TOO_LONG_NAME]) };
}

/** Why {@link commitTooLongName}'s head has no checkout. */
const TOO_LONG_REASON =
	process.platform === "win32" ? "cannot be represented in this Windows checkout" : "File name too long";

/** `settings`, for a project the user did or did not trust. */
function trustedAs(settings: SettingsManager, trusted: boolean): SettingsManager {
	vi.spyOn(settings, "isProjectTrusted").mockReturnValue(trusted);
	return settings;
}

function candidates(overrides: Partial<ReviewCandidateReport["candidates"][number]> = {}): ReviewCandidateReport {
	return {
		summary: "One introduced defect was found.",
		limitations: [],
		candidates: [
			{
				candidateId: "candidate-1",
				title: "Zero returns the numerator",
				body: "The added zero guard returns a plausible but incorrect value.",
				trigger: "Call divide with a zero divisor.",
				impact: "Callers receive the numerator as the result.",
				category: "correctness",
				rootCauseKey: "zero-divisor-returns-input",
				priority: 2,
				confidence: 0.95,
				changeLocation: { path: "src/value.ts", side: "head", startLine: 2, endLine: 2 },
				evidenceLocations: [],
				...overrides,
			},
		],
	};
}

function verification(assessment: "complete" | "incomplete" = "complete"): ReviewVerificationReport {
	return {
		summary: "Two verifiers confirmed the candidate.",
		assessment,
		...(assessment === "incomplete" ? { challenge: "A changed hunk remains uninspected." } : {}),
		decisions: [
			{
				candidateId: "candidate-1",
				outcome: "accept",
				method: "Two independent verifiers compared the exact base and head blobs.",
				rationale: "The added branch returns amount when divisor is zero.",
				confidence: 0.98,
			},
		],
		priorFindingDecisions: [],
		limitations: [],
	};
}

function engine(
	run: (ctx: ReviewEngineContext) => Promise<void>,
	overrides: Partial<ReviewEngineDeclaration> = {},
): ReviewEngineDeclaration {
	return {
		id: SWARM,
		label: "Swarm",
		description: "Many reviewers, clustered, each cluster verified twice.",
		targets: ["uncommitted", "branch", "commit"],
		remoteSafe: false,
		run,
		...overrides,
	};
}

/** Review the whole change the way a careful engine does: the inventory, every hunk's diff, then the result. */
async function reviewCarefully(
	ctx: ReviewEngineContext,
	result: Partial<ReviewEngineResult> = {},
): Promise<ReturnType<ReviewEngineContext["submit"]>> {
	const files = ctx.changedFiles();
	const pass = ctx.pass();
	const delivery = pass.diff(
		files.flatMap((file) => file.hunks.map((hunk) => hunk.id)),
		64 * 1024,
	);
	expect(delivery.omitted).toEqual([]);
	return await ctx.submit({ candidates: candidates(), verification: verification(), ...result });
}

describe("review engines", () => {
	const harnesses: Harness[] = [];
	const cleanups: Array<() => void> = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const cleanup of cleanups.splice(0)) cleanup();
		for (const harness of harnesses.splice(0)) await harness.cleanup();
	});

	/** Count the snapshots the host resolves and disposes. */
	function watchSnapshots(): { resolved: () => number; disposed: () => number } {
		let resolved = 0;
		let disposed = 0;
		const resolve = reviewSnapshots.resolveReviewSnapshot;
		vi.spyOn(reviewSnapshots, "resolveReviewSnapshot").mockImplementation(async (...args) => {
			const snapshot = await resolve(...args);
			if ("error" in snapshot) return snapshot;
			resolved++;
			const dispose = snapshot.dispose.bind(snapshot);
			snapshot.dispose = async () => {
				disposed++;
				await dispose();
			};
			return snapshot;
		});
		return { resolved: () => resolved, disposed: () => disposed };
	}

	async function fixture(options: HarnessOptions = {}) {
		const harness = await createHarness(options);
		harnesses.push(harness);
		initializeRepository(harness.tempDir);
		const start = async (
			declaration: ReviewEngineDeclaration,
			options: {
				remote?: boolean;
				trusted?: boolean;
				target?: Parameters<typeof startEngineReview>[0]["target"];
				previousRunId?: string;
				followUps?: boolean;
				/** Start it in a conversation with no model, as the host's own verification then has none. */
				noModel?: boolean;
				controls?: { includeOptional?: boolean };
				tools?: readonly string[];
				setup?: ReviewCheckoutSetup;
			} = {},
		) => {
			const { workId } = await startEngineReview({
				engine: declaration,
				target: options.target ?? { kind: "uncommitted" },
				remote: options.remote ?? false,
				...(options.previousRunId === undefined ? {} : { previousRunId: options.previousRunId }),
				...(options.followUps === undefined ? {} : { followUps: options.followUps }),
				...(options.controls === undefined ? {} : { controls: options.controls }),
				...(options.tools === undefined ? {} : { tools: options.tools }),
				...(options.setup === undefined ? {} : { setup: options.setup }),
				cwd: harness.tempDir,
				work: harness.session.work,
				modelRegistry: harness.session.modelRegistry,
				...(options.noModel ? {} : { model: harness.session.model }),
				agentDir: harness.tempDir,
				settingsManager: trustedAs(harness.settingsManager, options.trusted ?? true),
				sessionManager: harness.session.sessionManager!,
				sessionWriter: harness.session.sessionWriter,
			});
			await harness.session.work.settled(workId);
			return {
				workId,
				work: harness.session.work.get(workId),
				runs: listReviewRuns(harness.session.sessionManager!),
			};
		};
		return { harness, start };
	}

	describe("declarations", () => {
		const valid = (): ReviewEngineDeclaration => engine(async () => {});

		it("keeps a valid declaration and refuses what an author must fix", () => {
			expect(validateReviewEngine(valid())).toMatchObject({
				id: SWARM,
				remoteSafe: false,
				targets: ["uncommitted", "branch", "commit"],
			});
			expect(validateReviewEngine({ ...valid(), cost: "Slower.", remoteSafe: true })).toMatchObject({
				cost: "Slower.",
				remoteSafe: true,
			});
			for (const broken of [
				{ id: "swarm" },
				{ id: "standard" },
				{ id: "ext:/swarm" },
				{ label: "" },
				{ label: "x".repeat(501) },
				{ description: undefined },
				{ cost: 3 },
				{ targets: [] },
				{ targets: ["uncommitted", "everything"] },
				{ targets: "uncommitted" },
				{ remoteSafe: "yes" },
				{ run: undefined },
			]) {
				expect(() => validateReviewEngine({ ...valid(), ...broken }), JSON.stringify(broken)).toThrow(
					ReviewEngineDeclarationError,
				);
			}
			expect(() => validateReviewEngine(undefined)).toThrow(ReviewEngineDeclarationError);
		});

		const parameters = {
			type: "object",
			properties: {
				workers: { type: "integer", title: "Workers", minimum: 1, maximum: 32, default: 30 },
				model: { type: "string", maxLength: 100 },
				thinking: { type: "string", enum: ["low", "high"], default: "high" },
				exec: { type: "boolean", default: false },
			},
			required: ["model"],
		} as const;

		it("declares parameters the way a manifest declares settings, and refuses what a manifest would", () => {
			const engineWith = (extra: Record<string, unknown>) => validateReviewEngine({ ...valid(), ...extra });
			const kept = engineWith({ parameters, localOnly: ["exec", "exec"] });
			expect(kept.parameters?.properties.workers).toEqual(parameters.properties.workers);
			expect(kept.localOnly).toEqual(["exec"]);
			expect(Object.isFrozen(kept.parameters)).toBe(true);
			expect(Object.isFrozen(kept.parameters?.properties)).toBe(true);
			// What is kept is a copy: the author changing its declaration afterwards changes nothing.
			const authored = structuredClone(parameters) as unknown as { properties: { workers: { default: number } } };
			const copy = engineWith({ parameters: authored });
			authored.properties.workers.default = 99;
			expect(copy.parameters?.properties.workers).toMatchObject({ default: 30 });

			for (const [name, broken, message] of [
				[
					"a parameter that is not a setting",
					{ type: "object", properties: { x: { type: "number" } } },
					"parameters",
				],
				[
					"a default outside its bounds",
					{ type: "object", properties: { x: { type: "integer", minimum: 5, default: 1 } } },
					"must be at least 5",
				],
				["a credential", { type: "object", properties: { apiToken: { type: "string" } } }, "names a credential"],
				[
					"a required parameter that is not declared",
					{ type: "object", properties: {}, required: ["x"] },
					"not declared",
				],
				[
					"a name that shadows a review option",
					{ type: "object", properties: { focus: { type: "string" } } },
					"named like a review option: focus",
				],
				[
					"a name that shadows the engine flag",
					{ type: "object", properties: { engine: { type: "string" } } },
					"named like a review option: engine",
				],
				[
					"a format other than model",
					{ type: "object", properties: { workerModel: { type: "string", format: "uri" } } },
					"workerModel",
				],
				[
					"a model mark on an enum",
					{ type: "object", properties: { workerModel: { type: "string", enum: ["a"], format: "model" } } },
					"workerModel",
				],
				[
					"a model mark on a boolean",
					{ type: "object", properties: { workerModel: { type: "boolean", format: "model" } } },
					"workerModel",
				],
				[
					"a model mark on an integer",
					{ type: "object", properties: { workerModel: { type: "integer", format: "model" } } },
					"workerModel",
				],
			] as const) {
				expect(() => engineWith({ parameters: broken }), name).toThrow(message);
			}
			expect(() => engineWith({ parameters, localOnly: ["nope"] })).toThrow(
				"localOnly must list declared parameters",
			);
			expect(() => engineWith({ localOnly: ["exec"] })).toThrow("localOnly must list declared parameters");
			expect(() => engineWith({ parameters, localOnly: "exec" })).toThrow("localOnly must list declared parameters");
		});

		it("checks a run's parameters against the declaration, over its defaults", () => {
			const engine = validateReviewEngine({ ...valid(), parameters, localOnly: ["exec"] });
			const resolve = (supplied: Record<string, unknown> | undefined, remote = false) =>
				resolveReviewEngineParameters(engine, supplied, { remote });
			expect(resolve({ model: "gpt" })).toEqual({ workers: 30, thinking: "high", exec: false, model: "gpt" });
			expect(resolve({ model: "gpt", workers: 4, exec: true })).toEqual({
				workers: 4,
				thinking: "high",
				exec: true,
				model: "gpt",
			});
			const refused = (
				supplied: Record<string, unknown> | undefined,
				remote = false,
			): ReviewEngineParametersError => {
				try {
					resolve(supplied, remote);
				} catch (error) {
					if (error instanceof ReviewEngineParametersError) return error;
					throw error;
				}
				throw new Error("Expected the parameters to be refused");
			};
			expect(refused(undefined).message).toBe("model is required");
			expect(refused({ model: "gpt", workers: 0 }).message).toBe("workers must be at least 1");
			expect(refused({ model: "gpt", workers: "many" }).message).toBe("workers must be an integer");
			expect(refused({ model: "gpt", thinking: "max" }).message).toContain("thinking must be one of");
			expect(refused({ model: "gpt", extra: 1 }).message).toBe("extra is not a parameter of the Swarm engine");
			// Every problem is named, not just the first.
			expect(refused({ workers: 99, extra: 1 }).message).toBe(
				"workers must be at most 32; extra is not a parameter of the Swarm engine; model is required",
			);
			expect(refused(undefined).reason).toBe("invalid");
			// A remote client may leave a local-only parameter at its default and may not set it.
			expect(resolve({ model: "gpt" }, true).exec).toBe(false);
			const local = refused({ model: "gpt", exec: true }, true);
			expect(local).toMatchObject({ reason: "local_only", message: "exec can only be set by a client at the host" });
			expect(resolve({ model: "gpt", exec: true }, false).exec).toBe(true);
			// An engine with no parameters takes none.
			expect(resolveReviewEngineParameters(validateReviewEngine(valid()), undefined, { remote: false })).toEqual({});
			expect(() =>
				resolveReviewEngineParameters(validateReviewEngine(valid()), { a: 1 }, { remote: false }),
			).toThrow("a is not a parameter");
		});

		it("keeps the mark of an option that names a model, and takes the same values as without it", () => {
			const setting = { type: "string", maxLength: 100 } as const;
			const engineWith = (workerModel: Record<string, unknown>) =>
				validateReviewEngine({ ...valid(), parameters: { type: "object", properties: { workerModel } } });
			const marked = engineWith({ ...setting, format: "model" });
			expect(marked.parameters?.properties.workerModel).toEqual({ ...setting, format: "model" });

			const outcome = (engine: ReviewEngineDeclaration, workerModel: unknown, remote: boolean): unknown => {
				try {
					return resolveReviewEngineParameters(engine, { workerModel }, { remote });
				} catch (error) {
					return (error as Error).message;
				}
			};
			for (const remote of [false, true]) {
				for (const [value, expected] of [
					["gpt-6-luna", { workerModel: "gpt-6-luna" }],
					["provider/gone", { workerModel: "provider/gone" }],
					["x".repeat(101), "workerModel must be at most 100 characters"],
					[3, "workerModel must be a string"],
					["two\nlines", "workerModel must be one line without control characters"],
				] as const) {
					expect(outcome(marked, value, remote), String(value)).toEqual(expected);
					expect(outcome(engineWith(setting), value, remote), String(value)).toEqual(expected);
				}
			}
		});

		it("registers an engine once and removes only its own registration", () => {
			const registry = new ReviewEngineRegistry();
			const remove = registry.register(valid());
			expect(registry.get(SWARM)?.label).toBe("Swarm");
			expect(registry.list().map((entry) => entry.id)).toEqual([SWARM]);
			expect(() => registry.register(valid())).toThrow("already registered");
			remove();
			expect(registry.get(SWARM)).toBeUndefined();
			const replacement = registry.register(valid());
			remove();
			expect(registry.get(SWARM)).toBeDefined();
			replacement();
			expect(registry.list()).toEqual([]);
		});
	});

	it("runs an engine as review work and records its result as the host would", async () => {
		const { harness, start } = await fixture();
		let ended: ReviewEngineContext | undefined;
		let submission: Awaited<ReturnType<ReviewEngineContext["submit"]>> | undefined;
		const { workId, work, runs } = await start(
			engine(async (ctx) => {
				ended = ctx;
				ctx.progress({ text: "Wave 1" });
				ctx.checkpoint({ text: "Verifying" });
				ctx.output("Swarm report\n");
				expect(ctx.target).toMatchObject({
					kind: "uncommitted",
					description: expect.stringContaining("uncommitted"),
					commonDirectory: realpathSync(join(harness.tempDir, ".git")),
					// Optional findings are included unless the review leaves them out.
					controls: { scope: [], effort: "standard", includeOptional: true },
				});
				submission = await reviewCarefully(ctx, { commandsRun: ["npm test"] });
			}),
		);

		expect(workId).toMatch(/^review:/);
		expect(work).toMatchObject({
			kind: "review",
			outcome: "completed",
			result: {
				summary: "Review complete: 1 finding.",
				data: { findingsCount: 1, completionStatus: "complete" },
				output: { text: "Swarm report\n" },
			},
		});
		expect(submission).toEqual({ completionStatus: "complete", findings: 1, followUps: 0, rejected: [], errors: [] });
		expect(runs.runs).toHaveLength(1);
		const [record] = runs.runs;
		expect(record).toMatchObject({
			runId: workId,
			engine: SWARM,
			workflowAction: "review.uncommitted",
			status: "completed",
			options: { scope: [], effort: "standard" },
			result: { completionStatus: "complete", overallCorrectness: "incorrect" },
		});
		const [finding] = record!.result!.findings;
		// The host names the finding and anchors it; the engine's candidate id is not the finding's.
		expect(finding).toMatchObject({
			status: "open",
			title: "Zero returns the numerator",
			changeLocation: { path: "src/value.ts", side: "head", startLine: 2, endLine: 2 },
			verification: { outcome: "accepted", method: expect.stringContaining("Two independent verifiers") },
		});
		expect(finding!.id).not.toBe("candidate-1");
		expect(finding!.fingerprint).toMatch(/^[0-9a-f]{64}$/);
		// Coverage is what the host observed: the diff it delivered and the inventory it gave.
		expect(record!.result!.coverage).toMatchObject({
			changedFileInventoryComplete: true,
			hunksInspected: [expect.any(String)],
			uncheckedAreas: [],
			commandsRun: ["npm test"],
		});
		expect(record!.result!.coverage.residualRisk).not.toContain(
			"Static review only. This review did not run tests or runtime checks.",
		);
		// Nothing of the host's remains reachable once the run ended.
		expect(() => ended!.pass()).toThrow("The review has ended");
		await expect(ended!.checkout()).rejects.toThrow("The review has ended");
		expect(() => ended!.inferenceAccounting("discovery")).toThrow("The review has ended");
		expect(harness.session.work.list().filter((item) => item.kind === "review")).toHaveLength(1);
	});

	it("shows the usage of a run as unavailable when the engine reports none and the host ran no pass", async () => {
		const { start } = await fixture();
		const { runs } = await start(engine(async (ctx) => void (await reviewCarefully(ctx))));
		const [record] = runs.runs;
		expect(record?.status).toBe("completed");
		expect(record?.usage).toBeUndefined();
		expect(projectReviewRun(record!, true).usage).toEqual({ status: "unavailable" });
	});

	it("gives the engine the conversation's models and whether its project is trusted, to run model sessions of its own", async () => {
		const { harness, start } = await fixture();
		const seen: Array<{ registry: unknown; model: unknown; trusted: boolean }> = [];
		const declaration = engine(async (ctx) => {
			seen.push({ registry: ctx.modelRegistry, model: ctx.model, trusted: ctx.isProjectTrusted() });
			await reviewCarefully(ctx);
		});
		await start(declaration);
		await start(declaration, { trusted: false });
		expect(seen.map((entry) => entry.trusted)).toEqual([true, false]);
		expect(seen[0]?.registry).toBe(harness.session.modelRegistry);
		expect(seen[0]?.model).toBe(harness.session.model);
		// The registry resolves the models the engine's options name.
		expect(harness.session.model).toBeDefined();
		expect(
			(seen[0]?.registry as typeof harness.session.modelRegistry).getAvailable().map((model) => model.id),
		).toContain(harness.session.model?.id);
	});

	it("says a static review was static, and what it never delivered is unchecked", async () => {
		const { start } = await fixture();
		const { runs, work } = await start(
			engine(async (ctx) => {
				// No inventory call and no diff delivered: the host observed neither.
				await ctx.submit({ candidates: candidates(), verification: verification() });
			}),
		);
		expect(work).toMatchObject({ outcome: "completed", result: { data: { completionStatus: "incomplete" } } });
		const [record] = runs.runs;
		expect(record).toMatchObject({ status: "incomplete", engine: SWARM });
		expect(record!.result!.coverage.uncheckedAreas).toEqual([
			"Changed-file inventory was not paged to completion.",
			expect.stringContaining("Changed file was not fully inspected"),
		]);
		expect(record!.result!.coverage.residualRisk[0]).toBe(
			"Static review only. This review did not run tests or runtime checks.",
		);
		expect(record!.result!.overallCorrectness).toBeUndefined();
	});

	it("credits a hunk to the run once any pass was given all of it", async () => {
		const { start } = await fixture();
		const { runs } = await start(
			engine(async (ctx) => {
				const hunkIds = ctx.changedFiles().flatMap((file) => file.hunks.map((hunk) => hunk.id));
				const first = ctx.pass();
				const second = ctx.pass();
				// A budget too small for the hunk delivers nothing and credits nothing.
				expect(first.diff(hunkIds, 10)).toMatchObject({ delivered: [], omitted: hunkIds });
				expect(first.coverage().hunksInspected).toEqual([]);
				expect(second.diff(hunkIds, 64 * 1024).delivered).toEqual(hunkIds);
				expect(first.coverage().hunksInspected).toEqual([]);
				expect(second.coverage().hunksInspected).toEqual(hunkIds);
				expect(() => first.diff(["no-such-hunk"], 1024)).toThrow("not in this review snapshot");
				await ctx.submit({ candidates: candidates(), verification: verification() });
			}),
		);
		expect(runs.runs[0]).toMatchObject({ status: "completed" });
	});

	it("gives a pass the host's snapshot tools, whose reads count", async () => {
		const { start } = await fixture();
		const { runs } = await start(
			engine(async (ctx) => {
				const pass = ctx.pass();
				const tools = pass.tools();
				expect(tools.map((tool) => tool.name)).toEqual(
					expect.arrayContaining(["review_changed_files", "review_diff", "review_file"]),
				);
				expect(tools.map((tool) => tool.name)).not.toContain("review_context");
				const changedFiles = tools.find((tool) => tool.name === "review_changed_files")!;
				const diff = tools.find((tool) => tool.name === "review_diff")!;
				await changedFiles.execute("call-1", {}, undefined, undefined, undefined as never);
				await diff.execute("call-2", { path: "src/value.ts" }, undefined, undefined, undefined as never);
				expect(pass.coverage()).toMatchObject({
					changedFileInventoryComplete: true,
					diffFilesFullyRead: ["src/value.ts"],
					hunksInspected: [expect.any(String)],
				});
				await ctx.submit({ candidates: candidates(), verification: verification() });
			}),
		);
		expect(runs.runs[0]).toMatchObject({ status: "completed", result: { coverage: { uncheckedAreas: [] } } });
	});

	it("says whether the snapshot has a text file at a path, without counting it as read", async () => {
		const { harness, start } = await fixture();
		const cwd = harness.tempDir;
		// Beside the changed file: one the change deletes, and a binary one it adds.
		writeFileSync(join(cwd, "gone.txt"), "deleted by the change\n");
		git(cwd, "add", "gone.txt");
		git(cwd, "commit", "-m", "add a file to delete");
		rmSync(join(cwd, "gone.txt"));
		writeFileSync(join(cwd, "binary.dat"), Buffer.from([0, 1, 2, 0]));
		let answers: Record<string, boolean> | undefined;
		let notCanonical: unknown;
		const spellings: unknown[] = [];
		const { runs } = await start(
			engine(async (ctx) => {
				answers = {
					changedHead: await ctx.hasTextFile("src/value.ts", "head"),
					changedBase: await ctx.hasTextFile("src/value.ts", "base"),
					deletedHead: await ctx.hasTextFile("gone.txt", "head"),
					deletedBase: await ctx.hasTextFile("gone.txt", "base"),
					binary: await ctx.hasTextFile("binary.dat", "head"),
					missing: await ctx.hasTextFile("src/missing.ts", "head"),
					directory: await ctx.hasTextFile("src", "head"),
				};
				notCanonical = await ctx.hasTextFile("src/100%.ts", "head").catch((error: unknown) => error);
				for (const path of ["./src/value.ts", "src/value.ts/"]) {
					spellings.push(await ctx.hasTextFile(path, "head").catch((error: unknown) => error));
				}
				await reviewCarefully(ctx);
			}),
		);
		expect(answers).toEqual({
			changedHead: true,
			changedBase: true,
			deletedHead: false,
			deletedBase: true,
			binary: false,
			missing: false,
			directory: false,
		});
		expect(notCanonical).toMatchObject({ message: expect.stringContaining("uppercase %HH") });
		// A spelling the snapshot would read is still not the reference a report must carry.
		expect(spellings).toEqual([
			expect.objectContaining({ message: expect.stringContaining("must not traverse") }),
			expect.objectContaining({ message: expect.stringContaining("must not traverse") }),
		]);
		// The engine was given the diff, and read no file: asking whether one exists is not reading it.
		expect(runs.runs[0]?.result?.coverage.hunksInspected).toHaveLength(2);
		expect(runs.runs[0]?.result?.coverage.filesInspected).toEqual([]);
	});

	it("hands a released checkout to the next caller reset to the head, without setting it up again", async () => {
		const { start } = await fixture();
		let first: ReviewEngineCheckout | undefined;
		let held: ReviewEngineCheckout | undefined;
		let reused:
			| { path: string; value: string; leftBehind: boolean; nestedLeftBehind: boolean; setupRuns: string }
			| undefined;
		const { work } = await start(
			engine(async (ctx) => {
				first = await ctx.checkout();
				held = await ctx.checkout();
				writeFileSync(join(first.path, "src", "value.ts"), "changed\n");
				writeFileSync(join(first.path, "left-behind"), "untracked\n");
				// An untracked repository of its own, as a test fixture running `git init` leaves.
				mkdirSync(join(first.path, "nested"));
				git(join(first.path, "nested"), "init");
				writeFileSync(join(first.path, "nested", "file"), "untracked\n");
				await first.release();
				await first.release();
				const next = await ctx.checkout();
				reused = {
					path: next.path,
					value: readFileSync(join(next.path, "src", "value.ts"), "utf8"),
					leftBehind: existsSync(join(next.path, "left-behind")),
					nestedLeftBehind: existsSync(join(next.path, "nested")),
					setupRuns: readFileSync(join(next.path, "installed", "runs"), "utf8"),
				};
				await reviewCarefully(ctx);
			}),
			{
				// What it installs is ignored, as installed dependencies are.
				setup: {
					command:
						"mkdir -p installed .git/info && echo installed/ >> .git/info/exclude && echo run >> installed/runs",
				},
			},
		);
		expect(work?.outcome).toBe("completed");
		// A checkout someone holds is never handed out again.
		expect(held?.path).not.toBe(first?.path);
		// The released one is: its tracked files restored, its untracked ones gone, what the setup installed kept.
		expect(reused?.path).toBe(first?.path);
		expect(reused?.value).toContain("if (divisor === 0) return amount;");
		expect(reused?.leftBehind).toBe(false);
		expect(reused?.nestedLeftBehind).toBe(false);
		expect(reused?.setupRuns.trim()).toBe("run");
		// Releasing once the review ended does nothing, and never fails.
		await expect(held!.release()).resolves.toBeUndefined();
	});

	it("resets the initialized submodules of a released checkout as well", async () => {
		const { harness, start } = await fixture();
		const origin = mkdtempSync(join(tmpdir(), "volt-review-submodule-"));
		try {
			git(origin, "init", "--initial-branch=main");
			git(origin, "config", "user.email", "review@example.com");
			git(origin, "config", "user.name", "Review Test");
			writeFileSync(join(origin, "file.txt"), "original\n");
			git(origin, "add", ".");
			git(origin, "commit", "-m", "initial");
			// Git refuses local submodule URLs unless file transport is allowed.
			const url = origin.replaceAll("\\", "/");
			git(harness.tempDir, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", url, "lib");
			git(harness.tempDir, "commit", "-m", "add submodule");
			let first: ReviewEngineCheckout | undefined;
			let reused: { path: string; value: string; leftBehind: boolean; nestedLeftBehind: boolean } | undefined;
			const { work } = await start(
				engine(async (ctx) => {
					first = await ctx.checkout();
					const lib = join(first.path, "lib");
					writeFileSync(join(lib, "file.txt"), "changed\n");
					writeFileSync(join(lib, "left-behind"), "untracked\n");
					mkdirSync(join(lib, "nested"));
					git(join(lib, "nested"), "init");
					writeFileSync(join(lib, "nested", "file"), "untracked\n");
					await first.release();
					const next = await ctx.checkout();
					reused = {
						path: next.path,
						value: readFileSync(join(next.path, "lib", "file.txt"), "utf8").trim(),
						leftBehind: existsSync(join(next.path, "lib", "left-behind")),
						nestedLeftBehind: existsSync(join(next.path, "lib", "nested")),
					};
					await reviewCarefully(ctx);
				}),
				{ setup: { command: "git -c protocol.file.allow=always submodule --quiet update --init" } },
			);
			expect(work?.outcome).toBe("completed");
			// Reused, with the submodule's tracked file restored and its untracked ones gone.
			expect(reused?.path).toBe(first?.path);
			expect(reused?.value).toBe("original");
			expect(reused?.leftBehind).toBe(false);
			expect(reused?.nestedLeftBehind).toBe(false);
		} finally {
			rmSync(origin, { recursive: true, force: true, maxRetries: 10 });
		}
	});

	it("reuses a released checkout whose head has a gitlink with no .gitmodules entry", async () => {
		const { harness, start } = await fixture();
		// A nested repository committed by accident: a gitlink that `git submodule` cannot map to a URL.
		git(harness.tempDir, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},vendor/x`);
		// Without its directory the uncommitted snapshot would record the gitlink as deleted.
		mkdirSync(join(harness.tempDir, "vendor", "x"), { recursive: true });
		git(harness.tempDir, "commit", "-m", "add a gitlink");
		let first: ReviewEngineCheckout | undefined;
		let gitlinkReached = false;
		let reused: { path: string; value: string; leftBehind: boolean; setupRuns: string } | undefined;
		const { work } = await start(
			engine(async (ctx) => {
				first = await ctx.checkout();
				gitlinkReached = existsSync(join(first.path, "vendor", "x"));
				writeFileSync(join(first.path, "src", "value.ts"), "changed\n");
				writeFileSync(join(first.path, "left-behind"), "untracked\n");
				await first.release();
				const next = await ctx.checkout();
				reused = {
					path: next.path,
					value: readFileSync(join(next.path, "src", "value.ts"), "utf8"),
					leftBehind: existsSync(join(next.path, "left-behind")),
					setupRuns: readFileSync(join(next.path, "installed", "runs"), "utf8"),
				};
				await reviewCarefully(ctx);
			}),
			{
				setup: {
					command:
						"mkdir -p installed .git/info && echo installed/ >> .git/info/exclude && echo run >> installed/runs",
				},
			},
		);
		expect(work?.outcome).toBe("completed");
		expect(gitlinkReached).toBe(true);
		expect(reused?.path).toBe(first?.path);
		expect(reused?.value).toContain("if (divisor === 0) return amount;");
		expect(reused?.leftBehind).toBe(false);
		expect(reused?.setupRuns.trim()).toBe("run");
	});

	it.each([
		{ mapping: "without a .gitmodules entry", gitmodules: false },
		{ mapping: "with a .gitmodules entry", gitmodules: true },
	])(
		"resets a gitlink the setup cloned rather than initialized, nested ones included, $mapping",
		async ({ gitmodules }) => {
			const { harness, start } = await fixture();
			const origins = mkdtempSync(join(tmpdir(), "volt-review-gitlink-"));
			try {
				const repository = (name: string, file: string): string => {
					const path = join(origins, name);
					mkdirSync(path);
					git(path, "init", "--initial-branch=main");
					git(path, "config", "user.email", "review@example.com");
					git(path, "config", "user.name", "Review Test");
					writeFileSync(join(path, file), "original\n");
					git(path, "add", ".");
					git(path, "commit", "-m", "initial");
					return path;
				};
				const inner = repository("inner", "inner.txt");
				const lib = repository("lib", "lib.txt");
				git(lib, "update-index", "--add", "--cacheinfo", `160000,${git(inner, "rev-parse", "HEAD")},inner`);
				git(lib, "commit", "-m", "add inner");
				const recorded = git(lib, "rev-parse", "HEAD");
				const url = (path: string): string => path.replaceAll("\\", "/");
				git(harness.tempDir, "update-index", "--add", "--cacheinfo", `160000,${recorded},vendor/x`);
				mkdirSync(join(harness.tempDir, "vendor", "x"), { recursive: true });
				if (gitmodules) {
					writeFileSync(
						join(harness.tempDir, ".gitmodules"),
						`[submodule "x"]\n\tpath = vendor/x\n\turl = ${url(lib)}\n`,
					);
					git(harness.tempDir, "add", ".gitmodules");
				}
				git(harness.tempDir, "commit", "-m", "add vendor/x");
				let first: ReviewEngineCheckout | undefined;
				let reused:
					| {
							path: string;
							head: string;
							lib: string;
							libLeftBehind: boolean;
							inner: string;
							innerLeftBehind: boolean;
							setupRuns: string;
					  }
					| undefined;
				const { work } = await start(
					engine(async (ctx) => {
						first = await ctx.checkout();
						const x = join(first.path, "vendor", "x");
						writeFileSync(join(x, "lib.txt"), "changed\n");
						git(
							x,
							"-c",
							"user.email=review@example.com",
							"-c",
							"user.name=Review Test",
							"commit",
							"-am",
							"drift",
						);
						writeFileSync(join(x, "left-behind"), "untracked\n");
						writeFileSync(join(x, "inner", "inner.txt"), "changed\n");
						writeFileSync(join(x, "inner", "left-behind"), "untracked\n");
						await first.release();
						const next = await ctx.checkout();
						const y = join(next.path, "vendor", "x");
						reused = {
							path: next.path,
							head: git(y, "rev-parse", "HEAD"),
							lib: readFileSync(join(y, "lib.txt"), "utf8").trim(),
							libLeftBehind: existsSync(join(y, "left-behind")),
							inner: readFileSync(join(y, "inner", "inner.txt"), "utf8").trim(),
							innerLeftBehind: existsSync(join(y, "inner", "left-behind")),
							setupRuns: readFileSync(join(next.path, "installed", "runs"), "utf8").trim(),
						};
						await reviewCarefully(ctx);
					}),
					{
						setup: {
							command: [
								`git clone --quiet "${url(lib)}" vendor/x`,
								`git clone --quiet "${url(inner)}" vendor/x/inner`,
								"mkdir -p installed .git/info",
								"echo installed/ >> .git/info/exclude",
								"echo run >> installed/runs",
							].join(" && "),
						},
					},
				);
				expect(work?.outcome).toBe("completed");
				expect(reused).toEqual({
					path: first?.path,
					head: recorded,
					lib: "original",
					libLeftBehind: false,
					inner: "original",
					innerLeftBehind: false,
					setupRuns: "run",
				});
			} finally {
				rmSync(origins, { recursive: true, force: true, maxRetries: 10 });
			}
		},
	);

	it("drops a released checkout whose gitlink leads to a repository outside it, leaving that repository alone", async () => {
		const { harness, start } = await fixture();
		const origins = mkdtempSync(join(tmpdir(), "volt-review-gitlink-"));
		try {
			const lib = join(origins, "lib");
			mkdirSync(lib);
			git(lib, "init", "--initial-branch=main");
			git(lib, "config", "user.email", "review@example.com");
			git(lib, "config", "user.name", "Review Test");
			writeFileSync(join(lib, "lib.txt"), "original\n");
			git(lib, "add", ".");
			git(lib, "commit", "-m", "initial");
			const recorded = git(lib, "rev-parse", "HEAD");
			// A repository of the user's that has the recorded commit, and moved past it.
			const outside = join(origins, "outside");
			git(origins, "clone", "--quiet", lib, outside);
			writeFileSync(join(outside, "lib.txt"), "later\n");
			git(outside, "-c", "user.email=review@example.com", "-c", "user.name=Review Test", "commit", "-am", "later");
			const outsideHead = git(outside, "rev-parse", "HEAD");
			git(harness.tempDir, "update-index", "--add", "--cacheinfo", `160000,${recorded},vendor/x`);
			mkdirSync(join(harness.tempDir, "vendor", "x"), { recursive: true });
			git(harness.tempDir, "commit", "-m", "add vendor/x");
			let first: ReviewEngineCheckout | undefined;
			let nextPath: string | undefined;
			const { work } = await start(
				engine(async (ctx) => {
					first = await ctx.checkout();
					writeFileSync(
						join(first.path, "vendor", "x", ".git"),
						`gitdir: ${join(outside, ".git").replaceAll("\\", "/")}\n`,
					);
					await first.release();
					nextPath = (await ctx.checkout()).path;
					await reviewCarefully(ctx);
				}),
			);
			expect(work?.outcome).toBe("completed");
			expect(nextPath).toBeDefined();
			expect(nextPath).not.toBe(first?.path);
			expect(git(outside, "rev-parse", "HEAD")).toBe(outsideHead);
			expect(git(outside, "status", "--porcelain")).toBe("");
		} finally {
			rmSync(origins, { recursive: true, force: true, maxRetries: 10 });
		}
	});

	it("leaves a checkout released after cancellation as it is, never handing it out again", async () => {
		const { harness } = await fixture();
		const started = Promise.withResolvers<void>();
		let first: ReviewEngineCheckout | undefined;
		let afterRelease: { leftBehind: boolean; nextPath: string } | undefined;
		const { workId } = await startEngineReview({
			engine: engine(async (ctx) => {
				first = await ctx.checkout();
				writeFileSync(join(first.path, "left-behind"), "untracked\n");
				started.resolve();
				await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
				await first.release();
				const next = await ctx.checkout();
				afterRelease = { leftBehind: existsSync(join(first.path, "left-behind")), nextPath: next.path };
			}),
			target: { kind: "uncommitted" },
			remote: false,
			cwd: harness.tempDir,
			work: harness.session.work,
			modelRegistry: harness.session.modelRegistry,
			model: harness.session.model,
			agentDir: harness.tempDir,
			settingsManager: harness.settingsManager,
			sessionManager: harness.session.sessionManager!,
			sessionWriter: harness.session.sessionWriter,
		});
		await started.promise;
		await harness.session.work.cancel(workId);
		await harness.session.work.settled(workId);
		expect(harness.session.work.get(workId)).toMatchObject({ outcome: "cancelled" });
		// Not reset, and not reused: it is removed with the others when the review ends.
		expect(afterRelease?.leftBehind).toBe(true);
		expect(afterRelease?.nextPath).not.toBe(first?.path);
		expect(existsSync(first!.path)).toBe(false);
	});

	describe("submitting", () => {
		it("drops candidates the host rejects with their decisions, and keeps the rest", async () => {
			const { start } = await fixture();
			let submission: Awaited<ReturnType<ReviewEngineContext["submit"]>> | undefined;
			let validation: Awaited<ReturnType<ReviewEngineContext["validate"]>> | undefined;
			const report = candidates();
			const stray = {
				...report.candidates[0]!,
				candidateId: "candidate-2",
				rootCauseKey: "unchanged-line",
				changeLocation: { path: "src/value.ts", side: "head" as const, startLine: 1, endLine: 1 },
			};
			const both = { ...report, candidates: [...report.candidates, stray] };
			const decisions = [
				...verification().decisions,
				{ ...verification().decisions[0]!, candidateId: "candidate-2" },
			];
			const { runs } = await start(
				engine(async (ctx) => {
					validation = await ctx.validate(both);
					submission = await reviewCarefully(ctx, {
						candidates: both,
						verification: { ...verification(), decisions },
					});
				}),
			);
			expect(validation).toEqual({
				accepted: ["candidate-1"],
				errors: [expect.stringContaining("does not overlap a changed head line")],
			});
			expect(submission).toMatchObject({ findings: 1, rejected: ["candidate-2"], completionStatus: "complete" });
			expect(runs.runs[0]!.result!.findings).toHaveLength(1);
		});

		it("refuses a result that cannot stand and lets the engine submit again", async () => {
			const { start } = await fixture();
			const failures: unknown[] = [];
			const { runs } = await start(
				engine(async (ctx) => {
					const files = ctx.changedFiles();
					ctx.pass().diff(
						files.flatMap((file) => file.hunks.map((hunk) => hunk.id)),
						64 * 1024,
					);
					const attempts: ReviewEngineResult[] = [
						// A candidate with no decision.
						{ candidates: candidates(), verification: { ...verification(), decisions: [] } },
						// An incomplete assessment that names no challenge.
						{ candidates: candidates(), verification: { ...verification(), assessment: "incomplete" } },
						// A report that is not the host's shape.
						{ candidates: { summary: "x" } as never, verification: verification() },
					];
					for (const attempt of attempts) {
						try {
							await ctx.submit(attempt);
						} catch (error) {
							failures.push(error);
						}
					}
					await ctx.submit({ candidates: candidates(), verification: verification() });
					await expect(ctx.submit({ candidates: candidates(), verification: verification() })).rejects.toThrow(
						"already submitted",
					);
				}),
			);
			expect(failures).toHaveLength(3);
			for (const failure of failures) expect(failure).toBeInstanceOf(ReviewEngineSubmissionError);
			expect((failures[0] as ReviewEngineSubmissionError).errors).toEqual([
				"Missing verification decision for candidate-1",
			]);
			expect((failures[1] as ReviewEngineSubmissionError).errors).toEqual([
				"Incomplete verification requires a challenge",
			]);
			expect((failures[2] as ReviewEngineSubmissionError).errors[0]).toContain("candidates:");
			expect(runs.runs[0]).toMatchObject({ status: "completed" });
		});

		it("keeps a candidate the checks complained about out of the result, even when they let it through", async () => {
			const { start } = await fixture();
			let validation: Awaited<ReturnType<ReviewEngineContext["validate"]>> | undefined;
			let submission: Awaited<ReturnType<ReviewEngineContext["submit"]>> | undefined;
			const { runs } = await start(
				engine(async (ctx) => {
					// P3 in a review that leaves optional findings out is an error, though the anchor itself is fine.
					const optional = candidates({ priority: 3 });
					validation = await ctx.validate(optional);
					submission = await reviewCarefully(ctx, { candidates: optional });
				}),
				{ controls: { includeOptional: false } },
			);
			expect(validation).toEqual({ accepted: [], errors: ["candidates[0] uses P3 without includeOptional"] });
			expect(submission).toMatchObject({ findings: 0, rejected: ["candidate-1"], completionStatus: "complete" });
			expect(runs.runs[0]).toMatchObject({
				status: "completed",
				result: { findings: [], overallCorrectness: "correct" },
			});
		});

		it("keeps the follow-ups a decision accepts, and says which it left out for want of one", async () => {
			const { start } = await fixture();
			let submission: Awaited<ReturnType<ReviewEngineContext["submit"]>> | undefined;
			const followUp = (followUpId: string, rootCauseKey: string, line: number) => ({
				followUpId,
				title: `Follow-up ${followUpId}`,
				body: "A defect outside the change.",
				category: "correctness",
				rootCauseKey,
				priority: 2 as const,
				location: { path: "src/value.ts", side: "head" as const, startLine: line, endLine: line },
			});
			const accept = (followUpId: string) => ({
				followUpId,
				outcome: "accept" as const,
				method: "Read the head file.",
				rationale: "It is there.",
				confidence: 0.8,
			});
			const { runs } = await start(
				engine(async (ctx) => {
					expect(ctx.followUps).toBe(true);
					submission = await reviewCarefully(ctx, {
						candidates: {
							...candidates(),
							followUps: [followUp("f1", "unchecked-amount", 1), followUp("f2", "missing-brace", 4)],
						},
						// f1 is decided twice, f2 never.
						verification: { ...verification(), followUpDecisions: [accept("f1"), accept("f1")] },
					});
				}),
				{ followUps: true },
			);
			// Follow-ups never affect the verdict: the submission stands, and says what it left out.
			expect(submission).toEqual({
				completionStatus: "complete",
				findings: 1,
				followUps: 1,
				rejected: [],
				errors: ["followUpDecisions[1] duplicates follow-up f1", "Missing follow-up decision for f2"],
			});
			expect(runs.runs[0]).toMatchObject({ status: "completed" });
			expect(runs.runs[0]!.result!.followUps).toEqual([expect.objectContaining({ title: "Follow-up f1" })]);
		});
	});

	describe("following an earlier run", () => {
		/** The host's verification of earlier findings, reporting `decisions`. */
		const hostDecides = (
			decisions: Array<{ findingId: string; outcome: "open" | "fixed" | "uncertain"; candidateId?: string }>,
			usage?: Usage,
		) =>
			fauxAssistantMessage(
				fauxToolCall("report_review_verification", {
					summary: "Decided the earlier findings.",
					assessment: "complete",
					decisions: [],
					priorFindingDecisions: decisions.map((decision) => ({
						...decision,
						method: "Read the head.",
						rationale: "Checked it.",
						confidence: 0.9,
					})),
					limitations: [],
				}),
				{ stopReason: "toolUse", usage },
			);
		/** What one model request reports it used. */
		const used = (input: number, cost: number): Usage => ({
			availability: "complete",
			input,
			output: 2,
			cacheRead: 3,
			cacheWrite: 4,
			totalTokens: input + 9,
			cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
		});
		type Phase = ReviewUsageAttempt["phase"];
		/** One request of an engine's session of `phase`, settled with `usage`. */
		const reports = async (ctx: ReviewEngineContext, phase: Phase, usage: Usage) => {
			const request = await ctx.inferenceAccounting(phase)(ctx.model!);
			await request.observe(usage, 0, true, true);
		};
		/** One model session an engine runs on `model`, which reports what it used as `phase`. */
		const runsSession = async (
			harness: Harness,
			ctx: ReviewEngineContext,
			phase: Phase,
			model: ReviewEngineContext["model"],
		) => {
			const { session } = await createAgentSession({
				cwd: ctx.cwd,
				agentDir: harness.tempDir,
				authStorage: harness.authStorage,
				modelRegistry: ctx.modelRegistry,
				settingsManager: harness.settingsManager,
				sessionManager: SessionManager.inMemory(ctx.cwd),
				resourceLoader: createTestResourceLoader({ systemPrompt: "You review code." }),
				model,
				tools: [],
				disableMcp: true,
				inferenceAccounting: ctx.inferenceAccounting(phase),
			});
			try {
				// A named session makes no automatic naming request.
				await session.setSessionName(`Engine ${phase}`);
				await session.prompt("Review the change.");
			} finally {
				session.dispose();
				await session.waitForClosed();
			}
		};
		/**
		 * An engine Volt runs in a worker thread, loaded from files outside the reviewed repository. `body` is what it
		 * does with `ctx` before it submits; `runsSession(ctx, model, inferenceAccounting)` runs one model session.
		 */
		const isolatedEngine = async (body: string): Promise<ReviewEngineDeclaration> => {
			const directory = mkdtempSync(join(tmpdir(), "volt-isolated-engine-"));
			const owner = { WT_SESSION: directory };
			const runtime = createExtensionRuntime();
			cleanups.push(() => {
				runtime.invalidate("test complete");
				closeExtensionGroup(owner);
				rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
			});
			const path = join(directory, "index.ts");
			writeFileSync(
				path,
				`export const threadMode = "review-engine";
export const manifest = { id: "isolated", displayName: "Isolated", description: "Runs in a thread." };
export default function (volt) {
	volt.registerReviewEngine("isolated", {
		label: "Isolated",
		description: "Runs in a thread.",
		targets: ["uncommitted"],
		remoteSafe: false,
		run: async (ctx) => (await import("./engine.ts")).run(ctx),
	});
}
`,
			);
			writeFileSync(
				join(directory, "engine.ts"),
				`import { createAgentSession, defineTool } from "@hansjm10/volt-coding-agent";
import { Type } from "typebox";

const report = defineTool({
	name: "report",
	label: "Report",
	description: "Report the review.",
	parameters: Type.Object({}),
	// A function, which cannot cross the thread.
	executionMode: () => "parallel",
	execute: async () => ({ content: [], details: undefined }),
});

async function runsSession(ctx, model, inferenceAccounting) {
	const checkout = await ctx.checkout();
	try {
		const { session } = await createAgentSession({
			cwd: checkout.path,
			model,
			disableMcp: true,
			resourceLoader: {
				getSystemPrompt: () => "You review code.",
				getAgentsFiles: () => ({ agentsFiles: [] }),
			},
			customTools: [report],
			inferenceAccounting,
		});
		try {
			// A named session makes no automatic naming request.
			await session.setSessionName("Engine session");
			await session.prompt("Review the change.");
		} finally {
			session.dispose();
			await session.waitForClosed();
		}
	} finally {
		await checkout.release();
	}
}

export async function run(ctx) {
	${body}
	const files = await ctx.changedFiles();
	await ctx.pass().diff(files.flatMap((file) => file.hunks.map((hunk) => hunk.id)), 64 * 1024);
	await ctx.submit(${JSON.stringify({ candidates: candidates(), verification: verification() })});
}
`,
			);
			const { errors, extensions } = await loadExtensions([{ path, owner }], directory, undefined, runtime);
			expect(errors).toEqual([]);
			return extensions[0]!.reviewEngines.get("isolated")!;
		};
		/** A turn of the host's verification that inspects the snapshot before it reports. */
		const hostInspects = (usage: Usage) =>
			fauxAssistantMessage(fauxToolCall("review_changed_files", {}), { stopReason: "toolUse", usage });
		/** An engine that finds nothing new and says nothing of the earlier findings, which the host then decides. */
		const leavesUndecided = engine(async (ctx) => {
			await reviewCarefully(ctx, { candidates: nothing, verification: { ...verification(), decisions: [] } });
		});
		const second = (rootCauseKey: string, title: string) =>
			candidates({ candidateId: "candidate-2", rootCauseKey, title });
		const accept = (candidateId: string) => ({
			candidateId,
			outcome: "accept" as const,
			method: "Read it.",
			rationale: "It is there.",
			confidence: 0.9,
		});
		const nothing = { summary: "Nothing new.", limitations: [], candidates: [] };

		/** A first round that finds candidate-1, and also `extra` when given; resolves with the run and its findings. */
		async function firstRound(
			start: Awaited<ReturnType<typeof fixture>>["start"],
			extra?: ReviewCandidateReport["candidates"][number],
			target?: Parameters<typeof startEngineReview>[0]["target"],
		) {
			const first = await start(
				engine(async (ctx) => {
					await reviewCarefully(ctx, {
						candidates: { ...candidates(), candidates: [...candidates().candidates, ...(extra ? [extra] : [])] },
						verification: {
							...verification(),
							decisions: [...verification().decisions, ...(extra ? [accept(extra.candidateId)] : [])],
						},
					});
				}),
				{ target },
			);
			const findings = first.runs.runs.find((run) => run.runId === first.workId)?.result?.findings ?? [];
			return { runId: first.workId, findings };
		}

		it("counts a finding the engine reports again as open there, without the host, whatever an earlier round left it", async () => {
			const { harness, start } = await fixture();
			const first = await firstRound(start);
			const found = first.findings[0]!;
			// The second round leaves it uncertain: incomplete.
			const uncertain = await start(
				engine(async (ctx) => {
					await reviewCarefully(ctx, {
						candidates: nothing,
						verification: {
							...verification(),
							decisions: [],
							priorFindingDecisions: [
								{
									findingId: found.id,
									outcome: "uncertain",
									method: "Ran out.",
									rationale: "Unsure.",
									confidence: 0.4,
								},
							],
						},
					});
				}),
				{ previousRunId: first.runId },
			);
			expect(uncertain.work).toMatchObject({ outcome: "completed" });
			// The third reports it again without deciding it: open at its report, and the host has nothing to decide.
			const calls = harness.faux.state.callCount;
			const third = await start(
				engine(async (ctx) => {
					await reviewCarefully(ctx);
				}),
				{ previousRunId: uncertain.workId },
			);
			expect(third.runs.runs.find((run) => run.runId === third.workId)?.result).toMatchObject({
				completionStatus: "complete",
				overallCorrectness: "incorrect",
				findings: [{ id: found.id, status: "open" }],
			});
			expect(harness.faux.state.callCount).toBe(calls);
		});

		it("has the host decide an earlier finding the engine neither decided nor kept, even when its fingerprint went to another", async () => {
			const { harness, start } = await fixture();
			const first = await firstRound(start, second("other-cause", "Another defect").candidates[0]);
			const [a, b] = first.findings;
			if (!a || !b) throw new Error("Expected two findings");
			// The engine moves A to the candidate that carries B's fingerprint, and says nothing of B.
			harness.setResponses([hostDecides([{ findingId: b.id, outcome: "fixed" }])]);
			const next = await start(
				engine(async (ctx) => {
					await reviewCarefully(ctx, {
						candidates: second("other-cause", "Another defect"),
						verification: {
							...verification(),
							decisions: [accept("candidate-2")],
							priorFindingDecisions: [
								{
									findingId: a.id,
									outcome: "open",
									candidateId: "candidate-2",
									method: "Read it.",
									rationale: "Moved.",
									confidence: 0.9,
								},
							],
						},
					});
				}),
				{ previousRunId: first.runId },
			);
			expect(harness.faux.state.callCount).toBe(1);
			expect(next.runs.runs.find((run) => run.runId === next.workId)?.result?.findings).toEqual([
				expect.objectContaining({ id: a.id, status: "open" }),
			]);
			expect(next.runs.runs.find((run) => run.runId === first.runId)?.result?.findings).toEqual([
				expect.objectContaining({ id: a.id, status: "open" }),
				expect.objectContaining({ id: b.id, status: "fixed" }),
			]);
		});

		it("has the host decide it without tools and setup on a head the filesystem cannot hold", async () => {
			const { harness, start } = await fixture();
			const target = commitTooLongName(harness.tempDir);
			const first = await firstRound(start, undefined, target);
			const found = first.findings[0]!;
			let offered: string[] = [];
			harness.setResponses([
				(context) => {
					offered = (context.tools ?? []).map((tool) => tool.name);
					return hostDecides([{ findingId: found.id, outcome: "fixed" }]);
				},
			]);
			const next = await start(leavesUndecided, {
				target,
				previousRunId: first.runId,
				tools: ["bash"],
				setup: { command: "exit 3" },
			});
			expect(offered).toContain("review_diff");
			expect(offered).not.toContain("bash");
			const record = next.runs.runs.find((run) => run.runId === next.workId);
			expect(record).toMatchObject({ status: "completed", result: { findings: [] } });
			// The reason comes first: a compacted record keeps only the first residual risks.
			expect(record?.result?.coverage.residualRisk[0]).toContain("ran without its auxiliary tools");
			expect(record?.result?.coverage.residualRisk[0]).toContain(TOO_LONG_REASON);
			expect(record?.result?.coverage.residualRisk[0]).toContain(TOO_LONG_NAME);
			expect(next.runs.runs.find((run) => run.runId === first.runId)?.result?.findings).toEqual([
				expect.objectContaining({ id: found.id, status: "fixed" }),
			]);
		});

		it("keeps an earlier finding's id at the engine's report of it under another root cause, rather than twice", async () => {
			const { harness, start } = await fixture();
			const first = await firstRound(start);
			const found = first.findings[0]!;
			harness.setResponses([hostDecides([{ findingId: found.id, outcome: "open", candidateId: "candidate-2" }])]);
			const next = await start(
				engine(async (ctx) => {
					await reviewCarefully(ctx, {
						candidates: second("renamed-cause", "Zero returns the numerator, again"),
						verification: { ...verification(), decisions: [accept("candidate-2")] },
					});
				}),
				{ previousRunId: first.runId },
			);
			expect(next.runs.runs.find((run) => run.runId === next.workId)?.result?.findings).toEqual([
				expect.objectContaining({ id: found.id, status: "open", title: "Zero returns the numerator, again" }),
			]);
		});

		it("leaves what it could not decide uncertain, not dropped, without a model or when deciding fails", async () => {
			for (const failure of ["no model", "throws"] as const) {
				const { start } = await fixture();
				const first = await firstRound(start);
				const found = first.findings[0]!;
				if (failure === "throws") {
					vi.spyOn(review, "decidePreviousFindings").mockRejectedValueOnce(new Error("registry unavailable"));
				}
				const next = await start(
					engine(async (ctx) => {
						await reviewCarefully(ctx, {
							candidates: nothing,
							verification: { ...verification(), decisions: [] },
						});
					}),
					{ previousRunId: first.runId, noModel: failure === "no model" },
				);
				expect(next.runs.runs.find((run) => run.runId === next.workId)).toMatchObject({
					status: "incomplete",
					result: { completionStatus: "incomplete", findings: [{ id: found.id, status: "uncertain" }] },
				});
				expect(next.runs.runs.find((run) => run.runId === first.runId)?.result?.findings).toEqual([
					expect.objectContaining({ id: found.id, status: "open" }),
				]);
			}
		});

		it("records what the host's pass used, as partial because the engine's own sessions are unseen", async () => {
			const { harness, start } = await fixture();
			const first = await firstRound(start);
			const found = first.findings[0]!;
			harness.setResponses([
				hostInspects(used(10, 0.25)),
				hostDecides([{ findingId: found.id, outcome: "fixed" }], used(20, 0.5)),
			]);
			const next = await start(leavesUndecided, { previousRunId: first.runId });
			const record = next.runs.runs.find((run) => run.runId === next.workId)!;
			const model = harness.session.model!;
			const totals = {
				requests: 2,
				turns: 2,
				pendingRequests: 0,
				unavailableRequests: 0,
				partialRequests: 0,
				tokens: { input: 30, output: 4, cacheRead: 6, cacheWrite: 8 },
				estimatedCost: { input: 0.75, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.75 },
			};
			expect(record.status).toBe("completed");
			expect(record.usage).toMatchObject({ finalized: false, summary: { ...totals, status: "partial" } });
			expect(record.usage!.attempts).toEqual([
				{
					passId: 1,
					phase: "verification",
					purpose: "findings",
					round: 1,
					attempt: 1,
					kind: "turn",
					provider: model.provider,
					model: model.id,
					...totals,
				},
			]);
		});

		it("keeps what the host's pass had used when the review is cancelled", async () => {
			const { harness, start } = await fixture();
			const first = await firstRound(start);
			const held = Promise.withResolvers<void>();
			harness.setResponses([
				hostInspects(used(10, 0.25)),
				(_context, options) =>
					new Promise<AssistantMessage>((_resolve, reject) => {
						options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
						held.resolve();
					}),
			]);
			const ending = start(leavesUndecided, { previousRunId: first.runId });
			await held.promise;
			const running = harness.session.work
				.list()
				.find((item) => item.kind === "review" && item.outcome === undefined);
			await harness.session.work.cancel(running!.workId);
			const next = await ending;
			expect(next.work).toMatchObject({ outcome: "cancelled" });
			const record = next.runs.runs.find((run) => run.runId === next.workId)!;
			expect(record.status).toBe("cancelled");
			expect(record.usage?.summary).toMatchObject({
				status: "partial",
				requests: 2,
				tokens: { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 },
				estimatedCost: { input: 0.25, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.25 },
			});
		});

		it("fails the run when the accounting of the host's pass fails, whatever the pass decided", async () => {
			const { harness, start } = await fixture();
			const first = await firstRound(start);
			vi.spyOn(review, "decidePreviousFindings").mockImplementationOnce(async ({ accounting, findings }) => {
				// A model id the accounting cannot keep. The pass swallows the failure, as the real one does.
				await accounting
					.start(
						{ passId: 1, phase: "verification", purpose: "findings", round: 1, attempt: 1, kind: "turn" },
						{ ...harness.session.model!, id: "m".repeat(257) },
					)
					.catch(() => undefined);
				return {
					decisions: findings.map((finding) => ({
						findingId: finding.id,
						outcome: "fixed",
						method: "Read the head.",
						rationale: "Checked it.",
						confidence: 0.9,
					})),
					commandsRun: [],
					failedVerificationAttempts: [],
				};
			});
			const next = await start(leavesUndecided, { previousRunId: first.runId });
			expect(next.work).toMatchObject({ outcome: "failed" });
			const record = next.runs.runs.find((run) => run.runId === next.workId)!;
			expect(record.status).toBe("failed");
			expect(record.usage).toBeUndefined();
			expect(record.result).toBeUndefined();
			expect(next.runs.runs.find((run) => run.runId === first.runId)?.result?.findings).toEqual([
				expect.objectContaining({ id: first.findings[0]!.id, status: "open" }),
			]);
		});

		it("records a complete total of the sessions the engine reports and the host's pass, a row per phase and model", async () => {
			const { harness, start } = await fixture({ models: [{ id: "finder" }, { id: "checker" }] });
			const first = await firstRound(start);
			const answers = (usage: Usage) => fauxAssistantMessage("Done.", { usage });
			harness.setResponses([
				answers(used(10, 0.25)),
				answers(used(20, 0.5)),
				answers(used(40, 1)),
				hostDecides([{ findingId: first.findings[0]!.id, outcome: "fixed" }], used(80, 2)),
			]);
			const next = await start(
				engine(async (ctx) => {
					await runsSession(harness, ctx, "discovery", ctx.model);
					await runsSession(harness, ctx, "discovery", ctx.model);
					await runsSession(harness, ctx, "verification", harness.getModel("checker"));
					await leavesUndecided.run(ctx);
				}),
				{ previousRunId: first.runId },
			);
			expect(harness.getPendingResponseCount()).toBe(0);
			const record = next.runs.runs.find((run) => run.runId === next.workId)!;
			expect(record.status).toBe("completed");
			expect(record.usage).toMatchObject({
				finalized: true,
				summary: {
					status: "complete",
					requests: 4,
					turns: 4,
					pendingRequests: 0,
					tokens: { input: 150, output: 8, cacheRead: 12, cacheWrite: 16 },
					estimatedCost: { input: 3.75, output: 0, cacheRead: 0, cacheWrite: 0, total: 3.75 },
				},
			});
			expect(
				record.usage!.attempts.map(({ passId, phase, model, requests, tokens }) => ({
					passId,
					phase,
					model,
					requests,
					input: tokens?.input,
				})),
			).toEqual([
				{ passId: 1, phase: "verification", model: "finder", requests: 1, input: 80 },
				{ passId: 2, phase: "discovery", model: "finder", requests: 2, input: 30 },
				{ passId: 3, phase: "verification", model: "checker", requests: 1, input: 40 },
			]);
		});

		it("records a complete total of what the engine reports when the host runs no pass", async () => {
			const { start } = await fixture();
			const { runs } = await start(
				engine(async (ctx) => {
					await reports(ctx, "discovery", used(10, 0.25));
					await reports(ctx, "verification", used(20, 0.5));
					await reports(ctx, "presentation", used(40, 1));
					await reviewCarefully(ctx);
				}),
			);
			const [record] = runs.runs;
			expect(record!.usage!.attempts.map(({ passId, phase, requests }) => ({ passId, phase, requests }))).toEqual([
				{ passId: 2, phase: "discovery", requests: 1 },
				{ passId: 3, phase: "verification", requests: 1 },
				{ passId: 4, phase: "presentation", requests: 1 },
			]);
			expect(projectReviewRun(record!, true).usage).toMatchObject({
				status: "complete",
				requests: 3,
				tokens: { input: 70 },
				estimatedCost: { total: 1.75 },
			});
		});

		it("records a complete total of the sessions an isolated engine reports, a row per phase and model", async () => {
			const { harness, start } = await fixture({ models: [{ id: "finder" }, { id: "checker" }] });
			const answers = (usage: Usage) => fauxAssistantMessage("Done.", { usage });
			harness.setResponses([answers(used(10, 0.25)), answers(used(20, 0.5)), answers(used(40, 1))]);
			const { runs } = await start(
				await isolatedEngine(`
	const checker = ctx.modelRegistry.getAvailable().find((model) => model.id === "checker");
	await runsSession(ctx, ctx.model, ctx.inferenceAccounting("discovery"));
	await runsSession(ctx, ctx.model, ctx.inferenceAccounting("discovery"));
	await runsSession(ctx, checker, ctx.inferenceAccounting("verification"));`),
			);
			const record = runs.runs[0]!;
			expect(record.status, record.errorMessage).toBe("completed");
			expect(harness.getPendingResponseCount()).toBe(0);
			expect(record.usage).toMatchObject({
				finalized: true,
				summary: {
					status: "complete",
					requests: 3,
					turns: 3,
					pendingRequests: 0,
					tokens: { input: 70, output: 6, cacheRead: 9, cacheWrite: 12 },
					estimatedCost: { input: 1.75, output: 0, cacheRead: 0, cacheWrite: 0, total: 1.75 },
				},
			});
			expect(
				record.usage!.attempts.map(({ passId, phase, model, requests, tokens }) => ({
					passId,
					phase,
					model,
					requests,
					input: tokens?.input,
				})),
			).toEqual([
				{ passId: 2, phase: "discovery", model: "finder", requests: 2, input: 30 },
				{ passId: 3, phase: "verification", model: "checker", requests: 1, input: 40 },
			]);
		}, 60_000);

		it("keeps what an engine that threw had reported, never as complete with a request left open", async () => {
			const { start } = await fixture();
			const { runs } = await start(
				engine(async (ctx) => {
					await reports(ctx, "discovery", used(10, 0.25));
					await ctx.inferenceAccounting("verification")(ctx.model!);
					throw new Error("verifier crashed");
				}),
			);
			expect(runs.runs[0]).toMatchObject({
				status: "failed",
				errorMessage: "verifier crashed",
				usage: {
					finalized: true,
					summary: { status: "partial", requests: 2, pendingRequests: 1, tokens: { input: 10 } },
				},
			});
		});

		it("fails the run on an accounting failure the engine swallowed, before the host starts its own pass", async () => {
			const { start } = await fixture();
			const first = await firstRound(start);
			const decide = vi.spyOn(review, "decidePreviousFindings");
			const next = await start(
				engine(async (ctx) => {
					await expect(
						ctx.inferenceAccounting("discovery")({ ...ctx.model!, id: "m".repeat(257) }),
					).rejects.toThrow("Review accounting could not be retained");
					await leavesUndecided.run(ctx);
				}),
				{ previousRunId: first.runId },
			);
			expect(decide).not.toHaveBeenCalled();
			expect(next.work).toMatchObject({ outcome: "failed" });
			const record = next.runs.runs.find((run) => run.runId === next.workId)!;
			expect(record).toMatchObject({
				status: "failed",
				errorMessage: expect.stringContaining("Review accounting could not be retained"),
			});
			expect(record.usage).toBeUndefined();
			expect(record.result).toBeUndefined();
		});

		it("refuses a phase the accounting does not have, and accounts nothing for it", async () => {
			const { start } = await fixture();
			const { runs } = await start(
				engine(async (ctx) => {
					for (const phase of ["clustering", "toString"]) {
						expect(() => ctx.inferenceAccounting(phase as Phase)).toThrow(
							`Unknown review accounting phase "${phase}": use discovery, verification, presentation`,
						);
					}
					await reviewCarefully(ctx);
				}),
			);
			expect(runs.runs[0]?.status).toBe("completed");
			expect(runs.runs[0]?.usage).toBeUndefined();
		});

		it("opens an isolated engine's session with the context's accounting or none, and refuses any other", async () => {
			const { harness, start } = await fixture();
			harness.setResponses([fauxAssistantMessage("Done.", { usage: used(10, 0.25) })]);
			const { work, workId, runs } = await start(
				await isolatedEngine(`
	const refused = [];
	const refuses = (attempt) => attempt().catch((error) => refused.push(error.message));
	await refuses(async () => ctx.inferenceAccounting("discovery")(ctx.model));
	await refuses(() => runsSession(ctx, ctx.model, async () => ({ observe: async () => {} })));
	await refuses(() => runsSession(ctx, ctx.model, ctx.inferenceAccounting("clustering")));
	await refuses(() => runsSession(ctx, ctx.model, ctx.inferenceAccounting("")));
	ctx.output(JSON.stringify(refused));
	await runsSession(ctx, ctx.model);`),
			);
			const unknown = (phase: string) =>
				`Unknown review accounting phase "${phase}": use discovery, verification, presentation`;
			expect(work, runs.runs[0]?.errorMessage).toMatchObject({ outcome: "completed" });
			expect(JSON.parse(harness.session.work.output(workId)!.text)).toEqual([
				"The host accounts an isolated engine's sessions: pass ctx.inferenceAccounting(phase) to createAgentSession",
				"An isolated engine's session takes its inferenceAccounting from ctx.inferenceAccounting(phase)",
				unknown("clustering"),
				unknown(""),
			]);
			// Only the session that opened asked the model.
			expect(harness.faux.state.callCount).toBe(1);
			expect(runs.runs[0]).toMatchObject({ status: "completed" });
			expect(runs.runs[0]?.usage).toBeUndefined();
		}, 60_000);
	});

	it("does not report again a finding the user dismissed in the review it follows", async () => {
		const { harness, start } = await fixture();
		const both = {
			...candidates(),
			candidates: [
				...candidates().candidates,
				{
					...candidates().candidates[0]!,
					candidateId: "candidate-2",
					title: "Zero is not reported",
					rootCauseKey: "zero-divisor-unreported",
				},
			],
		};
		const decisions = [...verification().decisions, { ...verification().decisions[0]!, candidateId: "candidate-2" }];
		const first = await start(
			engine(
				async (ctx) =>
					void (await reviewCarefully(ctx, { candidates: both, verification: { ...verification(), decisions } })),
			),
		);
		const findings = first.runs.runs[0]!.result!.findings;
		const dismissed = findings.find((finding) => finding.title === "Zero returns the numerator")!;
		const open = findings.find((finding) => finding.title === "Zero is not reported")!;
		await recordReviewFindingOutcome(harness.session.sessionWriter, {
			runId: first.workId,
			findingId: dismissed.id,
			status: "dismissed",
			reason: "intentional",
		});

		// The engine reports both defects again and keeps the one still open.
		let previous: readonly string[] = [];
		let submission: Awaited<ReturnType<ReviewEngineContext["submit"]>> | undefined;
		const second = await start(
			engine(async (ctx) => {
				previous = ctx.previousFindings.map((finding) => finding.id);
				submission = await reviewCarefully(ctx, {
					candidates: both,
					verification: {
						...verification(),
						decisions,
						priorFindingDecisions: [
							{
								findingId: open.id,
								outcome: "open",
								candidateId: "candidate-2",
								method: "Read the head file.",
								rationale: "Still unreported.",
								confidence: 0.9,
							},
						],
					},
				});
			}),
			{ previousRunId: first.workId },
		);
		expect(previous).toEqual([open.id]);
		expect(submission).toMatchObject({ completionStatus: "complete", findings: 1, rejected: [], errors: [] });
		const record = second.runs.runs.find((run) => run.runId === second.workId)!;
		expect(record).toMatchObject({ status: "completed", parentRunId: first.workId });
		expect(record.result!.findings).toEqual([
			expect.objectContaining({ id: open.id, status: "open", title: "Zero is not reported" }),
		]);
		expect(record.result!.findings.map((finding) => finding.fingerprint)).not.toContain(dismissed.fingerprint);
	});

	it("checks the parameters against the engine that runs, for the client that asked", async () => {
		const { harness } = await fixture();
		const declared = (localOnly: string[]) =>
			engine(async (ctx) => void (await reviewCarefully(ctx)), {
				remoteSafe: true,
				parameters: { type: "object", properties: { exec: { type: "boolean", default: false } } },
				localOnly,
			});
		const run = (declaration: ReviewEngineDeclaration, params: Record<string, unknown>, remote: boolean) =>
			startEngineReview({
				engine: declaration,
				target: { kind: "uncommitted" },
				params,
				remote,
				cwd: harness.tempDir,
				work: harness.session.work,
				modelRegistry: harness.session.modelRegistry,
				model: harness.session.model,
				agentDir: harness.tempDir,
				settingsManager: harness.settingsManager,
				sessionManager: harness.session.sessionManager!,
				sessionWriter: harness.session.sessionWriter,
			});
		// A client was told `exec` is free to set; the engine that runs has since made it local-only.
		await expect(run(declared(["exec"]), { exec: true }, true)).rejects.toMatchObject({
			reason: "local_only",
			message: "exec can only be set by a client at the host",
		});
		await expect(run(declared([]), { exec: "yes" }, false)).rejects.toThrow("exec must be true or false");
		expect(harness.session.work.list().filter((item) => item.kind === "review")).toEqual([]);
	});

	it("bounds the commands an engine reports", async () => {
		const { start } = await fixture();
		const reported = await start(
			engine(async (ctx) => {
				const hunks = ctx.changedFiles().flatMap((file) => file.hunks.map((hunk) => hunk.id));
				ctx.pass().diff(hunks, 64 * 1024);
				await ctx.submit({
					candidates: { ...candidates(), candidates: [] },
					verification: { ...verification(), decisions: [] },
					commandsRun: ["npm   test\n  --  --run", `x${"y".repeat(600)}`],
					failedVerificationAttempts: ["bash: false"],
				});
			}),
		);
		const coverage = reported.runs.runs[0]!.result!.coverage;
		expect(coverage.commandsRun).toEqual(["npm test -- --run", `x${"y".repeat(499)}`]);
		expect(coverage.failedVerificationAttempts).toEqual(["bash: false"]);

		const refused: unknown[] = [];
		await start(
			engine(async (ctx) => {
				const empty = {
					candidates: { ...candidates(), candidates: [] },
					verification: { ...verification(), decisions: [] },
				};
				for (const bad of [
					{ commandsRun: "npm test" },
					{ commandsRun: [1] },
					{ commandsRun: Array.from({ length: 101 }, () => "x") },
					{ failedVerificationAttempts: "nope" },
				]) {
					await ctx.submit({ ...empty, ...bad } as never).catch((error: unknown) => refused.push(error));
				}
			}),
		);
		expect(refused).toHaveLength(4);
		expect((refused[0] as ReviewEngineSubmissionError).errors).toEqual(["commandsRun must be a list of strings"]);
		expect((refused[2] as ReviewEngineSubmissionError).errors).toEqual(["commandsRun lists more than 100 entries"]);
	});

	describe("how a run ends", () => {
		it("records a failure when the engine throws, and when it submits nothing", async () => {
			const { start } = await fixture();
			const thrown = await start(
				engine(async () => {
					throw new Error("the worker pool crashed");
				}),
			);
			expect(thrown.work).toMatchObject({ outcome: "failed", error: "the worker pool crashed" });
			expect(thrown.runs.runs[0]).toMatchObject({
				status: "failed",
				engine: SWARM,
				errorMessage: "the worker pool crashed",
			});
			expect(thrown.runs.runs[0]!.result).toBeUndefined();

			const silent = await start(engine(async () => {}));
			expect(silent.work).toMatchObject({
				outcome: "failed",
				error: "The Swarm engine finished without a review result.",
			});
			expect(silent.runs.runs.map((run) => run.status)).toEqual(["failed", "failed"]);
		});

		it("does not keep a result the engine submitted before it threw", async () => {
			const { start } = await fixture();
			const { work, runs } = await start(
				engine(async (ctx) => {
					await reviewCarefully(ctx);
					throw new Error("crashed after submitting");
				}),
			);
			expect(work).toMatchObject({ outcome: "failed" });
			expect(runs.runs[0]).toMatchObject({ status: "failed" });
			expect(runs.runs[0]!.result).toBeUndefined();
		});

		it("describes a remote client's failure without the engine's message", async () => {
			const { start } = await fixture();
			const { work, runs } = await start(
				engine(
					async () => {
						throw new Error("secret path /home/user/.ssh/id_rsa");
					},
					{ remoteSafe: true },
				),
				{ remote: true },
			);
			expect(work).toMatchObject({ outcome: "failed", error: REMOTE_REVIEW_FAILURE_MESSAGE });
			expect(JSON.stringify(runs.runs[0])).not.toContain("secret path");
		});

		it("fails an engine that needs a checkout of a head the filesystem cannot hold, saying that a standard review works", async () => {
			const { harness, start } = await fixture();
			const target = commitTooLongName(harness.tempDir);
			const needsCheckout = engine(
				async (ctx) => {
					await ctx.checkout();
					await reviewCarefully(ctx);
				},
				{ remoteSafe: true },
			);
			const local = await start(needsCheckout, { target });
			const error = local.runs.runs.find((run) => run.runId === local.workId)?.errorMessage;
			expect(local.work).toMatchObject({ outcome: "failed", error });
			for (const part of ["a standard review works", TOO_LONG_REASON, TOO_LONG_NAME]) expect(error).toContain(part);

			const remote = await start(needsCheckout, { target, remote: true });
			expect(remote.work).toMatchObject({ outcome: "failed", error: REMOTE_REVIEW_FAILURE_MESSAGE });
			expect(remote.runs.runs.find((run) => run.runId === remote.workId)).toMatchObject({
				status: "failed",
				errorMessage: REMOTE_REVIEW_FAILURE_MESSAGE,
			});
		});

		it("cancels with the work and records the cancellation", async () => {
			const { harness, start: _start } = await fixture();
			const started = Promise.withResolvers<AbortSignal>();
			const { workId } = await startEngineReview({
				engine: engine(async (ctx) => {
					started.resolve(ctx.signal);
					await new Promise<void>((resolve) =>
						ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
					);
					// A cancelled engine may still try to submit; the run is cancelled all the same.
					await reviewCarefully(ctx).catch(() => undefined);
				}),
				target: { kind: "uncommitted" },
				remote: false,
				cwd: harness.tempDir,
				work: harness.session.work,
				modelRegistry: harness.session.modelRegistry,
				model: harness.session.model,
				agentDir: harness.tempDir,
				settingsManager: harness.settingsManager,
				sessionManager: harness.session.sessionManager!,
				sessionWriter: harness.session.sessionWriter,
			});
			const signal = await started.promise;
			expect(signal.aborted).toBe(false);
			expect(harness.session.work.get(workId)).toMatchObject({ state: "running" });
			await harness.session.work.cancel(workId);
			await harness.session.work.settled(workId);
			expect(signal.aborted).toBe(true);
			expect(harness.session.work.get(workId)).toMatchObject({ outcome: "cancelled" });
			expect(listReviewRuns(harness.session.sessionManager!).runs[0]).toMatchObject({
				runId: workId,
				status: "cancelled",
				engine: SWARM,
			});
		});
	});

	describe("admission", () => {
		it("refuses a target the engine does not review before any work exists", async () => {
			const { harness, start } = await fixture();
			await expect(start(engine(async () => {}, { targets: ["commit"] }))).rejects.toThrow(
				"The Swarm engine does not review a uncommitted target",
			);
			expect(harness.session.work.list().filter((item) => item.kind === "review")).toEqual([]);
		});

		it("lets a remote client start only an engine that allows it, in a trusted project", async () => {
			const { harness, start } = await fixture();
			await expect(
				start(
					engine(async () => {}),
					{ remote: true },
				),
			).rejects.toThrow("The Swarm engine is not available to remote clients");
			await expect(
				start(
					engine(async () => {}, { remoteSafe: true }),
					{ remote: true, trusted: false },
				),
			).rejects.toThrow("Project trust is required before running a remote review.");
			expect(harness.session.work.list().filter((item) => item.kind === "review")).toEqual([]);
			const { work } = await start(
				engine(async (ctx) => void (await reviewCarefully(ctx)), { remoteSafe: true }),
				{ remote: true },
			);
			expect(work).toMatchObject({ outcome: "completed" });
		});

		it("shares the review limit of three with the built-in pipeline", async () => {
			const { harness, start } = await fixture();
			const snapshots = watchSnapshots();
			const release = Promise.withResolvers<void>();
			const running = async () => {
				const entered = Promise.withResolvers<void>();
				const { workId } = await startEngineReview({
					engine: engine(async () => {
						entered.resolve();
						await release.promise;
					}),
					target: { kind: "uncommitted" },
					remote: false,
					cwd: harness.tempDir,
					work: harness.session.work,
					modelRegistry: harness.session.modelRegistry,
					model: harness.session.model,
					agentDir: harness.tempDir,
					settingsManager: harness.settingsManager,
					sessionManager: harness.session.sessionManager!,
					sessionWriter: harness.session.sessionWriter,
				});
				await entered.promise;
				return workId;
			};
			const ids = [await running(), await running(), await running()];
			await expect(start(engine(async () => {}))).rejects.toThrow();
			// The refused review's snapshot was released at once; the others' wait for their runs.
			expect(snapshots.resolved()).toBe(4);
			expect(snapshots.disposed()).toBe(1);
			release.resolve();
			for (const id of ids) await harness.session.work.settled(id);
			expect(snapshots.disposed()).toBe(4);
		});
	});

	it("disposes the snapshot once, however the run ends", async () => {
		const { harness, start } = await fixture();
		const snapshots = watchSnapshots();
		await start(engine(async (ctx) => void (await reviewCarefully(ctx))));
		expect(snapshots.disposed()).toBe(1);
		await start(
			engine(async () => {
				throw new Error("crashed");
			}),
		);
		expect(snapshots.disposed()).toBe(2);
		await start(engine(async () => {}));
		expect(snapshots.disposed()).toBe(3);

		const entered = Promise.withResolvers<void>();
		const { workId } = await startEngineReview({
			engine: engine(async (ctx) => {
				entered.resolve();
				await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
			}),
			target: { kind: "uncommitted" },
			remote: false,
			cwd: harness.tempDir,
			work: harness.session.work,
			modelRegistry: harness.session.modelRegistry,
			model: harness.session.model,
			agentDir: harness.tempDir,
			settingsManager: harness.settingsManager,
			sessionManager: harness.session.sessionManager!,
			sessionWriter: harness.session.sessionWriter,
		});
		await entered.promise;
		expect(snapshots.disposed()).toBe(3);
		await harness.session.work.cancel(workId);
		await harness.session.work.settled(workId);
		expect(snapshots.resolved()).toBe(4);
		expect(snapshots.disposed()).toBe(4);
	});
});
