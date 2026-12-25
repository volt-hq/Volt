// Only bind names supplied by the surrounding example. Volt owns their types.
const sdk = 'import type * as SDK from "@hansjm10/volt-coding-agent";\n';
const extension = `${sdk}declare const volt: SDK.ExtensionAPI;\n`;
const runCode = `import type { CodeModeScriptGlobals } from "@hansjm10/volt-coding-agent/core/code-mode/script-api.js";
declare const { tools, console, text, image, store, load, ToolCallError }: CodeModeScriptGlobals;
(async function () {
`;
const ai = 'import type * as AI from "@hansjm10/volt-ai";\ndeclare const client: AI.AiClient;\n';
const aiModel = "declare const model: AI.Model<AI.Api>;\n";
const aiContext = "declare const context: AI.Context;\n";
// Not `TUI`: examples import that type by name.
const tui = 'import type * as Tui from "@hansjm10/volt-tui";\n';
const agentTool = 'import type * as AgentCore from "@hansjm10/volt-agent-core";\ndeclare const readFileTool: AgentCore.AgentTool;\n';

export const contexts = new Map([
	["extension", { prefix: extension }],
	["context", { prefix: `${extension}declare const ctx: SDK.ExtensionContext;\n` }],
	["command", { prefix: `${extension}declare const ctx: SDK.ExtensionCommandContext;\n` }],
	["session", { prefix: `${sdk}declare const session: SDK.AgentSession;\n` }],
	["host", { prefix: `${sdk}declare const host: SDK.ConversationHost;\ndeclare const conversation: SDK.HostedConversation;\n` }],
	["run_code", { prefix: runCode, suffix: "\n});\n" }],
	["ai", { prefix: ai }],
	["ai_model", { prefix: `${ai}${aiModel}` }],
	["ai_context", { prefix: `${ai}${aiContext}` }],
	["ai_request", { prefix: `${ai}${aiModel}${aiContext}` }],
	["ai_images", { prefix: `${ai}declare const model: AI.ImagesModel<AI.ImagesApi>;\n` }],
	["tui_editor", { prefix: `${tui}declare const tui: Tui.TUI;\ndeclare const editor: Tui.Editor;\n` }],
	["agent_tool", { prefix: agentTool }],
	["agent_loop", { prefix: `${agentTool}${ai}${aiModel}` }],
]);
