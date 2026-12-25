import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";
import { REVIEW_PATH_MAX_LENGTH, reviewPathBytes } from "../review-path.ts";
import type { ReviewSnapshotIdentity, ReviewSnapshotLineRange, ReviewSnapshotSide } from "../review-snapshot.ts";

/** The selector names a host recipe. It never supplies inputs or expected results. */
export interface ProbeSelector {
	readonly path: string;
	readonly base: Readonly<ReviewSnapshotLineRange>;
	readonly head: Readonly<ReviewSnapshotLineRange>;
	readonly subject: string;
	readonly recipe: string;
	readonly fixture: string;
}

interface ProbeCase<Expected extends boolean> {
	/** SHA-256 of the actual case input bytes, not the case name. */
	readonly inputDigest: string;
	readonly expected: Expected;
}

// The host supplies these pins, including the build profile and each side's complete input bundle.
const pins = [
	"policy",
	"pack",
	"image",
	"adapter",
	"recipe",
	"environment",
	"fixture",
	"dependencies",
	"limits",
	"baseInput",
	"headInput",
] as const;

export interface ProbePlanInput {
	readonly selector: ProbeSelector;
	readonly runId: string;
	readonly round: number;
	readonly passId: number;
	readonly trustedRoot: string;
	readonly hunkId: string;
	readonly snapshot: Readonly<
		Pick<ReviewSnapshotIdentity, "baseTree" | "headTree" | "baseCommit" | "mergeBaseCommit" | "headCommit">
	>;
	readonly baseBlob: string;
	readonly headBlob: string;
	readonly digests: Readonly<Record<(typeof pins)[number], string>>;
	readonly recipe: {
		readonly id: string;
		readonly fixture: string;
		readonly scope: "linux-slice" | "darwin-product";
		readonly primary: ProbeCase<boolean>;
		readonly positive: ProbeCase<true>;
		readonly negative: ProbeCase<false>;
	};
}

export interface ProbePlan extends ProbePlanInput {
	readonly digest: string;
	readonly nonces: Readonly<Record<ReviewSnapshotSide, string>>;
}

function requirePlan(valid: boolean): asserts valid {
	if (!valid) throw new Error("Invalid review probe plan.");
}

function requireFields(value: object, fields: readonly string[]) {
	requirePlan(Reflect.ownKeys(value).length === fields.length && fields.every((key) => Object.hasOwn(value, key)));
}

function isDigest(value: string) {
	return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function freezeRange(range: Readonly<ReviewSnapshotLineRange>) {
	requireFields(range, ["startLine", "endLine"]);
	const { startLine, endLine } = range;
	requirePlan(Number.isSafeInteger(startLine) && Number.isSafeInteger(endLine));
	requirePlan(startLine > 0 && startLine <= endLine);
	return Object.freeze({ startLine, endLine });
}

function freezeCase<T extends boolean>({ inputDigest, expected }: ProbeCase<T>) {
	requirePlan(isDigest(inputDigest) && typeof expected === "boolean");
	return Object.freeze({ inputDigest, expected });
}

/** Copy host-owned data before results arrive. Nonces identify a single attempt, not the recipe or its inputs. */
export function createProbePlan(input: ProbePlanInput): ProbePlan {
	const { runId, round, passId, trustedRoot, hunkId, baseBlob, headBlob } = input;
	requirePlan(Number.isSafeInteger(round) && round > 0 && Number.isSafeInteger(passId) && passId > 0);
	for (const id of [runId, trustedRoot, hunkId]) {
		requirePlan(typeof id === "string" && id.length > 0 && id.isWellFormed() && !id.includes("\0"));
	}

	requireFields(input.selector, ["path", "subject", "recipe", "fixture", "base", "head"]);
	const { path, subject, recipe: id, fixture } = input.selector;
	requirePlan(typeof path === "string" && path.length <= REVIEW_PATH_MAX_LENGTH);
	reviewPathBytes(path);
	requirePlan(typeof subject === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,79}$/.test(subject));
	for (const name of [id, fixture]) requirePlan(typeof name === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(name));
	const base = freezeRange(input.selector.base);
	const head = freezeRange(input.selector.head);
	const selector = Object.freeze({ path, subject, recipe: id, fixture, base, head });

	const { scope } = input.recipe;
	requirePlan(id === input.recipe.id && fixture === input.recipe.fixture);
	requirePlan(scope === "linux-slice" || scope === "darwin-product");
	const primary = freezeCase(input.recipe.primary);
	const positive = freezeCase(input.recipe.positive);
	const negative = freezeCase(input.recipe.negative);
	requirePlan(positive.expected === true && negative.expected === false);
	requirePlan(new Set([primary.inputDigest, positive.inputDigest, negative.inputDigest]).size === 3);
	const recipe = Object.freeze({ id, fixture, scope, primary, positive, negative });

	const { baseTree, headTree, baseCommit, mergeBaseCommit, headCommit } = input.snapshot;
	const snapshot = Object.freeze({ baseTree, headTree, baseCommit, mergeBaseCommit, headCommit });
	const commits = [baseCommit, mergeBaseCommit, headCommit];
	for (const oid of [baseTree, headTree, baseBlob, headBlob, ...commits.filter((value) => value !== undefined)]) {
		requirePlan(
			typeof oid === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid) && oid.length === baseTree.length,
		);
	}
	const digests = Object.freeze({ ...input.digests });
	requireFields(digests, pins);
	for (const key of pins) requirePlan(isDigest(digests[key]));

	// Fixed field order, with an empty slot for each absent commit. Prefix UTF-8 byte counts, not JS string lengths.
	const hash = createHash("sha256");
	const length = Buffer.alloc(4);
	for (const value of [
		runId,
		round,
		passId,
		trustedRoot,
		hunkId,
		baseTree,
		headTree,
		baseCommit ?? "",
		mergeBaseCommit ?? "",
		headCommit ?? "",
		path,
		subject,
		baseBlob,
		base.startLine,
		base.endLine,
		headBlob,
		head.startLine,
		head.endLine,
		id,
		fixture,
		scope,
		primary.inputDigest,
		primary.expected,
		positive.inputDigest,
		positive.expected,
		negative.inputDigest,
		negative.expected,
		...pins.map((key) => digests[key]),
	]) {
		const bytes = Buffer.from(String(value));
		length.writeUInt32BE(bytes.length);
		hash.update(length).update(bytes);
	}
	const baseNonce = randomBytes(16).toString("hex");
	const headNonce = randomBytes(16).toString("hex");
	requirePlan(baseNonce !== headNonce);
	return Object.freeze({
		selector,
		runId,
		round,
		passId,
		trustedRoot,
		hunkId,
		snapshot,
		baseBlob,
		headBlob,
		digests,
		recipe,
		digest: hash.digest("hex"),
		nonces: Object.freeze({ base: baseNonce, head: headNonce }),
	});
}
