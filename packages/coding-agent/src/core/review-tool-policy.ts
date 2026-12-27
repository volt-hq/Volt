/** Which tools a review can be given beside its snapshot tools. */

import { PROBE_TOOL_NAME } from "./review-probe/tool.ts";
import { REVIEW_SNAPSHOT_TOOL_NAMES } from "./review-tools.ts";

/** Tools a review never uses: they read or change the live workspace, not the review's immutable snapshot. */
export const MUTABLE_WORKSPACE_REVIEW_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"video_read",
	"grep",
	"find",
	"ls",
	"edit",
	"write",
]);

/**
 * Names no review is given a tool by, whoever defines it: the workspace file tools, the names of a review's own
 * tools, and image_gen, which writes files outside the review's checkout.
 */
export const WITHHELD_REVIEW_TOOLS: ReadonlySet<string> = new Set([
	...MUTABLE_WORKSPACE_REVIEW_TOOLS,
	...REVIEW_SNAPSHOT_TOOL_NAMES,
	PROBE_TOOL_NAME,
	// A literal: review-replay.ts loads only with a streamlined review.
	"replay_regression",
	"report_review_candidates",
	"report_review_verification",
	"report_review_presentations",
	"image_gen",
]);

/** Volt's own tools that a review pass's session builds for itself. */
const NATIVE_REVIEW_TOOLS: ReadonlySet<string> = new Set([
	"bash",
	"inspect",
	"jobs",
	"lsp",
	"run_code",
	"web_fetch",
	"web_search",
]);

/**
 * Whether a review can be given the conversation's tool `name`. Its passes run in sessions of their own, which have
 * the tools extensions register and those Volt builds there; `other` is a tool only the conversation's session has,
 * such as an SDK or MCP tool.
 */
export function isReviewableTool(name: string, definedBy: "extension" | "volt" | "other"): boolean {
	if (WITHHELD_REVIEW_TOOLS.has(name)) return false;
	return definedBy === "extension" || (definedBy === "volt" && NATIVE_REVIEW_TOOLS.has(name));
}
