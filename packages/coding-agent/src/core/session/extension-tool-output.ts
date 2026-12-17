import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ToolResultMessage } from "@hansjm10/volt-ai";
import { writePrivateNewFile } from "../../utils/private-files.ts";
import { extractVisibleTextContent } from "../messages.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, truncateTail } from "../tools/truncate.ts";

const MAX_NOTICE_BYTES = 4 * 1024;
// Match read continuations, bash log pointers and the documented extension
// notice, not arbitrary bracketed output such as a final JSON array.
const OUTPUT_NOTICE =
	/\n\n\[(?:Showing (?:lines|last) |\d+ more lines in file\.|Output truncated\b)[^\n]*\](?:\n\nCommand [^\n]+)?\n?$/;

/**
 * A registered tool can return an entire log. The latest call and its results
 * have to survive compaction together, so bound the text before it commits.
 * Keep both ends (often the diagnostics and the outcome) under one budget,
 * without moving images or changing the tool's details.
 */
export async function boundExtensionToolOutput(
	message: ToolResultMessage,
	outputDirectory: string | undefined,
): Promise<ToolResultMessage> {
	const text = extractVisibleTextContent(message.content);
	// Tools append the notice (and possibly a failure status) after limiting
	// the page. Check the page itself since hooks can leave stale details.
	const notice = OUTPUT_NOTICE.exec(text);
	const page = notice && Buffer.byteLength(notice[0]) <= MAX_NOTICE_BYTES ? text.slice(0, notice.index) : text;
	if (!truncateHead(page).truncated) return message;

	let marker = "\n[Output truncated. Full output unavailable.]\n";
	if (outputDirectory) {
		const path = join(outputDirectory, `volt-extension-${randomUUID()}.log`);
		try {
			await writePrivateNewFile(path, text);
			marker = `\n[Output truncated. Full output: ${path}]\n`;
		} catch {
			// A full or unavailable scratch volume must not fail a successful call.
		}
	}

	// Reserve the marker, a possible block separator, and the final newline
	// that truncateTail leaves out of its count.
	const budget = {
		maxBytes: Math.floor((DEFAULT_MAX_BYTES - Buffer.byteLength(marker) - 2) / 2),
		maxLines: Math.floor((DEFAULT_MAX_LINES - 2) / 2),
	};
	const head = truncateHead(text, budget);
	let headEnd = head.content.length;
	if (head.firstLineExceedsLimit) {
		// As in MCP, keep a UTF-8 prefix even for single-line JSON.
		const prefix = Buffer.alloc(budget.maxBytes);
		headEnd = prefix.toString("utf8", 0, prefix.write(text)).length;
	}
	const tail = truncateTail(text, budget);
	const tailStart = text.length - tail.content.length - (text.endsWith("\n") ? 1 : 0);

	// Map the gap in the joined text back to the original blocks. Only the
	// block containing the first omitted character gets the retrieval marker.
	const content: ToolResultMessage["content"] = [];
	let offset = 0;
	for (const block of message.content) {
		if (block.type === "image") {
			content.push(block);
			continue;
		}
		const end = offset + block.text.length;
		let visible = block.text.slice(0, Math.max(0, headEnd - offset));
		if (offset <= headEnd && headEnd <= end) visible += marker;
		if (end > tailStart) visible += block.text.slice(Math.max(0, tailStart - offset));
		if (visible) content.push({ type: "text", text: visible });
		offset = end + 1; // extractVisibleTextContent joins text blocks with a newline.
	}
	return { ...message, content };
}
