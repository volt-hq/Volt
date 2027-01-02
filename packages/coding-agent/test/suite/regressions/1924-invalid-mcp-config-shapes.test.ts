/**
 * A present `servers` value that is not an object, and a non-object server
 * entry, are errors with the file and expected shape at the start, after
 * `/reload` and in `/mcp` (#1924). Valid settings and sibling servers still
 * apply, while missing servers, null removals, disabled servers and
 * warning-only cases stay unchanged.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadMcpConfig } from "../../../src/core/mcp/config-loader.ts";
import { createCliDirs } from "../../cli-process.ts";
import { createTuiHarness, type TuiHarness, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

const SERVER_ERROR = 'Invalid MCP config: expected "servers" to be an object';
const ENTRY_ERROR = 'MCP server "bad" ignored because it is not an object';
const SERVER_SHAPE = JSON.stringify({ settings: { directTools: true }, servers: ["docs"] });
const ENTRY_SHAPE = JSON.stringify({
	settings: { directTools: true },
	servers: { good: { command: "good-mcp" }, bad: ["not-a-server"] },
});
const VALID = JSON.stringify({ servers: { good: { command: "good-mcp" } } });
const NOT_CONFIGURED = "MCP is not configured";
const RELOADED = "Reloaded keybindings";

type SetupFiles = Record<string, string>;

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

function writeFiles(folder: string, files: SetupFiles): void {
	for (const [path, content] of Object.entries(files)) write(join(folder, path), content);
}

describe("#1924 malformed MCP server definitions", () => {
	let dirs: ReturnType<typeof createCliDirs>;

	beforeEach(() => {
		dirs = createCliDirs();
		vi.stubEnv("HOME", dirs.root);
		vi.stubEnv("USERPROFILE", dirs.root);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it.each([
		["an array", ["docs"]],
		["a string", "docs"],
		["a number", 1],
		["a boolean", true],
		["null", null],
	])("reports %s servers value as an error and keeps the file's settings", (_label, servers) => {
		const file = join(dirs.agentDir, "mcp.json");
		write(file, JSON.stringify({ settings: { directTools: true, maxOutputLines: 42 }, servers }));
		const config = loadMcpConfig({ cwd: dirs.projectDir, agentDir: dirs.agentDir, projectTrusted: true });
		expect(config.diagnostics).toEqual([{ severity: "error", message: SERVER_ERROR, path: file }]);
		expect(config.servers).toEqual({});
		expect(config.settings.directTools).toBe(true);
		expect(config.settings.maxOutputLines).toBe(42);
	});

	it("keeps another file's servers when one file's servers value is malformed", () => {
		const file = join(dirs.agentDir, "mcp.json");
		write(file, JSON.stringify({ servers: "docs" }));
		write(
			join(dirs.projectDir, ".volt", "mcp.json"),
			JSON.stringify({ servers: { notes: { command: "notes-mcp" } } }),
		);
		const config = loadMcpConfig({ cwd: dirs.projectDir, agentDir: dirs.agentDir, projectTrusted: true });
		expect(config.diagnostics).toEqual([{ severity: "error", message: SERVER_ERROR, path: file }]);
		expect(config.servers.notes?.command).toBe("notes-mcp");
	});

	it.each([
		["an array", ["not-a-server"]],
		["a string", "not-a-server"],
		["a number", 1],
		["a boolean", true],
	])("reports a server entry that is %s as an error, keeping valid servers and settings", (_label, bad) => {
		const file = join(dirs.agentDir, "mcp.json");
		write(
			file,
			JSON.stringify({
				settings: { directTools: true },
				servers: { good: { command: "good-mcp" }, bad },
			}),
		);
		const config = loadMcpConfig({ cwd: dirs.projectDir, agentDir: dirs.agentDir, projectTrusted: true });
		expect(config.diagnostics).toEqual([{ severity: "error", message: ENTRY_ERROR, path: file, serverId: "bad" }]);
		expect(config.servers.good?.command).toBe("good-mcp");
		expect(config.servers.bad).toBeUndefined();
		expect(config.settings.directTools).toBe(true);
	});

	it("reports no error for missing servers, empty servers or a missing file", () => {
		const file = join(dirs.agentDir, "mcp.json");
		write(file, JSON.stringify({ settings: { directTools: true } }));
		expect(
			loadMcpConfig({ cwd: dirs.projectDir, agentDir: dirs.agentDir, projectTrusted: true }).diagnostics,
		).toEqual([]);
		write(file, JSON.stringify({ servers: {} }));
		expect(
			loadMcpConfig({ cwd: dirs.projectDir, agentDir: dirs.agentDir, projectTrusted: true }).diagnostics,
		).toEqual([]);
		writeFileSync(join(dirs.projectDir, "unrelated.json"), "{}");
		expect(
			loadMcpConfig({ cwd: dirs.projectDir, agentDir: dirs.agentDir, projectTrusted: true }).diagnostics,
		).toEqual([]);
	});

	it("keeps null server entries as removal instructions without an error", () => {
		write(
			join(dirs.agentDir, "mcp.json"),
			JSON.stringify({ servers: { docs: { command: "docs-mcp" }, notes: { command: "notes-mcp" } } }),
		);
		write(join(dirs.projectDir, ".volt", "mcp.json"), JSON.stringify({ servers: { docs: null } }));
		const config = loadMcpConfig({ cwd: dirs.projectDir, agentDir: dirs.agentDir, projectTrusted: true });
		expect(config.diagnostics).toEqual([]);
		expect(config.servers.docs).toBeUndefined();
		expect(config.servers.notes?.command).toBe("notes-mcp");
	});

	it("keeps disabled servers without an error, with or without a command", () => {
		write(
			join(dirs.agentDir, "mcp.json"),
			JSON.stringify({
				servers: {
					docs: { command: "docs-mcp", enabled: false },
					empty: { enabled: false },
				},
			}),
		);
		const config = loadMcpConfig({ cwd: dirs.projectDir, agentDir: dirs.agentDir, projectTrusted: true });
		expect(config.diagnostics).toEqual([]);
		expect(config.servers.docs?.enabled).toBe(false);
		expect(config.servers.empty?.enabled).toBe(false);
	});

	it("leaves collision, invalid maxConcurrentCalls and untrusted project warnings alone", () => {
		write(
			join(dirs.agentDir, "mcp.json"),
			JSON.stringify({
				servers: {
					"docs server": { command: "docs-mcp", maxConcurrentCalls: 0 },
					"docs-server": { command: "other-docs-mcp" },
				},
			}),
		);
		write(
			join(dirs.projectDir, ".volt", "mcp.json"),
			JSON.stringify({ servers: { project: { command: "project-mcp" } } }),
		);
		const untrusted = loadMcpConfig({ cwd: dirs.projectDir, agentDir: dirs.agentDir, projectTrusted: false });
		expect(untrusted.diagnostics.every(({ severity }) => severity === "warning")).toBe(true);
		expect(untrusted.diagnostics.map(({ message }) => message)).toEqual([
			'MCP server id "docs-server" collides with "docs server" after normalization',
			`Ignored project MCP config because project trust is not granted: ${join(dirs.projectDir, ".volt", "mcp.json")}`,
			"MCP server docs-server maxConcurrentCalls must be a positive integer; using 4",
		]);
		const trusted = loadMcpConfig({ cwd: dirs.projectDir, agentDir: dirs.agentDir, projectTrusted: true });
		expect(trusted.diagnostics.every(({ severity }) => severity === "warning")).toBe(true);
		expect(trusted.diagnostics).toHaveLength(2);
		expect(trusted.servers.project?.command).toBe("project-mcp");
	});
});

const cleanups: Array<() => Promise<unknown>> = [];
beforeEach(() => {
	// Both the first load and each reload look for shared servers in the user's home.
	const home = createCliDirs().root;
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
});
afterEach(async () => {
	try {
		while (cleanups.length > 0) await cleanups.pop()?.();
	} finally {
		vi.unstubAllEnvs();
	}
});

async function start(files: SetupFiles = {}): Promise<{ harness: TuiHarness; tui: TuiModeFixture }> {
	const harness = await createTuiHarness({
		beforeCreate: (manager) => writeFiles(manager.getCwd(), files),
	});
	cleanups.push(() => harness.cleanup());
	return { harness, tui: await harness.startMode({ columns: 200, rows: 50 }) };
}

async function reload(tui: TuiModeFixture): Promise<void> {
	await tui.submit("/reload");
	await waitForScreen(tui, RELOADED);
}

async function report(
	when: "the start" | "/reload",
	files: SetupFiles,
): Promise<{ harness: TuiHarness; tui: TuiModeFixture }> {
	if (when === "the start") return start(files);
	const started = await start();
	writeFiles(started.harness.tempDir, files);
	await reload(started.tui);
	return started;
}

/** The error notices of the `resources` query about the MCP file. */
async function setupErrors(tui: TuiModeFixture): Promise<string[]> {
	const { notices } = await tui.store.client.query("resources");
	return notices
		.filter(({ message }) => message.startsWith("mcp.json error:"))
		.map(({ level, message }) => {
			expect(level).toBe("error");
			return message;
		});
}

async function mcpServers(tui: TuiModeFixture): Promise<string[]> {
	return (await tui.store.client.query("mcp.servers")).servers.map((server) => server.id);
}

/** Run a `/mcp` command: what it shows, from its heading on. */
async function mcp(tui: TuiModeFixture, command = "/mcp"): Promise<string> {
	const heading = "MCP Servers";
	await tui.submit(command);
	const screen = await waitForScreen(tui, heading);
	return screen.slice(screen.lastIndexOf(heading));
}

describe.each(["the start", "/reload"] as const)("#1924 a malformed MCP file at %s", (when) => {
	it("names a servers value that is not an object in the report and /mcp", async () => {
		const { harness, tui } = await report(when, { "mcp.json": SERVER_SHAPE });
		const path = join(harness.tempDir, "mcp.json");
		const said = [`Error: mcp.json error: ${SERVER_ERROR}`, `File: ${path}`];
		await waitForScreen(tui, ...said);
		expect(await setupErrors(tui)).toEqual([`mcp.json error: ${SERVER_ERROR}\n\nFile: ${path}`]);
		const shown = await mcp(tui);
		for (const text of [SERVER_ERROR, `File: ${path}`]) expect(shown).toContain(text);
		expect(shown).not.toContain(NOT_CONFIGURED);
	});

	it("names a server entry that is not an object, keeping valid servers", async () => {
		const { harness, tui } = await report(when, { "mcp.json": ENTRY_SHAPE });
		const path = join(harness.tempDir, "mcp.json");
		const said = [`Error: mcp.json error: ${ENTRY_ERROR}`, `File: ${path}`];
		await waitForScreen(tui, ...said);
		expect(await setupErrors(tui)).toEqual([`mcp.json error: ${ENTRY_ERROR}\n\nFile: ${path}`]);
		expect(await mcpServers(tui)).toEqual(["good"]);
		const shown = await mcp(tui);
		for (const text of ["(good)", ENTRY_ERROR, `File: ${path}`]) expect(shown).toContain(text);
		expect(shown).not.toContain(NOT_CONFIGURED);
	});
});

it("#1924 clears the error after correcting the file and reloading, for both shapes", async () => {
	const { harness, tui } = await start({ "mcp.json": SERVER_SHAPE });
	const path = join(harness.tempDir, "mcp.json");
	await waitForScreen(tui, SERVER_ERROR);
	expect(await setupErrors(tui)).toEqual([`mcp.json error: ${SERVER_ERROR}\n\nFile: ${path}`]);

	writeFiles(harness.tempDir, { "mcp.json": ENTRY_SHAPE });
	await reload(tui);
	await waitForScreen(tui, ENTRY_ERROR);
	expect(await setupErrors(tui)).toEqual([`mcp.json error: ${ENTRY_ERROR}\n\nFile: ${path}`]);
	expect(await mcpServers(tui)).toEqual(["good"]);

	writeFiles(harness.tempDir, { "mcp.json": VALID });
	await reload(tui);
	expect(await setupErrors(tui)).toEqual([]);
	expect(await mcpServers(tui)).toEqual(["good"]);
	const shown = await mcp(tui);
	expect(shown).toContain("(good)");
	expect(shown).not.toContain(SERVER_ERROR);
	expect(shown).not.toContain(ENTRY_ERROR);
});
