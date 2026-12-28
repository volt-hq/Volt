import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { mediaProgram } from "../src/core/tools/video-input.ts";
import { ffmpeg, images, mediaAvailable, read, withRecording } from "./video-fixtures.ts";

const h264 = mediaAvailable("libx264");
const black = "color=black:size=64x48:rate=";
const flash = ",drawbox=x=0:y=0:w=64:h=48:color=white:t=fill:enable='eq(n,";

it.runIf(mediaAvailable("libvpx-vp9"))(
	"keeps the 33 ms WebM flash at 60 fps and every frame, never outside [start,end)",
	async () => {
		let fixture = "";
		await withRecording(async (dir) => {
			fixture = dir;
			const path = "flash.webm";
			ffmpeg(
				dir,
				"-f",
				"lavfi",
				"-i",
				`${black}60${flash}2)'`,
				"-frames:v",
				"8",
				"-c:v",
				"libvpx-vp9",
				"-lossless",
				"1",
				path,
			);
			const range = { path, start_seconds: 0, end_seconds: 0.1 };
			for (const frames of [{ fps: 60 }, undefined]) {
				const result = await read(dir, { ...range, frames });
				const times = [0, 0.017, 0.033, 0.05, 0.067, 0.083];
				expect(result.details.timestamps).toEqual(times);
				expect(result.content.map((c) => (c.type === "text" ? c.text : c.mimeType))).toEqual(
					times.flatMap((t, i) => [`Frame ${i + 1} at ${t} s (64x48)`, "image/png"]),
				);
				expect(images(result).map((i) => i.data[0] > 230)).toEqual([false, false, true, false, false, false]);
			}
			await expect(
				read(dir, { path, start_seconds: 0.0331, end_seconds: 0.05, frames: { fps: 60 } }),
			).rejects.toThrow(/No frames/);
			const one = await read(dir, { path, start_seconds: 0.033, end_seconds: 0.05 });
			expect(one.details.timestamps).toEqual([0.033]);
			expect(images(one)[0].data[0]).toBeGreaterThan(230);
			const coarse = await read(dir, { ...range, frames: { fps: 20 } });
			expect(coarse.details.timestamps).toEqual([0, 0.05]);
			expect(images(coarse).every((i) => i.data[0] < 15)).toBe(true);
		});
		expect(existsSync(fixture)).toBe(false);
	},
);

it.runIf(h264)("matches sequential MP4 pixels for a mid-GOP seek ending just after a flashed B-frame", async () => {
	await withRecording(async (dir) => {
		const path = "reordered.mp4";
		ffmpeg(
			dir,
			"-f",
			"lavfi",
			"-i",
			`${black}30${flash}101)'`,
			"-frames:v",
			"180",
			"-c:v",
			"libx264",
			"-g",
			"60",
			"-x264-params",
			"bframes=3:b-adapt=0:scenecut=0",
			path,
		);
		const raw = execFileSync(
			mediaProgram("ffprobe"),
			["-v", "error", "-show_entries", "frame=pict_type,pts_time", "-of", "json", path],
			{ cwd: dir, encoding: "utf8", windowsHide: true },
		);
		const sequential: { frames: { pict_type: string; pts_time: string }[] } = JSON.parse(raw);
		expect(sequential.frames[101].pict_type).toBe("B");
		const pixels = ffmpeg(
			dir,
			"-i",
			path,
			"-vf",
			"select=between(n\\,99\\,101)",
			"-fps_mode",
			"passthrough",
			"-pix_fmt",
			"rgba",
			"-f",
			"rawvideo",
			"pipe:1",
		);
		const result = await read(dir, { path, start_seconds: 3.3, end_seconds: 101 / 30 + 0.00001 });
		expect(result.details.timestamps).toEqual([3.3, 100 / 30, 101 / 30]);
		const frames = images(result);
		expect(frames.map((i) => i.data[0] > 230)).toEqual([false, false, true]);
		expect(Buffer.concat(frames.map((i) => i.data)).equals(pixels)).toBe(true);
		const [, start_seconds, end_seconds] = result.details.timestamps;
		const isolated = await read(dir, { path, start_seconds, end_seconds });
		expect(isolated.details.timestamps).toEqual([start_seconds]);
		expect(images(isolated)[0].data.equals(frames[1].data)).toBe(true);
		const tail = await read(dir, { path, start_seconds: 5.9, end_seconds: 6 });
		expect(tail.details.timestamps).toEqual([5.9, 178 / 30, 179 / 30]);
	});
});

it.runIf(h264)("keeps the opening flash when the container rounds its start up to 0.016667 s", async () => {
	await withRecording(async (dir) => {
		const path = "offset.mp4";
		ffmpeg(
			dir,
			"-f",
			"lavfi",
			"-i",
			`${black}60${flash}0)'`,
			"-vf",
			"setpts=PTS+1",
			"-fps_mode",
			"passthrough",
			"-c:v",
			"libx264",
			"-frames:v",
			"5",
			"-movie_timescale",
			"90000",
			"-video_track_timescale",
			"90000",
			path,
		);
		const first = await read(dir, { path, start_seconds: 0, end_seconds: 0.01 });
		expect(first.details.timestamps).toEqual([0]);
		expect(images(first)[0].data[0]).toBeGreaterThan(230);
	});
});

it.runIf(h264)("keeps distinct MP4 frames 16 ms apart across variable-rate gaps", async () => {
	await withRecording(async (dir) => {
		const path = "sparse.mp4";
		ffmpeg(
			dir,
			"-f",
			"lavfi",
			"-i",
			"testsrc2=size=160x90:rate=1000:duration=1.001",
			"-vf",
			"select=eq(n\\,0)+eq(n\\,202)+eq(n\\,218)+eq(n\\,1000)",
			"-c:v",
			"libx264",
			"-bf",
			"0",
			"-fps_mode",
			"vfr",
			"-enc_time_base:v",
			"1/1000",
			path,
		);
		const range = { path, start_seconds: 0, end_seconds: 1.001 };
		const result = await read(dir, range);
		const times = [0, 0.202, 0.218, 1];
		expect(result.details.timestamps).toEqual(times);
		expect(result.content.map((c) => (c.type === "text" ? c.text : c.mimeType))).toEqual(
			times.flatMap((t, i) => [`Frame ${i + 1} at ${t} s (160x90)`, "image/png"]),
		);
		// Ignore input timing for an independent sequential pixel reference.
		const pixels = ffmpeg(dir, "-r", "1", "-i", path, "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1");
		const frames = images(result);
		expect(Buffer.concat(frames.map((i) => i.data)).equals(pixels)).toBe(true);
		expect(frames[1].data.equals(frames[2].data)).toBe(false);

		const isolated = await read(dir, { path, start_seconds: 0.202, end_seconds: 0.218 });
		expect(isolated.details.timestamps).toEqual([0.202]);
		const single = images(isolated);
		expect(single).toHaveLength(1);
		expect(single[0].data.equals(frames[1].data)).toBe(true);
		const sampled = await read(dir, { ...range, frames: { fps: 5 } });
		expect(sampled.details.timestamps).toEqual([0, 0.202, 1]);
		expect(images(sampled)).toEqual([frames[0], frames[1], frames[3]]);
	});
});

it.runIf(h264)("reads a VFR MOV through EOF and keeps real timestamps across gaps", async () => {
	await withRecording(async (dir) => {
		const path = "variable.mov";
		ffmpeg(
			dir,
			"-f",
			"lavfi",
			"-i",
			`${black}20:duration=0.4${flash}6)'`,
			"-vf",
			"select=eq(n\\,0)+eq(n\\,1)+eq(n\\,6)+eq(n\\,7)",
			"-frames:v",
			"4",
			"-fps_mode",
			"vfr",
			"-c:v",
			"libx264",
			path,
		);
		const result = await read(dir, { path, start_seconds: 0, end_seconds: 1 });
		expect(result.details.timestamps).toEqual([0, 0.05, 0.3, 0.35]);
		expect(images(result).map((i) => i.data[0] > 230)).toEqual([false, false, true, false]);
		const sparse = await read(dir, { path, start_seconds: 0, end_seconds: 1, frames: { fps: 10 } });
		expect(sparse.details.timestamps).toEqual([0, 0.3]);
		expect(images(sparse)[1].data[0]).toBeGreaterThan(230);
	});
});
