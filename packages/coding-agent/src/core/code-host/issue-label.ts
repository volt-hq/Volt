import type { CodeHostIssueLabel } from "./types.ts";

/** Keep only a label's display fields. An unusable color never hides the label. */
export function issueLabel(name: string, color: unknown): CodeHostIssueLabel {
	return typeof color === "string" && /^[0-9a-fA-F]{6}$/u.test(color) ? { name, color } : { name };
}
