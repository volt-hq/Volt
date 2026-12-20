/** Tools a review never uses: they read or change the live workspace, not the review's immutable snapshot. */
export const MUTABLE_WORKSPACE_REVIEW_TOOLS: ReadonlySet<string> = new Set([
	"read",
	"grep",
	"find",
	"ls",
	"edit",
	"write",
]);
