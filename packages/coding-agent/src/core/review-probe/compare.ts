import type { ReviewSnapshotSide } from "../review-snapshot.ts";
import type { ProbePlan } from "./plan.ts";

export type ProbeRow = readonly [primary: boolean, positive: boolean, negative: boolean];
type FailureReason = "unavailable" | "unsupported" | "busy" | "budget" | "build" | "runtime" | "protocol" | "cleanup";

/** Host observations, not wire frames. Cancellation is a host decision, never a case result. */
export type ProbeObservation =
	| { readonly status: "cancelled" }
	| ({ readonly side: ReviewSnapshotSide; readonly planDigest: string; readonly nonce: string } & (
			| { readonly status: "success"; readonly rows: readonly [ProbeRow, ProbeRow] }
			| { readonly status: FailureReason | "crash" | "timeout" | "limit" }
	  ));

type ProbeStop =
	| { kind: "cancelled" }
	| { kind: "inconclusive"; reason: FailureReason; advisory: true }
	| { kind: "unstable" | "control_failed" | "baseline_failed"; advisory: true };

export type ProbeComparison =
	| ProbeStop
	| {
			kind: "unchanged" | "difference";
			scope: ProbePlan["recipe"]["scope"];
			primary: readonly [base: boolean, head: boolean];
			controls: "stable";
			repeats: 2;
			advisory: true;
	  };

function inconclusive(reason: FailureReason): ProbeStop {
	return { kind: "inconclusive", reason, advisory: true };
}

// Read only own data slots. Array iteration skips holes, and getters need not return the same value twice.
function field(value: object, key: string | number): unknown {
	return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function readRow(value: unknown): ProbeRow | undefined {
	if (!Array.isArray(value) || value.length !== 3) return;
	const primary = field(value, 0);
	const positive = field(value, 1);
	const negative = field(value, 2);
	if (typeof primary !== "boolean" || typeof positive !== "boolean" || typeof negative !== "boolean") return;
	return [primary, positive, negative];
}

/** Validate the observation before interpreting any bit, including a repeated false primary. */
function checkSide(plan: ProbePlan, side: ReviewSnapshotSide, observation: unknown): boolean | ProbeStop {
	if (!observation || typeof observation !== "object" || Array.isArray(observation)) return inconclusive("protocol");
	const status = field(observation, "status");
	if (status === "cancelled") return { kind: "cancelled" };
	if (
		field(observation, "side") !== side ||
		field(observation, "planDigest") !== plan.digest ||
		field(observation, "nonce") !== plan.nonces[side]
	)
		return inconclusive("protocol");

	switch (status) {
		case "success":
			break;
		case "timeout":
		case "limit":
			return inconclusive("budget");
		case "crash":
			return inconclusive("runtime");
		case "unavailable":
		case "unsupported":
		case "busy":
		case "budget":
		case "build":
		case "runtime":
		case "cleanup":
			return inconclusive(status);
		default:
			return inconclusive("protocol");
	}

	const rows = field(observation, "rows");
	if (Reflect.ownKeys(observation).length !== 5 || !Array.isArray(rows) || rows.length !== 2)
		return inconclusive("protocol");
	const first = readRow(field(rows, 0));
	const second = readRow(field(rows, 1));
	if (!first || !second) return inconclusive("protocol");
	if (first.some((bit, index) => bit !== second[index])) return { kind: "unstable", advisory: true };
	if (first[1] !== plan.recipe.positive.expected || first[2] !== plan.recipe.negative.expected) {
		return { kind: "control_failed", advisory: true };
	}
	return first[0];
}

/** Only a valid baseline exposes a head check. Capture the frozen plan and validated bit, not the caller's rows. */
export function checkProbeBase(
	plan: ProbePlan,
	observation: unknown,
): ProbeStop | { kind: "ready"; compareHead: (head: unknown) => ProbeComparison } {
	const base = checkSide(plan, "base", observation);
	if (typeof base !== "boolean") return base;
	if (base !== plan.recipe.primary.expected) return { kind: "baseline_failed", advisory: true };
	return {
		kind: "ready",
		compareHead(headObservation) {
			const head = checkSide(plan, "head", headObservation);
			if (typeof head !== "boolean") return head;
			return {
				kind: base === head ? "unchanged" : "difference",
				scope: plan.recipe.scope,
				primary: [base, head],
				controls: "stable",
				repeats: 2,
				advisory: true,
			};
		},
	};
}
