/**
 * Running a review on an engine (see review-engine.ts), in place of the built-in pipeline's passes: `review-start.ts`
 * hands this to the pipeline's `execute`, which starts from the prepared snapshot and writes the run record as it does
 * for every review. The run comes to a result when the engine submitted one, and to a failure when it threw or
 * submitted nothing. A review that follows an earlier run first has the host decide the earlier findings the engine
 * left undecided, so every engine's rounds converge as the built-in pipeline's do. The usage is what the engine's
 * sessions reported and what that pass used. When the engine reported nothing, the pass is never given as a complete
 * total: the host cannot see what an engine's sessions used unless they report it. The host disposes the snapshot
 * after the engine returns.
 */

import type { ExtensionSettingsValues, ReviewUsageAccounting } from "@hansjm10/volt-protocol";
import {
	type AccountedReviewRunResult,
	type DecidePreviousFindingsOptions,
	decidePreviousFindings,
	type PreparedReviewWorkflow,
	type PreviousFindingDecisions,
	REMOTE_REVIEW_FAILURE_MESSAGE,
	type ReviewEngineHost,
	uncertainPriorFindingDecision,
} from "./review.ts";
import { type ReviewEngineDeclaration, ReviewEngineRun } from "./review-engine.ts";
import type { WorkContext } from "./work/registry.ts";

/** An engine's review: what its engine runs with, and what the host's own pass over the earlier findings does. */
export interface RunEngineReviewOptions
	extends ReviewEngineHost,
		Omit<
			DecidePreviousFindingsOptions,
			"snapshot" | "controls" | "accounting" | "findings" | "candidates" | "signal"
		> {
	engine: ReviewEngineDeclaration;
	/** The engine's parameters, checked, with its defaults filled in. */
	params: Readonly<ExtensionSettingsValues>;
	prepared: PreparedReviewWorkflow;
	/** What the capture resolved the review to, and on which engine it runs, as its progress names it. */
	title: string;
	/** A paired remote device started it: the run's record does not hold the engine's own error. */
	remote: boolean;
	work: WorkContext;
}

export async function runEngineReview(options: RunEngineReviewOptions): Promise<AccountedReviewRunResult> {
	const { engine, params, prepared, title, remote, work, accounting, verifyCheckout, ...conversation } = options;
	const { resolution, controls, incrementalPlan: followUp } = prepared;
	const run = new ReviewEngineRun({
		snapshot: resolution,
		target: prepared.target,
		controls,
		cwd: conversation.cwd,
		accounting,
		...(followUp === undefined
			? {}
			: {
					previousFindings: followUp.priorOpenFindings,
					suppressedFingerprints: followUp.suppressedDismissedFingerprints,
				}),
		...(prepared.followUps ? { followUps: true } : {}),
		...(conversation.tools === undefined ? {} : { tools: conversation.tools }),
		...(conversation.setup === undefined ? {} : { setup: conversation.setup }),
		shellPath: conversation.settingsManager.getShellPath(),
	});
	let failure: Error | undefined;
	try {
		try {
			await verifyCheckout();
			work.progress({ text: `Reviewing ${title}` });
			await engine.run(
				run.context({
					workId: work.workId,
					params,
					signal: work.signal,
					modelRegistry: conversation.modelRegistry,
					model: conversation.currentModel,
					isProjectTrusted: () => conversation.settingsManager.isProjectTrusted(),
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
		const pending = failure || work.signal.aborted ? undefined : run.pendingPreviousFindings();
		let host: PreviousFindingDecisions | undefined;
		if (pending && pending.findings.length > 0) {
			const count =
				pending.findings.length === 1 ? "1 earlier finding" : `${pending.findings.length} earlier findings`;
			work.progress({ text: `Deciding ${count} the ${engine.label} engine left open` });
			try {
				host = await decidePreviousFindings({
					...conversation,
					snapshot: resolution,
					controls,
					accounting,
					findings: pending.findings,
					candidates: pending.candidates,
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
		if (work.signal.aborted) return { aborted: true, raw: "", usage };
		if (failure || !parsed) {
			const errorMessage = failure?.message ?? `The ${engine.label} engine finished without a review result.`;
			return {
				aborted: false,
				raw: "",
				errorMessage,
				publicErrorMessage: remote ? REMOTE_REVIEW_FAILURE_MESSAGE : errorMessage,
				usage,
			};
		}
		return { aborted: false, raw: parsed.summary, parsed, fixedPriorFindings: run.fixedPriorFindings(), usage };
	} finally {
		await resolution.dispose();
	}
}
