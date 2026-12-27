import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as paths from "../src/core/tools/path-utils.ts";
import { checkDimensions, mediaProgram, runMedia, withVideoInput } from "../src/core/tools/video-input.ts";

const shell = { shellPath: undefined };
const range = { path: "movie.mp4", start_seconds: 0, end_seconds: 1 };
const name = "-one & two's $(literal);.mp4";
let cwd: string;

beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "video-input-test-"));
	for (const key of ["TEMP", "TMP", "TMPDIR"]) vi.stubEnv(key, cwd);
});
afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(cwd, { recursive: true, force: true });
});

describe("video input boundary", () => {
	it("rejects invalid final arguments before even probing a path", async () => {
		const resolve = vi.spyOn(paths, "resolveReadPathAsync");
		const read = vi.fn();
		for (const raw of [
			null,
			{},
			{ path: "" },
			{ path: "file", extra: true },
			{ path: "file", frames: {} },
			...[
				"@file://host/file",
				"https://host/file",
				"//host/share",
				"@\\\\.\\pipe\\x",
				"C:\\NUL.mp4",
				"\\??\\C:\\a",
				"@/dev/zero",
				"pipe:0",
				"$VOLT_SCRATCH_DIR/a",
				`\${VOLT_SCRATCH_DIR}/a`,
			].map((path) => ({ path })),
			{ ...range, start_seconds: 1 },
			{ ...range, start_seconds: -1 },
			{ ...range, end_seconds: Infinity },
			{ ...range, end_seconds: NaN },
			...[0, -1, NaN, Infinity, "1"].map((fps) => ({ ...range, frames: { fps } })),
			...[-1, 0.2, NaN, Infinity, 8192, "2"].map((x) => ({
				...range,
				frames: { crop: { x, y: 0, width: 2, height: 2 } },
			})),
			{ ...range, frames: { size: { width: 2001, height: 1 } } },
			{ ...range, frames: { filter: "a" } },
		])
			await expect(withVideoInput(cwd, shell, raw, undefined, false, read)).rejects.toThrow();
		await expect(withVideoInput(cwd, shell, range, undefined, true, read)).rejects.toThrow(/blocked/);
		expect(resolve).not.toHaveBeenCalled();
		expect(read).not.toHaveBeenCalled();
	});

	it("bounds dimensions, rejects directories and malformed input, and cleans up", async () => {
		for (const n of [0, 8193, NaN, 1.5]) expect(() => checkDimensions(n, 1)).toThrow();
		expect(() => checkDimensions(4097, 4096)).toThrow();
		await writeFile(join(cwd, name), "not a video");
		await expect(withVideoInput(cwd, shell, { path: "." }, undefined, false, vi.fn())).rejects.toThrow(/regular/);
		await expect(withVideoInput(cwd, shell, { path: name }, undefined, false, vi.fn())).rejects.toThrow(/MP4/);
		expect(await readdir(cwd)).toEqual([name]);
	});

	it("handles literal names, snapshots one file and cleans up after missing executables", async () => {
		vi.stubEnv("PATH", cwd);
		await writeFile(join(cwd, name), "0000ftypfake");
		for (const program of ["ffprobe", "ffmpeg"] as const) expect(() => mediaProgram(program)).toThrow(/not found/);
		await expect(
			withVideoInput(cwd, shell, { path: name }, undefined, true, async (source) => {
				expect(await readdir(cwd)).toHaveLength(2);
				return source.probe([], 128);
			}),
		).rejects.toThrow(/ffprobe not found/);
		expect(await readdir(cwd)).toEqual([name]);
	});

	it("caps active reads and isolates the post-hook input", async () => {
		await writeFile(join(cwd, name), "0000ftypfake");
		const input = { ...range, path: name, frames: { fps: 30 } };
		const reads = [0, 1].map(() =>
			withVideoInput(cwd, shell, input, undefined, false, async (_, request) => request?.frames?.fps),
		);
		input.frames.fps = 0;
		await expect(withVideoInput(cwd, shell, { path: name }, undefined, false, vi.fn())).rejects.toThrow(
			/already running/,
		);
		expect(await Promise.all(reads)).toEqual([30, 30]);
		expect(await readdir(cwd)).toEqual([name]);
	});
});

describe("bounded native media processes", () => {
	it("passes literal argv and does not inherit reporting or application variables", async () => {
		vi.stubEnv("FFREPORT", "file=report.log");
		const result = await runMedia(
			process.execPath,
			["-p", "process.env.FFREPORT || process.argv[1]", "--", name],
			cwd,
			new AbortController().signal,
			128,
		);
		expect(result.stdout.toString().trim()).toBe(name);
	});
	it("kills on excessive output or cancellation and waits for close", async () => {
		const controller = new AbortController();
		await expect(
			runMedia(
				process.execPath,
				["-e", "console.log('too long');setInterval(()=>{},1000)"],
				cwd,
				controller.signal,
				2,
			),
		).rejects.toThrow(/limit/);
		const waiting = runMedia(process.execPath, ["-e", "setInterval(()=>{},1000)"], cwd, controller.signal, 10);
		controller.abort();
		await expect(waiting).rejects.toThrow(/cancelled/);
		await expect(
			runMedia(process.execPath, ["-e", "setInterval(()=>{},1000)"], cwd, AbortSignal.timeout(100), 10),
		).rejects.toThrow(/cancelled/);
	});
});
