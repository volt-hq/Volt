// Only bind names supplied by the surrounding example. Volt owns their types.
const sdk = 'import type * as SDK from "@hansjm10/volt-coding-agent";\n';
const extension = `${sdk}declare const volt: SDK.ExtensionAPI;\n`;
const runCode = `import type { CodeModeScriptGlobals } from "@hansjm10/volt-coding-agent/core/code-mode/script-api.js";
declare const { tools, console, text, image, store, load, ToolCallError }: CodeModeScriptGlobals;
(async function () {
`;

export const contexts = new Map([
	["extension", { prefix: extension }],
	["context", { prefix: `${extension}declare const ctx: SDK.ExtensionContext;\n` }],
	["command", { prefix: `${extension}declare const ctx: SDK.ExtensionCommandContext;\n` }],
	["session", { prefix: `${sdk}declare const session: SDK.AgentSession;\n` }],
	["host", { prefix: `${sdk}declare const host: SDK.ConversationHost;\ndeclare const conversation: SDK.HostedConversation;\n` }],
	["run_code", { prefix: runCode, suffix: "\n});\n" }],
]);
