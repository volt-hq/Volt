import { fauxAssistantMessage, fauxText, fauxThinking, fauxToolCall } from "@hansjm10/volt-ai";
import {
	CONTENT_TEXT_MAX_SCALARS,
	emptyLiveFold,
	foldLiveFrame,
	type HostFrame,
	type LiveItem,
	REMOTE_CAPABILITIES,
	type ToolPresentation,
} from "@hansjm10/volt-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { remoteProfile } from "../../../src/core/protocol/profiles.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import { presentationChange } from "../../../src/core/ui/presentation-state.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone } from "../../utilities/remote-phone.ts";
import { createHostHarness } from "../host-harness.ts";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});
const file = "/workspace/foo/foo/__init__.py";
const visible = "/workspace/foo/__init__.py";

async function setup() {
	const harness = await createHostHarness({ whenUnattached: "keep" });
	cleanups.push(() => harness.cleanup());
	const conversation = await harness.openStartup();
	const writer = conversation.session.sessionWriter;
	await writer.recordStartingGitContext(null);
	async function connect(subscriptionId = "s1") {
		const pair = createIrohStreamPair();
		const connection = serveIrohRemoteConnection({
			host: harness.host,
			conversation,
			stream: pair.host,
			redirect: {},
			grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
			redaction: { workspacePath: "/workspace/foo" },
		});
		const phone = connectRemotePhone(pair.phone);
		cleanups.push(async () => {
			await connection.close();
			await phone.close();
		});
		await phone.hello();
		await phone.subscribe(conversation.id, subscriptionId);
		return phone;
	}
	return { conversation, writer, connect };
}

it("shows the same edit live, committed, in history and on reconnect without changing the host log", async () => {
	const { conversation, writer, connect } = await setup();
	const phone = await connect();
	for (const suffix of ["", " …"]) {
		const from = phone.frames.length;
		conversation.liveState.stream([
			{
				type: "tool",
				op: "start",
				toolCallId: "edit1",
				toolName: "edit",
				args: { path: file },
				presentation: {
					title: `edit ${file}${suffix}`,
					body: [
						{
							type: "text",
							text: [{ text: "/workspace/", bold: true }, { text: `foo/foo/__init__.py${suffix}` }],
						},
					],
				},
			},
		]);
		const live = await phone.waitFor(
			(frame): frame is Extract<HostFrame, { type: "live" }> =>
				frame.type === "live" && frame.items.some((item) => item.type === "tool"),
			{ from },
		);
		expect.soft(live.items).toContainEqual(
			expect.objectContaining({
				args: { path: visible },
				presentation: { title: `edit ${visible}${suffix}`, body: [{ type: "text", text: `${visible}${suffix}` }] },
			}),
		);
	}
	const entryId = await writer.appendMessage({ role: "user", content: file, timestamp: 1 });
	const call = fauxToolCall("edit", { path: file }, { id: "edit1" });
	await writer.appendMessage(fauxAssistantMessage([call], { stopReason: "toolUse" }));
	const resultId = await writer.appendMessage({
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content: [{ type: "text", text: "done" }],
		isError: false,
		timestamp: 2,
	});
	await phone.waitFor(
		(frame): frame is Extract<HostFrame, { type: "entry" }> => frame.type === "entry" && frame.entry.id === resultId,
	);
	const entries = expect.arrayContaining([
		expect.objectContaining({ id: entryId, view: expect.objectContaining({ text: visible }) }),
		expect.objectContaining({
			id: resultId,
			view: expect.objectContaining({
				text: `edit ${visible} (completed)`,
				presentation: expect.objectContaining({
					title: [expect.objectContaining({ text: "edit" }), expect.objectContaining({ text: ` ${visible}` })],
				}),
			}),
		}),
	]);
	expect.soft(phone.frames.flatMap((frame) => (frame.type === "entry" ? [frame.entry] : []))).toEqual(entries);
	expect
		.soft(await phone.query("history", { before: phone.position() + 1, limit: 10 }))
		.toMatchObject({ type: "result", data: { entries } });
	const again = await connect("s\ufdd0two");
	expect
		.soft(again.frames.find((frame) => frame.type === "snapshot"))
		.toMatchObject({ subscriptionId: "s\ufdd0two", state: { entries } });
	expect(conversation.session.sessionManager.getCommittedEntry(entryId)).toMatchObject({ message: { content: file } });
});

it("pages content and work output at visible scalar offsets, even across the first slash", async () => {
	const { conversation, writer, connect } = await setup();
	const phone = await connect();
	const limit = CONTENT_TEXT_MAX_SCALARS;
	const before = `${"\u{10400}".repeat(limit - 2)} `;
	const raw = `${before}${file} \ufdd0${file}`;
	const expected = Array.from(`${before}${visible} ${visible}`);
	const entryId = await writer.appendMessage({ role: "user", content: raw, timestamp: 1 });
	const frame = await phone.waitFor(
		(item): item is Extract<HostFrame, { type: "entry" }> => item.type === "entry" && item.entry.id === entryId,
	);
	expect(frame.entry).toMatchObject({ view: { text: `${before}/`, truncated: true } });
	const output = vi.spyOn(conversation.work, "output").mockReturnValue({ text: raw, final: true, truncated: false });
	try {
		for (const start of [0, limit - 1, limit, limit + 3, expected.length + 1]) {
			const page = {
				text: expected.slice(start, start + limit).join(""),
				offset: Math.min(start, expected.length),
				nextOffset: start + limit < expected.length ? start + limit : null,
				totalScalars: expected.length,
			};
			expect(await phone.query("content", { entryId, offset: start })).toMatchObject({
				type: "result",
				data: { content: page },
			});
			expect(await phone.query("work_output", { workId: entryId, offset: start })).toMatchObject({
				type: "result",
				data: { ...page, truncated: false, final: true },
			});
		}
	} finally {
		output.mockRestore();
	}
	const last = "z".repeat(limit - visible.length);
	const assistant = await writer.appendMessage(fauxAssistantMessage([fauxThinking(file), fauxText(last)]));
	const sent = await phone.waitFor(
		(item): item is Extract<HostFrame, { type: "entry" }> => item.type === "entry" && item.entry.id === assistant,
	);
	expect(sent.entry).toMatchObject({
		view: { truncated: false, parts: [{ text: visible }, { text: last, truncated: false }] },
	});
	expect(JSON.stringify(phone.frames)).not.toContain("\ufdd0");
});

it("folds marker-free deltas and patches and maps visible options back to their raw values", () => {
	const redactor = remoteProfile({
		grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
		redaction: { workspacePath: "/workspace/foo" },
	}).redactor();
	let fold = emptyLiveFold(1);
	let seq = 0;
	const send = (...items: LiveItem[]) => {
		const sent = redactor.redact({ type: "live", subscriptionId: "sub", basedOn: 1, seq: ++seq, items });
		if (sent?.type !== "live") return;
		expect(JSON.stringify(sent)).not.toContain("\ufdd0");
		fold = foldLiveFrame(fold, sent);
		return sent.items;
	};
	const raw = `/work\ufdd0space/foo/foo/__init__.py`;
	send(
		{ type: "assistant_start", message: fauxAssistantMessage([]) },
		{ type: "assistant_delta", event: { type: "text_start", contentIndex: 0 } },
	);
	for (const delta of [raw.slice(0, 7), raw.slice(7), " "])
		send({ type: "assistant_delta", event: { type: "text_delta", contentIndex: 0, delta } });
	expect(fold.assistant?.message.content[0]).toMatchObject({ text: `${visible} ` });
	const first: ToolPresentation = { title: `edit ${raw} …`, body: [{ type: "terminal", key: "out", lines: [raw] }] };
	const next: ToolPresentation = { ...first, body: [{ type: "terminal", key: "out", lines: [raw, raw] }] };
	const change = presentationChange(first, next);
	if (!change || !("patch" in change)) throw new Error("Expected a patch");
	const started = send({
		type: "tool",
		op: "start",
		toolName: "edit",
		toolCallId: "t",
		presentation: first,
		partial: { content: [fauxText("/\ufdd0workspace/foo/foo/__init__.py")] },
		args: { nested: { [file]: 1, "/\ufdd0workspace/foo/foo/__init__.py": 2 } },
	});
	expect(started).toMatchObject([
		{
			partial: { content: [fauxText(visible)] },
			args: { nested: { [visible]: 1, [`${visible} (2)`]: 2 } },
		},
	]);
	send({ type: "tool", op: "update", toolName: "edit", toolCallId: "t", patch: change.patch });
	expect(fold.tools.get("t")?.presentation).toMatchObject({
		title: `edit ${visible} …`,
		body: [{ lines: [visible, visible] }],
	});
	send({
		type: "set",
		key: "host_request/q",
		value: { kind: "host_request", requestId: "q", request: { kind: "select", title: "Choose", options: [raw] } },
	});
	expect(fold.values.get("host_request/q")).toMatchObject({ request: { options: [visible] } });
	expect(redactor.response("q", { value: visible })).toEqual({ value: raw });
});
