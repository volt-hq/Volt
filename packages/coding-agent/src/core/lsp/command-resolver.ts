import { posix, win32 } from "node:path";
import {
	defaultProbeExecutable,
	type ExecutableProbe,
	environmentValue,
	executableCandidates,
	type ProbedCandidates,
	probeCandidates,
	searchPath,
} from "../../utils/find-program.ts";
import { defaultLspLocatorHost, type LspLocatorHost, type LspToolchainLocator } from "./toolchain-locator.ts";

export type LspLaunchSource = "absolute" | "project-relative" | "path" | "toolchain";

export interface LspLaunchDescriptor {
	configuredCommand: string[];
	command: string[];
	requestedExecutable: string;
	resolvedExecutable?: string;
	/** First candidate found on disk when no launchable executable resolved. */
	unusableExecutable?: string;
	source: LspLaunchSource;
	environment: NodeJS.ProcessEnv;
	/** Bare commands are the only launch form eligible for a reviewed automatic install. */
	bare: boolean;
	/** Toolchain locator evidence: how the executable was found, or why the server is not installed. */
	toolchain?: { status: "found" | "missing"; detail: string; installArgs?: readonly string[] };
}

export interface ResolveLspLaunchOptions {
	/** Canonical project workspace used for explicit relative commands and relative PATH entries. */
	projectCwd: string;
	/** Exact environment inherited by the launched server. Defaults to process.env. */
	environment?: NodeJS.ProcessEnv;
	/** Injectable for deterministic cross-platform tests. */
	platform?: NodeJS.Platform;
	/** Injectable filesystem probe. Defaults to distinguishing missing, unusable, and executable candidates. */
	probeExecutable?: ExecutableProbe;
	/** Host-owned toolchain fallback, only for an unchanged built-in bare command. */
	toolchain?: {
		locator: LspToolchainLocator;
		/** Server root for project-scoped toolchain queries. Defaults to projectCwd. */
		root?: string;
		/** Injectable for deterministic cross-platform tests. */
		host?: LspLocatorHost;
	};
}

/**
 * Resolve configured LSP argv without consulting process.cwd() or node_modules.
 *
 * Absolute commands remain absolute, explicit relative commands are based at
 * projectCwd, and bare commands are searched only through the supplied PATH and
 * PATHEXT. A host-owned toolchain locator may then locate an unchanged built-in
 * bare command, or report its server as not installed. The returned environment
 * is the exact object to pass to spawn.
 */
export function resolveLspLaunch(
	configuredCommand: readonly string[],
	options: ResolveLspLaunchOptions,
): LspLaunchDescriptor {
	if (configuredCommand.length === 0 || !configuredCommand[0]) {
		throw new Error("LSP server command cannot be empty");
	}
	const platform = options.platform ?? process.platform;
	const pathApi = platform === "win32" ? win32 : posix;
	const environment = options.environment ?? process.env;
	const probeExecutable = options.probeExecutable ?? defaultProbeExecutable;
	const requestedExecutable = configuredCommand[0];
	const explicitRelative = requestedExecutable.includes("/") || requestedExecutable.includes("\\");
	const findOnPath = (name: string): ProbedCandidates =>
		searchPath(name, environmentValue(environment, "PATH", platform), {
			platform,
			candidatesFor: (path) => executableCandidates(path, platform, environment),
			probeExecutable,
			relativeTo: options.projectCwd,
		});
	let source: LspLaunchSource;
	let bare: boolean;
	let resolvedExecutable: string | undefined;
	let unusableExecutable: string | undefined;

	if (pathApi.isAbsolute(requestedExecutable)) {
		source = "absolute";
		bare = false;
		const result = probeCandidates(
			executableCandidates(requestedExecutable, platform, environment),
			platform,
			probeExecutable,
		);
		resolvedExecutable = result.executable;
		unusableExecutable = result.unusable;
	} else if (explicitRelative) {
		source = "project-relative";
		bare = false;
		const projectRelative = pathApi.resolve(options.projectCwd, requestedExecutable);
		const result = probeCandidates(
			executableCandidates(projectRelative, platform, environment),
			platform,
			probeExecutable,
		);
		resolvedExecutable = result.executable;
		unusableExecutable = result.unusable;
	} else {
		source = "path";
		bare = true;
		const result = findOnPath(requestedExecutable);
		resolvedExecutable = result.executable;
		unusableExecutable = result.unusable;
	}

	let launchEnvironment = environment;
	let toolchain: LspLaunchDescriptor["toolchain"];
	const locator = options.toolchain?.locator;
	if (locator && bare && !unusableExecutable && locator.binary === requestedExecutable) {
		const findExecutable = (path: string): string | undefined =>
			pathApi.isAbsolute(path)
				? probeCandidates(executableCandidates(path, platform, environment), platform, probeExecutable).executable
				: undefined;
		const host = options.toolchain?.host ?? defaultLspLocatorHost;
		const result = locator.locate({
			run: host.run,
			realpath: host.realpath,
			fileIdentity: host.fileIdentity,
			projectCwd: options.projectCwd,
			root: options.toolchain?.root ?? options.projectCwd,
			platform,
			environment,
			...(resolvedExecutable ? { pathExecutable: resolvedExecutable } : {}),
			findOnPath: (name) => findOnPath(name).executable,
			findExecutable,
		});
		if (
			result.status === "found" &&
			pathApi.isAbsolute(result.executable) &&
			probeExecutable(result.executable, platform) === "executable"
		) {
			resolvedExecutable = result.executable;
			source = "toolchain";
			launchEnvironment = result.environment ?? environment;
			toolchain = { status: "found", detail: result.detail };
		} else if (result.status === "missing") {
			resolvedExecutable = undefined;
			toolchain = {
				status: "missing",
				detail: result.detail,
				...(result.installArgs ? { installArgs: [...result.installArgs] } : {}),
			};
		}
	}

	return {
		configuredCommand: [...configuredCommand],
		command: [resolvedExecutable ?? requestedExecutable, ...configuredCommand.slice(1)],
		requestedExecutable,
		...(resolvedExecutable ? { resolvedExecutable } : {}),
		...(!resolvedExecutable && unusableExecutable ? { unusableExecutable } : {}),
		source,
		environment: launchEnvironment,
		bare,
		...(toolchain ? { toolchain } : {}),
	};
}
