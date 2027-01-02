/**
 * The agent options the CLI's arguments make: the session options a
 * conversation is created with (the in-process modes' factory and a
 * conversation worker's both build them here).
 */

import { modelsAreEqual } from "@hansjm10/volt-ai";
import type { AgentSessionDiagnostic } from "../core/agent-session-services.ts";
import type { ModelRegistry } from "../core/model-registry.ts";
import { resolveCliModel, type ScopedModel } from "../core/model-resolver.ts";
import type { CreateAgentSessionOptions } from "../core/sdk.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import type { Args } from "./args.ts";

export { resolveCliPaths } from "./worker-options.ts";

/** The CLI arguments a conversation's session options come from. */
export type SessionOptionArgs = Pick<
	Args,
	| "provider"
	| "model"
	| "apiKey"
	| "thinking"
	| "plan"
	| "tools"
	| "noTools"
	| "noBuiltinTools"
	| "excludeTools"
	| "allowUnlistedExtensionTools"
>;

/** The session options `args` asks for, resolved against a conversation's models and settings. */
export function buildSessionOptions(
	args: SessionOptionArgs,
	scopedModels: ScopedModel[],
	hasExistingSession: boolean,
	modelRegistry: ModelRegistry,
	settingsManager: SettingsManager,
): {
	options: CreateAgentSessionOptions;
	diagnostics: AgentSessionDiagnostic[];
} {
	const options: CreateAgentSessionOptions = {};
	const diagnostics: AgentSessionDiagnostic[] = [];

	// Model from CLI
	// - supports --provider <name> --model <pattern>
	// - supports --model <provider>/<pattern>
	if (args.model) {
		const resolved = resolveCliModel({
			cliProvider: args.provider,
			cliModel: args.model,
			cliThinking: args.thinking,
			hasCliApiKey: args.apiKey !== undefined,
			modelRegistry,
		});
		if (resolved.warning) {
			diagnostics.push({ type: "warning", message: resolved.warning });
		}
		if (resolved.error) {
			diagnostics.push({ type: "error", message: resolved.error });
		}
		if (resolved.model) {
			options.model = resolved.model;
			// Allow "--model <pattern>:<thinking>" as a shorthand.
			// Explicit --thinking still takes precedence (applied later).
			if (!args.thinking && resolved.thinkingLevel) {
				options.thinkingLevel = resolved.thinkingLevel;
			}
		}
	}

	if (!options.model && scopedModels.length > 0 && !hasExistingSession) {
		// Check if saved default is in scoped models - use it if so, otherwise first scoped model
		const savedProvider = settingsManager.getDefaultProvider();
		const savedModelId = settingsManager.getDefaultModel();
		const savedModel = savedProvider && savedModelId ? modelRegistry.find(savedProvider, savedModelId) : undefined;
		const savedInScope = savedModel ? scopedModels.find((sm) => modelsAreEqual(sm.model, savedModel)) : undefined;

		if (savedInScope) {
			options.model = savedInScope.model;
			// Use thinking level from scoped model config if explicitly set
			if (!args.thinking && savedInScope.thinkingLevel) {
				options.thinkingLevel = savedInScope.thinkingLevel;
			}
		} else {
			options.model = scopedModels[0].model;
			// Use thinking level from first scoped model if explicitly set
			if (!args.thinking && scopedModels[0].thinkingLevel) {
				options.thinkingLevel = scopedModels[0].thinkingLevel;
			}
		}
	}

	// Thinking level from CLI (takes precedence over scoped model thinking levels set above)
	if (args.thinking) {
		options.thinkingLevel = args.thinking;
	}
	if (args.plan) {
		options.agentMode = "plan";
	}

	// Scoped models for Ctrl+P cycling
	// Keep thinking level undefined when not explicitly set in the model pattern.
	// Undefined means "inherit current session thinking level" during cycling.
	if (scopedModels.length > 0) {
		options.scopedModels = scopedModels.map((sm) => ({
			model: sm.model,
			thinkingLevel: sm.thinkingLevel,
		}));
	}

	// API key from CLI - set in authStorage
	// (handled by caller before createAgentSession)

	// Tools
	if (args.noTools) {
		options.noTools = "all";
	} else if (args.noBuiltinTools) {
		options.noTools = "builtin";
	}
	if (args.tools) {
		options.tools = [...args.tools];
	}
	if (args.allowUnlistedExtensionTools) {
		options.allowUnlistedExtensionTools = true;
	}
	if (args.excludeTools) {
		options.excludeTools = [...args.excludeTools];
	}

	return { options, diagnostics };
}
