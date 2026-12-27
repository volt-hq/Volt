import png from "@jimp/js-png";
import { expect, it, vi } from "vitest";
import { readVideo } from "../src/core/tools/video-read.ts";
import { ffmpeg, images, mediaAvailable, read, withRecording } from "./video-fixtures.ts";

const range = { path: "-a & b's (clip).mov", start_seconds: 0, end_seconds: 0.2 };
const stream = {
	index: 0,
	codec_type: "video",
	disposition: { default: 1, attached_pic: 0 },
	width: 2,
	height: 2,
	time_base: "1/10",
};

function source(extra: object = {}, stdout: Buffer = Buffer.alloc(0), pts = 0) {
	const info = JSON.stringify({ streams: [{ ...stream, ...extra }], format: { start_time: "0", duration: "1" } });
	return {
		probe: vi.fn().mockResolvedValueOnce(info).mockResolvedValueOnce("packet|pts=0\nframe|pts=0|width=2|height=2\n"),
		decode: vi.fn().mockResolvedValue({
			stdout,
			stderr: `[Parsed_showinfo_1 @ 123] config in time_base: 1/10, frame_rate: 10/1\n[Parsed_showinfo_1 @ 123] n: 0 pts: ${pts} pts_time:0`,
		}),
	};
}

it("rejects unsupported transforms, oversized intermediates and out-of-display crops", async () => {
	await expect(readVideo(source({ side_data_list: [{ rotation: 45 }] }))).rejects.toThrow(/right-angle/);
	await expect(
		readVideo(source({ side_data_list: [{ rotation: 0, displaymatrix: "-65536 0 0 0 65536 0 0 0 1073741824" }] })),
	).rejects.toThrow(/transform/);
	await expect(readVideo(source({ sample_aspect_ratio: "8192:1" }))).rejects.toThrow(/oversized/);
	await expect(
		readVideo(source(), { ...range, frames: { crop: { x: 1, y: 0, width: 2, height: 1 } } }),
	).rejects.toThrow(/outside/);
});

it("never returns partial, extra, mistimed or over-budget images", async () => {
	const image = png().encode({ data: Buffer.alloc(16), width: 2, height: 2 });
	await expect(readVideo(source({}, image), range)).resolves.toMatchObject({ details: { timestamps: [0] } });
	await expect(readVideo(source({}, image, 1), range)).rejects.toThrow(/manifest/);
	for (const bytes of [Buffer.alloc(0), image.subarray(0, -1), Buffer.concat([image, image])]) {
		await expect(readVideo(source({}, bytes), range)).rejects.toThrow(/manifest/);
	}
	const extra = Buffer.alloc(3 * 1024 * 1024);
	extra.writeUInt32BE(extra.length - 12);
	extra.write("IDAT", 4);
	await expect(
		readVideo(source({}, Buffer.concat([image.subarray(0, -12), extra, image.subarray(-12)])), range),
	).rejects.toThrow(/3 MiB/);
});

it.runIf(mediaAvailable("libx264"))(
	"orients anamorphic 4:2:0 MOV and crops odd display pixels before exact resize",
	async () => {
		await withRecording(async (dir) => {
			ffmpeg(
				dir,
				"-f",
				"lavfi",
				"-i",
				"color=black:size=64x48:rate=5,drawbox=x=0:y=0:w=32:h=24:color=white:t=fill,setsar=2",
				"-pix_fmt",
				"yuv420p",
				"-c:v",
				"libx264",
				"-frames:v",
				"2",
				"base.mov",
			);
			const modern = ffmpeg(dir, "-h", "full").includes("-display_rotation");
			ffmpeg(
				dir,
				...(modern
					? ["-display_rotation", "90", "-i", "base.mov"]
					: ["-i", "base.mov", "-metadata:s:v:0", "rotate=90"]),
				"-c",
				"copy",
				`./${range.path}`,
			);
			const meta = await read(dir, { path: range.path });
			expect(meta.details.metadata).toMatchObject({ width: 48, height: 128 });
			const [full] = images(await read(dir, range));
			expect([full.width, full.height]).toEqual([48, 128]);
			const crop = { x: 13, y: 51, width: 23, height: 27 };
			const [part] = images(await read(dir, { ...range, frames: { crop } }));
			expect([part.width, part.height]).toEqual([23, 27]);
			for (let y = 0; y < 27; y++) {
				const offset = ((y + 51) * 48 + 13) * 4;
				expect(part.data.subarray(y * 92, (y + 1) * 92)).toEqual(full.data.subarray(offset, offset + 92));
			}
			expect(part.data[0]).toBeLessThan(15);
			expect(part.data[26 * 92]).toBeGreaterThan(240);
			expect(part.data[26 * 92 + 22 * 4]).toBeLessThan(15);
			const [resized] = images(await read(dir, { ...range, frames: { crop, size: { width: 71, height: 31 } } }));
			expect([resized.width, resized.height]).toEqual([71, 31]);
			expect(resized.data[30 * 71 * 4]).toBeGreaterThan(240);
		});
	},
);
