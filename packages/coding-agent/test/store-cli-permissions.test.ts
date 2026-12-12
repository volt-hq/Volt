/**
 * `volt store install` and `volt store update` review an extension package's
 * permissions as `volt install` does (RFC §8.2). An update installs a catalog
 * package's new pin beside the installed one and replaces it only once the new
 * pin's permissions are acknowledged. Without a terminal, it reads the new
 * pin's manifest before installing it, and keeps the installed pin when the
 * new one declares permissions the installed one does not.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionPermission } from "@hansjm10/volt-protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CONFIG_DIR_NAME, ENV_AGENT_DIR } from "../src/config.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { promptConfirm } from "../src/daemon/cli.ts";
import type { StorePackageInspection } from "../src/store/inspector.ts";
import { handleStoreCommand } from "../src/store/store-cli.ts";
import {
	NEXT_TEST_STORE_COMMIT,
	TEST_STORE_COMMIT,
	testCatalog,
	testCatalogEntry,
	testStoreSource,
} from "./store-catalog-fixtures.ts";

// No importOriginal: the real module imports package-manager-cli.ts, which would bind to its unmocked exports.
vi.mock("../src/daemon/cli.ts", () => ({
	daemonStop: vi.fn(),
	promptConfirm: vi.fn(),
}));

// Inspection would clone the catalog's git pins: it reports the manifest each test gives it.
const inspectorMock = vi.hoisted(() => ({
	inspectStorePackage: vi.fn(),
}));

vi.mock("../src/store/inspector.ts", () => ({
	inspectStorePackage: inspectorMock.inspectStorePackage,
}));

function inspection(source: string, permissions?: ExtensionPermission[]): StorePackageInspection {
	return {
		source,
		packageName: "volt-rtk-extension",
		packageVersion: "0.2.0",
		volt:
			permissions === undefined
				? {}
				: { manifest: { id: "rtk", displayName: "RTK Output Compression", entry: "index.js", permissions } },
		discoveredResources: { extensions: ["."], skills: [], prompts: [], themes: [] },
		dependencies: {},
		peerDependencies: {},
		optionalDependencies: {},
		scripts: {},
		warnings: [],
	};
}

describe("store CLI permission review", () => {
	let tempDir: string;
	let agentDir: string;
	let projectDir: string;
	let originalCwd: string;
	let originalAgentDir: string | undefined;
	let logs: string[];
	const tty = { stdin: process.stdin.isTTY, stdout: process.stdout.isTTY };

	function setTerminal(interactive: boolean): void {
		Object.defineProperty(process.stdin, "isTTY", { value: interactive, configurable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: interactive, configurable: true });
	}

	/** A package root declaring the rtk extension with `permissions`, under `parent` (the temporary directory). */
	function writePackage(name: string, permissions: ExtensionPermission[], parent = tempDir): string {
		const root = join(parent, name);
		mkdirSync(root, { recursive: true });
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: "volt-rtk-extension",
				version: "0.2.0",
				volt: { id: "rtk", displayName: "RTK Output Compression", entry: "index.js", permissions },
			}),
		);
		writeFileSync(join(root, "index.js"), "module.exports = function () {};");
		return root;
	}

	function packages(): unknown[] {
		const path = join(agentDir, "settings.json");
		return existsSync(path)
			? ((JSON.parse(readFileSync(path, "utf-8")) as { packages?: unknown[] }).packages ?? [])
			: [];
	}

	function acknowledged(): Record<string, { permissions: string[]; fingerprint: string }> {
		const path = join(agentDir, "extension-permissions.json");
		return existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : {};
	}

	/** The catalog pins rtk to `commit`; the installed pin is the first commit, at `installedRoot`. */
	function catalogUpdate(commit: string, installedRoot: string, updatedRoot?: string) {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(testCatalog(testCatalogEntry("rtk", {}, commit)))),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [testStoreSource()] }, null, 2));
		vi.spyOn(DefaultPackageManager.prototype, "getInstalledPath").mockImplementation((source) =>
			source === testStoreSource() ? installedRoot : source === testStoreSource(commit) ? updatedRoot : undefined,
		);
		return vi.spyOn(DefaultPackageManager.prototype, "install").mockResolvedValue(undefined);
	}

	beforeEach(() => {
		tempDir = join(tmpdir(), `volt-store-permissions-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		projectDir = join(tempDir, "project");
		for (const dir of [agentDir, projectDir]) mkdirSync(dir, { recursive: true });
		originalCwd = process.cwd();
		originalAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		process.chdir(projectDir);
		logs = [];
		vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		});
		vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
			logs.push(args.map(String).join(" "));
		});
		vi.mocked(promptConfirm).mockReset();
		inspectorMock.inspectStorePackage.mockReset();
		process.exitCode = undefined;
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		Object.defineProperty(process.stdin, "isTTY", { value: tty.stdin, configurable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: tty.stdout, configurable: true });
		process.chdir(originalCwd);
		if (originalAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = originalAgentDir;
		process.exitCode = undefined;
		rmSync(tempDir, { recursive: true, force: true });
	});

	it.each(["global", "project"])("refuses installation only into the broken %s scope", async (scope) => {
		setTerminal(false);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(testCatalog())),
		);
		const root = writePackage("rtk", []);
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) => inspection(source, []));
		const install = vi.spyOn(DefaultPackageManager.prototype, "install");
		const globalPath = join(agentDir, "settings.json");
		const projectPath = join(projectDir, CONFIG_DIR_NAME, "settings.json");
		mkdirSync(join(projectDir, CONFIG_DIR_NAME));
		const brokenPath = scope === "global" ? globalPath : projectPath;
		writeFileSync(brokenPath, "[]");
		const args = ["store", "install", root, "--yes", "--approve"];

		await handleStoreCommand(scope === "global" ? args : [...args, "--local"]);
		expect(process.exitCode).toBe(1);
		expect(logs.join("\n")).toContain(`${scope} settings could not be loaded; repair them and reload`);
		expect(logs.join("\n")).not.toContain("Installed ");
		expect(install).not.toHaveBeenCalled();
		expect(readFileSync(brokenPath, "utf8")).toBe("[]");

		process.exitCode = undefined;
		await handleStoreCommand(scope === "global" ? [...args, "--local"] : args);
		expect(process.exitCode).toBeUndefined();
		expect(install).toHaveBeenCalledOnce();
		const otherPath = scope === "global" ? projectPath : globalPath;
		expect(JSON.parse(readFileSync(otherPath, "utf8")).packages).toHaveLength(1);
		expect(readFileSync(brokenPath, "utf8")).toBe("[]");
	});

	it("reports the installed path instead of success when settings break after loading", async () => {
		setTerminal(false);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(testCatalog())),
		);
		const root = writePackage("rtk", []);
		const path = join(agentDir, "settings.json");
		writeFileSync(path, "{}");
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) => {
			// Simulate an external edit between the initial load and the locked write.
			writeFileSync(path, "[]");
			return inspection(source, []);
		});

		await handleStoreCommand(["store", "install", root, "--yes"]);
		expect(process.exitCode).toBe(1);
		const output = logs.join("\n");
		expect(output).toContain(`Package was installed at ${root}, but settings persistence failed.`);
		expect(output).toContain("Settings must be a JSON object");
		expect(output).not.toContain("Installed ");
		expect(readFileSync(path, "utf8")).toBe("[]");
	});

	it("asks after an install in a terminal, removing the package when declined", async () => {
		setTerminal(true);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(testCatalog())),
		);
		const root = writePackage("rtk", ["exec"]);
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) => inspection(source, ["exec"]));

		vi.mocked(promptConfirm).mockResolvedValueOnce(false);
		await handleStoreCommand(["store", "install", root, "--yes"]);
		expect(process.exitCode).toBe(1);
		expect(packages()).toEqual([]);
		expect(acknowledged()).toEqual({});
		expect(logs.join("\n")).toContain("RTK Output Compression (rtk 0.2.0) asks to:");
		expect(logs.join("\n")).toContain("its permissions were not acknowledged");

		process.exitCode = undefined;
		vi.mocked(promptConfirm).mockResolvedValueOnce(true);
		await handleStoreCommand(["store", "install", root, "--yes"]);
		expect(process.exitCode).toBeUndefined();
		expect(packages()).toHaveLength(1);
		expect(acknowledged().rtk).toMatchObject({
			permissions: ["exec"],
			fingerprint: expect.stringMatching(/^local:/),
		});
		expect(promptConfirm).toHaveBeenCalledTimes(2);
	});

	it("reviews a package installed by a path relative to the working directory", async () => {
		setTerminal(true);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(testCatalog())),
		);
		writePackage("rtk", ["exec"], projectDir);
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) => inspection(source, ["exec"]));
		vi.mocked(promptConfirm).mockResolvedValueOnce(false);

		await handleStoreCommand(["store", "install", "./rtk", "--yes"]);

		expect(promptConfirm).toHaveBeenCalledOnce();
		expect(process.exitCode).toBe(1);
		expect(packages()).toEqual([]);
		expect(logs.join("\n")).toContain("its permissions were not acknowledged");
	});

	it("lists the permissions after an install without a terminal and leaves them unacknowledged", async () => {
		setTerminal(false);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(testCatalog())),
		);
		const root = writePackage("rtk", ["exec", "secrets"]);
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) =>
			inspection(source, ["exec", "secrets"]),
		);

		await handleStoreCommand(["store", "install", root, "--yes"]);
		expect(promptConfirm).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
		expect(packages()).toHaveLength(1);
		expect(acknowledged()).toEqual({});
		const output = logs.join("\n");
		expect(output).toContain("secrets: read stored credentials and API keys");
		expect(output).toContain(`Run "volt store install ${root}" in a terminal to review them.`);
	});

	it("keeps the installed pin when an update without a terminal adds a permission", async () => {
		setTerminal(false);
		const install = catalogUpdate(NEXT_TEST_STORE_COMMIT, writePackage("installed", ["exec"]));
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) =>
			inspection(source, ["exec", "network"]),
		);

		await handleStoreCommand(["store", "update", "rtk", "--yes"]);

		expect(inspectorMock.inspectStorePackage).toHaveBeenCalledWith(
			expect.objectContaining({ source: testStoreSource(NEXT_TEST_STORE_COMMIT) }),
		);
		expect(install).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
		expect(packages()).toEqual([testStoreSource()]);
		expect(logs.join("\n")).toContain(
			`Kept git github.com/volt-hq/Volt @ ${TEST_STORE_COMMIT.slice(0, 12)}: the new pin adds permissions (network)`,
		);
	});

	it("keeps the installed pin when an update without a terminal cannot read the new pin's manifest", async () => {
		setTerminal(false);
		const install = catalogUpdate(NEXT_TEST_STORE_COMMIT, writePackage("installed", []));
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) => inspection(source));

		await handleStoreCommand(["store", "update", "rtk", "--yes"]);

		expect(install).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
		expect(logs.join("\n")).toContain("its extension manifest at the new pin could not be read");
	});

	it("moves to a new pin without a terminal when it adds no permission, carrying the acknowledgment", async () => {
		setTerminal(false);
		writeFileSync(
			join(agentDir, "extension-permissions.json"),
			JSON.stringify({
				rtk: {
					fingerprint: `git:github.com/volt-hq/Volt@${TEST_STORE_COMMIT}`,
					permissions: ["exec"],
					version: "0.2.0",
					acknowledgedAt: "2026-10-05T00:00:00.000Z",
				},
			}),
		);
		const install = catalogUpdate(
			NEXT_TEST_STORE_COMMIT,
			writePackage("installed", ["exec"]),
			writePackage("updated", ["exec"]),
		);
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) => inspection(source, ["exec"]));

		await handleStoreCommand(["store", "update", "rtk", "--yes"]);

		expect(install).toHaveBeenCalledExactlyOnceWith(testStoreSource(NEXT_TEST_STORE_COMMIT), {
			local: false,
			scripts: "never",
		});
		expect(process.exitCode).toBeUndefined();
		expect(promptConfirm).not.toHaveBeenCalled();
		expect(packages()).toEqual([{ source: testStoreSource(NEXT_TEST_STORE_COMMIT), scripts: "never" }]);
		expect(acknowledged().rtk).toMatchObject({
			permissions: ["exec"],
			fingerprint: `git:github.com/volt-hq/Volt@${NEXT_TEST_STORE_COMMIT}`,
		});
	});

	it("asks for an update's new permissions in a terminal and keeps the installed pin when declined", async () => {
		setTerminal(true);
		const install = catalogUpdate(
			NEXT_TEST_STORE_COMMIT,
			writePackage("installed", ["exec"]),
			writePackage("updated", ["exec", "network"]),
		);
		const remove = vi.spyOn(DefaultPackageManager.prototype, "removeAndPersist").mockResolvedValue(false);
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) =>
			inspection(source, ["exec", "network"]),
		);
		vi.mocked(promptConfirm).mockResolvedValueOnce(false);

		await handleStoreCommand(["store", "update", "rtk", "--yes"]);

		expect(promptConfirm).toHaveBeenCalledOnce();
		expect(install).toHaveBeenCalledExactlyOnceWith(testStoreSource(NEXT_TEST_STORE_COMMIT), {
			local: false,
			scripts: "never",
		});
		// The new pin's checkout goes; the installed pin stays configured as it was.
		expect(remove).toHaveBeenCalledExactlyOnceWith(testStoreSource(NEXT_TEST_STORE_COMMIT), { local: false });
		expect(packages()).toEqual([testStoreSource()]);
		expect(process.exitCode).toBe(1);
		expect(acknowledged()).toEqual({});
		const output = logs.join("\n");
		expect(output).toContain("network: use the network (not enforced)");
		expect(output).toContain(
			`Kept git github.com/volt-hq/Volt @ ${TEST_STORE_COMMIT.slice(0, 12)}: the update's permissions were not acknowledged`,
		);
	});

	it("keeps an install without a commit pin as it is when the update's permissions are declined", async () => {
		setTerminal(true);
		const unpinned = "git:https://github.com/volt-hq/Volt";
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(testCatalog(testCatalogEntry("rtk", {}, NEXT_TEST_STORE_COMMIT)))),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [unpinned] }, null, 2));
		const roots = new Map([
			[unpinned, writePackage("installed", ["exec"])],
			[testStoreSource(NEXT_TEST_STORE_COMMIT), writePackage("updated", ["exec", "network"])],
		]);
		vi.spyOn(DefaultPackageManager.prototype, "getInstalledPath").mockImplementation((source) => roots.get(source));
		const install = vi.spyOn(DefaultPackageManager.prototype, "install").mockResolvedValue(undefined);
		const remove = vi.spyOn(DefaultPackageManager.prototype, "removeAndPersist").mockResolvedValue(false);
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) =>
			inspection(source, ["exec", "network"]),
		);
		vi.mocked(promptConfirm).mockResolvedValueOnce(false);

		await handleStoreCommand(["store", "update", "rtk", "--yes"]);

		expect(install.mock.calls.map(([source]) => source)).toEqual([testStoreSource(NEXT_TEST_STORE_COMMIT)]);
		expect(remove).toHaveBeenCalledExactlyOnceWith(testStoreSource(NEXT_TEST_STORE_COMMIT), { local: false });
		// Only the new pin was asked about: the tracked install was never touched.
		expect(promptConfirm).toHaveBeenCalledOnce();
		expect(packages()).toEqual([unpinned]);
		expect(process.exitCode).toBe(1);
		expect(logs.join("\n")).toContain(
			"Kept git github.com/volt-hq/Volt: the update's permissions were not acknowledged",
		);
	});

	it("replaces the installed pin's entry and checkout once the update's permissions are acknowledged", async () => {
		setTerminal(true);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ packages: [{ source: testStoreSource(), skills: [] }, "npm:other"] }, null, 2),
		);
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => Response.json(testCatalog(testCatalogEntry("rtk", {}, NEXT_TEST_STORE_COMMIT)))),
		);
		const roots = new Map([
			[testStoreSource(), writePackage("installed", ["exec"])],
			[testStoreSource(NEXT_TEST_STORE_COMMIT), writePackage("updated", ["exec", "network"])],
		]);
		vi.spyOn(DefaultPackageManager.prototype, "getInstalledPath").mockImplementation((source) => roots.get(source));
		vi.spyOn(DefaultPackageManager.prototype, "install").mockResolvedValue(undefined);
		const remove = vi.spyOn(DefaultPackageManager.prototype, "remove").mockResolvedValue(undefined);
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) =>
			inspection(source, ["exec", "network"]),
		);
		vi.mocked(promptConfirm).mockResolvedValueOnce(true);

		await handleStoreCommand(["store", "update", "rtk", "--yes"]);

		expect(process.exitCode).toBeUndefined();
		expect(remove).toHaveBeenCalledExactlyOnceWith(testStoreSource(), { local: false });
		expect(packages()).toEqual([
			{ source: testStoreSource(NEXT_TEST_STORE_COMMIT), skills: [], scripts: "never" },
			"npm:other",
		]);
		expect(acknowledged().rtk).toMatchObject({ permissions: ["exec", "network"] });
	});

	it("removes a package it installed but cannot find to review", async () => {
		setTerminal(true);
		catalogUpdate(TEST_STORE_COMMIT, writePackage("installed", ["exec"]));
		const install = vi.spyOn(DefaultPackageManager.prototype, "installAndPersist").mockResolvedValue(undefined);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ packages: [] }, null, 2));
		vi.spyOn(DefaultPackageManager.prototype, "getInstalledPath").mockReturnValue(undefined);
		const remove = vi.spyOn(DefaultPackageManager.prototype, "removeAndPersist").mockResolvedValue(true);
		inspectorMock.inspectStorePackage.mockImplementation(async ({ source }) => inspection(source, ["exec"]));

		await handleStoreCommand(["store", "install", "rtk", "--yes"]);

		expect(install).toHaveBeenCalledOnce();
		expect(remove).toHaveBeenCalledExactlyOnceWith(testStoreSource(), { local: false });
		expect(promptConfirm).not.toHaveBeenCalled();
		expect(process.exitCode).toBe(1);
		expect(logs.join("\n")).toContain("Could not find the installed package to review its permissions");
	});
});
