import type { Buffer } from "node:buffer";
import type { ReviewSnapshotSide } from "../review-snapshot.ts";
import type { ProbeObservation } from "./compare.ts";
import type { ProbeOpenRecord } from "./frames.ts";
import type { ProbeApproval, ProbeFile } from "./layout.ts";
import type { ProbePlan, ProbePlanInput } from "./plan.ts";
import type { ProbePermission } from "./policy.ts";

/** Pins the pack supplies. The policy and both input bundles are pinned by the host at plan time. */
export type ProbeRecipeDigests = Readonly<Omit<ProbePlanInput["digests"], "policy" | "baseInput" | "headInput">>;

/** One operator-reviewed recipe of a qualified pack. Data only: never from the model or the reviewed tree. */
export interface ProbeRecipe extends ProbePermission {
	/** Binds the recipe and fixture to one path and subject. Its recipe and fixture equal the permission's. */
	readonly approval: ProbeApproval;
	readonly cases: Pick<ProbePlanInput["recipe"], "primary" | "positive" | "negative">;
	readonly digests: ProbeRecipeDigests;
}

/** A verified side bundle from the snapshot export. */
export type ProbeInputFile = Readonly<Pick<ProbeFile, "path" | "role" | "oid"> & { sha256: string; content: Buffer }>;

export type ProbeRefusal = "unavailable" | "busy" | "budget";

/** No helper text or transport errors. A cleanup failure can supersede a bounded earlier cause. */
export class ProbeRunnerFailure extends Error {
	readonly reason: "timeout" | "protocol" | "cleanup";
	readonly initiatedBy: Exclude<ProbeObservation["status"], "success" | "cancelled">;

	constructor(reason: ProbeRunnerFailure["reason"], initiatedBy: ProbeRunnerFailure["initiatedBy"] = reason) {
		super(`Review probe ${reason}.`);
		this.reason = reason;
		this.initiatedBy = initiatedBy;
	}
}

/** One admitted pair. The host sends the head only after it accepted the baseline. */
export interface ProbePair {
	/** Resolve only after this side's guest has stopped and been reclaimed. The host validates the value. */
	run(side: ReviewSnapshotSide, files: readonly ProbeInputFile[], signal: AbortSignal): Promise<unknown>;
	/** Release the pair. Called exactly once, after the last side or after a refused baseline. */
	finish(): Promise<void>;
}

/** Host-only binding of the selected grant. Never supplied by the selector. */
export type ProbeOpenIdentity = Pick<ProbeOpenRecord, "principal" | "projectId" | "packId">;

export function probeOpenRecord(plan: ProbePlan, identity: ProbeOpenIdentity): ProbeOpenRecord {
	return Object.freeze({
		principal: identity.principal,
		projectId: identity.projectId,
		packId: identity.packId,
		policyDigest: plan.digests.policy,
		planDigest: plan.digest,
		nonces: plan.nonces,
		recipeId: plan.recipe.id,
		fixtureSetId: plan.recipe.fixture,
	});
}

/** The isolated executor. Absent on every production host until an operator installs a qualified runner. */
export interface ProbeRunner {
	open(
		plan: ProbePlan,
		signal: AbortSignal,
		identity: ProbeOpenIdentity,
	): Promise<ProbePair | { readonly refused: ProbeRefusal }>;
}
