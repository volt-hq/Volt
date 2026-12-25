import { describe, expect, it } from "vitest";
import { resolveProbePolicy } from "../src/core/review-probe/policy.ts";
import { probeHost } from "./utilities/probe-host.ts";

const root = "/work/checkout";
const trust = "/projects/original";

describe("native review host policy", () => {
	it("binds the exact tuple, separate consent and directory identities without sharing mutable pins", () => {
		const { host, project, installed } = probeHost(root, trust);
		const policy = resolveProbePolicy(host, "local", root, trust);
		expect(policy?.principal).toEqual({ uid: 501 });
		expect(Object.isFrozen(policy?.principal)).toBe(true);
		expect(policy?.permissions).toEqual([
			{ ...installed.catalog[0], ...project.allow[0], manifestSha256: installed.identity.manifestSha256 },
		]);
		expect(resolveProbePolicy(host, "remote", root, trust)).toBeUndefined();
		expect(resolveProbePolicy(host, "local", `${root}/src`, trust)).toBeUndefined();
		expect(resolveProbePolicy(host, "local", root, root)).toBeUndefined();
		project.allowRemote = true;
		project.allowLocal = false;
		expect(resolveProbePolicy(host, "remote", root, trust)?.digest).not.toBe(policy?.digest);
		expect(resolveProbePolicy(host, "remote", root, trust)).toBeDefined();
		expect(resolveProbePolicy(host, "local", root, trust)).toBeUndefined();
		project.root.fileId = "f";
		installed.catalog[0].recipeId = "changed";
		expect(policy?.root.fileId).toBe("1");
		installed.catalog[0].approval.subject = "Changed";
		expect(policy?.permissions[0].recipeId).toBe("swift-decode");
		expect(policy?.permissions[0].approval.subject).toBe("ProviderRecord");
		expect(Object.isFrozen(policy?.permissions[0])).toBe(true);
		expect(Object.isFrozen(policy?.permissions[0].approval)).toBe(true);
		expect(Object.isFrozen(policy?.permissions[0].cases.primary)).toBe(true);
	});

	it("matches Git's Windows checkout spelling without relaxing the native pins", () => {
		const checkout = "C:\\work\\checkout";
		const workspace = "C:\\projects\\original";
		const { host, project } = probeHost(checkout, workspace);
		const gitRoot = "C:/work/checkout";
		const admitted = resolveProbePolicy(host, "local", checkout, workspace);
		expect(admitted?.platform).toBe("win32");
		expect(admitted?.principal).toEqual({ sid: "S-1-5-21-1-2-3-1001" });
		expect(Object.isFrozen(admitted?.principal)).toBe(true);
		expect(resolveProbePolicy(host, "local", gitRoot, workspace)?.root).toEqual(project.root);
		expect(resolveProbePolicy(host, "local", "C:/other/../work/checkout", workspace)).toBeUndefined();
		project.root.fileId = "3";
		expect(resolveProbePolicy(host, "local", gitRoot, workspace)).toBeUndefined();
	});

	it("requires the verified writable jobs pin on Darwin", () => {
		const { host, policy, installed, pack } = probeHost(root, trust);
		host.principal = () => ({ platform: "darwin", uid: 501 });
		expect(resolveProbePolicy(host, "local", root, trust)).toBeUndefined();
		const jobs = { root: "/jobs", volume: pack.volume, capacityBytes: 4096 };
		host.readPolicy = () => Buffer.from(JSON.stringify({ ...policy, packs: [{ ...pack, jobs }] }));
		expect(resolveProbePolicy(host, "local", root, trust)).toBeUndefined();
		host.qualifiedPack = () => ({ ...installed, identity: { ...pack, jobs } });
		expect(resolveProbePolicy(host, "local", root, trust)).toBeDefined();
	});

	const bad: [string, (fixture: ReturnType<typeof probeHost>) => void][] = [
		[
			"absent",
			({ host }) => {
				host.readPolicy = () => undefined;
			},
		],
		[
			"read error",
			({ host }) => {
				host.readPolicy = () => {
					throw new Error("private");
				};
			},
		],
		[
			"invalid utf8",
			({ host }) => {
				host.readPolicy = () => Buffer.from([255]);
			},
		],
		[
			"wrong user",
			({ host }) => {
				host.principal = () => ({ platform: "linux", uid: 502 });
			},
		],
		[
			"unregistered",
			({ policy }) => {
				policy.projects = [];
			},
		],
		[
			"wrong volume",
			({ project }) => {
				project.trust.volume = "1c88b477-da75-4c00-b876-cb25d3c54841";
			},
		],
		[
			"changed file id",
			({ project }) => {
				project.root.fileId = "3";
			},
		],
		[
			"ambiguous project",
			({ policy, project }) => {
				policy.projects.push({ ...project, projectId: "other" });
			},
		],
		[
			"duplicate pack",
			({ policy, pack }) => {
				policy.packs.push(pack);
			},
		],
		[
			"duplicate selector",
			({ project }) => {
				project.allow.push({ ...project.allow[0] });
			},
		],
		[
			"missing pack",
			({ host }) => {
				host.qualifiedPack = () => undefined;
			},
		],
		[
			"undeclared pack",
			({ project }) => {
				project.allow[0].packId = "other";
			},
		],
		[
			"unknown recipe",
			({ project }) => {
				project.allow[0].recipeId = "other";
			},
		],
		[
			"unknown fixture",
			({ project }) => {
				project.allow[0].fixtureSetId = "other";
			},
		],
		[
			"duplicate catalog recipe",
			({ installed }) => {
				installed.catalog.push(structuredClone(installed.catalog[0]));
			},
		],
		[
			"approval for another recipe",
			({ installed }) => {
				installed.catalog[0].approval.recipe = "other";
			},
		],
		[
			"approval for another fixture",
			({ installed }) => {
				installed.catalog[0].approval.fixture = "other";
			},
		],
		[
			"empty grant",
			({ project }) => {
				project.allow = [];
			},
		],
		[
			"changed manifest",
			({ installed }) => {
				installed.identity.manifestSha256 = "b".repeat(64);
			},
		],
		[
			"relocated pack",
			({ installed }) => {
				installed.identity.installRoot = "/other";
			},
		],
		[
			"expired",
			({ host, pack }) => {
				host.now = () => Date.parse(pack.expires);
			},
		],
		[
			"invalid expiry",
			({ installed, pack }) => {
				installed.identity.expires = pack.expires = "2030-02-31T00:00:00Z";
			},
		],
	];
	it.each(bad)("denies %s", (_name, change) => {
		const fixture = probeHost(root, trust);
		change(fixture);
		expect(resolveProbePolicy(fixture.host, "local", root, trust)).toBeUndefined();
	});

	it.each(['"extra":1,', '"uid":99,', '"u\\u0069d":501,', '"uid":501.00000000000000001,'])(
		"rejects unknown and overwritten members: %s",
		(field) => {
			const { host, policy } = probeHost(root, trust);
			host.readPolicy = () => Buffer.from(JSON.stringify(policy).replace("{", `{${field}`));
			expect(resolveProbePolicy(host, "local", root, trust)).toBeUndefined();
		},
	);
	it("counts bytes, rejects nested duplicate keys, and does not coerce consent", () => {
		const { host, policy } = probeHost(root, trust);
		const raw = JSON.stringify(policy);
		for (const bytes of [
			raw.padEnd(65537),
			raw.replace('"allowLocal":true', '"allowLocal":"true"'),
			raw.replace('"allowLocal":true', '"allowLocal":false,"allowLocal":true'),
			raw.replace('"uid":501', '"uid":501.000000000000001'),
		]) {
			host.readPolicy = () => Buffer.from(bytes);
			expect(resolveProbePolicy(host, "local", root, trust)).toBeUndefined();
		}
	});
});
