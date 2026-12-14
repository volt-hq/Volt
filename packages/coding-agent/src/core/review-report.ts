import { createHash, randomUUID } from "node:crypto";
import { type Static, Type } from "typebox";
import { defineTool, type ToolDefinition } from "./extensions/types.ts";
import { normalizeReviewPath, REVIEW_PATH_MAX_LENGTH } from "./review-path.ts";
import type {
	ReviewChangedFile,
	ReviewSnapshot,
	ReviewSnapshotLineRange,
	ReviewSnapshotRevision,
} from "./review-snapshot.ts";
import { mergeObservedCoverage, type ReviewObservedCoverage } from "./review-tools.ts";

export type ReviewPriority = 0 | 1 | 2 | 3;
export type ReviewCompletionStatus = "complete" | "incomplete";
export type ReviewOverallCorrectness = "correct" | "incorrect";
export type ReviewFindingStatus = "open" | "accepted" | "fixed" | "dismissed" | "uncertain";
export type ReviewFindingOutcomeReason = "false_positive" | "intentional" | "not_actionable" | "other";

export interface ReviewLocation {
	/** Canonical review-path reference copied from the snapshot, never a decoded display or checkout filename. */
	path: string;
	side: ReviewSnapshotRevision;
	startLine: number;
	endLine: number;
}

export interface ReviewCandidate {
	candidateId: string;
	title: string;
	body: string;
	trigger: string;
	impact: string;
	category: string;
	rootCauseKey: string;
	priority: ReviewPriority;
	confidence: number;
	changeLocation: ReviewLocation;
	evidenceLocations: ReviewLocation[];
}

/** The most follow-ups one review reports. */
export const REVIEW_FOLLOW_UPS_MAX = 10;

/**
 * A defect a review noticed outside the change: pre-existing, or in code the change does not touch. It never
 * affects the review's verdict; a tool may file it as an issue of its own.
 */
export interface ReviewFollowUpCandidate {
	followUpId: string;
	title: string;
	body: string;
	category: string;
	rootCauseKey: string;
	priority: ReviewPriority;
	/** Where it is in the reviewed head: any file of the head tree, at most 10 lines. */
	location: ReviewLocation;
}

export interface ReviewCandidateReport {
	summary: string;
	candidates: ReviewCandidate[];
	/** Defects outside the change, when the review collects them. */
	followUps?: ReviewFollowUpCandidate[];
	limitations: string[];
}

export interface ReviewFollowUpDecision {
	followUpId: string;
	outcome: "accept" | "reject";
	method: string;
	rationale: string;
	confidence: number;
}

export interface ReviewVerificationDecision {
	candidateId: string;
	outcome: "accept" | "reject";
	method: string;
	rationale: string;
	confidence: number;
}

export interface ReviewPriorFindingDecision {
	findingId: string;
	outcome: "open" | "fixed" | "uncertain";
	/**
	 * For a finding still open in a review that follows an earlier run: the accepted candidate of this review that
	 * reports it at its current location, which keeps the finding's id.
	 */
	candidateId?: string;
	method: string;
	rationale: string;
	confidence: number;
}

export interface ReviewVerificationReport {
	summary: string;
	assessment: "complete" | "incomplete";
	challenge?: string;
	/** Changed-code anchors for an omitted issue; never private explanatory prose. */
	challengeLocations?: ReviewLocation[];
	decisions: ReviewVerificationDecision[];
	priorFindingDecisions: ReviewPriorFindingDecision[];
	/** One decision for every follow-up the candidate report gave, when the review collects them. */
	followUpDecisions?: ReviewFollowUpDecision[];
	limitations: string[];
}

export interface ReviewFindingPresentation {
	presentationId: string;
	title: string;
	body: string;
	trigger: string;
	impact: string;
	category: string;
	rootCauseKey: string;
	rationale: string;
}

/** A follow-up's prose, rendered without code-host context. */
export interface ReviewFollowUpPresentation {
	presentationId: string;
	title: string;
	body: string;
	category: string;
	rationale: string;
}

export interface ReviewPresentationReport {
	findings: ReviewFindingPresentation[];
	followUps?: ReviewFollowUpPresentation[];
	challenge?: { explanation: string; nextStep: string };
}

export interface DeclassifiedReviewChallenge {
	locations: ReviewLocation[];
	hunkIds: string[];
}

export interface DeclassifiedReviewFinding {
	presentationId: string;
	id: string;
	fingerprint: string;
	status: ReviewFindingStatus;
	priority: ReviewPriority;
	confidence: number;
	changeLocation: ReviewLocation;
	evidenceLocations: ReviewLocation[];
	hunkIds: string[];
}

export interface ReviewFindingVerification {
	outcome: "accepted";
	method: string;
	rationale: string;
	confidence: number;
}

export interface ReviewFinding {
	id: string;
	fingerprint: string;
	status: ReviewFindingStatus;
	title: string;
	body: string;
	trigger: string;
	impact: string;
	category: string;
	rootCauseKey: string;
	priority: ReviewPriority;
	confidence: number;
	changeLocation: ReviewLocation;
	evidenceLocations: ReviewLocation[];
	verification: ReviewFindingVerification;
}

export interface ReviewContextCoverage {
	captureStatus: "complete" | "incomplete";
	linkedIssueCount: number;
	discussionEntryCount: number;
	limitationCodes: string[];
	fingerprint: string;
	discoveryInspectionComplete: boolean;
	verificationInspectionComplete: boolean;
}

export interface ReviewCoverage {
	changedFileInventoryComplete: boolean;
	context?: ReviewContextCoverage;
	filesInspected: string[];
	hunksInspected: string[];
	commandsRun: string[];
	failedVerificationAttempts: string[];
	exclusions: Array<{ path: string; reason: string }>;
	uncheckedAreas: string[];
	residualRisk: string[];
	modelReportedLimitations: string[];
}

/** A verified follow-up a review kept: a defect outside the change. */
export interface ReviewFollowUp {
	id: string;
	/**
	 * Its path, category, and root cause, hashed: the same defect has the same fingerprint in every review that
	 * reports it, whatever the head, so a tool filing follow-ups can tell one it filed before.
	 */
	fingerprint: string;
	title: string;
	body: string;
	category: string;
	priority: ReviewPriority;
	location: ReviewLocation;
	verification: { method: string; rationale: string; confidence: number };
}

/** A follow-up the verifier accepted, stripped to what a context-blind pass may see. */
export interface DeclassifiedReviewFollowUp {
	presentationId: string;
	fingerprint: string;
	priority: ReviewPriority;
	confidence: number;
	location: ReviewLocation;
}

export interface ValidatedReviewFollowUp extends ReviewFollowUpCandidate {
	fingerprint: string;
}

export interface ParsedReview {
	completionStatus: ReviewCompletionStatus;
	summary: string;
	findings: ReviewFinding[];
	coverage: ReviewCoverage;
	overallCorrectness?: ReviewOverallCorrectness;
	overallExplanation: string;
	verificationChallenge?: string;
	/** The verified defects outside the change, when the review collected them. They never affect the verdict. */
	followUps?: ReviewFollowUp[];
}

export interface ReviewReportCollector<TReport> {
	readonly tool: ToolDefinition;
	getReport(): TReport | undefined;
	clear(): void;
}

export interface ReviewCandidateValidationOptions {
	includeOptional: boolean;
	inScopeHunkIds: ReadonlySet<string>;
	maximumAnchorLines?: number;
	/** Check additions for duplicates against these already validated candidates without re-reading their blobs. */
	existing?: readonly ValidatedReviewCandidate[];
}

export interface ReviewCandidateValidationResult {
	candidates: ValidatedReviewCandidate[];
	errors: string[];
}

export interface ValidatedReviewCandidate extends ReviewCandidate {
	fingerprint: string;
	hunkIds: string[];
}

export interface BuildParsedReviewOptions {
	snapshot: ReviewSnapshot;
	candidateReport: ReviewCandidateReport;
	validatedCandidates: ValidatedReviewCandidate[];
	verificationReport: ReviewVerificationReport;
	declassifiedFindings?: DeclassifiedReviewFinding[];
	presentationReport?: ReviewPresentationReport;
	unresolvedChallenge?: DeclassifiedReviewChallenge;
	challengePresentation?: ReviewPresentationReport["challenge"];
	followUpFailure?: string;
	/**
	 * What discovery and verification observed. A hunk, a file, or the changed-file inventory counts once either pass
	 * observed it; code-host context paging is judged for each pass on its own.
	 */
	discoveryCoverage: ReviewObservedCoverage;
	verificationCoverage: ReviewObservedCoverage;
	commandsRun: string[];
	failedVerificationAttempts: string[];
	excludedPaths: Array<{ path: string; reason: string }>;
}

const LocationSchema = Type.Object(
	{
		path: Type.String({
			minLength: 1,
			maxLength: REVIEW_PATH_MAX_LENGTH,
			description: "Canonical snapshot path reference; preserve %HH escapes exactly.",
		}),
		side: Type.Union([Type.Literal("base"), Type.Literal("head")]),
		startLine: Type.Integer({ minimum: 1 }),
		endLine: Type.Integer({ minimum: 1 }),
	},
	{ additionalProperties: false },
);

const CandidateSchema = Type.Object(
	{
		candidateId: Type.String({ minLength: 1, maxLength: 120, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" }),
		title: Type.String({ minLength: 1, maxLength: 200 }),
		body: Type.String({ minLength: 1, maxLength: 4_000 }),
		trigger: Type.String({ minLength: 1, maxLength: 1_000 }),
		impact: Type.String({ minLength: 1, maxLength: 1_000 }),
		category: Type.String({ minLength: 1, maxLength: 80, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }),
		rootCauseKey: Type.String({ minLength: 1, maxLength: 160, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }),
		priority: Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
		confidence: Type.Number({ minimum: 0, maximum: 1 }),
		changeLocation: LocationSchema,
		evidenceLocations: Type.Array(LocationSchema, { maxItems: 12 }),
	},
	{ additionalProperties: false },
);

const FollowUpSchema = Type.Object(
	{
		followUpId: Type.String({ minLength: 1, maxLength: 120, pattern: "^[A-Za-z0-9][A-Za-z0-9._-]*$" }),
		title: Type.String({ minLength: 1, maxLength: 200 }),
		body: Type.String({ minLength: 1, maxLength: 4_000 }),
		category: Type.String({ minLength: 1, maxLength: 80, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }),
		rootCauseKey: Type.String({ minLength: 1, maxLength: 160, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }),
		priority: Type.Union([Type.Literal(0), Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
		location: LocationSchema,
	},
	{ additionalProperties: false },
);

export const ReviewCandidateReportSchema = Type.Object(
	{
		summary: Type.String({ minLength: 1, maxLength: 2_000 }),
		candidates: Type.Array(CandidateSchema, { maxItems: 50 }),
		followUps: Type.Optional(Type.Array(FollowUpSchema, { maxItems: REVIEW_FOLLOW_UPS_MAX })),
		limitations: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 30 }),
	},
	{ additionalProperties: false },
);

const FollowUpDecisionSchema = Type.Object(
	{
		followUpId: Type.String({ minLength: 1, maxLength: 120 }),
		outcome: Type.Union([Type.Literal("accept"), Type.Literal("reject")]),
		method: Type.String({ minLength: 1, maxLength: 1_000 }),
		rationale: Type.String({ minLength: 1, maxLength: 2_000 }),
		confidence: Type.Number({ minimum: 0, maximum: 1 }),
	},
	{ additionalProperties: false },
);

const VerificationDecisionSchema = Type.Object(
	{
		candidateId: Type.String({ minLength: 1, maxLength: 120 }),
		outcome: Type.Union([Type.Literal("accept"), Type.Literal("reject")]),
		method: Type.String({ minLength: 1, maxLength: 1_000 }),
		rationale: Type.String({ minLength: 1, maxLength: 2_000 }),
		confidence: Type.Number({ minimum: 0, maximum: 1 }),
	},
	{ additionalProperties: false },
);

const PriorFindingDecisionSchema = Type.Object(
	{
		findingId: Type.String({ minLength: 1, maxLength: 120 }),
		outcome: Type.Union([Type.Literal("open"), Type.Literal("fixed"), Type.Literal("uncertain")]),
		candidateId: Type.Optional(Type.String({ minLength: 1, maxLength: 120 })),
		method: Type.String({ minLength: 1, maxLength: 1_000 }),
		rationale: Type.String({ minLength: 1, maxLength: 2_000 }),
		confidence: Type.Number({ minimum: 0, maximum: 1 }),
	},
	{ additionalProperties: false },
);

export const ReviewVerificationReportSchema = Type.Object(
	{
		summary: Type.String({ minLength: 1, maxLength: 2_000 }),
		assessment: Type.Union([Type.Literal("complete"), Type.Literal("incomplete")]),
		challenge: Type.Optional(Type.String({ minLength: 1, maxLength: 2_000 })),
		challengeLocations: Type.Optional(Type.Array(LocationSchema, { minItems: 1, maxItems: 4 })),
		decisions: Type.Array(VerificationDecisionSchema, { maxItems: 50 }),
		priorFindingDecisions: Type.Array(PriorFindingDecisionSchema, { maxItems: 50 }),
		followUpDecisions: Type.Optional(Type.Array(FollowUpDecisionSchema, { maxItems: REVIEW_FOLLOW_UPS_MAX })),
		limitations: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 30 }),
	},
	{ additionalProperties: false },
);

/** Private input to the standard verifier only. Proofs are never part of a public report. */
const ReplayVerificationSchema = Type.Object(
	{
		...ReviewVerificationReportSchema.properties,
		reproduced: Type.Optional(
			Type.Array(
				Type.Object(
					{
						candidate: CandidateSchema,
						proofId: Type.String({ minLength: 1, maxLength: 64 }),
						actual: Type.String({ minLength: 1, maxLength: 240 }),
						rationale: VerificationDecisionSchema.properties.rationale,
					},
					{ additionalProperties: false },
				),
				{ maxItems: 4 },
			),
		),
	},
	{ additionalProperties: false },
);
export type ReviewVerifierSubmission = Static<typeof ReplayVerificationSchema>;

const FindingPresentationSchema = Type.Object(
	{
		presentationId: Type.String({ minLength: 1, maxLength: 120 }),
		title: Type.String({ minLength: 1, maxLength: 200 }),
		body: Type.String({ minLength: 1, maxLength: 4_000 }),
		trigger: Type.String({ minLength: 1, maxLength: 1_000 }),
		impact: Type.String({ minLength: 1, maxLength: 1_000 }),
		category: Type.String({ minLength: 1, maxLength: 80, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }),
		rootCauseKey: Type.String({ minLength: 1, maxLength: 160, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }),
		rationale: Type.String({ minLength: 1, maxLength: 2_000 }),
	},
	{ additionalProperties: false },
);

const FollowUpPresentationSchema = Type.Object(
	{
		presentationId: Type.String({ minLength: 1, maxLength: 120 }),
		title: Type.String({ minLength: 1, maxLength: 200 }),
		body: Type.String({ minLength: 1, maxLength: 4_000 }),
		category: Type.String({ minLength: 1, maxLength: 80, pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }),
		rationale: Type.String({ minLength: 1, maxLength: 2_000 }),
	},
	{ additionalProperties: false },
);

export const ReviewPresentationReportSchema = Type.Object(
	{
		findings: Type.Array(FindingPresentationSchema, { maxItems: 50 }),
		followUps: Type.Optional(Type.Array(FollowUpPresentationSchema, { maxItems: REVIEW_FOLLOW_UPS_MAX })),
		challenge: Type.Optional(
			Type.Object(
				{
					explanation: Type.String({ minLength: 1, maxLength: 1_000 }),
					nextStep: Type.String({ minLength: 1, maxLength: 500 }),
				},
				{ additionalProperties: false },
			),
		),
	},
	{ additionalProperties: false },
);

export function createReviewCandidateReportCollector(): ReviewReportCollector<ReviewCandidateReport> {
	let report: ReviewCandidateReport | undefined;
	const tool = defineTool({
		name: "report_review_candidates",
		label: "report_review_candidates",
		description:
			'Submit the complete candidate finding report. This terminates the discovery pass. Use an empty candidates array when no substantiated findings remain: P0-P2, plus P3 optional improvements only when the controls set include_optional="true".',
		parameters: ReviewCandidateReportSchema,
		async execute(_toolCallId, params) {
			report = structuredClone(params);
			return {
				content: [
					{
						type: "text",
						text: `Candidate report accepted (${params.candidates.length} candidate${params.candidates.length === 1 ? "" : "s"}).`,
					},
				],
				details: params,
				disposition: "stop",
			};
		},
	});
	return {
		tool,
		getReport: () => report,
		clear: () => {
			report = undefined;
		},
	};
}

export function createReviewVerificationReportCollector(
	streamlined = false,
): ReviewReportCollector<ReviewVerifierSubmission> {
	let report: ReviewVerifierSubmission | undefined;
	const tool = defineTool({
		name: "report_review_verification",
		label: "report_review_verification",
		description:
			"Submit one accept/reject decision for every supplied candidate, one evidence-backed state decision for every prior open finding, and assess completeness. This terminates verification. " +
			(streamlined
				? "Use reproduced only for new replay-confirmed P0-P2 defects. Challenge credible unresolved omissions."
				: "Do not originate final findings; use assessment=incomplete with a challenge when a credible issue was omitted."),
		parameters: streamlined ? ReplayVerificationSchema : ReviewVerificationReportSchema,
		async execute(_toolCallId, params) {
			report = structuredClone(params);
			return {
				content: [
					{
						type: "text",
						text: `Verification report accepted (${params.decisions.length} decision${params.decisions.length === 1 ? "" : "s"}).`,
					},
				],
				details: params,
				disposition: "stop",
			};
		},
	});
	return {
		tool,
		getReport: () => report,
		clear: () => {
			report = undefined;
		},
	};
}

export function createReviewPresentationReportCollector(): ReviewReportCollector<ReviewPresentationReport> {
	let report: ReviewPresentationReport | undefined;
	const tool = defineTool({
		name: "report_review_presentations",
		label: "report_review_presentations",
		description:
			"Submit code-derived prose for every supplied presentation id. This terminates the context-blind presentation pass.",
		parameters: ReviewPresentationReportSchema,
		async execute(_toolCallId, params) {
			report = structuredClone(params);
			return {
				content: [
					{
						type: "text",
						text: `Presentation report accepted (${params.findings.length} finding${params.findings.length === 1 ? "" : "s"}).`,
					},
				],
				details: params,
				disposition: "stop",
			};
		},
	});
	return {
		tool,
		getReport: () => report,
		clear: () => {
			report = undefined;
		},
	};
}

function rangesOverlap(left: ReviewSnapshotLineRange, right: ReviewSnapshotLineRange): boolean {
	return left.startLine <= right.endLine && right.startLine <= left.endLine;
}

function matchingChangedFile(snapshot: ReviewSnapshot, location: ReviewLocation): ReviewChangedFile | undefined {
	return snapshot.changedFiles.find((file) =>
		location.side === "head" ? file.path === location.path : (file.previousPath ?? file.path) === location.path,
	);
}

function changedRanges(
	file: ReviewChangedFile,
	side: ReviewSnapshotRevision,
): Array<{ hunkId: string; range: ReviewSnapshotLineRange }> {
	return file.hunks.flatMap((hunk) =>
		(side === "head" ? hunk.headChangedLines : hunk.baseChangedLines).map((range) => ({ hunkId: hunk.id, range })),
	);
}

async function validateLocationExists(
	snapshot: ReviewSnapshot,
	location: ReviewLocation,
	label: string,
): Promise<string[]> {
	const errors: string[] = [];
	let path: string;
	try {
		path = normalizeReviewPath(location.path);
	} catch (error) {
		return [`${label}.path: ${error instanceof Error ? error.message : String(error)}`];
	}
	if (path !== location.path) errors.push(`${label}.path must be normalized as ${path}`);
	if (
		!Number.isSafeInteger(location.startLine) ||
		!Number.isSafeInteger(location.endLine) ||
		location.startLine < 1 ||
		location.endLine < location.startLine
	) {
		return [...errors, `${label} must be a positive, non-reversed line range`];
	}
	const file = await snapshot.readFile(location.side, path);
	if (!file) return [...errors, `${label} does not exist in the ${location.side} snapshot: ${path}`];
	if (!file.available) return [...errors, `${label} points to unavailable content: ${path} (${file.message})`];
	if (file.binary) return [...errors, `${label} points to binary content: ${path}`];
	if (location.endLine > (file.lineCount ?? 0)) errors.push(`${label} exceeds ${path}'s ${location.side} line count`);
	return errors;
}

function candidateFingerprint(
	snapshot: ReviewSnapshot,
	candidate: ReviewCandidate,
	file: ReviewChangedFile,
	hunkIds: string[],
): string {
	const sideEntry = candidate.changeLocation.side === "head" ? file.head : file.base;
	return createHash("sha256")
		.update(snapshot.identity.kind)
		.update("\0")
		.update(snapshot.identity.baseTree)
		.update("\0")
		.update(candidate.changeLocation.path)
		.update("\0")
		.update(candidate.changeLocation.side)
		.update("\0")
		.update(candidate.category)
		.update("\0")
		.update(candidate.rootCauseKey)
		.update("\0")
		.update(sideEntry?.oid ?? "absent")
		.update("\0")
		.update(hunkIds.sort().join(","))
		.digest("hex");
}

function rootCauseAnchor(candidate: ReviewCandidate): string {
	return `${candidate.changeLocation.path}\0${candidate.category}\0${candidate.rootCauseKey}`;
}

export async function validateReviewCandidates(
	snapshot: ReviewSnapshot,
	report: ReviewCandidateReport,
	options: ReviewCandidateValidationOptions,
): Promise<ReviewCandidateValidationResult> {
	const errors: string[] = [];
	const candidates: ValidatedReviewCandidate[] = [];
	const candidateIds = new Set(options.existing?.map((candidate) => candidate.candidateId));
	const rootCauses = new Set(options.existing?.map(rootCauseAnchor));
	const fingerprints = new Set(options.existing?.map((candidate) => candidate.fingerprint));
	const maximumAnchorLines = options.maximumAnchorLines ?? 10;
	for (const [index, candidate] of report.candidates.entries()) {
		const label = `candidates[${index}]`;
		if (candidateIds.has(candidate.candidateId)) {
			errors.push(`${label}.candidateId is duplicated: ${candidate.candidateId}`);
			continue;
		}
		candidateIds.add(candidate.candidateId);
		if (!Number.isFinite(candidate.confidence) || candidate.confidence < 0 || candidate.confidence > 1) {
			errors.push(`${label}.confidence must be finite and between 0 and 1`);
		}
		if (![0, 1, 2, 3].includes(candidate.priority) || !Number.isInteger(candidate.priority)) {
			errors.push(`${label}.priority must be an integer from 0 through 3`);
		}
		if (candidate.priority === 3 && !options.includeOptional) errors.push(`${label} uses P3 without includeOptional`);
		errors.push(...(await validateLocationExists(snapshot, candidate.changeLocation, `${label}.changeLocation`)));
		const anchorLength = candidate.changeLocation.endLine - candidate.changeLocation.startLine + 1;
		if (anchorLength > maximumAnchorLines) errors.push(`${label}.changeLocation exceeds ${maximumAnchorLines} lines`);
		const file = matchingChangedFile(snapshot, candidate.changeLocation);
		if (!file) {
			errors.push(`${label}.changeLocation is not a changed path on the selected side`);
			continue;
		}
		const overlapping = changedRanges(file, candidate.changeLocation.side).filter(({ range }) =>
			rangesOverlap(candidate.changeLocation, range),
		);
		if (overlapping.length === 0) {
			errors.push(`${label}.changeLocation does not overlap a changed ${candidate.changeLocation.side} line`);
			continue;
		}
		const inScopeOverlapping = overlapping.filter(({ hunkId }) => options.inScopeHunkIds.has(hunkId));
		if (inScopeOverlapping.length === 0) {
			errors.push(`${label}.changeLocation is outside the effective review scope`);
			continue;
		}
		for (const [evidenceIndex, evidence] of candidate.evidenceLocations.entries()) {
			errors.push(
				...(await validateLocationExists(snapshot, evidence, `${label}.evidenceLocations[${evidenceIndex}]`)),
			);
		}
		const rootCauseIdentity = rootCauseAnchor(candidate);
		if (rootCauses.has(rootCauseIdentity)) {
			errors.push(
				`${label} has a duplicate root-cause anchor for ${candidate.rootCauseKey} at ${candidate.changeLocation.path}`,
			);
			continue;
		}
		rootCauses.add(rootCauseIdentity);
		const hunkIds = [...new Set(inScopeOverlapping.map(({ hunkId }) => hunkId))];
		const fingerprint = candidateFingerprint(snapshot, candidate, file, hunkIds);
		if (fingerprints.has(fingerprint)) {
			errors.push(`${label} duplicates finding fingerprint ${fingerprint}`);
			continue;
		}
		fingerprints.add(fingerprint);
		candidates.push({ ...candidate, fingerprint, hunkIds });
	}
	return { candidates, errors };
}

/** A follow-up's fingerprint: its path, category, and root cause, not the blobs, so it holds from head to head. */
function followUpFingerprint(followUp: ReviewFollowUpCandidate): string {
	return createHash("sha256")
		.update("follow-up")
		.update("\0")
		.update(followUp.location.path)
		.update("\0")
		.update(followUp.category)
		.update("\0")
		.update(followUp.rootCauseKey)
		.digest("hex");
}

/**
 * Check the follow-ups of a candidate report: each in a file of the reviewed head, at most 10 lines, one per
 * defect. Returns the valid ones with their fingerprints, and what is wrong with the others.
 */
export async function validateReviewFollowUps(
	snapshot: ReviewSnapshot,
	followUps: readonly ReviewFollowUpCandidate[],
): Promise<{ followUps: ValidatedReviewFollowUp[]; errors: string[] }> {
	const errors: string[] = [];
	const valid: ValidatedReviewFollowUp[] = [];
	const ids = new Set<string>();
	const fingerprints = new Set<string>();
	for (const [index, followUp] of followUps.entries()) {
		const label = `followUps[${index}]`;
		if (ids.has(followUp.followUpId)) {
			errors.push(`${label}.followUpId is duplicated: ${followUp.followUpId}`);
			continue;
		}
		ids.add(followUp.followUpId);
		const problems: string[] = [];
		if (![0, 1, 2, 3].includes(followUp.priority) || !Number.isInteger(followUp.priority)) {
			problems.push(`${label}.priority must be an integer from 0 through 3`);
		}
		if (followUp.location.side !== "head") problems.push(`${label}.location must be on the head side`);
		else problems.push(...(await validateLocationExists(snapshot, followUp.location, `${label}.location`)));
		if (followUp.location.endLine - followUp.location.startLine + 1 > 10) {
			problems.push(`${label}.location exceeds 10 lines`);
		}
		const fingerprint = followUpFingerprint(followUp);
		if (fingerprints.has(fingerprint)) {
			problems.push(`${label} repeats another follow-up's root cause at ${followUp.location.path}`);
		}
		if (problems.length > 0) {
			errors.push(...problems);
			continue;
		}
		fingerprints.add(fingerprint);
		valid.push({ ...structuredClone(followUp), fingerprint });
	}
	return { followUps: valid, errors };
}

/** What is wrong with a verification report's follow-up decisions: every follow-up needs exactly one. */
export function validateFollowUpDecisions(
	followUps: readonly ValidatedReviewFollowUp[],
	report: ReviewVerificationReport,
): string[] {
	const errors: string[] = [];
	const expected = new Set(followUps.map((followUp) => followUp.followUpId));
	const seen = new Set<string>();
	for (const [index, decision] of (report.followUpDecisions ?? []).entries()) {
		const label = `followUpDecisions[${index}]`;
		if (!expected.has(decision.followUpId))
			errors.push(`${label} references unknown follow-up ${decision.followUpId}`);
		if (seen.has(decision.followUpId)) errors.push(`${label} duplicates follow-up ${decision.followUpId}`);
		seen.add(decision.followUpId);
		if (!Number.isFinite(decision.confidence) || decision.confidence < 0 || decision.confidence > 1) {
			errors.push(`${label}.confidence must be finite and between 0 and 1`);
		}
	}
	for (const followUpId of expected) {
		if (!seen.has(followUpId)) errors.push(`Missing follow-up decision for ${followUpId}`);
	}
	return errors;
}

/**
 * The follow-up decisions a review keeps, whatever {@link validateFollowUpDecisions} found: the first decision for each
 * of `followUps`, unless its confidence is invalid. A follow-up without one is not verified.
 */
export function keptFollowUpDecisions(
	followUps: readonly ValidatedReviewFollowUp[],
	report: ReviewVerificationReport,
): ReviewFollowUpDecision[] {
	const expected = new Set(followUps.map((followUp) => followUp.followUpId));
	const seen = new Set<string>();
	return (report.followUpDecisions ?? []).filter((decision) => {
		if (!expected.has(decision.followUpId) || seen.has(decision.followUpId)) return false;
		seen.add(decision.followUpId);
		return Number.isFinite(decision.confidence) && decision.confidence >= 0 && decision.confidence <= 1;
	});
}

/** The follow-ups the verifier accepted, stripped of prose for a context-blind presentation pass. */
export function declassifyReviewFollowUps(
	followUps: readonly ValidatedReviewFollowUp[],
	report: ReviewVerificationReport,
): DeclassifiedReviewFollowUp[] {
	const decisions = new Map((report.followUpDecisions ?? []).map((decision) => [decision.followUpId, decision]));
	return followUps.flatMap((followUp) => {
		const decision = decisions.get(followUp.followUpId);
		if (decision?.outcome !== "accept") return [];
		return [
			{
				presentationId: randomUUID(),
				fingerprint: followUp.fingerprint,
				priority: followUp.priority,
				confidence: Math.round(decision.confidence * 100) / 100,
				location: structuredClone(followUp.location),
			},
		];
	});
}

/** What is wrong with a presentation report's follow-ups: one for every declassified follow-up, read in full. */
export function validateFollowUpPresentations(
	followUps: readonly DeclassifiedReviewFollowUp[],
	report: ReviewPresentationReport,
	coverage?: ReviewObservedCoverage,
): string[] {
	const errors: string[] = [];
	const expected = new Set(followUps.map((followUp) => followUp.presentationId));
	const seen = new Set<string>();
	for (const [index, presentation] of (report.followUps ?? []).entries()) {
		if (!expected.has(presentation.presentationId)) {
			errors.push(`followUps[${index}] references unknown presentation ${presentation.presentationId}`);
		}
		if (seen.has(presentation.presentationId)) {
			errors.push(`followUps[${index}] duplicates presentation ${presentation.presentationId}`);
		}
		seen.add(presentation.presentationId);
	}
	for (const presentationId of expected) {
		if (!seen.has(presentationId)) errors.push(`Missing follow-up presentation for ${presentationId}`);
	}
	if (coverage) {
		const read = new Set(coverage.filesRead);
		for (const followUp of followUps) {
			if (!read.has(followUp.location.path)) {
				errors.push(`Presentation ${followUp.presentationId} did not read ${followUp.location.path}`);
			}
		}
	}
	return errors;
}

const REVIEW_FOLLOW_UP_PRESENTATION_METHOD =
	"Independent verification accepted this follow-up; a separate context-blind pass rendered its code-based description.";

/**
 * The follow-ups a review keeps: the declassified ones, with prose from a context-blind presentation when the
 * review read code-host context (`presentations`), else from discovery and the verifier's decision.
 */
export function buildReviewFollowUps(options: {
	followUps: readonly ValidatedReviewFollowUp[];
	verification: ReviewVerificationReport;
	declassified: readonly DeclassifiedReviewFollowUp[];
	presentations?: readonly ReviewFollowUpPresentation[];
}): ReviewFollowUp[] {
	const byFingerprint = new Map(options.followUps.map((followUp) => [followUp.fingerprint, followUp]));
	const decisions = new Map(
		(options.verification.followUpDecisions ?? []).map((decision) => [decision.followUpId, decision]),
	);
	const presentations = new Map(
		(options.presentations ?? []).map((presentation) => [presentation.presentationId, presentation]),
	);
	return options.declassified.map((declassified) => {
		const base = {
			id: randomUUID(),
			fingerprint: declassified.fingerprint,
			priority: declassified.priority,
			location: structuredClone(declassified.location),
		};
		if (options.presentations) {
			const presentation = presentations.get(declassified.presentationId);
			if (!presentation) throw new Error(`Missing follow-up presentation for ${declassified.presentationId}`);
			return {
				...base,
				title: presentation.title,
				body: presentation.body,
				category: presentation.category,
				verification: {
					method: REVIEW_FOLLOW_UP_PRESENTATION_METHOD,
					rationale: presentation.rationale,
					confidence: declassified.confidence,
				},
			};
		}
		const followUp = byFingerprint.get(declassified.fingerprint);
		const decision = followUp ? decisions.get(followUp.followUpId) : undefined;
		if (!followUp || decision?.outcome !== "accept") {
			throw new Error(`Missing accepted verifier decision for follow-up ${declassified.presentationId}`);
		}
		return {
			...base,
			title: followUp.title,
			body: followUp.body,
			category: followUp.category,
			verification: { method: decision.method, rationale: decision.rationale, confidence: decision.confidence },
		};
	});
}

/** How a verification report decides the prior findings it was given. */
export interface ReviewPriorDecisionRules {
	/**
	 * The review follows an earlier run and re-reviews everything: a prior finding still open must be reported again,
	 * so a complete report names the accepted candidate that reports it now.
	 */
	reportedAgain?: boolean;
	/** Every prior finding needs a decision; true by default. */
	decideEvery?: boolean;
}

export function validateReviewVerification(
	candidates: readonly ValidatedReviewCandidate[],
	report: ReviewVerificationReport,
	priorFindings: readonly ReviewFinding[] = [],
	rules: ReviewPriorDecisionRules = {},
): string[] {
	const errors: string[] = [];
	const expectedIds = new Set(candidates.map((candidate) => candidate.candidateId));
	const seen = new Set<string>();
	for (const [index, decision] of report.decisions.entries()) {
		if (!expectedIds.has(decision.candidateId))
			errors.push(`decisions[${index}] references unknown candidate ${decision.candidateId}`);
		if (seen.has(decision.candidateId))
			errors.push(`decisions[${index}] duplicates candidate ${decision.candidateId}`);
		seen.add(decision.candidateId);
		if (!Number.isFinite(decision.confidence) || decision.confidence < 0 || decision.confidence > 1) {
			errors.push(`decisions[${index}].confidence must be finite and between 0 and 1`);
		}
	}
	for (const candidateId of expectedIds)
		if (!seen.has(candidateId)) errors.push(`Missing verification decision for ${candidateId}`);
	const expectedPriorIds = new Set(priorFindings.map((finding) => finding.id));
	const accepted = new Set(
		report.decisions.filter((decision) => decision.outcome === "accept").map((decision) => decision.candidateId),
	);
	const seenPrior = new Set<string>();
	const reportedBy = new Set<string>();
	for (const [index, decision] of report.priorFindingDecisions.entries()) {
		const label = `priorFindingDecisions[${index}]`;
		if (!expectedPriorIds.has(decision.findingId))
			errors.push(`${label} references unknown finding ${decision.findingId}`);
		if (seenPrior.has(decision.findingId)) errors.push(`${label} duplicates finding ${decision.findingId}`);
		seenPrior.add(decision.findingId);
		if (!Number.isFinite(decision.confidence) || decision.confidence < 0 || decision.confidence > 1) {
			errors.push(`${label}.confidence must be finite and between 0 and 1`);
		}
		if (decision.candidateId !== undefined) {
			if (decision.outcome !== "open") errors.push(`${label} names a candidate for a finding that is not open`);
			else if (!accepted.has(decision.candidateId))
				errors.push(`${label}.candidateId must name an accepted candidate of this review`);
			else if (reportedBy.has(decision.candidateId))
				errors.push(`${label}.candidateId reports another prior finding already`);
			reportedBy.add(decision.candidateId);
		} else if (rules.reportedAgain && decision.outcome === "open" && report.assessment === "complete") {
			errors.push(
				`${label} keeps finding ${decision.findingId} open: name in candidateId the accepted candidate that reports it now, or set assessment=incomplete with a challenge at its current location`,
			);
		}
	}
	if (rules.decideEvery !== false) {
		for (const findingId of expectedPriorIds)
			if (!seenPrior.has(findingId)) errors.push(`Missing prior finding decision for ${findingId}`);
	}
	if (report.assessment === "incomplete" && !report.challenge?.trim())
		errors.push("Incomplete verification requires a challenge");
	if (report.assessment === "complete" && (report.challenge !== undefined || report.challengeLocations !== undefined))
		errors.push("Complete verification must not include a challenge");
	return errors;
}

export async function validateReviewChallenge(
	snapshot: ReviewSnapshot,
	report: ReviewVerificationReport,
	inScopeHunkIds: ReadonlySet<string>,
): Promise<{ challenge?: DeclassifiedReviewChallenge; errors: string[] }> {
	const locations = report.challengeLocations ?? [];
	const errors: string[] = [];
	const hunkIds = new Set<string>();
	for (const [index, location] of locations.entries()) {
		const label = `challengeLocations[${index}]`;
		errors.push(...(await validateLocationExists(snapshot, location, label)));
		if (location.endLine - location.startLine + 1 > 10) errors.push(`${label} exceeds 10 lines`);
		const file = matchingChangedFile(snapshot, location);
		const matching = file
			? changedRanges(file, location.side).filter(
					({ hunkId, range }) => inScopeHunkIds.has(hunkId) && rangesOverlap(location, range),
				)
			: [];
		if (matching.length === 0) errors.push(`${label} must overlap an in-scope changed line`);
		for (const { hunkId } of matching) hunkIds.add(hunkId);
	}
	return {
		errors,
		...(locations.length > 0 && errors.length === 0
			? { challenge: { locations: structuredClone(locations), hunkIds: [...hunkIds] } }
			: {}),
	};
}

export function declassifyReviewFindings(
	candidates: readonly ValidatedReviewCandidate[],
	report: ReviewVerificationReport,
): DeclassifiedReviewFinding[] {
	const decisions = new Map(report.decisions.map((decision) => [decision.candidateId, decision]));
	return candidates.flatMap((candidate) => {
		const decision = decisions.get(candidate.candidateId);
		if (!decision || decision.outcome !== "accept") return [];
		return [
			{
				presentationId: randomUUID(),
				id: randomUUID(),
				fingerprint: candidate.fingerprint,
				status: "open" as const,
				priority: candidate.priority,
				confidence: Math.round(Math.min(candidate.confidence, decision.confidence) * 100) / 100,
				changeLocation: structuredClone(candidate.changeLocation),
				evidenceLocations: structuredClone(candidate.evidenceLocations),
				hunkIds: [...candidate.hunkIds],
			},
		];
	});
}

export function validateReviewPresentations(
	findings: readonly DeclassifiedReviewFinding[],
	report: ReviewPresentationReport,
	coverage?: ReviewObservedCoverage,
	challenge?: DeclassifiedReviewChallenge,
): string[] {
	const errors: string[] = [];
	if (challenge && !report.challenge) errors.push("Missing unresolved challenge explanation and next step");
	if (!challenge && report.challenge) errors.push("No unresolved challenge was supplied for presentation");
	if (challenge && coverage) {
		for (const hunkId of challenge.hunkIds) {
			if (!coverage.hunksInspected.includes(hunkId)) errors.push(`Challenge did not inspect changed hunk ${hunkId}`);
		}
	}
	const expectedIds = new Set(findings.map((finding) => finding.presentationId));
	const seen = new Set<string>();
	for (const [index, presentation] of report.findings.entries()) {
		if (!expectedIds.has(presentation.presentationId)) {
			errors.push(`findings[${index}] references unknown presentation ${presentation.presentationId}`);
		}
		if (seen.has(presentation.presentationId)) {
			errors.push(`findings[${index}] duplicates presentation ${presentation.presentationId}`);
		}
		seen.add(presentation.presentationId);
	}
	for (const presentationId of expectedIds) {
		if (!seen.has(presentationId)) errors.push(`Missing presentation for ${presentationId}`);
	}
	if (coverage) {
		const inspectedHunks = new Set(coverage.hunksInspected);
		for (const finding of findings) {
			for (const hunkId of finding.hunkIds) {
				if (!inspectedHunks.has(hunkId)) {
					errors.push(`Presentation ${finding.presentationId} did not inspect changed hunk ${hunkId}`);
				}
			}
		}
	}
	return errors;
}

function presentationFromPrivateAnalysis(
	findings: readonly DeclassifiedReviewFinding[],
	candidates: readonly ValidatedReviewCandidate[],
	report: ReviewVerificationReport,
): ReviewPresentationReport {
	const candidatesByFingerprint = new Map(candidates.map((candidate) => [candidate.fingerprint, candidate]));
	const decisions = new Map(report.decisions.map((decision) => [decision.candidateId, decision]));
	return {
		findings: findings.map((finding) => {
			const candidate = candidatesByFingerprint.get(finding.fingerprint);
			const decision = candidate ? decisions.get(candidate.candidateId) : undefined;
			if (!candidate || !decision || decision.outcome !== "accept") {
				throw new Error(`Missing private analysis for presentation ${finding.presentationId}`);
			}
			return {
				presentationId: finding.presentationId,
				title: candidate.title,
				body: candidate.body,
				trigger: candidate.trigger,
				impact: candidate.impact,
				category: candidate.category,
				rootCauseKey: candidate.rootCauseKey,
				rationale: decision.rationale,
			};
		}),
	};
}

const REVIEW_PRESENTATION_VERIFICATION_METHOD =
	"Independent verification accepted this finding; a separate context-blind pass rendered the code-based rationale.";

export function hostReviewSummary(completionStatus: ReviewCompletionStatus, findingCount: number): string {
	const findings = `${findingCount} verified finding${findingCount === 1 ? "" : "s"}`;
	return completionStatus === "complete"
		? `Review completed with ${findings}.`
		: `Review incomplete with ${findings}.`;
}

/**
 * Settle `parsed`'s verdict over its findings as they finally stand, prior findings included: one still uncertain
 * leaves the review incomplete, and a complete review is incorrect while it keeps a P0-P2 finding open.
 */
export function settleReviewVerdict(parsed: ParsedReview): void {
	if (parsed.findings.some((finding) => finding.status === "uncertain")) {
		parsed.completionStatus = "incomplete";
		delete parsed.overallCorrectness;
		parsed.overallExplanation =
			"Review verification is incomplete because at least one prior finding remains uncertain.";
	} else if (parsed.completionStatus === "complete") {
		parsed.overallCorrectness = parsed.findings.some(
			(finding) => finding.priority <= 2 && finding.status !== "fixed" && finding.status !== "dismissed",
		)
			? "incorrect"
			: "correct";
		parsed.overallExplanation =
			parsed.overallCorrectness === "incorrect"
				? "The host retained at least one independently verified P0-P2 finding."
				: "Independent verification completed with no retained P0-P2 findings.";
	}
}

export function buildParsedReview(options: BuildParsedReviewOptions): ParsedReview {
	const protectedContext = options.snapshot.codeHostContext !== undefined;
	const declassifiedFindings =
		options.declassifiedFindings ?? declassifyReviewFindings(options.validatedCandidates, options.verificationReport);
	const presentationReport =
		options.presentationReport ??
		(protectedContext && declassifiedFindings.length > 0
			? undefined
			: presentationFromPrivateAnalysis(
					declassifiedFindings,
					options.validatedCandidates,
					options.verificationReport,
				));
	if (!presentationReport) throw new Error("PR findings require a context-blind presentation report.");
	const presentationErrors = [
		...validateReviewPresentations(declassifiedFindings, presentationReport),
		...validateReviewPresentations(
			[],
			{ findings: [], ...(options.challengePresentation ? { challenge: options.challengePresentation } : {}) },
			undefined,
			options.unresolvedChallenge,
		),
	];
	if (presentationErrors.length > 0)
		throw new Error(`Review presentation is invalid: ${presentationErrors.join("; ")}`);
	const presentations = new Map(
		presentationReport.findings.map((presentation) => [presentation.presentationId, presentation]),
	);
	const candidatesByFingerprint = new Map(
		options.validatedCandidates.map((candidate) => [candidate.fingerprint, candidate]),
	);
	const decisionsByCandidateId = new Map(
		options.verificationReport.decisions.map((decision) => [decision.candidateId, decision]),
	);
	const findings: ReviewFinding[] = declassifiedFindings.map((finding) => {
		const presentation = presentations.get(finding.presentationId);
		if (!presentation) throw new Error(`Missing presentation for ${finding.presentationId}`);
		let verification: ReviewFindingVerification;
		if (protectedContext) {
			verification = {
				outcome: "accepted",
				method: REVIEW_PRESENTATION_VERIFICATION_METHOD,
				rationale: presentation.rationale,
				confidence: finding.confidence,
			};
		} else {
			const candidate = candidatesByFingerprint.get(finding.fingerprint);
			const decision = candidate ? decisionsByCandidateId.get(candidate.candidateId) : undefined;
			if (!decision || decision.outcome !== "accept") {
				throw new Error(`Missing accepted verifier decision for finding ${finding.id}`);
			}
			verification = {
				outcome: "accepted",
				method: decision.method,
				rationale: decision.rationale,
				confidence: decision.confidence,
			};
		}
		return {
			id: finding.id,
			fingerprint: finding.fingerprint,
			status: finding.status,
			title: presentation.title,
			body: presentation.body,
			trigger: presentation.trigger,
			impact: presentation.impact,
			category: presentation.category,
			rootCauseKey: presentation.rootCauseKey,
			priority: finding.priority,
			confidence: finding.confidence,
			changeLocation: structuredClone(finding.changeLocation),
			evidenceLocations: structuredClone(finding.evidenceLocations),
			verification,
		};
	});
	const excluded = new Set(options.excludedPaths.map((entry) => entry.path));
	const observed = mergeObservedCoverage([options.discoveryCoverage, options.verificationCoverage]);
	const inspected = new Set(observed.hunksInspected);
	const reviewableFiles = options.snapshot.changedFiles.filter((file) => file.reviewable && !excluded.has(file.path));
	const uninspectedFiles = reviewableFiles.flatMap((file) => {
		const missing = file.hunks.filter((hunk) => !inspected.has(hunk.id)).length;
		return missing === 0 ? [] : [{ path: file.path, missing, total: file.hunks.length }];
	});
	const contextCoverage = options.snapshot.codeHostContext
		? {
				captureStatus: options.snapshot.codeHostContext.manifest.status,
				linkedIssueCount: options.snapshot.codeHostContext.manifest.linkedIssueCount,
				discussionEntryCount: options.snapshot.codeHostContext.manifest.discussionEntryCount,
				limitationCodes: [
					...new Set(options.snapshot.codeHostContext.manifest.limitations.map((limitation) => limitation.code)),
				].sort(),
				fingerprint: options.snapshot.codeHostContext.manifest.fingerprint,
				discoveryInspectionComplete: options.discoveryCoverage.contextInspectionComplete,
				verificationInspectionComplete: options.verificationCoverage.contextInspectionComplete,
			}
		: undefined;
	const coverageGaps = [
		...options.snapshot.changedFiles.flatMap((file) =>
			file.reviewable || excluded.has(file.path)
				? []
				: [`${file.path}: ${file.unsupportedReason ?? "unsupported change"}`],
		),
		...(observed.changedFileInventoryComplete ? [] : ["Changed-file inventory was not paged to completion."]),
		...(contextCoverage?.captureStatus === "incomplete"
			? ["Code-host pull request context capture was incomplete."]
			: []),
		...(contextCoverage && !contextCoverage.discoveryInspectionComplete
			? ["Discovery did not page code-host pull request context to completion."]
			: []),
		...(contextCoverage && !contextCoverage.verificationInspectionComplete
			? ["Verification did not page code-host pull request context to completion."]
			: []),
	];
	const uncheckedAreas = [
		...coverageGaps,
		...uninspectedFiles.map(
			(file) =>
				`Changed file was not fully inspected: ${file.path} (${file.missing} of ${file.total} hunk${file.total === 1 ? "" : "s"})`,
		),
	];
	const completionStatus: ReviewCompletionStatus =
		options.verificationReport.assessment === "complete" && uncheckedAreas.length === 0 ? "complete" : "incomplete";
	const blockingFindings = findings.filter((finding) => finding.priority <= 2);
	const overallCorrectness =
		completionStatus === "complete"
			? blockingFindings.length > 0
				? ("incorrect" as const)
				: ("correct" as const)
			: undefined;
	const challenge =
		options.verificationReport.assessment === "incomplete"
			? [
					"Independent verification could not resolve the remaining concern.",
					...(options.followUpFailure ? [options.followUpFailure] : []),
					...(options.unresolvedChallenge && options.challengePresentation
						? [
								`Unverified concern: ${options.challengePresentation.explanation}`,
								`Next step: ${options.challengePresentation.nextStep}`,
								...options.unresolvedChallenge.locations.map(
									(location) =>
										`Location: ${location.path}:${location.startLine}-${location.endLine} (${location.side}).`,
								),
							]
						: protectedContext
							? [
									"The verifier did not supply a validated changed-code location for its remaining concern. Rerun with --focus and a narrower --scope, or inspect the coverage gaps below.",
								]
							: [
									`Unverified concern: ${options.verificationReport.challenge}`,
									"Next step: inspect the concern against the captured snapshot or rerun with a narrower --scope.",
								]),
				].join("\n")
			: undefined;
	const residualRisk = [...uncheckedAreas, ...(challenge ? [`Verifier challenge: ${challenge}`] : [])];
	const modelReportedLimitations = protectedContext
		? [
				...(options.candidateReport.limitations.length > 0
					? [`Discovery reported ${options.candidateReport.limitations.length} model limitation(s).`]
					: []),
				...(options.verificationReport.limitations.length > 0
					? [`Verification reported ${options.verificationReport.limitations.length} model limitation(s).`]
					: []),
			]
		: [...options.candidateReport.limitations, ...options.verificationReport.limitations];
	const commandsRun = protectedContext
		? options.commandsRun.length > 0
			? [`${options.commandsRun.length} bash command(s) completed during review.`]
			: []
		: [...options.commandsRun];
	const failedVerificationAttempts = protectedContext
		? options.failedVerificationAttempts.length > 0
			? [`${options.failedVerificationAttempts.length} verification tool attempt(s) failed.`]
			: []
		: [...options.failedVerificationAttempts];
	return {
		completionStatus,
		summary: protectedContext
			? hostReviewSummary(completionStatus, findings.length)
			: [options.candidateReport.summary, options.verificationReport.summary].filter(Boolean).join(" "),
		findings,
		coverage: {
			changedFileInventoryComplete: observed.changedFileInventoryComplete,
			...(contextCoverage ? { context: contextCoverage } : {}),
			filesInspected: [...new Set([...observed.filesRead, ...observed.diffFilesFullyRead])].sort(),
			hunksInspected: observed.hunksInspected,
			commandsRun,
			failedVerificationAttempts,
			exclusions: options.excludedPaths,
			uncheckedAreas,
			residualRisk,
			modelReportedLimitations,
		},
		...(overallCorrectness ? { overallCorrectness } : {}),
		overallExplanation:
			completionStatus === "incomplete"
				? [
						challenge,
						...coverageGaps,
						...(uninspectedFiles.length > 0
							? [
									`${uninspectedFiles.length} of ${reviewableFiles.length} reviewable changed file${reviewableFiles.length === 1 ? "" : "s"} ${uninspectedFiles.length === 1 ? "was" : "were"} not fully inspected.`,
								]
							: []),
						options.verificationReport.assessment === "complete"
							? "Independent verification raised no unresolved concern, but no correctness verdict is available until these gaps are inspected."
							: "No correctness verdict is available.",
					]
						.filter(Boolean)
						.join("\n")
				: overallCorrectness === "incorrect"
					? `${blockingFindings.length} verified P0-P2 finding${blockingFindings.length === 1 ? " remains" : "s remain"}.`
					: "No verified P0-P2 findings remain.",
		...(challenge ? { verificationChallenge: challenge } : {}),
	};
}
