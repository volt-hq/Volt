import { REVIEW_PATH_MAX_LENGTH, reviewPathBytes } from "../review-path.ts";
import {
	isReviewProbeEligible,
	type ReviewChangedFile,
	type ReviewSnapshot,
	type ReviewSnapshotLineRange,
	type ReviewSnapshotTreeEntry,
} from "../review-snapshot.ts";
import { ReviewCoverageTracker } from "../review-tools.ts";
import type { ProbePlanInput, ProbeSelector } from "./plan.ts";

type Pass = Pick<ProbePlanInput, "runId" | "round" | "passId" | "trustedRoot">;
type Mapping = Pick<ProbeSelector, "path" | "subject" | "recipe" | "fixture">;

export function requireInput(valid: unknown): asserts valid {
	if (!valid) throw new Error("Unsupported review probe input.");
}

export function regularBlob(entry?: ReviewSnapshotTreeEntry): entry is ReviewSnapshotTreeEntry {
	return entry?.type === "blob" && (entry.mode === "100644" || entry.mode === "100755");
}

export function copyRange({ startLine, endLine }: ReviewSnapshotLineRange) {
	requireInput(
		Number.isSafeInteger(startLine) && Number.isSafeInteger(endLine) && startLine > 0 && startLine <= endLine,
	);
	return Object.freeze({ startLine, endLine });
}

function intersects(range: ReviewSnapshotLineRange, changes: ReviewSnapshotLineRange[]) {
	return changes.some((line) => line.startLine <= range.endLine && line.endLine >= range.startLine);
}

function requireCompleteDiff(change: ReviewChangedFile, paged: ReadonlySet<string>) {
	requireInput(change.reviewable && !change.binary && paged.has(change.path) && change.hunks.length > 0);
	// Paging and scope both see only parsed hunks. Check them against Git's independent --numstat.
	let additions = 0;
	let deletions = 0;
	for (const hunk of change.hunks) {
		for (const range of hunk.headChangedLines) additions += range.endLine - range.startLine + 1;
		for (const range of hunk.baseChangedLines) deletions += range.endLine - range.startLine + 1;
	}
	requireInput(additions === change.additions && deletions === change.deletions);
}

/** Created by the host once per verification pass, never from aggregated or caller-supplied coverage. */
export class ProbeVerification {
	readonly tracker: ReviewCoverageTracker;
	readonly #snapshot: ReviewSnapshot;
	readonly #pass: Pass;
	readonly #current: (pass: Pass) => boolean;
	readonly #scope: ReadonlySet<string>;
	readonly #initialScope: ReadonlySet<string>;

	constructor(snapshot: ReviewSnapshot, pass: Pass, scope: ReadonlySet<string>, current: (pass: Pass) => boolean) {
		const { runId, round, passId, trustedRoot } = pass;
		requireInput(runId && Number.isSafeInteger(round) && round > 0 && Number.isSafeInteger(passId) && passId > 0);
		requireInput(isReviewProbeEligible(snapshot) && snapshot.root === trustedRoot);
		this.#snapshot = snapshot;
		this.#pass = Object.freeze({ runId, round, passId, trustedRoot });
		this.#current = current;
		this.#scope = scope;
		this.#initialScope = new Set(scope);
		this.tracker = new ReviewCoverageTracker(snapshot);
		Object.freeze(this);
	}

	/** Bind only paired changed lines, not surrounding context or two different hunks in the same file. */
	bind(snapshot: ReviewSnapshot, input: ProbeSelector, approved: Mapping) {
		const { path, subject, recipe, fixture } = input;
		requireInput(path.length <= REVIEW_PATH_MAX_LENGTH);
		reviewPathBytes(path);
		requireInput(
			path === approved.path &&
				subject === approved.subject &&
				recipe === approved.recipe &&
				fixture === approved.fixture,
		);
		const base = copyRange(input.base);
		const head = copyRange(input.head);
		const selector = Object.freeze({ path, subject, recipe, fixture, base, head });
		const required = new Set<string>();
		const recheck = () => {
			requireInput(
				this.#current(this.#pass) === true && snapshot === this.#snapshot && isReviewProbeEligible(snapshot),
			);
			for (const id of required) requireInput(this.#initialScope.has(id) && this.#scope.has(id));
		};
		recheck();
		const paged = new Set(this.tracker.snapshot().diffFilesFullyRead);
		const file = snapshot.changedFiles.find((entry) => entry.path === path);
		requireInput(file?.status === "modified");
		requireCompleteDiff(file, paged);
		requireInput(regularBlob(file.base) && regularBlob(file.head));
		let hunkId: string | undefined;
		for (const hunk of file.hunks) {
			const before = intersects(base, hunk.baseChangedLines);
			const after = intersects(head, hunk.headChangedLines);
			if (before || after) required.add(hunk.id);
			if (before && after) hunkId ??= hunk.id;
		}
		requireInput(hunkId);
		recheck();
		const { baseTree, headTree, baseCommit, mergeBaseCommit, headCommit } = snapshot.identity;
		return {
			pins: Object.freeze({
				...this.#pass,
				selector,
				snapshot: Object.freeze({ baseTree, headTree, baseCommit, mergeBaseCommit, headCommit }),
				hunkId,
				baseBlob: file.base.oid,
				headBlob: file.head.oid,
			}),
			requireProductChange(change: ReviewChangedFile) {
				if (change !== file) requireCompleteDiff(change, paged);
				for (const hunk of change.hunks) required.add(hunk.id);
			},
			recheck,
		};
	}
}

export type ProbeBinding = ReturnType<ProbeVerification["bind"]>;
