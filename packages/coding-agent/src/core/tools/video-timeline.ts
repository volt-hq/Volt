import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import { checkDimensions, type VideoRange, type VideoSource } from "./video-input.ts";

const optionalText = Type.Optional(Type.String());
const streamSchema = Type.Object({
	index: Type.Integer({ minimum: 0 }),
	codec_type: Type.String(),
	width: Type.Optional(Type.Integer()),
	height: Type.Optional(Type.Integer()),
	sample_aspect_ratio: optionalText,
	avg_frame_rate: optionalText,
	time_base: optionalText,
	start_pts: Type.Optional(Type.Integer()),
	disposition: Type.Object({ default: Type.Integer(), attached_pic: Type.Integer() }),
	side_data_list: Type.Optional(
		Type.Array(Type.Object({ displaymatrix: optionalText, rotation: Type.Optional(Type.Number()) })),
	),
});
const infoSchema = Type.Object({
	streams: Type.Array(streamSchema),
	format: Type.Object({ duration: optionalText, start_time: optionalText }),
});

function ratio(value: string | undefined, separator: string): [number, number] | undefined {
	if (!value) return;
	const parts = value.split(separator).map(Number);
	if (parts.length === 2 && parts.every((n) => Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647))
		return [parts[0], parts[1]];
}

export interface VideoInfo {
	metadata: {
		duration_seconds: number | null;
		width: number;
		height: number;
		source_fps: number | null;
		has_audio: boolean;
	};
	stream: Static<typeof streamSchema> & { width: number; height: number };
	squareWidth: number;
	rotation: number;
	start: [bigint, bigint] | undefined;
}

/** FFprobe rounds the container start to microseconds. Recover its exact stream time, not necessarily video. */
function containerStart(info: Static<typeof infoSchema>): VideoInfo["start"] {
	const start = Number(info.format.start_time);
	const reported = Number.isFinite(start) ? decimal(start) : undefined;
	let earliest: VideoInfo["start"];
	for (const stream of info.streams) {
		const base = ratio(stream.time_base, "/");
		const pts = stream.start_pts;
		if (stream.disposition.attached_pic || pts === undefined || !Number.isSafeInteger(pts) || !base) continue;
		const time = BigInt(pts) * BigInt(base[0]);
		const units = BigInt(base[1]);
		if (reported) {
			const delta = (time * reported[1] - reported[0] * units) * 2_000_000n;
			const limit = units * reported[1];
			if (delta < -limit || delta > limit) continue;
		}
		if (!earliest || time * earliest[1] < earliest[0] * units) earliest = [time, units];
	}
	return earliest ?? reported;
}

function checkMatrix(
	displaymatrix: string,
	rotation: number,
	width: number,
	height: number,
	squareWidth: number,
): void {
	// FFprobe's rounded rotation also describes some mirrored, scaled or skewed matrices.
	const matrix = displaymatrix.replaceAll("\\n", "\n").replace(/^\d+:/gm, "").trim().split(/\s+/).map(Number);
	const cos = [65536, 0, -65536, 0][rotation / 90];
	const sin = [0, 65536, 0, -65536][rotation / 90];
	// MOV can restore the origin in coded or aspect-corrected track coordinates (16.16 fixed point).
	const atOrigin = (w: number) =>
		matrix[6] === Math.max(0, -cos * w, -sin * height) && matrix[7] === Math.max(0, sin * w, -cos * height);
	const translated = matrix[6] !== 0 || matrix[7] !== 0;
	if (
		matrix.length !== 9 ||
		[cos, -sin, 0, sin, cos, 0].some((value, i) => matrix[i] !== value) ||
		matrix[8] !== 1073741824 ||
		(translated && !atOrigin(width) && !atOrigin(squareWidth))
	) {
		throw new Error("Unsupported display transform. Re-export with only right-angle rotation.");
	}
}

const frameEntries = "frame=pts,width,height,sample_aspect_ratio:frame_side_data=rotation,displaymatrix";

function checkFrameDisplay(line: string, info: VideoInfo): void {
	const sar = /\|sample_aspect_ratio=([^|]+)/.exec(line)?.[1];
	if (sar && sar !== "N/A" && sar !== "0:1") {
		const aspect = ratio(sar, ":");
		if (!aspect || Math.round((info.stream.width * aspect[0]) / aspect[1]) !== info.squareWidth)
			throw new Error("Video sample aspect ratio changed. Re-export with a constant display size.");
	}
	// Compact FFprobe output can prefix frame side-data fields with their section name.
	for (const [, rotation] of line.matchAll(/[|:]rotation=([^|]+)/g)) {
		if (((Number(rotation) % 360) + 360) % 360 !== info.rotation)
			throw new Error("Unsupported frame display transform. Re-export with constant rotation.");
	}
	for (const [, matrix] of line.matchAll(/[|:]displaymatrix=([^|]+)/g)) {
		checkMatrix(matrix, info.rotation, info.stream.width, info.stream.height, info.squareWidth);
	}
}

export async function probeVideo(source: VideoSource): Promise<VideoInfo> {
	// Let the demuxer determine container start here (Matroska omits it with nofillin).
	const json = await source.probe(
		[
			"-show_entries",
			"format=duration,start_time:stream=index,codec_type,width,height,avg_frame_rate,time_base,start_pts,sample_aspect_ratio:stream_disposition=default,attached_pic:stream_side_data=rotation,displaymatrix",
			"-of",
			"json",
		],
		256 * 1024,
	);
	const info: unknown = JSON.parse(json);
	if (!Check(infoSchema, info)) throw new Error("Invalid video metadata. Try re-exporting as MP4.");
	const videos = info.streams.filter((s) => s.codec_type === "video" && !s.disposition.attached_pic);
	const stream = videos.find((s) => s.disposition.default) ?? videos[0];
	if (!stream?.width || !stream.height) throw new Error("No playable non-cover video stream with known dimensions.");
	const { width, height } = stream;
	checkDimensions(width, height);
	const sar = stream.sample_aspect_ratio;
	const aspect = !sar || sar === "N/A" || sar === "0:1" ? [1, 1] : ratio(sar, ":");
	if (!aspect) throw new Error("Unsupported video sample aspect ratio.");
	const squareWidth = Math.round((width * aspect[0]) / aspect[1]);
	checkDimensions(squareWidth, height);
	const transforms =
		stream.side_data_list?.filter((s) => s.displaymatrix !== undefined || s.rotation !== undefined) ?? [];
	const transform = transforms[0];
	const rotation = (((transform?.rotation ?? 0) % 360) + 360) % 360;
	if (rotation % 90 || transforms.length > 1) throw new Error("Only one right-angle rotation is supported.");
	if (transform?.displaymatrix !== undefined)
		checkMatrix(transform.displaymatrix, rotation, width, height, squareWidth);
	const swap = rotation % 180 !== 0;
	const fps = ratio(stream.avg_frame_rate, "/");
	const duration = Number(info.format.duration);
	const result: VideoInfo = {
		stream: { ...stream, width, height },
		squareWidth,
		rotation,
		start: containerStart(info),
		metadata: {
			duration_seconds: Number.isFinite(duration) && duration >= 0 ? duration : null,
			width: swap ? height : squareWidth,
			height: swap ? squareWidth : height,
			source_fps: fps ? fps[0] / fps[1] : null,
			has_audio: info.streams.some((s) => s.codec_type === "audio"),
		},
	};
	// H.264 may signal orientation only on the first frame. Check it even for metadata and late seeks.
	const first = await source.probe(
		[
			"-select_streams",
			String(stream.index),
			"-read_intervals",
			"%+#1",
			"-show_entries",
			frameEntries,
			"-of",
			"compact",
		],
		256 * 1024,
	);
	for (const line of first.split(/\r?\n/)) checkFrameDisplay(line, result);
	return result;
}

export interface VideoFrame {
	pts: number;
	seconds: number;
}
export interface VideoManifest {
	frames: VideoFrame[];
	seek?: number;
}

// Compare in integer units. In particular, do not round a boundary to the stream time base.
function decimal(value: number): [bigint, bigint] {
	const [mantissa, exponent] = value.toString().split("e");
	const places = (mantissa.split(".")[1]?.length ?? 0) - Number(exponent ?? 0);
	return [BigInt(mantissa.replace(".", "")) * 10n ** BigInt(Math.max(0, -places)), 10n ** BigInt(Math.max(0, places))];
}

const uncertain = "Cannot verify video presentation timestamps. Re-export with complete, unique frame timestamps.";

/** Uncut EOF, or a decoded end witness *before* decoder flush. A late reference packet is not a witness. */
function selectFrames(
	output: string,
	info: VideoInfo,
	range: VideoRange,
	sought: boolean,
	cut: boolean,
): VideoFrame[] | "missed-start" | "unconfirmed-end" {
	const base = ratio(info.stream.time_base, "/");
	if (!base || !info.start) throw new Error(uncertain);
	const [origin, scale] = info.start;
	const tick = BigInt(base[0]) * scale;
	const units = BigInt(base[1]) * scale;
	const offset = origin * BigInt(base[1]);
	const [start, sd] = decimal(range.start_seconds);
	const [end, ed] = decimal(range.end_seconds);
	const [fps, fd] = decimal(range.frames?.fps ?? 0);
	const position = (pts: number) => {
		const time = BigInt(pts) * tick - offset;
		const seconds = Number(time) / Number(units);
		// Reusing a returned label means equality. Keep every other boundary exact, without a jitter window.
		const fromStart = seconds === range.start_seconds ? 0n : time * sd - start * units;
		const atEnd = seconds === range.end_seconds || time * ed >= end * units;
		return { seconds, fromStart, atEnd };
	};
	let target = 0n;
	let previous: number | undefined;
	let pastEnd = false;
	let covered = !cut;
	const frames: VideoFrame[] = [];
	const packets = new Set<number>();
	for (const line of output.split(/\r?\n/)) {
		if (!line) continue;
		const match = /^(packet|frame)\|pts=(-?\d+)(?:\||$)/.exec(line);
		if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error(uncertain);
		const pts = Number(match[2]);
		if (match[1] === "packet") {
			if (pastEnd) covered = true;
			if (packets.has(pts)) throw new Error(uncertain);
			packets.add(pts);
			continue;
		}
		const { seconds, fromStart, atEnd } = position(pts);
		if (previous === undefined && sought && fromStart > 0n) return "missed-start";
		if (!packets.delete(pts) || (previous !== undefined && pts <= previous)) throw new Error(uncertain);
		previous = pts;
		const dims = /\|width=(\d+)\|height=(\d+)(?:\||$)/.exec(line);
		if (!dims || Number(dims[1]) !== info.stream.width || Number(dims[2]) !== info.stream.height)
			throw new Error("Video dimensions changed. Use a constant-resolution recording.");
		checkFrameDisplay(line, info);
		if (atEnd) pastEnd = true;
		if (fromStart < 0n || atEnd) continue;
		if (fps) {
			// First frame reaching this target, allowing only half a tick of sampling jitter.
			// Advance past *all* reached targets in one step, even across a long VFR gap.
			const reached = ((2n * fromStart + tick * sd) * fps) / (2n * units * sd * fd);
			if (reached < target) continue;
			target = reached + 1n;
		}
		frames.push({ pts, seconds });
		if (frames.length > 20) throw new Error("More than 20 frames. Shorten the interval or lower frames.fps.");
	}
	if (sought && previous === undefined) return "missed-start";
	if (!covered) return "unconfirmed-end";
	for (const pts of packets) {
		const { fromStart, atEnd } = position(pts);
		if (fromStart >= 0n && !atEnd) throw new Error(uncertain);
	}
	if (!frames.length) throw new Error("No frames in this half-open range. Widen it or check the recording duration.");
	return frames;
}

export async function videoManifest(source: VideoSource, info: VideoInfo, range: VideoRange): Promise<VideoManifest> {
	if (!info.start) throw new Error(uncertain);
	const startSeconds = Number(info.start[0]) / Number(info.start[1]);
	const seek = range.start_seconds > 2 ? Math.floor(startSeconds + range.start_seconds - 2) : undefined;
	const cutoff = Math.ceil(startSeconds + range.end_seconds + 1);
	const probe = async (start?: number, end?: number) => {
		const intervals =
			start !== undefined || end !== undefined ? ["-read_intervals", `${start ?? ""}%${end ?? ""}`] : [];
		const output = await source.probe(
			[
				"-fflags",
				"+nofillin",
				"-select_streams",
				String(info.stream.index),
				...intervals,
				"-show_entries",
				`packet=pts:${frameEntries}`,
				"-of",
				"compact",
			],
			8 * 1024 * 1024,
		);
		return selectFrames(output, info, range, start !== undefined, end !== undefined);
	};
	// Only an uncut pass can establish EOF. Keep a successful seek unless it missed the start.
	if (seek !== undefined && Number.isSafeInteger(seek) && Number.isSafeInteger(cutoff)) {
		let frames = await probe(seek, cutoff);
		if (frames === "unconfirmed-end") frames = await probe(seek);
		if (Array.isArray(frames)) return { frames, seek };
	}
	if (Number.isSafeInteger(cutoff) && (info.metadata.duration_seconds ?? Infinity) > range.end_seconds + 1) {
		const frames = await probe(undefined, cutoff);
		if (Array.isArray(frames)) return { frames };
	}
	const frames = await probe();
	if (!Array.isArray(frames)) throw new Error(uncertain);
	return { frames };
}
