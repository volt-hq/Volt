import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPresentToolDefinition } from "../src/core/tools/display-image.ts";
import { encodeNoisePng, encodeSolidPng, TINY_JPEG_2X2 } from "./utilities/test-images.ts";

describe("present", () => {
	let cwd: string;
	const png = encodeSolidPng(3, 2);
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "volt-present-"));
		writeFileSync(join(cwd, "one.png"), png);
		writeFileSync(join(cwd, "two.jpg"), Buffer.from(TINY_JPEG_2X2, "base64"));
	});
	afterEach(() => rmSync(cwd, { recursive: true, force: true }));

	function present(images: { path: string; caption?: string }[], signal?: AbortSignal) {
		return createPresentToolDefinition(cwd).execute("call", { images }, signal, undefined, {} as never);
	}

	it("stores only captions in details, aligned with the ordered image blocks", async () => {
		const result = await present([{ path: "two.jpg", caption: "  First  " }, { path: "one.png" }]);
		expect(result.disposition).toBe("final_response");
		expect(result.details).toEqual({ finalImages: [{ caption: "First" }, {}] });
		expect(result.content).toEqual([
			{ type: "text", text: expect.any(String) },
			{ type: "image", mimeType: "image/jpeg", data: TINY_JPEG_2X2 },
			{ type: "image", mimeType: "image/png", data: png.toString("base64") },
		]);
	});

	it("enforces count, scalar and single-line limits", async () => {
		const caption = "\u{10400}".repeat(256);
		const image = { path: "one.png", caption };
		const five = Array.from({ length: 5 }, () => image);
		expect((await present(five)).details?.finalImages).toEqual(five.map(() => ({ caption })));
		for (const invalid of [
			[],
			[...five, image],
			...[`${caption}a`, "a\u0301".repeat(129), "a\nb", "\x1b[31m", "\ud800"].map((caption) => [
				{ ...image, caption },
			]),
		]) {
			await expect(present(invalid)).rejects.toThrow(/single-line/);
		}
	});

	it("does not deliver a partial selection or finalize an aborted call", async () => {
		const first = { path: "one.png" };
		await expect(present([first, { path: "missing.png" }])).rejects.toThrow("Cannot show missing.png");
		await expect(present([first], AbortSignal.abort())).rejects.toThrow("Operation aborted");
	});

	it("keeps large images under the remote content limit", async () => {
		const large = encodeNoisePng(1100, 1000);
		expect(large.toString("base64").length).toBeGreaterThan(3 * 1024 * 1024);
		writeFileSync(join(cwd, "large.png"), large);
		const result = await present([{ path: "large.png" }]);
		const image = result.content[1];
		expect(image?.type === "image" && image.data.length).toBeLessThanOrEqual(3 * 1024 * 1024);
	});
});
