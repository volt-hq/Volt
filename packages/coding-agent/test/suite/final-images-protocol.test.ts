import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import {
	type ProjectedEntry,
	type QueryResult,
	REMOTE_CAPABILITIES,
	TranscriptItemSchema,
} from "@hansjm10/volt-protocol";
import { Check } from "typebox/value";
import { expect, it, vi } from "vitest";
import { localProfile, remoteProfile } from "../../src/core/protocol/profiles.ts";
import { projectEntry, sessionProjectionSource } from "../../src/core/protocol/projection/entries.ts";
import { serveConnection } from "../../src/core/protocol/server/connection.ts";
import { createIrohRpcTransport } from "../../src/core/protocol/transport/iroh-transport.ts";
import { serveIrohRemoteConnection } from "../../src/core/remote/iroh/connection.ts";
import { SessionPresenters } from "../../src/core/session/presenters.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createIrohStreamPair } from "../utilities/iroh-stream-pair.ts";
import { connectRemotePhone } from "../utilities/remote-phone.ts";
import { encodeSolidPng } from "../utilities/test-images.ts";
import { createHostHarness } from "./host-harness.ts";

function toolItems(entries: readonly ProjectedEntry[]) {
	return entries.flatMap((entry) =>
		entry.type === "message" && entry.view?.role === "tool" ? [{ id: entry.id, view: entry.view }] : [],
	);
}

it.each(["local", "remote"])(
	"projects the same ordered gallery in the %s stream, snapshot and history",
	async (profile) => {
		const h = await createHostHarness({ whenUnattached: "keep" });
		const conversation = await h.openStartup();
		const pair = createIrohStreamPair();
		const target = { host: h.host, conversation };
		const connection =
			profile === "remote"
				? serveIrohRemoteConnection({
						...target,
						stream: pair.host,
						grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
						redaction: { workspacePath: h.tempDir, remoteWorkspacePath: "/workspace" },
						redirect: {},
					})
				: serveConnection(createIrohRpcTransport({ stream: pair.host }), localProfile, target);
		const client = connectRemotePhone(pair.phone);
		try {
			await client.hello();
			await client.subscribe(conversation.id);
			const images = [
				{ path: "a.png", caption: "Before" },
				{ path: "b.png", caption: "After" },
			];
			const bytes = [await encodeSolidPng(2, 2), await encodeSolidPng(3, 2)];
			for (const [i, { path }] of images.entries()) writeFileSync(join(h.tempDir, path), bytes[i]);
			h.faux.setResponses([
				fauxAssistantMessage(fauxToolCall("read", { path: "a.png" }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("display_image", { paths: ["b.png"] }), { stopReason: "toolUse" }),
				fauxAssistantMessage(fauxToolCall("present", { images: [{ path: "missing.png" }] }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage(fauxToolCall("present", { images }), { stopReason: "toolUse" }),
				fauxAssistantMessage("See the comparison."),
			]);
			await conversation.session.prompt("Compare");
			const stream = () => toolItems(client.frames.flatMap((f) => (f.type === "entry" ? [f.entry] : [])));
			await vi.waitFor(() => expect(stream()).toHaveLength(4));
			const streamed = stream();
			const { id: entryId, view } = streamed[3];
			expect(streamed.slice(0, 3).map(({ view }) => view.finalImages)).toEqual([undefined, undefined, undefined]);
			expect(Check(TranscriptItemSchema, view)).toBe(true);
			expect(view).toMatchObject({ role: "tool", status: "completed", imageCount: 2 });
			expect(view.finalImages).toEqual([{ caption: "Before" }, { caption: "After" }]);
			if (profile === "remote") {
				expect(JSON.stringify(view)).not.toContain("a.png");
				expect(JSON.stringify(view)).not.toContain(bytes[0].toString("base64"));
			}
			await client.subscribe(conversation.id, "reopen");
			const snapshot = client.frames.find((f) => f.type === "snapshot" && f.subscriptionId === "reopen");
			if (snapshot?.type !== "snapshot") throw new Error("Expected a snapshot");
			expect(toolItems(snapshot.state.entries)).toEqual(streamed);
			const page = await client.query("history", {
				before: conversation.session.sessionManager.getOrdinal() + 1,
				limit: 30,
			});
			if (page.type !== "result") throw new Error(JSON.stringify(page));
			expect(toolItems((page.data as QueryResult<"history">).entries)).toEqual(streamed);
			for (const [i, image] of bytes.entries()) {
				const part = await client.query("content", { entryId, part: i + 1 });
				if (part.type !== "result") throw new Error(JSON.stringify(part));
				expect((part.data as QueryResult<"content">).content).toEqual({
					type: "image",
					data: image.toString("base64"),
					mimeType: "image/png",
				});
			}
		} finally {
			await connection.close();
			await client.close();
			await h.cleanup();
		}
	},
);

it("redacts a workspace root inside a caption before bounding the remote text", async () => {
	const session = SessionManager.inMemory("/src");
	const id = await session.logWriter.appendMessage({
		role: "toolResult",
		toolCallId: "selection",
		toolName: "present",
		isError: false,
		timestamp: 1,
		content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
		details: { finalImages: [{ caption: `/src/${"x".repeat(251)}` }] },
	});
	const set = new SessionPresenters({ tool: () => undefined, message: () => undefined, ownsWork: () => false });
	const profile = remoteProfile({
		grant: { schemaVersion: 1, revision: 1, capabilities: ["conversation.observe.v1"] },
		redaction: { workspacePath: "/src", remoteWorkspacePath: "/workspace" },
	});
	const entry = projectEntry(
		session.getCommittedEntry(id)!,
		sessionProjectionSource(session, set, set.cache),
		profile.projection,
	);
	if (entry?.type !== "message") throw new Error("Expected a tool result");
	expect(entry.view?.finalImages).toEqual([{ caption: `/workspace/${"x".repeat(245)}` }]);
});

it("never promotes a failed, hidden, mismatched, malformed or unrelated image result", async () => {
	const session = SessionManager.inMemory();
	const cases = [
		{ toolName: "present", isError: true, finalImages: [{}] },
		{ toolName: "present", finalImages: [{}], hidden: true },
		{ toolName: "present", finalImages: [{}, {}] },
		{ toolName: "present", finalImages: [{ caption: "bad\u001b[2J" }] },
		{ toolName: "present", finalImages: [{ caption: "x".repeat(257) }] },
		{ toolName: "present", finalImages: [{ path: "private" }] },
		{ toolName: "image_gen", finalImages: [{}] },
		{ toolName: "video_read", finalImages: [{}] },
		{ toolName: "present" },
	];
	for (const { toolName, isError, finalImages, hidden } of cases) {
		const id = await session.logWriter.appendMessage({
			role: "toolResult",
			toolCallId: "selection",
			toolName,
			isError: !!isError,
			timestamp: 1,
			content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
			details: finalImages ? { finalImages } : {},
		});
		const set = new SessionPresenters({
			tool: () => ({ present: () => ({ title: "Test", hidden: !!hidden }) }),
			message: () => undefined,
			ownsWork: () => false,
		});
		const entry = projectEntry(
			session.getCommittedEntry(id)!,
			sessionProjectionSource(session, set, set.cache),
			localProfile.projection,
		);
		if (entry?.type !== "message") throw new Error("Expected a tool result");
		expect(entry.view?.imageCount).toBe(1);
		expect(entry.view?.finalImages).toBeUndefined();
	}
});
