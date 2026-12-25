import type { Api, Model } from "@hansjm10/volt-ai";
import { getAgentDir, type ReviewEngineContext, SettingsManager } from "@hansjm10/volt-coding-agent";
import { clusterWave } from "./cluster.ts";
import { loadContextFiles } from "./context-files.ts";
import { type Dismissal, loadDismissals, recordDismissals } from "./memory.ts";
import { buildReport, discoveryCoverage, modelRef, reportSummary, runDetail, workProgress } from "./report.ts";
import { buildSubmission } from "./submit.ts";
import { buildTarget } from "./target.ts";
import type { SwarmOptions, SwarmSetup, SwarmState } from "./types.ts";
import { errorText, SwarmCancelled } from "./util.ts";
import { verifyClusters } from "./verify.ts";
import { createWorkerState, runWave } from "./workers.ts";

/** Live progress at most this often; worker sessions report every event. */
const PROGRESS_INTERVAL_MS = 250;

/** Accepts `provider/id` or a bare id. Ambiguous bare ids prefer the current model's provider. */
function resolveModel(
	reference: string,
	available: Model<Api>[],
	preferredProvider: string | undefined,
): Model<Api> | string {
	const normalized = reference.trim().toLowerCase();
	const canonical = available.find((model) => `${model.provider}/${model.id}`.toLowerCase() === normalized);
	if (canonical) return canonical;
	const byId = available.filter((model) => model.id.toLowerCase() === normalized);
	if (byId.length === 1) return byId[0];
	if (byId.length > 1) {
		const preferred = byId.filter((model) => model.provider === preferredProvider);
		if (preferred.length === 1) return preferred[0];
		return `"${reference}" is ambiguous; use one of ${byId.map((model) => `${model.provider}/${model.id}`).join(", ")}.`;
	}
	return `"${reference}" is unknown or not authenticated.`;
}

/** Never falls back to the session's current model: that could silently run every worker on an expensive model. */
function selectModel(
	label: string,
	flag: string,
	explicit: string | undefined,
	fallbacks: Array<string | undefined>,
	ctx: Pick<ReviewEngineContext, "modelRegistry" | "model">,
): { model: Model<Api>; warning?: string } | { error: string } {
	const available = ctx.modelRegistry.getAvailable();
	const preferredProvider = ctx.model?.provider;
	if (explicit) {
		const resolved = resolveModel(explicit, available, preferredProvider);
		return typeof resolved === "string" ? { error: `${label} ${resolved}` } : { model: resolved };
	}
	const failures: string[] = [];
	for (const reference of fallbacks) {
		if (!reference) continue;
		const resolved = resolveModel(reference, available, preferredProvider);
		if (typeof resolved !== "string") {
			return failures.length > 0
				? { model: resolved, warning: `${label} ${failures[0]} Using ${modelRef(resolved)}.` }
				: { model: resolved };
		}
		failures.push(resolved);
	}
	return {
		error: `${label} ${failures[0] ?? "is not configured."} Pass ${flag} <provider/id>, or set it with /extensions swarm-review.`,
	};
}

// ---------------------------------------------------------------------------
// Orchestration

type SwarmResult = { status: "completed" } | { status: "cancelled" } | { status: "failed"; error: string };

/**
 * Runs waves until the worker budget is spent or a wave adds no new cluster (once some worker has reviewed the whole
 * change), then verifies all clusters. `checkpoint` records each wave's start and the verification's.
 */
async function runSwarm(
	setup: SwarmSetup,
	state: SwarmState,
	dismissals: Dismissal[],
	checkpoint: () => void,
): Promise<SwarmResult> {
	const { options, signal, target } = setup;
	const maxWaves = Math.ceil(options.workers / options.waveSize);
	let nextIndex = 0;
	for (let wave = 1; wave <= maxWaves; wave++) {
		const count = Math.min(options.waveSize, options.workers - nextIndex);
		const workers = Array.from({ length: count }, (_, offset) =>
			createWorkerState(nextIndex + offset, wave, target.hunkIds),
		);
		nextIndex += count;
		state.workers.push(...workers);
		state.currentWave = wave;
		state.phase = "workers";
		checkpoint();
		await runWave(setup, state, workers);
		if (signal.aborted) return { status: "cancelled" };
		if (!workers.some((worker) => worker.status === "done")) {
			state.waves.push({
				wave,
				workers: count,
				candidates: 0,
				newClusters: 0,
				clusteringFallback: false,
				failed: true,
			});
			break;
		}
		state.phase = "clustering";
		const candidates = workers.flatMap((worker) => worker.candidates);
		const { newClusters, fallback } = await clusterWave(setup, state, candidates, dismissals, wave);
		state.waves.push({
			wave,
			workers: count,
			candidates: candidates.length,
			newClusters,
			clusteringFallback: fallback,
		});
		const reviewedWhole = state.workers.some((worker) => worker.status === "done" && worker.missedHunks.length === 0);
		if (newClusters === 0 && reviewedWhole && options.stopWhenSaturated) {
			state.saturated = true;
			break;
		}
	}
	if (!state.workers.some((worker) => worker.status === "done")) {
		const error = state.workers.find((worker) => worker.error)?.error ?? "unknown";
		return { status: "failed", error: `All workers failed. First error: ${error}` };
	}
	state.phase = "verifying";
	checkpoint();
	await verifyClusters(setup, state);
	if (signal.aborted) return { status: "cancelled" };
	state.phase = "done";
	return { status: "completed" };
}

/** The run's detail: what it reviews and with which models. */
function detailOf(description: string, options: SwarmOptions, workerModel: Model<Api>, verifierModel: Model<Api>) {
	return runDetail({
		description,
		scope: options.scope,
		workers: options.workers,
		waveSize: options.waveSize,
		model: modelRef(workerModel),
		thinking: options.thinking,
		verifier: modelRef(verifierModel),
		verifierThinking: options.verifierThinking,
		exec: options.exec,
		...(options.focus ? { focus: options.focus } : {}),
	});
}

/** One review, as the host runs it: the host's snapshot is the change, the host validates what is submitted. */
export async function runSwarmReview(
	engine: ReviewEngineContext,
	options: SwarmOptions,
	workerDefault: string,
	verifierDefault: string,
): Promise<void> {
	const settingsManager = SettingsManager.create(engine.cwd, getAgentDir(), {
		projectTrusted: engine.isProjectTrusted(),
	});
	const worker = selectModel(
		"Worker model",
		"--worker-model",
		options.model,
		[workerDefault, settingsManager.getReviewModel()],
		engine,
	);
	if ("error" in worker) throw new Error(worker.error);
	const verifier = selectModel(
		"Verifier model",
		"--verifier-model",
		options.verifier,
		[verifierDefault, settingsManager.getReviewVerifierModel()],
		engine,
	);
	if ("error" in verifier) throw new Error(verifier.error);
	const warnings = [worker.warning, verifier.warning].filter((warning): warning is string => warning !== undefined);

	const target = await buildTarget(engine);
	if (typeof target === "string") throw new Error(target);
	let dismissals: Dismissal[] = [];
	try {
		if (!options.fresh) dismissals = loadDismissals(target);
	} catch {
		// Unreadable memory must not block a review.
	}
	const contextFiles = await loadContextFiles(target.repoRoot, target.readBase, engine.cwd, engine.signal);

	let timer: ReturnType<typeof setTimeout> | undefined;
	const state: SwarmState = {
		workers: [],
		clusters: [],
		waves: [],
		phase: "workers",
		currentWave: 0,
		clusterPasses: [],
		nextCandidate: 0,
		commands: [],
		failedCommands: [],
		cancelling: false,
		saturated: false,
	};
	const detail = detailOf(target.description, options, worker.model, verifier.model);
	const report = (): void => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		engine.progress(workProgress(state, options), detail);
	};
	const setup: SwarmSetup = {
		engine,
		target,
		options,
		workerModel: worker.model,
		verifierModel: verifier.model,
		settingsManager,
		modelRegistry: engine.modelRegistry,
		contextFiles,
		signal: engine.signal,
		onProgress: () => {
			timer ??= setTimeout(report, PROGRESS_INTERVAL_MS);
		},
	};
	const onAbort = (): void => {
		state.cancelling = true;
		report();
	};
	engine.signal.addEventListener("abort", onAbort, { once: true });
	const startedAt = Date.now();
	let result: SwarmResult;
	try {
		result = await runSwarm(setup, state, dismissals, () =>
			engine.checkpoint(workProgress(state, options), detail),
		).catch(
			(error: unknown): SwarmResult =>
				error instanceof SwarmCancelled || engine.signal.aborted
					? { status: "cancelled" }
					: { status: "failed", error: errorText(error) },
		);
	} finally {
		engine.signal.removeEventListener("abort", onAbort);
		if (timer !== undefined) clearTimeout(timer);
	}
	// A cancelled review is the host's to record; so is a failed one, with the reason.
	if (result.status === "cancelled") return;
	if (result.status === "failed") throw new Error(result.error);

	const remembered = await recordDismissals(
		target,
		state.clusters.filter((cluster) => cluster.outcome === "rejected"),
	).catch(() => 0);
	const built = buildReport(setup, state, Date.now() - startedAt, remembered);
	const coverage = discoveryCoverage(target, state.workers);
	const submission = await engine.submit(
		buildSubmission(state, built.findings, {
			summary: reportSummary(state, built.findings),
			fullReviews: coverage.fullReviews,
			unreviewedFiles: coverage.unreviewedFiles,
			completedWorkers: coverage.completed,
			limitations: [
				...warnings,
				...(target.submodules
					? ["The change updates submodule commits; their contents were not available to reviewers."]
					: []),
			],
		}),
	);
	const notes = [
		...warnings,
		...(submission.rejected.length > 0
			? [
					`The host did not accept ${submission.rejected.length} finding(s) (${submission.rejected.join(", ")}): ${submission.errors.join("; ")}. They are in this report only.`,
				]
			: []),
	];
	engine.output(
		notes.length === 0 ? built.markdown : `${built.markdown}\n\n${notes.map((note) => `> ${note}`).join("\n")}`,
	);
}
