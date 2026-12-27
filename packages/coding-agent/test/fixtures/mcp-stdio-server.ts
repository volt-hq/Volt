/**
 * `node mcp-stdio-server.ts <kind> <log>`: the note server over stdio, as one of the kinds of server Volt meets.
 *
 * - `directory`: serves the tool described in the launch directory's `tool.json`
 * - `new`: protocol 2026-07-28 only
 * - `both`: 2026-07-28 and the `initialize` handshake of earlier versions
 * - `old`: the `initialize` handshake only, refusing other first requests
 * - `old-exits`: as `old`, but exits when the first request is not `initialize`
 * - `old-silent`: as `old`, but never answers a request it does not know
 *
 * `log` gets a line `start` when the process starts, and a line with the method of every message it receives.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { Server, type Tool } from "@modelcontextprotocol/server";
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import { createNoteServer } from "../utilities/mcp-note-server.ts";

const [kind, log] = process.argv.slice(2);
appendFileSync(log, "start\n");

const input = new PassThrough();
let messages = 0;
createInterface({ input: process.stdin })
	.on("line", (line) => {
		const { method } = JSON.parse(line) as { method?: string };
		appendFileSync(log, `${method}\n`);
		messages++;
		if (kind === "old-exits" && messages === 1 && method !== "initialize") process.exit(1);
		if (kind === "old-silent" && method === "server/discover") return;
		input.write(`${line}\n`);
	})
	.on("close", () => input.end());

const transport = new StdioServerTransport(input, process.stdout);
if (kind === "directory") {
	const tool = JSON.parse(readFileSync("tool.json", "utf8")) as Tool;
	serveStdio(
		() => {
			const server = new Server(
				{ name: "notes", version: "1" },
				{ capabilities: { tools: {}, resources: {}, prompts: {} } },
			);
			server.setRequestHandler("tools/list", () => ({ tools: [tool] }));
			server.setRequestHandler("tools/call", ({ params }) => {
				if (params.name !== tool.name) throw new Error(`Unknown tool: ${params.name}`);
				return { content: [{ type: "text", text: `${tool.name} ${JSON.stringify(params.arguments)}` }] };
			});
			server.setRequestHandler("resources/list", () => ({
				resources: [{ name: tool.name, uri: `notes:${tool.name}` }],
			}));
			server.setRequestHandler("prompts/list", () => ({ prompts: [{ name: tool.name }] }));
			return server;
		},
		{ transport },
	);
} else if (kind === "new" || kind === "both") {
	serveStdio(createNoteServer, { transport, legacy: kind === "new" ? "reject" : "serve" });
} else {
	await createNoteServer().connect(transport);
}
