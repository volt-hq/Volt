import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { McpManager } from "@hansjm10/volt-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HeldMcpServer } from "../../utilities/held-mcp-server.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

describe("raw MCP calls from the SDK", () => {
	let dir: string;
	let server: HeldMcpServer;
	let manager: McpManager;
	let harness: Harness | undefined;

	beforeEach(async () => {
		dir = mkdtempSync(join(tmpdir(), "volt-1963-"));
		server = new HeldMcpServer();
		server.readOnlyHint = true;
		manager = await server.connectManager(dir, { maxConcurrentCalls: 1 });
	});

	afterEach(async () => {
		server.releaseAll();
		await harness?.cleanup();
		harness = undefined;
		await manager.dispose();
		rmSync(dir, { recursive: true, force: true });
	});

	it("returns the complete result, risk and metadata hash with or without a signal", async () => {
		expect(manager).toBeInstanceOf(McpManager);
		server.releaseAll();
		const { metadataHash } = await manager.listTools("fake");
		expect(metadataHash).toEqual(expect.any(String));
		const context = { surface: "local" } as const;
		const signal = new AbortController().signal;
		const calls = await Promise.all([
			manager.callToolRaw("fake", "wait", { label: "first" }, context),
			manager.callToolRaw(" FAKE ", "wait", { label: "second" }, context, signal),
		]);
		expect(calls).toStrictEqual(
			["first", "second"].map((label) => ({
				result: { content: [{ type: "text", text: `${label} done` }] },
				risk: "read",
				metadataHash,
			})),
		);
	});

	it("shares the only slot with another manager's run_code binding in both directions", async () => {
		expect(manager).not.toHaveProperty("prepareToolCallRaw");
		const nested = Promise.withResolvers<void>();
		harness = await createHarness({
			mcpManager: await server.connectManager(join(dir, "session"), { maxConcurrentCalls: 1 }),
			settings: { codeMode: { enabled: true } },
			extensionFactories: [
				(volt) => {
					volt.on("tool_call", (event) => {
						if (event.origin?.kind === "code_mode") nested.resolve();
					});
				},
			],
		});
		const code = 'return (await tools.mcp.fake.wait({ label: "script" })).text;';
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("run_code", { code }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		const first = manager.callToolRaw("FAKE", "wait", { label: "first" }, { surface: "local" });
		await server.expectArrivals(["first"]);
		const turn = harness.session.prompt("call the binding");
		await Promise.race([nested.promise, turn]);
		await server.expectArrivals(["first"]);
		server.release("first");
		await server.expectArrivals(["first", "script"]);
		const last = manager.callToolRaw(" fake ", "wait", { label: "last" }, { surface: "local" });
		await server.expectArrivals(["first", "script"]);
		server.release("script");
		await server.expectArrivals(["first", "script", "last"]);
		server.release("last");
		await turn;
		const result = harness.session.messages.find((message) => message.role === "toolResult");
		expect(result).toMatchObject({ toolName: "run_code", isError: false });
		expect(getMessageText(result)).toContain("Return value: script done");
		expect((await first).result.content).toEqual([{ type: "text", text: "first done" }]);
		expect((await last).result.content).toEqual([{ type: "text", text: "last done" }]);
		expect(server.peak).toBe(1);
	});
});
