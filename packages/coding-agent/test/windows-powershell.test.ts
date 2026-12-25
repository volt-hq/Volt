import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restrictWindowsPipeAccess } from "../src/daemon/windows-pipe-access.ts";
import { runWindowsPowerShell } from "../src/daemon/windows-powershell.ts";
import { installFakePowerShell, powerShellPath } from "./utilities/fake-powershell.ts";

vi.mock("node:child_process", async (importOriginal) => {
	const original = await importOriginal<{ execFile: typeof execFile }>();
	return { ...original, execFile: vi.fn(original.execFile) };
});

/** Long enough for a program that ends by itself, however slow the machine is. */
const ENDS_BY_ITSELF_MS = 120_000;
const PIPE_NAME = "voltd-0123456789abcdef";
const PIPE_PATH = `\\\\.\\pipe\\${PIPE_NAME}`;

let root: string;

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "volt-windows-powershell-"));
	vi.stubEnv("SystemRoot", root);
	vi.mocked(execFile).mockClear();
});

afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

describe("Windows PowerShell", () => {
	it("that is missing is reported so when it was given input too", async () => {
		await expect(
			runWindowsPowerShell("a script", { env: {}, input: "bGluZQ==", timeoutMs: ENDS_BY_ITSELF_MS }),
		).rejects.toThrow(`${powerShellPath(root)} was not found`);
	});

	it("is started by its full path under SystemRoot, without a window, and gets 15 s for a pipe", async () => {
		await expect(restrictWindowsPipeAccess(PIPE_PATH)).rejects.toThrow(`${powerShellPath(root)} was not found`);
		expect(execFile).toHaveBeenCalledExactlyOnceWith(
			powerShellPath(root),
			expect.any(Array),
			expect.objectContaining({ windowsHide: true, timeout: 15_000, killSignal: "SIGKILL" }),
			expect.any(Function),
		);
	});

	it.each([
		{ title: "unset", systemRoot: undefined },
		{ title: "relative", systemRoot: "Windows" },
	])("is not looked up on PATH when SystemRoot is $title", async ({ systemRoot }) => {
		const ran = join(root, "ran");
		writeFileSync(join(root, "powershell.exe"), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
		vi.stubEnv("PATH", `${root}${delimiter}${process.env.PATH}`);
		vi.stubEnv("SystemRoot", systemRoot);
		await expect(restrictWindowsPipeAccess(PIPE_PATH)).rejects.toThrow(
			"powershell.exe cannot be located: SystemRoot is not an absolute path",
		);
		expect(execFile).not.toHaveBeenCalled();
		expect(existsSync(ran)).toBe(false);
	});
});

// A shell script stands in for PowerShell. The real one runs in 1238-windows-pipe-access.test.ts and below.
describe.skipIf(process.platform === "win32")("a script in Windows PowerShell", () => {
	it("learns the pipe's name from its environment only, which has no PSModulePath", async () => {
		const record = join(root, "record.json");
		const recorder = join(root, "recorder.cjs");
		writeFileSync(
			recorder,
			`require("node:fs").writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), env: process.env }));`,
		);
		installFakePowerShell(root, `exec '${process.execPath}' '${recorder}' "$@"`);
		vi.stubEnv("PSModulePath", "/powershell/7/Modules");
		vi.stubEnv("PSMODULEPATH", "/powershell/7/Modules");
		vi.stubEnv("VOLT_TEST_INHERITED", "inherited");

		await restrictWindowsPipeAccess(PIPE_PATH, ENDS_BY_ITSELF_MS);

		const { args, env } = JSON.parse(readFileSync(record, "utf8")) as { args: string[]; env: Record<string, string> };
		expect(args.slice(0, -1)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
		expect(args.join("\n")).not.toContain(PIPE_NAME);
		// The command line is quoted with double quotes on Windows.
		expect(args.at(-1)).not.toContain('"');
		expect(env.VOLT_DAEMON_PIPE_NAME).toBe(PIPE_NAME);
		expect(env.VOLT_TEST_INHERITED).toBe("inherited");
		expect(Object.keys(env).filter((name) => name.toLowerCase() === "psmodulepath")).toEqual([]);
	});

	it.each([{ input: undefined }, { input: "bGluZQ==" }])(
		"gets the input $input on stdin, and its output is the result",
		async ({ input }) => {
			installFakePowerShell(root, `printf 'input: <%s>\\n' "$(cat)"`);
			await expect(runWindowsPowerShell("a script", { env: {}, input, timeoutMs: ENDS_BY_ITSELF_MS })).resolves.toBe(
				`input: <${input ?? ""}>\n`,
			);
		},
	);

	it("that ends without reading its input is rejected with its own reason", async () => {
		installFakePowerShell(root, "echo 'Access is denied.' >&2\nexit 1");
		await expect(
			runWindowsPowerShell("a script", {
				env: {},
				// More than a pipe holds, so that some of it cannot be written.
				input: "A".repeat(1024 * 1024),
				timeoutMs: ENDS_BY_ITSELF_MS,
			}),
		).rejects.toThrow(/^powershell\.exe exited with code 1: Access is denied\.$/);
	});

	it("that fails is rejected with its exit code and what it wrote to stderr, in one line", async () => {
		installFakePowerShell(root, "echo 'Access to the path' >&2\necho '  is denied.' >&2\nexit 3");
		await expect(runWindowsPowerShell("a script", { env: {}, timeoutMs: ENDS_BY_ITSELF_MS })).rejects.toThrow(
			/^powershell\.exe exited with code 3: Access to the path is denied\.$/,
		);
	});

	it("that never ends is stopped at its limit", async () => {
		installFakePowerShell(root, "exec sleep 600");
		await expect(runWindowsPowerShell("a script", { env: {}, timeoutMs: 200 })).rejects.toThrow(
			/^powershell\.exe did not finish within 0\.2 s$/,
		);
	});
});

describe.runIf(process.platform === "win32")("the real Windows PowerShell", () => {
	it(
		"reads its input as $input",
		async () => {
			vi.unstubAllEnvs();
			await expect(
				runWindowsPowerShell("foreach ($line in $input) { [Console]::Out.Write('<' + $line + '>') }", {
					env: {},
					input: "bGluZQ==",
					timeoutMs: ENDS_BY_ITSELF_MS,
				}),
			).resolves.toBe("<bGluZQ==>");
		},
		ENDS_BY_ITSELF_MS + 30_000,
	);

	it(
		"says in one line why it could not reach a pipe",
		async () => {
			vi.unstubAllEnvs();
			await expect(
				restrictWindowsPipeAccess(`\\\\.\\pipe\\volt-test-${randomUUID()}`, ENDS_BY_ITSELF_MS),
			).rejects.toThrow(/^powershell\.exe exited with code 1: \S.*$/);
		},
		ENDS_BY_ITSELF_MS + 30_000,
	);
});
