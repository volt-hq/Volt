import { Buffer } from "node:buffer";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createHelperProbeRunner } from "../src/core/review-probe/helper-runner.ts";
import { createProcessProbeTransport, spawnProbeHelper } from "../src/core/review-probe/process-transport.ts";
import type { ProbeTransportEvents } from "../src/core/review-probe/transport.ts";
import { files, identity, probePlan } from "./utilities/probe-client.ts";
import { ManualProbeClock } from "./utilities/probe-helper.ts";

vi.mock("node:child_process", { spy: true });

function pipe(fd: 3 | 5) {
	const last = vi.mocked(spawn).mock.results.at(-1);
	const stream = last?.type === "return" && last.value.stdio.at(fd);
	if (!(stream instanceof Writable)) throw new Error(`Missing helper fd ${fd}`);
	return stream;
}

function traceWrites(beforeFlush?: (size: number) => void) {
	const request = pipe(3);
	const write = request.write.bind(request);
	const trace = { sizes: [] as number[], pending: 0, peak: 0 };
	type Callback = (error?: Error | null) => void;
	request.write = (chunk: Uint8Array, encoding?: BufferEncoding | Callback, callback?: Callback) => {
		trace.sizes.push(chunk.length);
		trace.peak = Math.max(trace.peak, ++trace.pending);
		return write(chunk, (error) => {
			beforeFlush?.(chunk.length);
			trace.pending--;
			const done = typeof encoding === "function" ? encoding : callback;
			done?.(error);
		});
	};
	return trace;
}

function largeFile() {
	const content = Buffer.alloc(8 * 1024 * 1024);
	return { ...files[0], content, sha256: createHash("sha256").update(content).digest("hex") };
}

function executable(scenario: string) {
	const directory = mkdtempSync(join(tmpdir(), "volt-probe-"));
	onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
	const path = join(directory, `${scenario}.mjs`);
	const fixture = readFileSync(new URL("./fixtures/fake-probe-helper.mjs", import.meta.url), "utf8");
	writeFileSync(path, `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
	return path;
}

function launch(scenario: string, readable: ProbeTransportEvents["readable"]) {
	const eof = Promise.withResolvers<void>();
	const exit = Promise.withResolvers<[number | null, string | null]>();
	const failed = vi.fn();
	const transport = createProcessProbeTransport(executable(scenario))({
		readable,
		eof: eof.resolve,
		exit: (code, signal) => exit.resolve([code, signal]),
		failed,
	});
	onTestFinished(() => {
		transport.kill();
		transport.dispose();
	});
	return { transport, eof: eof.promise, exit: exit.promise, failed };
}

function startRunner(scenario: string) {
	const path = executable(scenario);
	const start = createProcessProbeTransport(path);
	const clock = new ManualProbeClock();
	const control = new AbortController();
	const eof = Promise.withResolvers<void>();
	const exit = vi.fn();
	const runner = createHelperProbeRunner((events) => {
		const transport = start({
			...events,
			eof() {
				events.eof();
				eof.resolve();
			},
			exit(code, signal) {
				exit(code, signal);
				events.exit(code, signal);
			},
		});
		onTestFinished(() => {
			transport.kill();
			transport.dispose();
		});
		return transport;
	}, clock);
	const opening = runner.open(probePlan(), control.signal, identity);
	return { opening, control, clock, eof: eof.promise, exit, directory: dirname(path) };
}

async function ready(scenario: string) {
	const { opening, ...state } = startRunner(scenario);
	const pair = await opening;
	if ("refused" in pair) throw new Error("Expected admission");
	return { pair, ...state };
}

describe.runIf(process.platform !== "win32")("POSIX probe helper", () => {
	it("starts only the requested helper with isolated descriptors and an empty environment", async () => {
		// CoreFoundation can create __CF_USER_TEXT_ENCODING during Node startup even with env -i.
		const emptyEnv = execFileSync(
			"/usr/bin/env",
			["-i", process.execPath, "-p", "JSON.stringify(Object.keys(process.env))"],
			{ encoding: "utf8" },
		);
		const path = executable("launch contract");
		const canary = openSync(join(dirname(path), "canary"), "wx");
		onTestFinished(() => closeSync(canary));
		vi.stubEnv("VOLT_PROBE_CANARY", "private");
		vi.stubEnv("NODE_V8_COVERAGE", dirname(path));
		onTestFinished(() => {
			vi.unstubAllEnvs();
		});
		const { child, request, result, liveness } = spawnProbeHelper(path);
		onTestFinished(() => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		});
		const exit = once(child, "exit");
		request.write(Buffer.from([0x01]));
		liveness.write(Buffer.from([0x2e]));
		const report = await text(result);
		expect(await exit).toEqual([0, null]);
		expect(JSON.parse(report)).toEqual({
			argv: [path, "pair"],
			cwd: "/",
			env: JSON.parse(emptyEnv),
			devNull: [true, true, true],
			inherited: false,
			request: 0x01,
			liveness: 0x2e,
		});
	});

	it("does not pass a deliberately inheritable high descriptor to the helper", () => {
		const path = executable("launch contract");
		const canary = openSync(join(dirname(path), "canary"), "wx");
		onTestFinished(() => closeSync(canary));
		const parent = fileURLToPath(new URL("./fixtures/probe-inheritance-parent.ts", import.meta.url));
		const fd = 64;
		const outcome = spawnSync(process.execPath, ["--experimental-strip-types", parent, path, String(fd)], {
			stdio: ["ignore", "pipe", "pipe", ...Array<"ignore">(fd - 3).fill("ignore"), canary],
			timeout: 10000,
		});
		expect(outcome.error).toBeUndefined();
		expect(outcome.status, outcome.stderr.toString()).toBe(0);
	});

	it.each(["node", "./private-helper", "/private-helper\0", "/dev/null/private-helper"])(
		"rejects an invalid or missing executable without exposing the path: %j",
		(path) => {
			expect(() => spawnProbeHelper(path)).toThrow(/^Review probe protocol\.$/);
		},
	);

	it("keeps one-second heartbeats flowing through a backpressured 36 MiB request", async () => {
		const bytes = Buffer.alloc(36 * 1024 * 1024, 0x5a);
		const received: number[] = [];
		const ticks: number[] = [];
		const second = Promise.withResolvers<void>();
		const { transport, exit, eof, failed } = launch("backpressure", (read) => {
			if (ticks.length < 3) ticks.push(performance.now());
			received.push(...read(1));
			if (ticks.length === 2) second.resolve();
			return true;
		});
		const writes = traceWrites();
		let sent = false;
		const writing = transport.writeRequest(bytes).then(() => {
			sent = true;
		});
		await second.promise;
		expect(sent).toBe(false);
		expect(writes.pending).toBe(1);
		await writing;
		expect(writes.peak).toBe(1);
		expect(writes.pending).toBe(0);
		expect(writes.sizes.every((size) => size > 0 && size <= 64 * 1024)).toBe(true);
		transport.closeRequest();
		await eof;
		expect(await exit).toEqual([0, null]);
		expect(failed).not.toHaveBeenCalled();
		expect(received.slice(0, 3)).toEqual([0x2e, 0x2e, 0x2e]);
		for (const delta of [ticks[1] - ticks[0], ticks[2] - ticks[1]]) {
			expect(delta).toBeGreaterThan(750);
			expect(delta).toBeLessThan(2000);
		}
		expect(Buffer.from(received.slice(3))).toEqual(createHash("sha256").update(bytes).digest());
	});

	it("offers short reads immediately and reoffers remaining bytes within the bound", async () => {
		const first = Promise.withResolvers<void>();
		const chunks: Uint8Array[] = [];
		const { transport, exit, eof } = launch("fragments", (read) => {
			chunks.push(read(2));
			first.resolve();
			return true;
		});
		await first.promise;
		expect(chunks).toEqual([Buffer.from([1])]);
		await transport.writeRequest(chunks[0]);
		await eof;
		expect(await exit).toEqual([0, null]);
		expect(chunks.every((chunk) => chunk.length <= 2)).toBe(true);
		expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3, 4, 5, 6]));
	});

	it("stops delivering a flooding result as soon as the reader refuses more", async () => {
		const sizes: number[] = [];
		const { exit } = launch("flood", (read) => {
			sizes.push(read(64).length);
			return false;
		});
		await exit;
		expect(sizes).toEqual([64]);
	});

	it("interrupts a blocked write without losing the reply after liveness EOF", async () => {
		const started = Promise.withResolvers<void>();
		const received: number[] = [];
		const { transport, exit, eof } = launch("blocked", (read) => {
			received.push(...read(64));
			started.resolve();
			return true;
		});
		const writing = transport.writeRequest(Buffer.alloc(8 * 1024 * 1024, 0x02));
		await started.promise;
		transport.closeRequest();
		await expect(writing).rejects.toThrow(/protocol/);
		await expect(transport.writeRequest(Buffer.of(1))).rejects.toThrow(/protocol/);
		transport.closeLiveness();
		await eof;
		expect(await exit).toEqual([0, null]);
		expect(received).toEqual([0x02, 0x31, 0]);
	});

	it("reports true result EOF before a still-running process exits", async () => {
		const { transport, exit, eof, failed } = launch("early-eof", () => false);
		await eof;
		await transport.writeRequest(Buffer.of(1));
		expect(await exit).toEqual([7, null]);
		expect(failed).not.toHaveBeenCalled();
	});

	it("reports a broken liveness pipe without mistaking it for result EOF", async () => {
		const { transport, exit, eof, failed } = launch("broken", () => false);
		const ended = vi.fn();
		void eof.then(ended);
		await vi.waitFor(() => expect(failed).toHaveBeenCalledWith(), { timeout: 5000 });
		expect(ended).not.toHaveBeenCalled();
		transport.closeRequest();
		expect(await exit).toEqual([0, null]);
	});

	it("closes liveness on abrupt parent death, without a cleanup handler", async () => {
		const path = executable("orphan");
		const parent = fileURLToPath(new URL("./fixtures/probe-transport-parent.ts", import.meta.url));
		const outcome = spawnSync(process.execPath, ["--experimental-strip-types", parent, path], {
			timeout: 10000,
		});
		expect(outcome.error).toBeUndefined();
		expect(outcome.signal, outcome.stderr.toString()).toBe("SIGKILL");
		await vi.waitFor(() => expect(readFileSync(join(dirname(path), "eof"), "utf8")).toBe("closed"), {
			timeout: 5000,
		});
	});

	it.each(["retiring", "refuse"])(
		"accepts %s after result EOF even if liveness closes before exit",
		async (scenario) => {
			vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
			onTestFinished(() => {
				vi.useRealTimers();
			});
			const { opening, eof, exit, clock } = startRunner(scenario);
			const live = pipe(5);
			const closed = once(live, "close");
			const outcome =
				scenario === "refuse"
					? opening
					: opening.then((pair) => {
							if ("refused" in pair) throw new Error("Expected admission");
							return pair.finish();
						});
			await eof;
			await closed;
			expect(exit).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1000);
			live.emit("error", new Error("late heartbeat error"));
			pipe(3).destroy();
			await expect(outcome).resolves.toEqual(scenario === "refuse" ? { refused: "busy" } : undefined);
			expect(exit).toHaveBeenCalledExactlyOnceWith(0, null);
			expect(clock.pending).toBe(0);
		},
	);

	it("releases the pair only after finished, EOF and clean exit", async () => {
		const { pair, clock, exit } = await ready("release");
		await pair.finish();
		expect(exit).toHaveBeenCalledExactlyOnceWith(0, null);
		expect(clock.pending).toBe(0);
	});

	it.each([
		["missing", 0, null],
		["nonzero", 7, null],
		["crash", null, "SIGKILL"],
	] as const)("does not report release after %s", async (scenario, code, signal) => {
		const { pair, clock, exit } = await ready(scenario);
		await expect(pair.finish()).rejects.toMatchObject({ reason: "cleanup" });
		expect(exit).toHaveBeenCalledExactlyOnceWith(code, signal);
		expect(clock.pending).toBe(0);
	});

	it("rejects a matching result sent after just a prefix of the final file", async () => {
		const { pair, control } = await ready("early-result");
		await expect(pair.run("base", [largeFile()], control.signal)).rejects.toMatchObject({ initiatedBy: "protocol" });
	});

	it("accepts a matching result after the entire multi-slice file", async () => {
		const { pair, control } = await ready("large");
		await expect(pair.run("base", [largeFile()], control.signal)).resolves.toMatchObject({ status: "success" });
		await pair.finish();
	});

	it("issues no more writes when a slice flushes at the deadline before the timer fires", async () => {
		const { pair, control, clock } = await ready("large");
		let atDeadline = 0;
		const writes = traceWrites((size) => {
			if (size === 64 * 1024 && !atDeadline) {
				atDeadline = writes.sizes.length;
				clock.advance(52_000, false);
			}
		});
		await expect(pair.run("base", [largeFile()], control.signal)).resolves.toMatchObject({ status: "timeout" });
		expect(atDeadline).toBeGreaterThan(0);
		expect(writes.sizes).toHaveLength(atDeadline);
		expect(clock.pending).toBe(0);
	});

	it("cancels mid-side and drains the release reply after liveness closes", async () => {
		const { pair, control, clock, exit, directory } = await ready("cancel");
		const side = pair.run("base", [largeFile()], control.signal);
		await vi.waitFor(() => expect(readFileSync(join(directory, "started"), "utf8")).toBe("side"), { timeout: 5000 });
		control.abort();
		await expect(side).rejects.toMatchObject({ name: "AbortError" });
		await expect(pair.finish()).rejects.toMatchObject({ name: "AbortError" });
		expect(exit).toHaveBeenCalledExactlyOnceWith(0, null);
		expect(clock.pending).toBe(0);
	});

	it("kills a helper that sent finished and EOF but outlived the runner's reserve", async () => {
		const { pair, clock, eof, exit, directory } = await ready("stubborn");
		const finishing = pair.finish();
		await eof;
		const pid = Number(readFileSync(join(directory, "pid"), "utf8"));
		clock.advance(122000);
		clock.advance(9999);
		expect(process.kill(pid, 0)).toBe(true);
		clock.advance(1);
		await expect(finishing).rejects.toMatchObject({ reason: "cleanup", initiatedBy: "timeout" });
		await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5000 });
		// dispose() stops event delivery even when the actual exit arrives after the kill.
		expect(exit).not.toHaveBeenCalled();
		expect(clock.pending).toBe(0);
	});
});
