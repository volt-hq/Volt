/**
 * #158: `remote.denyTools` takes named tools away from the conversations a
 * phone opens and from their subagents. A phone with the default grant gets
 * every active extension tool, so a denied name must hold for those too, and
 * for an extension's tool that replaces a built-in one. Nothing else changes:
 * the phone keeps its grant, which still follows the default, and a
 * conversation a terminal opened keeps its tools. It replaces
 * `remote.allowTools`: while one is left in the settings, conversations a
 * phone opens get no tools, rather than more than the old list allowed.
 */

import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Context, type FauxResponseFactory, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import type { HostFrame } from "@hansjm10/volt-protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDaemonConversation } from "../../../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import { NATIVE_PLAN_TOOL_NAMES } from "../../../src/core/tools/planning.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { nativeIrohAvailable, pairPhone } from "../../utilities/daemon-phone.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";

const DENIED = ["bash", "deploy"];
const EXTENSION_BASH = "The extension's bash";
const DONE = "delegated and done";

const cleanups: Array<() => Promise<unknown>> = [];
let extensionPath: string;

beforeEach(() => {
	const directory = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-deny-tools-")));
	cleanups.push(async () => rmSync(directory, { recursive: true, force: true }));
	extensionPath = join(directory, "deploy-tools.ts");
	writeFileSync(
		extensionPath,
		`import { Type } from "typebox";

export const manifest = { id: "deploy-tools", displayName: "Deploy tools" };
export default function (volt) {
	for (const [name, description] of [["deploy", "Deploy"], ["bash", ${JSON.stringify(EXTENSION_BASH)}], ["keep_tool", "Keep"]]) {
		volt.registerTool({
			name,
			label: name,
			description,
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		});
	}
}
`,
	);
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function startHarness(remote?: object): Promise<DaemonHarness> {
	const harness = await createDaemonHarness({
		extensions: [createIrohDaemonService({ relayMode: "disabled" })],
		workerExtensions: [extensionPath],
		...(remote === undefined ? {} : { remote }),
	});
	cleanups.push(() => harness.dispose());
	return harness;
}

type OfferedTools = ReadonlyMap<string, string>;

/** The tools a request offered the model: name to description. */
function offeredIn(context: Context): OfferedTools {
	return new Map((context.tools ?? []).map((tool) => [tool.name, tool.description]));
}

function names(tools: OfferedTools, without: Iterable<string> = []): string[] {
	const left = new Set(without);
	return [...tools.keys()].filter((name) => !left.has(name)).sort();
}

/** The confirmation token the subagent tool answered last in `context`. */
function confirmation(context: Parameters<FauxResponseFactory>[0]): string {
	const result = context.messages.findLast(
		(message) => message.role === "toolResult" && message.toolName === "subagent",
	);
	const token = /"confirm": "([^"]+)"/.exec(JSON.stringify(result?.content).replaceAll('\\"', '"'))?.[1];
	if (token === undefined) throw new Error("Expected a subagent spawn confirmation in the preflight result");
	return token;
}

/** A new conversation of a newly paired phone; `prompt` resolves once the conversation has answered `DONE`. */
async function openPhone(harness: DaemonHarness): Promise<{ prompt(message: string): Promise<void>; nodeId: string }> {
	const paired = await pairPhone(harness, { access: "full" });
	cleanups.push(() => paired.close());
	const sessionId = randomUUID();
	const { handshake, phone } = await paired.openConversation({ target: "new", sessionId });
	expect(handshake).toMatchObject({ success: true, sessionId });
	if (!phone) throw new Error("The phone's conversation did not open");
	await phone.hello();
	await phone.subscribe(sessionId);
	return {
		nodeId: paired.nodeId,
		prompt: async (message) => {
			expect(await phone.intent("prompt", { message })).toMatchObject({ type: "accepted" });
			await phone.waitFor(
				(frame): frame is HostFrame => frame.type === "entry" && JSON.stringify(frame).includes(DONE),
				{ timeout: 30_000 },
			);
		},
	};
}

/** What a new conversation of a newly paired phone, and the `general` subagent it starts, offer the model. */
async function phoneTools(
	harness: DaemonHarness,
): Promise<{ conversation: OfferedTools; subagent: OfferedTools; nodeId: string }> {
	const { prompt, nodeId } = await openPhone(harness);
	let conversation: OfferedTools | undefined;
	let subagent: OfferedTools | undefined;
	const start = { agent: "general", task: "survey the workspace" };
	harness.faux.setResponses([
		(context) => {
			conversation = offeredIn(context);
			return fauxAssistantMessage(fauxToolCall("subagent", start), { stopReason: "toolUse" });
		},
		(context) =>
			fauxAssistantMessage(fauxToolCall("subagent", { ...start, confirm: confirmation(context) }), {
				stopReason: "toolUse",
			}),
		(context) => {
			subagent = offeredIn(context);
			return fauxAssistantMessage("surveyed");
		},
		fauxAssistantMessage(DONE),
	]);
	await prompt("delegate");
	if (!conversation || !subagent) throw new Error("Expected a request of the conversation and one of its subagent");
	// The third request was the subagent's own: `general` may not delegate, and the conversation did.
	expect(names(conversation)).toContain("subagent");
	expect(names(subagent)).not.toContain("subagent");
	return { conversation, subagent, nodeId };
}

/** What a new conversation a terminal opens offers the model. */
async function terminalTools(harness: DaemonHarness): Promise<OfferedTools> {
	const { transport } = await openDaemonConversation(await harness.connect("tui"), {
		target: { kind: "new" },
		spawn: { env: {}, config: {}, cwd: harness.workspacePath, persist: true, session: {} },
		clientKey: "tui-158",
	});
	const client = new ProtocolClient();
	cleanups.push(() => client.stop());
	await client.connect(transport);
	let offered: OfferedTools | undefined;
	harness.faux.setResponses([
		(context) => {
			offered = offeredIn(context);
			return fauxAssistantMessage("hello");
		},
	]);
	await client.promptAndWait("hi");
	if (!offered) throw new Error("Expected a request of the terminal's conversation");
	return offered;
}

describe.runIf(nativeIrohAvailable)("#158 remote.denyTools", () => {
	it("takes the named tools from a phone's conversation and its subagent, and from nothing else", async () => {
		const open = await startHarness();
		const restricted = await startHarness({ denyTools: DENIED });
		const allowed = await phoneTools(open);
		const limited = await phoneTools(restricted);

		for (const from of ["conversation", "subagent"] as const) {
			// Without the setting, the extension's `bash` stands in for the built-in one.
			expect(allowed[from].get("bash")).toBe(EXTENSION_BASH);
			expect(names(allowed[from])).toEqual(expect.arrayContaining(["deploy", "keep_tool", "read"]));
			expect(names(limited[from])).toEqual(names(allowed[from], DENIED));
			expect(names(limited[from])).toEqual(expect.arrayContaining(["keep_tool", "read"]));
		}

		// The phone still has the default grant, not a list of its own: it follows the default.
		for (const [harness, { nodeId }] of [
			[open, allowed],
			[restricted, limited],
		] as const) {
			const client = harness.services.state.getHostState().clients.find((stored) => stored.nodeId === nodeId);
			expect(client).toBeDefined();
			expect(client).not.toHaveProperty("allowedTools");
		}

		const terminal = await terminalTools(restricted);
		expect(terminal.get("bash")).toBe(EXTENSION_BASH);
		expect(names(terminal)).toEqual(expect.arrayContaining(["deploy", "keep_tool", "read"]));
	}, 120_000);

	it("gives a phone's conversation no tools while a remote.allowTools is left over, and a terminal's all of its own", async () => {
		const harness = await startHarness({ allowTools: ["read"] });
		const { prompt } = await openPhone(harness);
		let offered: OfferedTools | undefined;
		harness.faux.setResponses([
			(context) => {
				offered = offeredIn(context);
				return fauxAssistantMessage(DONE);
			},
		]);
		await prompt("hi");
		if (!offered) throw new Error("Expected a request of the phone's conversation");
		// Every conversation is offered Volt's own planning tools.
		expect(names(offered, NATIVE_PLAN_TOOL_NAMES)).toEqual([]);

		expect(names(await terminalTools(harness))).toEqual(
			expect.arrayContaining(["bash", "deploy", "keep_tool", "read"]),
		);
	}, 120_000);
});
