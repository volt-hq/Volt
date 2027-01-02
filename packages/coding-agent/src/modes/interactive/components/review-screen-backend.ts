/**
 * What the Review screen reads and does, apart from how it draws: the `/review` grammar and the engines the host
 * offers, the choices for a target, the review settings, the conversation's reviews, and starting, cancelling,
 * rerunning and deciding them. The screen depends on the interface, so a test or a fixture supplies its own.
 */

import type {
	IntentDescriptor,
	IntentInput,
	IntentOption,
	QueryResult,
	RpcCatalogModel,
	RpcReviewEngine,
} from "@hansjm10/volt-protocol";
import { type IntentCommand, type IntentCommandValue, readCommandHints } from "../../../client/intent-command.ts";
import type { ProtocolClient } from "../../../client/protocol-client.ts";
import type { ReviewEngineStart } from "../../../client/review-engine-command.ts";
import type { SettingsManager } from "../../../core/settings-manager.ts";
import { sanitizeTerminalText } from "./dialog-chrome.ts";
import type { WorkItemView, WorkOutputTail, WorkSource } from "./work-inspector.ts";

/** A durable review run as the list of them describes it. */
export type ReviewRunDescriptor = QueryResult<"review.runs">["runs"][number];
/** A durable review run with its findings and coverage. */
export type ReviewResult = QueryResult<"review.result">;
export type ReviewFinding = NonNullable<ReviewResult["findings"]>[number];
/** The changed files of the snapshot a review captured. */
export type ReviewFiles = QueryResult<"review.files">["files"];
export type ReviewDismissReason = NonNullable<IntentInput<"review_record_finding_outcome">["reason"]>;

/** What the user decided about a finding: it stands, or it is dismissed for a reason. */
export type ReviewFindingOutcome =
	| { readonly status: "accepted" }
	| { readonly status: "dismissed"; readonly reason: ReviewDismissReason };

/**
 * One review of the conversation: its work while the conversation lists it, and its durable run once it ended.
 * A review's work id is the id of the run it ends with.
 */
export interface ReviewEntry {
	readonly id: string;
	readonly work?: WorkItemView;
	readonly run?: ReviewRunDescriptor;
	/** When it started, in epoch milliseconds. Work the log gave no time has none. */
	readonly startedAt?: number;
}

/** The review settings the screen shows beside the options of a new review. */
export interface ReviewSettingsSummary {
	/** The host's review and verifier models, null where a review falls back. Absent when the host cannot say. */
	readonly models?: { readonly review: string | null; readonly verifier: string | null };
	/** The engine a review runs on when none is chosen: the `reviewEngine` setting. */
	readonly engine?: string;
	/** The auxiliary tools reviews may use: the `reviewTools` setting. */
	readonly tools: readonly string[];
	/** The command that prepares the checkout those tools run in. */
	readonly setup?: string;
}

export interface ReviewStarted {
	readonly workId: string;
	/** Configured auxiliary tools the host does not offer to reviews, which the review runs without. */
	readonly omittedTools: readonly string[];
}

export interface ReviewScreenBackend {
	/**
	 * `/review`'s grammar, as the conversation's review intent declares it. Rejects with a message fit to show when
	 * the host declares none, or declares one that does not fit its schema.
	 */
	loadCommand(): Promise<IntentCommand>;
	/** The engines the host offers besides the standard one; none when it cannot say. */
	engines(fresh?: boolean): Promise<readonly RpcReviewEngine[]>;
	/**
	 * The values the host offers for a field of the review that start with `prefix`: base branches (`base`), recent
	 * commits (`ref`), and the current branch's pull request (`number`, `url`). None when it cannot say.
	 */
	completions(field: string, prefix?: string): Promise<readonly IntentOption[]>;
	/** The host's models, for an engine option that names one. None when it cannot say. */
	models(): Promise<readonly RpcCatalogModel[]>;

	settings(): Promise<ReviewSettingsSummary>;
	/** The options the screen last started a review on `engine` with. */
	lastOptions(engine: string): Record<string, IntentCommandValue>;
	rememberOptions(engine: string, values: Readonly<Record<string, IntentCommandValue>>): void;

	/** The conversation's review work: open reviews and the newest finished ones, with their live values. */
	work(): readonly WorkItemView[];
	/** Hear of every change to that work. */
	subscribe(listener: () => void): () => void;
	outputTail(workId: string, options?: { retryFailed?: boolean }): WorkOutputTail | undefined;
	/** The conversation's newest durable runs. */
	runs(): Promise<readonly ReviewRunDescriptor[]>;
	result(runId: string): Promise<ReviewResult>;
	/** The files a review captured, or undefined while it has captured none. */
	files(runId: string): Promise<ReviewFiles | undefined>;

	/** Start a review with the configured auxiliary tools and the setup of the checkout they run in. */
	start(start: ReviewEngineStart): Promise<ReviewStarted>;
	cancel(workId: string): Promise<void>;
	/** Review the target of `runId` again. Resolves the new review's work id, or undefined when it did not start. */
	rerun(runId: string, mode: "incremental" | "full"): Promise<string | undefined>;
	recordOutcome(runId: string, findingId: string, outcome: ReviewFindingOutcome): Promise<void>;
}

/**
 * The conversation's reviews, newest first: each review's work with the durable run of the same id, then the runs
 * the work list no longer holds. A review that has only just started, and so has no time yet, is the newest.
 */
export function mergeReviews(work: readonly WorkItemView[], runs: readonly ReviewRunDescriptor[]): ReviewEntry[] {
	const entries = new Map<string, ReviewEntry>();
	for (const run of runs) entries.set(run.runId, { id: run.runId, run, startedAt: run.startedAt });
	for (const view of work) {
		if (view.item.kind !== "review") continue;
		const id = view.item.workId;
		const run = entries.get(id)?.run;
		const startedAt = view.startedAt ?? run?.startedAt;
		entries.set(id, {
			id,
			work: view,
			...(run === undefined ? {} : { run }),
			...(startedAt === undefined ? {} : { startedAt }),
		});
	}
	return [...entries.values()].sort((a, b) => {
		const aTime = a.startedAt ?? Number.POSITIVE_INFINITY;
		const bTime = b.startedAt ?? Number.POSITIVE_INFINITY;
		if (aTime !== bTime) return bTime > aTime ? 1 : -1;
		return (b.work?.item.startedOrdinal ?? 0) - (a.work?.item.startedOrdinal ?? 0);
	});
}

/** What to tell the user about configured auxiliary tools a review started without; undefined when there are none. */
export function omittedReviewToolsWarning(omitted: readonly string[]): string | undefined {
	if (omitted.length === 0) return undefined;
	return `Not available to reviews, left out: ${omitted.map((name) => sanitizeTerminalText(name)).join(", ")}`;
}

export interface HostReviewBackendOptions {
	/** The client of the conversation the TUI shows, which changes when the TUI moves to another. */
	readonly client: () => ProtocolClient;
	/** The intents that conversation declares, as loaded so far. */
	readonly intents: () => readonly IntentDescriptor[];
	/** Load them again. Resolves false when the client moved meanwhile. */
	readonly reloadIntents: () => Promise<boolean>;
	readonly work: WorkSource;
	/** The TUI's settings, which are another manager once the TUI shows a conversation elsewhere. */
	readonly settings: () => SettingsManager;
}

/** How long a read of the engines serves the completions of a command line being typed. */
const ENGINES_KEPT_MS = 5_000;

/** The backend over the conversation's protocol client, its work, and the TUI's settings. */
export class HostReviewBackend implements ReviewScreenBackend {
	private readonly options: HostReviewBackendOptions;
	private enginesRead: { client: ProtocolClient; at: number; engines: Promise<RpcReviewEngine[]> } | undefined;

	constructor(options: HostReviewBackendOptions) {
		this.options = options;
	}

	/**
	 * The grammar from the intents loaded so far; undefined when the host declares none. Throws when the declaration
	 * does not fit its schema.
	 */
	readCommand(): IntentCommand | undefined {
		const descriptor = this.options.intents().find((intent) => intent.name === "review");
		if (!descriptor) return undefined;
		return readCommandHints(descriptor.input, {
			name: "review",
			localKeywords: [{ word: "tools", description: "Choose the auxiliary tools reviews may use" }],
		});
	}

	async loadCommand(): Promise<IntentCommand> {
		let command: IntentCommand | undefined;
		try {
			command = this.readCommand();
			// The intents are empty for a moment after the client moved to another conversation.
			if (command === undefined && (await this.options.reloadIntents().catch(() => false))) {
				command = this.readCommand();
			}
		} catch (error) {
			throw new Error(
				`This host describes /review wrongly: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (command === undefined) {
			throw new Error("This host does not describe how /review reads its arguments, so /review cannot run here.");
		}
		return command;
	}

	engines(fresh = false): Promise<RpcReviewEngine[]> {
		const client = this.options.client();
		const kept = this.enginesRead;
		if (!fresh && kept !== undefined && kept.client === client && Date.now() - kept.at < ENGINES_KEPT_MS) {
			return kept.engines;
		}
		const engines = client
			.query("review.engines", {})
			.then((result) => result.engines)
			.catch((): RpcReviewEngine[] => []);
		this.enginesRead = { client, at: Date.now(), engines };
		return engines;
	}

	async completions(field: string, prefix = ""): Promise<readonly IntentOption[]> {
		try {
			const result = await this.options.client().query("intent_completions", { intent: "review", field, prefix });
			return result.completions;
		} catch {
			return [];
		}
	}

	async models(): Promise<readonly RpcCatalogModel[]> {
		try {
			return (await this.options.client().query("models")).models;
		} catch {
			return [];
		}
	}

	async settings(): Promise<ReviewSettingsSummary> {
		const host = await this.options
			.client()
			.query("settings")
			.catch(() => undefined);
		const settings = this.options.settings();
		const engine = settings.getReviewEngine();
		const setup = settings.getReviewSetup()?.command;
		return {
			...(host === undefined
				? {}
				: { models: { review: host.reviewModel ?? null, verifier: host.reviewVerifierModel ?? null } }),
			...(engine === undefined ? {} : { engine }),
			tools: settings.getReviewTools() ?? [],
			...(setup === undefined ? {} : { setup }),
		};
	}

	lastOptions(engine: string): Record<string, IntentCommandValue> {
		return this.options.settings().getReviewLastOptions(engine);
	}

	rememberOptions(engine: string, values: Readonly<Record<string, IntentCommandValue>>): void {
		this.options.settings().setReviewLastOptions(engine, values);
	}

	work(): readonly WorkItemView[] {
		return this.options.work.items().filter((view) => view.item.kind === "review");
	}

	subscribe(listener: () => void): () => void {
		return this.options.work.subscribe(listener);
	}

	outputTail(workId: string, options?: { retryFailed?: boolean }): WorkOutputTail | undefined {
		return this.options.work.newestOutputTail(workId, options);
	}

	async runs(): Promise<readonly ReviewRunDescriptor[]> {
		return (await this.options.client().query("review.runs", { limit: 50 })).runs;
	}

	result(runId: string): Promise<ReviewResult> {
		return this.options.client().query("review.result", { runId });
	}

	async files(runId: string): Promise<ReviewFiles | undefined> {
		try {
			return (await this.options.client().query("review.files", { runId })).files;
		} catch {
			// A review has no files until it captured its snapshot.
			return undefined;
		}
	}

	async start(start: ReviewEngineStart): Promise<ReviewStarted> {
		const client = this.options.client();
		const settings = this.options.settings();
		// Every engine gets the configured auxiliary tools, of those the host marks as reviewable.
		const configured = settings.getReviewTools() ?? [];
		let tools: string[] = [];
		let omittedTools: string[] = [];
		if (configured.length > 0) {
			const offered = (await client.query("tools")).tools;
			const reviewable = new Set(offered.filter((tool) => tool.reviewable).map((tool) => tool.name));
			tools = configured.filter((name) => reviewable.has(name));
			omittedTools = configured.filter((name) => !reviewable.has(name));
		}
		// A setup prepares the checkout the tools run in: without tools, there is none.
		const setup = tools.length === 0 ? undefined : settings.getReviewSetup();
		const accepted = await client.intent("review", {
			...start.input,
			...(start.engineParams === undefined ? {} : { engineParams: start.engineParams }),
			...(tools.length === 0 ? {} : { tools }),
			...(setup === undefined ? {} : { setup }),
		} as IntentInput<"review">);
		const workId = accepted.result?.workId;
		if (workId === undefined) throw new Error("The review did not start");
		return { workId, omittedTools };
	}

	cancel(workId: string): Promise<void> {
		return this.options.work.cancel(workId);
	}

	async rerun(runId: string, mode: "incremental" | "full"): Promise<string | undefined> {
		return (await this.options.client().intent("review_rerun", { runId, mode })).result?.workId;
	}

	async recordOutcome(runId: string, findingId: string, outcome: ReviewFindingOutcome): Promise<void> {
		await this.options.client().intent("review_record_finding_outcome", { runId, findingId, ...outcome });
	}
}
