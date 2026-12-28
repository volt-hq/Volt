import * as os from "node:os";
import {
	type Component,
	Container,
	createRenderFrame,
	type Focusable,
	getKeybindings,
	Input,
	type RenderFrame,
	Spacer,
	sliceByColumn,
	Text,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@hansjm10/volt-tui";
import { CONVERSATION_STILL_OPEN } from "../../../core/conversation-log/conversation-lock.ts";
import { goalCheckpointObjective } from "../../../core/goal.ts";
import { KeybindingsManager } from "../../../core/keybindings.ts";
import { theme } from "../../../core/theme/runtime.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import type { ListDialog } from "./fitted-dialog.ts";
import { keyHint, keyText } from "./keybinding-hints.ts";
import {
	filterAndSortSessions,
	hasSessionName,
	type NameFilter,
	type SearchableSession,
	type SortMode,
} from "./session-selector-search.ts";

type SessionScope = "current" | "all";

/** The most sessions the list shows (one line each). */
const MOST_SESSIONS = 10;

/** Why a session of another folder is not deleted, in every picker. */
export const OTHER_FOLDER_DELETE_REFUSAL = "Only sessions of this folder can be deleted here";

/** One session the selector lists. */
export interface SessionSelectorItem extends SearchableSession {
	/** The session's identity in a listing. */
	readonly key: string;
	readonly created: Date;
	readonly messageCount: number;
	/** The key of the session it was started from. */
	readonly parentKey?: string;
	/** Where the session is stored, shown by the path toggle. */
	readonly location?: string;
}

/** Report sessions loaded so far, of `total`. */
export type SessionListProgress = (loaded: number, total: number) => void;

function shortenPath(path: string): string {
	const home = os.homedir();
	if (!path) return path;
	if (path.startsWith(home)) {
		return `~${path.slice(home.length)}`;
	}
	return path;
}

/** The path in at most `width` columns, cut from its start so that its last folder stays. */
function cutPathStart(path: string, width: number): string {
	const pathWidth = visibleWidth(path);
	if (pathWidth <= width) return path;
	return width < 1 ? "" : `…${sliceByColumn(path, pathWidth - width + 1, width - 1)}`;
}

function formatSessionDate(date: Date): string {
	const now = new Date();
	const diffMs = now.getTime() - date.getTime();
	const diffMins = Math.floor(diffMs / 60000);
	const diffHours = Math.floor(diffMs / 3600000);
	const diffDays = Math.floor(diffMs / 86400000);

	if (diffMins < 1) return "now";
	if (diffMins < 60) return `${diffMins}m`;
	if (diffHours < 24) return `${diffHours}h`;
	if (diffDays < 7) return `${diffDays}d`;
	if (diffDays < 30) return `${Math.floor(diffDays / 7)}w`;
	if (diffDays < 365) return `${Math.floor(diffDays / 30)}mo`;
	return `${Math.floor(diffDays / 365)}y`;
}

class SessionSelectorHeader implements Component {
	private scope: SessionScope;
	private sortMode: SortMode;
	private nameFilter: NameFilter;
	private requestRender: () => void;
	private loading = false;
	private loadProgress: { loaded: number; total: number } | null = null;
	private showPath = false;
	private confirmingDeletePath: string | null = null;
	private statusMessage: { type: "info" | "error"; message: string } | null = null;
	private statusTimeout: ReturnType<typeof setTimeout> | null = null;
	private showRenameHint = false;

	constructor(scope: SessionScope, sortMode: SortMode, nameFilter: NameFilter, requestRender: () => void) {
		this.scope = scope;
		this.sortMode = sortMode;
		this.nameFilter = nameFilter;
		this.requestRender = requestRender;
	}

	setScope(scope: SessionScope): void {
		this.scope = scope;
	}

	setSortMode(sortMode: SortMode): void {
		this.sortMode = sortMode;
	}

	setNameFilter(nameFilter: NameFilter): void {
		this.nameFilter = nameFilter;
	}

	setLoading(loading: boolean): void {
		this.loading = loading;
		// Progress is scoped to the current load; clear whenever the loading state is set
		this.loadProgress = null;
	}

	setProgress(loaded: number, total: number): void {
		this.loadProgress = { loaded, total };
	}

	setShowPath(showPath: boolean): void {
		this.showPath = showPath;
	}

	setShowRenameHint(show: boolean): void {
		this.showRenameHint = show;
	}

	setConfirmingDeletePath(path: string | null): void {
		this.confirmingDeletePath = path;
	}

	private clearStatusTimeout(): void {
		if (!this.statusTimeout) return;
		clearTimeout(this.statusTimeout);
		this.statusTimeout = null;
	}

	setStatusMessage(msg: { type: "info" | "error"; message: string } | null, autoHideMs?: number): void {
		this.clearStatusTimeout();
		this.statusMessage = msg;
		if (!msg || !autoHideMs) return;

		this.statusTimeout = setTimeout(() => {
			this.statusMessage = null;
			this.statusTimeout = null;
			this.requestRender();
		}, autoHideMs);
	}

	invalidate(): void {}

	render(width: number): RenderFrame {
		const title = this.scope === "current" ? "Resume Session (Current Folder)" : "Resume Session (All)";
		const leftText = theme.bold(title);

		const sortLabel = this.sortMode === "threaded" ? "Threaded" : this.sortMode === "recent" ? "Recent" : "Fuzzy";
		const sortText = theme.fg("muted", "Sort: ") + theme.fg("accent", sortLabel);

		const nameLabel = this.nameFilter === "all" ? "All" : "Named";
		const nameText = theme.fg("muted", "Name: ") + theme.fg("accent", nameLabel);

		let scopeText: string;
		if (this.loading) {
			const progressText = this.loadProgress ? `${this.loadProgress.loaded}/${this.loadProgress.total}` : "...";
			scopeText = `${theme.fg("muted", "○ Current Folder | ")}${theme.fg("accent", `Loading ${progressText}`)}`;
		} else if (this.scope === "current") {
			scopeText = `${theme.fg("accent", "◉ Current Folder")}${theme.fg("muted", " | ○ All")}`;
		} else {
			scopeText = `${theme.fg("muted", "○ Current Folder | ")}${theme.fg("accent", "◉ All")}`;
		}

		const rightText = truncateToWidth(`${scopeText}  ${nameText}  ${sortText}`, width, "");
		const availableLeft = Math.max(0, width - visibleWidth(rightText) - 1);
		const left = truncateToWidth(leftText, availableLeft, "");
		const spacing = Math.max(0, width - visibleWidth(left) - visibleWidth(rightText));

		// Build hint lines - changes based on state (all branches fit the width)
		let hintLine1: string;
		let hintLine2: string;
		if (this.confirmingDeletePath !== null) {
			const confirmHint = `Delete session? ${keyHint("tui.select.confirm", "confirm")} · ${keyHint("tui.select.cancel", "cancel")}`;
			hintLine1 = theme.fg("error", truncateToWidth(confirmHint, width, "…"));
			hintLine2 = "";
		} else if (this.statusMessage) {
			const color = this.statusMessage.type === "error" ? "error" : "accent";
			const [firstRow = "", ...rest] = wrapTextWithAnsi(this.statusMessage.message, width);
			hintLine1 = theme.fg(color, firstRow);
			hintLine2 = theme.fg(color, truncateToWidth(rest.join(" "), width, "…"));
		} else {
			const pathState = this.showPath ? "(on)" : "(off)";
			const sep = theme.fg("muted", " · ");
			const hint1 =
				keyHint("tui.input.tab", "scope") + sep + theme.fg("muted", 're:<pattern> regex · "phrase" exact');
			const hint2Parts = [
				keyHint("app.session.toggleSort", "sort"),
				keyHint("app.session.toggleNamedFilter", "named"),
				keyHint("app.session.delete", "delete"),
				keyHint("app.session.togglePath", `path ${pathState}`),
			];
			if (this.showRenameHint) {
				hint2Parts.push(keyHint("app.session.rename", "rename"));
			}
			const hint2 = hint2Parts.join(sep);
			hintLine1 = truncateToWidth(hint1, width, "…");
			hintLine2 = truncateToWidth(hint2, width, "…");
		}

		return createRenderFrame([`${left}${" ".repeat(spacing)}${rightText}`, hintLine1, hintLine2]);
	}
}

/** A session tree node for hierarchical display */
interface SessionTreeNode {
	session: SessionSelectorItem;
	children: SessionTreeNode[];
}

/** Flattened node for display with tree structure info */
interface FlatSessionNode {
	session: SessionSelectorItem;
	depth: number;
	isLast: boolean;
	/** For each ancestor level, whether there are more siblings after it */
	ancestorContinues: boolean[];
}

/**
 * Build a tree structure from the sessions' parent keys.
 * Returns root nodes sorted by modified date (descending).
 */
function buildSessionTree(sessions: readonly SessionSelectorItem[]): SessionTreeNode[] {
	const byKey = new Map<string, SessionTreeNode>();

	for (const session of sessions) byKey.set(session.key, { session, children: [] });

	const roots: SessionTreeNode[] = [];

	for (const session of sessions) {
		const node = byKey.get(session.key)!;
		const parentKey = session.parentKey;
		if (parentKey && byKey.has(parentKey)) byKey.get(parentKey)!.children.push(node);
		else roots.push(node);
	}

	// Sort children and roots by modified date (descending)
	const sortNodes = (nodes: SessionTreeNode[]): void => {
		nodes.sort((a, b) => b.session.modified.getTime() - a.session.modified.getTime());
		for (const node of nodes) {
			sortNodes(node.children);
		}
	};
	sortNodes(roots);

	return roots;
}

/**
 * Flatten tree into display list with tree structure metadata.
 */
function flattenSessionTree(roots: SessionTreeNode[]): FlatSessionNode[] {
	const result: FlatSessionNode[] = [];

	const walk = (node: SessionTreeNode, depth: number, ancestorContinues: boolean[], isLast: boolean): void => {
		result.push({ session: node.session, depth, isLast, ancestorContinues });

		for (let i = 0; i < node.children.length; i++) {
			const childIsLast = i === node.children.length - 1;
			// Only show continuation line for non-root ancestors
			const continues = depth > 0 ? !isLast : false;
			walk(node.children[i]!, depth + 1, [...ancestorContinues, continues], childIsLast);
		}
	};

	for (let i = 0; i < roots.length; i++) {
		walk(roots[i]!, 0, [], i === roots.length - 1);
	}

	return result;
}

/**
 * Custom session list component with multi-line items and search
 */
class SessionList implements Component, Focusable {
	public getSelectedSession(): SessionSelectorItem | undefined {
		return this.filteredSessions[this.selectedIndex]?.session;
	}
	private allSessions: SessionSelectorItem[] = [];
	private filteredSessions: FlatSessionNode[] = [];
	private selectedIndex: number = 0;
	private navigatedKey: string | undefined;
	private searchInput: Input;
	private showCwd = false;
	private sortMode: SortMode = "threaded";
	private nameFilter: NameFilter = "all";
	private keybindings: KeybindingsManager;
	private showPath = false;
	private confirmingDeletePath: string | null = null;
	private sessionsAlreadyMatchQuery = false;
	private provisionalSearch = false;
	private currentSessionKey?: string;
	public onSelect?: (session: SessionSelectorItem) => void;
	public onCancel?: () => void;
	public onExit: () => void = () => {};
	public onToggleScope?: () => void;
	public onToggleSort?: () => void;
	public onToggleNameFilter?: () => void;
	public onTogglePath?: (showPath: boolean) => void;
	public onDeleteConfirmationChange?: (path: string | null) => void;
	public onDeleteSession?: (session: SessionSelectorItem) => Promise<void>;
	/** Why the session cannot be deleted here, if it cannot. */
	public deleteRefusal?: (session: SessionSelectorItem) => string | undefined;
	public onRenameSession?: (session: SessionSelectorItem) => void;
	public onError?: (message: string) => void;
	public onSearchQueryChange?: (query: string) => void;
	private maxVisible = MOST_SESSIONS;

	// Focusable implementation - propagate to searchInput for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value;
	}

	constructor(
		sessions: SessionSelectorItem[],
		showCwd: boolean,
		sortMode: SortMode,
		nameFilter: NameFilter,
		keybindings: KeybindingsManager,
		currentSessionKey?: string,
	) {
		this.allSessions = sessions;
		this.filteredSessions = [];
		this.searchInput = new Input();
		this.showCwd = showCwd;
		this.sortMode = sortMode;
		this.nameFilter = nameFilter;
		this.keybindings = keybindings;
		this.currentSessionKey = currentSessionKey;
		this.filterSessions("");

		// Handle Enter in search input - select current item
		this.searchInput.onSubmit = () => {
			if (this.filteredSessions[this.selectedIndex]) {
				const selected = this.filteredSessions[this.selectedIndex];
				if (this.onSelect) {
					this.onSelect(selected.session);
				}
			}
		};
	}

	getSearchQuery(): string {
		return this.searchInput.getValue();
	}

	setSortMode(sortMode: SortMode): void {
		this.sortMode = sortMode;
		this.filterSessions(this.searchInput.getValue());
	}

	setNameFilter(nameFilter: NameFilter): void {
		this.nameFilter = nameFilter;
		this.filterSessions(this.searchInput.getValue());
	}

	setSessions(sessions: SessionSelectorItem[], showCwd: boolean, sessionsAlreadyMatchQuery = false): void {
		this.allSessions = sessions;
		this.showCwd = showCwd;
		this.sessionsAlreadyMatchQuery = sessionsAlreadyMatchQuery;
		// A mutation refresh can supply the first answer instead of the debounced request.
		const completingSearch = this.provisionalSearch && sessionsAlreadyMatchQuery;
		this.provisionalSearch = false;
		this.filterSessions(this.searchInput.getValue(), completingSearch);
	}

	showProvisionalSessions(loaded: SessionSelectorItem[] | null, showCwd: boolean): void {
		if (loaded) this.setSessions(loaded, showCwd);
		this.provisionalSearch = true;
	}

	/** Follow a deliberate choice, or the provisional highlight if only the ranking changed. */
	private reconcileSelection(previous: FlatSessionNode[]): void {
		const key = this.confirmingDeletePath ?? previous[this.selectedIndex]?.session.key;
		this.selectedIndex = 0;
		if (key === undefined) return;

		const index = this.filteredSessions.findIndex(({ session }) => session.key === key);
		if (index < 0 && this.confirmingDeletePath !== null) this.setConfirmingDeletePath(null);
		if (index <= 0) return;
		if (this.confirmingDeletePath === null && key !== this.navigatedKey) {
			if (previous.length !== this.filteredSessions.length) return;
			const keys = new Set(previous.map(({ session }) => session.key));
			if (!this.filteredSessions.every(({ session }) => keys.has(session.key))) return;
		}
		this.selectedIndex = index;
	}

	removeSession(key: string): void {
		this.allSessions = this.allSessions.filter((session) => session.key !== key);
		this.filterSessions(this.searchInput.getValue(), this.provisionalSearch);
	}

	private filterSessions(query: string, reconcileSearch = false): void {
		const previous = this.filteredSessions;
		const trimmed = query.trim();
		const nameFiltered =
			this.nameFilter === "all" ? this.allSessions : this.allSessions.filter((session) => hasSessionName(session));

		if (this.sortMode === "threaded" && !trimmed) {
			// Threaded mode without search: show tree structure
			const roots = buildSessionTree(nameFiltered);
			this.filteredSessions = flattenSessionTree(roots);
		} else {
			// Deep search results were already matched and relevance-ranked in the SQLite worker.
			const filtered = this.sessionsAlreadyMatchQuery
				? this.sortMode === "recent"
					? [...nameFiltered].sort((left, right) => right.modified.getTime() - left.modified.getTime())
					: nameFiltered
				: filterAndSortSessions(nameFiltered, query, this.sortMode, "all");
			this.filteredSessions = filtered.map((session) => ({
				session,
				depth: 0,
				isLast: true,
				ancestorContinues: [],
			}));
		}
		if (reconcileSearch || this.confirmingDeletePath !== null) this.reconcileSelection(previous);
		else this.selectedIndex = this.clampIndex(this.selectedIndex);
	}

	private clampIndex(index: number): number {
		return Math.max(0, Math.min(index, this.filteredSessions.length - 1));
	}

	private moveSelection(delta: number): void {
		this.selectedIndex = this.clampIndex(this.selectedIndex + delta);
		this.navigatedKey = this.getSelectedSession()?.key;
	}

	private setConfirmingDeletePath(path: string | null): void {
		this.confirmingDeletePath = path;
		this.onDeleteConfirmationChange?.(path);
	}

	private startDeleteConfirmationForSelectedSession(): void {
		const selected = this.filteredSessions[this.selectedIndex];
		if (!selected) return;

		// Prevent deleting current session
		if (this.isCurrentSession(selected.session)) {
			this.onError?.("Cannot delete the currently active session");
			return;
		}
		const refusal = this.deleteRefusal?.(selected.session);
		if (refusal !== undefined) {
			this.onError?.(refusal);
			return;
		}

		this.setConfirmingDeletePath(selected.session.key);
	}

	private isCurrentSession(session: SessionSelectorItem): boolean {
		return this.currentSessionKey !== undefined && session.key === this.currentSessionKey;
	}

	showEntries(count: number): void {
		this.maxVisible = count;
	}

	invalidate(): void {}

	render(width: number): RenderFrame {
		const lines: string[] = [];

		// Render search input
		for (const line of this.searchInput.render(width).lines) lines.push(line);
		lines.push(""); // Blank line after search

		if (this.filteredSessions.length === 0) {
			let emptyMessage: string;
			if (this.nameFilter === "named") {
				const toggleKey = keyText("app.session.toggleNamedFilter");
				if (this.showCwd) {
					emptyMessage = `  No named sessions found. Press ${toggleKey} to show all.`;
				} else {
					emptyMessage = `  No named sessions in current folder. Press ${toggleKey} to show all, or Tab to view all.`;
				}
			} else if (this.showCwd) {
				// "All" scope - no sessions anywhere that match filter
				emptyMessage = "  No sessions found";
			} else {
				// "Current folder" scope - hint to try "all"
				emptyMessage = "  No sessions in current folder. Press Tab to view all.";
			}
			lines.push(theme.fg("muted", truncateToWidth(emptyMessage, width, "…")));
			return createRenderFrame(lines);
		}

		// Calculate visible range with scrolling
		const startIndex = Math.max(
			0,
			Math.min(this.selectedIndex - Math.floor(this.maxVisible / 2), this.filteredSessions.length - this.maxVisible),
		);
		const endIndex = Math.min(startIndex + this.maxVisible, this.filteredSessions.length);

		// Render visible sessions (one line each with tree structure)
		for (let i = startIndex; i < endIndex; i++) {
			const node = this.filteredSessions[i]!;
			const session = node.session;
			const isSelected = i === this.selectedIndex;
			const isConfirmingDelete = session.key === this.confirmingDeletePath;
			const isCurrent = this.isCurrentSession(session);

			// Build tree prefix
			const prefix = this.buildTreePrefix(node);

			const hasName = !!session.name;
			const displayText = session.name ?? goalCheckpointObjective(session.firstMessage) ?? session.firstMessage;
			const normalizedMessage = displayText.replace(/[\x00-\x1f\x7f]/g, " ").trim();

			// Right side: message count and age
			const age = formatSessionDate(session.modified);
			const msgCount = String(session.messageCount);
			let rightPart = `${msgCount} ${age}`;
			const location = this.showPath && session.location ? `${shortenPath(session.location)} ` : "";
			const prefixWidth = visibleWidth(prefix);
			if (this.showCwd && session.cwd) {
				// The name keeps at least half of what it shares with the path (-4 for cursor and spacing)
				const shared = width - 4 - prefixWidth - visibleWidth(`${location} ${rightPart}`);
				const nameWidth = Math.min(visibleWidth(normalizedMessage), Math.max(10, Math.ceil(shared / 2)));
				rightPart = `${cutPathStart(shortenPath(session.cwd), shared - nameWidth)} ${rightPart}`;
			}
			rightPart = `${location}${rightPart}`;

			// Cursor
			const cursor = isSelected ? theme.fg("accent", "› ") : "  ";

			// Calculate available width for message
			const rightWidth = visibleWidth(rightPart) + 2; // +2 for spacing
			const availableForMsg = width - 2 - prefixWidth - rightWidth; // -2 for cursor

			const truncatedMsg = truncateToWidth(normalizedMessage, Math.max(10, availableForMsg), "…");

			// Style message
			let messageColor: "error" | "warning" | "accent" | null = null;
			if (isConfirmingDelete) {
				messageColor = "error";
			} else if (isCurrent) {
				messageColor = "accent";
			} else if (hasName) {
				messageColor = "warning";
			}
			let styledMsg = messageColor ? theme.fg(messageColor, truncatedMsg) : truncatedMsg;
			if (isSelected) {
				styledMsg = theme.bold(styledMsg);
			}

			// Build line
			const leftPart = cursor + theme.fg("dim", prefix) + styledMsg;
			const leftWidth = visibleWidth(leftPart);
			const spacing = Math.max(1, width - leftWidth - visibleWidth(rightPart));
			const styledRight = theme.fg(isConfirmingDelete ? "error" : "dim", rightPart);

			let line = leftPart + " ".repeat(spacing) + styledRight;
			if (isSelected) {
				line = theme.bg("selectedBg", line);
			}
			lines.push(truncateToWidth(line, width));
		}

		// Add scroll indicator if needed
		if (startIndex > 0 || endIndex < this.filteredSessions.length) {
			const scrollText = `  (${this.selectedIndex + 1}/${this.filteredSessions.length})`;
			const scrollInfo = theme.fg("muted", truncateToWidth(scrollText, width, ""));
			lines.push(scrollInfo);
		}

		return createRenderFrame(lines);
	}

	private buildTreePrefix(node: FlatSessionNode): string {
		if (node.depth === 0) {
			return "";
		}

		const parts = node.ancestorContinues.map((continues) => (continues ? "│  " : "   "));
		const branch = node.isLast ? "└─ " : "├─ ";
		return parts.join("") + branch;
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();

		// Handle delete confirmation state first - intercept all keys
		if (this.confirmingDeletePath !== null) {
			if (kb.matches(keyData, "tui.select.confirm")) {
				const toDelete = this.allSessions.find((session) => session.key === this.confirmingDeletePath);
				this.setConfirmingDeletePath(null);
				if (toDelete) void this.onDeleteSession?.(toDelete);
				return;
			}
			if (kb.matches(keyData, "tui.select.cancel")) {
				this.setConfirmingDeletePath(null);
				return;
			}
			// Ignore all other keys while confirming
			return;
		}

		if (kb.matches(keyData, "tui.input.tab")) {
			this.navigatedKey = undefined;
			if (this.onToggleScope) {
				this.onToggleScope();
			}
			return;
		}

		if (kb.matches(keyData, "app.session.toggleSort")) {
			this.onToggleSort?.();
			return;
		}

		if (this.keybindings.matches(keyData, "app.session.toggleNamedFilter")) {
			this.onToggleNameFilter?.();
			return;
		}

		// Ctrl+P: toggle path display
		if (kb.matches(keyData, "app.session.togglePath")) {
			this.showPath = !this.showPath;
			this.onTogglePath?.(this.showPath);
			return;
		}

		// Ctrl+D: initiate delete confirmation (useful on terminals that don't distinguish Ctrl+Backspace from Backspace)
		if (kb.matches(keyData, "app.session.delete")) {
			this.startDeleteConfirmationForSelectedSession();
			return;
		}

		// Rename selected session
		if (kb.matches(keyData, "app.session.rename")) {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected) this.onRenameSession?.(selected.session);
			return;
		}

		// Ctrl+Backspace: non-invasive convenience alias for delete
		// Only triggers deletion when the query is empty; otherwise it goes to the input as any other key
		if (kb.matches(keyData, "app.session.deleteNoninvasive") && this.searchInput.getValue().length === 0) {
			this.startDeleteConfirmationForSelectedSession();
			return;
		}

		// Up arrow
		if (kb.matches(keyData, "tui.select.up")) {
			this.moveSelection(-1);
		}
		// Down arrow
		else if (kb.matches(keyData, "tui.select.down")) {
			this.moveSelection(1);
		}
		// Page up - jump up by maxVisible items
		else if (kb.matches(keyData, "tui.select.pageUp")) {
			this.moveSelection(-this.maxVisible);
		}
		// Page down - jump down by maxVisible items
		else if (kb.matches(keyData, "tui.select.pageDown")) {
			this.moveSelection(this.maxVisible);
		}
		// Enter
		else if (kb.matches(keyData, "tui.select.confirm")) {
			const selected = this.filteredSessions[this.selectedIndex];
			if (selected && this.onSelect) this.onSelect(selected.session);
		}
		// Escape - cancel
		else if (kb.matches(keyData, "tui.select.cancel")) {
			if (this.onCancel) {
				this.onCancel();
			}
		}
		// Pass everything else to search input
		else {
			const previousQuery = this.searchInput.getValue();
			this.searchInput.handleInput(keyData);
			const query = this.searchInput.getValue();
			if (query === previousQuery) return;
			// The best match is the first row, and what the last search answered was for another text.
			this.selectedIndex = 0;
			this.navigatedKey = undefined;
			this.sessionsAlreadyMatchQuery = false;
			this.filterSessions(query);
			this.onSearchQueryChange?.(query);
		}
	}
}

type SessionsLoader = (onProgress?: SessionListProgress, query?: string) => Promise<SessionSelectorItem[]>;

export interface SessionSelectorOptions {
	/** Rename a session; the selector offers renaming with it. */
	renameSession?: (session: SessionSelectorItem, name: string) => Promise<void>;
	showRenameHint?: boolean;
	keybindings?: KeybindingsManager;
	/** Delete a stored session; `trashed` when a recovery snapshot went to the system trash. */
	deleteSession?: (session: SessionSelectorItem) => Promise<{ readonly trashed: boolean }>;
	/** Why a session cannot be deleted here, if it cannot: the selector refuses before it asks. */
	deleteRefusal?: (session: SessionSelectorItem) => string | undefined;
}

/**
 * Component that renders a session selector
 */
export class SessionSelectorComponent extends Container implements Focusable, ListDialog {
	readonly mostEntries = MOST_SESSIONS;

	handleInput(data: string): void {
		if (this.mode === "rename") {
			const kb = getKeybindings();
			if (kb.matches(data, "tui.select.cancel")) {
				this.exitRenameMode();
				return;
			}
			this.renameInput.handleInput(data);
			return;
		}

		this.sessionList.handleInput(data);
	}

	private canRename = true;
	private sessionList: SessionList;
	private header: SessionSelectorHeader;
	private keybindings: KeybindingsManager;
	private scope: SessionScope = "current";
	private sortMode: SortMode = "threaded";
	private nameFilter: NameFilter = "all";
	private currentSessions: SessionSelectorItem[] | null = null;
	private allSessions: SessionSelectorItem[] | null = null;
	private currentSessionsLoader: SessionsLoader;
	private allSessionsLoader: SessionsLoader;
	private requestRender: () => void;
	private renameSession?: (session: SessionSelectorItem, name: string) => Promise<void>;
	private currentLoading = false;
	private allLoading = false;
	private currentLoadSeq = 0;
	private allLoadSeq = 0;
	private searchLoadSeq = 0;
	private searchTimer: ReturnType<typeof setTimeout> | undefined;

	private mode: "list" | "rename" = "list";
	private renameInput = new Input();
	private renameTarget: SessionSelectorItem | null = null;
	/** A rename is being saved: a second one would be refused by the lock the first holds. */
	private renaming = false;

	// Focusable implementation - propagate to sessionList for IME cursor positioning
	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.sessionList.focused = value;
		this.renameInput.focused = value;
		if (value && this.mode === "rename") {
			this.renameInput.focused = true;
		}
	}

	private buildBaseLayout(content: Component, options?: { showHeader?: boolean }): void {
		this.clear();
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
		this.addChild(new Spacer(1));
		if (options?.showHeader ?? true) {
			this.addChild(this.header);
			this.addChild(new Spacer(1));
		}
		this.addChild(content);
		this.addChild(new Spacer(1));
		this.addChild(new DynamicBorder((s) => theme.fg("accent", s)));
	}

	constructor(
		currentSessionsLoader: SessionsLoader,
		allSessionsLoader: SessionsLoader,
		onSelect: (session: SessionSelectorItem) => void,
		onCancel: () => void,
		onExit: () => void,
		requestRender: () => void,
		options?: SessionSelectorOptions,
		currentSessionKey?: string,
	) {
		super();
		this.keybindings = options?.keybindings ?? KeybindingsManager.create();
		this.currentSessionsLoader = currentSessionsLoader;
		this.allSessionsLoader = allSessionsLoader;
		this.requestRender = requestRender;
		this.header = new SessionSelectorHeader(this.scope, this.sortMode, this.nameFilter, this.requestRender);
		const renameSession = options?.renameSession;
		this.renameSession = renameSession;
		this.canRename = !!renameSession;
		this.header.setShowRenameHint(options?.showRenameHint ?? this.canRename);

		// Create session list (starts empty, will be populated after load)
		this.sessionList = new SessionList(
			[],
			false,
			this.sortMode,
			this.nameFilter,
			this.keybindings,
			currentSessionKey,
		);

		this.buildBaseLayout(this.sessionList);

		this.renameInput.onSubmit = (value) => {
			void this.confirmRename(value);
		};

		// Ensure header status timeouts are cleared when leaving the selector
		const clearStatusMessage = () => this.header.setStatusMessage(null);
		this.sessionList.onSelect = (session) => {
			clearStatusMessage();
			onSelect(session);
		};
		this.sessionList.onCancel = () => {
			clearStatusMessage();
			onCancel();
		};
		this.sessionList.onExit = () => {
			clearStatusMessage();
			onExit();
		};
		this.sessionList.onToggleScope = () => this.toggleScope();
		this.sessionList.onToggleSort = () => this.toggleSortMode();
		this.sessionList.onToggleNameFilter = () => this.toggleNameFilter();
		this.sessionList.onRenameSession = (session) => {
			if (!renameSession) return;
			if (this.scope === "current" && this.currentLoading) return;
			if (this.scope === "all" && this.allLoading) return;
			this.enterRenameMode(session);
		};

		// Sync list events to header
		this.sessionList.onTogglePath = (showPath) => {
			this.header.setShowPath(showPath);
			this.requestRender();
		};
		this.sessionList.onDeleteConfirmationChange = (path) => {
			this.header.setConfirmingDeletePath(path);
			this.requestRender();
		};
		this.sessionList.onError = (msg) => {
			this.header.setStatusMessage({ type: "error", message: msg }, 3000);
			this.requestRender();
		};
		this.sessionList.onSearchQueryChange = (query) => this.queueSearch(query);

		const deleteSession = options?.deleteSession;
		this.sessionList.deleteRefusal = (session) =>
			deleteSession === undefined ? "Sessions cannot be deleted here" : options?.deleteRefusal?.(session);
		this.sessionList.onDeleteSession = async (deleted) => {
			try {
				if (!deleteSession) return;
				const movedToTrash = (await deleteSession(deleted)).trashed;
				if (this.currentSessions) {
					this.currentSessions = this.currentSessions.filter((session) => session.key !== deleted.key);
				}
				if (this.allSessions) {
					this.allSessions = this.allSessions.filter((session) => session.key !== deleted.key);
				}
				const sessions = this.scope === "all" ? (this.allSessions ?? []) : (this.currentSessions ?? []);
				if (this.sessionList.getSearchQuery().trim()) {
					this.sessionList.removeSession(deleted.key);
				} else {
					this.sessionList.setSessions(sessions, this.scope === "all");
				}
				this.header.setStatusMessage(
					{ type: "info", message: movedToTrash ? "Session snapshot moved to trash" : "Session deleted" },
					2000,
				);
				await this.refreshSessionsAfterMutation();
			} catch (error) {
				this.showFailure("delete", error);
			}
			this.requestRender();
		};

		// Start loading current sessions immediately
		this.loadCurrentSessions();
	}

	private loadCurrentSessions(): void {
		void this.loadScope("current", "initial");
	}

	private queueSearch(query: string): void {
		if (this.searchTimer) clearTimeout(this.searchTimer);
		this.searchLoadSeq += 1;
		const loaded = this.scope === "all" ? this.allSessions : this.currentSessions;
		if (!query.trim()) {
			this.showScope();
			return;
		}
		// Until the search answers, the list shows what it finds in the loaded sessions, not in those the last
		// search found.
		this.sessionList.showProvisionalSessions(loaded, this.scope === "all");
		const seq = this.searchLoadSeq;
		this.searchTimer = setTimeout(() => {
			this.searchTimer = undefined;
			void this.loadSearch(query, seq);
		}, 150);
	}

	private async loadSearch(query: string, seq: number): Promise<void> {
		this.header.setLoading(true);
		this.requestRender();
		try {
			const loader = this.scope === "all" ? this.allSessionsLoader : this.currentSessionsLoader;
			const sessions = await loader(undefined, query);
			if (seq !== this.searchLoadSeq || query !== this.sessionList.getSearchQuery()) return;
			this.header.setLoading(false);
			this.sessionList.setSessions(sessions, this.scope === "all", true);
		} catch (error) {
			if (seq !== this.searchLoadSeq) return;
			this.header.setLoading(false);
			this.header.setStatusMessage(
				{ type: "error", message: `Search failed: ${error instanceof Error ? error.message : String(error)}` },
				4000,
			);
		}
		this.requestRender();
	}

	private showFailure(action: "delete" | "rename", error: unknown): void {
		const message = error instanceof Error ? error.message : String(error);
		this.header.setStatusMessage(
			{ type: "error", message: `Failed to ${action}: ${message}` },
			message === CONVERSATION_STILL_OPEN ? 6000 : 3000,
		);
	}

	private enterRenameMode(session: SessionSelectorItem): void {
		this.mode = "rename";
		this.renameTarget = session;
		this.renameInput.setValue(session.name ?? "");
		this.renameInput.focused = true;

		const panel = new Container();
		panel.addChild(new Text(theme.bold("Rename Session"), 1, 0));
		panel.addChild(new Spacer(1));
		panel.addChild(this.renameInput);
		panel.addChild(new Spacer(1));
		panel.addChild(
			new Text(
				theme.fg("muted", `${keyText("tui.select.confirm")} to save · ${keyText("tui.select.cancel")} to cancel`),
				1,
				0,
			),
		);

		this.buildBaseLayout(panel, { showHeader: false });
		this.requestRender();
	}

	private exitRenameMode(): void {
		this.mode = "list";
		this.renameTarget = null;

		this.buildBaseLayout(this.sessionList);

		this.requestRender();
	}

	private async confirmRename(value: string): Promise<void> {
		if (this.renaming) return;
		const next = value.trim();
		if (!next) return;
		const target = this.renameTarget;
		if (!target) {
			this.exitRenameMode();
			return;
		}

		// Find current name for callback
		const renameSession = this.renameSession;
		if (!renameSession) {
			this.exitRenameMode();
			return;
		}

		this.renaming = true;
		try {
			await renameSession(target, next);
			await this.refreshSessionsAfterMutation();
		} catch (error) {
			this.showFailure("rename", error);
		} finally {
			this.renaming = false;
			this.exitRenameMode();
		}
	}

	private async loadScope(scope: SessionScope, reason: "initial" | "refresh" | "toggle"): Promise<void> {
		const showCwd = scope === "all";

		// Mark loading
		if (scope === "current") {
			this.currentLoading = true;
		} else {
			this.allLoading = true;
		}

		const seq = scope === "all" ? ++this.allLoadSeq : ++this.currentLoadSeq;
		const isLatestLoad = () => (scope === "all" ? seq === this.allLoadSeq : seq === this.currentLoadSeq);
		this.header.setScope(scope);
		this.header.setLoading(true);
		this.requestRender();

		const onProgress = (loaded: number, total: number) => {
			if (scope !== this.scope || !isLatestLoad()) return;
			this.header.setProgress(loaded, total);
			this.requestRender();
		};

		try {
			const sessions = await (scope === "current"
				? this.currentSessionsLoader(onProgress)
				: this.allSessionsLoader(onProgress));

			if (!isLatestLoad()) return;
			if (scope === "current") {
				this.currentSessions = sessions;
				this.currentLoading = false;
			} else {
				this.allSessions = sessions;
				this.allLoading = false;
			}

			if (scope !== this.scope || this.sessionList.getSearchQuery().trim()) return;

			this.header.setLoading(false);
			this.sessionList.setSessions(sessions, showCwd);
			this.requestRender();
		} catch (err) {
			if (!isLatestLoad()) return;
			if (scope === "current") {
				this.currentLoading = false;
			} else {
				this.allLoading = false;
			}

			if (scope !== this.scope || this.sessionList.getSearchQuery().trim()) return;

			const message = err instanceof Error ? err.message : String(err);
			this.header.setLoading(false);
			this.header.setStatusMessage({ type: "error", message: `Failed to load sessions: ${message}` }, 4000);

			if (reason === "initial") {
				this.sessionList.setSessions([], showCwd);
			}
			this.requestRender();
		}
	}

	private toggleSortMode(): void {
		// Cycle: threaded -> recent -> relevance -> threaded
		this.sortMode = this.sortMode === "threaded" ? "recent" : this.sortMode === "recent" ? "relevance" : "threaded";
		this.header.setSortMode(this.sortMode);
		this.sessionList.setSortMode(this.sortMode);
		this.requestRender();
	}

	private toggleNameFilter(): void {
		this.nameFilter = this.nameFilter === "all" ? "named" : "all";
		this.header.setNameFilter(this.nameFilter);
		this.sessionList.setNameFilter(this.nameFilter);
		this.requestRender();
	}

	private async refreshSessionsAfterMutation(): Promise<void> {
		await this.loadScope(this.scope, "refresh");

		const query = this.sessionList.getSearchQuery();
		if (!query.trim()) return;
		if (this.searchTimer) {
			clearTimeout(this.searchTimer);
			this.searchTimer = undefined;
		}
		const seq = ++this.searchLoadSeq;
		await this.loadSearch(query, seq);
	}

	private toggleScope(): void {
		this.scope = this.scope === "current" ? "all" : "current";
		this.header.setScope(this.scope);
		const query = this.sessionList.getSearchQuery();
		if (query.trim()) this.queueSearch(query);
		else this.showScope();
	}

	/** With nothing typed, list the scope's sessions, and load them unless they are loaded or being loaded. */
	private showScope(): void {
		const all = this.scope === "all";
		const loaded = all ? this.allSessions : this.currentSessions;
		const loading = all ? this.allLoading : this.currentLoading;
		this.header.setLoading(loading);
		// Rows already there may stay until All has come, but the current folder never shows another folder's.
		if (loaded || !all) this.sessionList.setSessions(loaded ?? [], all);
		this.requestRender();
		if (!loaded && !loading) void this.loadScope(this.scope, "toggle");
	}

	showEntries(count: number): void {
		this.sessionList.showEntries(count);
	}

	getSessionList(): SessionList {
		return this.sessionList;
	}
}
