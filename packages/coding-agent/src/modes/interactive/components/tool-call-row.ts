/**
 * A tool call in the TUI transcript (RFC §8.3, Q9): the generic tool card
 * around the call's presentation, which the host presents and the TUI only
 * draws. The card shows the call's state, how long it ran as the host timed it
 * (a running call's time since the host started it, ticking every second), its
 * result's images once it is done, and the work the call started, read at
 * every render. The row keeps no clock of its own: without the host's times it
 * shows no duration.
 *
 * Most `run_code` scripts end within a second, too soon to read what they do
 * meanwhile. So for its first second a running script's card shows only its
 * title and script, and a script that ends by then goes straight to its result.
 */

import type { ImageContent, TextContent } from "@hansjm10/volt-ai";
import type { ToolPresentation, TranscriptItem, UiNode } from "@hansjm10/volt-protocol";
import {
	type Component,
	concatRenderFrames,
	createRenderFrame,
	onAnimationTick,
	type RenderFrame,
	type TUI,
	type ViewReconciler,
} from "@hansjm10/volt-tui";
import type { UiIntentSink } from "../ui-node/intents.ts";
import { createUiNodeView } from "../ui-node/registry.ts";
import { ToolCard, type ToolCardImage, type ToolCardState, type ToolCardWork } from "../ui-node/tool-card.ts";
import { runningOrbitAnimates } from "./art/running-orbit.ts";
import { compactToolSummary } from "./compact-tool-summary.ts";

export interface ToolCallRowOptions {
	readonly showImages?: boolean;
	readonly imageWidthCells?: number;
	/** The work the call started, read at every render. */
	readonly work?: () => readonly ToolCardWork[];
	/** Where the presentation's actions send their intents. */
	readonly intents?: UiIntentSink;
	/** The row's rendered content changed: its state, time, images, work, expansion, or card. */
	readonly onChange?: () => void;
	/** Toggle this card's expanded state when the expand hint is clicked. */
	readonly onToggleExpand?: () => void;
}

/** How the call is now. */
export interface ToolCallRowUpdate {
	/** The call's presentation; without one the card shows the tool's name. */
	readonly presentation?: ToolPresentation;
	readonly state: ToolCardState;
	/** The call is done and its result is an error. */
	readonly isError?: boolean;
	/** The result's content: its images show under the card once the call is done. */
	readonly content?: readonly (TextContent | ImageContent)[];
	readonly finalImages?: TranscriptItem["finalImages"];
	/** When the host started the call, in Unix epoch milliseconds: a running call's time counts from it. */
	readonly startedAt?: number;
	/** When the host ended the call, in Unix epoch milliseconds. */
	readonly endedAt?: number;
	/** How long the call ran as the host timed it, in milliseconds; preferred over `startedAt` and `endedAt`. */
	readonly durationMs?: number;
}

const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** How long after a script started its card says that it runs, for how long, and what it calls. */
const RUN_CODE_REVEAL_MS = 1000;
/** Work states that never change again. */
const ENDED_WORK_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "interrupted"]);

function toolCardImage(block: TextContent | ImageContent | undefined): ToolCardImage | undefined {
	if (block?.type !== "image" || !IMAGE_MIME_TYPES.has(block.mimeType)) return undefined;
	return { data: block.data, mimeType: block.mimeType as ToolCardImage["mimeType"] };
}

/** A running script's presentation without what it does now: its title and script stay. */
function withoutRunDetails(presentation: ToolPresentation): ToolPresentation {
	const { activity: _activity, showsDuration: _showsDuration, summary: _summary, body, ...kept } = presentation;
	const script = body?.filter((node) => node.type !== "progress" && node.type !== "terminal") ?? [];
	return script.length === 0 ? kept : { ...kept, body: script };
}

export class ToolCallRow implements Component {
	readonly toolName: string;
	private readonly ui: TUI;
	private readonly options: ToolCallRowOptions;
	private current: ToolCallRowUpdate = { state: "pending" };
	private expanded = false;
	private leadingGap = false;
	private expandHint = true;
	private showImages: boolean;
	private imageWidthCells: number;
	private card: ToolCard;
	private gallery: ViewReconciler<UiNode> | undefined;
	private ticker: ReturnType<typeof setInterval> | undefined;
	/** Set while a script that just started shows no run details; it ends that. */
	private revealTimer: ReturnType<typeof setTimeout> | undefined;
	/** Ends the redraws of the running call's mark as it orbits. */
	private endOrbit: (() => void) | undefined;
	private disposed = false;

	constructor(toolName: string, ui: TUI, options: ToolCallRowOptions = {}) {
		this.toolName = toolName;
		this.ui = ui;
		this.options = options;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.card = this.createCard();
	}

	/** The state the row shows. */
	get state(): ToolCardState {
		return this.current.state;
	}

	/** The presentation the row shows; none while the host has not presented the call. */
	get presentation(): ToolPresentation | undefined {
		return this.current.presentation;
	}

	/**
	 * Whether the row no longer changes on its own: the call is done and its work ended with its last output shown.
	 * It judges the work the card draws, not the work as it is now: what changed since is not in the card yet.
	 */
	get settled(): boolean {
		if (this.disposed) return true;
		if (this.current.state !== "done") return false;
		return this.card.work.every((work) => ENDED_WORK_STATUSES.has(work.status) && work.reading !== true);
	}

	/** Includes short results folded locally even when the host supplied no separate body. */
	get expandable(): boolean {
		return this.card.expandable;
	}

	/** Whether this row is currently expanded. */
	get isExpanded(): boolean {
		return this.expanded;
	}

	/** The same captioned images draw beneath the card or stand for it in a folded turn. */
	get finalGallery(): Component | undefined {
		return this.gallery;
	}

	update(update: ToolCallRowUpdate): void {
		if (this.disposed) return;
		const starts = update.state === "running" && this.current.state !== "running";
		this.current = update;
		this.updateGallery();
		if (update.state !== "running") this.stopRevealTimer();
		else if (starts) this.startRevealTimer(update.startedAt);
		// A running call's time ticks from when the host started it.
		if (update.state !== "running" || update.startedAt === undefined) {
			this.stopTicker();
		} else if (this.ticker === undefined) {
			this.ticker = setInterval(() => {
				this.sync();
				this.ui.requestRender();
			}, 1000);
			this.ticker.unref?.();
		}
		if (update.state !== "running" || !runningOrbitAnimates()) {
			this.stopOrbit();
		} else {
			this.endOrbit ??= onAnimationTick(() => {
				this.options.onChange?.();
				this.ui.requestRender();
			});
		}
		this.sync();
	}

	setActivityGap(gap: boolean): void {
		if (this.leadingGap === gap) return;
		this.leadingGap = gap;
		this.sync();
	}

	setExpanded(expanded: boolean): void {
		this.expanded = expanded;
		this.sync();
	}

	/** Whether the collapsed row says how to expand it. */
	setExpandHint(show: boolean): void {
		if (this.expandHint === show) return;
		this.expandHint = show;
		this.sync();
	}

	setShowImages(show: boolean): void {
		if (this.showImages === show) return;
		this.showImages = show;
		this.replaceCard();
	}

	setImageWidthCells(width: number): void {
		const cells = Math.max(1, Math.floor(width));
		if (this.imageWidthCells === cells) return;
		this.imageWidthCells = cells;
		this.replaceCard();
	}

	/** Re-read the call's work: it changed. */
	invalidate(): void {
		this.card.invalidate();
		this.gallery?.invalidate();
		this.sync();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.stopTicker();
		this.stopRevealTimer();
		this.stopOrbit();
		this.card.dispose();
		this.gallery?.dispose();
	}

	render(width: number): RenderFrame {
		if (this.disposed) return createRenderFrame([]);
		const card = this.card.render(width);
		return this.gallery ? concatRenderFrames([card, this.gallery.render(width)]) : card;
	}

	private stopTicker(): void {
		if (this.ticker !== undefined) clearInterval(this.ticker);
		this.ticker = undefined;
	}

	/** Hold a script's run details back for what is left of its first second, by the host's clock. */
	private startRevealTimer(startedAt: number | undefined): void {
		if (this.toolName !== "run_code" || startedAt === undefined) return;
		const leftMs = Math.min(RUN_CODE_REVEAL_MS, startedAt + RUN_CODE_REVEAL_MS - Date.now());
		if (leftMs <= 0) return;
		this.revealTimer = setTimeout(() => {
			this.revealTimer = undefined;
			this.sync();
			this.ui.requestRender();
		}, leftMs);
		this.revealTimer.unref?.();
	}

	private stopRevealTimer(): void {
		if (this.revealTimer !== undefined) clearTimeout(this.revealTimer);
		this.revealTimer = undefined;
	}

	private stopOrbit(): void {
		this.endOrbit?.();
		this.endOrbit = undefined;
	}

	private createCard(): ToolCard {
		return new ToolCard(this.props(), {
			showImages: this.showImages,
			imageWidthCells: this.imageWidthCells,
			...(this.options.intents === undefined ? {} : { intents: this.options.intents }),
		});
	}

	private replaceCard(): void {
		if (this.disposed) return;
		this.card.dispose();
		this.updateGallery();
		this.card = this.createCard();
		this.options.onChange?.();
	}

	private sync(): void {
		if (this.disposed) return;
		this.card.setProps(this.props());
		this.options.onChange?.();
	}

	private props() {
		const { state, isError } = this.current;
		let presentation = this.current.presentation ?? { title: this.toolName };
		// Omit the byte-limit notice and its log path from both views, not from the host presentation.
		if (this.toolName === "bash" && state === "done" && presentation.body) {
			const body = presentation.body.filter((node) => node.type !== "text" || node.key !== "bash:byte-limit");
			presentation = { ...presentation, body };
		}
		const elapsedMs = this.elapsedMs();
		const work = this.options.work?.() ?? [];
		return {
			presentation: this.revealTimer === undefined ? presentation : withoutRunDetails(presentation),
			compact: work.length ? undefined : compactToolSummary(this.toolName, presentation, state, isError),
			state,
			isError: state === "done" && isError === true,
			expanded: this.expanded,
			leadingGap: this.leadingGap,
			expandHint: this.expandHint,
			shellTitle: this.toolName === "bash",
			...(elapsedMs === undefined ? {} : { elapsedMs }),
			images: this.showImages && !this.gallery ? this.images() : [],
			...(work.length === 0 ? {} : { work }),
			...(this.options.onToggleExpand === undefined ? {} : { onToggleExpand: this.options.onToggleExpand }),
		};
	}

	/** How long the call ran as the host timed it, or runs so far; none without the host's times. */
	private elapsedMs(): number | undefined {
		const { state, startedAt, endedAt, durationMs } = this.current;
		if (durationMs !== undefined) return Math.max(0, durationMs);
		if (startedAt === undefined) return undefined;
		if (endedAt !== undefined) return Math.max(0, endedAt - startedAt);
		return state === "running" ? Math.max(0, Date.now() - startedAt) : undefined;
	}

	private updateGallery(): void {
		this.gallery?.dispose();
		this.gallery = undefined;
		const { finalImages } = this.current;
		if (!finalImages) return;
		const nodes: UiNode[] = [];
		for (const [index, { caption }] of finalImages.entries()) {
			if (caption) nodes.push({ type: "text", key: `caption:${index}`, text: caption });
			// Gallery slots are content parts 1..N. An unsupported format must not shift later captions.
			const image = toolCardImage(this.current.content?.[index + 1]);
			nodes.push(
				image?.data
					? { type: "image", key: `image:${index}`, ...image }
					: { type: "text", key: `missing:${index}`, text: `[Image ${index + 1} unavailable]`, token: "muted" },
			);
		}
		this.gallery = createUiNodeView({ showImages: this.showImages, imageWidthCells: this.imageWidthCells });
		this.gallery.update(nodes);
	}

	/** The result's images, passed directly to the TUI image pipeline. */
	private images(): ToolCardImage[] {
		if (this.current.state !== "done") return [];
		const images = (this.current.content ?? []).flatMap((block) => toolCardImage(block) ?? []);
		// Only presentVideoRead supplies a timestamp list in place of a multi-frame gallery.
		const frameList =
			this.toolName === "video_read" &&
			this.presentation?.body?.some((node) => node.key === "video_read:timestamps");
		return frameList && images.length > 1 ? [] : images;
	}
}
