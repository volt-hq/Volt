// Regression for https://github.com/volt-hq/Volt/issues/1026
//
// The MCP gateway and the direct MCP tools were `sequential`, so one MCP call in
// a response made every call in it wait its turn. They now run beside each other
// and other tools, within the server's limit. Only gateway actions that change a
// connection still run in order with the rest of their response.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject, type ToolCall } from "@hansjm10/volt-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../../../src/core/mcp/config.ts";
import { McpConfigWriter } from "../../../src/core/mcp/config-writer.ts";
import { McpManager } from "../../../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../../../src/core/mcp/metadata-cache.ts";
import { McpOutputStore } from "../../../src/core/mcp/output-store.ts";
import { HeldMcpServer } from "../../utilities/held-mcp-server.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

describe("MCP calls of one response", () => {
	let server: HeldMcpServer;
	let mcpDir: string;
	let harness: Harness | undefined;

	beforeEach(() => {
		server = new HeldMcpServer();
		mcpDir = mkdtempSync(join(tmpdir(), "volt-1026-"));
	});

	afterEach(async () => {
		server.releaseAll();
		await harness?.cleanup();
		harness = undefined;
		rmSync(mcpDir, { recursive: true, force: true });
	});

	/** A session with Volt's own tools, connected to the held server as `fake`, whose `wait` is also a direct tool. */
	async function createSession(serverConfig: { maxConcurrentCalls?: number } = {}): Promise<Harness> {
		const merged = createEmptyMcpMergedConfig();
		mergeMcpConfigFile(
			merged,
			{ servers: { fake: { command: "fake-mcp", directTools: ["wait"], ...serverConfig } } },
			sourceForMcpConfigPath(join(mcpDir, "mcp.json"), {
				scope: "user",
				label: "test",
				precedence: 1,
				shared: false,
			}),
		);
		const mcpManager = new McpManager({
			config: finalizeMcpConfig(merged),
			clientFactory: server.clientFactory,
			metadataCache: new McpMetadataCache({ agentDir: mcpDir }),
			outputStore: new McpOutputStore({ agentDir: mcpDir, maxOutputBytes: 4096, maxOutputLines: 100 }),
			configWriter: new McpConfigWriter({ cwd: mcpDir, agentDir: mcpDir, projectTrusted: true }),
		});
		// The session offers the direct tools the server's metadata names when it is created.
		await mcpManager.connectServer("fake");
		harness = await createHarness({ mcpManager });
		return harness;
	}

	/** A gateway call of `wait`, whose label is also the call's id. */
	const gatewayCall = (label: string) =>
		fauxToolCall("mcp", { action: "call", server: "fake", tool: "wait", arguments: { label } }, { id: label });

	/** Prompts for one response that makes these calls. */
	function promptFor(session: Harness, calls: ToolCall[]): Promise<void> {
		session.setResponses([fauxAssistantMessage(calls, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		return session.session.prompt("go");
	}

	const callIds = (session: Harness, type: "tool_execution_start" | "tool_execution_end") =>
		session.eventsOfType(type).map((event) => event.toolCallId);

	const toolResults = (session: Harness) =>
		session.session.messages.flatMap((message) =>
			message.role === "toolResult"
				? [{ id: message.toolCallId, isError: message.isError, text: getMessageText(message) }]
				: [],
		);

	const succeeded = (id: string, output: string) => ({ id, isError: false, text: expect.stringContaining(output) });

	it("run at the same time as each other and as other tools, with their results in call order", async () => {
		const session = await createSession();
		writeFileSync(join(session.tempDir, "note.txt"), "a note");
		const turn = promptFor(session, [
			gatewayCall("gateway"),
			fauxToolCall("mcp__fake__wait", { label: "direct" }, { id: "direct" }),
			fauxToolCall("read", { path: "note.txt" }, { id: "read" }),
		]);

		await server.expectArrivals(["gateway", "direct"]);
		await vi.waitFor(() => expect(callIds(session, "tool_execution_end")).toEqual(["read"]));
		server.release("direct");
		await vi.waitFor(() => expect(callIds(session, "tool_execution_end")).toEqual(["read", "direct"]));
		server.release("gateway");
		await turn;

		expect(toolResults(session)).toEqual([
			succeeded("gateway", "gateway done"),
			succeeded("direct", "direct done"),
			succeeded("read", "a note"),
		]);
	});

	it("stay within the server's maxConcurrentCalls", async () => {
		const session = await createSession({ maxConcurrentCalls: 1 });
		const turn = promptFor(session, [gatewayCall("first"), gatewayCall("second")]);

		await server.expectArrivals(["first"]);
		// Both calls run: only the server's limit holds the second back.
		expect(callIds(session, "tool_execution_start")).toEqual(["first", "second"]);
		server.release("first");
		await server.expectArrivals(["first", "second"]);
		server.release("second");
		await turn;

		expect(server.peak).toBe(1);
		expect(toolResults(session)).toEqual([succeeded("first", "first done"), succeeded("second", "second done")]);
	});

	it.each<JsonObject & { action: string }>([
		{ action: "connect" },
		{ action: "disconnect" },
		{ action: "set_enabled", enabled: true },
	])("run in order beside $action, and none fails", async (input) => {
		const session = await createSession();
		const turn = promptFor(session, [
			gatewayCall("before"),
			fauxToolCall("mcp", { ...input, server: "fake" }, { id: "action" }),
			gatewayCall("after"),
		]);

		await server.expectArrivals(["before"]);
		expect(callIds(session, "tool_execution_start")).toEqual(["before"]);
		server.release("before");
		await server.expectArrivals(["before", "after"]);
		expect(callIds(session, "tool_execution_end")).toEqual(["before", "action"]);
		server.release("after");
		await turn;

		expect(toolResults(session)).toEqual([
			succeeded("before", "before done"),
			succeeded("action", input.action),
			succeeded("after", "after done"),
		]);
	});

	it("are never sent when cancelled while they wait for the server, and a later call completes", async () => {
		const session = await createSession({ maxConcurrentCalls: 1 });
		const cancelled = promptFor(session, [gatewayCall("running"), gatewayCall("waiting")]);
		await server.expectArrivals(["running"]);
		expect(callIds(session, "tool_execution_start")).toEqual(["running", "waiting"]);
		await session.session.abort();
		await cancelled;
		await server.expectArrivals(["running"]);

		const later = promptFor(session, [gatewayCall("later")]);
		await server.expectArrivals(["running", "later"]);
		server.release("later");
		await later;
		expect(toolResults(session).at(-1)).toEqual(succeeded("later", "later done"));
	});
});
