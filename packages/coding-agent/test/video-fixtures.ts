import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaProgram, type VideoReadInput, withVideoInput } from "../src/core/tools/video-input.ts";
import { readVideo } from "../src/core/tools/video-read.ts";
import { decodeRgbaPng } from "./utilities/test-images.ts";

export function mediaAvailable(encoder: string): boolean {
	try {
		mediaProgram("ffprobe");
		return execFileSync(mediaProgram("ffmpeg"), ["-hide_banner", "-encoders"], {
			encoding: "utf8",
			windowsHide: true,
		}).includes(` ${encoder} `);
	} catch (error) {
		if (error instanceof Error && error.message.includes("not found")) return false;
		throw error;
	}
}

export async function withRecording(test: (dir: string) => Promise<void>) {
	const dir = await mkdtemp(join(tmpdir(), "volt-video-test-"));
	try {
		await test(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

export function ffmpeg(cwd: string, ...args: string[]) {
	return execFileSync(mediaProgram("ffmpeg"), ["-nostdin", "-v", "error", ...args], {
		cwd,
		windowsHide: true,
		maxBuffer: 4 * 1024 * 1024,
	});
}

export function read(cwd: string, input: VideoReadInput) {
	return withVideoInput(cwd, { shellPath: undefined }, input, undefined, false, readVideo);
}

export function images(result: Awaited<ReturnType<typeof readVideo>>) {
	return result.content.flatMap((part) =>
		part.type === "image" ? [decodeRgbaPng(Buffer.from(part.data, "base64"))] : [],
	);
}
