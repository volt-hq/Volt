/**
 * Starting a review as the conversation's `review` work: on the built-in pipeline, or on an engine an extension
 * registered. The `review` intent and an extension's `ctx.reviews.start` share it. Target and admission errors
 * throw before any work exists; the review then runs detached from the conversation's turns, and its work id is
 * the run id of the record it ends with.
 */

import type { AgentSession } from "./agent-session.ts";
import {
	type executeReviewWorkflow,
	type prepareReviewWorkflow,
	REMOTE_REVIEW_FAILURE_MESSAGE,
	REMOTE_REVIEW_TOOL_NAMES,
	type ReviewCheckoutSetup,
	type ReviewRunControls,
	type ReviewTarget,
	reviewWorkExecution,
	reviewWorkTarget,
} from "./review.ts";
import { startEngineReview } from "./review-engine-run.ts";
import { startReviewWork } from "./review-work.ts";
import type { WorkDirectoryEntryData } from "./work-directory.ts";

/** What of the conversation's session a review start uses. */
export type ReviewStartSession = Pick<
	AgentSession,
	| "work"
	| "reviewEngines"
	| "reviewPasses"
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
 * The built-in pipeline a start runs, as its caller imports it. `review.ts` imports the session (through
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
	/** A paired remote device started it: the project must be trusted, and failures are not described. */
	readonly remote: boolean;
	/** The id of the extension engine to review with; none for the built-in pipeline. */
	readonly engine?: string;
	/** The engine's parameters as supplied; the engine's run checks them and fills in its defaults. */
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

/** Where a review runs: the directory it reviews from, and the worktree it holds there until it ends. */
interface ReviewPlace {
	readonly cwd: string;
	/** The worktree the conversation worked in when the review started; undefined at home. */
	readonly workDirectory?: WorkDirectoryEntryData;
	/** Release the review's hold on that worktree; idempotent. */
	readonly release: () => void;
}

/**
 * Start a review of `target` as `session`'s `review` work; resolves once the work is started. The review reviews
 * the directory the conversation works in, the worktree it entered with the `worktree` tool if any, and keeps that
 * worktree locked until it ends, also when the conversation leaves it meanwhile. A pull request review runs where the
 * conversation started, which its pull request checkout is bound to.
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
	if (options.engine !== undefined) {
		const engine = session.reviewEngines.get(options.engine);
		if (!engine) throw new Error(`Unknown review engine: ${options.engine}`);
		if (options.parentRunId !== undefined) {
			throw new Error(`A review on the ${engine.label} engine does not build on an earlier run`);
		}
		// As for the built-in pipeline: a remote review gets no auxiliary tools, and so runs no setup.
		const tools = options.remote ? undefined : options.tools;
		const setup = options.remote ? undefined : options.setup;
		return await startEngineReview({
			engine,
			target,
			controls: options.controls,
			...(options.engineParams === undefined ? {} : { params: options.engineParams }),
			remote: options.remote,
			cwd: place.cwd,
			...(place.workDirectory === undefined ? {} : { workDirectory: place.workDirectory }),
			onEnd: place.release,
			agentDir: environment.agentDir,
			work: session.work,
			modelRegistry: session.modelRegistry,
			...(session.model === undefined ? {} : { model: session.model }),
			thinkingLevel: session.thinkingLevel,
			fastModeEnabled: session.fastModeEnabled,
			...(tools === undefined ? {} : { tools }),
			...(setup === undefined ? {} : { setup }),
			// As for the built-in pipeline: a remote review gets no extension tools.
			...(options.remote ? {} : { parentResourceLoader: session.resourceLoader }),
			passes: session.reviewPasses,
			settingsManager: session.settingsManager,
			sessionManager: session.sessionManager,
			sessionWriter: session.sessionWriter,
			...(options.parentWorkId === undefined ? {} : { parentWorkId: options.parentWorkId }),
			...(options.previousRunId === undefined ? {} : { previousRunId: options.previousRunId }),
			...(options.followUps ? { followUps: true } : {}),
		});
	}
	const streamlined = options.engineParams?.streamlined === true;
	if (streamlined && !session.settingsManager.isProjectTrusted()) {
		throw new Error("Streamlined verification requires a trusted project.");
	}
	// The fast preflight runs inline so target errors fail the start; the review then runs as the conversation's work.
	const prepared = await pipeline.prepare({
		target,
		...(probeOrigin === undefined ? {} : { probeOrigin }),
		controls: options.controls,
		...(options.parentRunId ? { parentRunId: options.parentRunId } : {}),
		...(options.previousRunId ? { previousRunId: options.previousRunId } : {}),
		...(options.followUps ? { followUps: true } : {}),
		cwd: place.cwd,
		...(place.workDirectory === undefined ? {} : { workDirectory: place.workDirectory }),
		settingsManager: session.settingsManager,
		modelRegistry: session.modelRegistry,
		currentModel: session.model,
		sessionManager: session.sessionManager,
		requireProjectTrust: options.remote,
		sanitizeRemoteErrors: options.remote,
	});
	const thinkingLevel = session.thinkingLevel;
	const fastModeEnabled = session.fastModeEnabled;
	const modelRegistry = session.modelRegistry;
	const settingsManager = session.settingsManager;
	// Immutable snapshot tools only, unless a local caller named auxiliary tools of the conversation (never its
	// workspace file tools). A remote review gets no auxiliary or extension tools at all.
	const tools = options.remote ? REMOTE_REVIEW_TOOL_NAMES : (options.tools ?? REMOTE_REVIEW_TOOL_NAMES);
	// Sandbox replay needs neither a checkout nor command tools. Remote reviews still get no setup.
	const setup = options.remote ? undefined : options.setup;
	const parentResourceLoader = options.remote ? undefined : session.resourceLoader;
	const reviewed = reviewWorkTarget(prepared.resolution) + (streamlined ? " (streamlined verification)" : "");
	try {
		await startReviewWork(
			session.work,
			{
				workId: prepared.workflowId,
				parentWorkId: options.parentWorkId,
				action: prepared.action,
				target: reviewed,
				changedFiles: prepared.resolution.changedFiles,
			},
			async (ctx) => {
				try {
					const result = await pipeline.execute({
						prepared,
						...(streamlined ? { streamlined } : {}),
						cwd: place.cwd,
						agentDir: environment.agentDir,
						authStorage: modelRegistry.authStorage,
						modelRegistry,
						settingsManager,
						sessionWriter: session.sessionWriter,
						sanitizeRemoteErrors: options.remote,
						thinkingLevel,
						fastModeEnabled,
						parentResourceLoader,
						tools,
						...(setup === undefined ? {} : { setup }),
						signal: ctx.signal,
						passes: session.reviewPasses,
						work: ctx,
					});
					if (options.remote && result.status === "failed") {
						return { outcome: "failed", error: REMOTE_REVIEW_FAILURE_MESSAGE };
					}
					return reviewWorkExecution(result, reviewed);
				} catch (error) {
					if (options.remote) return { outcome: "failed", error: REMOTE_REVIEW_FAILURE_MESSAGE };
					throw error;
				} finally {
					place.release();
				}
			},
		);
	} catch (error) {
		await prepared.resolution.dispose();
		throw error;
	}
	return {
		workId: prepared.workflowId,
		...(prepared.modelWarning === undefined || options.remote ? {} : { message: prepared.modelWarning }),
	};
}
