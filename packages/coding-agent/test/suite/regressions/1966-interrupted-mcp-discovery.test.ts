// Regression for https://github.com/volt-hq/Volt/issues/1966
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { McpMetadataCache } from "../../../src/core/mcp/metadata-cache.ts";
import { HeldMcpServer } from "../../utilities/held-mcp-server.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

describe("interrupting an MCP connect during discovery", () => {
	let directory: string;
	let server: HeldMcpServer;
	let harness: Harness;

	beforeEach(async () => {
		directory = mkdtempSync(join(tmpdir(), "volt-1966-"));
		server = new HeldMcpServer();
		harness = await createHarness({ mcpManager: await server.connectManager(directory) });
	});

	afterEach(async () => {
		server.releaseAll();
		await harness.cleanup();
		rmSync(directory, { recursive: true, force: true });
	});

	function connect(id: string) {
		const call = fauxToolCall("mcp", { action: "connect", server: "fake" }, { id });
		harness.setResponses([fauxAssistantMessage(call, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
		return harness.session.prompt(id);
	}

	function toolResult(id: string, isError: boolean) {
		expect(harness.eventsOfType("tool_execution_end").find((event) => event.toolCallId === id)).toMatchObject({
			toolName: "mcp",
			isError,
		});
		const result = harness.session.messages.find(
			(message) => message.role === "toolResult" && message.toolCallId === id,
		);
		expect(result).toMatchObject({ toolName: "mcp", isError });
		return getMessageText(result);
	}

	for (const category of ["resources", "prompts"] as const) {
		it.each(["fails", "answers with another page"])(
			`allows a retry after the interrupted ${category} listing %s`,
			async (outcome) => {
				const manager = harness.session.getMcpManager()!;
				const saved = () => new McpMetadataCache({ agentDir: directory }).get("fake");
				const before = saved();
				const initial = manager.getServer("fake");
				const statuses: string[] = [];
				manager.subscribe((event) => {
					if (event.type === "mcp_server_status_changed") statuses.push(event.server.status);
				});
				server.readOnlyHint = true;
				server.listings.length = 0;
				const listing = server.holdNextListingPage(category);
				const turn = connect("interrupt");
				const signal = await listing.started;
				if (!signal) throw new Error("Missing model cancellation signal");
				const aborted = once(signal, "abort");
				const interrupt = harness.session.abort("keyboard_interrupt");
				await aborted;
				if (outcome === "fails") listing.reject(new Error("Request cancelled"));
				else listing.resolve({ nextCursor: "more" });
				await Promise.all([turn, interrupt]);

				toolResult("interrupt", true);
				expect(statuses).toEqual(["discovering", "connected"]);
				expect(manager.getServer("fake")).toEqual({ ...initial, status: "connected" });
				expect(saved()).toEqual(before);
				expect(manager.getDirectToolCandidates()[0].metadataHash).toBe(before?.metadataHash);
				const full = ["fake.tools", "fake.resources", "fake.prompts"];
				expect(server.listings).toEqual(category === "resources" ? full.slice(0, 2) : full);

				server.listings.length = 0;
				await connect("retry");
				expect(toolResult("retry", false)).toContain("ready");
				expect(server.connections).toEqual(["fake"]);
				expect(server.listings).toEqual(full);
				expect(manager.getServer("fake").status).toBe("ready");
				expect(saved()?.tools[0].annotations?.readOnlyHint).toBe(true);
				expect(manager.getDirectToolCandidates()[0].metadataHash).toBe(saved()?.metadataHash);
			},
		);
	}
});
