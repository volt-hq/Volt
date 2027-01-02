import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { DefaultPackageManager } from "../src/core/package-manager.ts";
import { main } from "../src/main.ts";
import type { StorePackageInspection } from "../src/store/inspector.ts";
import {
	NEXT_TEST_STORE_COMMIT,
	TEST_STORE_COMMIT,
	testCatalog,
	testCatalogEntry,
	testStoreSource,
} from "./store-catalog-fixtures.ts";

interface InspectCall {
	source: string;
	cwd: string;
	npmCommand?: string[];
}

interface StoreCliTestSettings {
	npmCommand?: string[];
	packages?: string[];
	profiles?: Record<string, { npmCommand?: string[] }>;
}

const inspectorMock = vi.hoisted(() => ({
	inspectStorePackage: vi.fn(async (options: InspectCall): Promise<StorePackageInspection> => {
		return {
			source: options.source,
			// Catalog entries declare an extension: an update reads its manifest before installing it.
			volt: { manifest: { id: "theme", displayName: "Theme", entry: "index.ts" } },
			discoveredResources: {
				extensions: [],
				skills: [],
				prompts: [],
				themes: [],
			},
			dependencies: {},
			peerDependencies: {},
			optionalDependencies: {},
			scripts: {},
			warnings: [],
		};
	}),
}));

vi.mock("../src/store/inspector.ts", () => ({
	inspectStorePackage: inspectorMock.inspectStorePackage,
}));

const npmCommand = ["custom-npm", "--registry", "https://registry.example.test"];

function createCatalog(commit: string): Response {
	return Response.json(testCatalog(testCatalogEntry("theme", { name: "Theme" }, commit)));
}

describe("store CLI npm command inspection", () => {
	let tempDir: string;
	let agentDir: string;
	let projectDir: string;
	let originalCwd: string;
	let originalAgentDir: string | undefined;
	let originalExitCode: typeof process.exitCode;

	beforeEach(() => {
		tempDir = join(tmpdir(), `volt-store-cli-npm-command-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(tempDir, "agent");
		projectDir = join(tempDir, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(projectDir, { recursive: true });
		writeSettings({ npmCommand });
		originalCwd = process.cwd();
		originalAgentDir = process.env[ENV_AGENT_DIR];
		originalExitCode = process.exitCode;
		process.exitCode = undefined;
		process.env[ENV_AGENT_DIR] = agentDir;
		process.chdir(projectDir);
		inspectorMock.inspectStorePackage.mockClear();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => createCatalog(TEST_STORE_COMMIT)),
		);
	});

	/**
	 * The package a mocked install leaves where the store reviews it: the catalog's theme, asking for no
	 * permissions. An update finds the installed pin by that manifest id.
	 */
	function stubInstalledPackage(): void {
		const root = join(tempDir, "installed");
		mkdirSync(root, { recursive: true });
		writeFileSync(
			join(root, "package.json"),
			JSON.stringify({
				name: "installed",
				version: "1.0.0",
				volt: { id: "theme", displayName: "theme", entry: "index.js" },
			}),
		);
		writeFileSync(join(root, "index.js"), "export default function () {}\n");
		vi.spyOn(DefaultPackageManager.prototype, "getInstalledPath").mockReturnValue(root);
	}
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		process.chdir(originalCwd);
		process.exitCode = originalExitCode;
		if (originalAgentDir === undefined) {
			delete process.env[ENV_AGENT_DIR];
		} else {
			process.env[ENV_AGENT_DIR] = originalAgentDir;
		}
		rmSync(tempDir, { recursive: true, force: true });
	});

	function writeSettings(settings: StoreCliTestSettings): void {
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings, null, 2));
	}

	it("uses npmCommand for store show inspection", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await main(["store", "show", "theme"]);

		expect(inspectorMock.inspectStorePackage).toHaveBeenLastCalledWith(expect.objectContaining({ npmCommand }));
		expect(errorSpy).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	it("uses npmCommand for store install inspection", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		stubInstalledPackage();
		const installSpy = vi.spyOn(DefaultPackageManager.prototype, "installAndPersist").mockResolvedValue(undefined);

		await main(["store", "install", "theme", "--yes"]);

		expect(inspectorMock.inspectStorePackage).toHaveBeenLastCalledWith(expect.objectContaining({ npmCommand }));
		expect(installSpy).toHaveBeenCalled();
		expect(errorSpy).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	it("uses profile npmCommand for store show inspection", async () => {
		const profileNpmCommand = ["profile-npm", "--registry", "https://profile.example.test"];
		writeSettings({
			npmCommand,
			profiles: {
				work: { npmCommand: profileNpmCommand },
			},
		});
		vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		await main(["store", "show", "theme", "--profile", "work"]);

		expect(inspectorMock.inspectStorePackage).toHaveBeenLastCalledWith(
			expect.objectContaining({ npmCommand: profileNpmCommand }),
		);
		expect(errorSpy).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	it("refuses non-interactive store installs without --yes before package inspection", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const installSpy = vi.spyOn(DefaultPackageManager.prototype, "installAndPersist").mockResolvedValue(undefined);

		await main(["store", "install", "theme"]);

		expect(inspectorMock.inspectStorePackage).not.toHaveBeenCalled();
		expect(installSpy).not.toHaveBeenCalled();
		expect(errorSpy.mock.calls.map(([message]) => String(message)).join("\n")).toContain(
			"Non-interactive install requires --yes.",
		);
		expect(process.exitCode).toBe(1);
	});

	it("uses npmCommand for store update inspection", async () => {
		writeSettings({ npmCommand, packages: [testStoreSource()] });
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => createCatalog(NEXT_TEST_STORE_COMMIT)),
		);
		vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		stubInstalledPackage();
		const installSpy = vi.spyOn(DefaultPackageManager.prototype, "install").mockResolvedValue(undefined);

		await main(["store", "update", "theme", "--yes"]);

		expect(inspectorMock.inspectStorePackage).toHaveBeenLastCalledWith(expect.objectContaining({ npmCommand }));
		expect(installSpy).toHaveBeenCalled();
		expect(errorSpy).not.toHaveBeenCalled();
		expect(process.exitCode).toBeUndefined();
	});

	it("refuses non-interactive catalog updates without --yes before package inspection", async () => {
		writeSettings({ npmCommand, packages: [testStoreSource()] });
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => createCatalog(NEXT_TEST_STORE_COMMIT)),
		);
		vi.spyOn(console, "log").mockImplementation(() => {});
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const installSpy = vi.spyOn(DefaultPackageManager.prototype, "installAndPersist").mockResolvedValue(undefined);

		await main(["store", "update", "theme"]);

		expect(inspectorMock.inspectStorePackage).not.toHaveBeenCalled();
		expect(installSpy).not.toHaveBeenCalled();
		expect(errorSpy.mock.calls.map(([message]) => String(message)).join("\n")).toContain(
			"Non-interactive update requires --yes.",
		);
		expect(process.exitCode).toBe(1);
	});
});
