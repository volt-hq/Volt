/**
 * What the Review screen shows (`components/review-screen-views.ts`): its rail rows and the nodes of its
 * inspectors, built from reviews as a client holds them and drawn as the screen draws them.
 */

import { INTENT_SCHEMAS, type UiNode } from "@hansjm10/volt-protocol";
import { setKeybindings, visibleWidth } from "@hansjm10/volt-tui";
import { beforeEach, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { reviewProgressSteps, reviewUsageDetail } from "../src/core/review-presentation.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import { type DisplayRow, renderStaticRowsFrame } from "../src/modes/interactive/components/dialog-chrome.ts";
import type { ReviewEntry } from "../src/modes/interactive/components/review-screen-backend.ts";
import {
	coverageDetailNodes,
	findingCounts,
	findingCountsBadge,
	findingDetailNodes,
	findingKey,
	findingRailRows,
	isOpenReview,
	REVIEW_TARGETS,
	reviewBadge,
	reviewDetailNodes,
	reviewElapsedMs,
	reviewKey,
	reviewLabel,
	reviewRailRows,
	reviewSettingsNodes,
	reviewState,
	shortenPath,
	targetHeaderRows,
	targetKey,
	targetParameterRow,
	usageDetailNodes,
} from "../src/modes/interactive/components/review-screen-views.ts";
import { createUiNodeView } from "../src/modes/interactive/ui-node/registry.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import {
	NOW,
	reviewFiles,
	reviewFinding,
	reviewItem,
	reviewResult,
	reviewRun,
	reviewUsage,
	reviewView,
} from "./review-screen-fixtures.ts";

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

/** The nodes as the screen's inspector draws them, each line within `width`. */
function drawn(nodes: readonly UiNode[], width = 70): string[] {
	const view = createUiNodeView();
	view.update([...nodes]);
	const frame = view.render(width);
	for (const line of frame.lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	return frame.lines.map((line) => stripAnsi(line).trimEnd());
}

/** Rows as a rail of `width` columns draws them. */
function rail(rows: readonly DisplayRow[], width: number): string[] {
	const frame = renderStaticRowsFrame(rows, width);
	for (const line of frame.lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	return frame.lines.map((line) => stripAnsi(line));
}

const keyed = (rows: readonly DisplayRow[], key: string): DisplayRow => {
	const row = rows.find((candidate) => candidate.key === key);
	if (!row) throw new Error(`No row ${key} in ${JSON.stringify(rows.map((candidate) => candidate.key))}`);
	return row;
};

/** A review that started 2m 14s ago and is verifying. */
function running(id = "run-1"): ReviewEntry {
	const progress = { text: "Verifying 4 candidate findings", steps: reviewProgressSteps("verification") };
	const startedAt = NOW - 134_000;
	return {
		id,
		startedAt,
		work: reviewView(reviewItem(id, { progress }), {
			startedAt,
			live: {
				kind: "work",
				workId: id,
				progress,
				detail: reviewUsageDetail({
					revision: 1,
					updatedAt: NOW,
					finalized: false,
					summary: reviewUsage({ pendingRequests: 1 }),
					attempts: [],
				}),
			},
		}),
	};
}

/** A complete review whose work the conversation still lists beside its durable run. */
function finished(id = "run-1"): ReviewEntry {
	const run = reviewRun(id);
	return {
		id,
		run,
		startedAt: run.startedAt,
		work: reviewView(
			reviewItem(id, {
				outcome: "completed",
				progress: { steps: reviewProgressSteps("finished", { presented: true }) },
			}),
			{ startedAt: run.startedAt, finishedAt: run.endedAt },
		),
	};
}

function ended(id: string, outcome: "failed" | "cancelled" | "interrupted", error?: string): ReviewEntry {
	const startedAt = NOW - 90_000;
	return {
		id,
		startedAt,
		work: reviewView(
			reviewItem(id, {
				outcome,
				...(error === undefined ? {} : { error }),
				progress: { steps: reviewProgressSteps("discovery", { failed: outcome === "failed" }) },
			}),
			{ startedAt, finishedAt: NOW - 30_000 },
		),
	};
}

describe("review targets", () => {
	test("offer every target the host's review takes, each with the parameter the command line gives it", () => {
		const input = INTENT_SCHEMAS.review.input as unknown as {
			properties: { target: { enum: string[] } };
			"x-volt-command": { keyword: { positional: Record<string, string> } };
		};
		expect(new Set(REVIEW_TARGETS.map((choice) => choice.target))).toEqual(new Set(input.properties.target.enum));
		const positional = input["x-volt-command"].keyword.positional;
		for (const choice of REVIEW_TARGETS.filter(({ id }) => id !== "current_pr")) {
			expect([choice.id, choice.parameter?.field]).toEqual([choice.id, positional[choice.target]]);
		}
		// The branch's own pull request needs no number.
		expect(REVIEW_TARGETS.find(({ id }) => id === "current_pr")).toMatchObject({ target: "pr" });
		expect(REVIEW_TARGETS.find(({ id }) => id === "current_pr")?.parameter).toBeUndefined();
		expect(new Set(REVIEW_TARGETS.map(({ id }) => targetKey(id))).size).toBe(REVIEW_TARGETS.length);
	});

	test("only a commit review cannot start without its parameter", () => {
		expect(REVIEW_TARGETS.filter((choice) => choice.parameter?.required).map(({ id }) => id)).toEqual(["commit"]);
	});

	test("a parameter row shows the chosen value, and says what an unset one means", () => {
		const commit = REVIEW_TARGETS.find(({ id }) => id === "commit")!.parameter!;
		const base = REVIEW_TARGETS.find(({ id }) => id === "branch")!.parameter!;
		expect(targetParameterRow(base, "main")).toEqual({
			key: "parameter:base",
			text: "Base",
			badge: "main",
			badgeTone: "text",
		});
		expect(targetParameterRow(base, undefined)).toMatchObject({ badge: "auto-detected", badgeTone: "dim" });
		expect(targetParameterRow(commit, undefined)).toMatchObject({ badge: "choose a commit", badgeTone: "warning" });
	});

	test("a target's heading is its title and a wrapped explanation", () => {
		const rows = targetHeaderRows(REVIEW_TARGETS[0]!);
		expect(rows.map((row) => row.text)).toEqual([
			"Branch against base",
			"The commits on this branch that the base does not have. Uncommitted changes are left out.",
			"",
		]);
		expect(rows[1]).toMatchObject({ wrap: true, tone: "muted" });
	});
});

describe("a review's state", () => {
	test("is its work's while the work is open", () => {
		expect(reviewState(running())).toBe("running");
		expect(reviewState({ id: "a", work: reviewView(reviewItem("a", { state: "cancelling" })) })).toBe("cancelling");
		expect(reviewState({ id: "a", work: reviewView(reviewItem("a", { state: "awaiting_approval" })) })).toBe(
			"awaiting approval",
		);
		expect(reviewState({ id: "a", work: reviewView(reviewItem("a"), { suspended: true }) })).toBe("suspended");
		for (const state of ["running", "cancelling", "awaiting approval", "suspended"] as const) {
			expect(isOpenReview(state)).toBe(true);
		}
	});

	test("is its run's status once it ended, which tells an incomplete review from a complete one", () => {
		const incomplete = reviewRun("a", { status: "incomplete", completionStatus: "incomplete" });
		expect(reviewState(finished())).toBe("completed");
		expect(
			reviewState({ id: "a", run: incomplete, work: reviewView(reviewItem("a", { outcome: "completed" })) }),
		).toBe("incomplete");
		expect(reviewState({ id: "a", run: incomplete })).toBe("incomplete");
		// Work that ended without leaving a run has only its outcome.
		expect(reviewState(ended("a", "cancelled"))).toBe("cancelled");
		expect(reviewState(ended("a", "interrupted"))).toBe("interrupted");
		for (const state of ["completed", "incomplete", "failed", "cancelled", "interrupted"] as const) {
			expect(isOpenReview(state)).toBe(false);
		}
	});

	test("is named by its run's target, or by its work's title until there is a run", () => {
		expect(reviewLabel(finished())).toBe("Branch feat/review-screen against main");
		expect(reviewLabel({ id: "a", work: reviewView(reviewItem("a", { title: "Review uncommitted changes" })) })).toBe(
			"Uncommitted changes",
		);
		expect(reviewLabel({ id: "a", work: reviewView(reviewItem("a", { title: "Review" })) })).toBe("Review");
		expect(reviewLabel({ id: "a" })).toBe("Review");
	});

	test("has run for the time since it started, and ran for the time until it ended", () => {
		expect(reviewElapsedMs(running(), NOW)).toBe(134_000);
		expect(reviewElapsedMs(running(), NOW + 1_000)).toBe(135_000);
		expect(reviewElapsedMs(finished(), NOW)).toBe(300_000);
		// The work list dropped it: the run has both ends.
		expect(reviewElapsedMs({ id: "a", run: reviewRun("a") }, NOW)).toBe(300_000);
		// Work the log gave no time.
		expect(reviewElapsedMs({ id: "a", work: reviewView(reviewItem("a")) }, NOW)).toBeUndefined();
		// A clock behind the host's never counts backwards.
		expect(reviewElapsedMs(running(), NOW - 500_000)).toBe(0);
	});

	test("shows in a few words: the time it has run, what it found, or how it ended", () => {
		expect(reviewBadge(running(), NOW)).toEqual({ text: "2m 14s", tone: "accent" });
		expect(reviewBadge({ id: "a", work: reviewView(reviewItem("a")) }, NOW)).toEqual({
			text: "running",
			tone: "accent",
		});
		expect(reviewBadge({ id: "a", work: reviewView(reviewItem("a", { state: "cancelling" })) }, NOW)).toEqual({
			text: "cancelling",
			tone: "warning",
		});
		expect(reviewBadge(finished(), NOW)).toEqual({ text: "3 findings", tone: "warning" });
		expect(reviewBadge({ id: "a", run: reviewRun("a", { findingsCount: 1 }) }, NOW).text).toBe("1 finding");
		expect(reviewBadge({ id: "a", run: reviewRun("a", { findingsCount: 0 }) }, NOW)).toEqual({
			text: "no findings",
			tone: "success",
		});
		expect(reviewBadge({ id: "a", run: reviewRun("a", { status: "incomplete" }) }, NOW)).toEqual({
			text: "incomplete",
			tone: "warning",
		});
		expect(reviewBadge(ended("a", "failed"), NOW)).toEqual({ text: "failed", tone: "error" });
		expect(reviewBadge(ended("a", "cancelled"), NOW)).toEqual({ text: "cancelled", tone: "muted" });
	});
});

describe("the review list's rail", () => {
	const targets = REVIEW_TARGETS.filter(({ id }) => id !== "current_pr");
	const targetBadge = (choice: (typeof REVIEW_TARGETS)[number]): string | undefined =>
		choice.parameter?.field === "base" ? "main" : undefined;

	test("lists the targets with what is chosen for each, then the conversation's reviews", () => {
		const rows = reviewRailRows({
			targets,
			targetBadge,
			reviews: [running("run-2"), finished("run-1"), ended("run-0", "failed")],
			now: NOW,
		});
		expect(rows.map((row) => [row.key, row.text, row.badge])).toEqual([
			[undefined, "NEW REVIEW", undefined],
			["target:branch", "Branch vs base", "main"],
			["target:branch_uncommitted", "Branch + uncommitted", "main"],
			["target:uncommitted", "Uncommitted changes", undefined],
			["target:pr", "Pull request…", undefined],
			["target:commit", "Commit…", undefined],
			[undefined, "", undefined],
			[undefined, "THIS CONVERSATION (3)", undefined],
			["review:run-2", "⠊⠱ Branch feat/review-screen against main", "2m 14s"],
			["review:run-1", "⠰⠆ Branch feat/review-screen against main", "3 findings"],
			["review:run-0", "⡱⢎ Branch feat/review-screen against main", "failed"],
		]);
		expect(keyed(rows, reviewKey("run-2")).badgeTone).toBe("accent");
		expect(keyed(rows, reviewKey("run-0")).badgeTone).toBe("error");
	});

	test("offers the branch's pull request only when it is among the targets given", () => {
		const keys = (list: readonly (typeof REVIEW_TARGETS)[number][]) =>
			reviewRailRows({ targets: list, targetBadge: () => undefined, reviews: [], now: NOW }).flatMap((row) =>
				row.key === undefined ? [] : [row.key],
			);
		expect(keys(targets)).not.toContain("target:current_pr");
		expect(keys(REVIEW_TARGETS)).toContain("target:current_pr");
	});

	test("says so when the conversation has no reviews", () => {
		const rows = reviewRailRows({ targets, targetBadge, reviews: [], now: NOW });
		expect(rows.slice(-2)).toEqual([
			{ text: "THIS CONVERSATION (0)", tone: "accent" },
			{ text: "No reviews yet", tone: "dim" },
		]);
	});

	test("keeps each row's badge and cuts its label in a 34-column rail, and shows both whole at 80", () => {
		const rows = reviewRailRows({
			targets,
			targetBadge: (choice) => (choice.parameter?.field === "base" ? "origin/release/2027-01" : undefined),
			reviews: [running("run-2"), finished("run-1")],
			now: NOW,
		});
		const narrow = rail(rows, 34);
		expect(narrow).toContain("  Branch vs base    origin/releas…");
		expect(narrow).toContain("  Branch + uncommi… origin/releas…");
		expect(narrow.find((line) => line.endsWith("2m 14s"))).toBe("  ⠊⠱ Branch feat/review-sc… 2m 14s");
		expect(narrow.find((line) => line.endsWith("3 findings"))).toBe("  ⠰⠆ Branch feat/revie… 3 findings");

		const wide = rail(rows, 80);
		expect(wide.find((line) => line.includes("Branch vs base"))).toMatch(
			/^ {2}Branch vs base +origin\/release\/2027-01$/,
		);
		expect(wide.find((line) => line.endsWith("2m 14s"))).toMatch(
			/^ {2}⠊⠱ Branch feat\/review-screen against main +2m 14s$/,
		);
	});
});

describe("findings", () => {
	const findings = [
		reviewFinding("F0", { priority: 0 }),
		reviewFinding("F1", { priority: 1, status: "accepted" }),
		reviewFinding("F2", { priority: 2 }),
		reviewFinding("F3", { priority: 3 }),
		reviewFinding("F4", { priority: 3, status: "accepted" }),
		reviewFinding("F5", { priority: 1, status: "dismissed" }),
		reviewFinding("F6", { priority: 0, status: "fixed" }),
		reviewFinding("F7", { priority: 2, status: "uncertain" }),
	];

	test("block when they are open or accepted at P0 to P2, and are optional at P3", () => {
		expect(findingCounts(findings)).toEqual({ blocking: 3, optional: 2, uncertain: 1, dismissed: 1, fixed: 1 });
		expect(findingCounts([])).toEqual({ blocking: 0, optional: 0, uncertain: 0, dismissed: 0, fixed: 0 });
		expect(findingCountsBadge(findings)).toEqual({ text: "3 blocking · 2 optional", tone: "warning" });
		expect(findingCountsBadge([reviewFinding("F3", { priority: 3 })])).toEqual({
			text: "0 blocking · 1 optional",
			tone: "muted",
		});
		expect(findingCountsBadge([])).toEqual({ text: "no findings", tone: "success" });
	});

	test("are listed with the mark of the selection, their priority and status, then coverage and usage", () => {
		const rows = findingRailRows(reviewResult("run-1"), new Set(["F2"]));
		expect(rows.map((row) => [row.key, row.text, row.badge])).toEqual([
			[undefined, "FINDINGS (3)", undefined],
			["finding:F1", "[ ] Cancel confirmation defaults to the destructive action", "P1"],
			["finding:F2", "[x] A stale result overwrites a newer run", "P2 accepted"],
			["finding:F3", "[ ] The footer label could be shorter", "P3 dismissed"],
			[undefined, "", undefined],
			[undefined, "REVIEW", undefined],
			["coverage", "Coverage", "3 files"],
			["usage", "Usage", "≈ $0.76"],
		]);
		// The priority's colour: error for P0 and P1, warning for P2, muted for P3, and dim once it is settled.
		expect(keyed(rows, findingKey("F1")).badgeTone).toBe("error");
		expect(keyed(rows, findingKey("F2")).badgeTone).toBe("warning");
		expect(keyed(rows, findingKey("F3"))).toMatchObject({ badgeTone: "dim", tone: "dim" });
		const optional = findingRailRows(
			reviewResult("run-1", {
				findings: [reviewFinding("F9", { priority: 3 }), reviewFinding("F8", { priority: 0 })],
			}),
			new Set(),
		);
		expect(keyed(optional, findingKey("F9")).badgeTone).toBe("muted");
		expect(keyed(optional, findingKey("F8")).badgeTone).toBe("error");
	});

	test("say so when a review has none, or recorded no coverage or usage", () => {
		const rows = findingRailRows(
			reviewResult("run-1", { findings: [], coverage: undefined, usage: { status: "unavailable" } }),
			new Set(),
		);
		expect(rows.map((row) => [row.key, row.text, row.badge])).toEqual([
			[undefined, "FINDINGS (0)", undefined],
			[undefined, "No findings", undefined],
			[undefined, "", undefined],
			[undefined, "REVIEW", undefined],
			["coverage", "Coverage", undefined],
			["usage", "Usage", "unavailable"],
		]);
	});

	test("keep the priority in view in a 34-column rail", () => {
		const lines = rail(findingRailRows(reviewResult("run-1"), new Set(["F1"])), 34);
		expect(lines[1]).toBe("  [x] Cancel confirmation defa… P1");
		expect(lines[3]).toBe("  [ ] The footer lab… P3 dismissed");
		expect(lines.slice(-2)).toEqual(["  Coverage                 3 files", "  Usage                    ≈ $0.76"]);
	});
});

describe("shortenPath", () => {
	const path = "packages/coding-agent/src/modes/interactive/components/review-screen.ts";

	test("keeps a path that fits", () => {
		expect(shortenPath(path, visibleWidth(path))).toBe(path);
		expect(shortenPath("README.md", 40)).toBe("README.md");
	});

	test("drops directories from the left, at a separator, until the rest fits", () => {
		expect(shortenPath(path, 60)).toBe("…/src/modes/interactive/components/review-screen.ts");
		expect(shortenPath(path, 40)).toBe("…/components/review-screen.ts");
		expect(shortenPath(path, 19)).toBe("…/review-screen.ts");
		for (let width = 1; width <= visibleWidth(path) + 2; width++) {
			expect(visibleWidth(shortenPath(path, width))).toBeLessThanOrEqual(width);
		}
	});

	test("cuts a file name that is too long by itself at its end", () => {
		expect(shortenPath(path, 12)).toBe("review-scre…");
		expect(shortenPath("a-very-long-file-name.ts", 10)).toBe("a-very-lo…");
	});
});

describe("a review's inspector", () => {
	test("shows a running review's stages, its accounting so far and the files it captured", () => {
		expect(
			drawn(reviewDetailNodes({ entry: running(), now: NOW, width: 70, files: reviewFiles(undefined, 14) })),
		).toEqual([
			"⠊⠱ Branch feat/review-screen against main",
			"started 2m 14s ago",
			"",
			"PROGRESS",
			"Verifying 4 candidate findings",
			"⠰⠆ Snapshot",
			"⠰⠆ Discovery",
			"⠊⠱ Verification",
			"⢎⡱ Report",
			"",
			"USAGE",
			"Requests: 22 (1 pending)",
			"Tokens: 321k in · 16k out · 1.3M cached",
			"Model-priced estimate: ≈ $0.76",
			"",
			"FILES (14)",
			"A …/coding-agent/src/modes/interactive/components/review-screen.ts",
			"M packages/coding-agent/src/modes/interactive/interactive-mode.ts",
			"D …/src/modes/interactive/components/review-tools-selector.ts",
			"… 11 more",
			"",
			"Close this screen and keep working. The review continues and the",
			"footer follows it.",
		]);
	});

	test("shows a running review before it reported anything", () => {
		const entry: ReviewEntry = { id: "a", work: reviewView(reviewItem("a")) };
		expect(drawn(reviewDetailNodes({ entry, now: NOW, width: 70 }))).toEqual([
			"⠊⠱ Branch feat/review-screen against main",
			"running",
			"",
			"Close this screen and keep working. The review continues and the",
			"footer follows it.",
		]);
	});

	test("shows a running review's output in place of its files", () => {
		const tail = {
			text: "pass 1 started\r\npass 1 \x1b[32mdone\x1b[0m\n",
			truncated: false,
			partial: true,
			final: false,
		};
		const lines = drawn(
			reviewDetailNodes({ entry: running(), now: NOW, width: 70, files: reviewFiles(), output: { tail } }),
		);
		expect(lines.slice(lines.indexOf("OUTPUT (newest part)"))).toEqual([
			"OUTPUT (newest part)",
			"pass 1 started",
			"pass 1 done",
			"",
			"Close this screen and keep working. The review continues and the",
			"footer follows it.",
		]);
		expect(lines.join("\n")).not.toContain("FILES");

		const reading = drawn(reviewDetailNodes({ entry: running(), now: NOW, width: 70, output: { tail: undefined } }));
		expect(reading).toContain("Reading the output…");
		const empty = { text: "", truncated: false, partial: false, final: false };
		expect(drawn(reviewDetailNodes({ entry: running(), now: NOW, width: 70, output: { tail: empty } }))).toContain(
			"No output yet.",
		);
	});

	test("draws an engine's own detail as it sent it, under no heading of the built-in review's", () => {
		const entry = running();
		const work = {
			...entry.work!,
			live: {
				kind: "work" as const,
				workId: entry.id,
				detail: { type: "text" as const, key: "own", text: "wave 2 of 5" },
			},
		};
		const lines = drawn(reviewDetailNodes({ entry: { ...entry, work }, now: NOW, width: 70 }));
		expect(lines).toContain("wave 2 of 5");
		expect(lines).not.toContain("USAGE");
		expect(lines).not.toContain("PROGRESS");
	});

	test("shows what a finished review found, what it covered and what it used", () => {
		const entry = finished();
		expect(drawn(reviewDetailNodes({ entry, now: NOW, width: 70, result: reviewResult(entry.id) }))).toEqual([
			"⠰⠆ Branch feat/review-screen against main",
			"Standard engine · effort standard · ended 5m ago · took 5m",
			"",
			"RESULT",
			"2 blocking · 0 optional · 1 dismissed",
			"P1 Cancel confirmation defaults to the destructive action",
			"P2 A stale result overwrites a newer run  accepted",
			"P3 The footer label could be shorter  dismissed",
			"",
			"COVERAGE",
			"3 of 3 changed files inspected",
			"2 commands run",
			"Static review only. This review did not run tests or runtime checks.",
			"",
			"USAGE",
			"Requests: 22",
			"Tokens: 321k in · 16k out · 1.3M cached",
			"Model-priced estimate: ≈ $0.76  not an invoice",
			"Took: 5m",
			"",
			"FILES (3)",
			"A …/coding-agent/src/modes/interactive/components/review-screen.ts",
			"M packages/coding-agent/src/modes/interactive/interactive-mode.ts",
			"D …/src/modes/interactive/components/review-tools-selector.ts",
		]);
	});

	test("shows a finished review from its run alone until its result is read", () => {
		const lines = drawn(reviewDetailNodes({ entry: { id: "a", run: reviewRun("a") }, now: NOW, width: 70 }));
		expect(lines.slice(0, 4)).toEqual([
			"⠰⠆ Branch feat/review-screen against main",
			"Standard engine · effort standard · ended 5m ago · took 5m",
			"",
			"USAGE",
		]);
		expect(lines).not.toContain("RESULT");
		expect(lines).toContain("FILES (3)");
	});

	test("lists six findings of a long result and counts the rest", () => {
		const findings = Array.from({ length: 9 }, (_, index) =>
			reviewFinding(`F${index}`, { title: `Finding number ${index}`, priority: 2 }),
		);
		const lines = drawn(
			reviewDetailNodes({ entry: finished(), now: NOW, width: 70, result: reviewResult("run-1", { findings }) }),
		);
		expect(lines).toContain("9 blocking · 0 optional · 0 dismissed");
		expect(lines).toContain("P2 Finding number 5");
		expect(lines).not.toContain("P2 Finding number 6");
		expect(lines).toContain("… 3 more");
	});

	test("says a review found nothing, and why one is incomplete", () => {
		const clean = drawn(
			reviewDetailNodes({ entry: finished(), now: NOW, width: 70, result: reviewResult("run-1", { findings: [] }) }),
		);
		expect(clean.slice(3, 5)).toEqual(["RESULT", "No findings."]);

		const run = reviewRun("run-1", { status: "incomplete", completionStatus: "incomplete" });
		const incomplete = drawn(
			reviewDetailNodes({
				entry: { id: "run-1", run },
				now: NOW,
				width: 70,
				result: reviewResult("run-1", {
					status: "incomplete",
					completionStatus: "incomplete",
					verificationChallenge: "The verifier could not read two files.",
				}),
			}),
		);
		expect(incomplete).toContain("Incomplete: The verifier could not read two files.");
		expect(incomplete[0]).toBe("⠰⠆ Branch feat/review-screen against main");
	});

	test("shows why a review failed", () => {
		const entry = ended("run-2", "failed", "The provider refused the request: overloaded.");
		expect(drawn(reviewDetailNodes({ entry, now: NOW, width: 70 }))).toEqual([
			"⡱⢎ Branch feat/review-screen against main",
			"ended 30s ago · took 1m",
			"",
			"ERROR",
			"The provider refused the request: overloaded.",
		]);
	});

	test("shows no stages of a review that ended, whose last recorded one may be older than where it stopped", () => {
		const steps = reviewProgressSteps("discovery");
		for (const outcome of ["completed", "failed", "cancelled", "interrupted"] as const) {
			const entry: ReviewEntry = { id: "a", work: reviewView(reviewItem("a", { outcome, progress: { steps } })) };
			const nodes = reviewDetailNodes({ entry, now: NOW, width: 70 });
			expect(nodes.some((node) => node.type === "progress")).toBe(false);
			expect(drawn(nodes)).not.toContain("PROGRESS");
		}
		// While it runs they show.
		const running: ReviewEntry = { id: "a", work: reviewView(reviewItem("a", { progress: { steps } })) };
		expect(drawn(reviewDetailNodes({ entry: running, now: NOW, width: 70 }))).toContain("PROGRESS");
	});

	test("prefers the run's error to the work's, and says how a cancelled or interrupted review ended", () => {
		const failed = ended("a", "failed", "work error");
		const run = reviewRun("a", { status: "failed", errorMessage: "run error", usage: { status: "unavailable" } });
		const lines = drawn(reviewDetailNodes({ entry: { ...failed, run }, now: NOW, width: 70 }));
		expect(lines).toContain("run error");
		expect(lines).not.toContain("work error");
		expect(lines).toContain("Requests: unavailable");

		expect(drawn(reviewDetailNodes({ entry: ended("a", "cancelled"), now: NOW, width: 70 }))).toContain(
			"Cancelled before it finished. It has no findings.",
		);
		expect(drawn(reviewDetailNodes({ entry: ended("a", "interrupted"), now: NOW, width: 70 }))).toContain(
			"Interrupted when the host stopped. It has no findings.",
		);
	});

	test("fits every state in a pane from 24 to 120 columns", () => {
		const result = reviewResult("run-1");
		for (let width = 24; width <= 120; width += 4) {
			drawn(reviewDetailNodes({ entry: running(), now: NOW, width, files: reviewFiles() }), width);
			drawn(reviewDetailNodes({ entry: finished(), now: NOW, width, result }), width);
			drawn(findingDetailNodes(result.findings![0]!, width), width);
			drawn(coverageDetailNodes(result, width), width);
			drawn(usageDetailNodes(result), width);
		}
	});
});

describe("a finding's inspector", () => {
	test("shows what it is, where, why it matters and how it was verified", () => {
		expect(drawn(findingDetailNodes(reviewFinding("F1"), 70))).toEqual([
			"P1 · open · correctness · confidence 86% · F1",
			"Cancel confirmation defaults to the destructive action",
			"…/src/modes/interactive/components/review-screen.ts:212-240",
			"",
			"The confirmation opens with Cancel review selected, so Enter by habit",
			"discards a running review.",
			"",
			"TRIGGER",
			"Press the cancel key twice on a running review.",
			"",
			"IMPACT",
			"A long review and its spend are lost.",
			"",
			"VERIFIED",
			"Read the controller and traced the default index.",
			"The default is index 0, which is the destructive action.",
			"",
			"EVIDENCE",
			"…/src/modes/interactive/components/dialog-chrome.ts:400 (base)",
		]);
	});

	test("leaves out what a finding does not have", () => {
		const lines = drawn(
			findingDetailNodes(reviewFinding("F1", { trigger: " ", impact: "", evidenceLocations: [] }), 70),
		);
		expect(lines).not.toContain("TRIGGER");
		expect(lines).not.toContain("IMPACT");
		expect(lines).not.toContain("EVIDENCE");
		expect(lines).toContain("VERIFIED");
	});
});

describe("a review's coverage and usage", () => {
	test("lists what the review looked at and what it left", () => {
		const result = reviewResult("run-1");
		const coverage = {
			...result.coverage!,
			changedFileInventoryComplete: false,
			residualRisk: ["The migration was not run."],
			modelReportedLimitations: ["The diff was large."],
			failedVerificationAttempts: ["rg --pcre2 failed"],
		};
		expect(drawn(coverageDetailNodes({ ...result, coverage }, 70))).toEqual([
			"Coverage",
			"3 of 3 changed files inspected · 4 hunks",
			"The inventory of changed files is incomplete.",
			"",
			"NOT CHECKED (1)",
			"Static review only. This review did not run tests or runtime checks.",
			"",
			"RESIDUAL RISK (1)",
			"The migration was not run.",
			"",
			"REPORTED LIMITS (1)",
			"The diff was large.",
			"",
			"COMMANDS RUN (2)",
			"git diff main...HEAD",
			"rg showSelector",
			"",
			"FAILED ATTEMPTS (1)",
			"rg --pcre2 failed",
			"",
			"EXCLUDED (1)",
			"package-lock.json: generated",
			"",
			"FILES INSPECTED (3)",
			"…/coding-agent/src/modes/interactive/components/review-screen.ts",
			"packages/coding-agent/src/modes/interactive/interactive-mode.ts",
			"…/src/modes/interactive/components/review-tools-selector.ts",
		]);
		expect(drawn(coverageDetailNodes(reviewResult("run-1", { coverage: undefined }), 70))).toEqual([
			"This review recorded no coverage.",
		]);
	});

	test("adds a review's attempts up by stage, with the models that served each", () => {
		const attempt = (
			passId: number,
			phase: "discovery" | "verification" | "presentation",
			model: string,
			requests: number,
			input: number,
			total: number,
		) => ({
			passId,
			phase,
			purpose: "findings" as const,
			round: 1,
			attempt: 1,
			kind: "turn" as const,
			provider: "anthropic",
			model,
			requests,
			turns: requests,
			pendingRequests: 0,
			unavailableRequests: 0,
			partialRequests: 0,
			tokens: { input, output: 1_000, cacheRead: 0, cacheWrite: 0 },
			estimatedCost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total },
		});
		const result = reviewResult("run-1", {
			usageBreakdown: [
				attempt(2, "verification", "claude-sonnet", 8, 121_000, 0.32),
				attempt(1, "discovery", "claude-opus", 10, 150_000, 0.3),
				attempt(3, "discovery", "claude-opus", 4, 50_000, 0.14),
				{ ...attempt(4, "discovery", "claude-haiku", 1, 0, 0), tokens: undefined, estimatedCost: undefined },
			],
		});
		expect(drawn(usageDetailNodes(result))).toEqual([
			"Usage",
			"Requests: 22",
			"Tokens: 321k in · 16k out · 1.3M cached",
			"Model-priced estimate: ≈ $0.76  not an invoice",
			"Took: 5m",
			"",
			"BY STAGE",
			"Discovery · claude-opus, claude-haiku",
			"15 requests · 200k in · 2.0k out · 0 cached · ≈ $0.44",
			"Verification · claude-sonnet",
			"8 requests · 121k in · 1.0k out · 0 cached · ≈ $0.32",
		]);
	});

	test("says what a review's accounting does not have", () => {
		expect(drawn(usageDetailNodes(reviewResult("run-1", { usage: { status: "unavailable" } })))).toEqual([
			"Usage",
			"Requests: unavailable",
			"Tokens: unavailable",
			"Model-priced estimate: unavailable",
			"Took: 5m",
		]);
	});
});

describe("the settings a new review runs with", () => {
	test("name the models, the tools and the setup, above the equivalent command", () => {
		const settings = {
			models: { review: "anthropic/claude-opus", verifier: null },
			engine: "standard",
			tools: ["lsp", "web_search"],
			setup: "npm ci --ignore-scripts",
		};
		expect(drawn(reviewSettingsNodes(settings, "branch main --effort high"))).toEqual([
			"",
			"FROM REVIEW SETTINGS",
			"Models: anthropic/claude-opus, verified by the same model",
			"Tools: lsp, web_search",
			"Setup: npm ci --ignore-scripts",
			"",
			"COMMAND",
			"/review branch main --effort high",
		]);
	});

	test("say what a review falls back to, and show the command before the settings are read", () => {
		expect(
			drawn(reviewSettingsNodes({ models: { review: null, verifier: "openai/gpt" }, tools: [] }, "uncommitted")),
		).toEqual([
			"",
			"FROM REVIEW SETTINGS",
			"Models: the conversation's model, verified by openai/gpt",
			"Tools: none besides the snapshot tools",
			"",
			"COMMAND",
			"/review uncommitted",
		]);
		expect(drawn(reviewSettingsNodes({ tools: [] }, "uncommitted"))).toContain("Models: unavailable");
		expect(drawn(reviewSettingsNodes(undefined, ""))).toEqual(["", "COMMAND", "/review"]);
		expect(drawn(reviewSettingsNodes(undefined, undefined))).toEqual([]);
		expect(drawn(reviewSettingsNodes({ tools: [] }, undefined))).not.toContain("COMMAND");
	});
});

describe("text from the host, a repository or a model", () => {
	const ESCAPES = "\x1b]0;owned\x07\x1b[31m\u202e";
	const unsafe = (value: string): string => `${ESCAPES}${value}\r\nsecond line\x1b[2J`;
	const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

	/** Every string a node would draw. */
	function strings(value: unknown): string[] {
		if (typeof value === "string") return [value];
		if (Array.isArray(value)) return value.flatMap(strings);
		if (typeof value !== "object" || value === null) return [];
		return Object.entries(value).flatMap(([key, entry]) => (key === "key" || key === "type" ? [] : strings(entry)));
	}

	test("is cleaned of terminal controls in every row", () => {
		const finding = reviewFinding("F1", { title: unsafe("A title") });
		const run = reviewRun("run-1", { target: { ...reviewRun("run-1").target, description: unsafe("A target") } });
		const rows = [
			...reviewRailRows({
				targets: REVIEW_TARGETS,
				targetBadge: () => unsafe("main"),
				reviews: [
					{ id: "run-1", run },
					{ id: "run-2", work: reviewView(reviewItem("run-2", { title: unsafe("Review a branch") })) },
				],
				now: NOW,
			}),
			...findingRailRows(reviewResult("run-1", { findings: [finding] }), new Set()),
		];
		for (const row of rows) {
			expect(`${row.text}${row.badge ?? ""}`).not.toMatch(CONTROLS);
			expect(`${row.text}${row.badge ?? ""}`).not.toContain("\n");
		}
		expect(keyed(rows, reviewKey("run-1")).text).toBe("⠰⠆ A target second line");
		expect(keyed(rows, findingKey("F1")).text).toBe("[ ] A title second line");
		expect(keyed(rows, targetKey("branch")).badge).toBe("main second line");
	});

	test("is cleaned of terminal controls in every inspector", () => {
		const location = { path: unsafe("src/a.ts"), side: "head" as const, startLine: 1, endLine: 2 };
		const finding = reviewFinding("F1", {
			id: unsafe("F1"),
			title: unsafe("A title"),
			body: unsafe("A body"),
			trigger: unsafe("A trigger"),
			impact: unsafe("An impact"),
			category: unsafe("correctness"),
			changeLocation: location,
			evidenceLocations: [location],
			verification: {
				outcome: "accepted",
				method: unsafe("A method"),
				rationale: unsafe("A rationale"),
				confidence: 1,
			},
		});
		const base = reviewResult("run-1");
		const result = reviewResult("run-1", {
			status: "failed",
			engineLabel: unsafe("Engine"),
			errorMessage: unsafe("An error"),
			verificationChallenge: unsafe("A challenge"),
			completionStatus: "incomplete",
			findings: [finding],
			target: {
				...base.target,
				description: unsafe("A target"),
				files: reviewFiles([{ path: unsafe("src/a.ts"), status: "modified", additions: 1, deletions: 1 }]),
			},
			coverage: {
				...base.coverage!,
				filesInspected: [unsafe("src/a.ts")],
				commandsRun: [unsafe("git diff")],
				failedVerificationAttempts: [unsafe("rg")],
				exclusions: [{ path: unsafe("lock"), reason: unsafe("generated") }],
				uncheckedAreas: [unsafe("Area")],
				residualRisk: [unsafe("Risk")],
				modelReportedLimitations: [unsafe("Limit")],
			},
			usageBreakdown: [
				{
					passId: 1,
					phase: "discovery",
					purpose: "findings",
					round: 1,
					attempt: 1,
					kind: "turn",
					provider: "p",
					model: unsafe("model"),
					requests: 1,
					turns: 1,
					pendingRequests: 0,
					unavailableRequests: 0,
					partialRequests: 0,
				},
			],
		});
		const failed: ReviewEntry = {
			id: "run-1",
			run: { ...result, findingsCount: 1 },
			work: reviewView(
				reviewItem("run-1", {
					outcome: "failed",
					title: unsafe("Review a branch"),
					error: unsafe("A work error"),
					progress: { text: unsafe("Verifying"), steps: [{ key: "a", label: unsafe("Stage"), status: "active" }] },
				}),
			),
		};
		const open: ReviewEntry = {
			id: "run-2",
			work: reviewView(
				reviewItem("run-2", {
					title: unsafe("Review a branch"),
					progress: { text: unsafe("Verifying"), steps: [{ key: "a", label: unsafe("Stage"), status: "active" }] },
				}),
				{
					live: {
						kind: "work",
						workId: "run-2",
						detail: {
							type: "card",
							title: unsafe("Engine card"),
							actions: [
								{
									id: "act",
									label: `${unsafe("Run")}\u202e\x1b_Gi=1;AAAA\x1b\\`,
									intent: { type: "review" },
								},
							],
							sections: [
								{
									title: unsafe("Section"),
									children: [
										{
											type: "image",
											mimeType: "image/png",
											data: "AAAA",
											alt: `${unsafe("Diagram")}\u202e`,
										},
										{
											type: "tree",
											items: [
												{
													id: "root",
													label: unsafe("Root"),
													description: unsafe("Desc"),
													children: [{ id: "leaf", label: `${unsafe("Leaf")}\u202e` }],
												},
											],
										},
										{
											type: "form",
											title: unsafe("Form title"),
											submitLabel: unsafe("Go"),
											cancelLabel: unsafe("Stop"),
											submit: { type: "review" },
											fields: [
												{
													kind: "string",
													id: "s",
													label: unsafe("Field"),
													value: `${unsafe("Default")}\u202e`,
													placeholder: unsafe("Hint"),
												},
												{
													kind: "enum",
													id: "e",
													label: unsafe("Choice"),
													options: [
														{ value: "a", label: unsafe("Opt A"), description: unsafe("Opt desc") },
													],
												},
											],
										},
										{
											type: "actions",
											actions: [{ id: "a2", label: unsafe("Retry"), intent: { type: "review" } }],
										},
									],
								},
							],
						},
					},
				},
			),
		};
		const tail = {
			text: `${unsafe("output")}\x1b_Gi=1;SECRET\x1b\\`,
			truncated: false,
			partial: false,
			final: false,
		};
		const nodes = [
			...reviewDetailNodes({ entry: failed, now: NOW, width: 70, result }),
			// Without a run, the error is the work's.
			...reviewDetailNodes({ entry: { id: failed.id, work: failed.work }, now: NOW, width: 70 }),
			...reviewDetailNodes({ entry: open, now: NOW, width: 70, files: result.target.files }),
			...reviewDetailNodes({ entry: open, now: NOW, width: 70, output: { tail } }),
			...findingDetailNodes(finding, 70),
			...coverageDetailNodes(result, 70),
			...usageDetailNodes(result),
			...reviewSettingsNodes(
				{
					models: { review: unsafe("model"), verifier: unsafe("model") },
					tools: [unsafe("lsp")],
					setup: unsafe("npm ci"),
				},
				unsafe("branch"),
			),
		];
		const all = strings(nodes);
		expect(all.length).toBeGreaterThan(60);
		for (const value of all) {
			expect(value).not.toMatch(CONTROLS);
			expect(value).not.toContain("\u202e");
			expect(value).not.toContain("SECRET");
			expect(value).not.toContain("Gi=1");
		}
		// The text itself stays.
		for (const kept of [
			"A title",
			"A body",
			"A trigger",
			"An impact",
			"A method",
			"A rationale",
			"A challenge",
			"An error",
			"A work error",
			"Diagram",
			"Leaf",
			"Default",
		]) {
			expect(all.some((value) => value.includes(kept))).toBe(true);
		}
		expect(all.some((value) => value.includes("owned"))).toBe(false);
	});
});
