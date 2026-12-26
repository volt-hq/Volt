/**
 * A tool call in the TUI transcript (RFC §8.3, Q9): the generic tool card
 * around the call's presentation, which the host presents and the TUI only
 * draws. The card shows the call's state, how long it ran as the host timed it
 * (a running call's time since the host started it, ticking every second), its
 * result's images once it is done, and the work the call started, read at
 * every render. The row keeps no clock of its own: without the host's times it
 * shows no duration.
 */

import type { ImageContent, TextContent } from "@hansjm10/volt-ai";
import type { ToolPresentation } from "@hansjm10/volt-protocol";
import {
	type Component,
	createRenderFrame,
	getCapabilities,
	onAnimationTick,
	type RenderFrame,
	type TUI,
} from "@hansjm10/volt-tui";
import type { ImageWidthSetting } from "../../../core/settings-manager.ts";
import { convertToPng } from "../../../utils/image-convert.ts";
import type { UiIntentSink } from "../ui-node/intents.ts";
import { ToolCard, type ToolCardImage, type ToolCardState, type ToolCardWork } from "../ui-node/tool-card.ts";
import { runningOrbitAnimates } from "./art/running-orbit.ts";

export interface ToolCallRowOptions {
	readonly showImages?: boolean;
	readonly imageWidthCells?: ImageWidthSetting;
	readonly trueColorFallback?: boolean;
	/** The work the call started, read at every render. */
	readonly work?: () => readonly ToolCardWork[];
	/** Where the presentation's actions send their intents. */
	readonly intents?: UiIntentSink;
	/** The row's rendered content changed: its state, time, images, work, expansion, or card. */
	readonly onChange?: () => void;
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
	/** When the host started the call, in Unix epoch milliseconds: a running call's time counts from it. */
	readonly startedAt?: number;
	/** When the host ended the call, in Unix epoch milliseconds. */
	readonly endedAt?: number;
	/** How long the call ran as the host timed it, in milliseconds; preferred over `startedAt` and `endedAt`. */
	readonly durationMs?: number;
}

const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
/** Work states that never change again. */
const ENDED_WORK_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "interrupted"]);

export class ToolCallRow implements Component {
	readonly toolName: string;
	private readonly ui: TUI;
	private readonly options: ToolCallRowOptions;
	private current: ToolCallRowUpdate = { state: "pending" };
	private expanded = false;
	private expandHint = true;
	private showImages: boolean;
	private imageWidthCells: ImageWidthSetting;
	private trueColorFallback: boolean;
	private card: ToolCard;
	/**
	 * What terminals that place PNG only show of the result's other images, by source data: the PNG version, or the
	 * image itself, which the card then describes in a line, when it does not convert, as WebP does not.
	 */
	private readonly converted = new Map<string, ToolCardImage>();
	private ticker: ReturnType<typeof setInterval> | undefined;
	/** Ends the redraws of the running call's mark as it orbits. */
	private endOrbit: (() => void) | undefined;
	/** Image conversions still running: the row shows their images once they finish. */
	private conversions = 0;
	private disposed = false;

	constructor(toolName: string, ui: TUI, options: ToolCallRowOptions = {}) {
		this.toolName = toolName;
		this.ui = ui;
		this.options = options;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? 60;
		this.trueColorFallback = options.trueColorFallback ?? false;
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
	 * Whether the row no longer changes on its own: the call is done, its images converted, and its work ended with
	 * its last output shown. It judges the work the card draws, not the work as it is now: what changed since is not
	 * in the card yet.
	 */
	get settled(): boolean {
		if (this.disposed) return true;
		if (this.current.state !== "done" || this.conversions > 0) return false;
		return this.card.work.every((work) => ENDED_WORK_STATUSES.has(work.status) && work.reading !== true);
	}

	/** Expanding shows more of the call: its presentation has a body. */
	get expandable(): boolean {
		const presentation = this.current.presentation;
		return presentation?.hidden !== true && (presentation?.body?.length ?? 0) > 0;
	}

	update(update: ToolCallRowUpdate): void {
		if (this.disposed) return;
		this.current = update;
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
		if (update.state === "done") this.convertImages();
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

	setImageWidthCells(width: ImageWidthSetting): void {
		const cells: ImageWidthSetting = width === "auto" ? "auto" : Math.max(1, Math.floor(width));
		if (this.imageWidthCells === cells) return;
		this.imageWidthCells = cells;
		this.replaceCard();
	}

	setTrueColorFallback(enabled: boolean): void {
		if (this.trueColorFallback === enabled) return;
		this.trueColorFallback = enabled;
		if (enabled && this.current.state === "done") this.convertImages();
		this.replaceCard();
	}

	/** Re-read the call's work: it changed. */
	invalidate(): void {
		this.card.invalidate();
		this.sync();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.stopTicker();
		this.stopOrbit();
		this.card.dispose();
		this.converted.clear();
	}

	render(width: number): RenderFrame {
		if (this.disposed) return createRenderFrame([]);
		return this.card.render(width);
	}

	private stopTicker(): void {
		if (this.ticker !== undefined) clearInterval(this.ticker);
		this.ticker = undefined;
	}

	private stopOrbit(): void {
		this.endOrbit?.();
		this.endOrbit = undefined;
	}

	private createCard(): ToolCard {
		return new ToolCard(this.props(), {
			showImages: this.showImages,
			imageWidthCells: this.imageWidthCells,
			trueColorFallback: this.trueColorFallback,
			...(this.options.intents === undefined ? {} : { intents: this.options.intents }),
		});
	}

	private replaceCard(): void {
		if (this.disposed) return;
		this.card.dispose();
		this.card = this.createCard();
		this.options.onChange?.();
	}

	private sync(): void {
		if (this.disposed) return;
		this.card.setProps(this.props());
		this.options.onChange?.();
	}

	private props() {
		const { presentation, state, isError } = this.current;
		const elapsedMs = this.elapsedMs();
		const work = this.options.work?.() ?? [];
		return {
			presentation: presentation ?? { title: this.toolName },
			state,
			isError: state === "done" && isError === true,
			expanded: this.expanded,
			expandHint: this.expandHint,
			shellTitle: this.toolName === "bash",
			...(elapsedMs === undefined ? {} : { elapsedMs }),
			images: this.showImages ? this.images() : [],
			...(work.length === 0 ? {} : { work }),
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

	private needsPngConversion(): boolean {
		const caps = getCapabilities();
		return (
			caps.images === "kitty" ||
			caps.images === "sixel" ||
			(caps.images === null && this.trueColorFallback && caps.trueColor)
		);
	}

	/** The result's images: where the terminal places PNG only, the other formats once their conversion ended. */
	private images(): ToolCardImage[] {
		if (this.current.state !== "done") return [];
		const pngOnly = this.needsPngConversion();
		return (this.current.content ?? []).flatMap((block): ToolCardImage[] => {
			if (block.type !== "image" || !IMAGE_MIME_TYPES.has(block.mimeType)) return [];
			if (!pngOnly || block.mimeType === "image/png") {
				return [{ data: block.data, mimeType: block.mimeType as ToolCardImage["mimeType"] }];
			}
			const converted = this.converted.get(block.data);
			return converted === undefined ? [] : [converted];
		});
	}

	/** Convert the result's non-PNG images for terminals that place PNG only; each image converts once. */
	private convertImages(): void {
		if (!this.needsPngConversion()) return;
		for (const block of this.current.content ?? []) {
			if (block.type !== "image" || block.mimeType === "image/png" || this.converted.has(block.data)) continue;
			const source = block.data;
			this.conversions++;
			void convertToPng(source, block.mimeType)
				.then((converted) => {
					if (this.disposed) return;
					const { data, mimeType } = converted ?? block;
					this.converted.set(source, { data, mimeType: mimeType as ToolCardImage["mimeType"] });
					this.sync();
				})
				.catch(() => {})
				.finally(() => {
					this.conversions--;
					if (!this.disposed) this.ui.requestRender();
				});
		}
	}
}
