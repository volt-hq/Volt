// Only bind names supplied by the surrounding example. The SDK owns their types.
const sdk = 'import type * as SDK from "@hansjm10/volt-coding-agent";\n';
const extension = `${sdk}declare const volt: SDK.ExtensionAPI;\n`;

export const contexts = new Map([
	["extension", extension],
	["context", `${extension}declare const ctx: SDK.ExtensionContext;\n`],
	["command", `${extension}declare const ctx: SDK.ExtensionCommandContext;\n`],
	["session", `${sdk}declare const session: SDK.AgentSession;\n`],
	["host", `${sdk}declare const host: SDK.ConversationHost;\ndeclare const conversation: SDK.HostedConversation;\n`],
]);
