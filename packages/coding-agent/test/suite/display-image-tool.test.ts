/**
 * The `display_image` tool: the agent shows the user local images, which reach
 * every client, a paired phone included, as the image blocks of its result.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type ImageContent, type JsonObject } from "@hansjm10/volt-ai";
import { type QueryResult, REMOTE_CAPABILITIES } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { serveIrohRemoteConnection } from "../../src/core/remote/iroh/connection.ts";
import { getScratchDirectoryName, getScratchSessionsDirectory } from "../../src/core/session-scratch.ts";
import { createDisplayImageToolDefinition } from "../../src/core/tools/display-image.ts";
import { createIrohStreamPair } from "../utilities/iroh-stream-pair.ts";
import { connectRemotePhone } from "../utilities/remote-phone.ts";
import { encodeNoiseJpeg, encodeNoisePng, encodeSolidPng, TINY_JPEG_2X2 } from "../utilities/test-images.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";
import { createHostHarness } from "./host-harness.ts";

const MAX_BASE64 = 3 * 1024 * 1024;

async function encode(width: number, height: number, mimeType: "image/png" | "image/jpeg"): Promise<Buffer> {
	if (mimeType === "image/png") return encodeSolidPng(width, height);
	if (width === 2 && height === 2) return Buffer.from(TINY_JPEG_2X2, "base64");
	return encodeNoiseJpeg(width, height);
}

const TINY_WEBP = Buffer.from("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA", "base64");
const TINY_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64");

/** A valid 1x1 WebP padded above the byte limit with an ancillary chunk. */
function largeWebp(): Buffer {
	const webp = Buffer.alloc((MAX_BASE64 * 3) / 4 + 64);
	TINY_WEBP.copy(webp);
	webp.writeUInt32LE(webp.length - 8, 4);
	webp.write("JUNK", TINY_WEBP.length);
	webp.writeUInt32LE(webp.length - TINY_WEBP.length - 8, TINY_WEBP.length + 4);
	return webp;
}

/** Valid PNG signature/IHDR with truncated IDAT so MIME sniffing accepts it but decoding fails. */
function corruptPng(): Buffer {
	return encodeNoisePng(16, 16).subarray(0, 48);
}

/** A PNG of seeded noise, which hardly compresses: over 4 MiB as base64. */
function noisePng(): Buffer {
	return encodeNoisePng(1100, 1000);
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

function tempDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "volt-display-image-"));
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

/** Run the tool itself in `cwd`. */
async function display(cwd: string, args: { paths: string[]; caption?: string }, signal?: AbortSignal) {
	const tool = createDisplayImageToolDefinition(cwd);
	const { content } = await tool.execute("call", args, signal, undefined, {} as never);
	return { types: content.map((block) => block.type), text: getMessageText({ content }), images: imagesOf(content) };
}

function imagesOf(content: readonly { type: string }[]): ImageContent[] {
	return content.filter((block): block is ImageContent => block.type === "image");
}

async function session(): Promise<Harness> {
	const harness = await createHarness();
	cleanups.push(() => harness.cleanup());
	return harness;
}

/** Have the model make `calls`, one after another; the results, in order. */
async function callTools(harness: Harness, ...calls: Array<[string, JsonObject]>) {
	const before = harness.session.messages.length;
	harness.setResponses([
		...calls.map(([name, args]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" })),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("show it");
	return harness.session.messages
		.slice(before)
		.flatMap((message) =>
			message.role === "toolResult"
				? [{ isError: message.isError, text: getMessageText(message), images: imagesOf(message.content) }]
				: [],
		);
}

describe("display_image", () => {
	it("returns the images in order after a line for each with its path, dimensions, and the caption", async () => {
		const cwd = tempDirectory();
		const first = await encode(30, 20, "image/png");
		const second = await encode(16, 48, "image/jpeg");
		writeFileSync(join(cwd, "first.png"), first);
		writeFileSync(join(cwd, "second.jpg"), second);

		const shown = await display(cwd, { paths: ["first.png", "second.jpg"], caption: "Before\nand  after" });

		expect(shown.types).toEqual(["text", "image", "image"]);
		expect(shown.text).toBe("first.png (30x20): Before and after\nsecond.jpg (16x48): Before and after");
		expect(shown.images).toEqual([
			{ type: "image", data: first.toString("base64"), mimeType: "image/png" },
			{ type: "image", data: second.toString("base64"), mimeType: "image/jpeg" },
		]);
		expect((await display(cwd, { paths: ["first.png"] })).text).toBe("first.png (30x20)");
	});

	it("says at which size it shows an image it resized", async () => {
		const cwd = tempDirectory();
		writeFileSync(join(cwd, "wide.png"), await encode(2400, 1200, "image/png"));

		const shown = await display(cwd, { paths: ["wide.png"], caption: "Wide" });

		expect(shown.text).toBe("wide.png (2400x1200, shown at 2000x1000): Wide");
		expect(shown.images).toHaveLength(1);
	});

	it.each([
		{ mimeType: "image/png", extension: "png", bytes: () => encode(2, 2, "image/png") },
		{ mimeType: "image/jpeg", extension: "jpg", bytes: () => encode(2, 2, "image/jpeg") },
		{ mimeType: "image/gif", extension: "gif", bytes: () => TINY_GIF },
		{ mimeType: "image/webp", extension: "webp", bytes: () => TINY_WEBP },
	])("recognizes $mimeType by content, whatever the extension", async ({ mimeType, extension, bytes }) => {
		const cwd = tempDirectory();
		const data = await bytes();
		const paths = [`image.${extension}`, "image.txt", extension === "png" ? "wrong.jpg" : "wrong.png"];
		for (const path of paths) writeFileSync(join(cwd, path), data);

		const shown = await display(cwd, { paths });

		expect(shown.images).toEqual(paths.map(() => ({ type: "image", data: data.toString("base64"), mimeType })));
	});

	it("stops when the call is aborted", async () => {
		const cwd = tempDirectory();
		writeFileSync(join(cwd, "shot.png"), await encode(2, 2, "image/png"));
		await expect(display(cwd, { paths: ["shot.png"] }, AbortSignal.abort())).rejects.toThrow("Operation aborted");
	});

	it("resizes an oversized static WebP to fit within the size limit", async () => {
		const cwd = tempDirectory();
		writeFileSync(join(cwd, "large.webp"), largeWebp());

		const shown = await display(cwd, { paths: ["large.webp"] });

		expect(shown.images).toHaveLength(1);
		expect(shown.images[0]!.data.length).toBeLessThanOrEqual(MAX_BASE64);
	});

	it.each([
		{ name: "a missing file", file: "missing.png", bytes: undefined },
		{ name: "a file that is no image", file: "notes.png", bytes: () => Buffer.from("just text") },
		{ name: "a corrupt image that cannot be decoded", file: "corrupt.png", bytes: corruptPng },
	])("names $name among several and shows none", async ({ file, bytes }) => {
		const harness = await session();
		writeFileSync(join(harness.tempDir, "valid.png"), await encode(2, 2, "image/png"));
		if (bytes) writeFileSync(join(harness.tempDir, file), bytes());

		const [result] = await callTools(harness, ["display_image", { paths: ["valid.png", file] }]);

		expect(result).toMatchObject({ isError: true, images: [] });
		expect(result?.text).toContain(`Cannot show ${file}: `);
	});

	it("says that an animated PNG is not supported", async () => {
		const cwd = tempDirectory();
		const still = await encode(2, 2, "image/png");
		// The animation control chunk goes after the signature and the header chunk.
		const headerEnd = 33;
		const control = Buffer.alloc(20);
		control.writeUInt32BE(8);
		control.write("acTL", 4);
		const animated = Buffer.concat([still.subarray(0, headerEnd), control, still.subarray(headerEnd)]);
		writeFileSync(join(cwd, "animated.png"), animated);

		await expect(display(cwd, { paths: ["animated.png"] })).rejects.toThrow("animated PNG is not supported");
	});

	it("refuses zero and six paths", async () => {
		const harness = await session();
		writeFileSync(join(harness.tempDir, "valid.png"), await encode(2, 2, "image/png"));

		const results = await callTools(
			harness,
			["display_image", { paths: [] }],
			["display_image", { paths: Array.from({ length: 6 }, () => "valid.png") }],
			["display_image", { paths: Array.from({ length: 5 }, () => "valid.png") }],
		);

		expect(results.map((result) => [result.isError, result.images.length])).toEqual([
			[true, 0],
			[true, 0],
			[false, 5],
		]);
	});

	it("takes relative, absolute, and $VOLT_SCRATCH_DIR paths in one call", async () => {
		const harness = await session();
		const absoluteDirectory = tempDirectory();
		const scratch = join(
			getScratchSessionsDirectory(harness.scratchRoot),
			getScratchDirectoryName(harness.session.sessionId),
			"scratch",
		);
		const files = [
			{ path: "relative.png", file: join(harness.tempDir, "relative.png"), width: 2 },
			{ path: join(absoluteDirectory, "absolute.png"), file: join(absoluteDirectory, "absolute.png"), width: 3 },
			{ path: "$VOLT_SCRATCH_DIR/scratch.png", file: join(scratch, "scratch.png"), width: 4 },
		];
		const data: string[] = [];
		for (const { file, width } of files) {
			const bytes = await encode(width, 2, "image/png");
			writeFileSync(file, bytes);
			data.push(bytes.toString("base64"));
		}

		const [shown, escaped] = await callTools(
			harness,
			["display_image", { paths: files.map(({ path }) => path) }],
			["display_image", { paths: ["relative.png", "$VOLT_SCRATCH_DIR/../scratch.png"] }],
		);

		expect(shown?.isError).toBe(false);
		expect(shown?.images.map((image) => image.data)).toEqual(data);
		const lines = shown?.text.split("\n") ?? [];
		expect(lines).toHaveLength(files.length);
		for (const [index, { file, width }] of files.entries()) {
			expect(lines[index]).toContain(`${basename(file)} (${width}x2)`);
		}
		expect(escaped).toMatchObject({ isError: true, images: [] });
		expect(escaped?.text).toContain("Scratch paths cannot contain '..' components.");
	});

	it("is active by default and tells the agent to use it instead of a Markdown image link", async () => {
		const harness = await session();
		expect(harness.session.getActiveToolNames()).toContain("display_image");
		const tool = harness.session.getAllTools().find(({ name }) => name === "display_image");
		expect(tool?.description).toContain("instead of a Markdown image link");
	});

	it("counts as reading the workspace in Plan mode", async () => {
		const harness = await session();
		writeFileSync(join(harness.tempDir, "shot.png"), await encode(2, 2, "image/png"));
		await harness.session.setAgentMode("plan");
		const draft = await harness.session.updatePlan({ title: "Draft", summary: "Draft.", steps: [{ text: "Step" }] });
		const submit: [string, JsonObject] = [
			"submit_plan",
			{ planId: draft.id, expectedRevision: draft.revision, title: "Draft", summary: "Draft." },
		];

		const [early] = await callTools(harness, submit);
		expect(early?.isError).toBe(true);
		expect(early?.text).toContain("requires at least one successful read");

		const [shown, submitted] = await callTools(harness, ["display_image", { paths: ["shot.png"] }], submit);
		expect(shown).toMatchObject({ isError: false, images: [{ mimeType: "image/png" }] });
		expect(submitted?.isError).toBe(false);
	});

	it("gives a phone an image over 4 MiB in one content query, with autoResize off", async () => {
		const harness = await createHostHarness({
			whenUnattached: "keep",
			globalSettings: { images: { autoResize: false } },
		});
		cleanups.push(() => harness.cleanup());
		const conversation = await harness.openStartup();
		const large = noisePng();
		expect(large.toString("base64").length).toBeGreaterThan(4 * 1024 * 1024);
		writeFileSync(join(harness.tempDir, "large.png"), large);
		harness.faux.setResponses([
			fauxAssistantMessage(fauxToolCall("display_image", { paths: ["large.png"], caption: "The big one" }), {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);
		await conversation.session.prompt("show it");

		const { sessionManager } = conversation.session;
		const entry = sessionManager
			.getBranch()
			.find((candidate) => candidate.type === "message" && candidate.message.role === "toolResult");
		if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("Expected a tool result");
		const [image] = imagesOf(entry.message.content);
		if (!image) throw new Error(`Expected an image: ${getMessageText(entry.message)}`);
		expect(image.data.length).toBeLessThanOrEqual(MAX_BASE64);

		const pair = createIrohStreamPair();
		const connection = serveIrohRemoteConnection({
			host: harness.host,
			conversation,
			stream: pair.host,
			grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
			redaction: { workspacePath: harness.tempDir },
			redirect: {},
		});
		const phone = connectRemotePhone(pair.phone);
		cleanups.push(async () => {
			await connection.close().catch(() => undefined);
			await phone.close();
		});
		await phone.hello();

		const content = await phone.query("content", { entryId: entry.id, part: 1 });
		if (content.type !== "result") throw new Error(`Expected the image: ${JSON.stringify(content)}`);
		expect((content.data as QueryResult<"content">).content).toEqual({
			type: "image",
			data: image.data,
			mimeType: image.mimeType,
		});

		const history = await phone.query("history", { before: sessionManager.getOrdinal() + 1, limit: 20 });
		if (history.type !== "result") throw new Error(`Expected the history: ${JSON.stringify(history)}`);
		const projected = (history.data as QueryResult<"history">).entries.find(({ id }) => id === entry.id);
		if (projected === undefined || !("view" in projected)) throw new Error("Expected the result's view");
		expect(projected.view).toMatchObject({ role: "tool", imageCount: 1 });
		const presentation = JSON.stringify(projected.view?.presentation);
		expect(presentation).toContain("large.png");
		expect(presentation).toContain("The big one");
	}, 60_000);
});
