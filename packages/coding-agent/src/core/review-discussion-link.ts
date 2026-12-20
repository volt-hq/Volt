import type { RpcReviewDiscussionLink } from "@hansjm10/volt-protocol";
import type { ReviewDiscussionLink } from "./review-log-state.ts";
import type { SessionReference } from "./session-manager.ts";
import { acquireSharedSQLiteSessionStore } from "./session-store/client.ts";

/** Discussion child `sessionId`'s link as clients see it. */
export function projectReviewDiscussionLink(
	link: Omit<ReviewDiscussionLink, "contextSnapshot">,
	sessionId: string,
): RpcReviewDiscussionLink {
	return {
		discussionId: link.discussionId,
		runId: link.runId,
		findingId: link.findingId,
		sourceSessionId: link.source.sessionId,
		sessionId,
	};
}

/**
 * The discussion link of stored session `ref`, when its discussion's source
 * records it as a child: read from the store's derived index, without
 * loading either log.
 */
export async function getReviewDiscussionLink(ref: SessionReference): Promise<RpcReviewDiscussionLink | undefined> {
	const lease = await acquireSharedSQLiteSessionStore(ref.sessionDirectory);
	try {
		if (lease.client.info.storeId !== ref.storeId) throw new Error("Review store identity changed");
		const child = await lease.client.findReviewDiscussionChild({
			sessionId: ref.sessionId,
			sessionGeneration: ref.sessionGeneration,
		});
		return child ? projectReviewDiscussionLink(child, child.child.sessionId) : undefined;
	} finally {
		await lease.release();
	}
}
