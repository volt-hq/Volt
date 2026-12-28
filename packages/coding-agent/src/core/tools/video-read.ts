import type { ImageContent, TextContent } from "@hansjm10/volt-ai";
import type { ToolDefinition } from "../extensions/types.ts";
import { presentVideoRead, videoFrameLabel } from "./presenters.ts";
import { type VideoRange, type VideoSource, videoReadSchema, withVideoInput } from "./video-input.ts";
import { probeVideo, type VideoInfo, videoManifest } from "./video-timeline.ts";

export interface VideoReadOptions {
	shellPath?: string;
	blockImages?: boolean;
}

export function createVideoReadToolDefinition(
	cwd: string,
	options?: VideoReadOptions,
): ToolDefinition<typeof videoReadSchema, VideoReadDetails> {
	return {
		name: "video_read",
		label: "video_read",
		description:
			"Inspect a trusted local screen recording with FFprobe and FFmpeg. Supply path alone for metadata or both times for timestamped frames in [start_seconds, end_seconds). Omit frames.fps for every frame. At most 20 frames and 3 MiB base64; no audio extraction. With images blocked only metadata is available.",
		promptSnippet: "Inspect local recordings and timestamped frames",
		promptGuidelines: [
			"Use video_read for visual regressions in trusted local recordings. Start with path alone for metadata, scan sparsely with frames.fps, then narrow the range. Sparse samples can miss flashes: omit fps to inspect every frame around the change, or isolate one using its timestamp and the next as the exclusive end.",
		],
		parameters: videoReadSchema,
		present: presentVideoRead,
		async execute(_id, input, signal, _onUpdate, ctx) {
			if (!ctx.model?.input.includes("image")) throw new Error("video_read requires an image-capable model.");
			return withVideoInput(
				cwd,
				{ shellPath: options?.shellPath },
				input,
				signal,
				options?.blockImages === true,
				readVideo,
			);
		},
	};
}

const MAX_BASE64 = 3 * 1024 * 1024;
const invalid = "Decoded video did not match the frame manifest. Try a shorter range or re-export the recording.";
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

export interface VideoReadDetails {
	metadata: VideoInfo["metadata"];
	width: number;
	height: number;
	timestamps: number[];
}

function geometry(info: VideoInfo, frames: VideoRange["frames"]) {
	const { crop, size } = frames ?? {};
	const { width, height } = crop ?? info.metadata;
	if (crop && (crop.x + width > info.metadata.width || crop.y + height > info.metadata.height)) {
		throw new Error(
			`Crop outside ${info.metadata.width}x${info.metadata.height} display pixels. Check path-only metadata.`,
		);
	}
	const scale = Math.min(1, 1280 / Math.max(width, height));
	const out = size ?? {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
	// Resolve SAR and chroma subsampling before display-coordinate operations, even for odd x/y.
	const filters = [`scale=${info.squareWidth}:${info.stream.height}`, "format=rgb24", "setsar=1"];
	if (info.rotation === 90) filters.push("transpose=cclock");
	if (info.rotation === 180) filters.push("hflip", "vflip");
	if (info.rotation === 270) filters.push("transpose=clock");
	if (crop) filters.push(`crop=${width}:${height}:${crop.x}:${crop.y}:exact=1`);
	if (width !== out.width || height !== out.height) filters.push(`scale=${out.width}:${out.height}`, "setsar=1");
	return { ...out, filters };
}

/** Walk PNG chunks, not byte delimiters: compressed pixels may themselves contain an IEND marker. */
function imageEnd(data: Buffer, start: number, width: number, height: number): number {
	if (!data.subarray(start, start + 8).equals(pngSignature)) throw new Error(invalid);
	let pixels = false;
	for (let pos = start + 8; pos + 12 <= data.length; ) {
		const length = data.readUInt32BE(pos);
		const type = data.toString("latin1", pos + 4, pos + 8);
		const end = pos + length + 12;
		if (end > data.length) throw new Error(invalid);
		if (
			pos === start + 8 &&
			(type !== "IHDR" ||
				length !== 13 ||
				data.readUInt32BE(pos + 8) !== width ||
				data.readUInt32BE(pos + 12) !== height)
		)
			throw new Error(invalid);
		if (type === "IDAT" && length) pixels = true;
		if (type === "IEND") {
			if (!pixels || length !== 0) throw new Error(invalid);
			return end;
		}
		pos = end;
	}
	throw new Error(invalid);
}

export async function readVideo(
	source: VideoSource,
	range?: VideoRange,
): Promise<{ content: (TextContent | ImageContent)[]; details: VideoReadDetails }> {
	const info = await probeVideo(source);
	const { metadata } = info;
	if (!range)
		return {
			content: [{ type: "text", text: JSON.stringify(metadata, (_, v: unknown) => v ?? "unknown") }],
			details: { metadata, width: metadata.width, height: metadata.height, timestamps: [] },
		};
	const { width, height, filters } = geometry(info, range.frames);
	const { frames, seek } = await videoManifest(source, info, range);
	const select = frames.map((f) => `eq(pts\\,${f.pts})`).join("+");
	const decode = async (position?: number) => {
		const { stdout, stderr } = await source.decode(
			[
				"-loglevel",
				"level+info",
				"-fflags",
				"+nofillin",
				...(position === undefined ? [] : ["-seek_timestamp", "1", "-ss", String(position), "-noaccurate_seek"]),
			],
			[
				"-map",
				`0:${info.stream.index}`,
				"-an",
				"-sn",
				"-dn",
				"-map_metadata",
				"-1",
				"-vf",
				[`select=${select}`, ...filters, "showinfo=checksum=0"].join(","),
				"-fps_mode",
				"passthrough",
				// Keep the time base validated by videoManifest: passthrough alone can round nearby PTS to one encoder tick.
				"-enc_time_base:v",
				info.stream.time_base!,
				"-threads",
				"1",
				"-frames:v",
				String(frames.length),
				"-c:v",
				"png",
				"-f",
				"image2pipe",
				"pipe:1",
			],
			(MAX_BASE64 * 3) / 4,
		);
		if (/\[(?:error|fatal|panic)\]/.test(stderr)) throw new Error(invalid);
		const lines = stderr.split(/\r?\n/).filter((l) => /^\[Parsed_showinfo_\d+ @ [^\]]+\]/.test(l));
		const times = lines.flatMap((line) => {
			const match = /\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s/.exec(line);
			return match ? [{ index: Number(match[1]), pts: Number(match[2]) }] : [];
		});
		if (position !== undefined && (!times.length || times[0].pts > frames[0].pts)) return;
		const bases = lines.filter((l) => l.includes("config in time_base:"));
		if (
			bases.length !== 1 ||
			!bases[0].includes(`time_base: ${info.stream.time_base},`) ||
			times.length !== frames.length ||
			times.some((time, i) => time.index !== i || time.pts !== frames[i].pts)
		)
			throw new Error(invalid);
		return stdout;
	};
	const data = (await decode(seek)) ?? (await decode());
	if (!data) throw new Error(invalid);
	const content: (TextContent | ImageContent)[] = [];
	let pos = 0;
	let bytes = 0;
	for (const [i, frame] of frames.entries()) {
		const end = imageEnd(data, pos, width, height);
		const image = data.toString("base64", pos, end);
		bytes += image.length;
		if (bytes > MAX_BASE64) throw new Error("Frames exceed 3 MiB base64. Reduce frames.size, fps or range.");
		content.push(
			{ type: "text", text: videoFrameLabel(i, frame.seconds, `${width}x${height}`) },
			{ type: "image", mimeType: "image/png", data: image },
		);
		pos = end;
	}
	if (pos !== data.length) throw new Error(invalid);
	return { content, details: { metadata, width, height, timestamps: frames.map((f) => f.seconds) } };
}
