/**
 * What the host tells a conversation's users on its own: an Anthropic
 * subscription login billing extra usage, and the files of the user's setup it
 * could not use (`models.json`, `mcp.json`, `settings.json`, and subagent
 * files). The live feed raises the first as a notice when the conversation
 * changes to such a model or starts a run on one; the `resources` query lists
 * them all as they hold when a local client asks. What is said of a file names
 * its path, so it never reaches the live lane, which paired devices read.
 */

import type { Api, Model } from "@hansjm10/volt-ai";
import type { AgentSession } from "../agent-session.ts";
import { stripTerminalControls } from "../ui/ansi-tokens.ts";

export const ANTHROPIC_SUBSCRIPTION_AUTH_WARNING =
	"Anthropic subscription auth is active. Third-party harness usage draws from extra usage and is billed per token, not your Claude plan limits. Manage extra usage at https://claude.ai/settings/usage.";

/** How the message starts that tells which model a conversation's log names and could not run, and what runs instead. */
export const MODEL_NOT_RESTORED = "Could not restore model";

/** How the message starts that names an MCP configuration file, or a server in one, that could not be used. */
export const MCP_JSON_ERROR = "mcp.json error:";

/** Whether `apiKey` is an Anthropic subscription (OAuth) token. */
export function isAnthropicSubscriptionAuthKey(apiKey: string | undefined): boolean {
	return typeof apiKey === "string" && apiKey.startsWith("sk-ant-oat");
}

/**
 * Whether requests with `model` draw from an Anthropic subscription's extra
 * usage, and the user did not turn the warning off: a stored OAuth login, or
 * a subscription token as the provider's key.
 */
export async function usesAnthropicSubscription(
	session: Pick<AgentSession, "settingsManager" | "modelRegistry">,
	model: Model<Api> | undefined,
): Promise<boolean> {
	if (!model || model.provider !== "anthropic") return false;
	if (session.settingsManager.getWarnings().anthropicExtraUsage === false) return false;
	if (session.modelRegistry.authStorage.get("anthropic")?.type === "oauth") return true;
	try {
		return isAnthropicSubscriptionAuthKey(await session.modelRegistry.getApiKeyForProvider(model.provider));
	} catch {
		// A credential that cannot be read now warns about nothing.
		return false;
	}
}

/** The notice for a `models.json` the model registry could not read. */
export function modelsJsonErrorText(error: string): string {
	return `models.json error: ${error}`;
}

/** What is said of a `settings.json` that could not be read, in a notice and by a start without one. */
export function settingsJsonErrorText(error: Error): string {
	return stripTerminalControls(`settings.json error: ${error.message}`);
}

/** The notices for the settings, MCP and subagent files that the session could not use: each its reason and its path. */
export function setupFileErrorTexts(
	session: Pick<AgentSession, "settingsManager" | "resourceLoader" | "getMcpDiagnostics">,
): string[] {
	const settings = (["global", "project"] as const).flatMap((scope) => {
		const error = session.settingsManager.getLoadError(scope);
		return error === null ? [] : [settingsJsonErrorText(error)];
	});
	const named = (kind: string, { message, path }: { message: string; path?: string }): string =>
		stripTerminalControls(`${kind} ${message}${path === undefined ? "" : `\n\nFile: ${path}`}`);
	return [
		...settings,
		...session
			.getMcpDiagnostics()
			.filter(({ severity }) => severity === "error")
			.map((diagnostic) => named(MCP_JSON_ERROR, diagnostic)),
		...session.resourceLoader
			.getSubagents()
			.diagnostics.map((diagnostic) => named("Subagent file error:", diagnostic)),
	];
}
