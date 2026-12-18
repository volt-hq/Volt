import { tmpdir } from "node:os";
import { type RpcSessionCheckoutContext, RpcSessionCheckoutContextSchema } from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import {
	codeHostPullRequestDiscoveryProvider,
	listCodeHostPullRequestStatusProviders,
} from "../core/code-host/registry.ts";
import type {
	CodeHostPullRequestDiscoveryOutcome,
	CodeHostPullRequestDiscoveryProvider,
	CodeHostPullRequestDiscoveryRequest,
	CodeHostPullRequestStatusOutcome,
	CodeHostPullRequestStatusProvider,
	CodeHostPullRequestStatusTarget,
} from "../core/code-host/types.ts";
import type { PrReviewPlacement } from "../core/pr-review-placement.ts";
import {
	type ChangeBindingMutationResult,
	type ChangeDiscoveryApplyOutcome,
	type ChangeDiscoveryFence,
	type ChangePullRequestStatusUpdate,
	type ChangeRecord,
	type ChangeStore,
	type ChangeWireContext,
	isActiveChangePullRequestStatus,
	isSameChangePullRequestRepository,
} from "./changes-store.ts";

const DEFAULT_BASE_BRANCHES = ["main", "master", "trunk", "develop", "development"] as const;
const DEFAULT_PROVIDER_CONCURRENCY = 2;
const DEFAULT_CACHE_MAX_ENTRIES = 128;
const RESOLVED_TTL_MS = 5 * 60_000;
const NONE_TTL_MS = 60_000;
const AMBIGUOUS_TTL_MS = 60_000;
const UNAVAILABLE_INITIAL_BACKOFF_MS = 30_000;
const UNAVAILABLE_MAX_BACKOFF_MS = 15 * 60_000;
/** Background status poll cadence while any client is (recently) connected. */
const STATUS_ACTIVE_INTERVAL_MS = 60_000;
/** Background status poll cadence with no recent client activity. */
const STATUS_IDLE_INTERVAL_MS = 15 * 60_000;
/** Minimum spacing between poll starts, so triggers cannot multiply provider calls. */
const STATUS_MIN_SPACING_MS = 15_000;
/** How long clients count as active after their last stream opened or closed. */
const CLIENT_ACTIVITY_WINDOW_MS = 3 * 60_000;
/** Slack past the next poll before a successfully refreshed status reads as stale. */
const STATUS_STALE_GRACE_MS = 30_000;
const STATUS_WATCH_LIMIT = 200;
const checkoutValidator = Compile(RpcSessionCheckoutContextSchema);

export interface ChangeAssociationObservation {
	workspaceName: string;
	workspaceGeneration: number;
	sessionId: string;
	cwd: string;
	commonGitDir: string;
	repositoryDisplayName: string;
	worktree: RpcSessionCheckoutContext["worktree"];
	branch: string | null;
	headOid: string | null;
	/** The daemon's verified launch for this review checkout and HEAD. */
	review?: PrReviewPlacement;
	/** The branch is one the daemon generated for a review checkout: only `review` can identify its PR. */
	generatedReviewBranch?: boolean;
	trusted: boolean;
	baseBranches?: readonly string[];
}

export type ChangeAssociationRevisionGuard = () => boolean;

interface ObservedCheckout {
	readonly workspaceGeneration: number;
	readonly context: RpcSessionCheckoutContext;
	readonly isCurrentRevision: ChangeAssociationRevisionGuard;
}

/** A checkout without a binding of its own: detached, unborn, an unverified review branch, or still binding. */
interface UnboundCheckout extends ObservedCheckout {
	/** The same checkout's previous binding, still shown until this observation's binding replaces it. */
	readonly repeated?: ActiveObservation;
}

interface ActiveObservation extends ObservedCheckout {
	readonly key: string;
	/** Everything the checkout's match depends on, known before the store binds it. */
	readonly identity: string;
	readonly trusted: boolean;
	readonly fence: ChangeDiscoveryFence;
	/** Only discovery on the historical change's branch may update the persisted association. */
	readonly onChangeBranch: boolean;
	readonly request: CodeHostPullRequestDiscoveryRequest;
	readonly discoveryKey: string;
	/** Scoped to this exact checkout; status polls of the historical PR cannot renew this match. */
	readonly discovery?: CheckoutDiscovery;
}

type StatusPollResult = "succeeded" | "failed" | "idle";

interface CachedDiscovery {
	readonly outcome: CodeHostPullRequestDiscoveryOutcome;
	readonly expiresAt: number;
}

interface CheckoutDiscovery extends CachedDiscovery {
	/** Consecutive `unavailable` outcomes for this checkout, which back off its refresh. */
	readonly failureCount: number;
}

export type ChangeAssociationRefreshFailurePhase = "discovery" | "scheduled_refresh" | "status_refresh";

export interface ChangeAssociationServiceOptions {
	store: ChangeStore;
	/** Defaults to discovery across every registered code-host provider. */
	discoveryProvider?: CodeHostPullRequestDiscoveryProvider;
	/** Batched status refresh for already-associated pull requests; defaults to every registered provider. */
	statusProvider?: CodeHostPullRequestStatusProvider;
	/** Neutral working directory for status refresh; never a repository checkout. */
	statusCwd?: string;
	enabled?: boolean;
	isOnline?: () => boolean;
	now?: () => number;
	providerConcurrency?: number;
	cacheMaxEntries?: number;
	onRefreshError?: (phase: ChangeAssociationRefreshFailurePhase, error: unknown) => void;
}

function observationKey(workspaceName: string, workspaceGeneration: number, sessionId: string): string {
	return `${workspaceGeneration}\0${workspaceName}\0${sessionId}`;
}

function normalizedBaseBranch(value: string): string {
	return value
		.trim()
		.replace(/^refs\/heads\//, "")
		.replace(/^refs\/remotes\/[^/]+\//, "");
}

export function isConfiguredBaseBranch(branch: string, configured: readonly string[] = []): boolean {
	const candidates = new Set(
		[...DEFAULT_BASE_BRANCHES, ...configured].map(normalizedBaseBranch).filter((value) => value.length > 0),
	);
	return candidates.has(normalizedBaseBranch(branch));
}

function toStoreOutcome(outcome: CodeHostPullRequestDiscoveryOutcome): ChangeDiscoveryApplyOutcome {
	if (outcome.state !== "resolved") return { state: outcome.state };
	return {
		state: "resolved",
		pullRequest: {
			provider: outcome.pullRequest.providerId.slice(0, 64),
			repository: {
				host: outcome.pullRequest.repository.host,
				path: outcome.pullRequest.repository.path,
			},
			number: outcome.pullRequest.number,
			title: outcome.pullRequest.title.slice(0, 512),
			status: outcome.pullRequest.status,
			matchedHeadOid: outcome.pullRequest.matchedHeadOid,
		},
	};
}

function isSameResolvedPullRequest(change: ChangeRecord, outcome: CodeHostPullRequestDiscoveryOutcome): boolean {
	return (
		change.resolutionState === "resolved" &&
		change.pullRequest !== undefined &&
		outcome.state === "resolved" &&
		change.pullRequest.provider === outcome.pullRequest.providerId &&
		change.pullRequest.number === outcome.pullRequest.number &&
		isSameChangePullRequestRepository(change.pullRequest.repository, outcome.pullRequest.repository)
	);
}

function isWatchedChange(change: ChangeRecord): boolean {
	return (
		change.resolutionState === "resolved" &&
		change.pullRequest !== undefined &&
		isActiveChangePullRequestStatus(change.pullRequest.status)
	);
}

function backoffMs(failureCount: number): number {
	return Math.min(
		UNAVAILABLE_MAX_BACKOFF_MS,
		UNAVAILABLE_INITIAL_BACKOFF_MS * 2 ** Math.min(Math.max(0, failureCount), 8),
	);
}

/** When an observation's discovery is due: its result's expiry, or the change's refresh on its branch. */
function refreshDueAt(active: ActiveObservation, change: ChangeRecord | undefined): number {
	return Math.min(active.discovery?.expiresAt ?? 0, active.onChangeBranch ? (change?.nextRefreshAt ?? 0) : Infinity);
}

function ttlForOutcome(outcome: CodeHostPullRequestDiscoveryOutcome): number {
	switch (outcome.state) {
		case "resolved":
			return RESOLVED_TTL_MS;
		case "none":
			return NONE_TTL_MS;
		case "ambiguous":
			return AMBIGUOUS_TTL_MS;
		case "unavailable":
			return UNAVAILABLE_INITIAL_BACKOFF_MS;
	}
}

export class ChangeAssociationService {
	private readonly store: ChangeStore;
	private readonly discoveryProvider: CodeHostPullRequestDiscoveryProvider;
	private readonly enabled: boolean;
	private readonly isOnline: () => boolean;
	private readonly now: () => number;
	private readonly providerConcurrency: number;
	private readonly cacheMaxEntries: number;
	private readonly onRefreshError: NonNullable<ChangeAssociationServiceOptions["onRefreshError"]>;
	private readonly active = new Map<string, UnboundCheckout | ActiveObservation>();
	private readonly timers = new Map<string, NodeJS.Timeout>();
	private readonly cache = new Map<string, CachedDiscovery>();
	private readonly inFlight = new Map<string, Promise<CodeHostPullRequestDiscoveryOutcome>>();
	private readonly providerWaiters: Array<() => void> = [];
	private readonly abortController = new AbortController();
	private readonly statusProvider: CodeHostPullRequestStatusProvider | undefined;
	private readonly statusCwd: string;
	private activeProviderCalls = 0;
	private closed = false;
	private statusStarted = false;
	private statusTimer: NodeJS.Timeout | undefined;
	private statusTimerAt = 0;
	private statusPoll: Promise<void> | undefined;
	private statusFollowUp = false;
	private lastStatusPollStartedAt: number | undefined;
	private statusFailureCount = 0;
	private clientActivityHolds = 0;
	private lastClientActivityAt = Number.NEGATIVE_INFINITY;

	constructor(options: ChangeAssociationServiceOptions) {
		this.store = options.store;
		this.discoveryProvider = options.discoveryProvider ?? codeHostPullRequestDiscoveryProvider;
		this.statusProvider = options.statusProvider;
		this.statusCwd = options.statusCwd ?? tmpdir();
		this.enabled = options.enabled !== false;
		this.isOnline = options.isOnline ?? (() => true);
		this.now = options.now ?? (() => Date.now());
		this.providerConcurrency = Math.max(1, Math.floor(options.providerConcurrency ?? DEFAULT_PROVIDER_CONCURRENCY));
		this.cacheMaxEntries = Math.max(1, Math.floor(options.cacheMaxEntries ?? DEFAULT_CACHE_MAX_ENTRIES));
		this.onRefreshError = options.onRefreshError ?? (() => {});
	}

	async observe(
		observation: ChangeAssociationObservation,
		isCurrentRevision: ChangeAssociationRevisionGuard = () => true,
	): Promise<void> {
		if (this.closed || !isCurrentRevision()) return;
		const { workspaceName, workspaceGeneration, sessionId, worktree, branch, headOid, review } = observation;
		const key = observationKey(workspaceName, workspaceGeneration, sessionId);
		const context = {
			workspaceName,
			repository: observation.repositoryDisplayName,
			worktree,
			branch,
			pullRequest: null,
		};
		const checkout = { workspaceGeneration, context, isCurrentRevision };
		if (!checkoutValidator.Check(context)) return this.retireSession(workspaceName, workspaceGeneration, sessionId);
		if (branch === null || headOid === null) {
			// Detached or unborn: still a checkout, but no branch/head pair to discover.
			const retired = this.retireSession(workspaceName, workspaceGeneration, sessionId);
			this.active.set(key, checkout);
			return retired;
		}
		const request: CodeHostPullRequestDiscoveryRequest = {
			cwd: observation.cwd,
			branch: review?.pullRequest.headRefName ?? branch,
			headOid: headOid.toLowerCase(),
		};
		if (review) {
			request.review = {
				remote: review.remote,
				repositoryId: review.repositoryId,
				headRepositoryId: review.headRepositoryId,
				number: review.pullRequest.number,
			};
		}
		// The discovery key without its repository id, which the binding assigns from the common Git directory.
		const checkoutKey = `${branch}\0${request.headOid}\0${JSON.stringify([worktree.name, worktree.id, request.branch, request.review])}`;
		const identity = JSON.stringify([
			observation.commonGitDir,
			observation.trusted,
			observation.generatedReviewBranch === true,
			checkoutKey,
		]);
		// Supersede the previous checkout before waiting for the store or a provider.
		// Only a repeat of the same checkout keeps showing its match meanwhile.
		const previous = this.active.get(key);
		const prior = previous && ("fence" in previous ? previous : previous.repeated);
		const repeated = prior?.identity === identity ? prior : undefined;
		const pending: UnboundCheckout = repeated ? { ...checkout, repeated } : checkout;
		this.clearTimer(key);
		this.active.set(key, pending);
		const now = this.now();
		let binding: ChangeBindingMutationResult | undefined;
		try {
			binding = await this.store.bindObservation(
				{
					workspaceName,
					workspaceGeneration,
					sessionId,
					commonGitDir: observation.commonGitDir,
					repositoryDisplayName: observation.repositoryDisplayName,
					branch,
					headOid: request.headOid,
					baseBranch: isConfiguredBaseBranch(branch, observation.baseBranches),
					now,
				},
				() => this.active.get(key) === pending && isCurrentRevision(),
			);
		} catch (error) {
			// A failed write leaves the store as it was: a repeat keeps its binding and refresh.
			if (repeated && this.active.get(key) === pending && isCurrentRevision()) {
				const restored = { ...repeated, isCurrentRevision };
				this.active.set(key, restored);
				this.schedule(restored, refreshDueAt(restored, this.store.getChange(restored.fence.changeId)));
			}
			throw error;
		}
		if (!binding || this.active.get(key) !== pending || !isCurrentRevision()) return;
		// Leaving a linked PR's branch hands its status to the poller, not to the new checkout.
		if (
			previous &&
			"fence" in previous &&
			previous.onChangeBranch &&
			!binding.shouldDiscover &&
			isWatchedChange(binding.change)
		) {
			this.requestStatusPoll();
		}
		// Never infer a PR from the name of a generated review branch.
		if (observation.generatedReviewBranch && !review) return;
		const { fence } = binding;
		const discoveryKey = `${fence.repositoryId}\0${checkoutKey}`;
		const active: ActiveObservation = {
			...checkout,
			key,
			identity,
			trusted: observation.trusted,
			fence,
			onChangeBranch: binding.shouldDiscover,
			request,
			discoveryKey,
			discovery: repeated?.discoveryKey === discoveryKey ? repeated.discovery : undefined,
		};
		this.active.set(key, active);
		const refreshAt = refreshDueAt(active, binding.change);
		if (refreshAt > now) {
			this.schedule(active, refreshAt);
			return;
		}
		await this.resolve(active);
	}

	async inheritSession(
		workspaceName: string,
		workspaceGeneration: number,
		sourceSessionId: string,
		targetSessionId: string,
	): Promise<boolean> {
		if (this.closed) return false;
		return this.store.inheritSessionBinding({
			workspaceName,
			workspaceGeneration,
			sourceSessionId,
			targetSessionId,
			now: this.now(),
		});
	}

	retireSession(workspaceName: string, workspaceGeneration: number, sessionId: string): Promise<void> {
		const key = observationKey(workspaceName, workspaceGeneration, sessionId);
		const active = this.active.get(key);
		this.active.delete(key);
		this.clearTimer(key);
		if (active && "fence" in active) {
			const change = this.store.getChange(active.fence.changeId);
			if (change && isWatchedChange(change)) this.requestStatusPoll();
		}
		return this.store.flush();
	}

	/**
	 * Start background status refresh for every linked open/draft pull request, independent of
	 * session branch and runtime. Polls immediately, then on the active or idle cadence.
	 */
	start(): void {
		if (this.statusStarted || this.closed || !this.enabled) return;
		this.statusStarted = true;
		this.requestStatusPoll();
	}

	/**
	 * Mark a client stream as open. Clients count as active while any hold is retained and for a
	 * short window after the last retain or release; becoming active requests a catch-up poll.
	 */
	retainClientActivity(): () => void {
		const wasActive = this.isClientActive();
		this.clientActivityHolds++;
		this.lastClientActivityAt = this.now();
		if (!wasActive) this.requestStatusPoll();
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.clientActivityHolds = Math.max(0, this.clientActivityHolds - 1);
			this.lastClientActivityAt = this.now();
		};
	}

	retireWorkspace(workspaceName: string, workspaceGeneration?: number): Promise<void> {
		for (const [key, active] of this.active) {
			if (
				active.context.workspaceName === workspaceName &&
				(workspaceGeneration === undefined || active.workspaceGeneration === workspaceGeneration)
			) {
				this.active.delete(key);
				this.clearTimer(key);
			}
		}
		return this.store.flush();
	}

	/**
	 * The worker's latest observation, until a newer one replaces it or the session retires; a newer
	 * one still being validated does not hide it. The historical binding is never evidence of a match.
	 */
	getCheckoutContext(
		workspaceName: string,
		workspaceGeneration: number,
		sessionId: string,
	): RpcSessionCheckoutContext | undefined {
		const active = this.active.get(observationKey(workspaceName, workspaceGeneration, sessionId));
		if (!active) return undefined;
		const shown = "fence" in active ? active : active.repeated;
		const outcome = shown?.discovery?.outcome;
		if (!shown || outcome?.state !== "resolved" || outcome.pullRequest.matchedHeadOid !== shown.fence.headOid)
			return active.context;
		// Prefer the status poller's newer status only for the very same PR.
		const change = this.store.getChange(shown.fence.changeId);
		const { number, status } =
			change && isSameResolvedPullRequest(change, outcome) ? change.pullRequest! : outcome.pullRequest;
		return { ...active.context, pullRequest: { number, status } };
	}

	getChangeContext(
		workspaceName: string,
		workspaceGeneration: number,
		sessionId: string,
	): ChangeWireContext | undefined {
		return this.store.getChangeContext(workspaceName, workspaceGeneration, sessionId, this.now());
	}

	/** The session's linked pull request while the session is on its change's branch; see `ChangeStore`. */
	getLinkedPullRequest(
		workspaceName: string,
		workspaceGeneration: number,
		sessionId: string,
	): ReturnType<ChangeStore["getLinkedPullRequest"]> {
		return this.store.getLinkedPullRequest(workspaceName, workspaceGeneration, sessionId);
	}

	async close(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		this.abortController.abort(new Error("Change association service closed"));
		for (const timer of this.timers.values()) clearTimeout(timer);
		this.timers.clear();
		this.clearStatusTimer();
		this.active.clear();
		while (this.providerWaiters.length > 0) this.providerWaiters.shift()?.();
		await Promise.allSettled([...this.inFlight.values(), ...(this.statusPoll ? [this.statusPoll] : [])]);
		await this.store.close();
	}

	private isClientActive(): boolean {
		return this.clientActivityHolds > 0 || this.now() - this.lastClientActivityAt < CLIENT_ACTIVITY_WINDOW_MS;
	}

	private statusInterval(): number {
		return this.isClientActive() ? STATUS_ACTIVE_INTERVAL_MS : STATUS_IDLE_INTERVAL_MS;
	}

	/** Poll as soon as spacing allows; coalesces with an in-flight or earlier scheduled poll. */
	private requestStatusPoll(): void {
		if (!this.statusStarted || this.closed) return;
		if (this.statusPoll) {
			this.statusFollowUp = true;
			return;
		}
		const now = this.now();
		this.scheduleStatusPoll(
			this.lastStatusPollStartedAt === undefined
				? now
				: Math.max(now, this.lastStatusPollStartedAt + STATUS_MIN_SPACING_MS),
		);
	}

	/** Arm the single poll timer for `dueAt`, keeping an already earlier timer. */
	private scheduleStatusPoll(dueAt: number): void {
		if (!this.statusStarted || this.closed) return;
		if (this.statusTimer && this.statusTimerAt <= dueAt) return;
		this.clearStatusTimer();
		const delay = dueAt - this.now();
		if (delay <= 0) {
			this.runStatusPoll();
			return;
		}
		this.statusTimerAt = dueAt;
		const timer = setTimeout(
			() => {
				if (this.statusTimer !== timer) return;
				this.statusTimer = undefined;
				this.runStatusPoll();
			},
			Math.min(2_147_483_647, delay),
		);
		timer.unref?.();
		this.statusTimer = timer;
	}

	private clearStatusTimer(): void {
		if (this.statusTimer) clearTimeout(this.statusTimer);
		this.statusTimer = undefined;
	}

	private runStatusPoll(): void {
		if (!this.statusStarted || this.closed) return;
		if (this.statusPoll) {
			this.statusFollowUp = true;
			return;
		}
		this.clearStatusTimer();
		this.statusFollowUp = false;
		const startedAt = this.now();
		this.lastStatusPollStartedAt = startedAt;
		this.statusPoll = this.pollStatuses()
			.catch((error: unknown): StatusPollResult => {
				this.reportRefreshError("status_refresh", error);
				return "failed";
			})
			.then((result) => {
				this.statusPoll = undefined;
				if (this.closed) return;
				if (result === "succeeded") this.statusFailureCount = 0;
				else if (result === "failed") this.statusFailureCount++;
				const interval = this.statusInterval();
				const regularAt =
					startedAt + (result === "failed" ? Math.max(interval, backoffMs(this.statusFailureCount)) : interval);
				const followUpAt = this.statusFollowUp ? startedAt + STATUS_MIN_SPACING_MS : Number.POSITIVE_INFINITY;
				this.statusFollowUp = false;
				this.scheduleStatusPoll(Math.min(regularAt, followUpAt));
			});
	}

	/** Refresh every watched pull request with one batched provider call per provider and host. */
	private async pollStatuses(): Promise<StatusPollResult> {
		const providers = new Map(
			(this.statusProvider ? [this.statusProvider] : listCodeHostPullRequestStatusProviders()).map((provider) => [
				provider.id,
				provider,
			]),
		);
		const watched = this.store
			.listWatchedPullRequests(STATUS_WATCH_LIMIT)
			.filter((entry) => providers.has(entry.provider));
		if (watched.length === 0) return "idle";
		const targetKey = (entry: (typeof watched)[number]): string => `${entry.repository.path}\0${entry.number}`;
		const hostKey = (entry: (typeof watched)[number]): string => `${entry.provider}\0${entry.repository.host}`;
		const targetsByHost = new Map<
			string,
			{
				provider: CodeHostPullRequestStatusProvider;
				host: string;
				targets: Map<string, CodeHostPullRequestStatusTarget>;
			}
		>();
		for (const entry of watched) {
			let group = targetsByHost.get(hostKey(entry));
			if (!group) {
				group = { provider: providers.get(entry.provider)!, host: entry.repository.host, targets: new Map() };
				targetsByHost.set(hostKey(entry), group);
			}
			group.targets.set(targetKey(entry), { path: entry.repository.path, number: entry.number });
		}
		const outcomes = new Map<string, CodeHostPullRequestStatusOutcome>();
		for (const [groupKey, { provider, host, targets }] of targetsByHost) {
			const keys = [...targets.keys()];
			let hostOutcomes: CodeHostPullRequestStatusOutcome[];
			if (!this.isOnline()) {
				hostOutcomes = keys.map(() => ({ state: "unavailable", reason: "network" }));
			} else {
				try {
					hostOutcomes = await provider.refreshPullRequestStatuses({
						cwd: this.statusCwd,
						host,
						pullRequests: [...targets.values()],
						signal: this.abortController.signal,
					});
				} catch (error) {
					if (this.closed) return "idle";
					this.reportRefreshError("status_refresh", error);
					hostOutcomes = keys.map(() => ({ state: "unavailable", reason: "provider_error" }));
				}
			}
			if (this.closed) return "idle";
			keys.forEach((key, index) => {
				outcomes.set(
					`${groupKey}\0${key}`,
					hostOutcomes[index] ?? { state: "unavailable", reason: "invalid_response" },
				);
			});
		}
		const updates: ChangePullRequestStatusUpdate[] = watched.map((entry) => {
			const outcome = outcomes.get(`${hostKey(entry)}\0${targetKey(entry)}`);
			return {
				...entry,
				outcome:
					outcome?.state === "resolved"
						? { state: "resolved", status: outcome.status, title: outcome.title }
						: { state: "unavailable" },
			};
		});
		const now = this.now();
		const changed = await this.store.applyPullRequestStatuses(updates, {
			now,
			nextRefreshAt: now + this.statusInterval() + STATUS_STALE_GRACE_MS,
		});
		for (const changeId of changed) this.invalidateCachedDiscovery(changeId);
		return updates.some((update) => update.outcome.state === "resolved") ? "succeeded" : "failed";
	}

	/** Drop cached head-branch discovery for a change so it cannot reapply an older status. */
	private invalidateCachedDiscovery(changeId: string): void {
		const change = this.store.getChange(changeId);
		if (!change) return;
		const prefix = `${change.repositoryId}\0${change.branch}\0`;
		for (const key of [...this.cache.keys()]) {
			if (key.startsWith(prefix)) this.cache.delete(key);
		}
	}

	private isCurrent(active: ActiveObservation): boolean {
		return !this.closed && active.isCurrentRevision() && this.active.get(active.key) === active;
	}

	private async resolve(active: ActiveObservation): Promise<void> {
		if (!this.isCurrent(active)) return;
		let outcome: CodeHostPullRequestDiscoveryOutcome;
		if (!this.enabled || !active.trusted) {
			outcome = { state: "unavailable", reason: "unsupported_repository" };
		} else if (!this.isOnline()) {
			outcome = { state: "unavailable", reason: "network" };
		} else {
			try {
				outcome = await this.discover(active);
			} catch (error) {
				if (!this.isCurrent(active)) return;
				this.reportRefreshError("discovery", error);
				outcome = { state: "unavailable", reason: "provider_error" };
			}
		}
		if (!this.isCurrent(active)) return;
		const now = this.now();
		const cached = this.cache.get(active.discoveryKey);
		// Off the change's branch, only this count backs off a failing provider.
		const failures = active.discovery?.failureCount ?? 0;
		let expiresAt =
			outcome.state === "unavailable"
				? now + backoffMs(failures)
				: cached?.outcome === outcome
					? cached.expiresAt
					: now + ttlForOutcome(outcome);
		// A sticky binding can belong to another branch or a previous PR on this branch.
		// Its failed refresh must not delay discovery of a new match for the checkout.
		const change = active.onChangeBranch ? this.store.getChange(active.fence.changeId) : undefined;
		if (change) {
			const refreshSucceeded =
				change.resolutionState === "resolved"
					? isSameResolvedPullRequest(change, outcome)
					: outcome.state !== "unavailable";
			const nextRefreshAt = refreshSucceeded ? expiresAt : now + backoffMs(change.failureCount);
			await this.store.applyDiscovery(active.fence, toStoreOutcome(outcome), {
				now,
				nextRefreshAt,
				refreshSucceeded,
			});
			if (!this.isCurrent(active)) return;
			if (outcome.state === "unavailable") expiresAt = nextRefreshAt;
		}
		const failureCount = outcome.state === "unavailable" ? failures + 1 : 0;
		const next = { ...active, discovery: { outcome, expiresAt, failureCount } };
		this.active.set(active.key, next);
		this.schedule(next, expiresAt);
	}

	private async discover(active: ActiveObservation): Promise<CodeHostPullRequestDiscoveryOutcome> {
		const key = active.discoveryKey;
		const cached = this.cache.get(key);
		const now = this.now();
		if (cached && cached.expiresAt > now) {
			this.cache.delete(key);
			this.cache.set(key, cached);
			return cached.outcome;
		}
		if (cached) this.cache.delete(key);
		const existing = this.inFlight.get(key);
		if (existing) return existing;
		const operation = this.withProviderSlot(async () => {
			if (this.closed) return { state: "unavailable", reason: "cancelled" } as const;
			return this.discoveryProvider.discoverPullRequest({
				...active.request,
				signal: this.abortController.signal,
			});
		});
		this.inFlight.set(key, operation);
		try {
			const outcome = await operation;
			this.cache.set(key, { outcome, expiresAt: this.now() + ttlForOutcome(outcome) });
			while (this.cache.size > this.cacheMaxEntries) {
				const oldest = this.cache.keys().next().value as string | undefined;
				if (oldest === undefined) break;
				this.cache.delete(oldest);
			}
			return outcome;
		} finally {
			if (this.inFlight.get(key) === operation) this.inFlight.delete(key);
		}
	}

	private async withProviderSlot<T>(operation: () => Promise<T>): Promise<T> {
		if (this.activeProviderCalls >= this.providerConcurrency) {
			await new Promise<void>((resolve) => this.providerWaiters.push(resolve));
		}
		if (this.closed) return operation();
		this.activeProviderCalls++;
		try {
			return await operation();
		} finally {
			this.activeProviderCalls--;
			this.providerWaiters.shift()?.();
		}
	}

	private reportRefreshError(phase: ChangeAssociationRefreshFailurePhase, error: unknown): void {
		try {
			this.onRefreshError(phase, error);
		} catch {
			// Error reporting must not break refresh supervision.
		}
	}

	private async runScheduledRefresh(active: ActiveObservation): Promise<void> {
		try {
			await this.resolve(active);
		} catch (error) {
			if (!this.isCurrent(active)) return;
			this.reportRefreshError("scheduled_refresh", error);
			const change = this.store.getChange(active.fence.changeId);
			if (!change) return;
			this.schedule(active, this.now() + backoffMs(change.failureCount));
		}
	}

	private schedule(active: ActiveObservation, refreshAt: number): void {
		if (!this.isCurrent(active)) return;
		this.clearTimer(active.key);
		const timer = setTimeout(
			() => {
				this.timers.delete(active.key);
				if (this.isCurrent(active)) void this.runScheduledRefresh(active);
			},
			Math.max(1, Math.min(2_147_483_647, refreshAt - this.now())),
		);
		timer.unref?.();
		this.timers.set(active.key, timer);
	}

	private clearTimer(key: string): void {
		const timer = this.timers.get(key);
		if (timer) clearTimeout(timer);
		this.timers.delete(key);
	}
}
