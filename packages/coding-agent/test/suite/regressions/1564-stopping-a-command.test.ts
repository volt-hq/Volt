import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ExecOptions, execCommand } from "../../../src/core/exec.ts";
import { createInspectionToolDefinition } from "../../../src/core/tools/inspect.ts";
import * as childProcess from "../../../src/utils/child-process.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

/** What a command starts: `program.cjs <mode> <pid file>`. It runs until it is ended, and says its pid once it is set up. */
const PROGRAM = `
const { writeFileSync } = require("node:fs");
const [, , mode, pidFile] = process.argv;
if (mode === "stubborn") process.on("SIGTERM", () => {});
if (mode === "tidy") {
	process.on("SIGTERM", () => {
		setTimeout(() => {
			writeFileSync(pidFile + ".tidied", "");
			process.exit(0);
		}, 50);
	});
}
setInterval(() => {
	if (mode === "ticker") console.log("tick");
}, 20);
writeFileSync(pidFile, String(process.pid));
`;

type ProgramMode = "quiet" | "ticker" | "stubborn" | "tidy";

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Killed processes stay listed until they are reaped, which can take a moment. */
async function expectGone(pid: number): Promise<void> {
	await vi.waitFor(() => expect(isRunning(pid)).toBe(false), { timeout: 1000, interval: 20 });
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// A stop has process groups, SIGTERM and exit codes of its own on Windows.
describe.skipIf(process.platform === "win32")("regression #1564: stopping a command", { timeout: 15_000 }, () => {
	const harnesses: Harness[] = [];
	let directory: string;
	let program: string;

	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "volt-1564-"));
		program = join(directory, "program.cjs");
		writeFileSync(program, PROGRAM);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		for (const file of readdirSync(directory).filter((name) => name.endsWith(".pid"))) {
			const pid = Number(readFileSync(join(directory, file), "utf8"));
			if (pid > 1 && isRunning(pid)) process.kill(pid, "SIGKILL");
		}
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
		rmSync(directory, { recursive: true, force: true });
	});

	const pidFile = (name: string) => join(directory, `${name}.pid`);

	/** The pid a started process wrote to `pidFile(name)`. */
	function startedPid(name: string): Promise<number> {
		return vi.waitFor(
			() => {
				const pid = Number(existsSync(pidFile(name)) ? readFileSync(pidFile(name), "utf8") : "");
				expect(pid).toBeGreaterThan(1);
				return pid;
			},
			{ timeout: 5000, interval: 10 },
		);
	}

	/** `volt.exec` of a `bash -c` line, in which `"$0" "$1" <mode> "$2"` starts the program. */
	function execBash(line: string, options?: ExecOptions) {
		return execCommand("bash", ["-c", line, process.execPath, program, pidFile("program")], directory, options);
	}

	/** A shell line whose own process exits after 0.6 seconds, while a program it started prints on. */
	function tickerLine(exitCode: number): string {
		return `"${process.execPath}" "${program}" ticker "${pidFile("program")}" & echo $$ > "${pidFile("shell")}"; sleep 0.6; exit ${exitCode}`;
	}

	/** Resolves once the shell of `tickerLine` has exited, with its program still running. */
	async function shellExited(): Promise<void> {
		const ticker = await startedPid("program");
		const shell = await startedPid("shell");
		await vi.waitFor(() => expect(isRunning(shell)).toBe(false), { timeout: 5000, interval: 10 });
		expect(isRunning(ticker)).toBe(true);
	}

	/** Runs `body` in a Node process that leads a process group of its own, where `execCommand` is imported. */
	async function runDriver(body: string) {
		const driver = join(directory, "driver.mjs");
		const execModule = new URL("../../../src/core/exec.ts", import.meta.url).href;
		writeFileSync(
			driver,
			`import { spawn } from "node:child_process";\nimport { execCommand } from ${JSON.stringify(execModule)};\n${body}`,
		);
		const child = spawn(
			process.execPath,
			["--experimental-strip-types", "--disable-warning=ExperimentalWarning", driver],
			{ cwd: directory, detached: true, stdio: ["ignore", "pipe", "inherit"] },
		);
		let stdout = "";
		let lastOutputAt = 0;
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
			lastOutputAt = performance.now();
		});
		try {
			const [code, signal] = await once(child, "exit");
			return { code, signal, stdout, exitDelay: performance.now() - lastOutputAt };
		} finally {
			try {
				process.kill(-child.pid!, "SIGKILL");
			} catch {
				// Nothing of its group is left.
			}
		}
	}

	async function setupHarness(): Promise<Harness> {
		const harness = await createHarness({ initialActiveToolNames: ["bash"] });
		harnesses.push(harness);
		return harness;
	}

	/** Puts a `gh` that runs `script` first on PATH, and returns a call of `inspect` that runs it. */
	function inspectWith(script: string) {
		const gh = join(directory, "gh");
		writeFileSync(gh, `#!/bin/sh\n${script}\n`);
		chmodSync(gh, 0o755);
		vi.stubEnv("PATH", `${directory}${delimiter}${process.env.PATH ?? ""}`);
		return (timeout: number, signal?: AbortSignal, onOutput?: () => void) =>
			createInspectionToolDefinition(directory).execute(
				"inspect-stop",
				{ operation: "gh.issue.view", args: ["1"], timeout },
				signal,
				onOutput,
				undefined as never,
			);
	}

	it("volt.exec force-kills a shell that ignores SIGTERM, and what it started", async () => {
		const line = `trap '' TERM; echo $$ > "$1"; while :; do sleep 30 & echo $! > "$2"; wait; done`;
		const startedAt = performance.now();
		const result = await execCommand("sh", ["-c", line, "sh", pidFile("shell"), pidFile("sleep")], directory, {
			timeout: 200,
		});
		expect(performance.now() - startedAt).toBeLessThan(2000);
		expect(result).toEqual({ stdout: "", stderr: "", code: 137, killed: true });
		await expectGone(await startedPid("shell"));
		await expectGone(await startedPid("sleep"));
	});

	it.each([
		{ mode: "quiet", stop: "timeout" },
		{ mode: "quiet", stop: "signal" },
		{ mode: "ticker", stop: "timeout" },
		{ mode: "ticker", stop: "signal" },
		{ mode: "stubborn", stop: "timeout" },
		{ mode: "stubborn", stop: "signal" },
	] satisfies { mode: ProgramMode; stop: string }[])(
		"volt.exec ends a $mode program in the middle of a shell line, stopped by its $stop",
		async ({ mode, stop }) => {
			const controller = new AbortController();
			let stoppedAt = performance.now() + 1500;
			const call = execBash(
				`cd . && "$0" "$1" ${mode} "$2"; echo done`,
				stop === "timeout" ? { timeout: 1500 } : { signal: controller.signal },
			);
			const pid = await startedPid("program");
			if (stop === "signal") {
				stoppedAt = performance.now();
				controller.abort();
			}
			const result = await call;
			expect(performance.now() - stoppedAt).toBeLessThan(2000);
			expect(result).toMatchObject({ code: 143, killed: true });
			expect(result.stdout).not.toContain("done");
			await expectGone(pid);
		},
	);

	it("volt.exec starts nothing when its signal is already cancelled", async () => {
		const spawnProcess = vi.spyOn(childProcess, "spawnProcess");
		const result = await execCommand("echo", ["started"], directory, { signal: AbortSignal.abort() });
		expect(result).toEqual({ stdout: "", stderr: "", code: 143, killed: true });
		expect(spawnProcess).not.toHaveBeenCalled();
	});

	it("volt.exec signals no process of its caller's group when the command cannot start", async () => {
		const driver = await runDriver(`
const bystander = spawn("sleep", ["30"], { stdio: "ignore" });
const calls = [["no-such-program-1564", process.cwd()], ["true", "/no-such-directory-1564"]];
const early = [];
for (const [command, cwd] of calls) early.push(await execCommand(command, [], cwd, { signal: AbortSignal.abort() }));
for (const [command, cwd] of calls) {
	const controller = new AbortController();
	const call = execCommand(command, [], cwd, { signal: controller.signal });
	controller.abort();
	await call;
}
// Long enough to hear of the end of a process that got a signal.
await new Promise((resolve) => setTimeout(resolve, 200));
const bystanderRuns = bystander.exitCode === null && bystander.signalCode === null;
bystander.kill("SIGKILL");
console.log(JSON.stringify({ early, bystanderRuns }));
`);
		expect(driver).toMatchObject({ code: 0, signal: null });
		const stopped = { stdout: "", stderr: "", code: 143, killed: true };
		expect(JSON.parse(driver.stdout)).toEqual({ early: [stopped, stopped], bystanderRuns: true });
	});

	it("Esc ends the agent's turn when the shell has exited and its program prints on", async () => {
		const harness = await setupHarness();
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: tickerLine(0) }), { stopReason: "toolUse" }),
		]);
		const prompt = harness.session.prompt("run the ticker");
		await shellExited();
		const stoppedAt = performance.now();
		await Promise.all([harness.session.abort("keyboard_interrupt"), prompt]);
		expect(performance.now() - stoppedAt).toBeLessThan(1000);
		const result = harness.session.messages.find((message) => message.role === "toolResult");
		expect(result).toMatchObject({ toolName: "bash", isError: true });
		expect(getMessageText(result)).toMatch(/^(tick\n)+\n\nCommand aborted$/);
	});

	it("the bash tool's timeout ends the call when the shell has exited and its program prints on", async () => {
		const harness = await setupHarness();
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("bash", { command: tickerLine(0), timeout: 1 }), { stopReason: "toolUse" }),
			fauxAssistantMessage("It ended."),
		]);
		const times: Record<string, number> = {};
		harness.session.subscribe((event) => {
			times[event.type] ??= performance.now();
		});
		await harness.session.prompt("run it with a limit");
		expect(times.tool_execution_end! - times.tool_execution_start!).toBeLessThan(2000);
		const result = harness.session.messages.find((message) => message.role === "toolResult");
		expect(result).toMatchObject({ toolName: "bash", isError: true });
		expect(getMessageText(result)).toMatch(/^(tick\n)+\n\nCommand timed out after 1 seconds$/);
	});

	it("a user's command is cancelled when its shell has exited and its program prints on", async () => {
		const { session } = await setupHarness();
		const command = session.runUserBash(tickerLine(0));
		await shellExited();
		const stoppedAt = performance.now();
		session.abortBash();
		const result = await command;
		expect(performance.now() - stoppedAt).toBeLessThan(1000);
		expect(result).toMatchObject({ cancelled: true, exitCode: undefined });
		expect(await session.runUserBash("echo again")).toMatchObject({
			output: "again\n",
			exitCode: 0,
			cancelled: false,
		});
	});

	it("volt.exec keeps the exit code of a process that had exited when its timeout came", async () => {
		const startedAt = performance.now();
		const result = await execCommand("bash", ["-c", tickerLine(3)], directory, { timeout: 1000 });
		expect(performance.now() - startedAt).toBeLessThan(2000);
		expect(result).toMatchObject({ code: 3, killed: true, stdout: expect.stringContaining("tick\n") });
	});

	it("inspect ends at its timeout when its process has exited and a program prints on", async () => {
		const inspect = inspectWith(tickerLine(0));
		const startedAt = performance.now();
		await expect(inspect(1)).rejects.toThrow(/^(tick\n)+\nInspection timed out after 1 seconds$/);
		expect(performance.now() - startedAt).toBeLessThan(2000);
	});

	it("volt.exec ends when a program that left the command's process tree prints on", async () => {
		const startedAt = performance.now();
		const result = await execBash(`("$0" "$1" ticker "$2" &); sleep 30`, { timeout: 1500 });
		expect(performance.now() - startedAt).toBeLessThan(3500);
		expect(result).toMatchObject({ code: 143, killed: true, stdout: expect.stringContaining("tick\n") });
	});

	it("a stopped volt.exec call does not keep its process alive", async () => {
		const driver = await runDriver(`
const { code, killed } = await execCommand("sleep", ["30"], process.cwd(), { timeout: 200 });
console.log(JSON.stringify({ code, killed }));
`);
		expect(driver).toMatchObject({ code: 0, signal: null });
		expect(JSON.parse(driver.stdout)).toEqual({ code: 143, killed: true });
		expect(driver.exitDelay).toBeLessThan(1000);
	});

	it("a command that ends by itself leaves what it started running", async () => {
		const result = await execBash(`"$0" "$1" quiet "$2" & exit 0`);
		expect(result).toEqual({ stdout: "", stderr: "", code: 0, killed: false });
		const pid = await startedPid("program");
		await delay(300);
		expect(isRunning(pid)).toBe(true);
	});

	it("volt.exec keeps a command's own code, and answers 1 for a missing program", async () => {
		expect(await execBash("exit 3")).toEqual({ stdout: "", stderr: "", code: 3, killed: false });
		const missing = await execCommand("no-such-program-1564", [], directory);
		expect(missing).toEqual({ stdout: "", stderr: "", code: 1, killed: false });
	});

	it("a stopped program has time to clean up after SIGTERM", async () => {
		const controller = new AbortController();
		const call = execCommand(process.execPath, [program, "tidy", pidFile("program")], directory, {
			signal: controller.signal,
		});
		await startedPid("program");
		controller.abort();
		expect(await call).toEqual({ stdout: "", stderr: "", code: 0, killed: true });
		expect(existsSync(`${pidFile("program")}.tidied`)).toBe(true);
	});

	it.each([
		{ stop: "timeout", text: "Inspection timed out after 1 seconds" },
		{ stop: "signal", text: "Inspection aborted" },
	])("inspect keeps its text when its $stop stops a running command", async ({ stop, text }) => {
		const inspect = inspectWith("echo partial; sleep 30");
		const controller = new AbortController();
		const call = stop === "timeout" ? inspect(1) : inspect(30, controller.signal, () => controller.abort());
		await expect(call).rejects.toThrow(new RegExp(`^partial\n\n${text}$`));
	});
});
