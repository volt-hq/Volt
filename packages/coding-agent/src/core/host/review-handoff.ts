/**
 * A durable review run handed to a new conversation: a review fix of all or
 * some findings (`review_open_session` and opening finished `review` work).
 * The new conversation's log is written before it opens: the worktree the
 * review reviewed, if any, its copy of the run, the review message, and the
 * run's acknowledgement. A fix of every finding also
 * acknowledges the run in the source, through the source conversation while
 * it is still open, once the new one opened and before the client leaves the
 * source. The source's log is never reopened by a second writer.
 */

import type { SessionIntentResult } from "../extensions/types.ts";
import { createReviewSeedMessage, REVIEW_FIX_GUIDANCE } from "../review-presentation.ts";
import {
	acknowledgeReviewRun,
	appendReviewRun,
	getCanonicalReviewRun,
	type HydratedReviewRunRecord,
} from "../review-state.ts";
import type { SessionManager } from "../session-manager.ts";
import type { SessionWriter } from "../session-writer.ts";
import { WORK_DIRECTORY_ENTRY_TYPE } from "../work-directory.ts";
import type { ConversationHost } from "./conversation-host.ts";
import type { HostedConversation } from "./hosted-conversation.ts";
import { openNewSession } from "./session-intents.ts";
import type { HostClient } from "./targets.ts";

export interface ReviewHandoff {
	/** Writes the new conversation's log before it opens. */
	setup(writer: SessionWriter): Promise<void>;
	/** Writes through the still-open source once the new conversation opened. */
	beforeMove(source: HostedConversation): Promise<void>;
}

/**
 * A review fix: the new conversation holds the run, the review message with
 * the selected findings (all when `findingIds` is undefined), and the run's
 * acknowledgement, which keeps the source's time when it has one. Selecting
 * every finding acknowledges the run in the source at the same time.
 */
export function createReviewFixHandoff(
	record: HydratedReviewRunRecord,
	findingIds: readonly string[] | undefined,
): ReviewHandoff {
	const message = createReviewSeedMessage(record, findingIds);
	let acknowledgedAt: number | undefined;
	return {
		async setup(writer) {
			// The fix works where the review was: the worktree it reviewed, which the conversation moves into as it opens.
			if (record.workDirectory !== undefined) {
				await writer.appendCustomEntry(WORK_DIRECTORY_ENTRY_TYPE, { ...record.workDirectory });
			}
			await appendReviewRun(writer, record);
			await writer.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
			// Keep the implementation workflow out of the displayed report, including its expanded view.
			if (message.details.findings.length > 0) {
				await writer.appendCustomMessageEntry("review-fix-context", REVIEW_FIX_GUIDANCE, false);
			}
			acknowledgedAt = (await acknowledgeReviewRun(writer, record.runId, record.acknowledgedAt ?? Date.now()))
				.acknowledgedAt;
		},
		async beforeMove(source) {
			if (findingIds !== undefined) return;
			if (acknowledgedAt === undefined) throw new Error("Review session was opened without acknowledgment");
			await acknowledgeReviewRun(source.session.sessionWriter, record.runId, acknowledgedAt);
		},
	};
}

/**
 * Fix the findings of durable review run `runId` of the conversation
 * `client` is on, whose log `sessionManager` reads (all findings when
 * `findingIds` is undefined): open a new conversation seeded with them and
 * move the client there.
 */
export async function openReviewFindings(
	target: { readonly host: ConversationHost; readonly client: HostClient; readonly sessionManager: SessionManager },
	runId: string,
	findingIds: readonly string[] | undefined,
	assertCurrent?: () => void,
): Promise<SessionIntentResult> {
	const { host, client, sessionManager } = target;
	const record = await getCanonicalReviewRun(sessionManager, runId);
	assertCurrent?.();
	if (!record) throw new Error(`Unknown durable review run: ${runId}`);
	const result = record.result;
	if (!result) throw new Error(`Review run has no findings result: ${runId}`);
	const unknownIds = [...new Set(findingIds ?? [])].filter(
		(findingId) => !result.findings.some((finding) => finding.id === findingId),
	);
	if (unknownIds.length > 0) throw new Error(`Unknown finding ids: ${unknownIds.join(", ")}`);
	const handoff = createReviewFixHandoff(record, findingIds);
	return await openNewSession(host, client, {
		setup: (writer) => handoff.setup(writer),
		beforeMove: (moving) => handoff.beforeMove(moving),
		...(assertCurrent === undefined ? {} : { assertConversationGenerationCurrent: assertCurrent }),
	});
}
