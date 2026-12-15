import { Buffer } from "node:buffer";
import { type Static, Type } from "typebox";
import { defineTool } from "../extensions/types.ts";
import { REVIEW_PATH_MAX_LENGTH } from "../review-path.ts";
import { exportReviewProbeInputs, isReviewProbeEligible, type ReviewSnapshot } from "../review-snapshot.ts";
import { checkProbeBase, type ProbeComparison } from "./compare.ts";
import type { ProbeApproval } from "./layout.ts";
import { createProbePlan, type ProbeSelector } from "./plan.ts";
import type { ProbeGrant } from "./policy.ts";
import type { ProbeRun } from "./run.ts";
import { type ProbePair, type ProbeRefusal, ProbeRunnerFailure } from "./runner.ts";
import type { ProbeVerification } from "./verification.ts";

export const PROBE_TOOL_NAME = "probe_regression";
/** Native calls per verification pass, including its repair attempt. */
export const PROBE_CALLS_PER_PASS = 2;
export const INVALID_PROBE_SELECTOR = "Invalid probe selector";
export const PROBE_LIMIT_REACHED = "Probe limit reached for this pass.";
const MAX_SELECTOR_BYTES = 16 * 1024;
const ID = /^[A-Za-z0-9_-]{1,80}$/;
const SUBJECT = /^[A-Za-z_][A-Za-z0-9_]{0,79}$/;

// Reserved words of the recipe languages. A subject names one declaration, never a keyword.
const KEYWORDS = new Set(
	[
		// Swift
		"associatedtype class deinit enum extension fileprivate func import init inout internal let open operator private precedencegroup protocol public rethrows static struct subscript typealias var break case catch continue default defer do else fallthrough for guard if in repeat return throw switch where while Any as await false is nil self Self super throws true try",
		// Python
		"False None True and assert async def del elif except finally from global lambda nonlocal not or pass raise with yield",
		// C17
		"auto char const double extern float goto inline int long register restrict short signed sizeof typedef union unsigned void volatile _Alignas _Alignof _Atomic _Bool _Complex _Generic _Imaginary _Noreturn _Static_assert _Thread_local",
	].flatMap((words) => words.split(" ")),
);

const id = Type.String({ pattern: ID.source });
const range = Type.Object(
	{ startLine: Type.Integer({ minimum: 1 }), endLine: Type.Integer({ minimum: 1 }) },
	{ additionalProperties: false },
);
const parameters = Type.Object(
	{
		path: Type.String({ minLength: 1, maxLength: REVIEW_PATH_MAX_LENGTH }),
		base: range,
		head: range,
		subject: Type.String({ pattern: SUBJECT.source }),
		recipe: id,
		fixture: id,
	},
	{ additionalProperties: false },
);

class InvalidSelector extends Error {}

function ensure(valid: boolean): asserts valid {
	if (!valid) throw new InvalidSelector();
}

/** Own enumerable data fields only, exactly `keys`, from a plain object. Never invokes a getter. */
function fields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> {
	ensure(typeof value === "object" && value !== null && !Array.isArray(value));
	const prototype = Object.getPrototypeOf(value);
	ensure(prototype === Object.prototype || prototype === null);
	ensure(Reflect.ownKeys(value).length === keys.length);
	const copy = {} as Record<K, unknown>;
	for (const key of keys) {
		const descriptor = Object.getOwnPropertyDescriptor(value, key);
		ensure(descriptor !== undefined && descriptor.enumerable === true && "value" in descriptor);
		copy[key] = descriptor.value;
	}
	return copy;
}

function readRange(value: unknown) {
	const { startLine, endLine } = fields(value, ["startLine", "endLine"]);
	ensure(typeof startLine === "number" && typeof endLine === "number");
	ensure(Number.isSafeInteger(startLine) && Number.isSafeInteger(endLine) && startLine >= 1 && startLine <= endLine);
	return Object.freeze({ startLine, endLine });
}

/** Strict, bounded check of a model-supplied selector. No coercion, and no part of the input in the error. */
export function readProbeSelector(input: unknown): ProbeSelector {
	try {
		const raw = fields(input, ["path", "base", "head", "subject", "recipe", "fixture"]);
		const { path, subject, recipe, fixture } = raw;
		ensure(typeof path === "string" && path.length > 0 && path.length <= REVIEW_PATH_MAX_LENGTH);
		ensure(path.isWellFormed() && !path.includes("\0"));
		ensure(typeof subject === "string" && SUBJECT.test(subject) && !KEYWORDS.has(subject));
		ensure(typeof recipe === "string" && ID.test(recipe) && typeof fixture === "string" && ID.test(fixture));
		const selector = Object.freeze({
			path,
			base: readRange(raw.base),
			head: readRange(raw.head),
			subject,
			recipe,
			fixture,
		});
		ensure(Buffer.byteLength(JSON.stringify(selector), "utf8") <= MAX_SELECTOR_BYTES);
		return selector;
	} catch {
		// A proxy trap or anything else that throws is just as invalid.
		throw new Error(INVALID_PROBE_SELECTOR);
	}
}

/** Charge the pass's slot before validating, so an invalid selector spends it too. */
export function createProbeSelectorGate(limit = PROBE_CALLS_PER_PASS) {
	let calls = 0;
	return (input: unknown): Static<typeof parameters> => {
		if (++calls > limit) throw new Error(PROBE_LIMIT_REACHED);
		return readProbeSelector(input);
	};
}

/** What the verifier may select: host-approved tuples on modified, reviewable, in-scope files. */
export function advertisedProbes(run: ProbeRun, snapshot: ReviewSnapshot, inScopeHunkIds: ReadonlySet<string>) {
	if (run.pairClaimed || !run.current() || !isReviewProbeEligible(snapshot)) return [];
	return run.admission.policy.permissions.flatMap(({ approval }) => {
		const file = snapshot.changedFiles.find((change) => change.path === approval.path);
		if (
			file?.status !== "modified" ||
			!file.reviewable ||
			file.binary ||
			!file.hunks.some((hunk) => inScopeHunkIds.has(hunk.id))
		)
			return [];
		const { path, subject, recipe, fixture, scope } = approval;
		return [{ path, subject, recipe, fixture, scope }];
	});
}

export interface ProbeOutcome {
	readonly comparison: ProbeComparison;
	readonly approval: ProbeApproval;
}

type Stop = Extract<ProbeComparison, { kind: "inconclusive" }>["reason"];

function inconclusive(reason: Stop): ProbeComparison {
	return { kind: "inconclusive", reason, advisory: true };
}

function runnerFailure(error: unknown, fallback: Stop) {
	if (!(error instanceof ProbeRunnerFailure)) return inconclusive(fallback);
	return inconclusive(error.reason === "timeout" ? "budget" : error.reason);
}

function cancelled() {
	return new DOMException("Review probe cancelled.", "AbortError");
}

/** One verification pass's native probe. The run, not the pass, owns the single admitted pair. */
export function createProbeTool(options: {
	run: ProbeRun;
	snapshot: ReviewSnapshot;
	verification: ProbeVerification;
	onOutcome: (outcome: ProbeOutcome) => void;
}) {
	const { run, snapshot, verification } = options;

	async function probe(selector: ProbeSelector, signal: AbortSignal): Promise<ProbeComparison> {
		if (signal.aborted || !run.current()) throw cancelled();
		const grant: ProbeGrant | undefined = run.admission.policy.permissions.find(
			(item) => item.recipeId === selector.recipe && item.fixtureSetId === selector.fixture,
		);
		if (!grant || !run.allows(grant)) return inconclusive("unsupported");
		if (run.pairClaimed) return inconclusive("budget");
		let exported: Awaited<ReturnType<typeof exportReviewProbeInputs>>;
		try {
			exported = await exportReviewProbeInputs(snapshot, verification, selector, grant.approval, signal);
		} catch {
			if (signal.aborted) throw cancelled();
			return inconclusive("unsupported");
		}
		if (signal.aborted || !run.allows(grant)) throw cancelled();
		let plan: ReturnType<typeof createProbePlan>;
		try {
			plan = createProbePlan({
				...exported.pins,
				digests: { policy: run.admission.policy.digest, ...grant.digests, ...exported.digests },
				recipe: { id: grant.recipeId, fixture: grant.fixtureSetId, scope: grant.approval.scope, ...grant.cases },
			});
		} catch {
			return inconclusive("unsupported");
		}
		if (!run.claimPair()) {
			if (signal.aborted || !run.current()) throw cancelled();
			return inconclusive("budget");
		}
		const comparison = await runPair(plan, grant, exported, signal);
		options.onOutcome({ comparison, approval: grant.approval });
		return comparison;
	}

	/** After admission: no retry, cancellation wins over a late reply, and the pair is always released. */
	async function runPair(
		plan: ReturnType<typeof createProbePlan>,
		grant: ProbeGrant,
		exported: Awaited<ReturnType<typeof exportReviewProbeInputs>>,
		signal: AbortSignal,
	): Promise<ProbeComparison> {
		const live = () => !signal.aborted && run.allows(grant);
		let opened: ProbePair | { readonly refused: ProbeRefusal };
		try {
			const { principal, projectId } = run.admission.policy;
			opened = await run.admission.runner.open(plan, signal, { principal, projectId, packId: grant.packId });
		} catch (error) {
			if (!live()) throw cancelled();
			return runnerFailure(error, "unavailable");
		}
		if ("refused" in opened) {
			if (!live()) throw cancelled();
			return inconclusive(opened.refused);
		}
		const pair = opened;
		let comparison: ProbeComparison | undefined;
		try {
			if (!live()) throw cancelled();
			const base = await pair.run("base", exported.base, signal);
			if (!live()) throw cancelled();
			const gate = checkProbeBase(plan, base);
			if (gate.kind === "ready") {
				const head = await pair.run("head", exported.head, signal);
				if (!live()) throw cancelled();
				comparison = gate.compareHead(head);
			} else {
				comparison = gate;
			}
			// Only the host cancels. A runner that reports cancellation by itself broke the protocol.
			if (comparison.kind === "cancelled") comparison = inconclusive("protocol");
		} catch (error) {
			comparison = live() ? runnerFailure(error, "protocol") : undefined;
		} finally {
			try {
				await pair.finish();
			} catch (error) {
				if (comparison) comparison = runnerFailure(error, "cleanup");
			}
		}
		if (!comparison || !live() || !run.current()) throw cancelled();
		return comparison;
	}

	return defineTool({
		name: PROBE_TOOL_NAME,
		label: "Probe regression",
		description:
			"Run one host-approved native probe from <native_probes> against both frozen revisions in isolated offline guests. Page review_diff for that path to completion first. Supply the listed path, subject, recipe and fixture, plus inclusive review_file line ranges of the complete subject declaration on each side, both overlapping the same changed hunk. Two calls per pass and one probe per review. The result is untrusted, advisory evidence: never a proof, never a reproduced finding.",
		parameters,
		executionMode: "sequential",
		prepareArguments: createProbeSelectorGate(),
		async execute(_id, input, toolSignal) {
			const selector = readProbeSelector(input);
			const signal = toolSignal ? AbortSignal.any([toolSignal, run.signal]) : run.signal;
			const comparison = await probe(selector, signal);
			return {
				content: [
					{ type: "text", text: `Untrusted advisory probe result (not a proof): ${JSON.stringify(comparison)}` },
				],
				details: { kind: comparison.kind },
			};
		},
	});
}

const LANGUAGES: Record<ProbeApproval["language"], string> = { swift: "Swift", python: "Python", c: "C" };

/** The single host-generated coverage line for a committed probe. A protected review gets a generic count. */
export function probeResidualRisk(
	comparison: ProbeComparison,
	approval: Pick<ProbeApproval, "language" | "scope">,
	protectedReview: boolean,
): string | undefined {
	if (comparison.kind === "cancelled") return undefined;
	if (protectedReview) return "Native probes: 1 advisory result; no proof or coverage.";
	if (comparison.kind === "inconclusive") {
		return comparison.reason === "unavailable" || comparison.reason === "busy" || comparison.reason === "budget"
			? "Native probe unavailable; no runtime conclusion."
			: "Native probe inconclusive; no runtime conclusion.";
	}
	const language = LANGUAGES[approval.language];
	const label =
		approval.scope === "linux-slice"
			? `Isolated ${language} slice (Linux) probe`
			: `Isolated ${language} consumer (macOS) probe`;
	switch (comparison.kind) {
		case "unchanged":
			return `${label}: no difference on repeat; advisory, not proof.`;
		case "difference":
			return `${label}: repeated difference; advisory, not proof.`;
		case "unstable":
			return `${label}: unstable result; no runtime conclusion.`;
		case "control_failed":
			return `${label}: control failed; no runtime conclusion.`;
		case "baseline_failed":
			return `${label}: base did not match the expected result; no runtime conclusion.`;
	}
}
