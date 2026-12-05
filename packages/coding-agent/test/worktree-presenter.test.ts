import { describe, expect, it } from "vitest";
import { plainText } from "../src/core/tools/present-utils.ts";
import { presentWorktree } from "../src/core/tools/worktree-presenter.ts";
import type { ToolPresentInput } from "../src/core/ui/presentation.ts";

function done(args: Record<string, unknown>, details: unknown, isError = false): ToolPresentInput {
	return {
		args,
		argsComplete: true,
		state: "done",
		cwd: "/repo",
		result: {
			content: [{ type: "text", text: isError ? "not a worktree" : "ok" }],
			details,
			isError,
			partial: false,
		},
	};
}

function summaryText(input: ToolPresentInput): string[] {
	return (presentWorktree(input).summary ?? []).map((node) =>
		node.type === "text" ? plainText(node.text) : node.type,
	);
}

describe("worktree presenter", () => {
	it("shows where an entered conversation works and on which branch", () => {
		const input = done(
			{ action: "enter", path: "../repo-feature" },
			{
				action: "enter",
				path: "/repo-feature",
				worktreeRoot: "/repo-feature",
				branch: "feature",
				created: false,
				managed: false,
			},
		);
		expect(plainText(presentWorktree(input).title)).toBe("worktree enter ../repo-feature");
		expect(summaryText(input)).toEqual(["Working in /repo-feature · feature"]);
	});

	it("says a new managed worktree was created", () => {
		const input = done(
			{ action: "enter", name: "fix-login" },
			{
				action: "enter",
				path: "/wt/fix-login",
				worktreeRoot: "/wt/fix-login",
				branch: "volt/fix-login",
				created: true,
				managed: true,
			},
		);
		expect(plainText(presentWorktree(input).title)).toBe("worktree enter fix-login (new worktree)");
		expect(summaryText(input)).toEqual(["Working in /wt/fix-login · volt/fix-login", "Created a managed worktree"]);
	});

	it("shows whether a worktree it left was removed or kept, and why", () => {
		expect(
			summaryText(done({ action: "exit" }, { action: "exit", path: "/repo", worktreeRoot: "/wt/a", removed: true })),
		).toEqual(["Working in /repo", "Removed /wt/a"]);
		expect(
			summaryText(
				done(
					{ action: "exit" },
					{ action: "exit", path: "/repo", worktreeRoot: "/wt/b", removed: false, kept: "it has changes" },
				),
			),
		).toEqual(["Working in /repo", "Kept /wt/b: it has changes"]);
	});

	it("also shows the worktrees it created and left earlier, removed or kept", () => {
		const others = [
			{ worktreeRoot: "/wt/first", removed: true },
			{ worktreeRoot: "/wt/second", removed: false, kept: "it has changes" },
		];
		expect(
			summaryText(
				done({ action: "exit" }, { action: "exit", path: "/repo", worktreeRoot: "/wt/a", removed: true, others }),
			),
		).toEqual(["Working in /repo", "Removed /wt/a", "Removed /wt/first", "Kept /wt/second: it has changes"]);
		// Also when it already worked at home.
		expect(summaryText(done({ action: "exit" }, { action: "exit", path: "/repo", removed: false, others }))).toEqual([
			"Working in /repo",
			"Removed /wt/first",
			"Kept /wt/second: it has changes",
		]);
	});

	it("shows a failed call's error", () => {
		expect(summaryText(done({ action: "enter", path: "/elsewhere" }, undefined, true))).toEqual(["not a worktree"]);
	});
});
