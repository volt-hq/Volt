/**
 * A `settings.json` that cannot be read is named once at a start (#1884). The
 * TUI's own report names it, so nothing is printed before the TUI shows, on
 * the terminal or in one of the native launcher; a start that ends without a
 * TUI prints it, and so do the modes that have none.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { stripVTControlCharacters } from "node:util";
import { ProcessTerminal } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../../../src/config.ts";
import { restoreStdout } from "../../../src/core/output-guard.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { stopThemeWatcher } from "../../../src/core/theme/runtime.ts";
import { type MainOptions, main } from "../../../src/main.ts";
import { runInteractive } from "../../../src/main-interactive.ts";
import { runInTerminalView } from "../../../src/modes/interactive/terminal-host.ts";
import { createCliDirs, runCli } from "../../cli-process.ts";
import { testExtension } from "../../utilities.ts";

const tui = vi.hoisted(() => ({
	/** How many times the TUI ran. */
	runs: 0,
	/** Why the worker that decides the project's trust could not be reached. */
	preflightError: "",
}));

vi.mock("../../../src/modes/interactive/daemon-connector.ts", () => ({
	DaemonConnector: class {
		async preflightProjectTrust() {
			throw new Error(tui.preflightError);
		}
		start() {}
		async dispose() {}
	},
}));

vi.mock("../../../src/modes/interactive/interactive-mode.ts", () => ({
	InteractiveMode: class {
		async init() {}
		async run() {
			tui.runs++;
		}
		stop() {}
	},
}));

const CLI_TIMEOUT_MS = 60_000;
/** One comma too many. */
const BROKEN = '{"steeringMode":"all",}';
const REASON = (() => {
	try {
		JSON.parse(BROKEN);
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("The text is valid JSON");
})();

type CliDirs = ReturnType<typeof createCliDirs>;

const globalFile = (dirs: CliDirs): string => join(dirs.agentDir, "settings.json");
const projectFile = (dirs: CliDirs): string => join(dirs.projectDir, ".volt", "settings.json");

function write(path: string, content: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

const report = (path: string): string => `settings.json error: ${REASON}\n\nFile: ${path}`;

let dirs: CliDirs;
let previousExitCode: typeof process.exitCode;

beforeEach(() => {
	dirs = createCliDirs();
	vi.stubEnv("HOME", dirs.root);
	vi.stubEnv("USERPROFILE", dirs.root);
	vi.stubEnv(ENV_AGENT_DIR, dirs.agentDir);
	previousExitCode = process.exitCode;
	process.exitCode = undefined;
	tui.runs = 0;
	tui.preflightError = "";
	vi.stubEnv(ENV_SESSION_DIR, undefined);
	vi.stubEnv("VOLT_PROFILE", "");
	vi.stubEnv("VOLT_OFFLINE", "1");
	vi.stubEnv("VOLT_SKIP_VERSION_CHECK", "1");
});

afterEach(() => {
	process.exitCode = previousExitCode;
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

/** Start Volt in the project as a terminal does: what it prints on stderr. */
async function runTerminal(args: string[], options?: MainOptions): Promise<string> {
	const print = vi.spyOn(console, "error").mockImplementation(() => {});
	const previousCwd = process.cwd();
	const streams = [process.stdin, process.stdout];
	const descriptors = streams.map((stream) => Object.getOwnPropertyDescriptor(stream, "isTTY"));
	try {
		process.chdir(dirs.projectDir);
		for (const stream of streams) Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
		await main(args, options);
	} finally {
		restoreStdout();
		stopThemeWatcher();
		process.chdir(previousCwd);
		streams.forEach((stream, index) => {
			const descriptor = descriptors[index];
			if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
			else Reflect.deleteProperty(stream, "isTTY");
		});
	}
	const printed = print.mock.calls.map((call) => `${call.join(" ")}\n`).join("");
	print.mockRestore();
	return stripVTControlCharacters(printed);
}

/** Start Volt in the project as the native launcher's host does: what it writes to the terminal, and the error it ends with. */
async function runView(args: string[]): Promise<{ written: string; error: unknown }> {
	const output = Object.assign(new PassThrough(), { columns: 80, rows: 24 });
	const view = {
		terminal: new ProcessTerminal({ input: new PassThrough(), output }),
		env: {},
		disconnected: new AbortController().signal,
		finish: () => {},
		finished: Promise.resolve(),
		foreground: async () => "failed" as const,
	};
	const context = {
		cwd: dirs.projectDir,
		agentDir: dirs.agentDir,
		startupSettingsManager: SettingsManager.create(dirs.projectDir, dirs.agentDir, { projectTrusted: false }),
		requestedProfile: undefined,
		requestedSessionName: undefined,
		extensionFactories: undefined,
	};
	const error = await runInTerminalView(view, () => runInteractive(parseArgs(args), context, undefined)).then(
		() => undefined,
		(reason: unknown) => reason,
	);
	output.end();
	return { written: stripVTControlCharacters(await text(output)), error };
}

describe("#1884 a start on a settings.json that cannot be read", () => {
	it("prints nothing of it before the TUI, whose report names it", async () => {
		write(globalFile(dirs), BROKEN);
		expect(await runTerminal([])).toBe("");

		write(projectFile(dirs), BROKEN);
		expect(await runTerminal(["--approve"])).toBe("");
		expect(tui.runs).toBe(2);

		expect(await runView(["--approve"])).toEqual({ written: "", error: undefined });
		expect(tui.runs).toBe(3);
	});

	it("still prints a warning about a single setting before the TUI", async () => {
		write(globalFile(dirs), '{"prompts":"review.md"}');
		expect(await runTerminal([])).toContain(
			'Warning: (startup session lookup, global settings) "prompts" must be a list of paths; it is ignored\n',
		);
	});

	it("prints it before the message of a start that finds no session", async () => {
		write(globalFile(dirs), BROKEN);
		const said = `arning: ${report(globalFile(dirs))}\nError: No session found matching 'missing-id'\n`;
		expect(await runTerminal(["--session", "missing-id"])).toBe(`W${said}`);
		// The launcher keeps its terminal raw: each line ends in a carriage return too.
		expect((await runView(["--session", "missing-id"])).written).toBe(`w${said}`.replaceAll("\n", "\r\n"));
		expect(tui.runs).toBe(0);
	});

	it("names each unread scope once before a missing @file on either terminal", async () => {
		write(globalFile(dirs), BROKEN);
		write(projectFile(dirs), BROKEN);
		const missing = join(dirs.projectDir, "missing.txt");
		const args = ["--approve", `@${missing}`];
		const warnings = [globalFile(dirs), projectFile(dirs)].map((path) => `Warning: ${report(path)}\n`).join("");
		const message = `File not found: ${missing}`;
		expect(await runTerminal(args)).toBe(`${warnings}Error: ${message}\n`);
		expect(process.exitCode).toBe(1);
		expect(await runView(args)).toEqual({
			written: warnings.replaceAll("Warning:", "warning:").replaceAll("\n", "\r\n"),
			error: new Error(message),
		});
		expect(tui.runs).toBe(0);
	});

	it("reports the global file before refusing an interactive extension factory", async () => {
		write(globalFile(dirs), BROKEN);
		const stderr = await runTerminal([], { extensionFactories: [testExtension("test", () => {})] });
		expect(stderr).toContain(`Warning: ${report(globalFile(dirs))}\nError: extension factories`);
		expect(stderr.split(globalFile(dirs))).toHaveLength(2);
		expect(process.exitCode).toBe(1);
		expect(tui.runs).toBe(0);
	});

	it("prints it once when the project's trust could not be decided", async () => {
		write(globalFile(dirs), BROKEN);
		// The project may name its own store, so a lookup asks a worker for its trust first.
		write(projectFile(dirs), "{}");
		tui.preflightError = "The worker broke";
		expect(await runTerminal(["--continue"])).toBe(`Warning: ${report(globalFile(dirs))}\nError: The worker broke\n`);
		expect(await runView(["--continue"])).toEqual({
			written: `warning: ${report(globalFile(dirs))}\n`.replaceAll("\n", "\r\n"),
			error: new Error("The worker broke"),
		});

		// A daemon the file keeps from starting: the error names it already.
		tui.preflightError = `The Volt daemon does not start: ${report(globalFile(dirs))}`;
		expect(await runTerminal(["--continue"])).toBe(`Error: ${tui.preflightError}\n`);
	});
});

describe("#1884 volt -p on a settings.json that cannot be read", () => {
	it("names the trusted project's file before a missing @file", { timeout: CLI_TIMEOUT_MS }, async () => {
		write(projectFile(dirs), BROKEN);
		const { code, stderr } = await runCli(["-p", "--approve", "@missing.txt"], { dirs });
		expect(code).toBe(1);
		expect(stripVTControlCharacters(stderr)).toBe(
			`Warning: ${report(projectFile(dirs))}\nError: File not found: ${join(dirs.projectDir, "missing.txt")}\n`,
		);
	});

	it.each([
		{ scope: "global", file: globalFile, args: [] },
		{ scope: "project", file: projectFile, args: ["--approve"] },
	])("names the $scope file once on stderr", { timeout: CLI_TIMEOUT_MS }, async ({ file, args }) => {
		write(file(dirs), BROKEN);
		const stderr = stripVTControlCharacters((await runCli(["-p", ...args], { dirs })).stderr);
		expect(stderr).toContain(`Warning: ${report(file(dirs))}\n`);
		expect(stderr.split(file(dirs))).toHaveLength(2);
	});
});
