import type { JsonObject } from "@hansjm10/volt-ai";
import type {
	BashToolInput,
	EditToolInput,
	FindToolInput,
	GrepToolInput,
	ImageGenToolInput,
	InspectionToolInput,
	LspToolInput,
	LsToolInput,
	ReadToolInput,
	WebFetchToolInput,
	WebSearchToolInput,
	WriteToolInput,
} from "../tools/index.ts";
import type { BindableBuiltinToolName } from "./bindings.ts";
import type { CodeModeImageRef } from "./images.ts";
import type { CodeModeCallErrorKind, CodeModeCallErrorReason } from "./runtime.ts";

interface BuiltinInputs {
	read: ReadToolInput;
	grep: GrepToolInput;
	find: FindToolInput;
	ls: LsToolInput;
	web_search: WebSearchToolInput;
	web_fetch: WebFetchToolInput;
	inspect: InspectionToolInput;
	lsp: LspToolInput;
	edit: EditToolInput;
	write: WriteToolInput;
	bash: BashToolInput & { background?: false };
	image_gen: ImageGenToolInput;
}

export interface CodeModeBashResult {
	output: string;
	exitCode: number | null;
	truncated: boolean;
	fullOutputPath?: string;
}

export interface CodeModeMcpResult {
	text: string;
	structured?: unknown;
	images: CodeModeImageRef[];
}

/** The projection returns text if a result hook leaves no image, even for image_gen. */
export type CodeModeToolValue<Name extends BindableBuiltinToolName = BindableBuiltinToolName> = Name extends "bash"
	? CodeModeBashResult
	: Name extends "read" | "image_gen"
		? string | CodeModeImageRef
		: string;

// The prelude supplies {} for omitted arguments. Only schemas accepting {} allow that call.
type Binding<Input, Result> = Record<never, never> extends Input
	? (args?: Input) => Promise<Result>
	: (args: Input) => Promise<Result>;

type BuiltinBindings = {
	[Name in BindableBuiltinToolName]: Binding<BuiltinInputs[Name], CodeModeToolValue<Name>>;
};

/** Static surface for script examples, not a session grant. MCP names and schemas depend on discovery. */
export interface CodeModeScriptGlobals {
	tools: BuiltinBindings & {
		mcp: Record<string, Record<string, (args?: JsonObject) => Promise<CodeModeMcpResult>>>;
	};
	console: Record<"log" | "info" | "debug" | "warn" | "error", (...values: unknown[]) => void>;
	text(value: unknown): void;
	image(ref: CodeModeImageRef): void;
	store(key: string, value: unknown): void;
	load(key: string): unknown;
	ToolCallError: new (
		message: string,
		tool: string,
		kind: CodeModeCallErrorKind,
		reason?: CodeModeCallErrorReason,
	) => Error & {
		tool: string;
		kind: CodeModeCallErrorKind;
		reason?: CodeModeCallErrorReason;
	};
}
