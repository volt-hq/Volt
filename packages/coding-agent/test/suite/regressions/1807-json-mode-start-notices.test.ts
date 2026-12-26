/**
 * Regression #1807: JSON mode subscribes to a conversation before its extensions start, so what an extension says in
 * `session_start`, and an error it throws there, is in the output: at the start of the run and after a move, on the
 * subscription of the conversation it belongs to.
 */

import type { HostFrame } from "@hansjm10/volt-protocol";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { writeRawStdout } from "../../../src/core/output-guard.ts";
import type { NoticeItem } from "../../../src/core/protocol/server/subscription.ts";
import { runPrintMode } from "../../../src/modes/print-mode.ts";
import { createHostHarness, type HostHarness } from "../host-harness.ts";

vi.mock("../../../src/core/output-guard.ts", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	writeRawStdout: vi.fn(),
	flushRawStdout: vi.fn(async () => {}),
}));

type FrameOf<Type extends HostFrame["type"]> = Extract<HostFrame, { type: Type }>;

/** What the run wrote to stdout. */
function stdout(): string {
	return vi
		.mocked(writeRawStdout)
		.mock.calls.map(([text]) => String(text))
		.join("");
}

/** The frames JSON mode wrote for one subscription, in order. */
function framesOf(subscriptionId: string): HostFrame[] {
	return stdout()
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line) as HostFrame)
		.filter((frame) => "subscriptionId" in frame && frame.subscriptionId === subscriptionId);
}

function noticesIn(frames: readonly HostFrame[]): NoticeItem[] {
	return frames
		.filter((frame): frame is FrameOf<"live"> => frame.type === "live")
		.flatMap((frame) => frame.items.filter((item): item is NoticeItem => item.type === "notice"));
}

function entriesIn(frames: readonly HostFrame[]): FrameOf<"entry">["entry"][] {
	return frames.filter((frame): frame is FrameOf<"entry"> => frame.type === "entry").map((frame) => frame.entry);
}

/** The text of each user and assistant message among the entry frames. */
function messagesIn(frames: readonly HostFrame[]): string[] {
	return entriesIn(frames).flatMap((entry) =>
		entry.type === "message" && entry.view && "text" in entry.view ? [entry.view.text] : [],
	);
}

/** The data of each entry the extension wrote in `session_start` among `entries`. */
function startNotesIn(entries: readonly FrameOf<"entry">["entry"][]): unknown[] {
	return entries.flatMap((entry) =>
		entry.type === "custom" && entry.payload?.customType === "start-note" ? [entry.payload.data] : [],
	);
}

/** What the extension says as it starts for `reason`, and the error it throws there. */
function startNotices(reason: string): NoticeItem[] {
	return [
		{ type: "notice", level: "info", message: `info ${reason}`, source: "test-extension" },
		{ type: "notice", level: "warning", message: `warning ${reason}`, source: "test-extension" },
		{ type: "notice", level: "error", message: `error ${reason}`, source: "test-extension" },
		{ type: "notice", level: "error", message: `session_start: thrown ${reason}`, source: "test-extension" },
	];
}

/** That a subscription opens with `conversation`'s snapshot and a live reset, and neither holds what the extension says as it starts. */
function expectOpening(frames: readonly HostFrame[], conversation: string): void {
	const [snapshot, reset] = frames;
	if (snapshot?.type !== "snapshot") throw new Error("Expected the subscription to start with a snapshot");
	expect(snapshot.conversation).toBe(conversation);
	expect(startNotesIn(snapshot.state.entries)).toEqual([]);
	expect(reset).toMatchObject({ type: "live", seq: 1, reset: true });
	expect(noticesIn(frames.slice(0, 2))).toEqual([]);
}

describe("regression #1807: JSON mode writes what an extension says while it starts", () => {
	const harnesses: HostHarness[] = [];
	let stderr: MockInstance<typeof console.error>;

	beforeEach(() => {
		stderr = vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
		vi.restoreAllMocks();
		vi.mocked(writeRawStdout).mockClear();
	});

	/** A startup conversation whose extension notifies, writes an entry, and throws in `session_start`; `/next` moves the run. */
	async function setup(extensionMode: "json" | "print") {
		const harness = await createHostHarness({
			extensionMode,
			extension: (volt) => {
				volt.on("session_start", async (event, ctx) => {
					ctx.ui.notify(`info ${event.reason}`, "info");
					ctx.ui.notify(`warning ${event.reason}`, "warning");
					ctx.ui.notify(`error ${event.reason}`, "error");
					await volt.appendEntry("start-note", { reason: event.reason });
					throw new Error(`thrown ${event.reason}`);
				});
				volt.registerCommand("next", {
					handler: async (_args, ctx) => {
						await ctx.newSession();
					},
				});
			},
		});
		harnesses.push(harness);
		return { harness, source: await harness.openStartup() };
	}

	/** The id of the conversation `/next` opened. */
	function targetOf(harness: HostHarness): string {
		const started = harness.events.find((event) => event.type === "session_start" && event.reason === "new");
		if (!started) throw new Error("Expected the run to open another conversation");
		return started.sessionId;
	}

	it("writes the notices, the thrown error, and the entry of session_start once, after the opening snapshot and reset", async () => {
		const { harness, source } = await setup("json");

		expect(await runPrintMode(harness.host, source, { mode: "json", messages: ["hello"] })).toBe(0);

		const first = framesOf("json-1");
		expectOpening(first, source.id);
		expect(noticesIn(first)).toEqual(startNotices("startup"));
		expect(startNotesIn(entriesIn(first))).toEqual([{ reason: "startup" }]);
		expect(messagesIn(first)).toEqual(["hello", "one"]);
		expect(first.at(-1)).toEqual({ type: "ended", subscriptionId: "json-1", reason: "closed" });
		expect(framesOf("json-2")).toEqual([]);
		expect(stderr).not.toHaveBeenCalled();
	});

	it("writes them on the target's subscription after an extension command moves the run", async () => {
		const { harness, source } = await setup("json");

		expect(await runPrintMode(harness.host, source, { mode: "json", messages: ["/next", "hello"] })).toBe(0);

		const target = targetOf(harness);
		const first = framesOf("json-1");
		expect(noticesIn(first)).toEqual(startNotices("startup"));
		expect(startNotesIn(entriesIn(first))).toEqual([{ reason: "startup" }]);
		expect(first.at(-1)).toEqual({ type: "ended", subscriptionId: "json-1", reason: "moved", target });
		const second = framesOf("json-2");
		expectOpening(second, target);
		expect(noticesIn(second)).toEqual(startNotices("new"));
		expect(startNotesIn(entriesIn(second))).toEqual([{ reason: "new" }]);
		expect(messagesIn(second)).toEqual(["hello", "one"]);
		expect(second.at(-1)).toEqual({ type: "ended", subscriptionId: "json-2", reason: "closed" });
		expect(framesOf("json-3")).toEqual([]);
		expect(stderr).not.toHaveBeenCalled();
	});

	it("shows the way to a target it cannot join and back, and goes on in the source", async () => {
		const { harness, source } = await setup("json");
		// The target's extensions start, and the join fails after they spoke.
		harness.host.onOpened(({ session }) => {
			const attach = session.attachExtensionClient.bind(session);
			vi.spyOn(session, "attachExtensionClient").mockImplementation((client) => {
				const { ready, detach } = attach(client);
				return {
					detach,
					ready: ready.then(() => {
						detach();
						throw new Error("the target cannot be joined");
					}),
				};
			});
		});

		expect(await runPrintMode(harness.host, source, { mode: "json", messages: ["/next", "still here"] })).toBe(0);

		const target = targetOf(harness);
		const [first, second, third] = [framesOf("json-1"), framesOf("json-2"), framesOf("json-3")];
		expectOpening(first, source.id);
		expect(noticesIn(first)).toEqual(startNotices("startup"));
		expect(messagesIn(first)).toEqual([]);
		expect(first.at(-1)).toEqual({ type: "ended", subscriptionId: "json-1", reason: "moved", target });
		expectOpening(second, target);
		expect(noticesIn(second)).toEqual(startNotices("new"));
		expect(messagesIn(second)).toEqual([]);
		expect(second.at(-1)).toEqual({
			type: "ended",
			subscriptionId: "json-2",
			reason: "moved",
			target: source.id,
		});
		expect(third[0]).toMatchObject({ type: "snapshot", conversation: source.id });
		expect(noticesIn(third)).toEqual([
			{
				type: "notice",
				level: "error",
				message: "command: the target cannot be joined",
				source: "test-extension",
			},
		]);
		expect(messagesIn(third)).toEqual(["still here", "one"]);
		expect(third.at(-1)).toEqual({ type: "ended", subscriptionId: "json-3", reason: "closed" });
		expect(framesOf("json-4")).toEqual([]);
		expect(stderr).not.toHaveBeenCalled();
	});

	it("keeps text mode to the reply on stdout and the thrown errors on stderr", async () => {
		const { harness, source } = await setup("print");

		expect(await runPrintMode(harness.host, source, { mode: "text", messages: ["/next", "hello"] })).toBe(0);

		expect(stdout()).toBe("one\n");
		expect(stderr.mock.calls).toEqual([
			["Extension error (test-extension): thrown startup"],
			["Extension error (test-extension): thrown new"],
		]);
	});
});
