/**
 * The transcript's rows: the conversation's entries and the notices the TUI
 * shows among them, in order. One row model feeds both renderers: regular
 * mode renders every row each frame as a container renders its children,
 * and fullscreen lays them out through a virtualized list that renders only
 * the rows in view.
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
 */

import {
	type Component,
	concatRenderFrames,
	getImageRenderGeneration,
	type ListViewport,
	type RenderFrame,
	VirtualList,
	type VirtualListOptions,
	type VirtualListRow,
} from "@hansjm10/volt-tui";

export interface TranscriptRowOptions {
	/** The row starts a user prompt: fullscreen prompt navigation stops at it. */
	readonly prompt?: boolean;
	/**
	 * What the row stands for, unique among the rows: a row added later under the same key, even after `clear`,
	 * is the same row to the list. A key another row holds is ignored.
	 */
	readonly key: string;
}

interface Row {
	readonly key: string;
	readonly component: Component;
	readonly prompt: boolean;
}

const HEADER_KEY = "header";

/** A virtualized list that takes the transcript's row changes since its last layout before it lays out. */
class TranscriptList extends VirtualList {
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
	/** Rows were added or removed since the list last took them; the list starts without the header. */
	private changed = true;
	/** Image render generation the rows were last invalidated at. */
	private imageGeneration = getImageRenderGeneration();

	constructor(header: Component, options: VirtualListOptions = {}) {
		this.header = header;
		this.list = new TranscriptList(() => this.flush(), options);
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
		this.rows.push({ key, component, prompt: options?.prompt === true });
		this.components.push(component);
		this.changed = true;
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
	}

	clear(): void {
		if (this.rows.length === 0) return;
		this.rows = [];
		this.components = [];
		this.keys.clear();
		this.used.clear();
		this.changed = true;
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

	/** Regular mode: every row, rendered afresh. */
	render(width: number): RenderFrame {
		this.syncImageGeneration();
		return concatRenderFrames(this.rows.map((row) => row.component.render(width)));
	}

	invalidate(): void {
		this.imageGeneration = getImageRenderGeneration();
		for (const row of this.rows) row.component.invalidate();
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

	private flush(): void {
		if (!this.changed) return;
		this.changed = false;
		const rows: VirtualListRow[] = [{ key: HEADER_KEY, component: this.header, live: true }];
		for (const row of this.rows) rows.push({ key: row.key, component: row.component, prompt: row.prompt });
		this.list.setRows(rows);
		// The list dropped every row it did not take: a key standing for one of them names nothing.
		for (const [identity, key] of this.identities) if (!this.used.has(key)) this.identities.delete(identity);
	}
}
