import type { ToolPresentation, UiNode } from "@hansjm10/volt-protocol";
import { count, plainText } from "../../../core/tools/present-utils.ts";
import { diagnosticSummary } from "../../../core/ui/diagnostic-summary.ts";
import type { CompactToolSummary } from "../ui-node/tool-card.ts";

/** Only fold recognized built-in nodes. Replacement tools can use the same name with their own presentation. */
export function compactToolSummary(
	name: string,
	presentation: ToolPresentation,
	isError: boolean | undefined,
): CompactToolSummary | undefined {
	const { title, summary, body } = presentation;
	if (presentation.hidden || presentation.actions?.length || presentation.activity) return;
	if (name === "bash") return compactBash(presentation, isError);
	if (typeof title === "string" || title[0]?.text !== name || !title[0].bold) return;
	if (isError) {
		if (!["read", "write", "edit", "grep", "find", "ls"].includes(name)) return;
		const nodes = summary ?? [];
		if (
			!nodes.every(
				(node) =>
					node.key === "error" ||
					(node.type === "text" && (node.key === "more" || node.token === "warning")) ||
					(name === "write" && (node.key === "code" || node.key === "lines")),
			)
		)
			return;
		const error = nodes.find((node) => node.key === "error");
		if (error && error.type !== "text" && error.type !== "terminal") return;
		const lines = error?.type === "terminal" ? error.lines : error ? plainText(error.text).split("\n") : [];
		return {
			metadata: [{ text: "failed", token: "error" }],
			preview: nodes.filter((node) => node.type === "text" && node.token === "warning"),
			diagnostic: { lines: lines.filter((line) => plainText(line).trim()).slice(0, 3), tail: false },
			folded: true,
		};
	}

	if (!summary?.length) return;
	const preview: UiNode[] = [];
	const metadata: string[] = [];
	let folded = false;
	for (const node of summary) {
		if (node.type === "text" && node.token === "warning") {
			const report =
				(name === "edit" || name === "write") && node.key === "diagnostics"
					? diagnosticSummary(plainText(node.text), title[1]?.text.trim())
					: undefined;
			if (report === undefined) {
				preview.push(node);
				continue;
			}
			if (typeof report === "string") metadata.push(`lsp ${report}`);
			else preview.push({ type: "text", key: node.key, text: report });
			folded = true;
		} else if (node.type === "text" && node.token === "muted" && typeof node.text === "string") {
			if (node.key === "more" && folded && body?.length) continue;
			if ((name === "read" || name === "write") && node.key === "lines") metadata.push(node.text);
			else if (name === "read" && node.key === "rest") metadata.push(node.text);
			else if ((name === "grep" || name === "find") && node.key === "count") metadata.push(node.text);
			else if (name === "ls" && node.key === "empty") metadata.push(node.text);
			else return;
		} else if ((name === "read" || name === "write") && node.type === "code" && node.key === "code") {
			metadata.push(count(node.code.split("\n").length, "line"));
			folded = true;
		} else if (name === "edit" && node.type === "diff" && node.key === "diff") {
			// The title already includes the counts for the entire diff, not just its preview.
			folded = true;
		} else if (name === "find" && node.type === "list" && node.key === "paths" && metadata.length) {
			folded = true;
		} else if (node.type === "terminal" && node.key === "output" && (name === "ls" || name === "grep")) {
			if (name === "ls") {
				const output = body?.find((part) => part.type === "terminal" && part.key === "output") ?? node;
				if (output.type !== "terminal") return;
				metadata.push(count(output.lines.length + (output.omittedLines ?? 0), "entry", "entries"));
			} else if (!metadata.length) return;
			folded = true;
		} else return;
	}
	return folded || metadata.length ? { metadata: metadata.join(" · "), preview, folded } : undefined;
}

/** A foreground command has a timed presentation. Neither launching work nor moving it to the background is success. */
function compactBash(presentation: ToolPresentation, isError: boolean | undefined): CompactToolSummary | undefined {
	const { title, summary = [], body } = presentation;
	if (isError === undefined || !presentation.showsDuration || typeof title === "string") return;
	const command = summary.find((node) => node.key === "command");
	if (command ? command.type !== "text" : title[0]?.text !== "$ ") return;
	if (
		!summary.every(
			(node) =>
				node === command ||
				(node.type === "terminal" && node.key === "tail") ||
				(node.type === "text" && (node.key === "lines" || node.key === "status")),
		)
	)
		return;
	const status = summary.find((node) => node.key === "status");
	const preview = body?.filter((node) => node.type === "text" && node.key === "warning") ?? [];
	if (!isError) {
		if (status) return;
		return { metadata: [{ text: "passed", token: "success" }], preview, folded: summary.length > 0 };
	}
	if (command) preview.unshift(command);
	const output = body?.find((node) => node.key === "output") ?? summary.find((node) => node.key === "tail");
	const lines = output?.type === "terminal" ? output.lines : [];
	const tail = [];
	for (let i = lines.length - 1; i >= 0 && tail.length < 3; i--) {
		const line = lines[i]!;
		if (plainText(line).trim()) tail.unshift(line);
	}
	return {
		metadata:
			status?.type === "text"
				? [{ text: plainText(status.text), token: status.token ?? "error" }]
				: [{ text: "failed", token: "error" }],
		preview,
		diagnostic: { lines: tail, tail: true },
		folded: lines.length > 0,
	};
}
