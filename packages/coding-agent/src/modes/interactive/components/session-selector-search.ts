import { rankSessions } from "../../../core/session-search.ts";

/** What a session search reads of a session. */
export interface SearchableSession {
	readonly id: string;
	readonly name?: string;
	readonly firstMessage: string;
	/** The session's working directory; empty when unknown. */
	readonly cwd: string;
	readonly modified: Date;
}

export type SortMode = "threaded" | "recent" | "relevance";

export type NameFilter = "all" | "named";

export function hasSessionName(session: SearchableSession): boolean {
	return Boolean(session.name?.trim());
}

function matchesNameFilter(session: SearchableSession, filter: NameFilter): boolean {
	if (filter === "all") return true;
	return hasSessionName(session);
}

export function filterAndSortSessions<T extends SearchableSession>(
	sessions: readonly T[],
	query: string,
	sortMode: SortMode,
	nameFilter: NameFilter = "all",
): T[] {
	const nameFiltered =
		nameFilter === "all" ? [...sessions] : sessions.filter((session) => matchesNameFilter(session, nameFilter));
	if (!query.trim()) return nameFiltered;

	const found = rankSessions(nameFiltered, query, (session) => ({
		id: session.id,
		name: session.name ?? "",
		messages: session.firstMessage,
		cwd: session.cwd,
		modified: session.modified,
	})).map((hit) => hit.session);
	return sortMode === "recent"
		? found.sort((left, right) => right.modified.getTime() - left.modified.getTime())
		: found;
}
