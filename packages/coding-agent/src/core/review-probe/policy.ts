import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";
import type { ProbeOpenIdentity, ProbeRecipe, ProbeRunner } from "./runner.ts";

const closed = { additionalProperties: false };
const id = Type.String({ pattern: "^[A-Za-z0-9_-]{1,80}$" });
const volume = Type.String({ pattern: "^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$" });
const directory = Type.Object(
	{ path: Type.String(), volume, fileId: Type.String({ pattern: "^[a-fA-F0-9]{1,32}$" }) },
	closed,
);
const permission = Type.Object({ packId: id, recipeId: id, fixtureSetId: id }, closed);
const project = Type.Object(
	{
		projectId: id,
		root: directory,
		trust: directory,
		allowLocal: Type.Boolean(),
		allowRemote: Type.Boolean(),
		allow: Type.Array(permission),
	},
	closed,
);
const jobs = Type.Object(
	{ root: Type.String(), volume, capacityBytes: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) },
	closed,
);
const pack = Type.Object(
	{
		packId: id,
		manifestSha256: Type.String({ pattern: "^[0-9a-f]{64}$" }),
		expires: Type.String(),
		volume,
		installRoot: Type.String(),
		jobs: Type.Optional(jobs),
	},
	closed,
);
const fields = { version: Type.Literal(1), projects: Type.Array(project), packs: Type.Array(pack) };
const schema = Type.Union([
	Type.Object({ ...fields, uid: Type.Integer({ minimum: 1, maximum: 4294967294 }) }, closed),
	Type.Object({ ...fields, sid: Type.String({ pattern: "^S-1-5-21(?:-(?:0|[1-9][0-9]{0,9})){4}$" }) }, closed),
]);

type Directory = Static<typeof directory>;
export type ProbePermission = Readonly<Static<typeof permission>>;
type Pack = Static<typeof pack>;

/** Host-only observations. No production reader until operator installation and qualification exist. */
export interface ProbeHost {
	readPolicy(): Uint8Array | undefined;
	principal(): { platform: "linux" | "darwin"; uid: number } | { platform: "win32"; sid: string };
	directory(path: string): Directory | undefined;
	/** Actual verified manifest, installation and eligible catalog, never derived from the policy. */
	qualifiedPack(packId: string): { identity: Pack; catalog: readonly ProbeRecipe[] } | undefined;
	now(): number;
	decisions(): ReadonlyMap<string, boolean>;
	/** Host-owned absolute Git executable for a probe-eligible capture. */
	git(): string | undefined;
	/** The isolated executor. No production host supplies one. */
	runner(): ProbeRunner | undefined;
}

export type ProbeGrant = ProbeRecipe & { readonly manifestSha256: string };

export interface ProbePolicy {
	readonly principal: ProbeOpenIdentity["principal"];
	readonly platform: ReturnType<ProbeHost["principal"]>["platform"];
	readonly digest: string;
	readonly projectId: string;
	readonly root: Readonly<Directory>;
	readonly trust: Readonly<Directory>;
	readonly permissions: readonly ProbeGrant[];
}

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const field of Object.values(value)) deepFreeze(field);
		Object.freeze(value);
	}
	return value;
}

/** JSON.parse validates syntax but drops duplicate keys. Each colon outside strings must correspond
 * to one surviving object member, even when the keys have different escape spellings. All policy
 * numbers are unsigned integers; reject floats/exponents before rounding can change a pin. */
function parsePolicy(bytes: Uint8Array) {
	const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	let members = 0;
	const value: unknown = JSON.parse(raw, (_key, field: unknown) => {
		if (field && typeof field === "object" && !Array.isArray(field)) members += Object.keys(field).length;
		return field;
	});
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] === '"') {
			while (++i < raw.length && raw[i] !== '"') if (raw[i] === "\\") i++;
		} else if (raw[i] === ":") members--;
		else if (/[0-9]/.test(raw[i])) {
			while (i + 1 < raw.length && /[0-9]/.test(raw[i + 1])) i++;
			if (/[.eE]/.test(raw[i + 1] ?? "")) return;
		} else if (raw[i] === "-") return;
	}
	if (members === 0 && Check(schema, value)) return value;
}

/** Git for Windows reports forward slashes. Match only separators, never resolve aliases in a pin. */
export function probeCheckoutRoot(root: string, platform: ProbePolicy["platform"]): string {
	return platform === "win32" ? root.replaceAll("/", "\\") : root;
}

/** Resolve one complete allowlist. Missing facts, conflicting bindings or a stale pack never grant a subset. */
export function resolveProbePolicy(
	host: ProbeHost,
	origin: "local" | "remote",
	snapshotRoot: string,
	trust: string,
): ProbePolicy | undefined {
	try {
		const input = host.readPolicy();
		if (!input || input.byteLength > 64 * 1024) return;
		const bytes = Uint8Array.from(input);
		const policy = parsePolicy(bytes);
		if (!policy) return;
		const principal = host.principal();
		if (principal.platform === "win32") {
			if (
				!("sid" in policy) ||
				policy.sid !== principal.sid ||
				policy.sid
					.split("-")
					.slice(4)
					.some((n) => Number(n) > 0xffffffff)
			)
				return;
		} else if (
			(principal.platform !== "linux" && principal.platform !== "darwin") ||
			!("uid" in policy) ||
			policy.uid !== principal.uid
		)
			return;
		const paths = principal.platform === "win32" ? win32 : posix;
		const canonical = (path: string) =>
			path.isWellFormed() && !/[\0*?]/.test(path) && paths.isAbsolute(path) && paths.resolve(path) === path;
		const packs = new Map<string, Pack>();
		for (const item of policy.packs) {
			if (packs.has(item.packId) || !canonical(item.installRoot)) return;
			if (principal.platform !== "linux" && !item.jobs) return;
			if (item.jobs && (!canonical(item.jobs.root) || item.jobs.root === item.installRoot)) return;
			if (new Date(item.expires).toISOString() !== item.expires.replace(/(T\d\d:\d\d:\d\d)Z$/, "$1.000Z")) return;
			packs.set(item.packId, item);
		}
		const projects = new Set<string>();
		const bindings = new Set<string>();
		for (const item of policy.projects) {
			const key = JSON.stringify([item.root.path, item.trust.path]);
			if (
				projects.has(item.projectId) ||
				bindings.has(key) ||
				!canonical(item.root.path) ||
				!canonical(item.trust.path)
			)
				return;
			projects.add(item.projectId);
			bindings.add(key);
			// The verifier will select by recipe and fixture, not by pack.
			const pairs = new Set<string>();
			for (const choice of item.allow) {
				const pair = `${choice.recipeId}:${choice.fixtureSetId}`;
				if (!packs.has(choice.packId) || pairs.has(pair)) return;
				pairs.add(pair);
			}
		}
		const root = probeCheckoutRoot(snapshotRoot, principal.platform);
		const match = policy.projects.find((item) => item.root.path === root && item.trust.path === trust);
		if (!match?.allow.length || !(origin === "local" ? match.allowLocal : origin === "remote" && match.allowRemote))
			return;
		if (
			!isDeepStrictEqual(host.directory(root), match.root) ||
			!isDeepStrictEqual(host.directory(trust), match.trust)
		)
			return;
		const verified = new Map<string, ReturnType<ProbeHost["qualifiedPack"]>>();
		let expires = Infinity;
		const permissions = [];
		for (const choice of match.allow) {
			const pin = packs.get(choice.packId);
			const installed = verified.get(choice.packId) ?? host.qualifiedPack(choice.packId);
			if (!pin || !installed || !isDeepStrictEqual(installed.identity, pin)) return;
			verified.set(choice.packId, installed);
			expires = Math.min(expires, Date.parse(pin.expires));
			const recipes = installed.catalog.filter(
				(candidate) =>
					candidate.packId === choice.packId &&
					candidate.recipeId === choice.recipeId &&
					candidate.fixtureSetId === choice.fixtureSetId,
			);
			if (recipes.length !== 1) return;
			// Copy the host's descriptor once. The verifier sees and plans against this frozen copy only.
			const grant: ProbeGrant = deepFreeze({ ...structuredClone(recipes[0]), manifestSha256: pin.manifestSha256 });
			if (grant.approval.recipe !== choice.recipeId || grant.approval.fixture !== choice.fixtureSetId) return;
			permissions.push(grant);
		}
		const now = host.now();
		if (!Number.isSafeInteger(now) || now < 0 || now >= expires) return;
		return Object.freeze({
			platform: principal.platform,
			principal: Object.freeze("uid" in policy ? { uid: policy.uid } : { sid: policy.sid }),
			digest: createHash("sha256").update(bytes).digest("hex"),
			projectId: match.projectId,
			root: Object.freeze(match.root),
			trust: Object.freeze(match.trust),
			permissions: Object.freeze(permissions),
		});
	} catch {
		// Unavailable is normal. Never surface operator policy, paths or reader failures in a review.
		return undefined;
	}
}
