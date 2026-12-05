import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentTool } from "@hansjm10/volt-agent-core";
import type { FauxResponseStep } from "@hansjm10/volt-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantStreamNormalizer } from "../../../../ai/src/stream/normalizer.ts";
import { createHarness, type Harness } from "../harness.ts";

/** Holds the safeguard capture write until the test releases it. */
const capture = vi.hoisted(() => {
	let release!: () => void;
	let started!: (path: string) => void;
	return {
		gate: new Promise<void>((resolve) => {
			release = resolve;
		}),
		started: new Promise<string>((resolve) => {
			started = resolve;
		}),
		release: () => release(),
		start: (path: string) => started(path),
	};
});

vi.mock("../../../src/core/tool-progress-capture.ts", () => ({
	writeToolProgressCapture: async (path: string, content: string) => {
		capture.start(path);
		await capture.gate;
		// A late write recreates its directory under the harness temp dir, as the real writer does.
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, content);
	},
}));

/** Ends tool argument generation at its byte limit, which schedules a safeguard capture. */
const generationLimitStep: FauxResponseStep = async (_context, _options, _state, model) => {
	const normalizer = new AssistantStreamNormalizer({ toolArgumentLimits: { maxBytes: 32 } });
	normalizer.push({
		type: "start",
		init: { api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() },
	});
	normalizer.push({ type: "toolcall_start", contentIndex: 0, id: "unfinished", name: "edit" });
	normalizer.push({ type: "toolcall_end", contentIndex: 0, argumentsText: `{"text":"${"x".repeat(1000)}"}` });
	return normalizer.stream.result();
};

describe("issue #1138 harness cleanup awaits diagnostic writes", () => {
	let harness: Harness | undefined;
	afterEach(async () => {
		capture.release();
		await harness?.cleanup();
		harness = undefined;
	});

	it("removes the temp dir only after the session's pending capture write lands", async () => {
		const tool: AgentTool = {
			name: "edit",
			label: "Edit",
			description: "Apply a test edit",
			parameters: Type.Object({ text: Type.String() }),
			execute: async () => ({ content: [{ type: "text", text: "applied" }], details: {} }),
		};
		const created = await createHarness({ tools: [tool] });
		harness = created;
		created.setResponses([generationLimitStep]);
		await created.session.prompt("Apply the edit");
		expect(await capture.started).toBe(join(created.tempDir, "debug", "tool-progress-latest.json"));

		harness = undefined;
		let settled = false;
		const cleanup = created.cleanup().finally(() => {
			settled = true;
		});
		// Give disposal every chance to finish; only the held write may keep it open.
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(settled).toBe(false);
		expect(existsSync(created.tempDir)).toBe(true);

		capture.release();
		await expect(cleanup).resolves.toBeUndefined();
		expect(existsSync(created.tempDir)).toBe(false);
	});
});
