import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import {
	type QueryName,
	type QueryParams,
	type QueryResult,
	REMOTE_CAPABILITIES,
	type UiNode,
} from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../../../src/core/mcp/config.ts";
import { createMcpTool } from "../../../src/core/mcp/gateway-tool.ts";
import { McpManager } from "../../../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../../../src/core/mcp/metadata-cache.ts";
import { McpOutputStore } from "../../../src/core/mcp/output-store.ts";
import type { McpClientConnection } from "../../../src/core/mcp/types.ts";
import type { IntentContext, IntentTarget } from "../../../src/core/protocol/intents/types.ts";
import { remoteProfile } from "../../../src/core/protocol/profiles.ts";
import { projectEntry, sessionProjectionSource } from "../../../src/core/protocol/projection/entries.ts";
import { queryRegistry } from "../../../src/core/protocol/queries/index.ts";
import { createIrohRemoteProjectionSanitizer } from "../../../src/core/remote/iroh/sanitizer.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { codeOf, mcpCard } from "../../utilities/mcp-card.ts";
import { createHarness, type Harness } from "../harness.ts";

const root = resolve("/Users/someone/private-client/workspace");
const TOOL_LIMIT = 800;
const LIST_LIMIT = 220;
const GATEWAY_LIMIT = 180;

interface Entry {
	readonly name: string;
	/** The description as the server sends it. */
	readonly description: string;
	/** What the host makes of it. */
	readonly host: string;
	/** What a paired device receives. */
	readonly device: string;
}

/** Entries whose descriptions a cut to `limit` characters leaves different parts of the root in, and two without it. */
function entriesFor(limit: number): Entry[] {
	const cuts = [1, root.indexOf("private-client") + 5, Math.floor(root.length / 2), root.length - 1, root.length];
	return [
		...cuts.map((kept): Entry => {
			const before = `${"x".repeat(limit - 2 - kept)} `;
			return {
				name: `keeps_${kept}`,
				description: `${before}${root}${sep}notes.md`,
				host: `${before}${root.slice(0, kept)}…`,
				device: kept === root.length ? `${before}/workspace…` : `${before}…`,
			};
		}),
		{
			name: "surrogate_pair",
			description: `${"x".repeat(limit - 2)}\u{1d11e}yz`,
			host: `${"x".repeat(limit - 2)}…`,
			device: `${"x".repeat(limit - 2)}…`,
		},
		{ name: "short", description: "Reads a note.", host: "Reads a note.", device: "Reads a note." },
	];
}

const tools = entriesFor(TOOL_LIMIT);
const listed = entriesFor(LIST_LIMIT);
const gatewayTools = entriesFor(GATEWAY_LIMIT);

const connection: McpClientConnection = {
	getServerVersion: () => ({ name: "fake", version: "1" }),
	listTools: async () => ({
		tools: tools.map(({ name, description }) => ({ name, description, inputSchema: { type: "object" } })),
	}),
	listResources: async () => ({
		resources: listed.map(({ name, description }) => ({ uri: `fake:${name}`, name, description })),
	}),
	listPrompts: async () => ({ prompts: listed.map(({ name, description }) => ({ name, description })) }),
	readResource: async () => ({ contents: [] }),
	getPrompt: async () => ({ messages: [] }),
	callTool: async () => ({ content: [] }),
	close: async () => undefined,
};

const fixtures: Array<{ manager: McpManager; directory: string }> = [];
const harnesses: Harness[] = [];
afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	for (const { manager, directory } of fixtures.splice(0)) {
		await manager.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
});

function createManager(overrides: Partial<McpClientConnection> = {}): McpManager {
	const directory = mkdtempSync(join(tmpdir(), "volt-1452-"));
	const merged = createEmptyMcpMergedConfig();
	mergeMcpConfigFile(
		merged,
		{ servers: { fake: { command: "unused-fake-server", lifecycle: "keep-alive" } } },
		sourceForMcpConfigPath(join(directory, "mcp.json"), {
			scope: "user",
			label: "test",
			precedence: 1,
			shared: false,
		}),
	);
	const manager = new McpManager({
		config: finalizeMcpConfig(merged),
		clientFactory: { connect: async () => ({ ...connection, ...overrides }) },
		metadataCache: new McpMetadataCache({ agentDir: directory }),
		outputStore: new McpOutputStore({ agentDir: directory, maxOutputBytes: 8192 }),
	});
	fixtures.push({ manager, directory });
	return manager;
}

const profile = remoteProfile({
	grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
	redaction: { workspacePath: root, remoteWorkspacePath: "/workspace" },
});

/** A paired device's queries of a server's catalogs, or of `log`: each answer as the host makes it, and as the device receives it. */
function createDevice(log?: SessionManager) {
	const manager = createManager();
	const context: IntentContext = {
		...(log === undefined
			? { target: { session: { getMcpManager: () => manager } } as unknown as IntentTarget }
			: { closedLog: log, subscriber: profile }),
		services: {},
		profile: profile.intents,
	};
	const redactor = profile.redactor();
	return async <N extends QueryName>(name: N, params: QueryParams<N>) => {
		const host = await queryRegistry.run(context, name, params);
		const frame = redactor.redact({ type: "result", queryId: "q1", data: host }, name);
		if (frame?.type !== "result") throw new Error(`Expected a result frame, not ${frame?.type}`);
		return { host, device: frame.data as QueryResult<N> };
	};
}

/** The full text of the entry `entryId` as a paired device reads it. */
async function contentOf(log: SessionManager, entryId: string): Promise<string> {
	const { content } = (await createDevice(log)("content", { entryId })).device;
	if (content.type !== "text") throw new Error("Expected text");
	return content.text;
}

/** What a conversation commits for an `mcp` call, and how a paired device receives it. */
async function commitCall(args: Record<string, string>, overrides?: Partial<McpClientConnection>) {
	const manager = createManager(overrides);
	await manager.connectServer("fake");
	const harness = await createHarness({
		tools: [createMcpTool({ manager })],
		settings: { compaction: { enabled: false } },
	});
	harnesses.push(harness);
	harness.setResponses([
		fauxAssistantMessage([fauxToolCall("mcp", args)], { stopReason: "toolUse" }),
		fauxAssistantMessage("done"),
	]);
	await harness.session.prompt("What does the server offer?");

	const log = harness.session.sessionManager;
	const entry = log
		.committedEntriesAfter(0)
		.find((candidate) => candidate.type === "message" && candidate.message.role === "toolResult");
	if (entry?.type !== "message" || entry.message.role !== "toolResult") throw new Error("Expected a tool result");
	const result = entry.message;
	const block = result.content[0];
	if (block?.type !== "text") throw new Error("Expected text");
	return {
		stored: block.text,
		content: () => contentOf(log, entry.id),
		committedCard(): UiNode[] | undefined {
			const projected = projectEntry(entry, sessionProjectionSource(log), profile.projection);
			if (projected === undefined) throw new Error("Expected a projected entry");
			const frame = profile.redactor().redact({ type: "entry", subscriptionId: "s1", entry: projected });
			return frame?.type === "entry" && frame.entry.type === "message"
				? frame.entry.view?.presentation?.body
				: undefined;
		},
		liveCard(): UiNode[] | undefined {
			const { toolCallId, toolName } = result;
			const presentation = mcpCard(args, result);
			const frame = profile.redactor().redact({
				type: "live",
				subscriptionId: "s1",
				basedOn: 1,
				seq: 1,
				reset: true,
				items: [{ type: "tool", op: "start", toolCallId, toolName, presentation }],
			});
			const item = frame?.type === "live" ? frame.items[0] : undefined;
			return item?.type === "tool" ? item.presentation?.body : undefined;
		},
	};
}

function descriptions(entries: ReadonlyArray<{ name?: string; description?: string }>): Record<string, unknown> {
	return Object.fromEntries(entries.map(({ name, description }) => [name ?? "unnamed", description]));
}

function expected(entries: readonly Entry[], side: "host" | "device"): Record<string, unknown> {
	return Object.fromEntries(entries.map((entry) => [entry.name, entry[side]]));
}

describe("#1452 MCP descriptions cut inside a host path", () => {
	it("sends a paired device no part of the root in mcp.tools", async () => {
		const { host, device } = await createDevice()("mcp.tools", { server: "fake" });
		expect(descriptions(host.tools)).toEqual(expected(tools, "host"));
		expect(descriptions(device.tools)).toEqual(expected(tools, "device"));
	});

	it("sends a paired device no part of the root in mcp.tool", async () => {
		const query = createDevice();
		for (const entry of tools) {
			const { host, device } = await query("mcp.tool", { server: "fake", tool: entry.name });
			expect(host.tool.description).toBe(entry.host);
			expect(device.tool.description).toBe(entry.device);
		}
	});

	it("sends a paired device no part of the root in mcp.resources", async () => {
		const { host, device } = await createDevice()("mcp.resources", { server: "fake" });
		expect(descriptions(host.resources)).toEqual(expected(listed, "host"));
		expect(descriptions(device.resources)).toEqual(expected(listed, "device"));
	});

	it("sends a paired device no part of the root in mcp.prompts", async () => {
		const { host, device } = await createDevice()("mcp.prompts", { server: "fake" });
		expect(descriptions(host.prompts)).toEqual(expected(listed, "host"));
		expect(descriptions(device.prompts)).toEqual(expected(listed, "device"));
	});

	describe.each<{ args: Record<string, string>; read: (text: string) => Record<string, unknown> }>([
		{
			args: { action: "search", query: "keeps surrogate short" },
			read: (text) =>
				descriptions(
					(JSON.parse(text) as { matches: Array<{ tool: string; summary: string }> }).matches.map(
						({ tool, summary }) => ({ name: tool, description: summary }),
					),
				),
		},
		{
			args: { action: "list_tools", server: "fake" },
			read: (text) =>
				descriptions((JSON.parse(text) as { tools: Array<{ name: string; description: string }> }).tools),
		},
	])("a committed $args.action result", ({ args, read }) => {
		const catalog: Partial<McpClientConnection> = {
			listTools: async () => ({
				tools: gatewayTools.map(({ name, description }) => ({
					name,
					description,
					inputSchema: { type: "object" },
				})),
			}),
		};

		it("sends a paired device no part of the root in its card", async () => {
			const call = await commitCall(args, catalog);
			expect(read(call.stored)).toEqual(expected(gatewayTools, "host"));
			const shown = codeOf(call.committedCard(), "fields") ?? "";
			expect(read(shown)).toEqual(expected(gatewayTools, "device"));
		});

		it("sends a paired device no part of the root in its full text", async () => {
			const call = await commitCall(args, catalog);
			expect(read(call.stored)).toEqual(expected(gatewayTools, "host"));
			expect(read(await call.content())).toEqual(expected(gatewayTools, "device"));
		});

		it("sends a paired device no part of the root in its live card", async () => {
			const call = await commitCall(args, catalog);
			expect(read(call.stored)).toEqual(expected(gatewayTools, "host"));
			const shown = codeOf(call.liveCard(), "fields") ?? "";
			expect(read(shown)).toEqual(expected(gatewayTools, "device"));
		});
	});

	it("sends a paired device no part of the root in a result over the output limit, JSON inside JSON", async () => {
		const call = await commitCall(
			{ action: "list_resources", server: "fake" },
			{
				listResources: async () => ({
					resources: [
						...listed.map(({ name, description }) => ({ uri: `fake:${name}`, name, description })),
						// The byte limit cuts the text here, without a mark.
						{ uri: `fake:${"f".repeat(9_000)}`, name: "filler" },
					],
				}),
			},
		);
		const stored = JSON.parse(call.stored) as { content: string; truncation?: { truncated: boolean } };
		expect(stored.truncation?.truncated).toBe(true);
		for (const { host } of listed) expect(stored.content).toContain(`"description":${JSON.stringify(host)}`);
		const received = {
			card: codeOf(call.committedCard(), "output") ?? "",
			content: (JSON.parse(await call.content()) as { content: string }).content,
		};
		for (const [where, text] of Object.entries(received)) {
			for (const { device } of listed) expect(text, where).toContain(`"description":${JSON.stringify(device)}`);
			expect(text, where).not.toContain("Users");
		}
	});

	it("drops what may start a root before a mark from an mcp result only", async () => {
		const log = SessionManager.inMemory(root);
		// What every spelling of the root starts with here: a slash, or on Windows the drive letter.
		const text = `see src${root[0]}…`;
		const read = async (toolName: string): Promise<string> =>
			contentOf(
				log,
				await log.logWriter.appendMessage({
					role: "toolResult",
					toolCallId: `${toolName}-call`,
					toolName,
					content: [{ type: "text", text }],
					isError: false,
					timestamp: 1,
				}),
			);
		expect(await read("read")).toBe(text);
		expect(await read("mcp")).toBe("see src…");
	});

	// The last two end in the drive letter their Windows form may start with.
	it.each(
		["/workspaces/workspace", "/home/bob/home", "/app/app", "/code/music", "/code/build"].map((path) =>
			resolve(path),
		),
	)("shows no part of %s, wherever a description is cut in it or just after it", (workspacePath) => {
		const sanitizer = createIrohRemoteProjectionSanitizer({ workspacePath, remoteWorkspacePath: "/workspace" });
		const path = [workspacePath, "bob", "notes.md"].join(sep);
		for (let kept = 1; kept <= path.length; kept++) {
			const after = path.slice(workspacePath.length, kept).replaceAll(sep, "/");
			const cut = { description: `Reads ${path.slice(0, kept)}…`, next: "field" };
			const json = JSON.stringify(cut);
			const parsed = JSON.parse(sanitizer.sanitizeCutText(json)) as typeof cut;
			const outer = JSON.parse(sanitizer.sanitizeCutText(JSON.stringify({ content: json, next: "field" }))) as {
				content: string;
			};
			const received = {
				"on its own": sanitizer.sanitizeValue(cut) as typeof cut,
				"in JSON": parsed,
				"in JSON inside JSON": JSON.parse(outer.content) as typeof cut,
			};
			// A whole root is replaced whole; the end of what follows it may be dropped as the start of another.
			const allowed =
				kept < workspacePath.length
					? ["Reads …"]
					: Array.from({ length: after.length + 1 }, (_, shown) => `Reads /workspace${after.slice(0, shown)}…`);
			for (const [where, { description, next }] of Object.entries(received)) {
				expect(allowed, `${path.slice(0, kept)} ${where}`).toContain(description);
				expect(next).toBe("field");
			}
		}
	});

	it("marks the gateway's shorter tool descriptions the same way", async () => {
		const result = (await createManager().handleGatewayInput(
			{ action: "list_tools", server: "fake" },
			{ surface: "local", caller: "model" },
		)) as { tools: Array<{ name: string; description: string }> };
		expect(descriptions(result.tools)).toEqual(
			Object.fromEntries(
				tools.map(({ name, description }) => [
					name,
					name === "short" ? description : `${"x".repeat(GATEWAY_LIMIT - 1)}…`,
				]),
			),
		);
	});
});
