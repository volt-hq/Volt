/** The names of Volt's built-in tools, apart from `index.ts` so that naming a tool does not load every tool. */

import { SUBAGENT_REGISTRY_TOOL_NAME } from "../subagents/tool-names.ts";

export type CoreToolName =
	| "read"
	| "bash"
	| "edit"
	| "write"
	| "image_gen"
	| "display_image"
	| "present"
	| "video_read"
	| "web_search"
	| "web_fetch"
	| "grep"
	| "find"
	| "ls"
	| "inspect"
	| "lsp"
	| "jobs"
	| "request_user_input"
	| "worktree";
export type ToolName = CoreToolName | "subagent" | typeof SUBAGENT_REGISTRY_TOOL_NAME | "mcp" | "run_code";
export const allToolNames: Set<ToolName> = new Set([
	"request_user_input",
	"jobs",
	"read",
	"bash",
	"edit",
	"write",
	"image_gen",
	"display_image",
	"present",
	"video_read",
	"web_search",
	"web_fetch",
	"grep",
	"find",
	"ls",
	"inspect",
	"lsp",
	"subagent",
	SUBAGENT_REGISTRY_TOOL_NAME,
	"mcp",
	"run_code",
	"worktree",
]);
