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
	start: number;
}

export async function probeVideo(source: VideoSource): Promise<VideoInfo> {
	// Let the demuxer determine container start here (Matroska omits it with nofillin).
	const json = await source.probe(
		[
			"-show_entries",
			"format=duration,start_time:stream=index,codec_type,width,height,avg_frame_rate,time_base,sample_aspect_ratio:stream_disposition=default,attached_pic:stream_side_data=rotation,displaymatrix",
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
	if (transform?.displaymatrix !== undefined) {
		// FFprobe's rounded rotation also describes some mirrored, scaled or skewed matrices.
		const matrix = transform.displaymatrix.replace(/^\d+:/gm, "").trim().split(/\s+/).map(Number);
		const cos = [65536, 0, -65536, 0][rotation / 90];
		const sin = [0, 65536, 0, -65536][rotation / 90];
		const expected = [cos, -sin, 0, sin, cos, 0, 0, 0, 1073741824];
		if (matrix.length !== 9 || expected.some((value, i) => matrix[i] !== value)) {
			throw new Error("Unsupported display transform. Re-export with only right-angle rotation.");
		}
	}
	const swap = rotation % 180 !== 0;
	const fps = ratio(stream.avg_frame_rate, "/");
	const duration = Number(info.format.duration);
	return {
		stream: { ...stream, width, height },
		squareWidth,
		rotation,
		start: Number(info.format.start_time),
		metadata: {
			duration_seconds: Number.isFinite(duration) && duration >= 0 ? duration : null,
			width: swap ? height : squareWidth,
			height: swap ? squareWidth : height,
			source_fps: fps ? fps[0] / fps[1] : null,
			has_audio: info.streams.some((s) => s.codec_type === "audio"),
		},
	};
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
): VideoFrame[] | undefined {
	const base = ratio(info.stream.time_base, "/");
	if (!base || !Number.isFinite(info.start)) throw new Error(uncertain);
	const [origin, scale] = decimal(info.start);
	const tick = BigInt(base[0]) * scale;
	const units = BigInt(base[1]) * scale;
	const offset = origin * BigInt(base[1]);
	const [start, sd] = decimal(range.start_seconds);
	const [end, ed] = decimal(range.end_seconds);
	const [fps, fd] = decimal(range.frames?.fps ?? 0);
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
		const time = BigInt(pts) * tick - offset;
		const fromStart = time * sd - start * units;
		const inRange = fromStart >= 0n && time * ed < end * units;
		if (match[1] === "packet") {
			if (pastEnd) covered = true;
			if (packets.has(pts)) throw new Error(uncertain);
			packets.add(pts);
			continue;
		}
		if (previous === undefined && sought && fromStart > 0n) return;
		if (!packets.delete(pts) || (previous !== undefined && pts <= previous)) throw new Error(uncertain);
		previous = pts;
		const dims = /\|width=(\d+)\|height=(\d+)(?:\||$)/.exec(line);
		if (!dims || Number(dims[1]) !== info.stream.width || Number(dims[2]) !== info.stream.height)
			throw new Error("Video dimensions changed. Use a constant-resolution recording.");
		if (time * ed >= end * units) pastEnd = true;
		if (!inRange) continue;
		if (fps) {
			// First frame reaching this target, allowing only half a tick of sampling jitter.
			// Advance past *all* reached targets in one step, even across a long VFR gap.
			const reached = ((2n * fromStart + tick * sd) * fps) / (2n * units * sd * fd);
			if (reached < target) continue;
			target = reached + 1n;
		}
		frames.push({ pts, seconds: Number(time) / Number(units) });
		if (frames.length > 20) throw new Error("More than 20 frames. Shorten the interval or lower frames.fps.");
	}
	if (!covered || (sought && previous === undefined)) return;
	for (const pts of packets) {
		const time = BigInt(pts) * tick - offset;
		if (time * sd >= start * units && time * ed < end * units) throw new Error(uncertain);
	}
	if (!frames.length) throw new Error("No frames in this half-open range. Widen it or check the recording duration.");
	return frames;
}

export async function videoManifest(source: VideoSource, info: VideoInfo, range: VideoRange): Promise<VideoManifest> {
	if (!Number.isFinite(info.start)) throw new Error(uncertain);
	const seek = range.start_seconds > 2 ? Math.floor(info.start + range.start_seconds - 2) : undefined;
	const cutoff = Math.ceil(info.start + range.end_seconds + 1);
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
				"packet=pts:frame=pts,width,height:frame_side_data=",
				"-of",
				"compact",
			],
			8 * 1024 * 1024,
		);
		return selectFrames(output, info, range, start !== undefined, end !== undefined);
	};
	// A seek can skip the start. A packet cutoff can also flush reordered frames too early.
	// Fall back to a sequential decode; only an uncut pass can establish EOF.
	if (seek !== undefined && Number.isSafeInteger(seek) && Number.isSafeInteger(cutoff)) {
		const frames = await probe(seek, cutoff);
		if (frames) return { frames, seek };
	}
	if (Number.isSafeInteger(cutoff) && (info.metadata.duration_seconds ?? Infinity) > range.end_seconds + 1) {
		const frames = await probe(undefined, cutoff);
		if (frames) return { frames };
	}
	const frames = await probe();
	if (!frames) throw new Error(uncertain);
	return { frames };
}
