import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, vi } from "vitest";
import {
	createEmptyMcpMergedConfig,
	finalizeMcpConfig,
	mergeMcpConfigFile,
	sourceForMcpConfigPath,
} from "../../src/core/mcp/config.ts";
import { McpConfigWriter } from "../../src/core/mcp/config-writer.ts";
import { McpManager } from "../../src/core/mcp/manager.ts";
import { McpMetadataCache } from "../../src/core/mcp/metadata-cache.ts";
import { McpOutputStore } from "../../src/core/mcp/output-store.ts";
import type { McpClientConnection, McpClientFactory } from "../../src/core/mcp/types.ts";

/**
 * A fake MCP server whose tool calls, resource reads, and prompt reads wait until the test releases them. A request
 * is named by its label: a tool call's `label` argument, a resource's URI, or a prompt's name. Its one tool, `wait`,
 * returns `<label> done`.
 *
 * Call `releaseAll()` in cleanup: a held request keeps its slot of the server limit, which the process shares.
 */
export class HeldMcpServer {
	/** The labels of the requests that reached the server, in order of arrival. */
	readonly arrivals: string[] = [];
	readonly connections: string[] = [];
	readonly listings: string[] = [];
	readOnlyHint: boolean | undefined;
	/** When set, hold just the next tools listing under this label, like a tool call. */
	holdNextListing: string | undefined;
	/** The most requests the server ran at once. */
	peak = 0;
	private running = 0;
	private open = false;
	private readonly held = new Map<string, () => void>();

	/** Connects any number of managers to this server. */
	readonly clientFactory: McpClientFactory = {
		connect: async ({ id }) => {
			this.connections.push(id);
			return {
				getServerVersion: () => ({ name: "held", version: "1.0.0" }),
				listTools: async ({ signal }) => {
					this.listings.push(`${id}.tools`);
					const label = this.holdNextListing;
					if (label !== undefined) {
						this.holdNextListing = undefined;
						await this.hold(label, signal);
					}
					return {
						tools: [
							{
								name: "wait",
								inputSchema: { type: "object", properties: { label: { type: "string" } } },
								...(this.readOnlyHint === undefined
									? {}
									: { annotations: { readOnlyHint: this.readOnlyHint } }),
							},
						],
					};
				},
				listResources: async () => {
					this.listings.push(`${id}.resources`);
					return { resources: [] };
				},
				readResource: async ({ uri }, { signal }) => ({
					contents: [{ uri, text: await this.hold(uri, signal) }],
				}),
				listPrompts: async () => {
					this.listings.push(`${id}.prompts`);
					return { prompts: [] };
				},
				getPrompt: async ({ name }, { signal }) => ({
					messages: [{ role: "user", content: { type: "text", text: await this.hold(name, signal) } }],
				}),
				callTool: async (params, { signal }) => ({
					content: [{ type: "text", text: await this.hold(String(params.arguments?.label), signal) }],
				}),
				close: async () => undefined,
			} as McpClientConnection;
		},
	};

	/** A manager that keeps its files in `dir`, connected to this server as `fake`, whose `wait` is also a direct tool. */
	async connectManager(dir: string, serverConfig: { maxConcurrentCalls?: number } = {}): Promise<McpManager> {
		const merged = createEmptyMcpMergedConfig();
		mergeMcpConfigFile(
			merged,
			{ servers: { fake: { command: "fake-mcp", directTools: ["wait"], ...serverConfig } } },
			sourceForMcpConfigPath(join(dir, "mcp.json"), {
				scope: "user",
				label: "test",
				precedence: 1,
				shared: false,
			}),
		);
		const manager = new McpManager({
			config: finalizeMcpConfig(merged),
			clientFactory: this.clientFactory,
			metadataCache: new McpMetadataCache({ agentDir: dir }),
			outputStore: new McpOutputStore({ agentDir: dir, maxOutputBytes: 4096, maxOutputLines: 100 }),
			configWriter: new McpConfigWriter({ cwd: dir, agentDir: dir, projectTrusted: true }),
		});
		// The session offers the direct tools the server's metadata names when it is created.
		await manager.connectServer("fake");
		return manager;
	}

	/** Waits until exactly these requests have arrived, and gives any other that is not held back the time to. */
	async expectArrivals(labels: readonly string[]): Promise<void> {
		await vi.waitFor(() => expect(this.arrivals).toEqual(labels));
		await nextTurn();
		expect(this.arrivals).toEqual(labels);
	}

	/** Completes a held request. */
	release(label: string): void {
		const complete = this.held.get(label);
		if (!complete) throw new Error(`The server holds no request ${label}`);
		complete();
	}

	/** Completes every held request, and later ones as they arrive. */
	releaseAll(): void {
		this.open = true;
		for (const complete of this.held.values()) complete();
	}

	private async hold(label: string, signal: AbortSignal | undefined): Promise<string> {
		this.arrivals.push(label);
		this.running++;
		this.peak = Math.max(this.peak, this.running);
		try {
			await new Promise<void>((resolve, reject) => {
				if (this.open) resolve();
				if (signal?.aborted) reject(signal.reason);
				this.held.set(label, resolve);
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			});
			return `${label} done`;
		} finally {
			this.running--;
			this.held.delete(label);
		}
	}
}
