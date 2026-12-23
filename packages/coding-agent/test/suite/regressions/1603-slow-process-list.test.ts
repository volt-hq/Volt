import { execFile, execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalBashOperations } from "../../../src/core/tools/bash.ts";
import { runPrReviewGit } from "../../../src/daemon/pr-review-git.ts";
import { readProcessTable, readProcessTableSync } from "../../../src/utils/process-table.ts";
import { expectEnded, killStarted, waitForPid, writeSleeper } from "../../utilities/process-tree.ts";

/** The longest the event loop stood still while `run` ran, in milliseconds. */
async function longestPause(run: () => Promise<unknown>): Promise<number> {
	let longest = 0;
	let last = performance.now();
	const tick = () => {
		const now = performance.now();
		longest = Math.max(longest, now - last);
		last = now;
	};
	const timer = setInterval(tick, 20);
	try {
		await run();
	} finally {
		clearInterval(timer);
	}
	tick();
	return longest;
}

// Windows ends a command's tree with taskkill and reads no process list.
describe.skipIf(process.platform === "win32")("regression #1603: a process list that is slow to read", () => {
	const started: number[] = [];
	let directory: string;
	let sleeper: string;

	beforeEach(() => {
		directory = realpathSync(mkdtempSync(join(tmpdir(), "volt-1603-")));
		sleeper = writeSleeper(directory);
		vi.stubEnv("PATH", `${directory}${delimiter}${process.env.PATH ?? ""}`);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		killStarted(started);
		rmSync(directory, { recursive: true, force: true });
	});

	const pidFile = (name: string) => join(directory, `${name}.pid`);

	/** Puts a program `name` that runs the shell lines `body` first on PATH. */
	function writeProgram(name: string, body: string): void {
		const path = join(directory, name);
		writeFileSync(path, `#!/bin/sh\n${body}\n`);
		chmodSync(path, 0o755);
	}

	/** Puts a `ps` first on PATH that logs each call, then runs the shell lines `body`. */
	function writePs(body: string): void {
		writeFileSync(join(directory, "ps.log"), "");
		writeProgram("ps", `echo "$PPID" >> "${join(directory, "ps.log")}"\n${body}`);
	}
	const writeSlowPs = () => writePs(`sleep 3\nexec /bin/ps "$@"`);
	const psCalls = () => readFileSync(join(directory, "ps.log"), "utf8").split("\n").length - 1;

	/** Runs a shell line as the bash tool does; `stop` cancels it and answers once the call has ended. */
	function startCommand(line: string): { stop: () => Promise<void> } {
		const controller = new AbortController();
		const call = createLocalBashOperations().exec(line, directory, { onData: () => {}, signal: controller.signal });
		const stopped = expect(call).rejects.toThrow("aborted");
		return {
			stop: () => {
				controller.abort();
				return stopped;
			},
		};
	}

	/**
	 * Runs a process that, as Volt does, starts a program, stops it, and then runs `exit` (statements) while the
	 * process list may still be read. Answers the program's pid once that process has exited.
	 */
	async function quitAfterStop(exit: string): Promise<number> {
		const driver = join(directory, "driver.mjs");
		const execModule = new URL("../../../src/core/exec.ts", import.meta.url).href;
		writeFileSync(
			driver,
			`import { statSync } from "node:fs";
import { execCommand } from ${JSON.stringify(execModule)};
const [, , sleeper, pidFile] = process.argv;
const controller = new AbortController();
void execCommand(process.execPath, [sleeper, pidFile], process.cwd(), { signal: controller.signal });
while (!statSync(pidFile, { throwIfNoEntry: false })?.size) await new Promise((resolve) => setTimeout(resolve, 20));
controller.abort();
${exit}`,
		);
		await promisify(execFile)(
			process.execPath,
			["--experimental-strip-types", "--disable-warning=ExperimentalWarning", driver, sleeper, pidFile("command")],
			{ cwd: directory },
		);
		return waitForPid(pidFile("command"), started);
	}

	it("a command does not outlive a Volt that exits as soon as it stopped it", async () => {
		await expectEnded([await quitAfterStop("process.exit(0);")]);
	});

	// Linux reads /proc, which no program on PATH can slow down.
	describe.runIf(process.platform === "darwin")("on macOS", () => {
		it("a stopped command leaves no program with a process group of its own, and the event loop runs on", async () => {
			writeSlowPs();
			const node = `"${process.execPath}" "${sleeper}"`;
			// Job control gives the background program its own process group; the shell then becomes the command.
			const command = startCommand(
				`set -m; ${node} "${pidFile("detached")}" & set +m; exec ${node} "${pidFile("command")}"`,
			);
			const pids = [await waitForPid(pidFile("command"), started), await waitForPid(pidFile("detached"), started)];
			const groups = execFileSync("/bin/ps", ["-o", "pgid=", "-p", pids.join(",")], { encoding: "utf8" });
			expect(new Set(groups.trim().split(/\s+/)).size).toBe(2);

			expect.soft(await longestPause(command.stop)).toBeLessThan(500);
			await expectEnded(pids);
		});

		it("a stop ends the command, its process group and the call when `ps` never answers", async () => {
			writePs("trap '' TERM\nwhile :; do sleep 1; done");
			const command = startCommand(
				`exec "${process.execPath}" "${sleeper}" "${pidFile("command")}" child "${pidFile("child")}"`,
			);
			const pids = [await waitForPid(pidFile("command"), started), await waitForPid(pidFile("child"), started)];
			const stoppedAt = performance.now();
			await command.stop();
			expect(performance.now() - stoppedAt).toBeLessThan(7000);
			await expectEnded(pids);
		});

		it("a command does not outlive a Volt that exits while the process list is read for its stop", async () => {
			writeSlowPs();
			await expectEnded([await quitAfterStop("setTimeout(() => process.exit(0), 500);")]);
			// The stop's read, and one at the exit.
			expect(psCalls()).toBeLessThanOrEqual(2);
		});

		it("Git that prints past its limit is stopped once", async () => {
			writeSlowPs();
			writeProgram("git", "head -c 1100000 /dev/zero\nwhile :; do echo more; sleep 0.05; done");
			expect(await runPrReviewGit(["config", "--list"], directory)).toMatchObject({ ok: false, stdout: "" });
			expect(psCalls()).toBe(1);
		});

		it("the read that blocks gives up after a second, and the one that does not waits longer", async () => {
			writeSlowPs();
			const startedAt = performance.now();
			expect(readProcessTableSync()).toBeUndefined();
			expect(performance.now() - startedAt).toBeLessThan(2500);
			expect((await readProcessTable())?.runs(process.pid)).toBe(true);
		});
	});
});
