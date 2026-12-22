import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { type QueryName, type QueryParams, type QueryResult, REMOTE_CAPABILITIES } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it } from "vitest";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../../../src/core/mcp/config.ts";
import { McpManager } from "../../../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../../../src/core/mcp/metadata-cache.ts";
import { McpOutputStore } from "../../../src/core/mcp/output-store.ts";
import type { McpClientConnection } from "../../../src/core/mcp/types.ts";
import type { IntentContext, IntentTarget } from "../../../src/core/protocol/intents/types.ts";
import { remoteProfile } from "../../../src/core/protocol/profiles.ts";
import { queryRegistry } from "../../../src/core/protocol/queries/index.ts";
import { createIrohRemoteProjectionSanitizer } from "../../../src/core/remote/iroh/sanitizer.ts";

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
afterEach(async () => {
	for (const { manager, directory } of fixtures.splice(0)) {
		await manager.dispose();
		rmSync(directory, { recursive: true, force: true });
	}
});

function createManager(): McpManager {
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
		clientFactory: { connect: async () => connection },
		metadataCache: new McpMetadataCache({ agentDir: directory }),
		outputStore: new McpOutputStore({ agentDir: directory, maxOutputBytes: 8192 }),
	});
	fixtures.push({ manager, directory });
	return manager;
}

/** A paired device's queries: each answer as the host makes it, and as the device receives it. */
function createDevice() {
	const manager = createManager();
	const profile = remoteProfile({
		grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
		redaction: { workspacePath: root, remoteWorkspacePath: "/workspace" },
	});
	const context: IntentContext = {
		target: { session: { getMcpManager: () => manager } } as unknown as IntentTarget,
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
			const { description } = sanitizer.sanitizeValue({ description: `Reads ${path.slice(0, kept)}…` }) as {
				description: string;
			};
			// A whole root is replaced whole; the end of what follows it may be dropped as the start of another.
			const allowed =
				kept < workspacePath.length
					? ["Reads …"]
					: Array.from({ length: after.length + 1 }, (_, shown) => `Reads /workspace${after.slice(0, shown)}…`);
			expect(allowed, path.slice(0, kept)).toContain(description);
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
