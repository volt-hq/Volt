import { Buffer } from "node:buffer";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/utils/image-convert.ts", () => ({
	convertImageBytesToPng: vi.fn(async () => null),
	isImageCodecAvailable: vi.fn(() => false),
}));

import { createImageGenTool, type ImageGenFetcher } from "../src/core/tools/image-gen.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function codexModel(): Model<Api> {
	return {
		id: "gpt-5.4",
		name: "GPT-5.4",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://chatgpt.com/backend-api",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 16_384,
	};
}

function codexToken(): string {
	const payload = Buffer.from(
		JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "account-123" } }),
	).toString("base64url");
	return `header.${payload}.signature`;
}

describe("image_gen without native image codec", () => {
	it("fails before sending a request when @hansjm10/volt-image is unavailable", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "volt-image-gen-unavailable-"));
		tempDirs.push(cwd);
		const fetcher = vi.fn<ImageGenFetcher>();
		const tool = createImageGenTool(cwd, {
			fetcher,
			modelContext: () => ({ model: codexModel(), apiKey: codexToken() }),
		});

		await expect(tool.execute("call-1", { prompt: "A fox" })).rejects.toThrow("native image codec");
		expect(fetcher).not.toHaveBeenCalled();
	});
});
