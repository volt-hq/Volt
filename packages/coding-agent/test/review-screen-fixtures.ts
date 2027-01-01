/**
 * The reviews the Review screen's tests show: work items as a client folds them, durable runs, their results and
 * findings. Each builder gives a valid value and takes what a test changes.
 */

import type { ClientWorkItem, ReviewUsageSummary } from "@hansjm10/volt-protocol";
import type {
	ReviewFiles,
	ReviewFinding,
	ReviewResult,
	ReviewRunDescriptor,
} from "../src/modes/interactive/components/review-screen-backend.ts";
import type { WorkItemView } from "../src/modes/interactive/components/work-inspector.ts";

/** The time the tests read the clock at. */
export const NOW = 1_800_000_000_000;

export function reviewItem(workId: string, overrides: Partial<ClientWorkItem> = {}): ClientWorkItem {
	return {
		workId,
		kind: "review",
		title: "Review branch feat/review-screen against main",
		cancellable: true,
		delivery: "none",
		resume: false,
		state: "running",
		startedOrdinal: 1,
		updatedOrdinal: 1,
		...overrides,
	};
}

export function reviewView(item: ClientWorkItem, overrides: Partial<WorkItemView> = {}): WorkItemView {
	return {
		item,
		suspended: false,
		actions: { cancel: item.outcome === undefined, resume: false, open: false },
		...overrides,
	};
}

export function reviewFiles(
	items: ReviewFiles["items"] = [
		{
			path: "packages/coding-agent/src/modes/interactive/components/review-screen.ts",
			status: "added",
			additions: 300,
			deletions: 0,
		},
		{
			path: "packages/coding-agent/src/modes/interactive/interactive-mode.ts",
			status: "modified",
			additions: 12,
			deletions: 90,
		},
		{
			path: "packages/coding-agent/src/modes/interactive/components/review-tools-selector.ts",
			status: "deleted",
			additions: 0,
			deletions: 6,
		},
	],
	totalCount = items.length,
): ReviewFiles {
	return {
		totalCount,
		projectedCount: items.length,
		omittedCount: totalCount - items.length,
		additions: items.reduce((sum, file) => sum + file.additions, 0),
		deletions: items.reduce((sum, file) => sum + file.deletions, 0),
		isComplete: true,
		items,
	};
}

export function reviewUsage(overrides: Partial<ReviewUsageSummary> = {}): ReviewUsageSummary {
	return {
		status: "complete",
		costBasis: "model-priced-usd",
		requests: 22,
		turns: 20,
		pendingRequests: 0,
		unavailableRequests: 0,
		partialRequests: 0,
		tokens: { input: 321_000, output: 16_000, cacheRead: 1_300_000, cacheWrite: 0 },
		estimatedCost: { input: 0.5, output: 0.2, cacheRead: 0.06, cacheWrite: 0, total: 0.76 },
		...overrides,
	};
}

/** A complete standard-engine run that started ten minutes ago and took five. */
export function reviewRun(runId: string, overrides: Partial<ReviewRunDescriptor> = {}): ReviewRunDescriptor {
	return {
		runId,
		workflowAction: "review",
		engine: "standard",
		engineLabel: "Standard",
		status: "completed",
		startedAt: NOW - 600_000,
		endedAt: NOW - 300_000,
		usage: reviewUsage(),
		target: {
			description: "Branch feat/review-screen against main",
			diffCommand: "git diff main...HEAD",
			identity: { kind: "branch", baseTree: "a".repeat(40), headTree: "b".repeat(40) },
			files: reviewFiles(),
		},
		options: { scope: [], effort: "standard", includeOptional: false, scopeMode: "incremental" },
		completionStatus: "complete",
		findingsCount: 3,
		...overrides,
	};
}

export function reviewFinding(id: string, overrides: Partial<ReviewFinding> = {}): ReviewFinding {
	return {
		id,
		fingerprint: `fingerprint-${id}`,
		status: "open",
		title: "Cancel confirmation defaults to the destructive action",
		body: "The confirmation opens with `Cancel review` selected, so Enter by habit discards a running review.",
		trigger: "Press the cancel key twice on a running review.",
		impact: "A long review and its spend are lost.",
		category: "correctness",
		rootCauseKey: `cause-${id}`,
		priority: 1,
		confidence: 0.86,
		changeLocation: {
			path: "packages/coding-agent/src/modes/interactive/components/review-screen.ts",
			side: "head",
			startLine: 212,
			endLine: 240,
		},
		evidenceLocations: [
			{
				path: "packages/coding-agent/src/modes/interactive/components/dialog-chrome.ts",
				side: "base",
				startLine: 400,
				endLine: 400,
			},
		],
		verification: {
			outcome: "accepted",
			method: "Read the controller and traced the default index.",
			rationale: "The default is index 0, which is the destructive action.",
			confidence: 0.9,
		},
		...overrides,
	};
}

/** The result of `reviewRun(runId)`: a blocking P1, an accepted P2 and a dismissed P3, with its coverage. */
export function reviewResult(runId: string, overrides: Partial<ReviewResult> = {}): ReviewResult {
	const { findingsCount: _count, ...run } = reviewRun(runId);
	return {
		...run,
		summary: "Two findings block the change.",
		findings: [
			reviewFinding("F1"),
			reviewFinding("F2", { priority: 2, status: "accepted", title: "A stale result overwrites a newer run" }),
			reviewFinding("F3", { priority: 3, status: "dismissed", title: "The footer label could be shorter" }),
		],
		coverage: {
			changedFileInventoryComplete: true,
			filesInspected: run.target.files.items.map((file) => file.path),
			hunksInspected: ["h1", "h2", "h3", "h4"],
			commandsRun: ["git diff main...HEAD", "rg showSelector"],
			failedVerificationAttempts: [],
			exclusions: [{ path: "package-lock.json", reason: "generated" }],
			uncheckedAreas: ["Static review only. This review did not run tests or runtime checks."],
			residualRisk: [],
			modelReportedLimitations: [],
		},
		...overrides,
	};
}
