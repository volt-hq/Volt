import { accessSync, constants, existsSync, readFileSync, realpathSync } from "fs";
import { homedir } from "os";
import { basename, dirname, join, relative, resolve, sep, win32 } from "path";
import { fileURLToPath } from "url";
import { spawnProcessSync } from "./utils/child-process.ts";
import { normalizePath } from "./utils/paths.ts";

// =============================================================================
// Package Detection
// =============================================================================

const moduleUrl: string | undefined = import.meta.url;
const __filename = moduleUrl ? fileURLToPath(moduleUrl) : process.execPath;
const __dirname = dirname(__filename);

declare const __VOLT_BUNDLED_CLI__: boolean | undefined;
declare const __VOLT_STANDALONE__: boolean | undefined;

/**
 * Detect the bundled npm CLI entrypoint. The npm bundler replaces this
 * compile-time constant; modular SDK and source execution leave it undefined.
 */
export const isBundledCli = typeof __VOLT_BUNDLED_CLI__ !== "undefined" && __VOLT_BUNDLED_CLI__ === true;

/**
 * Detect a release standalone executable. The SEA bundler replaces this
 * compile-time constant; normal Node.js/npm execution leaves it undefined.
 */
export const isStandaloneBinary = typeof __VOLT_STANDALONE__ !== "undefined" && __VOLT_STANDALONE__ === true;

/** Detect Bun package/source execution for install-method compatibility. */
export const isBunRuntime = !!process.versions.bun;

// =============================================================================
// Install Method Detection
// =============================================================================

export type InstallMethod = "standalone" | "npm" | "pnpm" | "yarn" | "bun" | "unknown";

interface SelfUpdateCommandStep {
	command: string;
	args: string[];
	display: string;
}

export interface SelfUpdateCommand extends SelfUpdateCommandStep {
	steps?: SelfUpdateCommandStep[];
	rollbackStep?: SelfUpdateCommandStep;
}

function makeSelfUpdateCommand(
	installStep: SelfUpdateCommandStep,
	uninstallStep?: SelfUpdateCommandStep,
	rollbackStep?: SelfUpdateCommandStep,
): SelfUpdateCommand {
	if (!uninstallStep) return installStep;
	return {
		...installStep,
		display: `${uninstallStep.display} && ${installStep.display}`,
		steps: [uninstallStep, installStep],
		...(rollbackStep ? { rollbackStep } : {}),
	};
}

function makeSelfUpdateCommandStep(command: string, args: string[]): SelfUpdateCommandStep {
	return {
		command,
		args,
		display: [command, ...args].map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg)).join(" "),
	};
}

function packageNameFromInstallSpec(spec: string): string {
	const trimmed = spec.trim();
	if (!trimmed.startsWith("@")) {
		const versionSeparator = trimmed.indexOf("@");
		return versionSeparator > 0 ? trimmed.slice(0, versionSeparator) : trimmed;
	}

	const scopeSeparator = trimmed.indexOf("/");
	if (scopeSeparator === -1) return trimmed;
	const versionSeparator = trimmed.indexOf("@", scopeSeparator + 1);
	return versionSeparator === -1 ? trimmed : trimmed.slice(0, versionSeparator);
}

export function detectInstallMethod(): InstallMethod {
	if (isStandaloneBinary) {
		return "standalone";
	}

	const resolvedPath = `${__dirname}\0${process.execPath || ""}`.toLowerCase().replace(/\\/g, "/");

	if (resolvedPath.includes("/pnpm/") || resolvedPath.includes("/.pnpm/")) {
		return "pnpm";
	}
	if (resolvedPath.includes("/yarn/") || resolvedPath.includes("/.yarn/")) {
		return "yarn";
	}
	if (isBunRuntime || resolvedPath.includes("/install/global/node_modules/")) {
		return "bun";
	}
	if (resolvedPath.includes("/npm/") || resolvedPath.includes("/node_modules/")) {
		return "npm";
	}

	return "unknown";
}

function getInferredNpmInstall(): { root: string; prefix: string } | undefined {
	const packageDir = getPackageDir();
	const path = process.platform === "win32" || packageDir.includes("\\") ? win32 : { basename, dirname };
	const parent = path.dirname(packageDir);
	let root: string | undefined;
	if (path.basename(parent).startsWith("@") && path.basename(path.dirname(parent)) === "node_modules") {
		root = path.dirname(parent);
	} else if (path.basename(parent) === "node_modules") {
		root = parent;
	}
	if (!root) return undefined;
	const rootParent = path.dirname(root);
	if (path.basename(rootParent) === "lib") return { root, prefix: path.dirname(rootParent) };
	// Windows global npm prefixes use `<prefix>\\node_modules`, which is
	// indistinguishable from local project installs by path shape alone. Do not
	// infer unsupported Windows custom prefixes without `npm root -g` evidence.
	return undefined;
}

function getSelfUpdateCommandForMethod(
	method: InstallMethod,
	installedPackageName: string,
	updatePackageSpec = installedPackageName,
	npmCommand?: string[],
): SelfUpdateCommand | undefined {
	const updatesInstalledPackage = packageNameFromInstallSpec(updatePackageSpec) === installedPackageName;
	switch (method) {
		case "standalone":
			return undefined;
		case "pnpm": {
			const match = readCommandOutput("pnpm", ["root", "-g"])
				? undefined
				: /^(.*[\\/]global[\\/][^\\/]+)[\\/]\.pnpm[\\/]/.exec(getPackageDir());
			const binDirArgs = match
				? [`--config.global-bin-dir=${process.env.PNPM_HOME || dirname(dirname(match[1]))}`]
				: [];
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("pnpm", [
					"install",
					"-g",
					"--ignore-scripts",
					"--config.minimumReleaseAge=0",
					...binDirArgs,
					updatePackageSpec,
				]),
				updatesInstalledPackage
					? undefined
					: makeSelfUpdateCommandStep("pnpm", ["remove", "-g", ...binDirArgs, installedPackageName]),
				updatesInstalledPackage
					? undefined
					: makeSelfUpdateCommandStep("pnpm", [
							"install",
							"-g",
							"--ignore-scripts",
							"--config.minimumReleaseAge=0",
							...binDirArgs,
							`${installedPackageName}@${VERSION}`,
						]),
			);
		}
		case "yarn":
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("yarn", ["global", "add", "--ignore-scripts", updatePackageSpec]),
				updatesInstalledPackage
					? undefined
					: makeSelfUpdateCommandStep("yarn", ["global", "remove", installedPackageName]),
				updatesInstalledPackage
					? undefined
					: makeSelfUpdateCommandStep("yarn", [
							"global",
							"add",
							"--ignore-scripts",
							`${installedPackageName}@${VERSION}`,
						]),
			);
		case "bun":
			return makeSelfUpdateCommand(
				makeSelfUpdateCommandStep("bun", [
					"install",
					"-g",
					"--ignore-scripts",
					"--minimum-release-age=0",
					updatePackageSpec,
				]),
				updatesInstalledPackage
					? undefined
					: makeSelfUpdateCommandStep("bun", ["uninstall", "-g", installedPackageName]),
				updatesInstalledPackage
					? undefined
					: makeSelfUpdateCommandStep("bun", [
							"install",
							"-g",
							"--ignore-scripts",
							"--minimum-release-age=0",
							`${installedPackageName}@${VERSION}`,
						]),
			);
		case "npm": {
			const [command = "npm", ...npmArgs] = npmCommand ?? [];
			const inferred = npmCommand?.length ? undefined : getInferredNpmInstall();
			const prefixArgs = [...npmArgs, ...(inferred ? ["--prefix", inferred.prefix] : [])];
			const installStep = makeSelfUpdateCommandStep(command, [
				...prefixArgs,
				"install",
				"-g",
				"--ignore-scripts",
				"--min-release-age=0",
				updatePackageSpec,
			]);
			const uninstallStep = updatesInstalledPackage
				? undefined
				: makeSelfUpdateCommandStep(command, [...prefixArgs, "uninstall", "-g", installedPackageName]);
			const rollbackStep = updatesInstalledPackage
				? undefined
				: makeSelfUpdateCommandStep(command, [
						...prefixArgs,
						"install",
						"-g",
						"--ignore-scripts",
						"--min-release-age=0",
						`${installedPackageName}@${VERSION}`,
					]);
			return makeSelfUpdateCommand(installStep, uninstallStep, rollbackStep);
		}
		case "unknown":
			return undefined;
	}
}

function readCommandOutput(
	command: string,
	args: string[],
	options: { requireSuccess?: boolean } = {},
): string | undefined {
	const result = spawnProcessSync(command, args, {
		encoding: "utf-8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status === 0) return result.stdout.trim() || undefined;
	if (options.requireSuccess) {
		const reason = result.error?.message || result.stderr.trim() || `exit code ${result.status ?? "unknown"}`;
		throw new Error(`Failed to run ${[command, ...args].join(" ")}: ${reason}`);
	}
	return undefined;
}

function getGlobalPackageRoots(method: InstallMethod, _packageName: string, npmCommand?: string[]): string[] {
	switch (method) {
		case "npm": {
			const configured = !!npmCommand?.length;
			const [command = "npm", ...npmArgs] = npmCommand ?? [];
			if (configured && command === "bun") {
				const bunBin = readCommandOutput(command, [...npmArgs, "pm", "bin", "-g"], {
					requireSuccess: true,
				});
				const roots = [join(homedir(), ".bun", "install", "global", "node_modules")];
				if (bunBin) {
					roots.push(join(dirname(bunBin), "install", "global", "node_modules"));
				}
				return roots;
			}
			const root = readCommandOutput(command, [...npmArgs, "root", "-g"], {
				requireSuccess: configured,
			});
			const inferred = configured ? undefined : getInferredNpmInstall();
			return [root, inferred?.root].filter((x): x is string => !!x);
		}
		case "pnpm": {
			const root = readCommandOutput("pnpm", ["root", "-g"]);
			if (root) return [root, dirname(root)];
			const match = /^(.*[\\/]global[\\/][^\\/]+)[\\/]\.pnpm[\\/]/.exec(getPackageDir());
			return match ? [match[1]] : [];
		}
		case "yarn": {
			const dir = readCommandOutput("yarn", ["global", "dir"]);
			return dir ? [dir, join(dir, "node_modules")] : [];
		}
		case "bun": {
			const bunBin = readCommandOutput("bun", ["pm", "bin", "-g"]);
			const roots = [join(homedir(), ".bun", "install", "global", "node_modules")];
			if (bunBin) {
				roots.push(join(dirname(bunBin), "install", "global", "node_modules"));
			}
			return roots;
		}
		case "standalone":
		case "unknown":
			return [];
	}
}

function normalizeExistingPathForComparison(path: string, resolveSymlinks: boolean): string | undefined {
	const resolvedPath = resolve(path);
	if (!existsSync(resolvedPath)) {
		return undefined;
	}
	let normalizedPath = resolvedPath;
	if (resolveSymlinks) {
		try {
			normalizedPath = realpathSync(resolvedPath);
		} catch {
			return undefined;
		}
	}
	if (process.platform === "win32") {
		normalizedPath = normalizedPath.toLowerCase();
	}
	return normalizedPath;
}

function getPathComparisonCandidates(path: string): string[] {
	return Array.from(
		new Set(
			[normalizeExistingPathForComparison(path, false), normalizeExistingPathForComparison(path, true)].filter(
				(candidate): candidate is string => !!candidate,
			),
		),
	);
}

function getEntrypointPackageDir(): string | undefined {
	const entrypoint = process.argv[1];
	if (!entrypoint) return undefined;
	let dir = dirname(entrypoint);
	while (dir !== dirname(dir)) {
		if (existsSync(join(dir, "package.json"))) {
			return dir;
		}
		dir = dirname(dir);
	}
	return undefined;
}

function isSelfUpdatePathWritable(): boolean {
	const packageDir = getPackageDir();
	try {
		accessSync(packageDir, constants.W_OK);
		accessSync(dirname(packageDir), constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

/** Whether any of `paths` lies inside `root`, comparing both as given and with symlinks resolved. */
function isInsideRoot(root: string, paths: string[]): boolean {
	const pathCandidates = paths.flatMap((path) => getPathComparisonCandidates(path));
	return getPathComparisonCandidates(root).some((normalizedRoot) => {
		const rootPrefix = normalizedRoot.endsWith(sep) ? normalizedRoot : `${normalizedRoot}${sep}`;
		return pathCandidates.some((path) => path.startsWith(rootPrefix));
	});
}

function getManagingGlobalPackageRoots(method: InstallMethod, packageName: string, npmCommand?: string[]): string[] {
	const packageDirs = [getPackageDir(), getEntrypointPackageDir()].filter((dir): dir is string => !!dir);
	return getGlobalPackageRoots(method, packageName, npmCommand).filter((root) => isInsideRoot(root, packageDirs));
}

function isManagedByGlobalPackageManager(method: InstallMethod, packageName: string, npmCommand?: string[]): boolean {
	return getManagingGlobalPackageRoots(method, packageName, npmCommand).length > 0;
}

function readPnpmGlobalPackagePath(packageName: string): string | undefined {
	const output = readCommandOutput("pnpm", ["list", "-g", "--depth", "0", "--json"]);
	if (!output) return undefined;
	try {
		const entries = JSON.parse(output) as Array<{ dependencies?: Record<string, { path?: string }> }>;
		return entries.map((entry) => entry.dependencies?.[packageName]?.path).find((path) => !!path);
	} catch {
		return undefined;
	}
}

function readPackageName(packageDir: string): string | undefined {
	try {
		const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf-8")) as { name?: unknown };
		return typeof manifest.name === "string" ? manifest.name : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Capture the global package-manager roots that hold this installation and return a
 * lookup for packages installed under them. Create it before a self-update: the update
 * can remove the running package directory, and with it the evidence of which root
 * manages this installation. pnpm keeps global packages in versioned or hashed
 * directories, so ask pnpm for the path instead of joining it onto the root.
 */
export function createGlobalPackageLocator(
	installedPackageName: string,
	npmCommand?: string[],
): (packageName: string) => string | undefined {
	const method = detectInstallMethod();
	const roots = getManagingGlobalPackageRoots(method, installedPackageName, npmCommand);
	return (packageName) => {
		const candidates = [
			...(method === "pnpm" ? [readPnpmGlobalPackagePath(packageName)] : []),
			...roots.flatMap((root) => [join(root, packageName), join(root, "node_modules", packageName)]),
		];
		return candidates.find(
			(dir): dir is string =>
				!!dir && readPackageName(dir) === packageName && roots.some((root) => isInsideRoot(root, [dir])),
		);
	};
}

export function getSelfUpdateCommand(
	packageName: string,
	npmCommand?: string[],
	updatePackageSpec = packageName,
): SelfUpdateCommand | undefined {
	const method = detectInstallMethod();
	const command = getSelfUpdateCommandForMethod(method, packageName, updatePackageSpec, npmCommand);
	if (!command || !isManagedByGlobalPackageManager(method, packageName, npmCommand) || !isSelfUpdatePathWritable()) {
		return undefined;
	}
	return command;
}

export function getSelfUpdateUnavailableInstruction(
	packageName: string,
	npmCommand?: string[],
	updatePackageSpec = packageName,
): string {
	const method = detectInstallMethod();
	if (method === "standalone") {
		return "Download the latest Volt binary from your release channel.";
	}
	const command = getSelfUpdateCommandForMethod(method, packageName, updatePackageSpec, npmCommand);
	if (command) {
		if (isManagedByGlobalPackageManager(method, packageName, npmCommand) && !isSelfUpdatePathWritable()) {
			return `This installation is managed by a global ${method} install, but the install path is not writable. Update it yourself with: ${command.display}`;
		}
		return `This installation is not managed by a global ${method} install. Update it with the package manager, wrapper, or source checkout that provides it.`;
	}
	return `Update ${updatePackageSpec} using the package manager, wrapper, or source checkout that provides this installation.`;
}

export function getUpdateInstruction(packageName: string): string {
	const method = detectInstallMethod();
	const command = getSelfUpdateCommandForMethod(method, packageName);
	if (command) {
		return `Run: ${command.display}`;
	}
	return getSelfUpdateUnavailableInstruction(packageName);
}

// =============================================================================
// Package Asset Paths (shipped with executable)
// =============================================================================

/**
 * Get the package root for resolving package metadata and asset roots.
 * - For a standalone binary: returns the directory containing the executable
 * - For Node.js/tsx: returns the nearest parent directory containing package.json
 */
export function getPackageDir(): string {
	// Allow override via environment variable (useful for Nix/Guix where store paths tokenize poorly)
	const envDir = process.env.VOLT_PACKAGE_DIR;
	if (envDir) {
		return normalizePath(envDir);
	}

	if (isStandaloneBinary) {
		// SEA binary: process.execPath points to the compiled executable
		return dirname(process.execPath);
	}
	// Node.js: walk up from __dirname until we find package.json
	let dir = __dirname;
	while (dir !== dirname(dir)) {
		if (existsSync(join(dir, "package.json"))) {
			return dir;
		}
		dir = dirname(dir);
	}
	// Fallback (shouldn't happen)
	return __dirname;
}

/** Get the runtime source tree for Node package assets, preserving dist when an npm link points at a source checkout. */
export function getPackageSourceOrDistDir(packageDir: string = getPackageDir(), moduleDir: string = __dirname): string {
	const relativeModuleDir = relative(resolve(packageDir), resolve(moduleDir));
	const runtimeDir = relativeModuleDir.split(/[\\/]/, 1)[0];
	if (runtimeDir === "src" || runtimeDir === "dist") {
		return join(packageDir, runtimeDir);
	}

	const distDir = join(packageDir, "dist");
	if (existsSync(distDir)) {
		return distDir;
	}
	return join(packageDir, "src");
}

/**
 * Get path to built-in themes directory (shipped with package)
 * - For a standalone binary: theme/ next to executable
 * - For Node.js (dist/): dist/core/theme/
 * - For tsx (src/): src/core/theme/
 */
export function getThemesDir(): string {
	if (isStandaloneBinary) {
		return join(getPackageDir(), "theme");
	}
	// Theme assets ship in core/theme/ relative to the runtime src/ or dist/ tree.
	return join(getPackageSourceOrDistDir(), "core", "theme");
}

/**
 * Get path to HTML export template directory (shipped with package)
 * - For a standalone binary: export-html/ next to executable
 * - For Node.js (dist/): dist/core/export-html/
 * - For tsx (src/): src/core/export-html/
 */
export function getExportTemplateDir(): string {
	if (isStandaloneBinary) {
		return join(getPackageDir(), "export-html");
	}
	return join(getPackageSourceOrDistDir(), "core", "export-html");
}

/** Get path to package.json */
export function getPackageJsonPath(): string {
	return join(getPackageDir(), "package.json");
}

/** Get path to README.md */
export function getReadmePath(): string {
	return resolve(join(getPackageDir(), "README.md"));
}

/** Get path to docs directory */
export function getDocsPath(): string {
	return resolve(join(getPackageDir(), "docs"));
}

/** Get path to examples directory */
export function getExamplesPath(): string {
	return resolve(join(getPackageDir(), "examples"));
}

/** Get path to CHANGELOG.md */
export function getChangelogPath(): string {
	return resolve(join(getPackageDir(), "CHANGELOG.md"));
}

// =============================================================================
// App Config (from package.json voltConfig)
// =============================================================================

interface PackageJson {
	name?: string;
	version?: string;
	voltConfig?: {
		name?: string;
		configDir?: string;
	};
}

let pkg: PackageJson = {};
try {
	pkg = JSON.parse(readFileSync(getPackageJsonPath(), "utf-8")) as PackageJson;
} catch (e: unknown) {
	const err = e as NodeJS.ErrnoException;
	if (err.code !== "ENOENT") throw e;
}

const voltConfigName: string | undefined = pkg.voltConfig?.name;
export const PACKAGE_NAME: string = pkg.name || "@hansjm10/volt-coding-agent";
export const APP_NAME: string = voltConfigName || "volt";
export const APP_TITLE: string = voltConfigName ? APP_NAME : "Volt";
export const CONFIG_DIR_NAME: string = pkg.voltConfig?.configDir || ".volt";
export const VERSION: string = pkg.version || "0.0.0";

// e.g., VOLT_CODING_AGENT_DIR or TAU_CODING_AGENT_DIR
export const ENV_AGENT_DIR = `${APP_NAME.toUpperCase()}_CODING_AGENT_DIR`;
export const ENV_SESSION_DIR = `${APP_NAME.toUpperCase()}_CODING_AGENT_SESSION_DIR`;

export function expandTildePath(path: string): string {
	return normalizePath(path);
}

/** Get the share viewer URL for a gist ID */
export function getShareViewerUrl(gistId: string): string {
	const baseUrl = process.env.VOLT_SHARE_VIEWER_URL;
	if (!baseUrl) return `https://gist.github.com/${gistId}`;
	return `${baseUrl}#${gistId}`;
}

// =============================================================================
// User Config Paths (~/.volt/agent/*)
// =============================================================================

/** Get the agent config directory (e.g., ~/.volt/agent/) */
export function getAgentDir(): string {
	const envDir = process.env[ENV_AGENT_DIR];
	if (envDir) {
		return expandTildePath(envDir);
	}
	return join(homedir(), CONFIG_DIR_NAME, "agent");
}

/** Selected only by the source CLI, never inherited by a plain `volt` run from a worker. */
export let isDevelopmentRuntime = false;

export function enableDevelopmentRuntime(): void {
	// The daemon and its workers start in different directories. Pin a relative override here.
	if (process.env[ENV_AGENT_DIR]) process.env[ENV_AGENT_DIR] = resolve(getAgentDir());
	isDevelopmentRuntime = true;
}

/** Daemon-owned files and conversation history, not shared settings or authentication. */
export function getRuntimeDir(agentDir: string = getAgentDir(), development = isDevelopmentRuntime): string {
	return development ? join(agentDir, "dev") : agentDir;
}

/** The command to use in operator guidance, from the desired checkout for development. */
export function getCliCommand(): string {
	if (!isDevelopmentRuntime) return APP_NAME;
	return process.platform === "win32" ? "./volt-test.ps1" : "./volt-test.sh";
}

/** Terminal restore can run in any workspace and executes argv without a shell. */
export function getResumeLauncher(): string[] {
	if (!isDevelopmentRuntime) return [APP_NAME];
	const script = resolve(__dirname, "../../..", getCliCommand());
	return process.platform === "win32"
		? ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script]
		: ["bash", script];
}

/** Quote one path for PowerShell on Windows or a POSIX shell elsewhere. */
export function quoteCliPath(path: string): string {
	return `'${path.replaceAll("'", process.platform === "win32" ? "''" : "'\\''")}'`;
}

/** Recovery commands that must run in the user's project, not in the Volt checkout. */
export function getProjectCliCommand(): string {
	if (!isDevelopmentRuntime) return APP_NAME;
	const launcher = getResumeLauncher();
	return `${launcher.slice(0, -1).join(" ")} ${quoteCliPath(launcher.at(-1)!)}`;
}

/** Get path to user's custom themes directory */
export function getCustomThemesDir(): string {
	return join(getAgentDir(), "themes");
}

/** Get path to auth.json */
export function getAuthPath(): string {
	return join(getAgentDir(), "auth.json");
}

/** Get path to settings.json */
export function getSettingsPath(): string {
	return join(getAgentDir(), "settings.json");
}

/** Get path to managed binaries directory (fd, rg) */
export function getBinDir(): string {
	return join(getAgentDir(), "bin");
}
