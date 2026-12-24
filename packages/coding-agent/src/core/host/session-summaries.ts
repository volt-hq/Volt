/**
 * Summaries of stored sessions: a workspace's, or every one of the
 * conversation's store, possibly matching a search, with a live
 * conversation's own summary taken from its open log.
 */

import type { RpcReviewDiscussionLink } from "@hansjm10/volt-protocol";
import type { RpcGitContext } from "@hansjm10/volt-protocol/git-context";
import { canonicalizePath, resolvePath } from "../../utils/paths.ts";
import type { AgentSession } from "../agent-session.ts";
import { getReviewDiscussionLink, projectReviewDiscussionLink } from "../review-discussion-link.ts";
import { type SessionInfo, SessionManager, type SessionOrigin } from "../session-manager.ts";

export interface WorkspaceSessionSummary {
	reviewDiscussion?: RpcReviewDiscussionLink;
	sessionId: string;
	sessionName?: string;
	createdAt: string;
	modifiedAt: string;
	messageCount: number;
	firstMessage: string;
	current: boolean;
	cwd: string;
	/** "subagent" when this session was created for a delegated subagent run. */
	origin?: SessionOrigin;
	/** First host-observed path-free Git state for this session. */
	startingGitContext?: RpcGitContext | null;
	/** The session this one was started from. */
	parentSessionId?: string;
	/** The session directory the session is stored in; absent for a session that is not stored. */
	sessionDir?: string;
}

/** Which stored sessions a listing reads: the workspace's or every one of the store, possibly searched. */
export interface SessionListingOptions {
	readonly scope?: "workspace" | "all";
	readonly search?: string;
}

/** Which rows of a listing a page holds: those from `start` on, at most `limit` of them. */
export interface SessionPageRange {
	readonly start: number;
	readonly limit?: number;
}

/** One page of a listing, and whether more rows follow it. */
export interface SessionPage<Row> {
	readonly sessions: Row[];
	readonly hasMore: boolean;
}

/** The page `range` names of the ordered `rows`; one past their end is empty. */
export function cutSessionPage<Row>(rows: readonly Row[], { start, limit }: SessionPageRange): SessionPage<Row> {
	const end = limit === undefined ? rows.length : start + limit;
	return { sessions: rows.slice(start, end), hasMore: end < rows.length };
}

export function sameFilesystemLocation(left: string, right: string): boolean {
	return canonicalizePath(resolvePath(left)) === canonicalizePath(resolvePath(right));
}

function toSessionTimestamp(value: string | undefined): string {
	if (!value) {
		return new Date(0).toISOString();
	}
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function sessionInfoToSummary(info: SessionInfo, currentSessionId: string): WorkspaceSessionSummary {
	return {
		sessionId: info.id,
		sessionName: info.name,
		createdAt: info.created.toISOString(),
		modifiedAt: info.modified.toISOString(),
		messageCount: info.messageCount,
		firstMessage: info.firstMessage,
		current: info.id === currentSessionId,
		cwd: info.cwd,
		origin: info.origin,
		...(info.startingGitContext === undefined ? {} : { startingGitContext: info.startingGitContext }),
		...(info.parentSessionRef === undefined ? {} : { parentSessionId: info.parentSessionRef.sessionId }),
		sessionDir: info.ref.sessionDirectory,
	};
}

/** The open session's summary, read from its log's cached projection. */
export function summarizeOpenSession(session: AgentSession, cwd: string): WorkspaceSessionSummary {
	const header = session.sessionManager.getHeader();
	const startingGitContext = session.sessionManager.getStartingGitContext();
	const summary = session.sessionManager.getSessionEntrySummary();
	const discussion = session.sessionManager.getReviewDiscussion();
	const sessionDir = session.sessionManager.isPersisted() ? session.sessionManager.getSessionDir() : undefined;
	return {
		...(discussion ? { reviewDiscussion: projectReviewDiscussionLink(discussion, session.sessionId) } : {}),
		sessionId: session.sessionId,
		sessionName: session.sessionName,
		createdAt: toSessionTimestamp(header?.timestamp),
		modifiedAt:
			typeof summary.lastActivityTime === "number" && summary.lastActivityTime > 0
				? new Date(summary.lastActivityTime).toISOString()
				: toSessionTimestamp(header?.timestamp),
		messageCount: summary.messageCount,
		firstMessage: summary.firstMessage,
		current: true,
		cwd: header?.cwd ?? cwd,
		origin: header?.origin,
		...(startingGitContext === undefined ? {} : { startingGitContext }),
		...(header?.parentSession === undefined ? {} : { parentSessionId: header.parentSession.sessionId }),
		...(sessionDir ? { sessionDir } : {}),
	};
}

/**
 * A page of the stored sessions of `cwd`'s workspace, with the open session's
 * live summary in place of its stored one, or first when it is not listed.
 * Only the page's review links are looked up.
 */
export async function listWorkspaceSessions(
	session: AgentSession,
	cwd: string,
	range: SessionPageRange,
): Promise<SessionPage<WorkspaceSessionSummary>> {
	const current = summarizeOpenSession(session, cwd);
	const infos = (await SessionManager.list(cwd, session.sessionManager.getSessionDir())).filter(
		(info) => !info.cwd || sameFilesystemLocation(info.cwd, cwd),
	);
	const rows = infos.map((info) => (info.id === current.sessionId ? current : info));
	if (!rows.includes(current)) rows.unshift(current);
	const page = cutSessionPage(rows, range);
	const sessions = await Promise.all(
		page.sessions.map(async (row) => {
			if ("sessionId" in row) return row;
			const reviewDiscussion = await getReviewDiscussionLink(row.ref);
			return {
				...sessionInfoToSummary(row, session.sessionId),
				...(reviewDiscussion ? { reviewDiscussion } : {}),
			};
		}),
	);
	return { sessions, hasMore: page.hasMore };
}

/**
 * A page of the stored sessions as `options` select them: the workspace's (`listWorkspaceSessions`
 * without a search), or every one of the conversation's store, as the session
 * picker lists them. A search keeps the sessions whose text matches it. The
 * open session's live summary replaces its stored one.
 */
export async function listSessionSummaries(
	session: AgentSession,
	cwd: string,
	range: SessionPageRange,
	options: SessionListingOptions = {},
): Promise<SessionPage<WorkspaceSessionSummary>> {
	const { scope = "workspace", search } = options;
	if (scope === "workspace" && search === undefined) return listWorkspaceSessions(session, cwd, range);
	// An in-memory session has no directory: it lists the default store.
	const sessionDir = session.sessionManager.getSessionDir() || undefined;
	let infos: SessionInfo[];
	if (scope === "workspace") {
		infos = (await SessionManager.search(cwd, search ?? "", sessionDir)).filter(
			(info) => !info.cwd || sameFilesystemLocation(info.cwd, cwd),
		);
	} else if (search === undefined) {
		infos = await SessionManager.listAll(sessionDir);
	} else {
		infos = await SessionManager.searchAll(search, sessionDir);
	}
	const current = summarizeOpenSession(session, cwd);
	const page = cutSessionPage(infos, range);
	return {
		sessions: page.sessions.map((info) =>
			info.id === current.sessionId ? current : sessionInfoToSummary(info, session.sessionId),
		),
		hasMore: page.hasMore,
	};
}
