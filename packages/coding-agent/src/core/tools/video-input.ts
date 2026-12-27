import { spawn } from "node:child_process";
import { constants, createWriteStream } from "node:fs";
import { mkdtemp, open, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { defaultProbeExecutable, findNativeWindowsProgram, searchPath } from "../../utils/find-program.ts";
import { resolveReadPathAsync, resolveToCwd, type ToolPathShell } from "./path-utils.ts";

const closed = { additionalProperties: false };
const edge = Type.Integer({ minimum: 1, maximum: 8192 });
const offset = Type.Integer({ minimum: 0, maximum: 8191 });
const output = Type.Integer({ minimum: 1, maximum: 2000 });
export const videoReadSchema = Type.Object(
	{
		path: Type.String({
			minLength: 1,
			description: "Trusted local MP4, MOV or WebM recording; path alone returns metadata.",
		}),
		start_seconds: Type.Optional(
			Type.Number({ minimum: 0, description: "Inclusive start, relative to container start." }),
		),
		end_seconds: Type.Optional(
			Type.Number({ exclusiveMinimum: 0, description: "Exclusive end; supply both times to read frames." }),
		),
		frames: Type.Optional(
			Type.Object(
				{
					fps: Type.Optional(
						Type.Number({
							exclusiveMinimum: 0,
							description: "Sampling rate. Omit to read every frame (20 maximum).",
						}),
					),
					crop: Type.Optional(
						Type.Object(
							{ x: offset, y: offset, width: edge, height: edge },
							{ ...closed, description: "Exact crop in oriented display pixels, before resizing." },
						),
					),
					size: Type.Optional(
						Type.Object(
							{ width: output, height: output },
							{ ...closed, description: "Exact output size; otherwise fit within 1280 px without upscaling." },
						),
					),
				},
				closed,
			),
		),
	},
	closed,
);

export type VideoReadInput = Static<typeof videoReadSchema>;
export type VideoRange = VideoReadInput & { start_seconds: number; end_seconds: number };
export const MAX_PIXELS = 16_777_216;
const MAX_SOURCE = 2 * 1024 ** 3;
let active = 0;

export function checkDimensions(width: number, height: number): void {
	if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 8192) || width * height > MAX_PIXELS) {
		throw new Error("Invalid or oversized video dimensions. Use at most 8192 per axis and 16,777,216 pixels.");
	}
}

function localPath(value: string): void {
	const path = value.trim().replace(/^@/, "").trim().replaceAll("\\", "/");
	const drive = /^[a-z]:\/(?!\/)/i.test(path);
	const windows = process.platform === "win32" || drive;
	if (
		!path ||
		path.includes("\0") ||
		path.startsWith("//") ||
		/^\/(?:\?\?|device|dev|proc|sys)(?:\/|$)/i.test(path) ||
		(!drive && /^[a-z][a-z\d+.-]*:/i.test(path)) ||
		/(?:\$\{?|%)VOLT_SCRATCH_DIR/i.test(path) ||
		(windows &&
			(path.includes(":", drive ? 2 : 0) ||
				/(?:^|\/)(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|\/|$)/i.test(path)))
	) {
		throw new Error(
			"video_read requires a local file path, not a URL, device, UNC path or unresolved scratch alias.",
		);
	}
}

/** Recheck a private snapshot: extensions can replace or mutate the arguments after schema validation. */
export function videoArguments(raw: unknown): { path: string; range?: VideoRange } {
	const input: unknown = structuredClone(raw);
	if (!Check(videoReadSchema, input))
		throw new Error(
			"Invalid video_read arguments. Use finite times, positive fps and integer crop/size within bounds.",
		);
	const { path, start_seconds, end_seconds, frames } = input;
	localPath(path);
	if (start_seconds === undefined && end_seconds === undefined && frames === undefined) return { path };
	if (
		start_seconds === undefined ||
		end_seconds === undefined ||
		!Number.isFinite(start_seconds) ||
		!Number.isFinite(end_seconds) ||
		start_seconds < 0 ||
		start_seconds >= end_seconds ||
		(frames?.fps !== undefined && !(Number.isFinite(frames.fps) && frames.fps > 0))
	) {
		throw new Error(
			"Supply finite 0 <= start_seconds < end_seconds and optional positive fps, or only path for metadata.",
		);
	}
	const crop = frames?.crop;
	if (crop) {
		checkDimensions(crop.width, crop.height);
		if (crop.x + crop.width > 8192 || crop.y + crop.height > 8192)
			throw new Error("Crop exceeds the maximum display bounds.");
	}
	return { path, range: { path, start_seconds, end_seconds, frames } };
}

export function mediaProgram(name: "ffmpeg" | "ffprobe"): string {
	const exe =
		process.platform === "win32"
			? findNativeWindowsProgram(name)
			: searchPath(name, process.env.PATH, {
					platform: process.platform,
					candidatesFor: (path) => [path],
					probeExecutable: defaultProbeExecutable,
				}).executable;
	if (!exe) throw new Error(`${name} not found. Install FFmpeg and FFprobe on PATH and restart the Volt worker.`);
	return exe;
}

/** Settle only after close, including when cancellation or an output limit kills the child. */
export async function runMedia(
	exe: string,
	args: string[],
	cwd: string,
	signal: AbortSignal,
	maxOutput: number,
): Promise<{ stdout: Buffer; stderr: string }> {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawn(exe, args, {
			cwd,
			shell: false,
			windowsHide: true,
			stdio: ["ignore", "pipe", "pipe"],
			env: { SystemRoot: process.env.SystemRoot, LC_ALL: "C", AV_LOG_FORCE_NOCOLOR: "1" },
		});
		let failure: Error | undefined;
		function stop(error: Error) {
			if (failure) return;
			failure = error;
			child.kill("SIGKILL");
		}
		const abort = () => stop(new Error("Video read cancelled."));
		signal.addEventListener("abort", abort, { once: true });
		child.once("error", stop);
		function collect(stream: NodeJS.ReadableStream, limit: number) {
			const chunks: Buffer[] = [];
			let bytes = 0;
			stream.on("error", stop);
			stream.on("data", (chunk: Buffer) => {
				if (failure) return;
				bytes += chunk.length;
				if (bytes > limit)
					stop(new Error("Video output limit exceeded. Shorten the range or reduce frames.fps or frames.size."));
				else chunks.push(chunk);
			});
			return chunks;
		}
		const out = collect(child.stdout, maxOutput);
		const err = collect(child.stderr, 256 * 1024);
		child.once("close", (code) => {
			signal.removeEventListener("abort", abort);
			if (failure) return reject(failure);
			if (code !== 0)
				return reject(
					new Error(
						"Video decode failed. Check the recording and installed FFmpeg codecs or re-export as MP4/WebM.",
					),
				);
			resolve({ stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf8") });
		});
	});
}

export interface VideoSource {
	probe(options: string[], maxOutput: number): Promise<string>;
	decode(before: string[], after: string[], maxOutput: number): Promise<{ stdout: Buffer; stderr: string }>;
}

/** Give both programs the same seekable bytes, never a path they could reopen after a replacement. */
async function snapshot(path: string, directory: string, signal: AbortSignal): Promise<string[]> {
	const before = await stat(path, { bigint: true });
	if (!before.isFile()) throw new Error("Expected a regular video file.");
	if (before.size < 8 || before.size > MAX_SOURCE) throw new Error("Expected a non-empty recording up to 2 GiB.");
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
	try {
		const verify = async () => {
			const now = await file.stat({ bigint: true });
			if (
				!now.isFile() ||
				now.ino !== before.ino ||
				now.dev !== before.dev ||
				now.size !== before.size ||
				now.ctimeNs !== before.ctimeNs ||
				now.mtimeNs !== before.mtimeNs
			) {
				throw new Error("Video changed during read. Retry after recording finishes.");
			}
		};
		await verify();
		const header = Buffer.alloc(8);
		await file.read(header, 0, 8, 0);
		const webm = header.readUInt32BE() === 0x1a45dfa3;
		if (!webm && !/^(ftyp|moov|mdat|free|wide|skip|uuid)$/.test(header.toString("latin1", 4)))
			throw new Error("Expected MP4, MOV or WebM video.");
		const target = join(directory, webm ? "input.webm" : "input.mov");
		await pipeline(
			file.createReadStream({ autoClose: false, start: 0, end: Number(before.size) - 1 }),
			createWriteStream(target, { flags: "wx", mode: 0o600 }),
			{ signal },
		);
		await verify();
		if ((await stat(target, { bigint: true })).size !== before.size)
			throw new Error("Incomplete recording. Retry with a finished file.");
		return [
			"-max_alloc",
			"134217728",
			"-protocol_whitelist",
			"file",
			"-format_whitelist",
			"mov,mp4,m4a,3gp,3g2,mj2,matroska,webm",
			"-max_streams",
			"64",
			"-threads",
			"2",
			"-max_pixels",
			String(MAX_PIXELS),
			"-err_detect",
			"explode",
			...(webm ? ["-f", "matroska"] : ["-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0"]),
			"-i",
			target,
		];
	} finally {
		await file.close();
	}
}

export async function withVideoInput<T>(
	cwd: string,
	shell: ToolPathShell,
	raw: unknown,
	signal: AbortSignal | undefined,
	blockImages: boolean,
	read: (source: VideoSource, range?: VideoRange) => Promise<T>,
): Promise<T> {
	const { path, range } = videoArguments(raw);
	if (range && blockImages) throw new Error("Images are blocked. Supply only path for metadata.");
	localPath(cwd);
	localPath(resolveToCwd(path, cwd, shell));
	if (active >= 2) throw new Error("Two video reads are already running. Retry when one finishes.");
	const timer = AbortSignal.timeout(30_000);
	const deadline = signal ? AbortSignal.any([timer, signal]) : timer;
	deadline.throwIfAborted();
	active++;
	let directory: string | undefined;
	try {
		const resolved = await realpath(await resolveReadPathAsync(path, cwd, shell));
		localPath(resolved);
		const dir = await mkdtemp(join(tmpdir(), "volt-video-"));
		directory = dir;
		const input = await snapshot(resolved, dir, deadline);
		const result = await read(
			{
				async probe(options, limit) {
					const { stdout, stderr } = await runMedia(
						mediaProgram("ffprobe"),
						["-v", "error", ...options, ...input],
						dir,
						deadline,
						limit,
					);
					if (stderr.trim())
						throw new Error("Video probe reported errors. Re-export the recording before retrying.");
					return stdout.toString("utf8");
				},
				decode(before, after, limit) {
					return runMedia(
						mediaProgram("ffmpeg"),
						[
							"-hide_banner",
							"-nostdin",
							"-nostats",
							"-xerror",
							"-copyts",
							"-noautorotate",
							"-filter_threads",
							"1",
							...before,
							...input,
							...after,
						],
						dir,
						deadline,
						limit,
					);
				},
			},
			range,
		);
		deadline.throwIfAborted();
		return result;
	} catch (error) {
		if (timer.aborted) throw new Error("Video read timed out after 30 seconds. Use a shorter recording or range.");
		throw error;
	} finally {
		active--;
		if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 3 });
	}
}
