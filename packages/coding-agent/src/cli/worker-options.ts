/** Translate interactive arguments without loading worker-side model resolution. */
import type { WorkerAgentConfig, WorkerSpawnOptions } from "../daemon/control-protocol.ts";
import { isLocalPath, resolvePath } from "../utils/paths.ts";
import type { Args } from "./args.ts";

/** An environment variable name a spawn takes. */
const ENVIRONMENT_NAME = /^[^=\u0000-\u001f\u007f]+$/;

/** Local paths resolved against `cwd`; package sources kept. */
export function resolveCliPaths(cwd: string, paths: string[] | undefined): string[] | undefined {
	return paths?.map((value) => (isLocalPath(value) ? resolvePath(value, cwd) : value));
}

/**
 * The closed spawn options of a TUI started with `args` in `cwd`: its
 * environment (strings only), its spawn-only options with local paths made
 * absolute (`--approve`/`--no-approve` as its trust override), its
 * session-level options, and its model scope.
 */
export function createWorkerSpawnOptions(
	args: Args,
	context: {
		readonly cwd: string;
		readonly env: NodeJS.ProcessEnv;
		readonly profile?: string;
	},
): WorkerSpawnOptions {
	const env: Record<string, string> = {};
	for (const [name, value] of Object.entries(context.env)) {
		// Names the schema refuses (control characters, `=`) cannot be logged or set; they stay behind.
		if (value !== undefined && ENVIRONMENT_NAME.test(name) && !value.includes("\0")) env[name] = value;
	}
	const config: WorkerAgentConfig = {
		...(args.projectTrustOverride === undefined ? {} : { trust: args.projectTrustOverride }),
		...(context.profile === undefined ? {} : { profile: context.profile }),
		...(args.extensions === undefined ? {} : { extensions: resolveCliPaths(context.cwd, args.extensions) }),
		...(args.noExtensions ? { noExtensions: true } : {}),
		...(args.skills === undefined ? {} : { skills: resolveCliPaths(context.cwd, args.skills) }),
		...(args.noSkills ? { noSkills: true } : {}),
		...(args.promptTemplates === undefined
			? {}
			: { promptTemplates: resolveCliPaths(context.cwd, args.promptTemplates) }),
		...(args.noPromptTemplates ? { noPromptTemplates: true } : {}),
		...(args.themes === undefined ? {} : { themes: resolveCliPaths(context.cwd, args.themes) }),
		...(args.noThemes ? { noThemes: true } : {}),
		...(args.noContextFiles ? { noContextFiles: true } : {}),
		...(args.systemPrompt === undefined ? {} : { systemPrompt: args.systemPrompt }),
		...(args.appendSystemPrompt === undefined ? {} : { appendSystemPrompt: [...args.appendSystemPrompt] }),
		...(args.tools === undefined ? {} : { tools: [...args.tools] }),
		...(args.noTools ? { noTools: true } : {}),
		...(args.noBuiltinTools ? { noBuiltinTools: true } : {}),
		...(args.excludeTools === undefined ? {} : { excludeTools: [...args.excludeTools] }),
		...(args.allowUnlistedExtensionTools ? { allowUnlistedExtensionTools: true } : {}),
		...(args.lsp ? { lsp: true } : {}),
		...(args.apiKey === undefined ? {} : { apiKey: args.apiKey }),
		...(args.unknownFlags.size === 0 ? {} : { flags: Object.fromEntries(args.unknownFlags) }),
	};
	return {
		env,
		config,
		cwd: resolvePath(context.cwd),
		persist: args.noSession !== true,
		session: {
			...(args.provider === undefined ? {} : { provider: args.provider }),
			...(args.model === undefined ? {} : { model: args.model }),
			...(args.thinking === undefined ? {} : { thinking: args.thinking }),
			...(args.plan ? { plan: true } : {}),
		},
		...(args.models === undefined ? {} : { modelScopePatterns: [...args.models] }),
	};
}
