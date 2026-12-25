import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { posix, win32 } from "node:path";
import type { ProbePlan } from "../../src/core/review-probe/plan.ts";
import type { ProbeHost } from "../../src/core/review-probe/policy.ts";
import {
	type ProbeInputFile,
	type ProbePair,
	type ProbeRefusal,
	type ProbeRunner,
	probeOpenRecord,
} from "../../src/core/review-probe/runner.ts";
import type { ReviewSnapshotSide } from "../../src/core/review-snapshot.ts";

/** The approved subject of the synthetic Swift recipe. */
export const PROBE_SUBJECT_PATH = "Sources/ExampleKit/ProviderRecord.swift";

/** `ProviderRecord` spans lines 3-16 on both sides; only the guard on line 9 changes. */
const providerRecord = (pattern: string) => `import Foundation

struct ProviderRecord: Decodable {
    let provider: String

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let value = try container.decode(String.self, forKey: .provider)
        guard value.range(of: "${pattern}", options: .regularExpression) != nil else {
            throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "invalid provider"))
        }
        provider = value
    }

    enum CodingKeys: String, CodingKey { case provider }
}
`;
export const PROBE_SUBJECT_BASE = providerRecord("^[a-z]+(-[a-z]+)*$");
export const PROBE_SUBJECT_HEAD = providerRecord("^[a-z]+$");
/** A selector for the approved recipe and its whole declaration on both sides. */
export const PROBE_SELECTOR = {
	path: PROBE_SUBJECT_PATH,
	base: { startLine: 3, endLine: 16 },
	head: { startLine: 3, endLine: 16 },
	subject: "ProviderRecord",
	recipe: "swift-decode",
	fixture: "provider-id",
};

/** The absolute Git a test host trusts. Probe capture needs `--no-replace-objects` and `--no-lazy-fetch`. */
export const probeGitPath = execFileSync(process.platform === "win32" ? "where.exe" : "which", ["git"], {
	encoding: "utf8",
})
	.trim()
	.split(/\r?\n/)[0];
const version = spawnSync(probeGitPath, ["--no-replace-objects", "--no-lazy-fetch", "version"], { encoding: "utf8" });
export const supportsProbeGit = version.status === 0 && version.stdout.startsWith("git version ");

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

type Row = readonly [primary: boolean, positive: boolean, negative: boolean];

/** What the fake runner does. Tests may change it between calls. */
export interface FakeRunnerScript {
	refuse?: ProbeRefusal;
	/** Both repetitions of each side. Default: a valid baseline and a changed head primary. */
	rows: Record<ReviewSnapshotSide, readonly [Row, Row]>;
	/** Replace the observation of a side entirely, e.g. with a malformed one. */
	observe?: (side: ReviewSnapshotSide, plan: ProbePlan) => unknown;
	/** Called before a side replies; awaited, so a test can cancel the review here. */
	beforeReply?: (side: ReviewSnapshotSide) => Promise<void> | void;
	/** Never reply to this side until the signal aborts. */
	hang?: ReviewSnapshotSide;
	finishError?: boolean;
}

/** A scriptable stand-in for the isolated helper: no process, VM or file system access. */
export function fakeProbeRunner() {
	const script: FakeRunnerScript = {
		rows: {
			base: [
				[true, true, false],
				[true, true, false],
			],
			head: [
				[false, true, false],
				[false, true, false],
			],
		},
	};
	const log = {
		opens: [] as ProbePlan[],
		records: [] as ReturnType<typeof probeOpenRecord>[],
		runs: [] as { side: ReviewSnapshotSide; files: readonly ProbeInputFile[] }[],
		finishes: 0,
	};
	const runner: ProbeRunner = {
		async open(plan, signal, identity) {
			signal.throwIfAborted();
			log.opens.push(plan);
			log.records.push(probeOpenRecord(plan, identity));
			if (script.refuse) return { refused: script.refuse };
			const pair: ProbePair = {
				async run(side, files, sideSignal) {
					log.runs.push({ side, files });
					await script.beforeReply?.(side);
					if (script.hang === side) {
						await new Promise((_resolve, reject) => {
							if (sideSignal.aborted) reject(sideSignal.reason);
							sideSignal.addEventListener("abort", () => reject(sideSignal.reason), { once: true });
						});
					}
					sideSignal.throwIfAborted();
					if (script.observe) return script.observe(side, plan);
					return {
						status: "success",
						side,
						planDigest: plan.digest,
						nonce: plan.nonces[side],
						rows: script.rows[side].map((row) => [...row]),
					};
				},
				async finish() {
					log.finishes++;
					if (script.finishError) throw new Error("private cleanup detail");
				},
			};
			return pair;
		},
	};
	return { runner, script, log };
}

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
	const recipe = {
		...permission,
		approval: {
			path: PROBE_SUBJECT_PATH,
			subject: "ProviderRecord",
			recipe: permission.recipeId,
			fixture: permission.fixtureSetId,
			language: "swift" as const,
			generatedPaths: ["main.swift"],
			scope: "linux-slice" as const,
			support: [],
		},
		cases: {
			primary: { inputDigest: sha256('{"provider":"example-ci"}'), expected: true },
			positive: { inputDigest: sha256('{"provider":"local"}'), expected: true as const },
			negative: { inputDigest: sha256('{"provider":"bad name"}'), expected: false as const },
		},
		digests: Object.fromEntries(
			["pack", "image", "adapter", "recipe", "environment", "fixture", "dependencies", "limits"].map((key) => [
				key,
				sha256(`synthetic ${key}`),
			]),
		) as Record<
			"pack" | "image" | "adapter" | "recipe" | "environment" | "fixture" | "dependencies" | "limits",
			string
		>,
	};
	const policy = { version: 1, ...(windows ? { sid } : { uid: 501 }), projects: [project], packs: [pack] };
	const installed = structuredClone({ identity: pack, catalog: [recipe] });
	const decisions = new Map([[trust, true]]);
	const fake = fakeProbeRunner();
	const host: ProbeHost = {
		readPolicy: () => Buffer.from(JSON.stringify(policy)),
		principal: () => (windows ? { platform: "win32", sid } : { platform: "linux", uid: 501 }),
		directory,
		qualifiedPack: () => installed,
		now: () => Date.parse("2026-01-01T00:00:00Z"),
		decisions: () => decisions,
		git: () => probeGitPath,
		runner: () => fake.runner,
	};
	// `probes`, not `log`: the protocol fixture already names its conversation log `log`.
	return {
		host,
		policy,
		project,
		pack,
		installed,
		decisions,
		runner: fake.runner,
		script: fake.script,
		probes: fake.log,
	};
}
