/**
 * Starting a review on an engine (see review-engine.ts): the host resolves the snapshot, runs the engine as
 * the conversation's `review` work (the work id is the run id, as for the built-in pipeline), and writes the
 * run record when the engine returns. Whatever the engine does, the record ends the work: completed or
 * incomplete with the result the engine submitted, failed when the engine threw or submitted nothing, and
 * cancelled when the work was. A review that follows an earlier run first has the host decide the earlier
 * findings the engine left undecided, so every engine's rounds converge as the built-in pipeline's do. The record
 * carries what the engine's sessions reported and what that pass used. When the engine reported nothing, the pass is
 * never given as a complete total: the host cannot see what an engine's sessions used unless they report it.
 * The host disposes the snapshot after the engine returns.
 */

import type { ThinkingLevel } from "@hansjm10/volt-agent-core";
import type { Api, Model } from "@hansjm10/volt-ai";
import type { ReviewUsageAccounting } from "@hansjm10/volt-protocol";
import type { ModelRegistry } from "./model-registry.ts";
import { readPrReviewBinding } from "./pr-review-binding.ts";
import type { ResourceLoader } from "./resource-loader.ts";
import {
	controlsWithDefaults,
	createReviewWorkflowId,
	decidePreviousFindings,
	formatReviewWorkflowSummary,
	type PreviousFindingDecisions,
	REMOTE_REVIEW_FAILURE_MESSAGE,
	type ReviewCheckoutSetup,
	type ReviewRunControls,
	type ReviewTarget,
	resolveBoundReviewSnapshot,
	reviewActionIdForTarget,
	reviewWorkTarget,
	uncertainPriorFindingDecision,
	verifyBoundPullRequest,
} from "./review.ts";
import { type ReviewEngineDeclaration, ReviewEngineRun, resolveReviewEngineParameters } from "./review-engine.ts";
import type { ReviewPasses } from "./review-passes.ts";
import {
	appendReviewRunDurably,
	assertFollowsReviewOf,
	assertReviewControlsPersistLosslessly,
	closeFixedFindings,
	createReviewRunRecord,
	dismissedFingerprintsOfFollowedRuns,
	followUpReviewPlan,
	getCanonicalReviewRun,
	type ReviewIncrementalPlan,
	type ReviewRunStatus,
} from "./review-state.ts";
import { ReviewUsageCollector } from "./review-usage.ts";
import { type ReviewWorkData, startReviewWork } from "./review-work.ts";
import type { SessionManager } from "./session-manager.ts";
import type { SessionWriter } from "./session-writer.ts";
import type { SettingsManager } from "./settings-manager.ts";
import type { WorkContext, WorkExecution, WorkRegistry } from "./work/registry.ts";
import type { WorkDirectoryEntryData } from "./work-directory.ts";

export interface StartEngineReviewOptions {
	engine: ReviewEngineDeclaration;
	target: ReviewTarget;
	controls?: Partial<ReviewRunControls>;
	/**
	 * The parameters the client supplied. They are checked here, against the engine that runs, for the client that
	 * asked: the engine may have been replaced since a client was told what it declares.
	 */
	params?: Readonly<Record<string, unknown>>;
	/** A paired remote device started it: the project must be trusted, and a failure is not described to clients. */
	remote: boolean;
	cwd: string;
	/** The worktree the conversation works in, which `cwd` is in; the run record names it. Undefined at home. */
	workDirectory?: WorkDirectoryEntryData;
	/** Called once the review's work ends, after its run record is written; not when the review does not start. */
	onEnd?: () => void;
	work: WorkRegistry;
	/** The conversation's models, which the engine's own sessions use. */
	modelRegistry: ModelRegistry;
	/** The conversation's current model. */
	model?: Model<Api>;
	/** The user's agent directory, which the host's own verification reads context files from. */
	agentDir: string;
	/** The conversation's thinking level and fast mode, which the host's own verification runs with. */
	thinkingLevel?: ThinkingLevel;
	fastModeEnabled?: boolean;
	settingsManager: SettingsManager;
	/** The conversation's log, which a pull request review's binding and the run's records belong to. */
	sessionManager: SessionManager;
	sessionWriter: SessionWriter;
	/** Running work the review belongs to: clients show it under that work. */
	parentWorkId?: string;
	/**
	 * An earlier review of the same target this one follows: the engine gets the findings it left open to decide, and
	 * the ones it finds fixed are closed there.
	 */
	previousRunId?: string;
	/** Also collect follow-ups: verified defects outside the change, kept apart from the findings. */
	followUps?: boolean;
	/** Tools of the conversation the review may use beside the snapshot tools, run in checkouts of the head. */
	tools?: readonly string[];
	/** Prepares each checkout of the review. */
	setup?: ReviewCheckoutSetup;
	/** The conversation's resources, whose extension tools the host's own verification may use as granted. */
	parentResourceLoader?: ResourceLoader;
	/** Hosts the host's own verification pass as a conversation clients can open. */
	passes?: ReviewPasses;
}

/**
 * Resolve the target, then run `options.engine` on it as `review` work, and answer the work's id once the
 * work is started. Target and admission errors throw before any work exists.
 */
export async function startEngineReview(options: StartEngineReviewOptions): Promise<{ readonly workId: string }> {
	const { engine, remote } = options;
	if (!engine.targets.includes(options.target.kind)) {
		throw new Error(`The ${engine.label} engine does not review a ${options.target.kind} target`);
	}
	if (remote && !engine.remoteSafe) throw new Error(`The ${engine.label} engine is not available to remote clients`);
	if (remote && !options.settingsManager.isProjectTrusted()) {
		throw new Error("Project trust is required before running a remote review.");
	}
	const params = resolveReviewEngineParameters(engine, options.params, { remote });
	// A review that follows an earlier run reviews everything.
	const controls = controlsWithDefaults({
		...options.controls,
		...(options.previousRunId === undefined ? {} : { scopeMode: "full" as const }),
	});
	assertReviewControlsPersistLosslessly(controls);
	const previousRun =
		options.previousRunId === undefined
			? undefined
			: await getCanonicalReviewRun(options.sessionManager, options.previousRunId);
	if (options.previousRunId !== undefined && !previousRun) {
		throw new Error(`Unknown review run: ${options.previousRunId}`);
	}
	const dismissedEarlier = previousRun
		? await dismissedFingerprintsOfFollowedRuns(options.sessionManager, previousRun)
		: [];
	// An engine reviews a pull request's code, not its discussion: the snapshot has its identity only.
	const { target, resolution } = await resolveBoundReviewSnapshot({
		target: options.target,
		cwd: options.cwd,
		sessionManager: options.sessionManager,
		// A run it follows holds the pull request's binding when this conversation does not.
		parentRunId: options.previousRunId,
		pullRequestContext: false,
		sanitizeRemoteErrors: remote,
	});
	let followUp: ReviewIncrementalPlan | undefined;
	try {
		if (previousRun) {
			assertFollowsReviewOf(previousRun, resolution, options.workDirectory);
			followUp = followUpReviewPlan(previousRun, resolution, dismissedEarlier);
		}
	} catch (error) {
		await resolution.dispose();
		throw error;
	}
	const workId = createReviewWorkflowId();
	const startedAt = Date.now();
	const action = reviewActionIdForTarget(options.target);
	const shown = `${reviewWorkTarget(resolution)} with ${engine.label}`;

	const execute = async (work: WorkContext): Promise<WorkExecution> => {
		const accounting = new ReviewUsageCollector();
		const run = new ReviewEngineRun({
			snapshot: resolution,
			target,
			controls,
			cwd: options.cwd,
			accounting,
			...(followUp === undefined
				? {}
				: {
						previousFindings: followUp.priorOpenFindings,
						suppressedFingerprints: followUp.suppressedDismissedFingerprints,
					}),
			...(options.followUps ? { followUps: true } : {}),
			...(options.tools === undefined ? {} : { tools: options.tools }),
			...(options.setup === undefined ? {} : { setup: options.setup }),
			shellPath: options.settingsManager.getShellPath(),
		});
		let failure: Error | undefined;
		try {
			if (target.kind === "pr") {
				const binding = await readPrReviewBinding(options.sessionManager, previousRun?.runId);
				if (binding) await verifyBoundPullRequest(binding, resolution, options.cwd, work.signal);
			}
			work.progress({ text: `Reviewing ${shown}` });
			await engine.run(
				run.context({
					workId,
					params,
					signal: work.signal,
					modelRegistry: options.modelRegistry,
					model: options.model,
					isProjectTrusted: () => options.settingsManager.isProjectTrusted(),
					progress: (progress, detail) => work.progress(progress, detail),
					checkpoint: (progress, detail) => work.checkpoint(progress, detail),
					output: (text) => work.output(text),
				}),
			);
			// An engine may take an accounting failure for a session's own and go on: the host's pass must not start then.
			accounting.assertHealthy();
		} catch (error) {
			failure = error instanceof Error ? error : new Error(String(error));
		} finally {
			run.end();
		}
		// Read before the host's own pass adds to it.
		const engineReported = accounting.snapshot().attempts.length > 0;
		try {
			const pending = failure || work.signal.aborted ? undefined : run.pendingPreviousFindings();
			let host: PreviousFindingDecisions | undefined;
			if (pending && pending.findings.length > 0) {
				const count =
					pending.findings.length === 1 ? "1 earlier finding" : `${pending.findings.length} earlier findings`;
				work.progress({ text: `Deciding ${count} the ${engine.label} engine left open` });
				try {
					host = await decidePreviousFindings({
						snapshot: resolution,
						controls,
						accounting,
						findings: pending.findings,
						candidates: pending.candidates,
						cwd: options.cwd,
						agentDir: options.agentDir,
						...(options.model === undefined ? {} : { currentModel: options.model }),
						...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
						...(options.fastModeEnabled === undefined ? {} : { fastModeEnabled: options.fastModeEnabled }),
						modelRegistry: options.modelRegistry,
						settingsManager: options.settingsManager,
						...(options.tools === undefined ? {} : { tools: options.tools }),
						...(options.setup === undefined ? {} : { setup: options.setup }),
						...(options.parentResourceLoader === undefined
							? {}
							: { parentResourceLoader: options.parentResourceLoader }),
						...(options.passes === undefined ? {} : { passes: options.passes }),
						signal: work.signal,
					});
				} catch (error) {
					// A cancelled review records no result. Anything else leaves the findings undecided, never dropped.
					if (!work.signal.aborted) {
						const rationale = `The host's verification of the earlier finding failed: ${error instanceof Error ? error.message : String(error)}`;
						host = {
							decisions: pending.findings.map((finding) => uncertainPriorFindingDecision(finding, rationale)),
							commandsRun: [],
							failedVerificationAttempts: [],
						};
					}
				}
			}
			let usage: ReviewUsageAccounting | undefined;
			try {
				// The host's pass answers `uncertain` when its accounting fails, so the failure shows only here.
				if (engineReported) {
					usage = await accounting.finish();
				} else {
					accounting.assertHealthy();
					const snapshot = accounting.snapshot();
					// Not finished: that would claim the engine's own sessions used nothing.
					if (snapshot.attempts.length > 0) usage = snapshot;
				}
			} catch (error) {
				failure ??= error instanceof Error ? error : new Error(String(error));
			}
			run.settle(host);
			const parsed = run.result();
			let status: ReviewRunStatus;
			let errorMessage: string | undefined;
			if (work.signal.aborted) {
				status = "cancelled";
			} else if (failure || !parsed) {
				status = "failed";
				errorMessage = remote
					? REMOTE_REVIEW_FAILURE_MESSAGE
					: (failure?.message ?? `The ${engine.label} engine finished without a review result.`);
			} else {
				status = parsed.completionStatus === "complete" ? "completed" : "incomplete";
			}
			const record = createReviewRunRecord({
				workflowId: workId,
				workflowAction: action,
				engine: { id: engine.id, label: engine.label },
				startedAt,
				snapshot: resolution,
				controls,
				status,
				...(usage === undefined ? {} : { usage }),
				...(parsed && (status === "completed" || status === "incomplete") ? { result: parsed } : {}),
				...(errorMessage === undefined ? {} : { errorMessage }),
				...(followUp === undefined ? {} : { incrementalPlan: followUp }),
				...(options.workDirectory === undefined ? {} : { workDirectory: options.workDirectory }),
			});
			await appendReviewRunDurably(options.sessionWriter, record);
			// A complete review closes what it found fixed; an incomplete one may not have settled the rest.
			if (status === "completed" && record.parentRunId) {
				await closeFixedFindings(options.sessionWriter, record.parentRunId, record.runId, run.fixedPriorFindings());
			}
			if (status === "cancelled") return { outcome: "cancelled" };
			if (errorMessage !== undefined) return { outcome: "failed", error: errorMessage };
			const result = record.result;
			if (!result) return { outcome: "failed", error: REMOTE_REVIEW_FAILURE_MESSAGE };
			return {
				outcome: "completed",
				result: {
					summary: formatReviewWorkflowSummary({
						findingsCount: result.findings.length,
						completionStatus: result.completionStatus,
					}),
					data: {
						target: shown,
						findingsCount: result.findings.length,
						completionStatus: result.completionStatus,
					} satisfies ReviewWorkData,
				},
			};
		} finally {
			try {
				await resolution.dispose();
			} finally {
				options.onEnd?.();
			}
		}
	};

	try {
		await startReviewWork(
			options.work,
			{ workId, parentWorkId: options.parentWorkId, action, target: shown, changedFiles: resolution.changedFiles },
			execute,
		);
	} catch (error) {
		await resolution.dispose();
		throw error;
	}
	return { workId };
}
