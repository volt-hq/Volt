/**
 * `/review`: one screen to start a review, follow it, and act on what it found.
 *
 * The list view has a rail of the targets a new review can be of and of the conversation's reviews. A target's
 * inspector holds its parameter, the options form the host declares, and the command that starts the same review; a
 * review's inspector follows it while it runs and summarises it once it ended. A finished review opens a second
 * view of its findings, where findings are selected, dismissed, and sent to be fixed.
 *
 * The screen reads and acts through a `ReviewScreenBackend` and draws with the shared split view, so it holds the
 * state between them: what is chosen, what was read, and which operation is under way.
 */

import type { IntentOption, UiNode } from "@hansjm10/volt-protocol";
import {
	Box,
	type Component,
	type Focusable,
	Form,
	type FormValues,
	getKeybindings,
	Input,
	type MouseWheelEvent,
	onAnimationTick,
	type RenderFrame,
	type SelectItem,
	SelectList,
} from "@hansjm10/volt-tui";
import { findReviewEngine, STANDARD_ENGINE_WORD } from "../../../client/review-engine-command.ts";
import { getSelectListTheme } from "../../../core/theme/runtime.ts";
import { formatDuration } from "../../../core/tools/render-utils.ts";
import { createUiNodeView } from "../ui-node/registry.ts";
import { TUI_SEMANTIC_THEME } from "../ui-node/semantic-theme.ts";
import {
	ConfirmDialogController,
	type DisplayRow,
	type NoticeTone,
	PickerModalController,
	type RowTone,
	sanitizeTerminalText,
} from "./dialog-chrome.ts";
import {
	mergeReviews,
	omittedReviewToolsWarning,
	type ReviewDismissReason,
	type ReviewEntry,
	type ReviewFiles,
	type ReviewFinding,
	type ReviewFindingOutcome,
	type ReviewResult,
	type ReviewRunDescriptor,
	type ReviewScreenBackend,
	type ReviewSettingsSummary,
} from "./review-screen-backend.ts";
import {
	REVIEW_ENGINE_FIELD,
	type ReviewEngineChoice,
	type ReviewOptionsSource,
	type ReviewStartPlan,
	resolveReviewEngine,
	reviewEngineKey,
	reviewOptionFields,
	reviewStartPlan,
	reviewTargetInput,
} from "./review-screen-options.ts";
import {
	coverageDetailNodes,
	findingCountsBadge,
	findingDetailNodes,
	findingKey,
	findingRailRows,
	isOpenReview,
	liveReviewEstimate,
	REVIEW_TARGETS,
	type ReviewTargetChoice,
	reviewDetailNodes,
	reviewElapsedMs,
	reviewKey,
	reviewLabel,
	reviewRailRows,
	reviewSettingsNodes,
	reviewState,
	reviewStatusBadge,
	targetHeaderRows,
	targetKey,
	targetParameterRow,
	usageDetailNodes,
} from "./review-screen-views.ts";
import {
	FramePane,
	type FramePaneSection,
	RowListPane,
	type SplitPane,
	type SplitViewAction,
	SplitViewController,
	type SplitViewNotice,
	type SplitViewState,
	StaticRows,
} from "./split-view.ts";

export interface ReviewScreenOptions {
	readonly backend: ReviewScreenBackend;
	readonly getTerminalRows: () => number;
	readonly requestRender: () => void;
	/** A line for the transcript, which stays once the screen is closed: the command of a review it started. */
	readonly showStatus: (message: string) => void;
	/** Open the conversation that fixes findings `findingIds` of review `runId`. */
	readonly onOpenFindings: (runId: string, findingIds: readonly string[]) => void;
	/** Open the review settings. Resolves once they close, and the screen reads again what it shows of them. */
	readonly onOpenSettings: () => Promise<void>;
	readonly onClose: () => void;
	/** Guard non-cancel actions during disconnects or conversation moves. */
	readonly allowAction?: () => boolean;
	/** Guard cancel/close actions when the screen is already closing. */
	readonly allowCancel?: () => boolean;
	/** The review to select first, such as one a command line just started. The default is the first target. */
	readonly reviewId?: string;
	/** The clock, which a test holds still. */
	readonly now?: () => number;
}

/** How often a running review's elapsed time is drawn again. */
const CLOCK_MS = 1_000;
/** Findings have longer names than targets: their rail is wider. */
const FINDINGS_RAIL_WIDTH = 44;
/** How far right a parameter's value may sit from its label. A value takes at most two fifths of it. */
const PARAMETER_BADGE_SPAN = 64;
/** The most findings the host opens one fix conversation for. */
const MAX_FIX_FINDINGS = 50;
const COVERAGE_KEY = "coverage";
const USAGE_KEY = "usage";

const DISMISS_REASONS: readonly { value: ReviewDismissReason; label: string; description: string }[] = [
	{ value: "false_positive", label: "False positive", description: "The finding is wrong." },
	{ value: "intentional", label: "Intentional", description: "The code is meant to work this way." },
	{ value: "not_actionable", label: "Not actionable", description: "It is true, and there is nothing to change." },
	{ value: "other", label: "Other", description: "Another reason." },
];

/** The options form's two actions. */
const FORM_ACTIONS = { submitLabel: "Start review", cancelLabel: "Close" } as const;

const PARAMETER_PICKERS = {
	base: {
		title: "Base branch",
		intro: "The branch to compare this one against. Without one the host uses the repository's default branch.",
		placeholder: "type to filter",
		reading: "Reading the branches…",
		none: "No branch starts with that. Enter uses it as typed.",
		unset: "The repository's default branch, as the host finds it.",
	},
	ref: {
		title: "Commit",
		intro: "The commit whose changes to review: one of the recent ones, or any ref as typed.",
		placeholder: "type the start of a hash",
		reading: "Reading the recent commits…",
		none: "No recent commit starts with that. Enter uses it as typed.",
		unset: "",
	},
	number: {
		title: "Pull request",
		intro: "The number of a pull request of this repository. Without one it is the current branch's.",
		placeholder: "a number",
		reading: "",
		none: "",
		unset: "",
	},
} as const;

/** What an operation left to say, for as long as the selection it is about stays. */
interface Notice {
	/** The entity it is about. Without one it is about whatever is selected. */
	readonly key?: string;
	readonly text: string;
	readonly tone: NoticeTone;
}

interface FindingsView {
	readonly runId: string;
	readonly view: SplitViewController;
	/** The findings chosen to fix, by id. */
	readonly selected: Set<string>;
}

function errorText(error: unknown): string {
	return sanitizeTerminalText(error instanceof Error ? error.message : String(error));
}

/** `UiNode`s as a section of a pane, indented to the text of the rows around them. */
class NodesSection implements Component {
	private readonly view = createUiNodeView({ fullTerminals: true });
	private readonly box = new Box(2, 0);
	private readonly nodes: (width: number) => readonly UiNode[];

	constructor(nodes: (width: number) => readonly UiNode[]) {
		this.nodes = nodes;
		this.box.addChild(this.view);
	}

	invalidate(): void {
		this.box.invalidate();
		this.view.invalidate();
	}

	render(width: number): RenderFrame {
		const inset = width > 6 ? 4 : 0;
		this.view.update(this.nodes(Math.max(1, width - inset)));
		return inset > 0 ? this.box.render(width) : this.view.render(width);
	}

	dispose(): void {
		this.view.dispose();
	}
}

export class ReviewScreenComponent implements Component, Focusable {
	private readonly options: ReviewScreenOptions;
	private readonly backend: ReviewScreenBackend;
	private readonly now: () => number;

	private readonly list: SplitViewController;
	private readonly form: Form;
	private readonly parameterRows: RowListPane;
	private readonly newReviewNodes: NodesSection;
	private readonly newReviewPane: FramePane;
	private readonly reviewNodes: NodesSection;
	private readonly reviewPane: FramePane;
	private readonly findingNodes: NodesSection;
	private readonly findingPane: FramePane;

	/** A dialog over the views: a picker or a confirmation. */
	private overlay: PickerModalController | ConfirmDialogController | undefined;
	/** The findings of one review, shown in place of the list. */
	private findings: FindingsView | undefined;
	private hasFocus = true;

	// What the host said.
	private source: ReviewOptionsSource | undefined;
	private sourceError: string | undefined;
	private settings: ReviewSettingsSummary | undefined;
	private currentPullRequest: IntentOption | undefined;
	private runs: readonly ReviewRunDescriptor[] = [];
	private reviews: ReviewEntry[] = [];
	private openReviews = new Set<string>();
	private readonly terminalRunsRequested = new Set<string>();
	private readonly results = new Map<string, ReviewResult>();
	/** The newest read of each run's result: an older one that lands later changes nothing. */
	private readonly resultReads = new Map<string, number>();
	/** Runs whose result is being read, or could not be: neither is read again unasked. */
	private readonly resultsSettled = new Set<string>();
	private readonly files = new Map<string, ReviewFiles>();
	private readonly filesReading = new Set<string>();

	// What a new review is of.
	private readonly targetValues: { base?: string; number?: string; ref?: string } = {};
	/** The engine the form last chose, as its key. Until then the `reviewEngine` setting chooses. */
	private engineWord: string | undefined;
	private engine: ReviewEngineChoice = STANDARD_ENGINE_WORD;
	private formShape = "";
	private newReviewShape = "";

	private showOutput = false;
	private retryOutput = false;
	private pending: string | undefined;
	private notice: Notice | undefined;
	private pickerReads = 0;
	private optionsLoadOrder = 0;
	private currentPullRequestLoadOrder = 0;
	private runsLoadOrder = 0;
	private settingsLoadOrder = 0;

	private unsubscribeWork: (() => void) | undefined;
	private unsubscribeAnimation: (() => void) | undefined;
	private clock: ReturnType<typeof setInterval> | undefined;
	private disposed = false;

	constructor(options: ReviewScreenOptions) {
		this.options = options;
		this.backend = options.backend;
		this.now = options.now ?? Date.now;
		const requestRender = (): void => options.requestRender();

		this.form = new Form(TUI_SEMANTIC_THEME, { fields: [], ...FORM_ACTIONS });
		this.form.onSubmit = (values) => void this.startReview(values);
		this.form.onCancel = () => {
			if (this.allowCancel()) options.onClose();
		};
		this.parameterRows = new RowListPane({
			rows: () => this.parameterRowsOf(this.selectedTarget()),
			requestRender,
			maxBadgeSpan: PARAMETER_BADGE_SPAN,
		});
		this.newReviewNodes = new NodesSection(() => reviewSettingsNodes(this.settings, this.plan()?.command));
		this.newReviewPane = new FramePane({ requestRender });

		this.reviewNodes = new NodesSection((width) => this.reviewNodesAt(width));
		this.reviewPane = new FramePane({ requestRender, sections: [{ component: this.reviewNodes }] });
		this.findingNodes = new NodesSection((width) => this.findingNodesAt(width));
		this.findingPane = new FramePane({ requestRender, sections: [{ component: this.findingNodes }] });

		this.list = new SplitViewController({
			requestRender,
			...(options.reviewId === undefined ? {} : { initialKey: reviewKey(options.reviewId) }),
			model: {
				title: () => "Review",
				badge: () => this.listBadge(),
				railRows: () =>
					reviewRailRows({
						targets: this.targets(),
						targetBadge: (choice) => this.targetBadge(choice),
						reviews: this.reviews,
						now: this.now(),
					}),
				detailPane: (key) => this.listPane(key),
				detailTitle: (key) => {
					const entry = this.reviewAt(key);
					return entry ? reviewLabel(entry) : (this.targetAt(key)?.label.replace(/…$/, "") ?? "");
				},
				actions: (state) => this.listActions(state),
				notice: () => this.noticeOf(this.list),
				onSelect: (key) => this.onListSelect(key),
				allowAction: () => this.allowAction(),
				allowCancel: () => this.allowCancel(),
				onClose: () => options.onClose(),
			},
		});
	}

	get focused(): boolean {
		return this.hasFocus;
	}

	set focused(value: boolean) {
		this.hasFocus = value;
		this.syncChildFocus();
	}

	private syncChildFocus(): void {
		if (this.overlay) this.overlay.focused = this.hasFocus;
		this.list.focused = this.hasFocus && this.overlay === undefined && this.findings === undefined;
		if (this.findings) this.findings.view.focused = this.hasFocus && this.overlay === undefined;
	}

	private allowAction(): boolean {
		if (this.disposed) return false;
		return this.options.allowAction?.() !== false;
	}

	private allowCancel(): boolean {
		if (this.disposed) return false;
		return this.options.allowCancel?.() !== false;
	}

	/** Read what the screen shows and follow the conversation's reviews. Resolves once the first reads ended. */
	async start(): Promise<void> {
		if (this.disposed) return;
		this.unsubscribeWork ??= this.backend.subscribe(() => this.onWorkChanged());
		this.refreshReviews();
		this.syncTimers();
		await Promise.all([this.loadOptions(), this.loadSettings(), this.loadRuns(), this.loadCurrentPullRequest()]);
	}

	/** Whether a picker or confirmation dialog is currently open over the screen. */
	hasOverlay(): boolean {
		return this.overlay !== undefined;
	}

	/** Refresh the review settings summary (e.g. when the host announces a settings change). */
	reloadSettings(): void {
		if (this.disposed) return;
		void this.loadSettings();
	}

	/** Reload host-backed state after the client reconnects to the conversation. */
	onReconnected(): void {
		if (this.disposed) return;
		for (const id of [...this.resultsSettled]) {
			if (!this.results.has(id)) this.resultsSettled.delete(id);
		}
		this.refreshReviews();
		this.syncTimers();
		void Promise.all([this.loadOptions(), this.loadSettings(), this.loadRuns(), this.loadCurrentPullRequest()]);
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.unsubscribeWork?.();
		this.unsubscribeWork = undefined;
		this.overlay = undefined;
		this.findings = undefined;
		this.syncTimers();
		this.newReviewNodes.dispose();
		this.reviewNodes.dispose();
		this.findingNodes.dispose();
	}

	invalidate(): void {
		this.overlay?.invalidate();
		this.list.invalidate();
		this.findings?.view.invalidate();
		this.newReviewPane.invalidate();
		this.reviewPane.invalidate();
		this.findingPane.invalidate();
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		const isCancel = getKeybindings().matches(data, "tui.select.cancel");
		if (isCancel ? !this.allowCancel() : !this.allowAction()) return;
		if (this.overlay) this.overlay.handleInput(data);
		else this.activeView().handleInput(data);
		this.syncTimers();
	}

	handleWheel(event: MouseWheelEvent): boolean {
		if (!this.allowAction()) return false;
		return this.overlay ? this.overlay.handleWheel(event) : this.activeView().handleWheel(event);
	}

	render(width: number): RenderFrame {
		const safeWidth = Math.max(1, Math.floor(width));
		const safeHeight = Math.max(1, Math.floor(this.options.getTerminalRows()));
		const tiny = safeWidth < 40 || safeHeight < 14;
		return (this.overlay ?? this.activeView()).render(safeWidth, safeHeight, tiny);
	}

	// ============================================================================
	// Reading
	// ============================================================================

	private async loadOptions(): Promise<void> {
		const order = ++this.optionsLoadOrder;
		try {
			const command = await this.backend.loadCommand();
			const engines = await this.backend.engines(true);
			// The host's models are read only for an engine that has an option naming one.
			const namesModel = engines.some((engine) =>
				Object.values(engine.parameters?.properties ?? {}).some(
					(setting) => "format" in setting && setting.format === "model",
				),
			);
			const models = namesModel ? await this.backend.models() : [];
			if (this.disposed || order !== this.optionsLoadOrder) return;
			this.source = { command, engines, models };
			this.sourceError = undefined;
		} catch (error) {
			if (this.disposed || order !== this.optionsLoadOrder) return;
			this.sourceError = errorText(error);
		}
		this.formShape = "";
		this.options.requestRender();
	}

	private async loadSettings(): Promise<void> {
		const order = ++this.settingsLoadOrder;
		const settings = await this.backend.settings().catch(() => undefined);
		if (this.disposed || settings === undefined || order !== this.settingsLoadOrder) return;
		this.settings = settings;
		// The default engine may have changed, and with it the form.
		this.formShape = "";
		this.options.requestRender();
	}

	private async loadRuns(): Promise<void> {
		const order = ++this.runsLoadOrder;
		const runs = await this.backend.runs().catch(() => undefined);
		if (this.disposed || runs === undefined || order !== this.runsLoadOrder) return;
		this.runs = runs;
		this.refreshReviews();
		this.loadSelectedDetail();
		this.options.requestRender();
	}

	private async loadCurrentPullRequest(): Promise<void> {
		const order = ++this.currentPullRequestLoadOrder;
		const [pullRequest] = await this.backend.completions("url").catch(() => []);
		if (this.disposed || pullRequest === undefined || order !== this.currentPullRequestLoadOrder) return;
		this.currentPullRequest = pullRequest;
		this.options.requestRender();
	}

	/**
	 * What to say of a `reviewEngine` setting that names an engine this host does not offer, for as long as the
	 * setting is what chooses the engine.
	 */
	private engineSettingWarning(): string | undefined {
		const word = this.settings?.engine;
		if (word === undefined || !this.source || this.engineWord !== undefined) return undefined;
		if (findReviewEngine(word, this.source.engines) !== undefined) return undefined;
		return `The reviewEngine setting names "${sanitizeTerminalText(word)}", which this host does not offer. Reviews start on the standard engine.`;
	}

	private refreshReviews(): void {
		this.reviews = mergeReviews(this.backend.work(), this.runs);
		this.openReviews = new Set(
			this.reviews.filter((entry) => isOpenReview(reviewState(entry))).map((entry) => entry.id),
		);
	}

	private onWorkChanged(): void {
		if (this.disposed) return;
		const wasOpen = this.openReviews;
		this.refreshReviews();
		// A review that ended (or arrived already terminal from another client) needs its durable run record.
		let needsRuns = [...wasOpen].some((id) => !this.openReviews.has(id));
		for (const entry of this.reviews) {
			if (
				entry.run === undefined &&
				!isOpenReview(reviewState(entry)) &&
				!this.terminalRunsRequested.has(entry.id)
			) {
				this.terminalRunsRequested.add(entry.id);
				needsRuns = true;
			}
		}
		if (needsRuns) void this.loadRuns();
		this.loadSelectedDetail();
		this.syncTimers();
		this.options.requestRender();
	}

	/** Read what the selected review's inspector lacks: its files while it runs, its result once it has one. */
	private loadSelectedDetail(): void {
		const entry = this.reviewAt(this.list.getState().selectedKey);
		if (!entry) return;
		const state = reviewState(entry);
		if (isOpenReview(state)) {
			if (!this.files.has(entry.id) && !this.filesReading.has(entry.id)) void this.readFiles(entry.id);
		} else if ((state === "completed" || state === "incomplete") && !this.resultsSettled.has(entry.id)) {
			const expectedRead = (this.resultReads.get(entry.id) ?? 0) + 1;
			void this.readResult(entry.id).catch((error: unknown) => {
				if (
					this.disposed ||
					this.resultReads.get(entry.id) !== expectedRead ||
					this.findings !== undefined ||
					this.list.getState().selectedKey !== reviewKey(entry.id)
				) {
					return;
				}
				this.notice = { key: reviewKey(entry.id), text: errorText(error), tone: "error" };
				this.options.requestRender();
			});
		}
	}

	private async readFiles(id: string): Promise<void> {
		this.filesReading.add(id);
		const files = await this.backend.files(id).catch(() => undefined);
		this.filesReading.delete(id);
		if (this.disposed || files === undefined) return;
		this.files.set(id, files);
		this.options.requestRender();
	}

	/** Read a run's result and keep it. A read that a newer one of the same run overtook changes nothing. */
	private async readResult(id: string): Promise<ReviewResult | undefined> {
		const read = (this.resultReads.get(id) ?? 0) + 1;
		this.resultReads.set(id, read);
		this.resultsSettled.add(id);
		const result = await this.backend.result(id);
		if (this.disposed || this.resultReads.get(id) !== read) return this.results.get(id);
		this.results.set(id, result);
		if (this.notice?.key === reviewKey(id) && this.notice.tone === "error") this.notice = undefined;
		// Findings that are gone cannot stay selected.
		const selected = this.findings?.runId === id ? this.findings.selected : undefined;
		const listed = new Set((result.findings ?? []).map((finding) => finding.id));
		for (const findingId of selected ?? []) if (!listed.has(findingId)) selected?.delete(findingId);
		this.options.requestRender();
		return result;
	}

	// ============================================================================
	// Timers, notices and operations
	// ============================================================================

	private syncTimers(): void {
		const spinning = !this.disposed && this.pending !== undefined && this.overlay === undefined;
		if (spinning) {
			this.unsubscribeAnimation ??= onAnimationTick(() => {
				if (!this.disposed) this.options.requestRender();
			});
		} else {
			this.unsubscribeAnimation?.();
			this.unsubscribeAnimation = undefined;
		}
		const timing = !this.disposed && !spinning && this.openReviews.size > 0;
		if (timing && !this.clock) {
			this.clock = setInterval(() => {
				if (!this.disposed) this.options.requestRender();
			}, CLOCK_MS);
			this.clock.unref?.();
		} else if (!timing && this.clock) {
			clearInterval(this.clock);
			this.clock = undefined;
		}
	}

	private activeView(): SplitViewController {
		return this.findings?.view ?? this.list;
	}

	private noticeOf(view: SplitViewController): SplitViewNotice | undefined {
		if (this.pending !== undefined) return { pending: this.pending };
		const key = view.getState().selectedKey;
		const notice = this.notice;
		if (notice && (notice.key === undefined || notice.key === key)) return { text: notice.text, tone: notice.tone };
		// A new review is where the engine setting decides.
		const warning = view === this.list && this.targetAt(key) ? this.engineSettingWarning() : undefined;
		return warning === undefined ? undefined : { text: warning, tone: "warning" };
	}

	/** A notice is about what was selected: it goes when the selection moves on. */
	private dropNoticeUnlessAbout(key: string): void {
		if (this.notice && this.notice.key !== key) this.notice = undefined;
	}

	/**
	 * Run one operation on the host, under a notice that it is under way. Resolves its value, or undefined when it
	 * failed, which shows as a notice, or when another operation is still under way.
	 */
	private async operate<T>(label: string, operation: () => Promise<T>): Promise<{ readonly value: T } | undefined> {
		if (this.disposed || this.pending !== undefined || !this.allowAction()) return undefined;
		const key = this.activeView().getState().selectedKey;
		this.pending = label;
		this.notice = undefined;
		this.syncTimers();
		this.options.requestRender();
		try {
			const value = await operation();
			return this.disposed ? undefined : { value };
		} catch (error) {
			if (!this.disposed) this.notice = { key, text: errorText(error), tone: "error" };
			return undefined;
		} finally {
			this.pending = undefined;
			this.syncTimers();
			if (!this.disposed) this.options.requestRender();
		}
	}

	private closeOverlay(): void {
		if (this.disposed) return;
		this.overlay = undefined;
		this.syncChildFocus();
		this.syncTimers();
		this.options.requestRender();
	}

	private openSettings(): void {
		if (this.pending !== undefined || this.overlay !== undefined || !this.allowAction()) return;
		void this.options.onOpenSettings().then(
			() => {
				if (!this.disposed) void this.loadSettings();
			},
			() => {},
		);
	}

	// ============================================================================
	// The review list
	// ============================================================================

	private targets(): ReviewTargetChoice[] {
		return REVIEW_TARGETS.filter((choice) => choice.id !== "current_pr" || this.currentPullRequest !== undefined);
	}

	private targetAt(key: string): ReviewTargetChoice | undefined {
		return this.targets().find((choice) => targetKey(choice.id) === key);
	}

	private selectedTarget(): ReviewTargetChoice | undefined {
		return this.targetAt(this.list.getState().selectedKey);
	}

	private reviewAt(key: string): ReviewEntry | undefined {
		return this.reviews.find((entry) => reviewKey(entry.id) === key);
	}

	private onListSelect(key: string): void {
		this.dropNoticeUnlessAbout(key);
		this.showOutput = false;
		this.reviewPane.resetScroll();
		this.newReviewPane.resetScroll();
		// A result that could not be read is read again for a review that is selected again.
		const entry = this.reviewAt(key);
		if (entry && !this.results.has(entry.id)) this.resultsSettled.delete(entry.id);
		this.loadSelectedDetail();
	}

	/** What a target's row shows at its end: what is chosen for it. */
	private targetBadge(choice: ReviewTargetChoice): string | undefined {
		if (choice.id === "current_pr") return /^#\d+/.exec(this.currentPullRequest?.label ?? "")?.[0];
		const field = choice.parameter?.field;
		if (field === undefined) return undefined;
		const value = this.targetValues[field];
		if (field === "base") return value ?? "auto";
		return field === "number" && value ? `#${value}` : value;
	}

	private listBadge(): { text: string; tone: RowTone } {
		const entry = this.reviewAt(this.list.getState().selectedKey);
		if (entry) return reviewStatusBadge(entry, this.now());
		if (this.engine !== STANDARD_ENGINE_WORD) return { text: sanitizeTerminalText(this.engine.label), tone: "muted" };
		// The built-in review runs on the review model, which is the conversation's unless a setting names one.
		const model = this.settings?.models?.review?.split("/").at(-1);
		return { text: model ? `Standard · ${sanitizeTerminalText(model)}` : "Standard", tone: "muted" };
	}

	private listPane(key: string): SplitPane {
		const choice = this.targetAt(key);
		return choice ? this.paneOfTarget(choice) : this.reviewPane;
	}

	private listActions(state: SplitViewState): SplitViewAction[] {
		const busy = this.pending !== undefined;
		const settings: SplitViewAction = {
			keybinding: "app.review.settings",
			label: "Review settings",
			run: () => this.openSettings(),
		};
		const onRail = state.focus === "rail";
		const wide = state.layout === "wide";
		const choice = this.targetAt(state.selectedKey);
		if (choice) {
			const parameter = choice.parameter;
			// While the form has focus its keys are its own: a letter is text, and confirm submits it.
			const inForm = !onRail && this.newReviewPane.capturesText();
			return [
				// Below the wide layout confirm opens the inspector, where the form starts the review.
				...(!busy && this.source && wide && onRail
					? [{ keybinding: "tui.select.confirm", label: "Start review", run: () => this.submit() } as const]
					: []),
				...(!busy && parameter && !onRail && !inForm
					? [
							{
								keybinding: "tui.select.confirm",
								label: `Change ${parameter.label.toLowerCase()}`,
								run: () => this.openParameterPicker(choice),
							} as const,
						]
					: []),
				...(wide && onRail
					? [
							{
								keybinding: "tui.focus.next",
								label: "Options",
								run: () => this.list.select(state.selectedKey, "detail"),
							} as const,
						]
					: []),
				...(inForm || busy ? [] : [settings]),
			];
		}
		const entry = this.reviewAt(state.selectedKey);
		if (!entry) return busy ? [] : [settings];
		return [
			...(!busy && this.hasFindings(entry) && (wide || !onRail)
				? [
						{
							keybinding: "tui.select.confirm",
							label: "Open findings",
							run: () => void this.openFindings(entry.id),
						} as const,
					]
				: []),
			...(!busy && entry.work?.actions.cancel
				? [
						{
							keybinding: "app.work.cancel",
							label: "Cancel review",
							run: () => this.confirmCancel(entry),
						} as const,
					]
				: []),
			...(!busy && this.canRerun(entry)
				? [{ keybinding: "app.review.rerun", label: "Rerun", run: () => void this.rerun(entry.id) } as const]
				: []),
			...(entry.work
				? [
						{
							keybinding: "app.review.output",
							label: this.showOutput ? "Files" : "Output",
							run: () => {
								this.showOutput = !this.showOutput;
								if (this.showOutput) this.retryOutput = true;
								this.reviewPane.resetScroll();
							},
						} as const,
					]
				: []),
			...(busy ? [] : [settings]),
		];
	}

	// ============================================================================
	// A new review
	// ============================================================================

	private parameterRowsOf(choice: ReviewTargetChoice | undefined): DisplayRow[] {
		if (choice?.id === "current_pr") {
			const label = this.currentPullRequest?.label ?? this.currentPullRequest?.value ?? "";
			return [{ text: sanitizeTerminalText(label), wrap: true }];
		}
		const parameter = choice?.parameter;
		if (!choice || !parameter) return [];
		return [
			{
				...targetParameterRow(parameter, this.targetValues[parameter.field]),
				onPress: () => this.openParameterPicker(choice),
			},
		];
	}

	/** The inspector of a target, with the sections its state has: its parameter, and the form once it is read. */
	private paneOfTarget(choice: ReviewTargetChoice): FramePane {
		this.syncOptions(choice);
		const shape = `${choice.id}:${this.source !== undefined}`;
		if (shape === this.newReviewShape) return this.newReviewPane;
		this.newReviewShape = shape;
		const heading = (text: string): FramePaneSection => ({
			component: new StaticRows([{ text, tone: "accent" }]),
		});
		this.newReviewPane.setSections([
			{ component: new StaticRows(targetHeaderRows(choice)) },
			...(choice.parameter || choice.id === "current_pr"
				? [
						heading("TARGET"),
						{
							component: this.parameterRows,
							focusable: Boolean(choice.parameter),
							focusRow: () => this.parameterRows.getFocusRow(),
						},
						{ component: new StaticRows([{ text: "" }]) },
					]
				: []),
			heading("OPTIONS"),
			this.source
				? { component: this.form, takesText: true, focusRow: () => this.form.getFocusedRow() }
				: {
						component: new StaticRows(() => [
							this.sourceError === undefined
								? { text: "Reading the review options…", tone: "muted" }
								: { text: this.sourceError, tone: "error", wrap: true },
						]),
					},
			{ component: this.newReviewNodes },
		]);
		return this.newReviewPane;
	}

	/**
	 * Keep the form's fields those of the selected target and engine. The form is where the engine changes, so its
	 * choice is read from it; a target the chosen engine cannot review runs on the standard one.
	 */
	private syncOptions(choice: ReviewTargetChoice): void {
		const source = this.source;
		if (!source) return;
		const picked = this.form.getValues()[REVIEW_ENGINE_FIELD];
		if (typeof picked === "string" && picked !== reviewEngineKey(this.engine)) this.engineWord = picked;
		const engine = resolveReviewEngine(source.engines, choice.target, this.engineWord ?? this.settings?.engine);
		const key = reviewEngineKey(engine);
		const shape = `${choice.target}:${key}`;
		if (shape === this.formShape) return;
		this.formShape = shape;
		this.engine = engine;
		this.form.setProps({
			fields: reviewOptionFields({
				source,
				target: choice.target,
				engine,
				remembered: this.backend.lastOptions(key),
			}),
			...FORM_ACTIONS,
		});
	}

	/** The review the selected target and the form describe. */
	private plan(values: FormValues = this.form.getValues()): ReviewStartPlan | undefined {
		const choice = this.selectedTarget();
		if (!choice || !this.source) return undefined;
		const url = this.currentPullRequest?.value;
		return reviewStartPlan({
			source: this.source,
			engine: this.engine,
			target: reviewTargetInput(choice, {
				...this.targetValues,
				...(url === undefined ? {} : { currentPullRequestUrl: url }),
			}),
			values,
		});
	}

	/** Start the review from the rail: as the form's own submit does, after showing what the form refuses. */
	private submit(): void {
		if (this.pending !== undefined || !this.allowAction()) return;
		const choice = this.selectedTarget();
		if (!choice || !this.source || this.missingParameter(choice)) return;
		if (this.form.submit()) return;
		this.list.focusDetail(targetKey(choice.id));
		this.newReviewPane.focusSection(this.form);
	}

	/** Ask for a target's parameter when a review of it cannot start without one. */
	private missingParameter(choice: ReviewTargetChoice): boolean {
		const parameter = choice.parameter;
		if (!parameter?.required || this.targetValues[parameter.field]) return false;
		this.openParameterPicker(choice);
		return true;
	}

	private async startReview(values: FormValues): Promise<void> {
		if (this.pending !== undefined || !this.allowAction()) return;
		const choice = this.selectedTarget();
		const plan = this.plan(values);
		if (!choice || !plan || this.missingParameter(choice)) return;
		const engineKey = reviewEngineKey(this.engine);
		const started = await this.operate("Starting the review…", () => {
			// The next form opens with these options, whether or not the host takes this review.
			this.backend.rememberOptions(engineKey, plan.remembered);
			return this.backend.start(plan.start);
		});
		if (!started) return;
		// The focus and the scope were of that review: the next form opens with the options just remembered.
		this.form.setProps({ fields: [], ...FORM_ACTIONS });
		this.formShape = "";
		this.options.showStatus(`Equivalent command: /review ${sanitizeTerminalText(plan.command)}`);
		const key = reviewKey(started.value.workId);
		const warning = omittedReviewToolsWarning(started.value.omittedTools);
		if (warning !== undefined) this.notice = { key, text: warning, tone: "warning" };
		this.findings = undefined;
		this.refreshReviews();
		this.list.select(key, "rail");
		this.syncChildFocus();
		this.syncTimers();
		this.options.requestRender();
	}

	/**
	 * Choose a target's parameter. A base or a commit is picked from the host's list, which the typed text narrows
	 * by asking the host again, since the host lists only so many; text that matches nothing is taken as typed. A
	 * parameter a review can start without lists the choice of none first, which is how a chosen one is given up. A
	 * pull request's number is typed.
	 */
	private openParameterPicker(choice: ReviewTargetChoice): void {
		if (this.pending !== undefined || !this.allowAction()) return;
		const parameter = choice.parameter;
		if (!parameter) return;
		const field = parameter.field;
		const texts = PARAMETER_PICKERS[field];
		const listed = field !== "number";
		const requestRender = (): void => this.options.requestRender();
		const input = new Input();
		if (!listed && this.targetValues[field]) input.setValue(sanitizeTerminalText(this.targetValues[field]!));
		const unsetItem: SelectItem | undefined =
			listed && !parameter.required ? { value: "", label: parameter.unset, description: texts.unset } : undefined;
		let reading = listed;
		let offeredCount = 0;
		let items: SelectItem[] = [];
		let selectList: SelectList | undefined;

		const choose = (value: string): void => {
			const chosen = field === "number" ? value.trim().replace(/^#/, "") : value.trim();
			if (chosen === "") delete this.targetValues[field];
			else this.targetValues[field] = chosen;
			this.closeOverlay();
		};
		const picker = new PickerModalController({
			itemCount: 0,
			title: `Review › ${texts.title}`,
			rightLabel: () => {
				if (listed) return reading ? "" : String(offeredCount);
				return this.targetValues[field] ? `Current: #${sanitizeTerminalText(this.targetValues[field]!)}` : "";
			},
			cancelLabel: "Back",
			confirmLabel: "Select",
			allowAction: () => this.allowAction(),
			allowCancel: () => this.allowCancel(),
			onConfirm: () => {
				const selected = items.length > 0 ? selectList?.getSelectedItem() : undefined;
				if (selected) choose(selected.value);
				else if (!reading) choose(input.getValue());
			},
			introRows: [{ text: texts.intro, tone: "muted", wrap: true }],
			captionRows: [],
			inputRow: {
				input,
				placeholder: texts.placeholder,
				onChange: (text) => void read(text),
				get emptyText() {
					return reading ? texts.reading : input.getValue().trim() === "" ? "" : texts.none;
				},
			},
			onCancel: () => this.closeOverlay(),
			requestRender,
		});
		const read = async (prefix: string): Promise<void> => {
			if (!listed) return;
			const id = ++this.pickerReads;
			reading = true;
			items = [];
			selectList = undefined;
			picker.setList({ itemCount: 0 });
			requestRender();
			const offered = await this.backend.completions(field, prefix.trim()).catch(() => []);
			// The picker closed, or the text changed again, while the host answered.
			if (this.disposed || this.overlay !== picker || id !== this.pickerReads) return;
			reading = false;
			offeredCount = offered.length;
			const offeredItems: SelectItem[] = offered.map((option) => ({
				value: option.value,
				label: sanitizeTerminalText(option.value),
				...(option.label === undefined && option.description === undefined
					? {}
					: {
							description: sanitizeTerminalText(
								[option.label, option.description].filter((part) => part !== undefined).join(" · "),
							),
						}),
			}));
			items = unsetItem && prefix.trim() === "" ? [unsetItem, ...offeredItems] : offeredItems;
			selectList = new SelectList(items, Math.max(1, Math.min(items.length, 10)), getSelectListTheme(), {
				requestRender,
			});
			selectList.onSelect = (item) => choose(item.value);
			selectList.onCancel = () => this.closeOverlay();
			const current = items.findIndex((item) => item.value === (this.targetValues[field] ?? ""));
			if (current !== -1) selectList.setSelectedIndex(current);
			picker.setList({ selectList, items, itemCount: items.length });
			requestRender();
		};
		this.overlay = picker;
		this.syncChildFocus();
		this.syncTimers();
		void read("");
	}

	// ============================================================================
	// One review
	// ============================================================================

	private reviewNodesAt(width: number): readonly UiNode[] {
		const entry = this.reviewAt(this.list.getState().selectedKey);
		if (!entry) return [];
		const files = this.files.get(entry.id);
		const result = this.results.get(entry.id);
		const retryFailed = this.showOutput && this.retryOutput;
		if (retryFailed) this.retryOutput = false;
		return reviewDetailNodes({
			entry,
			now: this.now(),
			width,
			...(files === undefined ? {} : { files }),
			...(result === undefined ? {} : { result }),
			...(this.showOutput && entry.work
				? { output: { tail: this.backend.outputTail(entry.id, retryFailed ? { retryFailed: true } : undefined) } }
				: {}),
		});
	}

	/** A review that ended with a result has findings to open, even when it found none: its coverage and usage. */
	private hasFindings(entry: ReviewEntry): boolean {
		const state = reviewState(entry);
		return state === "completed" || state === "incomplete";
	}

	/** The host reviews a target again only for a run of the built-in engine. */
	private canRerun(entry: ReviewEntry): boolean {
		return !isOpenReview(reviewState(entry)) && entry.run?.engine === STANDARD_ENGINE_WORD;
	}

	private confirmCancel(entry: ReviewEntry): void {
		if (this.pending !== undefined || !this.allowAction()) return;
		const elapsed = reviewElapsedMs(entry, this.now());
		const estimate = liveReviewEstimate(entry);
		const spent = [
			...(elapsed === undefined ? [] : [`has run for ${formatDuration(elapsed, { wholeSeconds: true })}`]),
			...(estimate === undefined ? [] : [`has used ${estimate}`]),
		];
		this.overlay = new ConfirmDialogController(
			{
				title: "Cancel review",
				tone: "warning",
				bodyRows: [
					{ text: "CANCEL REVIEW", tone: "warning" },
					{ text: reviewLabel(entry), wrap: true },
					...(spent.length === 0
						? []
						: [{ text: `It ${spent.join(" and ")}.`, tone: "muted", wrap: true } satisfies DisplayRow]),
					{ text: "" },
					{ text: "A cancelled review keeps no findings.", tone: "warning", wrap: true },
				],
				actions: [
					{ id: "cancel", label: "Keep reviewing" },
					{ id: "confirm", label: "Cancel review", token: "error" },
				],
				cancelLabel: "Keep reviewing",
				capitalizeKeys: true,
				allowAction: () => this.allowAction() && this.pending === undefined,
				allowCancel: () => this.allowCancel(),
				onConfirm: () => {
					this.closeOverlay();
					void this.operate("Cancelling the review…", () => this.backend.cancel(entry.id));
				},
			},
			() => this.closeOverlay(),
			() => this.options.requestRender(),
		);
		this.syncChildFocus();
		this.syncTimers();
	}

	private async rerun(runId: string): Promise<void> {
		if (this.pending !== undefined || !this.allowAction()) return;
		const key = this.activeView().getState().selectedKey;
		const started = await this.operate("Starting the review again…", () => this.backend.rerun(runId, "incremental"));
		if (!started) return;
		if (started.value === undefined) {
			this.notice = { key, text: "The review was not started again.", tone: "warning" };
			this.options.requestRender();
			return;
		}
		this.findings = undefined;
		this.refreshReviews();
		this.list.select(reviewKey(started.value), "rail");
		this.syncChildFocus();
		this.syncTimers();
		this.options.requestRender();
	}

	// ============================================================================
	// Findings
	// ============================================================================

	private async openFindings(id: string): Promise<void> {
		if (this.pending !== undefined || !this.allowAction()) return;
		if (!this.results.has(id)) await this.operate("Reading the findings…", () => this.readResult(id));
		// The result could not be read, or the selection moved on while it was.
		if (this.disposed || this.findings || this.overlay || !this.results.has(id)) return;
		if (this.list.getState().selectedKey !== reviewKey(id)) return;
		const selected = new Set<string>();
		const requestRender = (): void => this.options.requestRender();
		const view: SplitViewController = new SplitViewController({
			requestRender,
			railWidth: FINDINGS_RAIL_WIDTH,
			// Alone, a finding's row is read for its title, which takes the row's whole width.
			narrowBadgeSpan: Number.POSITIVE_INFINITY,
			model: {
				title: () => {
					const entry = this.reviewAt(reviewKey(id));
					return entry ? `Review · ${reviewLabel(entry)}` : "Review";
				},
				badge: () => findingCountsBadge(this.results.get(id)?.findings ?? []),
				railRows: () => {
					const result = this.results.get(id);
					return result ? findingRailRows(result, selected) : [];
				},
				detailPane: () => this.findingPane,
				detailTitle: (key) =>
					key === COVERAGE_KEY ? "Coverage" : key === USAGE_KEY ? "Usage" : (this.findingAt(id, key)?.id ?? ""),
				actions: (state) => this.findingActions({ runId: id, view, selected }, state),
				notice: () => this.noticeOf(view),
				onSelect: (key) => {
					this.dropNoticeUnlessAbout(key);
					this.findingPane.resetScroll();
				},
				allowAction: () => this.allowAction(),
				allowCancel: () => this.allowCancel(),
				onClose: () => {
					this.findings = undefined;
					this.notice = undefined;
					this.syncChildFocus();
					requestRender();
				},
				closeLabel: "Back",
			},
		});
		this.notice = undefined;
		this.findingPane.resetScroll();
		this.findings = { runId: id, view, selected };
		this.syncChildFocus();
		requestRender();
	}

	private findingAt(runId: string, key: string): ReviewFinding | undefined {
		return this.results.get(runId)?.findings?.find((finding) => findingKey(finding.id) === key);
	}

	private findingNodesAt(width: number): readonly UiNode[] {
		const open = this.findings;
		const result = open ? this.results.get(open.runId) : undefined;
		if (!open || !result) return [];
		const key = open.view.getState().selectedKey;
		if (key === COVERAGE_KEY) return coverageDetailNodes(result, width);
		if (key === USAGE_KEY) return usageDetailNodes(result);
		const finding = this.findingAt(open.runId, key);
		return finding ? findingDetailNodes(finding, width) : [];
	}

	private findingActions(open: FindingsView, state: SplitViewState): SplitViewAction[] {
		const busy = this.pending !== undefined;
		const finding = this.findingAt(open.runId, state.selectedKey);
		const entry = this.reviewAt(reviewKey(open.runId));
		const chosen = open.selected.size;
		return [
			// Below the wide layout confirm on the rail opens the finding first.
			...(!busy && (finding || chosen > 0) && (state.layout === "wide" || state.focus === "detail")
				? [
						{
							keybinding: "tui.select.confirm",
							label: chosen > 0 ? `Fix selected (${chosen})` : "Fix this finding",
							run: () => this.fix(open, finding),
						} as const,
					]
				: []),
			...(finding
				? [
						{
							keybinding: "tui.select.toggle",
							label: open.selected.has(finding.id) ? "Unselect" : "Select",
							run: () => {
								if (!open.selected.delete(finding.id)) open.selected.add(finding.id);
							},
						} as const,
						...(!busy
							? [
									finding.status === "dismissed"
										? ({
												keybinding: "app.review.dismiss",
												label: "Restore",
												run: () => void this.record(open.runId, finding, { status: "accepted" }),
											} as const)
										: ({
												keybinding: "app.review.dismiss",
												label: "Dismiss",
												run: () => this.openDismissPicker(open.runId, finding),
											} as const),
								]
							: []),
					]
				: []),
			...(!busy && entry && this.canRerun(entry)
				? [{ keybinding: "app.review.rerun", label: "Rerun", run: () => void this.rerun(open.runId) } as const]
				: []),
		];
	}

	/** Open the conversation that fixes the selected findings, or the one shown when none is selected. */
	private fix(open: FindingsView, shown: ReviewFinding | undefined): void {
		if (this.pending !== undefined || !this.allowAction()) return;
		const listed = (this.results.get(open.runId)?.findings ?? []).map((finding) => finding.id);
		const selected = listed.filter((id) => open.selected.has(id));
		const ids = selected.length > 0 ? selected : shown ? [shown.id] : [];
		if (ids.length === 0) return;
		if (ids.length > MAX_FIX_FINDINGS) {
			this.notice = {
				text: `One conversation fixes at most ${MAX_FIX_FINDINGS} findings: ${ids.length} are selected.`,
				tone: "error",
			};
			return;
		}
		this.options.onOpenFindings(open.runId, ids);
	}

	private openDismissPicker(runId: string, finding: ReviewFinding): void {
		if (this.pending !== undefined || !this.allowAction()) return;
		const items: SelectItem[] = DISMISS_REASONS.map((reason) => ({ ...reason }));
		const selectList = new SelectList(items, items.length, getSelectListTheme(), {
			requestRender: () => this.options.requestRender(),
		});
		const choose = (value: string): void => {
			if (!this.allowAction()) return;
			const reason = DISMISS_REASONS.find((candidate) => candidate.value === value)?.value;
			this.closeOverlay();
			if (reason !== undefined) void this.record(runId, finding, { status: "dismissed", reason });
		};
		selectList.onSelect = (item) => choose(item.value);
		selectList.onCancel = () => this.closeOverlay();
		this.overlay = new PickerModalController({
			selectList,
			items,
			itemCount: items.length,
			title: "Review › Dismiss finding",
			rightLabel: `P${finding.priority}`,
			cancelLabel: "Back",
			confirmLabel: "Dismiss",
			allowAction: () => this.allowAction() && this.pending === undefined,
			allowCancel: () => this.allowCancel(),
			onConfirm: () => {
				const item = selectList.getSelectedItem();
				if (item) choose(item.value);
			},
			introRows: [
				{ text: sanitizeTerminalText(finding.title), wrap: true },
				{ text: "Why does it need no fix?", tone: "muted" },
			],
			captionRows: [],
			onCancel: () => this.closeOverlay(),
			requestRender: () => this.options.requestRender(),
		});
		this.syncChildFocus();
		this.syncTimers();
	}

	/** Record what the user decided about a finding, then read the findings again as the host now has them. */
	private async record(runId: string, finding: ReviewFinding, outcome: ReviewFindingOutcome): Promise<void> {
		await this.operate(
			outcome.status === "dismissed" ? "Dismissing the finding…" : "Restoring the finding…",
			async () => {
				await this.backend.recordOutcome(runId, finding.id, outcome);
				await this.readResult(runId);
			},
		);
	}
}
