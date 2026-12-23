export {
	createMcpTool,
	createMcpToolDefinition,
	type McpGatewayToolDetails,
	type McpGatewayToolInput,
	type McpGatewayToolOptions,
} from "../mcp/gateway-tool.ts";
export { SUBAGENT_REGISTRY_TOOL_NAME } from "../subagents/tool-names.ts";
export {
	type BashOperations,
	type BashScratchDirectories,
	type BashSpawnContext,
	type BashSpawnHook,
	type BashToolDetails,
	type BashToolInput,
	type BashToolOptions,
	createBashTool,
	createBashToolDefinition,
	createLocalBashOperations,
} from "./bash.ts";
export type { ToolDiagnosticsProvider, ToolMutationBaseline } from "./diagnostics-provider.ts";
export {
	createEditTool,
	createEditToolDefinition,
	type EditOperations,
	type EditToolDetails,
	type EditToolInput,
	type EditToolOptions,
} from "./edit.ts";
export { withFileMutationQueue } from "./file-mutation-queue.ts";
export {
	createFindTool,
	createFindToolDefinition,
	type FindOperations,
	type FindToolDetails,
	type FindToolInput,
	type FindToolOptions,
} from "./find.ts";
export {
	createGrepTool,
	createGrepToolDefinition,
	type GrepOperations,
	type GrepToolDetails,
	type GrepToolInput,
	type GrepToolOptions,
} from "./grep.ts";
export {
	createImageGenTool,
	createImageGenToolDefinition,
	type ImageGenFetcher,
	type ImageGenModelContext,
	type ImageGenModelContextProvider,
	type ImageGenRecentImagesProvider,
	type ImageGenReferenceFileHandle,
	type ImageGenReferenceFileOperations,
	type ImageGenToolDetails,
	type ImageGenToolInput,
	type ImageGenToolOptions,
	isCodexImageGenerationModel,
} from "./image-gen.ts";
export {
	createInspectionTool,
	createInspectionToolDefinition,
	createLocalInspectionOperations,
	INSPECTION_OPERATIONS,
	type InspectionOperation,
	type InspectionOperations,
	type InspectionToolDetails,
	type InspectionToolInput,
	type InspectionToolOptions,
	type ResolvedInspectionCommand,
	resolveInspectionCommand,
} from "./inspect.ts";
export {
	createJobsTool,
	createJobsToolDefinition,
	type JobsToolDetails,
	type JobsToolInput,
	type JobsToolOptions,
} from "./jobs.ts";
export {
	createLsTool,
	createLsToolDefinition,
	type LsOperations,
	type LsToolDetails,
	type LsToolInput,
	type LsToolOptions,
} from "./ls.ts";
export {
	createLspTool,
	createLspToolDefinition,
	type LspAction,
	type LspNavigationProvider,
	type LspToolDetails,
	type LspToolInput,
	type LspToolOptions,
} from "./lsp.ts";
export {
	createReadTool,
	createReadToolDefinition,
	type ReadOperations,
	type ReadToolDetails,
	type ReadToolInput,
	type ReadToolOptions,
} from "./read.ts";
export {
	createRequestUserInputTool,
	createRequestUserInputToolDefinition,
	type RequestUserInputToolDetails,
	type RequestUserInputToolInput,
	type RequestUserInputToolOptions,
} from "./request-user-input.ts";
export {
	createRunCodeTool,
	createRunCodeToolDefinition,
	describeRunCode,
	type RunCodeCallDetails,
	type RunCodeDetails,
	type RunCodeProgress,
	type RunCodeProgressCall,
	type RunCodeToolDetails,
	type RunCodeToolInput,
	type RunCodeToolOptions,
} from "./run-code.ts";
export {
	createSubagentRegistryTool,
	createSubagentRegistryToolDefinition,
	createSubagentTool,
	createSubagentToolDefinition,
	DEFAULT_SUBAGENT_AGGREGATE_OUTPUT_MAX_BYTES,
	DEFAULT_SUBAGENT_CHAIN_MAX_STEPS,
	DEFAULT_SUBAGENT_OUTPUT_MAX_BYTES,
	DEFAULT_SUBAGENT_PARALLEL_MAX_CONCURRENCY,
	DEFAULT_SUBAGENT_PARALLEL_MAX_TASKS,
	type SubagentRegistryToolInput,
	type SubagentRegistryToolOptions,
	type SubagentToolAgentDetails,
	type SubagentToolDetails,
	type SubagentToolErrorDetails,
	type SubagentToolInput,
	type SubagentToolManager,
	type SubagentToolMode,
	type SubagentToolOptions,
	type SubagentToolOutputDetails,
	type SubagentToolTaskDetails,
	type SubagentToolTaskInput,
	type SubagentToolUsageDetails,
} from "./subagent.ts";
export {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	type TruncationOptions,
	type TruncationResult,
	truncateHead,
	truncateLine,
	truncateTail,
} from "./truncate.ts";
export {
	createDefaultWebFetchOperations,
	createWebFetchTool,
	createWebFetchToolDefinition,
	type DefaultWebFetchOperationsOptions,
	type ExtractedHtml,
	extractHtml,
	extractUrls,
	htmlToText,
	normalizeFetchUrl,
	type WebFetchDownloadTruncation,
	type WebFetchFetcher,
	type WebFetchHostResolver,
	type WebFetchOperations,
	type WebFetchRequest,
	type WebFetchResponse,
	type WebFetchToolDetails,
	type WebFetchToolInput,
	type WebFetchToolOptions,
	type WebFetchUrlPolicy,
	type WebFetchUrlSource,
} from "./web-fetch.ts";
export {
	BRAVE_SEARCH_AUTH_PROVIDER,
	createDefaultWebSearchOperations,
	createWebSearchTool,
	createWebSearchToolDefinition,
	type DefaultWebSearchOperationsOptions,
	type WebSearchFetcher,
	type WebSearchModelContext,
	type WebSearchModelContextProvider,
	type WebSearchOperations,
	type WebSearchRequest,
	type WebSearchResponse,
	type WebSearchResult,
	type WebSearchToolDetails,
	type WebSearchToolInput,
	type WebSearchToolOptions,
} from "./web-search.ts";
export {
	cleanProviderContent,
	FALLBACK_MAX_LINES,
	MAX_SNIPPET_CHARS,
	parseProviderContent,
} from "./web-search-extract.ts";
export {
	createWorktreeTool,
	createWorktreeToolDefinition,
	type WorktreeToolDetails,
	type WorktreeToolHost,
	type WorktreeToolInput,
	type WorktreeToolOptions,
} from "./worktree.ts";
export {
	createWriteTool,
	createWriteToolDefinition,
	type WriteOperations,
	type WriteToolDetails,
	type WriteToolInput,
	type WriteToolOptions,
} from "./write.ts";

import type { AgentTool } from "@hansjm10/volt-agent-core";
import type { ToolDefinition } from "../extensions/types.ts";
import { createMcpToolDefinition, type McpGatewayToolOptions } from "../mcp/gateway-tool.ts";
import { SUBAGENT_REGISTRY_TOOL_NAME } from "../subagents/tool-names.ts";
import { type BashToolOptions, createBashTool, createBashToolDefinition } from "./bash.ts";
import { createDisplayImageToolDefinition, type DisplayImageToolOptions } from "./display-image.ts";
import { createEditTool, createEditToolDefinition, type EditToolOptions } from "./edit.ts";
import { createFindTool, createFindToolDefinition, type FindToolOptions } from "./find.ts";
import { createGrepTool, createGrepToolDefinition, type GrepToolOptions } from "./grep.ts";
import { createImageGenToolDefinition, type ImageGenToolOptions } from "./image-gen.ts";
import { createInspectionTool, createInspectionToolDefinition, type InspectionToolOptions } from "./inspect.ts";
import { createJobsToolDefinition, type JobsToolOptions } from "./jobs.ts";
import { createLsTool, createLsToolDefinition, type LsToolOptions } from "./ls.ts";
import { createLspToolDefinition, type LspToolOptions } from "./lsp.ts";
import { createReadTool, createReadToolDefinition, type ReadToolOptions } from "./read.ts";
import { createRequestUserInputToolDefinition, type RequestUserInputToolOptions } from "./request-user-input.ts";
import { createRunCodeToolDefinition, type RunCodeToolOptions } from "./run-code.ts";
import {
	createSubagentRegistryToolDefinition,
	createSubagentToolDefinition,
	type SubagentRegistryToolOptions,
	type SubagentToolOptions,
} from "./subagent.ts";
import { createWebFetchTool, createWebFetchToolDefinition, type WebFetchToolOptions } from "./web-fetch.ts";
import { createWebSearchTool, createWebSearchToolDefinition, type WebSearchToolOptions } from "./web-search.ts";
import { createWorktreeToolDefinition, type WorktreeToolOptions } from "./worktree.ts";
import { createWriteTool, createWriteToolDefinition, type WriteToolOptions } from "./write.ts";

export type Tool = AgentTool<any, any>;
export type ToolDef = ToolDefinition<any, any>;
export type CoreToolName =
	| "read"
	| "bash"
	| "edit"
	| "write"
	| "image_gen"
	| "display_image"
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
export const DEFAULT_ACTIVE_TOOL_NAMES: readonly CoreToolName[] = [
	"request_user_input",
	"jobs",
	"read",
	"bash",
	"edit",
	"write",
	"image_gen",
	"display_image",
	"web_search",
	"web_fetch",
	"worktree",
];
export const READ_ONLY_TOOL_NAMES: readonly CoreToolName[] = [
	"read",
	"web_search",
	"web_fetch",
	"grep",
	"find",
	"ls",
	"inspect",
];
export const allToolNames: Set<ToolName> = new Set([
	"request_user_input",
	"jobs",
	"read",
	"bash",
	"edit",
	"write",
	"image_gen",
	"display_image",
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

export interface ToolsOptions {
	requestUserInput?: RequestUserInputToolOptions;
	jobs?: JobsToolOptions;
	read?: ReadToolOptions;
	bash?: BashToolOptions;
	write?: WriteToolOptions;
	edit?: EditToolOptions;
	webSearch?: WebSearchToolOptions;
	webFetch?: WebFetchToolOptions;
	grep?: GrepToolOptions;
	find?: FindToolOptions;
	ls?: LsToolOptions;
	inspect?: InspectionToolOptions;
	imageGen?: ImageGenToolOptions;
	displayImage?: DisplayImageToolOptions;
	lsp?: LspToolOptions;
	subagent?: SubagentToolOptions;
	subagentRegistry?: SubagentRegistryToolOptions;
	mcp?: McpGatewayToolOptions;
	runCode?: RunCodeToolOptions;
	worktree?: WorktreeToolOptions;
}

export function createAllToolDefinitions(
	cwd: string,
	options?: ToolsOptions,
): Record<CoreToolName, ToolDef> &
	Partial<Record<"subagent" | typeof SUBAGENT_REGISTRY_TOOL_NAME | "mcp" | "run_code", ToolDef>> {
	return {
		request_user_input: createRequestUserInputToolDefinition(options?.requestUserInput),
		jobs: createJobsToolDefinition(options?.jobs),
		read: createReadToolDefinition(cwd, options?.read),
		bash: createBashToolDefinition(cwd, options?.bash),
		edit: createEditToolDefinition(cwd, options?.edit),
		write: createWriteToolDefinition(cwd, options?.write),
		image_gen: createImageGenToolDefinition(cwd, options?.imageGen),
		display_image: createDisplayImageToolDefinition(cwd, options?.displayImage),
		web_search: createWebSearchToolDefinition(cwd, options?.webSearch),
		web_fetch: createWebFetchToolDefinition(cwd, options?.webFetch),
		grep: createGrepToolDefinition(cwd, options?.grep),
		find: createFindToolDefinition(cwd, options?.find),
		ls: createLsToolDefinition(cwd, options?.ls),
		inspect: createInspectionToolDefinition(cwd, options?.inspect),
		lsp: createLspToolDefinition(cwd, options?.lsp),
		worktree: createWorktreeToolDefinition(options?.worktree),
		...(options?.subagent ? { subagent: createSubagentToolDefinition(options.subagent) } : {}),
		...(options?.subagentRegistry
			? { [SUBAGENT_REGISTRY_TOOL_NAME]: createSubagentRegistryToolDefinition(options.subagentRegistry) }
			: {}),
		...(options?.mcp ? { mcp: createMcpToolDefinition(options.mcp) } : {}),
		...(options?.runCode ? { run_code: createRunCodeToolDefinition(options.runCode) } : {}),
	};
}

export function createCodingTools(cwd: string, options?: ToolsOptions): Tool[] {
	return [
		createReadTool(cwd, options?.read),
		createBashTool(cwd, options?.bash),
		createEditTool(cwd, options?.edit),
		createWriteTool(cwd, options?.write),
		createWebSearchTool(cwd, options?.webSearch),
		createWebFetchTool(cwd, options?.webFetch),
	];
}

export function createReadOnlyTools(cwd: string, options?: ToolsOptions): Tool[] {
	return [
		createReadTool(cwd, options?.read),
		createWebSearchTool(cwd, options?.webSearch),
		createWebFetchTool(cwd, options?.webFetch),
		createGrepTool(cwd, options?.grep),
		createFindTool(cwd, options?.find),
		createLsTool(cwd, options?.ls),
		createInspectionTool(cwd, options?.inspect),
	];
}
