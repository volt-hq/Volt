/**
 * How a `worktree` call presents: where the conversation works now, its
 * branch, and what happened to the worktrees it left.
 */

import type { ToolPresentation, UiNode, UiNodeStyledText } from "@hansjm10/volt-protocol";
import type { ToolPresenter } from "../ui/presentation.ts";
import { activityOf, errorNode, isFailed, isRecord, stringArg, textNode, titleOf } from "./present-utils.ts";

/** The call's target as its title shows it. */
function target(args: Record<string, unknown>): string | undefined {
	if (args.action === "exit") return "exit";
	if (args.action !== "enter") return undefined;
	const path = stringArg(args, "path");
	if (path !== undefined) return `enter ${path}`;
	const name = stringArg(args, "name", "branch");
	return name === undefined ? "enter (new worktree)" : `enter ${name} (new worktree)`;
}

function where(path: string, branch: unknown): UiNodeStyledText {
	return [
		{ text: "Working in " },
		{ text: path, token: "accent" },
		...(typeof branch === "string" && branch.length > 0 ? [{ text: ` · ${branch}`, token: "muted" as const }] : []),
	];
}

export const presentWorktree: ToolPresenter = (input) => {
	const title = titleOf("worktree", target(input.args));
	if (input.state !== "done") {
		const action = input.args.action === "exit" ? "Leaving the worktree" : "Moving into the worktree";
		const activity = activityOf(input, "Generating arguments", action);
		return { title, ...(activity === undefined ? {} : { activity }) };
	}
	if (isFailed(input)) return { title, summary: errorNode(input) };
	const details = isRecord(input.result?.details) ? input.result.details : undefined;
	if (details === undefined || typeof details.path !== "string") return { title };
	const summary: UiNode[] = [textNode("where", where(details.path, details.branch))];
	if (details.action === "enter") {
		if (details.unchanged === true) summary.push(textNode("unchanged", "Already working there", "muted"));
		else if (details.created === true) summary.push(textNode("created", "Created a managed worktree", "muted"));
	} else if (details.action === "exit" && typeof details.worktreeRoot === "string") {
		summary.push(
			details.removed === true
				? textNode("removed", `Removed ${details.worktreeRoot}`, "success")
				: textNode(
						"kept",
						`Kept ${details.worktreeRoot}${typeof details.kept === "string" ? `: ${details.kept}` : ""}`,
						"muted",
					),
		);
	}
	if (details.action === "exit" && Array.isArray(details.others)) {
		for (const [index, other] of details.others.entries()) {
			if (!isRecord(other) || typeof other.worktreeRoot !== "string") continue;
			summary.push(
				other.removed === true
					? textNode(`removed-${index}`, `Removed ${other.worktreeRoot}`, "success")
					: textNode(
							`kept-${index}`,
							`Kept ${other.worktreeRoot}${typeof other.kept === "string" ? `: ${other.kept}` : ""}`,
							"muted",
						),
			);
		}
	}
	const presentation: ToolPresentation = { title, summary };
	return presentation;
};
