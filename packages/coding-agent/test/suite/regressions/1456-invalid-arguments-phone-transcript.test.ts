/**
 * Regression #1456: a paired phone's transcript leaves out the arguments of a
 * call shown with the generic card, because arguments can hold a secret. The
 * error of a call whose arguments fail validation quotes them all for the
 * model, and the phone was sent that text. The agent loop now records on the
 * result that its arguments failed validation, and the phone is sent a fixed
 * line instead. The text itself decides nothing, as a tool can print it too.
 */

import { type Context, fauxAssistantMessage, fauxToolCall, type ToolResultMessage } from "@hansjm10/volt-ai";
import {
	type HostFrame,
	type ProjectedEntry,
	type QueryResult,
	REMOTE_CAPABILITIES,
	type TranscriptItem,
} from "@hansjm10/volt-protocol";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type RemotePhone } from "../../utilities/remote-phone.ts";
import { createHostHarness } from "../host-harness.ts";

const SECRET = "sk-secret";
const SHOWN = "The call's arguments failed validation. They are not shown here because they can hold a secret.";
const PRINTED = "The server refused the call. Received arguments: none";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

/**
 * One settled call of `toolName`, one of two tools without a presenter: its
 * committed result, what the model was sent next, and a phone that subscribes
 * after the turn.
 */
async function settledCall(toolName: "limited" | "printing", args: Record<string, string | number>) {
	const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
	const harness = await createHostHarness({
		whenUnattached: "keep",
		extension: (volt) => {
			const tool = {
				description: "A tool without a presenter",
				parameters: Type.Object({ apiKey: Type.String(), limit: Type.Number() }),
			};
			volt.registerTool({ ...tool, name: "limited", label: "Limited", execute });
			volt.registerTool({
				...tool,
				name: "printing",
				label: "Printing",
				execute: async () => {
					throw new Error(PRINTED);
				},
			});
		},
	});
	cleanups.push(() => harness.cleanup());
	let sent: Context | undefined;
	harness.faux.setResponses([
		fauxAssistantMessage(fauxToolCall(toolName, args), { stopReason: "toolUse" }),
		(context) => {
			sent = structuredClone({ messages: context.messages });
			return fauxAssistantMessage("done");
		},
	]);
	const conversation = await harness.openStartup();
	await conversation.session.prompt("call it");
	await conversation.session.waitForIdle();

	const entry = conversation.session.sessionManager
		.committedEntriesAfter(0)
		.find((candidate) => candidate.type === "message" && candidate.message.role === "toolResult");
	if (entry?.type !== "message") throw new Error("Expected the call's result");

	const pair = createIrohStreamPair();
	const connection = serveIrohRemoteConnection({
		host: harness.host,
		conversation,
		stream: pair.host,
		grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
		redaction: { workspacePath: conversation.cwd },
		redirect: {},
	});
	const phone = connectRemotePhone(pair.phone);
	cleanups.push(async () => {
		await connection.close().catch(() => undefined);
		await phone.close();
	});
	await phone.hello();
	await phone.subscribe(conversation.id);
	return {
		execute,
		phone,
		entryId: entry.id,
		message: entry.message as ToolResultMessage,
		modelSaw: sent?.messages.find((message) => message.role === "toolResult"),
	};
}

/** The view of the entry `id` in the phone's snapshot, and in its `history`. */
async function viewsOf(phone: RemotePhone, id: string): Promise<Array<TranscriptItem | undefined>> {
	const viewIn = (entries: readonly ProjectedEntry[]): TranscriptItem | undefined => {
		const entry = entries.find((candidate) => candidate.id === id);
		return entry !== undefined && "view" in entry ? entry.view : undefined;
	};
	const snapshot = phone.frames.find(
		(frame): frame is Extract<HostFrame, { type: "snapshot" }> => frame.type === "snapshot",
	);
	if (!snapshot) throw new Error("Expected a snapshot");
	const history = await phone.query("history", { before: snapshot.ordinal + 1, limit: 100 });
	if (history.type !== "result") throw new Error(`Expected a history page: ${JSON.stringify(history)}`);
	return [viewIn(snapshot.state.entries), viewIn((history.data as QueryResult<"history">).entries)];
}

describe("regression #1456: arguments that fail validation stay out of a phone's transcript", () => {
	it("sends the phone a fixed line for the call's error, and the model the arguments", async () => {
		const args = { apiKey: SECRET, limit: "many" };
		const { execute, phone, entryId, message, modelSaw } = await settledCall("limited", args);

		expect(execute).not.toHaveBeenCalled();
		expect(message).toMatchObject({ isError: true });
		expect(message.details).toEqual({ invalidArguments: true });
		expect(modelSaw?.content).toEqual(message.content);
		const error = message.content[0]?.type === "text" ? message.content[0].text : "";
		expect(error).toContain('Validation failed for tool "limited"');
		expect(error).toContain(`Received arguments:\n${JSON.stringify(args, null, 2)}`);

		for (const view of await viewsOf(phone, entryId)) {
			expect(view).toMatchObject({ role: "tool", toolName: "limited", status: "failed" });
			expect(JSON.stringify(view?.presentation)).toContain(SHOWN);
		}
		expect(await phone.query("content", { entryId })).toMatchObject({
			type: "result",
			data: { parts: 1, content: { type: "text", text: SHOWN, nextOffset: null } },
		});
		// Nothing the phone was sent, in any frame, holds an argument.
		expect(JSON.stringify(phone.frames)).not.toContain(SECRET);
	});

	it("sends the phone the error of a tool that prints the same words itself", async () => {
		const { phone, entryId, message } = await settledCall("printing", { apiKey: SECRET, limit: 1 });

		expect(message).toMatchObject({ isError: true, content: [{ type: "text", text: PRINTED }] });
		for (const view of await viewsOf(phone, entryId)) {
			expect(view).toMatchObject({ status: "failed" });
			expect(JSON.stringify(view?.presentation)).toContain(PRINTED);
		}
		expect(await phone.query("content", { entryId })).toMatchObject({
			type: "result",
			data: { content: { type: "text", text: PRINTED } },
		});
	});
});
