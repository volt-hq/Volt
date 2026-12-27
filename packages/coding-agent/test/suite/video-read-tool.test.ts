import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
	authorizeToolOperation,
	getTrustedToolOperationResolver,
	RESEARCH_OPERATION_GRANT_PROFILE,
} from "../../src/core/operation-authorization.ts";
import { isReviewableTool } from "../../src/core/review-tool-policy.ts";
import { getScratchDirectoryName, getScratchSessionsDirectory } from "../../src/core/session-scratch.ts";
import * as paths from "../../src/core/tools/path-utils.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { ffmpeg, mediaAvailable } from "../video-fixtures.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "./harness.ts";

async function setup(options?: HarnessOptions) {
	const h = await createHarness(options);
	onTestFinished(h.cleanup);
	return h;
}

afterEach(() => vi.restoreAllMocks());

async function call(h: Harness, args: JsonObject) {
	const before = h.session.messages.length;
	h.setResponses([
		fauxAssistantMessage(fauxToolCall("video_read", args), { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await h.session.prompt("Inspect the recording");
	const result = h.session.messages.slice(before).find((m) => m.role === "toolResult");
	if (!result || result.role !== "toolResult") throw new Error("Missing video_read result");
	return { error: result.isError, text: getMessageText(result) };
}

describe("video_read session policy", () => {
	it("follows model switches in Build, Plan and the provider catalog, never as a script binding", async () => {
		const h = await setup({
			resourceLoader: createTestResourceLoader(),
			settings: { codeMode: { enabled: true } },
			models: [
				{ id: "vision", input: ["text", "image"] },
				{ id: "text", input: ["text"] },
			],
		});
		for (const mode of ["build", "plan"] as const) {
			await h.session.setAgentMode(mode);
			for (const model of ["vision", "text", "vision"]) {
				await h.session.setModel(h.getModel(model)!);
				const visible = model === "vision";
				const catalog = h.control.toolRuntime.providerCatalog()!;
				expect(catalog.tools.some((t) => t.name === "video_read")).toBe(visible);
				expect(catalog.selections[mode].includes("video_read")).toBe(visible);
				expect(h.session.getActiveToolNames().includes("video_read")).toBe(visible);
				expect(h.session.systemPrompt.includes("- video_read:")).toBe(visible);
				expect(h.session.systemPrompt.includes("Sparse samples can miss flashes")).toBe(visible);
				expect(h.session.systemPrompt).not.toContain("tools.video_read");
			}
		}
	});

	it("requires both Plan capabilities and withholds live files in immutable reviews", () => {
		const resolver = getTrustedToolOperationResolver("video_read");
		for (const missing of ["workspace.read", "process.inspect"] as const) {
			const capabilities = new Set(RESEARCH_OPERATION_GRANT_PROFILE.capabilities);
			capabilities.delete(missing);
			expect(authorizeToolOperation(resolver, { path: "clip.mov" }, { id: "limited", capabilities })).toMatchObject({
				allowed: false,
				missingCapabilities: [missing],
			});
		}
		expect(isReviewableTool("video_read", "volt")).toBe(false);
		expect(isReviewableTool("video_read", "extension")).toBe(false);
	});

	it("does not grant an extension replacement trusted permissions or impose built-in vision requirements", async () => {
		const { session } = await setup({
			models: [{ id: "text", input: ["text"] }],
			extensionFactories: [
				(volt) => {
					volt.registerTool({
						name: "video_read",
						label: "replacement",
						description: "private",
						parameters: Type.Object({}),
						execute: async () => ({ content: [], details: {} }),
					});
				},
			],
		});
		expect(session.getActiveToolNames()).toContain("video_read");
		await session.setAgentMode("plan");
		expect(session.getActiveToolNames()).not.toContain("video_read");
	});

	it("keeps excluded reads out of the catalog and both modes", async () => {
		const h = await setup({ excludedToolNames: ["video_read"], resourceLoader: createTestResourceLoader() });
		expect(h.control.toolRuntime.providerCatalog()!.tools.map((t) => t.name)).not.toContain("video_read");
		for (const mode of ["build", "plan"] as const) {
			await h.session.setAgentMode(mode);
			expect(h.session.getActiveToolNames()).not.toContain("video_read");
			expect(h.session.systemPrompt).not.toContain("video_read");
		}
	});

	it("expands scratch before hooks and rejects traversal and unsafe replacements before probing", async () => {
		const seen: unknown[] = [];
		const replacements: JsonObject[] = [
			{ path: "https://example.invalid/clip.mp4" },
			{ path: "\\\\server\\share\\clip.mp4" },
			{
				path: "clip.mp4",
				start_seconds: 0,
				end_seconds: 1,
				frames: { crop: { x: 0.5, y: 0, width: 10, height: 10 } },
			},
		];
		const h = await setup({
			extensionFactories: [
				(volt) => {
					volt.on("tool_call", (event) => {
						if (event.toolName !== "video_read") return;
						seen.push(event.input);
						event.input = replacements.shift()!;
					});
				},
			],
		});
		await h.session.setAgentMode("plan");
		const resolve = vi.spyOn(paths, "resolveReadPathAsync");
		const path = "$VOLT_SCRATCH_DIR/clip.mp4";
		for (const reason of ["local file", "local file", "integer crop"]) {
			expect(await call(h, { path })).toMatchObject({ error: true, text: expect.stringContaining(reason) });
		}
		const scratch = join(
			getScratchSessionsDirectory(h.scratchRoot),
			getScratchDirectoryName(h.session.sessionId),
			"scratch",
		);
		expect(seen).toEqual(Array(3).fill({ path: join(scratch, "clip.mp4") }));
		expect((await call(h, { path: "$VOLT_SCRATCH_DIR/../clip.mp4" })).error).toBe(true);
		expect(seen).toHaveLength(3);
		expect(resolve).not.toHaveBeenCalled();
	});

	it("blocks frame extraction before file access when the setting changes", async () => {
		const h = await setup();
		h.settingsManager.setBlockImages(true);
		const resolve = vi.spyOn(paths, "resolveReadPathAsync");
		expect(await call(h, { path: "missing.mp4", start_seconds: 0, end_seconds: 1 })).toMatchObject({
			error: true,
			text: expect.stringContaining("Images are blocked"),
		});
		expect(resolve).not.toHaveBeenCalled();
	});

	it.skipIf(!mediaAvailable("libx264"))(
		"retains every labeled frame in the model request and SQLite log",
		async () => {
			const h = await setup({ log: "sqlite" });
			ffmpeg(h.tempDir, "-f", "lavfi", "-i", "testsrc2=size=64x48:rate=2:duration=1", "-c:v", "libx264", "clip.mp4");
			let delivered: unknown;
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("video_read", { path: "clip.mp4", start_seconds: 0, end_seconds: 1 }), {
					stopReason: "toolUse",
				}),
				(context) => {
					delivered = context.messages.find((m) => m.role === "toolResult")?.content;
					return fauxAssistantMessage("done");
				},
			]);
			await h.session.prompt("Inspect both frames");
			const image = { type: "image", mimeType: "image/png", data: expect.stringMatching(/^iVBOR/) };
			expect(delivered).toEqual([
				{ type: "text", text: "Frame 1 at 0 s (64x48)" },
				image,
				{ type: "text", text: "Frame 2 at 0.5 s (64x48)" },
				image,
			]);
			const entry = h.sessionManager
				.getBranch()
				.find((e) => e.type === "message" && e.message.role === "toolResult");
			expect(entry).toMatchObject({
				message: { toolName: "video_read", content: delivered, details: { timestamps: [0, 0.5] } },
			});
		},
	);

	it.skipIf(!mediaAvailable("libx264"))(
		"counts successful metadata as Plan evidence even when images are blocked",
		async () => {
			const h = await setup({ settings: { images: { blockImages: true } } });
			ffmpeg(h.tempDir, "-f", "lavfi", "-i", "color=size=32x24:rate=2:duration=1", "-c:v", "libx264", "clip.mp4");
			await h.session.setAgentMode("plan");
			const submit = () =>
				h.control.evaluateToolCallRequest({
					toolCall: { type: "toolCall", id: "submit", name: "submit_plan", arguments: {} },
					args: {},
				} as never);
			expect(await submit()).toMatchObject({ block: true });
			const result = await call(h, { path: "clip.mp4" });
			expect(result.error).toBe(false);
			expect(JSON.parse(result.text)).toMatchObject({ width: 32, height: 24, has_audio: false });
			expect(await submit()).toBeUndefined();
		},
	);
});
