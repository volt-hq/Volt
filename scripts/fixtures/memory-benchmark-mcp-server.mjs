import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

serveStdio(() => {
	const server = new McpServer({ name: "volt-memory-benchmark", version: "1.0.0" });
	server.registerTool(
		"echo",
		{
			description: "Echo benchmark input",
			inputSchema: z.object({ text: z.string() }),
			annotations: { readOnlyHint: true },
		},
		async ({ text }) => ({ content: [{ type: "text", text: `echo:${text}` }] }),
	);
	return server;
});
