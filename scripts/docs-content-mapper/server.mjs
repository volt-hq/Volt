import { contexts } from "./contexts.mjs";

// TypeScript 7.1 content mapper protocol: typescript/schemas/contentmapper.schema.json.
// Map synthetic wrappers to the fences (or file boundaries) and the body verbatim.
function mappedModule(body, { prefix = "", suffix = "", opening = 0, start = 0 }, closingLength = 0) {
	const mappings = [];
	if (prefix) mappings.push([0, prefix.length, opening, start - opening, 1]);
	mappings.push([prefix.length, body.length, start, body.length, 0]);
	if (suffix) mappings.push([prefix.length + body.length, suffix.length, start + body.length, closingLength, 1]);
	return { extension: ".ts", text: prefix + body + suffix, mappings };
}

// Each script or opted-in fence is an independent ES module. Never load or run its code.
function transform(fileName, content) {
	if (fileName.endsWith(".voltcode")) return mappedModule(content, contexts.get("run_code"));

	const modules = [];
	let fence;
	// Track unmarked fences too: a Markdown example can itself contain a checked fence.
	for (const match of content.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)(?:\r?\n|$)/gm)) {
		const [, marker, info] = match;
		if (!fence) {
			if (marker[0] === "`" && info.includes("`")) continue;
			const check = /^(?:ts|typescript)\s+check(?:\s+(.+))?$/.exec(info.trim());
			const context = check?.[1] ? contexts.get(check[1]) : {};
			if (!context) return failure(`Unknown example context: ${check[1]}`, match.index);
			fence = { marker, checked: Boolean(check), ...context, opening: match.index, start: match.index + match[0].length };
			continue;
		}
		if (!marker.startsWith(fence.marker) || info.trim()) continue;
		if (fence.checked) {
			modules.push(mappedModule(content.slice(fence.start, match.index), fence, match[0].length));
		}
		fence = undefined;
	}
	if (fence?.checked) return failure("Unclosed checked TypeScript fence", fence.opening);
	if (!modules.length) return failure("No checked TypeScript examples", 0);
	const [primary, ...supplemental] = modules;
	return { ...primary, supplemental };
}

function failure(messageText, start) {
	return { extension: ".ts", text: "", diagnostics: [{ code: 1, messageText, start, length: 0 }] };
}

function handle(method, params) {
	switch (method) {
		case "initialize":
			return { positionEncoding: "utf-16", diagnosticSource: "volt-docs" };
		case "openProject":
			return {};
		case "transform":
			return transform(params.fileName, params.content);
		case "closeProject":
			return null;
		default:
			throw new Error(`Unknown mapper request: ${method}`);
	}
}

// JSON-RPC framing counts bytes, not the UTF-16 offsets used in the span maps.
let buffer = Buffer.alloc(0);
for await (const chunk of process.stdin) {
	buffer = Buffer.concat([buffer, chunk]);
	while (true) {
		const headerEnd = buffer.indexOf("\r\n\r\n");
		if (headerEnd === -1) break;
		const length = /^Content-Length:\s*(\d+)\s*$/im.exec(buffer.toString("ascii", 0, headerEnd));
		if (!length) throw new Error("Missing Content-Length");
		const start = headerEnd + 4;
		const end = start + Number(length[1]);
		if (buffer.length < end) break;
		const { id, method, params } = JSON.parse(buffer.toString("utf8", start, end));
		buffer = buffer.subarray(end);
		const body = JSON.stringify({ jsonrpc: "2.0", id, result: handle(method, params) });
		process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
	}
}
