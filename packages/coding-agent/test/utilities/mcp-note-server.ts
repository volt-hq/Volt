import { createServer } from "node:http";
import { fromJsonSchema, McpServer } from "@modelcontextprotocol/server";

const NOTE_ID = fromJsonSchema<{ id: string }>({
	type: "object",
	properties: { id: { type: "string" } },
	required: ["id"],
});

/** A small real MCP server: tools, a resource, and a prompt. */
export function createNoteServer(): McpServer {
	const server = new McpServer({ name: "notes", version: "1.2.3" });
	server.registerTool("read_note", { inputSchema: NOTE_ID, annotations: { readOnlyHint: true } }, async ({ id }) => ({
		content: [{ type: "text", text: `note ${id}` }],
	}));
	server.registerTool("list_environment", {}, async () => ({
		content: [{ type: "text", text: Object.keys(process.env).sort().join("\n") }],
	}));
	server.registerResource("first", "note://first", {}, async (uri) => ({
		contents: [{ uri: uri.href, text: "first note" }],
	}));
	server.registerPrompt("summarize", { argsSchema: NOTE_ID }, ({ id }) => ({
		messages: [{ role: "user", content: { type: "text", text: `Summarize note ${id}` } }],
	}));
	return server;
}

export interface HttpMcpServer {
	url: string;
	/** `<HTTP method> <JSON-RPC method>` of every request, in order. */
	requests: string[];
	close(): Promise<void>;
}

/** Serves `handler` over loopback HTTP. */
export async function serveMcpHttp(handler: (request: Request) => Promise<Response>): Promise<HttpMcpServer> {
	const requests: string[] = [];
	const server = createServer(async (incoming, outgoing) => {
		let body = "";
		for await (const chunk of incoming) body += String(chunk);
		const method = incoming.method ?? "GET";
		const message = body ? (JSON.parse(body) as { method?: string }) : undefined;
		requests.push(message?.method ? `${method} ${message.method}` : method);
		const closed = new AbortController();
		outgoing.on("close", () => closed.abort());
		const response = await handler(
			new Request(`http://${incoming.headers.host}${incoming.url}`, {
				method,
				headers: Object.entries(incoming.headers).map(([name, value]): [string, string] => [name, String(value)]),
				...(body ? { body } : {}),
				signal: closed.signal,
			}),
		);
		outgoing.writeHead(response.status, Object.fromEntries(response.headers)).flushHeaders();
		try {
			for await (const chunk of response.body ?? []) outgoing.write(chunk);
		} catch {
			// The client closed the stream.
		}
		outgoing.end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected a loopback TCP listener");
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		requests,
		close: async () => {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
