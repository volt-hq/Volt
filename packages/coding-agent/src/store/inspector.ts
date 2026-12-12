import type { ChildProcessByStdio } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, type Stats, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import type { Readable } from "node:stream";
import { type ExtensionManifest, readPackageManifest, readVoltFieldManifest } from "../core/extensions/manifest.ts";
import {
	discoverPackageResources,
	RESOURCE_TYPES,
	readResourceLists,
	uniqueResourcePaths,
} from "../core/resource-discovery.ts";
import { spawnProcess } from "../utils/child-process.ts";
import { parseGitUrl } from "../utils/git.ts";
import { resolvePath } from "../utils/paths.ts";
import type { StoreResourceType } from "./catalog.ts";

/** A package's `volt` field: the extension manifest it declares and the resources it lists. */
export interface StoreVoltField {
	/** The extension the package declares, when its manifest is valid; an invalid one is a warning. */
	manifest?: ExtensionManifest;
	skills?: string[];
	prompts?: string[];
	themes?: string[];
}

export interface StorePackageInspection {
	source: string;
	packageName?: string;
	packageVersion?: string;
	packageDescription?: string;
	packageLicense?: string;
	packageRepository?: string;
	volt?: StoreVoltField;
	discoveredResources: Record<StoreResourceType, string[]>;
	dependencies: Record<string, string>;
	peerDependencies: Record<string, string>;
	optionalDependencies: Record<string, string>;
	scripts: Record<string, string>;
	warnings: string[];
}

export interface InspectStorePackageOptions {
	source: string;
	cwd: string;
	npmCommand?: string[];
}

interface CommandCaptureOptions {
	cwd?: string;
	timeoutMs?: number;
	env?: Record<string, string>;
}

interface PackageJsonData {
	name?: string;
	version?: string;
	description?: string;
	license?: string;
	repository?: string;
	/** The raw `volt` field, when package.json has one. */
	volt?: unknown;
	dependencies: Record<string, string>;
	peerDependencies: Record<string, string>;
	optionalDependencies: Record<string, string>;
	scripts: Record<string, string>;
}

interface InspectionDiscoveryOptions {
	localFallbackExtension?: boolean;
}

const EMPTY_RESOURCES: Record<StoreResourceType, string[]> = {
	extensions: [],
	skills: [],
	prompts: [],
	themes: [],
};
const COMMAND_TIMEOUT_MS = 30000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function readStringRecord(value: unknown): Record<string, string> {
	if (!isRecord(value)) {
		return {};
	}
	const result: Record<string, string> = {};
	for (const [key, entry] of Object.entries(value)) {
		if (typeof entry === "string") {
			result[key] = entry;
		}
	}
	return result;
}

function readRepository(value: unknown): string | undefined {
	if (typeof value === "string") {
		return value;
	}
	if (isRecord(value)) {
		return readString(value.url);
	}
	return undefined;
}

function readLicense(value: unknown): string | undefined {
	if (typeof value === "string") {
		return value;
	}
	if (isRecord(value)) {
		return readString(value.type);
	}
	return undefined;
}

/**
 * Read a package's `volt` field as runtime loading does: with the package
 * root, the manifest must also name an entry module inside the package;
 * registry metadata has no files, so only the declaration is checked.
 */
function readStoreVoltField(volt: unknown, root: string | undefined, warnings: string[]): StoreVoltField | undefined {
	if (volt === undefined) {
		return undefined;
	}
	const field: StoreVoltField = readResourceLists(volt);
	try {
		const manifest = root === undefined ? readVoltFieldManifest(volt) : readPackageManifest(root)?.manifest;
		if (manifest !== undefined) field.manifest = manifest;
	} catch (error: unknown) {
		warnings.push(`Invalid extension manifest: ${error instanceof Error ? error.message : String(error)}`);
	}
	return field;
}

function readPackageJsonData(value: unknown): PackageJsonData {
	if (!isRecord(value)) {
		return {
			dependencies: {},
			peerDependencies: {},
			optionalDependencies: {},
			scripts: {},
		};
	}
	return {
		name: readString(value.name),
		version: readString(value.version),
		description: readString(value.description),
		license: readLicense(value.license),
		repository: readRepository(value.repository),
		volt: value.volt,
		dependencies: readStringRecord(value.dependencies),
		peerDependencies: readStringRecord(value.peerDependencies),
		optionalDependencies: readStringRecord(value.optionalDependencies),
		scripts: readStringRecord(value.scripts),
	};
}

function readPackageJsonFile(packageJsonPath: string): PackageJsonData {
	const parsed = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as unknown;
	return readPackageJsonData(parsed);
}

function statIfExists(path: string): Stats | undefined {
	try {
		return statSync(path);
	} catch {
		return undefined;
	}
}

function discoverResources(
	root: string,
	volt: unknown,
	options: InspectionDiscoveryOptions = {},
): Record<StoreResourceType, string[]> {
	const { paths, hasLayout } = discoverPackageResources(root, volt);
	if (options.localFallbackExtension && !hasLayout) {
		const stats = statIfExists(root);
		if (stats?.isDirectory() || stats?.isFile()) paths.extensions.push(root);
	}
	for (const type of RESOURCE_TYPES) {
		paths[type] = uniqueResourcePaths(paths[type], (path) => path).map(
			(path) => relative(root, path).split(sep).join("/") || ".",
		);
	}
	return paths;
}

function buildInspection(
	source: string,
	pkg: PackageJsonData,
	root: string | undefined,
	warnings: string[],
	discoveryOptions?: InspectionDiscoveryOptions,
) {
	const volt = readStoreVoltField(pkg.volt, root, warnings);
	const inspection: StorePackageInspection = {
		source,
		...(pkg.name !== undefined ? { packageName: pkg.name } : {}),
		...(pkg.version !== undefined ? { packageVersion: pkg.version } : {}),
		...(pkg.description !== undefined ? { packageDescription: pkg.description } : {}),
		...(pkg.license !== undefined ? { packageLicense: pkg.license } : {}),
		...(pkg.repository !== undefined ? { packageRepository: pkg.repository } : {}),
		...(volt !== undefined ? { volt } : {}),
		discoveredResources: root
			? discoverResources(root, pkg.volt, discoveryOptions)
			: structuredClone(EMPTY_RESOURCES),
		dependencies: pkg.dependencies,
		peerDependencies: pkg.peerDependencies,
		optionalDependencies: pkg.optionalDependencies,
		scripts: pkg.scripts,
		warnings,
	};
	return inspection;
}

function getNpmCommand(npmCommand?: string[]): { command: string; args: string[] } {
	if (!npmCommand || npmCommand.length === 0) {
		return { command: "npm", args: [] };
	}
	const [command, ...args] = npmCommand;
	if (!command) {
		throw new Error("Invalid npmCommand: first array entry must be a non-empty command");
	}
	return { command, args };
}

function runCommandCapture(command: string, args: string[], options: CommandCaptureOptions = {}): Promise<string> {
	return new Promise((resolvePromise, reject) => {
		const child = spawnProcess(command, args, {
			cwd: options.cwd,
			stdio: ["ignore", "pipe", "pipe"],
			env: options.env ? { ...process.env, ...options.env } : process.env,
		}) as ChildProcessByStdio<null, Readable, Readable>;
		let stdout = "";
		let stderr = "";
		let timedOut = false;
		const timeout = setTimeout(() => {
			timedOut = true;
			child.kill();
		}, options.timeoutMs ?? COMMAND_TIMEOUT_MS);
		child.stdout.on("data", (data) => {
			stdout += data.toString();
		});
		child.stderr.on("data", (data) => {
			stderr += data.toString();
		});
		child.once("error", (error) => {
			clearTimeout(timeout);
			reject(error);
		});
		child.once("close", (code, signal) => {
			clearTimeout(timeout);
			if (timedOut) {
				reject(new Error(`${command} ${args.join(" ")} timed out`));
				return;
			}
			if (code === 0) {
				resolvePromise(stdout.trim());
				return;
			}
			const status = code === null ? `signal ${signal ?? "unknown"}` : `code ${code}`;
			reject(new Error(`${command} ${args.join(" ")} failed with ${status}: ${stderr || stdout}`));
		});
	});
}

async function runCommand(command: string, args: string[], options: CommandCaptureOptions = {}): Promise<void> {
	await runCommandCapture(command, args, options);
}

async function inspectNpmPackage(options: InspectStorePackageOptions): Promise<StorePackageInspection> {
	const spec = options.source.slice("npm:".length).trim();
	const npmCommand = getNpmCommand(options.npmCommand);
	const output = await runCommandCapture(npmCommand.command, [...npmCommand.args, "view", spec, "--json"], {
		cwd: options.cwd,
	});
	const parsed = JSON.parse(output) as unknown;
	const manifest = Array.isArray(parsed) ? parsed[parsed.length - 1] : parsed;
	const pkg = readPackageJsonData(manifest);
	const warnings = ["npm inspection uses registry metadata only; exact package files are resolved during install."];
	return buildInspection(options.source, pkg, undefined, warnings);
}

async function inspectGitPackage(options: InspectStorePackageOptions): Promise<StorePackageInspection> {
	const parsed = parseGitUrl(options.source);
	if (!parsed) {
		throw new Error(`Invalid git store source: ${options.source}`);
	}
	const tempRoot = mkdtempSync(join(tmpdir(), "volt-store-inspect-"));
	const checkoutDir = join(tempRoot, "repo");
	try {
		await runCommand("git", ["clone", parsed.repo, checkoutDir], {
			env: { GIT_TERMINAL_PROMPT: "0" },
		});
		if (parsed.ref) {
			await runCommand("git", ["checkout", parsed.ref], { cwd: checkoutDir });
		}
		return inspectPackageDirectory(options.source, checkoutDir, [
			"Inspected git metadata without installing dependencies or loading extension code.",
		]);
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}
}

export function inspectPackageDirectory(
	source: string,
	root: string,
	initialWarnings: string[] = [],
	discoveryOptions?: InspectionDiscoveryOptions,
): StorePackageInspection {
	const packageJsonPath = join(root, "package.json");
	if (!existsSync(packageJsonPath)) {
		return buildInspection(
			source,
			readPackageJsonData({}),
			root,
			[`No package.json found at ${root}.`, ...initialWarnings],
			discoveryOptions,
		);
	}
	try {
		const pkg = readPackageJsonFile(packageJsonPath);
		return buildInspection(source, pkg, root, initialWarnings, discoveryOptions);
	} catch (error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		return buildInspection(
			source,
			readPackageJsonData({}),
			root,
			[`Failed to read package metadata: ${message}`, ...initialWarnings],
			discoveryOptions,
		);
	}
}

export async function inspectStorePackage(options: InspectStorePackageOptions): Promise<StorePackageInspection> {
	if (options.source.startsWith("npm:")) {
		return inspectNpmPackage(options);
	}

	if (parseGitUrl(options.source)) {
		return inspectGitPackage(options);
	}

	const root = resolvePath(options.source, options.cwd, { trim: true });
	return inspectPackageDirectory(
		options.source,
		root,
		["Local package paths are not reproducible and are inspected directly from disk."],
		{ localFallbackExtension: true },
	);
}
