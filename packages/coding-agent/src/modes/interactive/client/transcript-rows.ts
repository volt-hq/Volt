/**
 * The transcript's rows: the conversation's entries and the notices the TUI
 * shows among them, in order. One row model feeds both renderers: regular
 * mode writes finished rows to the terminal's scrollback once and renders only
 * the live rows, and fullscreen lays them out through a virtualized list that
 * renders only the rows in view.
 *
 * In regular mode, the header is the first row. A row commits to scrollback
 * once it is final and every row above it committed; the last row stays live
 * while it fits, so it can still change in place. Rows that no longer fit the
 * screen commit: those above the last one as they stand, final or not, whole
 * or the first lines of a row taller than the room left. Of the last row,
 * while it is not final, only the lines it says are settled commit, so the
 * start of a long message is in scrollback while it streams and no line there
 * changes later; what neither fits nor is settled waits unseen until it
 * settles, the row is final, or another row follows. A committed row is never
 * rendered for scrollback again, except by a replay, which redraws the newest
 * committed rows up to a cap after a resize, a theme change, display settings
 * read again that changed, or a transcript that changed otherwise than by
 * appending.
 *
 * The list re-renders the rows in view on every layout, so what fullscreen
 * shows is always current. A row that changes off screen keeps its cached
 * height until it is marked dirty, so whoever changes a row's content calls
 * `markDirty` (or `markAllDirty` for a change to every row) to keep line
 * counts, scroll positions, search, and selection exact.
 *
 * A row added with a `key` keeps its identity in the list across `clear`:
 * a row added again under the same key, such as when the transcript draws
 * afresh, takes the place of the one before it, so the scroll position stays
 * on it and its measured height serves as an estimate until it is measured
 * again. A row added without options, such as a notice, is new to the list
 * each time it is added.
 *
 * Rows render images as the terminal supports them. When that support or the
 * cell size changes, every row renders afresh before it is read again, whether
 * or not the change reached the rows through `invalidate`.
 *
 * Folds apply to fullscreen's list only: a fold's rows leave the list, one
 * summary row shows in their place, and rows it replaces show through another
 * component under their own key, so the scroll position on one stays on it.
 * Regular mode's live rows, scrollback, and `frames` show every row as it is.
 */

import {
	type Component,
	concatRenderFrames,
	getImageRenderGeneration,
	type ListViewport,
	type RenderFrame,
	sliceRenderFrame,
	VirtualList,
	type VirtualListOptions,
	type VirtualListRow,
} from "@hansjm10/volt-tui";

export interface TranscriptRowOptions {
	/** The row starts a user prompt: fullscreen prompt navigation stops at it. */
	readonly prompt?: boolean;
	/**
	 * What the row stands for, unique among the rows: a row added later under the same key, even after `clear`,
	 * is the same row to the list. A key another row holds is ignored. Without one, the row is new to the list.
	 */
	readonly key?: string;
	/**
	 * Whether the row's content is final, so regular mode may commit it to scrollback before it no longer fits, and
	 * all of it as the last row. Default: always.
	 */
	readonly final?: () => boolean;
	/**
	 * How many of the row's first lines at `width` stay as they are while it is not final: as the last row, only
	 * these commit to scrollback when it no longer fits. Default: none.
	 */
	readonly settled?: (width: number) => number;
}

export interface TranscriptScrollbackOptions {
	/** Most lines a scrollback replay redraws. Default 3000. */
	readonly replayLines?: () => number;
	/** What shows above a replay that left older rows out. */
	readonly replayNotice?: (width: number) => RenderFrame;
	/** Whether the header (position 0) is final and may commit to scrollback while rows follow it. Default: always. */
	readonly headerFinal?: () => boolean;
}

/** Rows fullscreen's list shows as one summary row; regular mode shows them all. */
export interface TranscriptFold {
	/** Shows in the list before the first of the fold's rows, hidden or replaced. */
	readonly summary: Component;
	/** Rows the list leaves out. */
	readonly hidden: readonly Component[];
	/** Rows the list shows through another component, keeping their place and key. */
	readonly replaced?: ReadonlyMap<Component, Component>;
}

/** What the rows committed to regular mode's scrollback since it last took them. */
export interface TranscriptCommit {
	readonly frames: readonly RenderFrame[];
	/** Scrollback is redrawn from scratch: `frames` hold the newest committed rows. */
	readonly replay: boolean;
}

interface Row {
	readonly key: string;
	readonly component: Component;
	readonly prompt: boolean;
	readonly final: (() => boolean) | undefined;
	readonly settled: ((width: number) => number) | undefined;
}

const HEADER_KEY = "header";
const DEFAULT_REPLAY_LINES = 3000;

/** `cut` moved past any image block it would split: an image commits whole, with the row lines it covers. */
function imageSafeCut(frame: RenderFrame, cut: number): number {
	let safe = cut;
	while (true) {
		let next = safe;
		for (const image of frame.images) {
			const end = Math.min(frame.lines.length, image.top + image.rows);
			if (image.top < safe && safe < end) next = Math.max(next, end);
		}
		if (next === safe) return safe;
		safe = next;
	}
}

/** A virtualized list that takes its owner's row changes since its last layout, with `flush`, before it lays out. */
export class TranscriptList extends VirtualList {
	private readonly flush: () => void;

	constructor(flush: () => void, options: VirtualListOptions) {
		super([], options);
		this.flush = flush;
	}

	override layoutViewport(width: number, viewportHeight: number, requestRender: () => void): ListViewport {
		this.flush();
		return super.layoutViewport(width, viewportHeight, requestRender);
	}

	override measureHeight(width: number): number {
		this.flush();
		return super.measureHeight(width);
	}

	override render(width: number): RenderFrame {
		this.flush();
		return super.render(width);
	}
}

export class TranscriptRows implements Component {
	/** Fullscreen's transcript: the header, then every row. */
	readonly list: VirtualList;
	private readonly header: Component;
	private rows: Row[] = [];
	/** The rows' components, in order, kept with `rows`. */
	private components: Component[] = [];
	private readonly keys = new Map<Component, string>();
	/** The list keys the rows hold. */
	private readonly used = new Set<string>();
	/** The list key of the row each row key stands for; kept across `clear` until the list takes rows without it. */
	private readonly identities = new Map<string, string>();
	private nextKey = 0;
	/** What fullscreen's list folds. */
	private folds: readonly TranscriptFold[] = [];
	/** Rows were added or removed, or folds changed, since the list last took them; the list starts without the header. */
	private changed = true;
	/** Image render generation the rows were last invalidated at. */
	private imageGeneration = getImageRenderGeneration();
	private readonly scrollbackOptions: TranscriptScrollbackOptions;
	/** List keys of the rows in regular mode's scrollback; the header's is `HEADER_KEY`. */
	private readonly committed = new Set<string>();
	/** Position of the first row not in scrollback, counting the header as position 0. */
	private commitPoint = 0;
	/** Rows were added or removed since the commit point was found. */
	private commitPointStale = true;
	/** The row at the commit point whose first `lines` lines, rendered at `width`, are in scrollback already. */
	private partial: { readonly key: string; readonly lines: number; readonly width: number } | undefined;
	/** Frames committed since regular mode last took them. */
	private pending: RenderFrame[] = [];
	/** The next take redraws scrollback from scratch. */
	private replaying = false;

	constructor(header: Component, options: VirtualListOptions = {}, scrollback: TranscriptScrollbackOptions = {}) {
		this.header = header;
		this.list = new TranscriptList(() => this.flush(), options);
		this.scrollbackOptions = scrollback;
	}

	/** Whether regular mode wrote any row to scrollback, where changing it no longer shows. */
	get hasScrollback(): boolean {
		return this.committed.size > 0;
	}

	/** The rows' components, in order; the header is not a row. */
	get children(): readonly Component[] {
		return this.components;
	}

	/** Add a row: with `options`, the row stands for its key; without, it is new to the list, as a notice is. */
	addChild(component: Component, options?: TranscriptRowOptions): void {
		if (this.keys.has(component)) this.removeChild(component);
		const identity = options?.key;
		const candidate = identity === undefined ? undefined : (this.identities.get(identity) ?? `key:${identity}`);
		const key = candidate !== undefined && !this.used.has(candidate) ? candidate : `row-${this.nextKey++}`;
		if (identity !== undefined && key === candidate) this.identities.set(identity, key);
		this.keys.set(component, key);
		this.used.add(key);
		this.rows.push({
			key,
			component,
			prompt: options?.prompt === true,
			final: options?.final,
			settled: options?.settled,
		});
		this.components.push(component);
		this.changed = true;
		this.commitPointStale = true;
	}

	/**
	 * The row of `component` stands for `key` from now on, such as a streaming message once its entry commits: a
	 * row added later under `key`, even after `clear`, is the same row to the list. Components that are not rows
	 * are ignored.
	 */
	identify(component: Component, key: string): void {
		const listKey = this.keys.get(component);
		if (listKey !== undefined) this.identities.set(key, listKey);
	}

	removeChild(component: Component): void {
		const key = this.keys.get(component);
		if (key === undefined) return;
		this.keys.delete(component);
		this.used.delete(key);
		this.rows = this.rows.filter((row) => row.component !== component);
		this.components = this.components.filter((candidate) => candidate !== component);
		this.changed = true;
		this.commitPointStale = true;
	}

	/**
	 * Remove the rows after the first `count` and return their components, in order, such as to add them again below
	 * rows drawn meanwhile. When scrollback holds any of them, whole or in part, regular mode replays it without them;
	 * otherwise scrollback stays as written.
	 */
	takeAfter(count: number): Component[] {
		const taken = this.rows.slice(count);
		const written = taken.some((row) => this.committed.has(row.key) || this.partial?.key === row.key);
		for (const row of taken) this.removeChild(row.component);
		if (written) this.restartScrollback();
		return taken.map((row) => row.component);
	}

	/** Fold rows in fullscreen's list from now on, in place of the folds before; rows that are not rows are ignored. */
	setFolds(folds: readonly TranscriptFold[]): void {
		if (this.folds.length === 0 && folds.length === 0) return;
		this.folds = folds;
		this.changed = true;
	}

	clear(): void {
		this.folds = [];
		if (this.rows.length === 0) return;
		this.rows = [];
		this.components = [];
		this.keys.clear();
		this.used.clear();
		this.changed = true;
		this.commitPointStale = true;
	}

	/**
	 * The transcript changed otherwise than by appending, such as another log or a compaction: regular mode replays
	 * scrollback from the rows that follow instead of appending them under the ones it wrote.
	 */
	restartScrollback(): void {
		this.committed.clear();
		this.commitPoint = 0;
		this.commitPointStale = true;
		this.partial = undefined;
		this.pending = [];
		this.replaying = true;
	}

	/**
	 * The row at the commit point changed above the lines of it in scrollback, such as after a toggle: it shows whole
	 * again and is cut afresh. Scrollback stays as written, so lines repeat rather than go missing or misalign.
	 */
	recutCommitPoint(): void {
		this.partial = undefined;
	}

	/** Regular mode redraws scrollback from scratch at the next take. */
	requestReplay(): void {
		this.replaying = true;
		// Lines of the row at the commit point were cut at a width the replay may not have.
		this.partial = undefined;
	}

	/**
	 * Regular mode's live rows at `width`, the newest lines, at most `budget` unless an image would split: rows that
	 * are final commit first, then rows above what fits, then the first lines of the row that does not fit whole. Of
	 * the last row, while it is not final, only settled lines commit; the others above what fits wait unseen.
	 *
	 * The lines of the row at the commit point in scrollback hold other content at another width, so scrollback
	 * replays at `width`.
	 */
	renderLive(width: number, budget: number): RenderFrame {
		this.syncImageGeneration();
		this.syncCommitPoint();
		if (this.partial !== undefined && this.partial.width !== width) {
			this.partial = undefined;
			this.replaying = true;
		}
		const count = this.rows.length + 1;
		while (this.commitPoint < count - 1 && this.isFinal(this.commitPoint)) this.commitRow(width);

		const limit = Math.max(0, Math.floor(budget));
		const frames: RenderFrame[] = [];
		let used = 0;
		let position = count - 1;
		let overflowing: RenderFrame | undefined;
		for (; position >= this.commitPoint; position--) {
			const frame = this.liveFrame(position, width);
			if (used + frame.lines.length > limit) {
				overflowing = frame;
				break;
			}
			used += frame.lines.length;
			frames.push(frame);
		}
		if (overflowing) {
			while (this.commitPoint < position) this.commitRow(width);
			const cut = Math.min(
				overflowing.lines.length,
				imageSafeCut(overflowing, overflowing.lines.length - (limit - used)),
			);
			// A row that can still change stays at the commit point with every line in scrollback, so lines it gains show.
			if (cut === overflowing.lines.length && position < count - 1 && this.isFinal(position)) {
				this.commitRow(width, overflowing);
			} else {
				const key = this.keyAt(position);
				const written = this.partial?.key === key ? this.partial.lines : 0;
				let writing = cut;
				if (position === count - 1 && !this.isFinal(position)) {
					const settled = this.rows[position - 1]?.settled?.(width) ?? 0;
					writing = imageSafeCut(overflowing, Math.min(cut, Math.max(0, settled - written)));
				}
				if (writing > 0) {
					if (!this.replaying) this.pending.push(sliceRenderFrame(overflowing, 0, writing));
					this.partial = { key, lines: written + writing, width };
				}
				frames.push(sliceRenderFrame(overflowing, cut));
			}
		}
		return concatRenderFrames(frames.reverse());
	}

	/**
	 * What committed since the last take, oldest first; after `requestReplay` or a restart, the newest committed
	 * rows rendered at `width`. Either way, at most the replay cap of lines, the newest, under a notice when older
	 * lines were left out: a long conversation shown afresh never writes all of itself.
	 */
	takeCommitted(width: number): TranscriptCommit {
		if (!this.replaying) {
			const pending = this.pending;
			this.pending = [];
			return { frames: this.newestWithinCap(pending.toReversed(), width), replay: false };
		}
		this.syncImageGeneration();
		this.syncCommitPoint();
		this.replaying = false;
		this.pending = [];
		return { frames: this.newestWithinCap(this.committedNewestFirst(width), width), replay: true };
	}

	/** The committed rows rendered at `width`, newest first: the lines of the row at the commit point in scrollback, then the rows above. */
	private *committedNewestFirst(width: number): Generator<RenderFrame> {
		if (this.partial !== undefined) {
			yield sliceRenderFrame(this.componentAt(this.commitPoint).render(width), 0, this.partial.lines);
		}
		for (let position = this.commitPoint - 1; position >= 0; position--)
			yield this.componentAt(position).render(width);
	}

	/** The newest of `newestFirst` within the replay cap, oldest first, under the notice when older lines were left out. */
	private newestWithinCap(newestFirst: Iterable<RenderFrame>, width: number): RenderFrame[] {
		const maxLines = Math.max(1, Math.floor(this.scrollbackOptions.replayLines?.() ?? DEFAULT_REPLAY_LINES));
		const frames: RenderFrame[] = [];
		let lines = 0;
		let omitted = false;
		for (const frame of newestFirst) {
			if (lines + frame.lines.length > maxLines) {
				const room = maxLines - lines;
				if (room > 0) frames.push(sliceRenderFrame(frame, frame.lines.length - room));
				omitted = true;
				break;
			}
			lines += frame.lines.length;
			frames.push(frame);
		}
		const notice = omitted ? this.scrollbackOptions.replayNotice?.(width) : undefined;
		if (notice !== undefined) frames.push(notice);
		return frames.reverse();
	}

	/** A row's content changed: fullscreen measures it again. Components that are not rows are ignored. */
	markDirty(component: Component): void {
		const key = this.keys.get(component);
		if (key !== undefined) this.list.markDirty(key);
	}

	/** Every row's content changed, such as after expanding tool output: fullscreen measures every row again. */
	markAllDirty(): void {
		this.list.markAllDirty();
	}

	/** The header and every row, each rendered at `width` when it is read: a long transcript never builds one frame. */
	*frames(width: number): Generator<RenderFrame> {
		this.syncImageGeneration();
		yield this.header.render(width);
		for (const row of [...this.rows]) yield row.component.render(width);
	}

	/** Every row without the header, rendered afresh. */
	render(width: number): RenderFrame {
		this.syncImageGeneration();
		return concatRenderFrames(this.rows.map((row) => row.component.render(width)));
	}

	invalidate(): void {
		this.imageGeneration = getImageRenderGeneration();
		this.header.invalidate();
		for (const row of this.rows) row.component.invalidate();
		// What folds show is not a row: the list's rows hold it.
		for (const fold of this.folds) {
			fold.summary.invalidate();
			for (const shown of fold.replaced?.values() ?? []) shown.invalidate();
		}
		this.list.markAllDirty();
	}

	/**
	 * Frames rendered before the image support or cell size changed are stale, even when the rows were not mounted
	 * to take the renderer's invalidation: invalidate the header and every row first, through the list.
	 */
	private syncImageGeneration(): void {
		const generation = getImageRenderGeneration();
		if (generation === this.imageGeneration) return;
		this.imageGeneration = generation;
		this.flush();
		this.list.invalidate();
	}

	private keyAt(position: number): string {
		return position === 0 ? HEADER_KEY : this.rows[position - 1]!.key;
	}

	private componentAt(position: number): Component {
		return position === 0 ? this.header : this.rows[position - 1]!.component;
	}

	private isFinal(position: number): boolean {
		if (position === 0) return this.scrollbackOptions.headerFinal?.() ?? true;
		return this.rows[position - 1]!.final?.() ?? true;
	}

	/**
	 * Find the first row not in scrollback after rows were added or removed. Committed rows that left stay in
	 * scrollback; a committed row below one that is not means the rows changed order, and scrollback replays.
	 */
	private syncCommitPoint(): void {
		if (!this.commitPointStale) return;
		this.commitPointStale = false;
		const count = this.rows.length + 1;
		let point = 0;
		while (point < count && this.committed.has(this.keyAt(point))) point++;
		for (let position = point + 1; position < count; position++) {
			if (!this.committed.has(this.keyAt(position))) continue;
			this.restartScrollback();
			this.commitPointStale = false;
			point = 0;
			break;
		}
		this.commitPoint = point;
		if (this.partial !== undefined && (point >= count || this.keyAt(point) !== this.partial.key)) {
			this.partial = undefined;
		}
	}

	/**
	 * The row at `position` rendered at `width`, without the lines of it already in scrollback. A row that shrank to
	 * within those lines shows whole again: its content changed, and showing none of it would hide the change.
	 */
	private liveFrame(position: number, width: number): RenderFrame {
		const frame = this.componentAt(position).render(width);
		const partial = this.partial;
		if (position !== this.commitPoint || partial?.key !== this.keyAt(position)) return frame;
		if (partial.lines <= frame.lines.length) return sliceRenderFrame(frame, partial.lines);
		this.partial = undefined;
		return frame;
	}

	/** Commit the row at the commit point: what scrollback lacks of it, `frame` when the caller rendered it. */
	private commitRow(width: number, frame?: RenderFrame): void {
		const position = this.commitPoint;
		if (!this.replaying) this.pending.push(frame ?? this.liveFrame(position, width));
		this.committed.add(this.keyAt(position));
		this.partial = undefined;
		this.commitPoint++;
	}

	private flush(): void {
		if (!this.changed) return;
		this.changed = false;
		const hidden = new Set<Component>();
		const replaced = new Map<Component, Component>();
		/** The summary of each fold, by the row it shows before. */
		const summaries = new Map<Component, Component>();
		const positions = new Map<Component, number>();
		for (const [position, row] of this.rows.entries()) positions.set(row.component, position);
		for (const fold of this.folds) {
			let first: Component | undefined;
			const consider = (component: Component): void => {
				const position = positions.get(component);
				if (position === undefined) return;
				if (first === undefined || position < positions.get(first)!) first = component;
			};
			for (const component of fold.hidden) {
				consider(component);
				hidden.add(component);
			}
			for (const [component, shown] of fold.replaced ?? []) {
				consider(component);
				replaced.set(component, shown);
			}
			if (first !== undefined) summaries.set(first, fold.summary);
		}
		const rows: VirtualListRow[] = [{ key: HEADER_KEY, component: this.header, live: true }];
		for (const row of this.rows) {
			const summary = summaries.get(row.component);
			if (summary !== undefined) rows.push({ key: `${row.key}:fold`, component: summary });
			if (hidden.has(row.component)) continue;
			const component = replaced.get(row.component) ?? row.component;
			rows.push({ key: row.key, component, prompt: row.prompt });
		}
		this.list.setRows(rows);
		// The list dropped every row it did not take: a key standing for one of them names nothing.
		for (const [identity, key] of this.identities) if (!this.used.has(key)) this.identities.delete(identity);
	}
}
