import { describe, expect, it, vi } from "vitest";
import type { VideoRange, VideoSource } from "../src/core/tools/video-input.ts";
import { probeVideo, type VideoInfo, videoManifest } from "../src/core/tools/video-timeline.ts";

const stream = {
	index: 1,
	codec_type: "video",
	width: 96,
	height: 64,
	time_base: "1/1000",
	disposition: { default: 0, attached_pic: 0 },
};
const info: VideoInfo = {
	stream,
	squareWidth: 96,
	rotation: 0,
	start: [0n, 1n],
	metadata: { width: 96, height: 64, duration_seconds: 1, has_audio: false, source_fps: null },
};
const range: VideoRange = { path: "recording.mov", start_seconds: 0, end_seconds: 0.1 };
function decoded(...pts: number[]): string {
	return pts.map((n) => `packet|pts=${n}\nframe|pts=${n}|width=96|height=64\n`).join("");
}
function source(...results: string[]): VideoSource {
	return {
		probe: vi.fn(async () => {
			const result = results.shift();
			if (result === undefined) throw new Error("Unexpected extra probe");
			return result;
		}),
		decode: vi.fn(),
	};
}

describe("video metadata", () => {
	it("prefers the default non-cover stream and reports display pixels and unknowns", async () => {
		const cover = { ...stream, index: 0, disposition: { default: 1, attached_pic: 1 } };
		const selected = {
			...stream,
			index: 2,
			disposition: { default: 1, attached_pic: 0 },
			sample_aspect_ratio: "2:1",
			avg_frame_rate: "60/1",
			side_data_list: [{ rotation: -90 }],
		};
		const audio = { ...stream, index: 3, codec_type: "audio" };
		const result = await probeVideo(
			source(
				JSON.stringify({
					streams: [cover, stream, selected, audio],
					format: { duration: "1.25", start_time: "-0.1" },
				}),
				decoded(0),
			),
		);
		expect(result).toMatchObject({
			start: [-1n, 10n],
			stream: { index: 2 },
			metadata: { width: 64, height: 192, duration_seconds: 1.25, source_fps: 60, has_audio: true },
		});
		const fallback = await probeVideo(source(JSON.stringify({ streams: [cover, stream], format: {} }), decoded(0)));
		expect(fallback.stream.index).toBe(1);
		expect(fallback.metadata).toEqual({ ...info.metadata, duration_seconds: null });
		await expect(videoManifest(source(""), fallback, range)).rejects.toThrow(/timestamps/);
		await expect(probeVideo(source(JSON.stringify({ streams: [cover], format: {} })))).rejects.toThrow(/non-cover/);
	});
});

describe("verified presentation timeline", () => {
	it("preserves an earlier audio origin across time bases instead of zeroing the first video PTS", async () => {
		const video = { ...stream, start_pts: 10500, time_base: "1/90000" };
		const audio = { ...stream, index: 0, codec_type: "audio", start_pts: 800, time_base: "1/48000" };
		const metadata = { streams: [video, audio], format: { start_time: "0.016667", duration: "1" } };
		const parsed = await probeVideo(source(JSON.stringify(metadata), decoded(10500)));
		await expect(videoManifest(source(decoded(10500)), parsed, range)).rejects.toThrow(/No frames/);
		const result = await videoManifest(source(decoded(10500)), parsed, {
			...range,
			start_seconds: 0.1,
			end_seconds: 0.11,
		});
		expect(result.frames).toEqual([{ pts: 10500, seconds: 0.1 }]);
	});
	it("tolerates WebM rounding at targets but not range boundaries", async () => {
		const output = decoded(0, 17, 33, 50, 67, 83, 100);
		for (const frames of [undefined, { fps: 60 }, { fps: 10000 }]) {
			const result = await videoManifest(source(output), info, { ...range, frames });
			expect(result.frames.map((f) => f.seconds)).toEqual([0, 0.017, 0.033, 0.05, 0.067, 0.083]);
		}
		await expect(
			videoManifest(source(output), info, {
				...range,
				start_seconds: 0.0331,
				end_seconds: 0.05,
				frames: { fps: 60 },
			}),
		).rejects.toThrow(/No frames/);
	});
	it("skips VFR gaps without backfilling or relabeling and handles nonzero container starts", async () => {
		const result = await videoManifest(
			source(decoded(2000, 2010, 2150, 2650, 2660, 2700, 2900)),
			{ ...info, start: [2n, 1n] },
			{ ...range, start_seconds: 0.01, end_seconds: 0.9, frames: { fps: 10 } },
		);
		expect(result.frames.map((f) => f.seconds)).toEqual([0.01, 0.15, 0.65]);
	});
	it("uses raw rational PTS, not decimal time strings or average fps", async () => {
		const result = await videoManifest(
			source(decoded(0, 1, 2, 3)),
			{ ...info, stream: { ...stream, time_base: "1001/30000" } },
			{ ...range, start_seconds: 0.0333666 },
		);
		expect(result.frames.map((f) => f.pts)).toEqual([1, 2]);
	});
	it("retries a covered start through EOF from the same seek even if duration is overstated", async () => {
		const tail = decoded(3597000, 3599900, 3599950);
		const src = source(tail, tail);
		const result = await videoManifest(
			src,
			{ ...info, metadata: { ...info.metadata, duration_seconds: 3700 } },
			{ ...range, start_seconds: 3599.9, end_seconds: 3600 },
		);
		expect(vi.mocked(src.probe).mock.calls.map(([args]) => args[args.indexOf("-read_intervals") + 1])).toEqual([
			"3597%3601",
			"3597%",
		]);
		expect(result.seek).toBe(3597);
		expect(result.frames.map((f) => f.seconds)).toEqual([3599.9, 3599.95]);
	});
	it("retries sequentially on overshoot and requires a decoded witness before flush or an uncut EOF", async () => {
		const src = source(
			decoded(3050, 3200, 3500),
			"packet|pts=3000\npacket|pts=3200\nframe|pts=3000|width=96|height=64\nframe|pts=3200|width=96|height=64\n",
			decoded(3000, 3050, 3200),
		);
		const result = await videoManifest(
			src,
			{ ...info, metadata: { ...info.metadata, duration_seconds: 10 } },
			{ ...range, start_seconds: 3, end_seconds: 3.1 },
		);
		expect(src.probe).toHaveBeenCalledTimes(3);
		expect(result).toEqual({
			frames: [
				{ pts: 3000, seconds: 3 },
				{ pts: 3050, seconds: 3.05 },
			],
		});
	});
	it("rejects changes in frame geometry after a valid opening frame", async () => {
		for (const field of ["sample_aspect_ratio=2:1", "side_datum/3x3_displaymatrix:rotation=90"]) {
			const output = `${decoded(0, 17).trim()}|${field}\n`;
			await expect(videoManifest(source(output), info, range)).rejects.toThrow(/aspect|transform/);
		}
	});
	it("rejects missing, synthesized, unmatched, ambiguous or decreasing timestamps", async () => {
		for (const bad of [
			"packet|pts=N/A",
			"frame|best_effort_timestamp=5",
			"packet|pts=2\nframe|pts=1|width=96|height=64",
			decoded(0, 0),
			decoded(17, 0),
			`${decoded(0)}packet|pts=10`,
		]) {
			await expect(videoManifest(source(bad), info, range)).rejects.toThrow(/timestamps/);
		}
	});
	it("returns at most 20 frames and never truncates", async () => {
		const pts = Array.from({ length: 20 }, (_, i) => i);
		expect((await videoManifest(source(decoded(...pts)), info, range)).frames).toHaveLength(20);
		await expect(videoManifest(source(decoded(...pts, 20)), info, range)).rejects.toThrow(/20 frames/);
	});
});
