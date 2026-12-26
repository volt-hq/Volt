/**
 * Issue #1738: beside its transcript, a terminal received the images of every
 * prompt a second time and the output of all finished work, though it reads
 * neither from there. Its snapshots now leave both out. A job's output still
 * shows on the card of the call that started it and in `/work`, a prompt the
 * transcript shows keeps its image, and a queued message is delivered, or
 * taken back, with its image. What a terminal holds after any sequence of
 * steps is in test/protocol/terminal-profile.property.test.ts.
 */

import { fauxAssistantMessage, type ImageContent } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { seedSession } from "../../utilities/seed-log.ts";
import { createTuiHarness, type TuiHarness, type TuiHarnessOptions, waitForScreen } from "../tui-harness.ts";

const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	collapseFinishedTurns: false,
};
const ENTER = "\r";
const IMAGE: ImageContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };

const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
});

async function start(options: TuiHarnessOptions = {}): Promise<TuiHarness> {
	const harness = await createTuiHarness({ globalSettings: SETTINGS, ...options });
	harnesses.push(harness);
	return harness;
}

describe("a terminal's snapshot without the images of client input and the output of finished work", () => {
	it("still shows a job's output on its card and in /work, and holds the image of a prompt in its transcript", async () => {
		const printed = Array.from({ length: 12 }, (_, line) => `printed line ${line + 1} of 12`);
		const harness = await start({
			startup: {
				seed: async ({ sessionManager }) => {
					await seedSession(sessionManager, (seed) =>
						seed
							.user("An early prompt")
							.assistant("An early reply")
							.clientInput(
								"with-image",
								"prompt",
								{ message: "Print what this picture says", images: [IMAGE] },
								{ states: ["started"] },
							)
							.user("Print what this picture says", { images: [IMAGE], clientMessageId: "with-image" })
							.assistant("", {
								toolCalls: [
									{
										type: "toolCall",
										id: "launch",
										name: "bash",
										arguments: { command: "sh print.sh", background: true },
									},
								],
							})
							.hostRecord("work_started", {
								workId: "job",
								kind: "job",
								title: "Print the lines",
								input: { command: "sh print.sh" },
								cancellable: true,
								delivery: "none",
								resume: false,
								state: "running",
								toolCallId: "launch",
							})
							.toolResult("launch", "Background job job: running (bash).")
							.hostRecord("work_finished", {
								workId: "job",
								outcome: "completed",
								result: { output: { text: printed.join("\n"), truncated: false } },
							})
							.assistant("The job runs")
							.compaction(),
					);
				},
			},
		});

		const tui = await harness.startMode({ columns: 100, rows: 50 });

		const card = await waitForScreen(tui, "[compaction]", "Print the lines", "printed line 12 of 12", "The job runs");
		expect(card).not.toContain("An early prompt");
		expect(card).not.toContain("printed line 1 of 12");
		const { entries } = tui.store.state;
		expect(JSON.stringify(entries)).not.toContain("printed line");
		expect(entries.find((entry) => entry.type === "client_input_receipt")).toMatchObject({
			payload: { clientMessageId: "with-image", input: { images: [{ ...IMAGE, data: "" }] } },
		});
		expect(
			tui.store.transcript().find((entry) => entry.type === "message" && entry.payload?.message.role === "user"),
		).toMatchObject({
			payload: { clientMessageId: "with-image", message: { content: [{ type: "text" }, IMAGE] } },
			view: { role: "user" },
		});

		await tui.submit("/work");
		tui.terminal.sendInput(ENTER);
		await waitForScreen(tui, ...printed);
	});

	it("still delivers a queued message with its image, and gives it back with it", async () => {
		const released = Promise.withResolvers<void>();
		const harness = await start();
		const { session } = harness.startup;
		harness.faux.setResponses([
			(_context, options) =>
				new Promise((resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					void released.promise.then(() => resolve(fauxAssistantMessage("The work is done")));
				}),
			fauxAssistantMessage("I looked at it"),
		]);
		const tui = await harness.startMode({ columns: 100, rows: 40 });
		const { client } = tui.store;
		await client.prompt("Work on it");
		await vi.waitFor(() => expect(tui.store.phase?.operation).toBe("turn"));
		/** Queue the message, then have the terminal hold it from a snapshot. */
		const queueAndResync = async (): Promise<void> => {
			await client.prompt("Look at this", { images: [IMAGE], streamingBehavior: "steer" });
			await vi.waitFor(() => expect(JSON.stringify(tui.store.state.entries)).toContain(IMAGE.data));
			tui.store.resync();
			await vi.waitFor(() => {
				expect(tui.store.state.queue).toMatchObject([
					{ state: "accepted", delivery: "steer", message: "Look at this", imageCount: 1 },
				]);
				expect(JSON.stringify(tui.store.state.entries)).not.toContain(IMAGE.data);
			});
			await waitForScreen(tui, "Steering: Look at this");
		};

		await queueAndResync();
		const withdrawn = await client.intent("withdraw_queued");
		expect(withdrawn.result?.messages).toMatchObject([{ text: "Look at this", images: [IMAGE] }]);
		await vi.waitFor(() => expect(tui.store.state.queue).toEqual([]));

		await queueAndResync();
		released.resolve();
		await client.waitForIdle(10_000);
		expect(session.messages.filter((message) => message.role === "user").map(({ content }) => content)).toEqual([
			[{ type: "text", text: "Work on it" }],
			[{ type: "text", text: "Look at this" }, IMAGE],
		]);
		await waitForScreen(tui, "Look at this", "I looked at it");
	});
});
