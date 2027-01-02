import { fauxAssistantMessage, type ImageContent } from "@hansjm10/volt-ai";
import type { HostFrame } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { writeRawStdout } from "../src/core/output-guard.ts";
import { runPrintMode } from "../src/modes/print-mode.ts";
import { loseLog } from "./lost-conversation-lock.ts";
import { createHostHarness, type HostHarness } from "./suite/host-harness.ts";

vi.mock("../src/core/output-guard.ts", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	writeRawStdout: vi.fn(),
	flushRawStdout: vi.fn(async () => {}),
}));

const harnesses: HostHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
	vi.mocked(writeRawStdout).mockClear();
});

function stdout(): string {
	return vi
		.mocked(writeRawStdout)
		.mock.calls.map(([line]) => String(line))
		.join("");
}

/** The frames JSON mode wrote to stdout. */
function writtenFrames(): HostFrame[] {
	return stdout()
		.trimEnd()
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as HostFrame);
}

describe("runPrintMode", () => {
	it("writes the final assistant text, forwards images, and emits session_shutdown in text mode", async () => {
		let commandWaitedForIdle = false;
		let receivedInput: { text: string; images?: ImageContent[] } | undefined;
		const harness = await createHostHarness({
			models: [{ id: "faux-1", reasoning: false, input: ["text", "image"] }],
			responses: ["done"],
			extension: (volt) => {
				volt.on("input", (event) => {
					if (event.text === "Say done") {
						receivedInput = { text: event.text, images: event.images };
					}
					return { action: "continue" };
				});
				volt.registerCommand("check-idle", {
					handler: async (_args, ctx) => {
						await ctx.waitForIdle();
						commandWaitedForIdle = true;
					},
				});
			},
		});
		harnesses.push(harness);
		const conversation = await harness.openStartup();
		const images: ImageContent[] = [{ type: "image", mimeType: "image/png", data: "abc" }];

		const exitCode = await runPrintMode(harness.host, conversation, {
			mode: "text",
			initialMessage: "Say done",
			initialImages: images,
			messages: ["/check-idle"],
		});

		expect(exitCode).toBe(0);
		expect(stdout()).toBe("done\n");
		expect(commandWaitedForIdle).toBe(true);
		expect(receivedInput).toEqual({ text: "Say done", images });
		expect(harness.events.filter((event) => event.type === "session_shutdown")).toEqual([
			{ type: "session_shutdown", reason: "quit", sessionId: conversation.id },
		]);
	});

	it("writes protocol frames and emits session_shutdown in json mode", async () => {
		const harness = await createHostHarness({ extensionMode: "json", responses: ["done"] });
		harnesses.push(harness);
		const conversation = await harness.openStartup();

		const exitCode = await runPrintMode(harness.host, conversation, {
			mode: "json",
			messages: ["hello"],
		});

		expect(exitCode).toBe(0);
		expect(harness.events.filter((event) => event.type === "session_shutdown")).toEqual([
			{ type: "session_shutdown", reason: "quit", sessionId: conversation.id },
		]);
		const frames = writtenFrames();
		const snapshot = frames[0];
		if (snapshot?.type !== "snapshot") throw new Error("Expected snapshot frame first");
		expect(snapshot).toMatchObject({
			type: "snapshot",
			subscriptionId: "json-1",
			conversation: conversation.id,
			sessionGeneration: conversation.session.sessionManager.getSessionGeneration(),
			state: expect.objectContaining({ earlier: false }),
		});
		expect(frames[1]).toMatchObject({
			type: "live",
			subscriptionId: "json-1",
			basedOn: snapshot.ordinal,
			seq: 1,
			reset: true,
		});
		const texts = frames.flatMap((frame) =>
			frame.type === "entry" && frame.entry.type === "message" && frame.entry.view && "text" in frame.entry.view
				? [frame.entry.view.text]
				: [],
		);
		expect(texts).toEqual(["hello", "done"]);
		expect(frames.at(-1)).toEqual({ type: "ended", subscriptionId: "json-1", reason: "closed" });
	});

	it("emits session_shutdown and returns non-zero on assistant error", async () => {
		const harness = await createHostHarness();
		harnesses.push(harness);
		harness.faux.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				error: { kind: "unknown", retryable: false, message: "provider failure" },
			}),
		]);
		const conversation = await harness.openStartup();
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(harness.host, conversation, {
			mode: "text",
			initialMessage: "trigger error",
		});

		expect(exitCode).toBe(1);
		expect(errorSpy).toHaveBeenCalledWith("provider failure");
		expect(stdout()).toBe("");
		expect(harness.events.filter((event) => event.type === "session_shutdown")).toEqual([
			{ type: "session_shutdown", reason: "quit", sessionId: conversation.id },
		]);
	});

	it("ends the run with an error when the runtime's session loses its log, skipping later prompts", async () => {
		let lostDuringPrompt = false;
		let conversationRef: Awaited<ReturnType<HostHarness["openStartup"]>> | undefined;
		const harness = await createHostHarness({
			responses: ["first reply", "second reply"],
			extension: (volt) => {
				volt.on("agent_start", async () => {
					if (!lostDuringPrompt && conversationRef) {
						lostDuringPrompt = true;
						await loseLog(conversationRef.session.sessionWriter);
					}
				});
			},
		});
		harnesses.push(harness);
		const conversation = await harness.openStartup();
		conversationRef = conversation;
		const promptSpy = vi.spyOn(conversation.session, "prompt");
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

		const exitCode = await runPrintMode(harness.host, conversation, {
			mode: "text",
			initialMessage: "first",
			messages: ["second"],
		});

		expect(exitCode).toBe(1);
		expect(promptSpy).toHaveBeenCalledTimes(1);
		expect(promptSpy).toHaveBeenCalledWith("first", { images: undefined });
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringMatching(
				new RegExp(
					`^Volt stopped session ${conversation.id} because its saved state could not be confirmed: Expected log ordinal \\d+, but the log head is \\d+$`,
				),
			),
		);
		expect(conversation.closed).toBe(true);
	});
});
