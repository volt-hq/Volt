/**
 * Starting a review as the conversation's `review` work: on the built-in pipeline, or on an engine an extension
 * registered. Both take the one path from the check of the start to the run record. The `review` intent and an
 * extension's `ctx.reviews.start` share it. What can be refused without a capture throws before any work exists. The
 * review then runs detached from the conversation's turns: its work captures what it reviews, titled by the request,
 * and ends failed, without a run record, when that cannot be captured. Its work id is the run id of the record any
 * other review ends with.
 */

import type { ExtensionSettingsValues, WorkProgress } from "@hansjm10/volt-protocol";
import type { AgentSession } from "./agent-session.ts";
import {
	checkReviewPreparation,
	createReviewWorkflowId,
	type executeReviewWorkflow,
	type PreparedReviewWorkflow,
	type prepareReviewWorkflow,
	REMOTE_REVIEW_FAILURE_MESSAGE,
	type ReviewCheckoutSetup,
	type ReviewRunControls,
	type ReviewTarget,
	reviewActionIdForTarget,
	reviewRequestTarget,
	reviewWorkExecution,
	reviewWorkTarget,
} from "./review.ts";
import { type ReviewEngineDeclaration, ReviewStartError, resolveReviewEngineParameters } from "./review-engine.ts";
import { runEngineReview } from "./review-engine-run.ts";
import { reviewProgressSteps } from "./review-presentation.ts";
import { publishReviewFiles, reviewWorkInput } from "./review-work.ts";
import type { WorkExecutor } from "./work/registry.ts";
import type { WorkDirectoryEntryData } from "./work-directory.ts";

/** What of the conversation's session a review start uses. */
export type ReviewStartSession = Pick<
	AgentSession,
	| "work"
	| "reviewEngines"
	| "reviewPasses"
	| "reviewableToolNames"
	| "modelRegistry"
	| "model"
	| "settingsManager"
	| "sessionManager"
	| "sessionWriter"
	| "thinkingLevel"
	| "fastModeEnabled"
	| "resourceLoader"
	| "workDirectory"
	| "workDirectoryState"
	| "holdWorkDirectory"
>;

/**
 * The pipeline a start runs, as its caller imports it. `review.ts` imports the session (through
 * `sdk.ts`), so this module can be evaluated inside that import cycle; taking the pipeline from the caller keeps
 * the caller's binding of it, which is what a module mock of `review.ts` replaces.
 */
export interface ReviewPipeline {
	readonly prepare: typeof prepareReviewWorkflow;
	readonly execute: typeof executeReviewWorkflow;
}

/** Where the conversation runs: its working directory and the user's agent directory. */
export interface ReviewStartEnvironment {
	readonly cwd: string;
	readonly agentDir: string;
}

export interface ConversationReviewOptions {
	/** A paired remote device started it: the project must be trusted, and it gets only host-generated failure text. */
	readonly remote: boolean;
	/** The id of the extension engine to review with; none for the built-in pipeline. */
	readonly engine?: string;
	/** The engine's parameters as supplied, or the built-in pipeline's only one, `streamlined`. */
	readonly engineParams?: Readonly<Record<string, unknown>>;
	readonly controls?: Partial<ReviewRunControls>;
	/** The earlier run of the built-in pipeline an incremental review builds on. */
	readonly parentRunId?: string;
	/**
	 * An earlier review of the same target this one follows: it reviews everything, decides each finding that run
	 * left open, and closes the ones it finds fixed.
	 */
	readonly previousRunId?: string;
	/** Also collect follow-ups: verified defects outside the change, kept apart from the findings. */
	readonly followUps?: boolean;
	/** Auxiliary tools of the conversation the review may use besides its snapshot tools, on any engine. */
	readonly tools?: readonly string[];
	/** Prepares each disposable checkout the auxiliary tools run in, such as installing its dependencies. */
	readonly setup?: ReviewCheckoutSetup;
	/** Running work the review belongs to: clients show it under that work. */
	readonly parentWorkId?: string;
}

export interface StartedConversationReview {
	readonly workId: string;
	/** Why the review uses another model than the one configured, for a local client. */
	readonly message?: string;
}

/** What of a start {@link checkReviewStart} checked and settled, for its review to run with. */
export interface CheckedReviewStart {
	/** The extension engine to review with, and its parameters with its defaults filled in; none for the built-in pipeline. */
	readonly engine?: {
		readonly declaration: ReviewEngineDeclaration;
		readonly params: Readonly<ExtensionSettingsValues>;
	};
	/** Whether the built-in pipeline verifies streamlined. An engine's parameter of that name is its own. */
	readonly streamlined: boolean;
	/** Without them the review has its snapshot tools only. */
	readonly tools?: readonly string[];
	readonly setup?: ReviewCheckoutSetup;
}

/**
 * Check what a start of a review of `target` asks for, before anything is captured; the one check there is, whoever
 * starts it. The conversation must have the engine, which must review the target, allow a remote device to start it
 * when one does, and take the parameters; the tools must be ones a review can be given. Throws a
 * {@link ReviewStartError} otherwise.
 */
export function checkReviewStart(
	session: Pick<ReviewStartSession, "reviewEngines" | "settingsManager" | "reviewableToolNames">,
	target: ReviewTarget,
	options: ConversationReviewOptions,
): CheckedReviewStart {
	const { remote, engineParams } = options;
	let engine: CheckedReviewStart["engine"];
	let streamlined = false;
	if (options.engine !== undefined) {
		const declaration = session.reviewEngines.get(options.engine);
		if (!declaration) throw new ReviewStartError("invalid_input", `Unknown review engine: ${options.engine}`);
		if (!declaration.targets.includes(target.kind)) {
			throw new ReviewStartError(
				"invalid_input",
				`The ${declaration.label} engine does not review a ${target.kind} target`,
			);
		}
		if (remote && !declaration.remoteSafe) {
			throw new ReviewStartError(
				"not_allowed",
				`The ${declaration.label} engine is not available to remote clients`,
			);
		}
		if (options.parentRunId !== undefined) {
			throw new ReviewStartError(
				"invalid_input",
				`A review on the ${declaration.label} engine does not build on an earlier run`,
			);
		}
		engine = { declaration, params: resolveReviewEngineParameters(declaration, engineParams, { remote }) };
	} else if (engineParams !== undefined) {
		if (!Object.hasOwn(engineParams, "streamlined") || Object.keys(engineParams).length !== 1) {
			throw new ReviewStartError("invalid_input", "Unknown standard review option; expected streamlined");
		}
		if (typeof engineParams.streamlined !== "boolean") {
			throw new ReviewStartError("invalid_input", "streamlined must be a boolean");
		}
		streamlined = engineParams.streamlined;
		if (streamlined && !session.settingsManager.isProjectTrusted()) {
			throw new ReviewStartError("not_allowed", "Streamlined verification requires a trusted project.");
		}
	}
	// A remote review gets no auxiliary tools, and so runs no setup.
	const tools = remote ? undefined : options.tools;
	const setup = remote ? undefined : options.setup;
	if (tools !== undefined) {
		const available = new Set(session.reviewableToolNames());
		const refused = tools.filter((name) => !available.has(name));
		if (refused.length > 0) {
			throw new ReviewStartError("invalid_input", `Not available to reviews: ${refused.join(", ")}`);
		}
	}
	// A setup prepares the checkout auxiliary tools run in: without them there is none.
	if (setup !== undefined && (tools === undefined || tools.length === 0)) {
		throw new ReviewStartError("invalid_input", "A review's setup applies with auxiliary tools: name them in tools");
	}
	return {
		...(engine === undefined ? {} : { engine }),
		streamlined,
		...(tools === undefined ? {} : { tools }),
		...(setup === undefined ? {} : { setup }),
	};
}

/** Where a review runs: the directory it reviews from, and the worktree it holds there until it ends. */
interface ReviewPlace {
	readonly cwd: string;
	/** The worktree the conversation worked in when the review started; undefined at home. */
	readonly workDirectory?: WorkDirectoryEntryData;
	/** Release the review's hold on that worktree; idempotent. */
	readonly release: () => void;
}

/**
 * Start a review of `target` as `session`'s `review` work; resolves once the work is started, before anything is
 * captured. The review reviews the directory the conversation works in, the worktree it entered with the `worktree`
 * tool if any, and keeps that worktree locked until it ends, also when the conversation leaves it meanwhile. A pull
 * request review runs where the conversation started, which its pull request checkout is bound to.
 */
export async function startConversationReview(
	session: ReviewStartSession,
	environment: ReviewStartEnvironment,
	pipeline: ReviewPipeline,
	target: ReviewTarget,
	options: ConversationReviewOptions,
	probeOrigin?: symbol,
): Promise<StartedConversationReview> {
	const inWorkDirectory = target.kind !== "pr";
	const state = inWorkDirectory ? session.workDirectoryState : undefined;
	const place: ReviewPlace = {
		cwd: inWorkDirectory ? session.workDirectory : environment.cwd,
		...(state === undefined ? {} : { workDirectory: { ...state } }),
		release: inWorkDirectory ? session.holdWorkDirectory() : () => {},
	};
	try {
		return await startReviewAt(place, session, environment, pipeline, target, options, probeOrigin);
	} catch (error) {
		place.release();
		throw error;
	}
}

/** Start the review at `place`, whose hold the review's work releases as it ends. */
async function startReviewAt(
	place: ReviewPlace,
	session: ReviewStartSession,
	environment: ReviewStartEnvironment,
	pipeline: ReviewPipeline,
	target: ReviewTarget,
	options: ConversationReviewOptions,
	probeOrigin?: symbol,
): Promise<StartedConversationReview> {
	const { engine, streamlined, tools, setup } = checkReviewStart(session, target, options);
	const { model } = session;
	const preparation = {
		target,
		...(engine === undefined ? {} : { engine: { id: engine.declaration.id, label: engine.declaration.label } }),
		...(probeOrigin === undefined ? {} : { probeOrigin }),
		controls: options.controls,
		...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
		...(options.previousRunId ? { previousRunId: options.previousRunId } : {}),
		...(options.followUps ? { followUps: true } : {}),
		workflowId: createReviewWorkflowId(),
		cwd: place.cwd,
		...(place.workDirectory === undefined ? {} : { workDirectory: place.workDirectory }),
		settingsManager: session.settingsManager,
		modelRegistry: session.modelRegistry,
		currentModel: model,
		sessionManager: session.sessionManager,
		requireProjectTrust: options.remote,
		sanitizeRemoteErrors: options.remote,
	};
	const check = await checkReviewPreparation(preparation);
	// What the built-in passes run with, and an engine with the host's own pass after it.
	const run = {
		cwd: place.cwd,
		agentDir: environment.agentDir,
		modelRegistry: session.modelRegistry,
		settingsManager: session.settingsManager,
		thinkingLevel: session.thinkingLevel,
		fastModeEnabled: session.fastModeEnabled,
		// A remote review gets no extension tools at all.
		parentResourceLoader: options.remote ? undefined : session.resourceLoader,
		...(tools === undefined ? {} : { tools }),
		...(setup === undefined ? {} : { setup }),
		passes: session.reviewPasses,
	};
	const { workflowId: workId } = preparation;
	const ending =
		engine === undefined ? (streamlined ? " (streamlined verification)" : "") : ` with ${engine.declaration.label}`;
	const execute: WorkExecutor = async (ctx) => {
		try {
			// A snapshot keeps the signal it was captured with, and is still read after a cancel: only the capture stops.
			const capture = new AbortController();
			const stopCapture = (): void => capture.abort(ctx.signal.reason);
			ctx.signal.addEventListener("abort", stopCapture, { once: true });
			if (ctx.signal.aborted) stopCapture();
			// The built-in pipeline lists its stages beside each step of the capture. An engine reports its own progress.
			let capturing: WorkProgress = engine === undefined ? { steps: reviewProgressSteps("snapshot") } : {};
			let prepared: PreparedReviewWorkflow;
			try {
				prepared = await pipeline.prepare({
					...preparation,
					check,
					signal: capture.signal,
					onProgress: (text) => {
						capturing = { ...capturing, text };
						ctx.progress(capturing);
					},
				});
			} catch (error) {
				if (ctx.signal.aborted) return { outcome: "cancelled" };
				if (engine === undefined) {
					ctx.checkpoint({ ...capturing, steps: reviewProgressSteps("snapshot", { failed: true }) });
				}
				// Unlike what `execute` throws, this is already fit for a remote device to read.
				return { outcome: "failed", error: error instanceof Error ? error.message : String(error) };
			} finally {
				ctx.signal.removeEventListener("abort", stopCapture);
			}
			publishReviewFiles(session.work, workId, prepared.resolution.changedFiles);
			const title = reviewWorkTarget(prepared.resolution) + ending;
			try {
				const result = await pipeline.execute({
					...run,
					prepared,
					...(engine === undefined
						? {}
						: {
								runEngine: (host) =>
									runEngineReview({
										...run,
										...host,
										engine: engine.declaration,
										params: engine.params,
										currentModel: model,
										prepared,
										title,
										remote: options.remote,
										work: ctx,
									}),
							}),
					...(streamlined ? { streamlined } : {}),
					authStorage: session.modelRegistry.authStorage,
					sessionWriter: session.sessionWriter,
					sanitizeRemoteErrors: options.remote,
					signal: ctx.signal,
					work: ctx,
				});
				return reviewWorkExecution(result, title);
			} catch (error) {
				// Unlike a failed result, a thrown error's text was not sanitized.
				if (options.remote) return { outcome: "failed", error: REMOTE_REVIEW_FAILURE_MESSAGE };
				throw error;
			}
		} finally {
			place.release();
		}
	};
	const input = reviewWorkInput(reviewActionIdForTarget(target), reviewRequestTarget(target) + ending);
	await session.work.start("review", input, execute, {
		workId,
		...(options.parentWorkId === undefined ? {} : { parentWorkId: options.parentWorkId }),
	});
	const { modelWarning } = check.reviewer;
	return { workId, ...(modelWarning === undefined || options.remote ? {} : { message: modelWarning }) };
}
