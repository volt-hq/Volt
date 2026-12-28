/**
 * A TUI's spawn options as the daemon takes them (Phase 7 plan §1, "Spawn"):
 * checked, put in a canonical form, and keyed.
 *
 * A worker's compatibility key says which opens share a worker (D11
 * revised): an open the registry routes into a live worker of the same
 * workspace and generation must have the worker's key. It hashes what a
 * worker runs every conversation with, and nothing of one conversation (its
 * working directory, session, `--no-session`, session-level options) or one
 * client (its model scope, its client key). For a TUI-opened worker that is
 * the opener's kind, its environment as the worker runs with it (without what
 * no worker runs with), and its spawn-only options, `--approve` and
 * `--no-approve` among them (a worker with that override decides no trust
 * itself for its project); for a phone-opened one, the opener's kind, its
 * tool policy, its project trust, and its profile. A TUI-opened worker
 * without an override decides each conversation's project trust on its own
 * (P7-8b), never from another TUI's conversations.
 * With extensions disabled or isolated, terminal session IDs travel with each
 * conversation. All other variables (including PWD and SHLVL) must match.
 * Never log the environment, a terminal ID, or the key.
 */

import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { WORKER_SPAWN_ONLY_OPTIONS } from "@hansjm10/volt-protocol/daemon-control";
import { ENV_AGENT_DIR } from "../config.ts";
import { isLocalPath } from "../utils/paths.ts";
import { UNCARRIED_ENVIRONMENT } from "../utils/uncarried-environment.ts";
import type {
	ConversationOpenTarget,
	WorkerAgentConfig,
	WorkerSessionOptions,
	WorkerSpawnOnlyOption,
	WorkerSpawnOptions,
	WorkerSpawnSpec,
} from "./control-protocol.ts";

/**
 * The daemon's own relay credentials: a worker never uses them, and its tools
 * must not see them, whichever environment it runs with. They are the only
 * secrets the daemon reads from its environment; the rest of its state
 * (control token, relay and push credentials, pairing secrets) lives in files
 * no environment carries. A TUI-opened worker runs with its opener's
 * environment, not the daemon's, less these.
 */
export const DAEMON_ONLY_ENVIRONMENT = ["VOLT_IROH_RELAY_AUTH_TOKEN", "VOLT_PUSH_RELAY_AUTH_TOKEN"] as const;

/**
 * What no worker's environment carries, whichever environment it runs with:
 * the daemon-only credentials, and what Volt never carries (a terminal's
 * Program Resume token). Volt removes the latter from its own environment as
 * it starts (`main`); a worker does not get it from an opener that kept it
 * either.
 */
const WORKER_EXCLUDED_ENVIRONMENT: readonly string[] = [...DAEMON_ONLY_ENVIRONMENT, ...UNCARRIED_ENVIRONMENT];

/** `env` as a worker may run with it: without what no worker's environment carries. */
export function withoutWorkerExclusions(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [name, value] of Object.entries(env)) {
		if (value !== undefined && !WORKER_EXCLUDED_ENVIRONMENT.includes(name)) result[name] = value;
	}
	return result;
}

/** `value` as JSON with every object's keys sorted: equal values encode equally. */
function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) return item;
		const sorted: Record<string, unknown> = {};
		for (const key of Object.keys(item).sort()) sorted[key] = (item as Record<string, unknown>)[key];
		return sorted;
	});
}

/**
 * `config` in canonical form: options left at their defaults (false, unset,
 * no flags) are absent. `trust: false` is an override (`--no-approve`), not a
 * default: unset means the worker decides trust itself. A worker with an
 * override never shares with one without, or with another override.
 */
export function normalizeWorkerAgentConfig(config: WorkerAgentConfig): WorkerAgentConfig {
	const normalized: Record<string, unknown> = {};
	for (const [name, value] of Object.entries(config)) {
		if (value === undefined || (value === false && name !== "trust")) continue;
		if (name === "flags" && typeof value === "object" && Object.keys(value).length === 0) continue;
		normalized[name] = value;
	}
	return normalized as WorkerAgentConfig;
}

/** Reapplying --plan on a move, reconnect or worker handoff would drop the conversation's goal. */
export function sessionOptionsAfterStartup(options: WorkerSessionOptions): WorkerSessionOptions {
	const { plan: _plan, ...retained } = options;
	return retained;
}

/** Why `options` cannot open a conversation for `target`; undefined when they can. Never names an environment value. */
export function checkWorkerSpawnOptions(
	options: WorkerSpawnOptions,
	target: ConversationOpenTarget,
): string | undefined {
	if (!isAbsolute(options.cwd)) return "The working directory must be an absolute path";
	const { config } = options;
	for (const [name, paths] of [
		["extensions", config.extensions],
		["skills", config.skills],
		["promptTemplates", config.promptTemplates],
		["themes", config.themes],
	] as const) {
		for (const path of paths ?? []) {
			if (isLocalPath(path) && !isAbsolute(path)) return `Local ${name} paths must be absolute`;
		}
	}
	const directories =
		target.kind === "fork"
			? [target.sessionDir, target.source.sessionDir]
			: target.kind === "session"
				? [target.sessionDir, target.cwdOverride]
				: [target.sessionDir];
	if (directories.some((directory) => directory !== undefined && !isAbsolute(directory))) {
		return "Session and working directories must be absolute paths";
	}
	if (!options.persist && target.kind === "fork") return "A conversation without a session file cannot be a fork";
	return undefined;
}

/**
 * What a worker's compatibility key is computed from: a phone opener's tool
 * policy, project trust, and profile, or a TUI opener's spawn-only options
 * (with its environment). A spawn spec has them; an open knows them before
 * its conversation is prepared.
 */
export type WorkerCompatibility =
	| {
			readonly origin: "phone";
			readonly toolPolicy: {
				readonly tools: readonly string[];
				readonly allowUnlistedExtensionTools: boolean;
				readonly denyTools?: readonly string[];
			};
			readonly projectTrusted: boolean;
			readonly profile?: string;
	  }
	| {
			readonly origin: "tui";
			readonly config: WorkerAgentConfig;
			readonly terminalEnv?: Extract<WorkerSpawnSpec, { origin: "tui" }>["terminalEnv"];
	  };

const TERMINAL_IDS = ["WT_SESSION", "TERM_SESSION_ID", "ITERM_SESSION_ID"] as const;

/**
 * Only built-in tools and verified thread packages use the conversation's environment.
 * Explicit -e sources still load with --no-extensions. Preloads and noncanonical
 * Windows aliases must also keep the process environment intact.
 */
export function splitWorkerEnvironment(
	config: WorkerAgentConfig,
	env: Readonly<Record<string, string>>,
	isolateExtensions = false,
) {
	const base = withoutWorkerExclusions(env);
	// The launcher always supplies the daemon's agent directory.
	delete base[ENV_AGENT_DIR];
	const terminal: NonNullable<Extract<WorkerSpawnSpec, { origin: "tui" }>["terminalEnv"]> = {};
	if (
		(config.noExtensions || isolateExtensions) &&
		!config.extensions?.length &&
		!Object.keys(base).some((name) => {
			const upper = name.toUpperCase();
			return upper === "NODE_OPTIONS" || (name !== upper && TERMINAL_IDS.some((id) => id === upper));
		})
	) {
		for (const name of TERMINAL_IDS) {
			const value = base[name];
			if (value !== undefined && isolateExtensions && (!value || value.length > 256 || /[\0\r\n]/.test(value))) {
				return { base: { ...base, ...terminal }, terminal: undefined };
			}
			if (value && value.length <= 256 && !/[\0\r\n]/.test(value)) {
				terminal[name] = value;
				delete base[name];
			}
		}
		if (isolateExtensions) return { base, terminal };
	}
	return { base, terminal: Object.keys(terminal).length ? terminal : undefined };
}

/**
 * The compatibility key of a worker for `spec` (an open's compatibility, or
 * a spawn spec) in the environment `env` (a TUI's; a phone-opened worker
 * runs with the daemon's, which is the same for every such worker).
 */
export function workerCompatibilityKey(
	spec: WorkerCompatibility,
	env: Readonly<Record<string, string>> | undefined,
): string {
	const input =
		spec.origin === "phone"
			? {
					origin: "phone",
					toolPolicy: {
						tools: [...spec.toolPolicy.tools].sort(),
						allowUnlistedExtensionTools: spec.toolPolicy.allowUnlistedExtensionTools,
						denyTools: [...(spec.toolPolicy.denyTools ?? [])].sort(),
					},
					projectTrusted: spec.projectTrusted,
					profile: spec.profile ?? null,
				}
			: {
					origin: "tui",
					config: normalizeWorkerAgentConfig(spec.config),
					isolatedExtensions: !spec.config.noExtensions && spec.terminalEnv !== undefined,
					env:
						env === undefined
							? null
							: splitWorkerEnvironment(
									spec.config,
									env,
									spec.terminalEnv !== undefined && !spec.config.noExtensions,
								).base,
				};
	return createHash("sha256").update(canonicalJson(input)).digest("hex");
}

/**
 * The spawn-only options of an open that differ from those of the live
 * worker `spec` describes, which keeps its own: all it set, for a
 * phone-opened worker.
 */
export function differingSpawnOnlyOptions(
	requested: WorkerAgentConfig,
	spec: WorkerSpawnSpec,
): WorkerSpawnOnlyOption[] {
	const asked: Record<string, unknown> = normalizeWorkerAgentConfig(requested);
	const live: Record<string, unknown> = spec.origin === "tui" ? normalizeWorkerAgentConfig(spec.config) : {};
	return WORKER_SPAWN_ONLY_OPTIONS.filter(
		(name) => canonicalJson(asked[name] ?? null) !== canonicalJson(live[name] ?? null),
	);
}
