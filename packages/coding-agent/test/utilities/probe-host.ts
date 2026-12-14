import { posix, win32 } from "node:path";
import type { ProbeHost } from "../../src/core/review-probe/policy.ts";

export function probeHost(root: string, trust = root) {
	// Policy tests also use synthetic POSIX roots on Windows.
	const windows = win32.isAbsolute(root) && !posix.isAbsolute(root);
	const sid = "S-1-5-21-1-2-3-1001";
	const volume = "0c88b477-da75-4c00-b876-cb25d3c54841";
	const directory = (path: string) => ({ path, volume, fileId: path === root ? "1" : "2" });
	const permission = { packId: "portable", recipeId: "swift-decode", fixtureSetId: "provider-id" };
	const pack = {
		packId: permission.packId,
		manifestSha256: "a".repeat(64),
		expires: "2030-01-01T00:00:00Z",
		volume,
		installRoot: windows ? "C:\\packs\\portable" : "/packs/portable",
		...(windows ? { jobs: { root: "C:\\jobs", volume, capacityBytes: 4096 } } : {}),
	};
	const project = {
		projectId: "volt",
		root: directory(root),
		trust: directory(trust),
		allowLocal: true,
		allowRemote: false,
		allow: [permission],
	};
	const policy = { version: 1, ...(windows ? { sid } : { uid: 501 }), projects: [project], packs: [pack] };
	const installed = structuredClone({ identity: pack, catalog: [permission] });
	const decisions = new Map([[trust, true]]);
	const host: ProbeHost = {
		readPolicy: () => Buffer.from(JSON.stringify(policy)),
		principal: () => (windows ? { platform: "win32", sid } : { platform: "linux", uid: 501 }),
		directory,
		qualifiedPack: () => installed,
		now: () => Date.parse("2026-01-01T00:00:00Z"),
		decisions: () => decisions,
	};
	return { host, policy, project, pack, installed, decisions };
}
