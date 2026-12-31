import type { UiNodeStyledText, UiNodeToken } from "@hansjm10/volt-protocol";
import { oneLine, type StyledSpans } from "../tools/present-utils.ts";
import { stripTerminalControls } from "./ansi-tokens.ts";

export const SEVERITY_TOKENS: Readonly<Record<string, UiNodeToken>> = {
	error: "error",
	warning: "warning",
	info: "info",
	hint: "muted",
};

/** The same location and severity format appears in explicit queries and automatic checks. */
export function diagnosticLine(text: string) {
	const match = /^(.*?)\((\d+),(\d+)\): (error|warning|info|hint): (.*)$/.exec(text);
	if (!match) return undefined;
	const [, path, line, column, severity, message] = match as unknown as [
		string,
		string,
		string,
		string,
		string,
		string,
	];
	return { path, line, column, severity, message };
}

/** The call already names its file. Late reports and findings in other files need their own location. */
function fileLabel(path: string, inlinePath?: string): string {
	const normalized = path.replaceAll("\\", "/");
	return normalized === inlinePath?.replaceAll("\\", "/") ? "" : oneLine(normalized.split("/").at(-1) ?? path);
}

/**
 * A preview of an automatic report, not the server's total (which includes
 * suppressed findings). Prefer a finding over a recovery, even across files.
 * A bare count can sit in the call's header. Unrecognized output, including
 * server failures, stays with the caller.
 */
export function diagnosticSummary(report: string, inlinePath?: string): UiNodeStyledText | undefined {
	const text = stripTerminalControls(report).trim();
	const findings = text
		.split(/\r?\n/)
		.map(diagnosticLine)
		.filter((item) => item !== undefined);
	const first = findings.find((item) => item.severity === "error") ?? findings[0];
	if (first) {
		const { path, line, column, severity, message } = first;
		const file = fileLabel(path, inlinePath);
		const spans: StyledSpans = [{ text: severity, token: SEVERITY_TOKENS[severity] }];
		if (findings.length > 1) spans.push({ text: ` +${findings.length - 1} more`, token: "muted" });
		if (/^(?:New )?[Bb]est-effort diagnostics \(/m.test(text))
			spans.push({ text: " · unverified", token: "warning" });
		if (/^\.\.\. and \d+ more entr(?:y|ies) omitted/m.test(text))
			spans.push({ text: " · truncated", token: "warning" });
		spans.push(
			{ text: ` · ${file ? `${file}:` : ""}${line}:${column}`, token: "accent" },
			{ text: ` · ${oneLine(message)}` },
		);
		return spans;
	}

	// Only abbreviate a stand-alone notice: never let it hide a warning or an omitted finding.
	const cleared =
		/^(.+): (\d+) (?:diagnostics? present before this edit|previously reported diagnostics?) no longer reported \(fresh snapshot; not a build check\)\.$/.exec(
			text,
		);
	const notice =
		cleared ??
		/^(.+): (\d+) pre-existing diagnostics? not shown \(present before this edit; use lsp diagnostics for the full list\)\.$/.exec(
			text,
		);
	if (!notice) return undefined;
	const file = fileLabel(notice[1]!, inlinePath);
	const status = `${notice[2]} ${cleared ? "cleared" : "pre-existing"}`;
	return file
		? [
				{ text: status, token: "muted" },
				{ text: ` · ${file}`, token: "accent" },
			]
		: status;
}
