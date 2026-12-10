import type { ClientWorkItem } from "@hansjm10/volt-protocol";
import type { ProgramStatus } from "@hansjm10/volt-tui";
import { describe, expect, it } from "vitest";
import { reviewWorkInput, reviewWorkKind } from "../src/core/review-work.ts";
import type { SessionManager } from "../src/core/session-manager.ts";
import {
	TERMINAL_TITLE_PART_MAX_CHARS,
	type TerminalTitleInput,
	terminalTitle,
} from "../src/modes/interactive/terminal-title.ts";

type Work = Pick<ClientWorkItem, "kind" | "title" | "state" | "startedOrdinal">;

const idle: ProgramStatus = { state: "idle" };
const working: ProgramStatus = { state: "working" };

/** The title the `review` kind gives a review of `target`. */
function reviewTitle(target: string): string {
	const kind = reviewWorkKind((): SessionManager => {
		throw new Error("A title reads no session");
	});
	return kind.title(reviewWorkInput("review.test", target));
}

function review(target: string, startedOrdinal = 1, state: Work["state"] = "running"): Work {
	return { kind: "review", title: reviewTitle(target), state, startedOrdinal };
}

function title(input: Partial<TerminalTitleInput>): string {
	return terminalTitle({
		status: idle,
		compacting: false,
		work: [],
		name: undefined,
		directory: "my-repo",
		...input,
	});
}

describe("terminalTitle", () => {
	it.each<[string, Partial<TerminalTitleInput>, string]>([
		["idle", {}, "○ my-repo"],
		["idle, named", { name: "Fix auth flow" }, "○ Fix auth flow · my-repo"],
		["done shows as idle", { status: { state: "done" }, name: "Fix auth flow" }, "○ Fix auth flow · my-repo"],
		["before any status", { status: undefined }, "○ my-repo"],
		["a run works", { status: working }, "● my-repo"],
		["a named run works", { status: working, name: "Fix auth flow" }, "● Fix auth flow · my-repo"],
		["a review runs", { status: working, work: [review("PR #482")] }, "● Reviewing PR #482 · my-repo"],
		[
			"a review runs in a named conversation",
			{ status: working, name: "Fix auth flow", work: [review("uncommitted changes")] },
			"● Reviewing uncommitted changes · my-repo",
		],
		[
			"a branch review runs",
			{ status: working, work: [review("branch changes vs origin/main")] },
			"● Reviewing branch changes vs origin/main · my-repo",
		],
		["it compacts", { status: working, compacting: true, name: "Fix auth flow" }, "● Compacting · my-repo"],
		[
			"compaction over a review",
			{ status: working, compacting: true, work: [review("PR #482")] },
			"● Compacting · my-repo",
		],
		[
			"an approval waits",
			{ status: { state: "blocked", kind: "permission" }, name: "Fix auth flow" },
			"? Needs approval · my-repo",
		],
		["a sign-in waits", { status: { state: "blocked", kind: "auth" } }, "? Needs sign-in · my-repo"],
		["a question waits", { status: { state: "blocked", kind: "question" } }, "? Needs input · my-repo"],
		["the last run failed", { status: { state: "error" } }, "✗ my-repo"],
		["the last named run failed", { status: { state: "error" }, name: "Fix auth flow" }, "✗ Fix auth flow · my-repo"],
	])("%s", (_name, input, expected) => {
		expect(title(input)).toBe(expected);
	});

	it("names a reviewed commit by git's short id", () => {
		const commit = "3f2a9c1e4b5d6f708192a3b4c5d6e7f8091a2b3c";
		expect(title({ status: working, work: [review(`commit ${commit}`)] })).toBe(
			"● Reviewing commit 3f2a9c1 · my-repo",
		);
	});

	it("names the newest running review, not one that is cancelling", () => {
		const work = [review("PR #1", 3), review("PR #2", 7), review("PR #3", 9, "cancelling")];
		expect(title({ status: working, work })).toBe("● Reviewing PR #2 · my-repo");
	});

	it("names no review while the conversation does not work", () => {
		expect(title({ status: idle, name: "Fix auth flow", work: [review("PR #482")] })).toBe(
			"○ Fix auth flow · my-repo",
		);
	});

	it("shows other running work by the conversation's name", () => {
		const job: Work = { kind: "job", title: "npm test", state: "running", startedOrdinal: 1 };
		expect(title({ status: working, name: "Fix auth flow", work: [job] })).toBe("● Fix auth flow · my-repo");
	});

	it("keeps terminal controls and line breaks out of the title", () => {
		const shown = title({ name: "Fix\x07\x1b]0;owned\x07 auth\n\tflow\u202e", directory: "my\x1b[31m-repo\r" });
		expect(shown).toBe("○ Fix auth flow · my-repo");
	});

	it("cuts a long name and a long directory name", () => {
		const long = `${"word ".repeat(30)}end`;
		const [label, directory] = title({ name: long, directory: "d".repeat(100) })
			.slice("○ ".length)
			.split(" · ");
		expect([...(label ?? "")]).toHaveLength(TERMINAL_TITLE_PART_MAX_CHARS);
		expect(label?.endsWith("word…")).toBe(true);
		expect([...(directory ?? "")]).toHaveLength(TERMINAL_TITLE_PART_MAX_CHARS);
		expect(directory?.endsWith("…")).toBe(true);
	});

	it("drops a name that is only whitespace", () => {
		expect(title({ name: " \n " })).toBe("○ my-repo");
	});
});
