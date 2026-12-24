import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VOLTD_EXTENSION_DISPOSE_TIMEOUT_MS } from "../../../src/daemon/main.ts";
import { DAEMON_SHUTDOWN_TIMEOUT_MS } from "../../../src/daemon/spawn.ts";
import { WORKERS_STOP_TIMEOUT_MS } from "../../../src/daemon/worker-registry.ts";
import { expectEnded, killStarted, processIsAlive, waitForPid, writeSleeper } from "../../utilities/process-tree.ts";

describe("regression #1616: a daemon stopped while a worker is stuck", () => {
	it("is signalled only once every limit of its own has passed, also when it began to stop 1 s late", () => {
		expect(DAEMON_SHUTDOWN_TIMEOUT_MS).toBeGreaterThan(
			WORKERS_STOP_TIMEOUT_MS + VOLTD_EXTENSION_DISPOSE_TIMEOUT_MS + 1_000,
		);
	});

	// Windows terminates a stuck worker at once: no exit of the daemon can interrupt that.
	describe.skipIf(process.platform === "win32")("that exits while it kills the worker", () => {
		const started: number[] = [];
		let directory: string;
		let sleeper: string;

		beforeEach(() => {
			directory = realpathSync(mkdtempSync(join(tmpdir(), "volt-1616-")));
			sleeper = writeSleeper(directory);
		});

		afterEach(() => {
			vi.unstubAllEnvs();
			killStarted(started);
			rmSync(directory, { recursive: true, force: true });
		});

		const pidFile = (name: string) => join(directory, `${name}.pid`);
		const node = (...args: string[]) => [process.execPath, ...args].map((arg) => `"${arg}"`).join(" ");

		/**
		 * Runs a process that, as the daemon does, starts and holds the trees of the shell lines `lines`, each a
		 * detached process, waits for the programs `names` to write their pid files, begins to end the first tree,
		 * and then runs `exit` (statements). Answers the programs' pids once that process has exited.
		 */
		async function exitWhileEnding(lines: string[], names: string[], exit: string): Promise<number[]> {
			const driver = join(directory, "driver.mjs");
			const processTree = new URL("../../../src/daemon/process-tree.ts", import.meta.url).href;
			writeFileSync(
				driver,
				`import { spawn } from "node:child_process";
import { existsSync, statSync, writeFileSync } from "node:fs";
import { ProcessTreeHold } from ${JSON.stringify(processTree)};
const holds = ${JSON.stringify(lines)}.map((line) => {
	const child = spawn("/bin/sh", ["-c", line], { detached: true, stdio: "ignore" });
	return new ProcessTreeHold(child.pid, () => child.exitCode !== null || child.signalCode !== null);
});
const written = (file) => statSync(file, { throwIfNoEntry: false })?.size;
while (!${JSON.stringify(names.map(pidFile))}.every(written)) await new Promise((resolve) => setTimeout(resolve, 20));
void holds[0].end();
${exit}`,
			);
			await promisify(execFile)(
				process.execPath,
				["--experimental-strip-types", "--disable-warning=ExperimentalWarning", driver],
				{ cwd: directory },
			);
			return Promise.all(names.map((name) => waitForPid(pidFile(name), started)));
		}

		it("takes the worker and its descendants with it, and nothing that left the tree or that it is not killing", async () => {
			const [worker, child, orphan, other] = await exitWhileEnding(
				[
					// The orphan's parent exits; the orphan stays in the worker's process group.
					`${node(sleeper, pidFile("left"), "orphan", pidFile("orphan"))}; exec ${node(sleeper, pidFile("worker"), "child", pidFile("child"))}`,
					`exec ${node(sleeper, pidFile("other"))}`,
				],
				["worker", "child", "orphan", "other"],
				"process.exit(0);",
			);
			await expectEnded([worker, child]);
			expect(processIsAlive(orphan)).toBe(true);
			expect(processIsAlive(other)).toBe(true);
		});

		it("takes a descendant with it that ignored SIGTERM and lost its parent to it", async () => {
			const stubborn = join(directory, "stubborn.mjs");
			const terminated = join(directory, "terminated");
			writeFileSync(
				stubborn,
				`import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => writeFileSync(${JSON.stringify(terminated)}, ""));
writeFileSync(${JSON.stringify(pidFile("stubborn"))}, String(process.pid));
setInterval(() => {}, 1_000);
setTimeout(() => process.exit(0), 120_000);
`,
			);
			await expectEnded(
				await exitWhileEnding(
					[`(${node(stubborn)} & wait) & exec ${node(sleeper, pidFile("worker"))}`],
					["worker", "stubborn"],
					`while (!existsSync(${JSON.stringify(terminated)})) await new Promise((resolve) => setTimeout(resolve, 5));
process.exit(0);`,
				),
			);
		});

		// Linux reads /proc, which no program on PATH can slow down.
		it.runIf(process.platform === "darwin")(
			"kills the worker, and exits within 2 s, when `ps` takes 3 s",
			async () => {
				const ps = join(directory, "ps");
				writeFileSync(ps, `#!/bin/sh\nsleep 3\nexec /bin/ps "$@"\n`);
				chmodSync(ps, 0o755);
				vi.stubEnv("PATH", `${directory}${delimiter}${process.env.PATH ?? ""}`);
				const exitTime = join(directory, "exit-time");
				const pids = await exitWhileEnding(
					[`exec ${node(sleeper, pidFile("worker"))}`],
					["worker"],
					`let exitedAt;
// The last exit listener: it runs once the others are done.
process.on("exit", () => writeFileSync(${JSON.stringify(exitTime)}, String(performance.now() - exitedAt)));
setTimeout(() => {
	exitedAt = performance.now();
	process.exit(0);
}, 500);`,
				);
				await expectEnded(pids);
				expect(Number(readFileSync(exitTime, "utf8"))).toBeLessThan(2_000);
			},
		);
	});
});
