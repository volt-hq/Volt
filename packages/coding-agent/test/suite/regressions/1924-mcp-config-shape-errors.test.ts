/**
 * Regression #1924: an `mcp.json` whose `servers` value is not an object, or
 * whose server entry is not an object and not `null`, is named as an error
 * with the expected shape and the file's path at the start, after `/reload`
 * and in `/mcp`. Valid settings and sibling servers keep working, null removal
 * entries, disabled servers, collisions and untrusted projects add no error,
 * and correcting the file and reloading clears the error.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCliDirs } from "../../cli-process.ts";
import { createTuiHarness, type TuiHarness, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

const NOT_CONFIGURED = "MCP is not configured";
const RELOADED = "Reloaded keybindings";
const INVALID_SERVERS_REASON = 'Invalid MCP config: expected "servers" to be an object';
const INVALID_ENTRY_REASON = 'MCP server "broken" ignored because it is not an object';
const INVALID_SERVERS = JSON.stringify({ settings: { maxOutputLines: 25 }, servers: [] });
const INVALID_ENTRY = JSON.stringify({
	settings: { maxOutputLines: 25 },
	servers: { docs: { command: "docs-mcp" }, broken: "not-an-object", paused: { enabled: false }, legacy: null },
});
const VALID_MCP = JSON.stringify({ servers: { docs: { command: "docs-mcp" } } });

/** The files of a setup, by their path below the harness's folder. */
type SetupFiles = Record<string, string>;

function writeFiles(folder: string, files: SetupFiles): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(folder, path)), { recursive: true });
		writeFileSync(join(folder, path), content);
	}
}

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

/** The TUI, wide enough that no path wraps, on a conversation that started with `files` in place. */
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

/** The TUI with `files` in place when it reports: from the start, or written before a `/reload`. */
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

/** Expect the terminal, its scrollback included, to hold each text once. */
function expectOnce(tui: TuiModeFixture, ...texts: string[]): void {
	const written = tui.terminal.getScrollBuffer().join("\n");
	for (const text of texts) expect(written.split(text), text).toHaveLength(2);
}

/** The error notices of the `resources` query about MCP configuration files. */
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

describe.each(["the start", "/reload"] as const)(
	"regression #1924: a malformed MCP server list or entry at %s",
	(when) => {
		it("names a servers value that is not an object, once, with the expected shape and its path", async () => {
			const { harness, tui } = await report(when, { "mcp.json": INVALID_SERVERS });
			const path = `File: ${join(harness.tempDir, "mcp.json")}`;
			const said = [`Error: mcp.json error: ${INVALID_SERVERS_REASON}`, path];
			await waitForScreen(tui, ...said);
			expectOnce(tui, ...said);
			expect(await setupErrors(tui)).toEqual([`mcp.json error: ${INVALID_SERVERS_REASON}\n\n${path}`]);
			const shown = await mcp(tui);
			for (const text of [INVALID_SERVERS_REASON, path]) expect(shown).toContain(text);
			expect(tui.terminal.getScrollBuffer().join("\n")).not.toContain(NOT_CONFIGURED);
		});

		it("names a non-object server entry and keeps valid, disabled, and null entries", async () => {
			const { harness, tui } = await report(when, { "mcp.json": INVALID_ENTRY });
			const path = `File: ${join(harness.tempDir, "mcp.json")}`;
			const said = [`Error: mcp.json error: ${INVALID_ENTRY_REASON}`, path];
			await waitForScreen(tui, ...said);
			expectOnce(tui, ...said);
			expect(await setupErrors(tui)).toEqual([`mcp.json error: ${INVALID_ENTRY_REASON}\n\n${path}`]);
			expect(await mcpServers(tui)).toEqual(["docs", "paused"]);
			const shown = await mcp(tui);
			for (const text of ["(docs)", "(paused)", INVALID_ENTRY_REASON, path]) expect(shown).toContain(text);
		});

		it("says nothing for missing servers, null entries, disabled servers, and warning-only cases", async () => {
			const { harness, tui } = await report(when, {
				"mcp.json": JSON.stringify({ settings: { maxOutputLines: 25 } }),
				[join(".volt", "mcp.json")]: JSON.stringify({
					servers: {
						legacy: null,
						paused: { enabled: false },
						"collide a": { command: "first-mcp" },
						"collide-a": { command: "second-mcp", maxConcurrentCalls: 0 },
					},
				}),
			});
			expect(await setupErrors(tui)).toEqual([]);
			expect(await mcpServers(tui)).toEqual(["paused", "collide-a"]);
			const diagnostics = harness.startup.session.getMcpDiagnostics();
			expect(diagnostics.filter(({ severity }) => severity === "error")).toEqual([]);
			expect(diagnostics.filter(({ severity }) => severity === "warning").length).toBeGreaterThanOrEqual(2);
			const shown = await mcp(tui);
			for (const text of ["(paused)", "(collide-a)"]) expect(shown).toContain(text);
		});
	},
);

it("regression #1924: keeps servers from another file when one file's servers value is not an object", async () => {
	const { harness, tui } = await start({
		"mcp.json": INVALID_SERVERS,
		[join(".volt", "mcp.json")]: JSON.stringify({ servers: { notes: { command: "notes-mcp" } } }),
	});
	const path = `File: ${join(harness.tempDir, "mcp.json")}`;
	const shown = await mcp(tui);
	const places = ["(notes)", INVALID_SERVERS_REASON, path].map((text) => shown.indexOf(text));
	expect(places).not.toContain(-1);
	expect(places).toEqual(places.toSorted((a, b) => a - b));
	expect(await setupErrors(tui)).toEqual([`mcp.json error: ${INVALID_SERVERS_REASON}\n\n${path}`]);
	expect(await mcpServers(tui)).toEqual(["notes"]);
});

it("regression #1924: leaves a malformed project file to the trust warning when the project is not trusted", async () => {
	const { harness, tui } = await start();
	harness.startup.session.settingsManager.setProjectTrusted(false);
	writeFiles(harness.tempDir, { [join(".volt", "mcp.json")]: INVALID_SERVERS });
	await reload(tui);
	expect(await setupErrors(tui)).toEqual([]);
	const diagnostics = harness.startup.session.getMcpDiagnostics();
	expect(diagnostics.filter(({ severity }) => severity === "error")).toEqual([]);
	expect(diagnostics.some(({ message }) => message.includes("project trust"))).toBe(true);
	await tui.submit("/mcp");
	await waitForScreen(tui, NOT_CONFIGURED);
});

describe("regression #1924: correcting the file and reloading", () => {
	it.each([
		["a servers value that is not an object", INVALID_SERVERS],
		["a non-object server entry", INVALID_ENTRY],
	])("clears the error for %s", async (_shape, malformed) => {
		const { harness, tui } = await start({ "mcp.json": malformed });
		expect(await setupErrors(tui)).toHaveLength(1);
		expect(await mcpServers(tui)).toEqual(
			_shape === "a servers value that is not an object" ? [] : ["docs", "paused"],
		);

		writeFiles(harness.tempDir, { "mcp.json": VALID_MCP });
		await reload(tui);
		expect(await setupErrors(tui)).toEqual([]);
		expect(await mcpServers(tui)).toEqual(["docs"]);
		const shown = await mcp(tui);
		for (const text of [INVALID_SERVERS_REASON, INVALID_ENTRY_REASON, "File: "]) expect(shown).not.toContain(text);
	});
});
