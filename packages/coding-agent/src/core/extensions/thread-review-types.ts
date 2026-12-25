import type { MessagePort } from "node:worker_threads";
import type { ToolExecutionMode } from "@hansjm10/volt-agent-core";
import type { ModelThinkingLevel } from "@hansjm10/volt-ai";
import type { ReviewEngineContext } from "../review-engine.ts";
import type { ToolDefinition } from "./types.ts";

export interface ReviewModel {
	provider: string;
	id: string;
}
export type ReviewTool = Pick<
	ToolDefinition,
	"name" | "label" | "description" | "parameters" | "promptSnippet" | "promptGuidelines"
> & { executionMode?: ToolExecutionMode };
export interface ReviewStart {
	kind: "review";
	port: MessagePort;
	callback: number;
	settings: unknown;
	entry: string;
	modules: ReadonlyMap<string, string>;
	agentDir: string;
	projectTrusted: boolean;
	reviewModel?: string;
	verifierModel?: string;
	contextFiles: Array<{ path: string; content: string }>;
	models: ReviewModel[];
	model?: ReviewModel;
	context: Pick<
		ReviewEngineContext,
		"cwd" | "target" | "workId" | "params" | "tools" | "previousFindings" | "followUps"
	>;
}

export type FileToolName = "read" | "grep" | "ls" | "find";
export type FileOperation = "access" | "readFile" | "isDirectory" | "exists" | "stat" | "readdir";
export type ReviewAction =
	| { op: "inspect"; checkout: number; name: FileToolName; invocation: number; id: string; args: unknown }
	| { op: "inventory" }
	| { op: "checkout" }
	| { op: "release"; checkout: number }
	| { op: "hasTextFile"; args: Parameters<ReviewEngineContext["hasTextFile"]> }
	| { op: "validate"; args: Parameters<ReviewEngineContext["validate"]> }
	| { op: "submit"; args: Parameters<ReviewEngineContext["submit"]> }
	| { op: "diff"; pass: number; ids: string[]; bytes: number }
	| { op: "coverage"; pass: number }
	| { op: "base"; pass: number; args: unknown }
	| {
			op: "open";
			session: number;
			checkout: number;
			model: ReviewModel;
			thinking?: ModelThinkingLevel;
			systemPrompt: string;
			agentsFiles: Array<{ path: string; content: string }>;
			pass?: number;
			/** The phase the session's usage is accounted as; the host makes the accounting. */
			phase?: Parameters<ReviewEngineContext["inferenceAccounting"]>[0];
			tools: ReviewTool[];
			bash: boolean;
	  }
	| { op: "name" | "prompt" | "steer"; session: number; text: string; only?: string[] }
	| { op: "abort" | "idle" | "close"; session: number };

export type ReviewChannelRequest =
	| { kind: "file"; invocation: number; method: FileOperation; path: string }
	| { kind: "action"; action: ReviewAction }
	| { kind: "execute"; session: number; index: number; id: string; args: unknown };

export type ReviewUpdate =
	| { kind: "checkpoint" | "report"; args: Parameters<ReviewEngineContext["progress"]> }
	| { kind: "output"; text: string }
	| {
			kind: "sessionEvent";
			event:
				| { type: "turn_end" }
				| { type: "tool_execution_start"; toolCallId: string; toolName: string; args: unknown }
				| { type: "tool_execution_end"; toolCallId: string; isError: boolean };
	  };
