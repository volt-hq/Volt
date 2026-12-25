/**
 * What a host that serves a terminal and the terminal both read of a branch,
 * so they cannot disagree: where its transcript starts, and what `/tree`
 * shows and searches of an entry's text. The terminal loads this module, so
 * it imports types only.
 */

import type { FoldEntry } from "@hansjm10/volt-protocol";

/** Where the transcript of a branch starts, as indexes into the branch. */
export interface TranscriptStart {
	/** The newest compaction; -1 without one. */
	readonly compaction: number;
	/** The first entry the transcript shows as the branch holds them: the first one the compaction kept, else itself; 0 without one. */
	readonly firstKept: number;
}

/** Where the transcript of `branch` (root first) starts: at its newest compaction, with the entries it kept. */
export function transcriptStart(branch: readonly FoldEntry[]): TranscriptStart {
	const compaction = branch.findLastIndex((entry) => entry.type === "compaction");
	const entry = branch[compaction];
	if (entry?.type !== "compaction") return { compaction: -1, firstKept: 0 };
	const firstKeptId = entry.payload?.firstKeptEntryId;
	const firstKept = firstKeptId === undefined ? -1 : branch.findIndex(({ id }) => id === firstKeptId);
	return { compaction, firstKept: firstKept === -1 || firstKept > compaction ? compaction : firstKept };
}

/** Most characters of an entry's text `/tree` shows and searches. */
const ENTRY_TREE_TEXT_MAX_CHARS = 200;

/** The text of an entry's `content` as `/tree` shows and searches it: its text blocks joined, cut to their start. */
export function entryTreeText(content: unknown): string {
	if (typeof content === "string") return content.slice(0, ENTRY_TREE_TEXT_MAX_CHARS);
	if (!Array.isArray(content)) return "";
	let text = "";
	for (const block of content) {
		if (typeof block === "object" && block !== null && "type" in block && block.type === "text") {
			text += (block as { text: string }).text;
			if (text.length >= ENTRY_TREE_TEXT_MAX_CHARS) return text.slice(0, ENTRY_TREE_TEXT_MAX_CHARS);
		}
	}
	return text;
}
