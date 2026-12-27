/**
 * An `mcp.json`, `settings.json` or subagent file that Volt could not use is
 * named with its path and the reason in the report at the start and after
 * `/reload` (#1884), and `/mcp` says it instead of that MCP is not configured.
 * What else is configured keeps working, and paired phones learn nothing of it.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationUnavailableError } from "../../../src/client/conversation-connector.ts";
import { DaemonConnector } from "../../../src/modes/interactive/daemon-connector.ts";
import { createCliDirs } from "../../cli-process.ts";
import {
	connectRelayedPhone,
	createTuiHarness,
	relayPhone,
	relayPreamble,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};

const NOT_CONFIGURED = "MCP is not configured";
const RELOADED = "Reloaded keybindings";

/** One comma too many. */
const BROKEN_MCP = '{"servers":{"docs":{"command":"docs-mcp"},}}';
const BROKEN_SETTINGS = '{"steeringMode":"all","followUpMode":"all",}';
const VALID_MCP = JSON.stringify({ servers: { docs: { command: "docs-mcp" } } });

const INVALID_FRONTMATTER = "---\nname: broken\ndescription: Fix: a thing\n---\nFix it.\n";
const NO_DESCRIPTION = "---\nname: nameless\n---\nDo it.\n";
const VALID_SUBAGENT = "---\nname: helper\ndescription: Helps\n---\nHelp.\n";

/** The files of a setup, by their path below the harness's folder: its agent directory, and its project. */
type SetupFiles = Record<string, string>;

function writeFiles(folder: string, files: SetupFiles): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(folder, path)), { recursive: true });
		writeFileSync(join(folder, path), content);
	}
}

/** Why Node cannot parse `text`. */
function jsonReason(text: string): string {
	try {
		JSON.parse(text);
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("The text is valid JSON");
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

/** The error notices of the `resources` query about the files this is about. */
async function setupErrors(tui: TuiModeFixture): Promise<string[]> {
	const { notices } = await tui.store.client.query("resources");
	return notices
		.filter(({ message }) => /^(?:mcp\.json|settings\.json|Subagent file) error:/.test(message))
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

describe.each(["the start", "/reload"] as const)("regression #1884: a file Volt could not use, at %s", (when) => {
	it("names an mcp.json that cannot be parsed, once, with the reason and its path", async () => {
		const { harness, tui } = await report(when, { "mcp.json": BROKEN_MCP });
		const said = [
			`Error: mcp.json error: Failed to read MCP config: ${jsonReason(BROKEN_MCP)}`,
			`File: ${join(harness.tempDir, "mcp.json")}`,
		];
		await waitForScreen(tui, ...said);
		expectOnce(tui, ...said);
	});

	it.each(["global", "project"] as const)(
		"names a %s settings.json once, with the reason and its path",
		async (scope) => {
			const file = scope === "global" ? "settings.json" : join(".volt", "settings.json");
			const { harness, tui } = await report(when, { [file]: BROKEN_SETTINGS });
			// A project's folder is known by its canonical path.
			const folder = scope === "global" ? harness.tempDir : harness.startup.services.projectCwd;
			const said = [`Error: settings.json error: ${jsonReason(BROKEN_SETTINGS)}`, `File: ${join(folder, file)}`];
			await waitForScreen(tui, ...said);
			expectOnce(tui, ...said);
		},
	);

	it("names each subagent file with what is wrong in it, and keeps the others", async () => {
		const broken = join("agents", "broken.md");
		const nameless = join("agents", "nameless.md");
		const { harness, tui } = await report(when, {
			[broken]: INVALID_FRONTMATTER,
			[nameless]: NO_DESCRIPTION,
			[join("agents", "helper.md")]: VALID_SUBAGENT,
		});
		const said = [
			"Error: Subagent file error: failed to parse subagent definition: Nested mappings are not allowed",
			`File: ${join(harness.tempDir, broken)}`,
			"Error: Subagent file error: description is required",
			`File: ${join(harness.tempDir, nameless)}`,
		];
		const screen = await waitForScreen(tui, ...said);
		expectOnce(tui, ...said);
		expect(screen).not.toContain("helper.md");
		const names = harness.startup.session.resourceLoader.getSubagents().definitions.map(({ name }) => name);
		expect(names).toContain("helper");
		expect(names).not.toContain("broken");
	});

	it("says nothing with valid files", async () => {
		const { tui } = await report(when, {
			"settings.json": JSON.stringify(SETTINGS),
			"mcp.json": VALID_MCP,
			[join("agents", "helper.md")]: VALID_SUBAGENT,
		});
		expect(await setupErrors(tui)).toEqual([]);
	});
});

it("regression #1884: says nothing with no files at startup or reload", async () => {
	const { harness, tui } = await start();
	expect(await setupErrors(tui)).toEqual([]);
	// The TUI records the last changelog version after connecting.
	rmSync(join(harness.tempDir, "settings.json"), { force: true });
	await reload(tui);
	expect(await setupErrors(tui)).toEqual([]);
	await tui.submit("/mcp");
	await waitForScreen(tui, NOT_CONFIGURED);
});

describe("regression #1884: /mcp", () => {
	it("shows the reason and the path instead of that MCP is not configured", async () => {
		const { harness, tui } = await start({ "mcp.json": BROKEN_MCP });
		const said = [jsonReason(BROKEN_MCP), `File: ${join(harness.tempDir, "mcp.json")}`];
		const listed = await mcp(tui);
		for (const text of said) expect(listed).toContain(text);

		const connected = await mcp(tui, "/mcp connect docs");
		for (const text of ["No MCP server could be loaded", ...said]) expect(connected).toContain(text);
		expect(tui.terminal.getScrollBuffer().join("\n")).not.toContain(NOT_CONFIGURED);
	});

	it("lists the servers of the other files above the reason", async () => {
		const { harness, tui } = await start({
			"mcp.json": BROKEN_MCP,
			[join(".volt", "mcp.json")]: JSON.stringify({ servers: { notes: { command: "notes-mcp" } } }),
		});
		const shown = await mcp(tui);
		const places = ["(notes)", jsonReason(BROKEN_MCP), `File: ${join(harness.tempDir, "mcp.json")}`].map((text) =>
			shown.indexOf(text),
		);
		expect(places).not.toContain(-1);
		expect(places).toEqual(places.toSorted((a, b) => a - b));
	});

	it("names an enabled server without a command or an address, and keeps the others", async () => {
		const { harness, tui } = await report("/reload", {
			"mcp.json": JSON.stringify({
				servers: { docs: { command: "docs-mcp" }, github: {}, search: { transport: "streamable-http" } },
			}),
		});
		const reasons = [
			"MCP server github is enabled but has no stdio command",
			"MCP server search is enabled but has no URL",
		];
		const path = `File: ${join(harness.tempDir, "mcp.json")}`;
		await waitForScreen(tui, ...reasons.map((reason) => `Error: mcp.json error: ${reason}`), path);
		expect(await setupErrors(tui)).toEqual(reasons.map((reason) => `mcp.json error: ${reason}\n\n${path}`));
		expect(await mcpServers(tui)).toEqual(["docs"]);
		const shown = await mcp(tui);
		for (const text of ["(docs)", ...reasons, path]) expect(shown).toContain(text);
	});

	it("reports syntax errors without quoting values from MCP or settings", async () => {
		const marker = "FAKE_KEY";
		const { harness, tui } = await start({
			"mcp.json": `{"servers":{"docs":{"command":"docs-mcp","env":{"TOKEN":${marker}}}}}`,
			"settings.json": `{"httpProxy":${marker}}`,
		});
		const errors = await setupErrors(tui);
		expect(errors).toEqual([
			`settings.json error: Unexpected token in JSON\n\nFile: ${join(harness.tempDir, "settings.json")}`,
			`mcp.json error: Failed to read MCP config: Unexpected token in JSON\n\nFile: ${join(harness.tempDir, "mcp.json")}`,
		]);
		expect(await mcp(tui)).toContain("Unexpected token in JSON");
		expect(tui.terminal.getScrollBuffer().join("\n")).not.toContain(marker);
	});

	it("writes no control sequence of the file to the terminal", async () => {
		const { tui } = await start({ "mcp.json": "\x1b]0;owned\x07" });
		const [error] = await setupErrors(tui);
		expect(error).toContain("mcp.json error: Failed to read MCP config: Unexpected token");
		expect(error).not.toContain("\x1b");
	});
});

describe("regression #1884: /reload", () => {
	it.each([
		{
			scope: "global",
			file: "settings.json",
			valid: { ...SETTINGS, steeringMode: "all" },
			repaired: { ...SETTINGS, steeringMode: "one-at-a-time" },
			inUse: (harness: TuiHarness) => harness.startup.session.settingsManager.getSteeringMode(),
		},
		{
			scope: "project",
			file: join(".volt", "settings.json"),
			valid: { followUpMode: "all" },
			repaired: { followUpMode: "one-at-a-time" },
			inUse: (harness: TuiHarness) => harness.startup.session.settingsManager.getFollowUpMode(),
		},
	])("keeps the settings in use over a broken $scope file, and applies the repaired one", async (setup) => {
		const { harness, tui } = await start({ [setup.file]: JSON.stringify(setup.valid) });
		expect(setup.inUse(harness)).toBe("all");

		writeFiles(harness.tempDir, { [setup.file]: JSON.stringify(setup.repaired).replace(/}$/, ",}") });
		await reload(tui);
		expect(await setupErrors(tui)).toHaveLength(1);
		expect(setup.inUse(harness)).toBe("all");

		writeFiles(harness.tempDir, { [setup.file]: JSON.stringify(setup.repaired) });
		await reload(tui);
		expect(await setupErrors(tui)).toEqual([]);
		expect(setup.inUse(harness)).toBe("one-at-a-time");
	});

	it("loads the servers of a repaired mcp.json, and a repaired subagent", async () => {
		const file = join("agents", "helper.md");
		const { harness, tui } = await start({ "mcp.json": BROKEN_MCP, [file]: NO_DESCRIPTION });
		expect(await setupErrors(tui)).toHaveLength(2);
		expect(await mcpServers(tui)).toEqual([]);

		writeFiles(harness.tempDir, { "mcp.json": VALID_MCP, [file]: VALID_SUBAGENT });
		await reload(tui);
		expect(await setupErrors(tui)).toEqual([]);
		expect(await mcpServers(tui)).toEqual(["docs"]);
		const { definitions } = harness.startup.session.resourceLoader.getSubagents();
		expect(definitions.map(({ name }) => name)).toContain("helper");
	});

	it("says nothing of an MCP file ignored for lack of trust", async () => {
		const { harness, tui } = await start({ [join(".volt", "mcp.json")]: BROKEN_MCP });
		expect(await setupErrors(tui)).toHaveLength(1);
		harness.startup.session.settingsManager.setProjectTrusted(false);
		await reload(tui);
		expect(await setupErrors(tui)).toEqual([]);
		await tui.submit("/mcp");
		await waitForScreen(tui, NOT_CONFIGURED);
	});
});

it("regression #1884: tells a paired phone none of it", async () => {
	const { harness, tui } = await start({
		"mcp.json": BROKEN_MCP,
		"settings.json": BROKEN_SETTINGS,
		[join("agents", "broken.md")]: INVALID_FRONTMATTER,
	});
	const errors = await setupErrors(tui);
	expect(errors).toHaveLength(3);
	const sessionId = harness.startup.id;
	const phone = await connectRelayedPhone(relayPhone(harness, relayPreamble(sessionId, harness.tempDir)), sessionId);
	cleanups.push(() => phone.close());

	const ask = async (): Promise<void> => {
		expect(await phone.query("resources", undefined, sessionId)).toMatchObject({ type: "query_error" });
		expect(await phone.query("mcp.servers", undefined, sessionId)).toMatchObject({
			type: "result",
			data: { servers: [] },
		});
		expect(await phone.intent("mcp.connect", { server: "docs" }, { conversation: sessionId })).toMatchObject({
			type: "rejected",
			reason: { message: "No MCP server could be loaded" },
		});
	};
	await ask();
	await reload(tui);
	await ask();

	const received = JSON.stringify(phone.frames);
	for (const secret of [
		"mcp.json",
		"settings.json",
		"broken.md",
		...[BROKEN_MCP, BROKEN_SETTINGS].map((text) => JSON.stringify(jsonReason(text)).slice(1, -1)),
		"Nested mappings",
	]) {
		expect(received, secret).not.toContain(secret);
	}
});

describe("regression #1884: a daemon that does not start", () => {
	/** What opening a conversation says when no daemon runs and none starts. */
	async function refusal(harness: TuiHarness): Promise<Error> {
		const down = {
			healthy: false,
			state: "not-running",
			socketPath: "no-daemon",
			error: "voltd exited before becoming healthy (exit code 1)",
		} as const;
		const connector = new DaemonConnector({
			agentDir: harness.tempDir,
			startup: { target: { kind: "new" }, cwd: harness.tempDir },
			spawn: { env: {}, config: {}, cwd: harness.tempDir, persist: true, session: {} },
			daemon: {
				ensure: async () => ({ ...down, spawned: true }),
				probe: async () => down,
				waitForExit: async () => "exited",
				isServiceProcess: async () => false,
			},
		});
		cleanups.push(() => connector.dispose());
		return connector.open({ kind: "startup" }).then(
			() => {
				throw new Error("The conversation opened");
			},
			(error: Error) => error,
		);
	}

	it("names the global settings.json that keeps it from starting, once, until it is repaired", async () => {
		const harness = await createTuiHarness({ globalSettings: SETTINGS });
		cleanups.push(() => harness.cleanup());
		const path = join(harness.tempDir, "settings.json");
		writeFileSync(path, BROKEN_SETTINGS);

		const refused = await refusal(harness);
		// A terminal that lost its daemon tries again, so the refusal is not final.
		expect(refused).not.toBeInstanceOf(ConversationUnavailableError);
		for (const text of [`settings.json error: ${jsonReason(BROKEN_SETTINGS)}`, `File: ${path}`]) {
			expect(refused.message.split(text), text).toHaveLength(2);
		}

		rmSync(path);
		const other = await refusal(harness);
		expect(other.message).toContain("voltd exited before becoming healthy (exit code 1)");
		expect(other.message).not.toContain("settings.json");
	});
});
