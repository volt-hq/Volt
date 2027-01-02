import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	listBaseBranches,
	MAX_PULL_REQUEST_NUMBER,
	prepareReviewWorkflow,
	type ReviewTarget,
} from "../../../src/core/review.ts";
import { type ReviewSnapshot, resolveReviewSnapshot } from "../../../src/core/review-snapshot.ts";
import { createHarness, type Harness } from "../harness.ts";

const IDENTITY = {
	GIT_AUTHOR_NAME: "Review Test",
	GIT_AUTHOR_EMAIL: "review@example.test",
	GIT_COMMITTER_NAME: "Review Test",
	GIT_COMMITTER_EMAIL: "review@example.test",
};

/** The fixture and the reviews run many Git processes, which are slow to start on Windows. */
const TIMEOUT = 120_000;

let seedRoot: string;
let seedRepo: string;
let seedRemote: string;
let harness: Harness;
let remote: string;
/** One commit for each branch, so that the base commit of a review shows which one it used. */
let commits: Record<
	| "main"
	| "mainOnRemote"
	| "v1"
	| "v1Tag"
	| "v2"
	| "v2OnRemote"
	| "v2Tag"
	| "foo"
	| "kept"
	| "pruned"
	| "gone"
	| "left",
	string
>;

function git(cwd: string, args: string[], input?: string): string {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: { ...process.env, ...IDENTITY },
		input,
		stdio: "pipe",
	}).trim();
}

function repositoryGit(...args: string[]): string {
	return git(harness.tempDir, args);
}

function setRefs(cwd: string, refs: Record<string, string>): void {
	const lines = Object.entries(refs).map(([ref, commit]) => `create ${ref} ${commit}\n`);
	git(cwd, ["update-ref", "--stdin"], lines.join(""));
}

function resolve(target: ReviewTarget): ReturnType<typeof resolveReviewSnapshot> {
	return resolveReviewSnapshot(target, harness.tempDir, {
		maxCommitRefBytes: 1_024,
		maxPullRequestNumber: MAX_PULL_REQUEST_NUMBER,
	});
}

async function review(base: string): Promise<Pick<ReviewSnapshot, "branchBase"> & { baseCommit?: string }> {
	const snapshot = await resolve({ kind: "branch", base });
	if ("error" in snapshot) throw new Error(`${base}: ${snapshot.error}`);
	await snapshot.dispose();
	return { baseCommit: snapshot.identity.baseCommit, branchBase: snapshot.branchBase };
}

/** The message a review of `base` stops with, the same in the terminal and on a phone. */
async function expectStopped(base: string, message: string): Promise<void> {
	for (const sanitizeRemoteErrors of [false, true]) {
		await expect(
			prepareReviewWorkflow({
				target: { kind: "branch", base },
				cwd: harness.tempDir,
				settingsManager: harness.settingsManager,
				modelRegistry: harness.session.modelRegistry,
				currentModel: harness.getModel(),
				sanitizeRemoteErrors,
			}),
		).rejects.toThrow(new Error(message));
	}
}

beforeAll(() => {
	seedRoot = mkdtempSync(join(tmpdir(), "volt-review-1571-seed-"));
	seedRemote = join(seedRoot, "remote.git");
	seedRepo = join(seedRoot, "workspace");
	mkdirSync(seedRemote);
	mkdirSync(seedRepo);
	const seedGit = (...args: string[]): string => git(seedRepo, args);

	git(seedRemote, ["init", "--bare", "--initial-branch=main"]);
	seedGit("init", "--initial-branch=main");
	writeFileSync(join(seedRepo, "tracked.txt"), "before\n");
	seedGit("add", "tracked.txt");
	const tree = seedGit("write-tree");
	const root = seedGit("commit-tree", tree, "-m", "root");
	const commit = (name: string): string => seedGit("commit-tree", tree, "-p", root, "-m", name);
	commits = {
		main: commit("main"),
		mainOnRemote: commit("main on the remote"),
		v1: commit("v1.0"),
		v1Tag: commit("tag v1.0"),
		v2: commit("v2.0"),
		v2OnRemote: commit("v2.0 on the remote"),
		v2Tag: commit("tag v2.0"),
		foo: commit("origin/foo"),
		kept: commit("kept"),
		pruned: commit("pruned"),
		gone: commit("gone"),
		left: commit("left"),
	};
	// No offered name is HEAD: it is detached on a change of its own.
	writeFileSync(join(seedRepo, "tracked.txt"), "after\n");
	seedGit("add", "tracked.txt");
	const head = seedGit("commit-tree", seedGit("write-tree"), "-p", root, "-m", "change");
	seedGit("update-ref", "--no-deref", "HEAD", head);

	seedGit(
		"push",
		seedRemote,
		`${commits.mainOnRemote}:refs/heads/main`,
		`${commits.v2OnRemote}:refs/heads/v2.0`,
		`${commits.kept}:refs/heads/kept`,
		`${commits.pruned}:refs/heads/pruned`,
		`${commits.gone}:refs/heads/gone`,
	);
	seedGit("remote", "add", "origin", seedRemote);
	setRefs(seedRepo, {
		"refs/heads/main": commits.main,
		"refs/remotes/origin/main": commits.main,
		"refs/heads/v1.0": commits.v1,
		"refs/tags/v1.0": commits.v1Tag,
		"refs/heads/v2.0": commits.v2,
		"refs/tags/v2.0": commits.v2Tag,
		"refs/remotes/origin/v2.0": commits.v2,
		"refs/heads/origin/foo": commits.foo,
		"refs/heads/kept": commits.kept,
		"refs/remotes/origin/kept": commits.kept,
		"refs/heads/pruned": commits.pruned,
		"refs/remotes/origin/gone": commits.gone,
		"refs/remotes/old/left": commits.left,
	});
	for (const branch of ["main", "v2.0", "kept", "pruned"]) {
		seedGit("config", `branch.${branch}.remote`, "origin");
		seedGit("config", `branch.${branch}.merge`, `refs/heads/${branch}`);
	}
	for (const branch of ["kept", "pruned", "gone"]) git(seedRemote, ["update-ref", "-d", `refs/heads/${branch}`]);
}, TIMEOUT);

afterAll(() => {
	if (seedRoot) rmSync(seedRoot, { recursive: true, force: true });
});

beforeEach(async () => {
	harness = await createHarness({ settings: { lsp: { enabled: false } } });
	remote = mkdtempSync(join(tmpdir(), "volt-review-remote-"));
	cpSync(seedRemote, remote, { recursive: true, force: false, errorOnExist: true });
	cpSync(join(seedRepo, ".git"), join(harness.tempDir, ".git"), {
		recursive: true,
		force: false,
		errorOnExist: true,
	});
	copyFileSync(join(seedRepo, "tracked.txt"), join(harness.tempDir, "tracked.txt"));
	repositoryGit("remote", "set-url", "origin", remote);
}, TIMEOUT);

afterEach(async () => {
	vi.unstubAllEnvs();
	await harness.cleanup();
	rmSync(remote, { recursive: true, force: true });
});

describe("#1571 offered base branches", { timeout: TIMEOUT }, () => {
	it("reviews against the branch that shares its name with a tag", async () => {
		const local = { baseCommit: commits.v1, branchBase: { kind: "local", ref: "refs/heads/v1.0" } };
		expect(await review("v1.0")).toEqual(local);
		expect(await review("heads/v1.0")).toEqual(local);

		const refreshed = {
			baseCommit: commits.v2OnRemote,
			branchBase: { kind: "remote", remote: "origin", remoteRef: "refs/heads/v2.0" },
		};
		expect(await review("v2.0")).toEqual(refreshed);
		expect(await review("heads/v2.0")).toEqual(refreshed);
	});

	it("reviews against a local branch named like a remote's", async () => {
		expect(await review("origin/foo")).toEqual({
			baseCommit: commits.foo,
			branchBase: { kind: "local", ref: "refs/heads/origin/foo" },
		});
	});

	it("names this checkout's copy of a branch the remote no longer has", async () => {
		for (const [base, branch, ref, commit] of [
			["kept", "kept", "refs/heads/kept", commits.kept],
			["pruned", "pruned", "refs/heads/pruned", commits.pruned],
			["origin/gone", "gone", "refs/remotes/origin/gone", commits.gone],
		]) {
			await expectStopped(
				base,
				`origin has no branch "${branch}". To review against this checkout's copy, use ${ref}.`,
			);
			expect((await review(ref)).baseCommit).toBe(commit);
		}
		// Its tracking ref was pruned, so there is no copy under that name.
		await expectStopped("origin/pruned", 'origin has no branch "pruned".');
	});

	it("names the ref a removed remote left behind", async () => {
		repositoryGit("config", "--remove-section", "remote.origin");
		expect(repositoryGit("remote")).toBe("");
		await expectStopped(
			"origin/gone",
			'No remote is configured for "origin/gone". To review against this checkout\'s copy, use refs/remotes/origin/gone.',
		);
		expect((await review("refs/remotes/origin/gone")).baseCommit).toBe(commits.gone);
	});

	it("says that the stored base of a rerun is gone from its remote", async () => {
		const { baseCommit, branchBase } = await review("origin/main");
		expect(baseCommit).toBe(commits.mainOnRemote);
		if (!branchBase) throw new Error("Expected a stored branch base");

		git(remote, ["update-ref", "-d", "refs/heads/main"]);
		const withCopy =
			'origin has no branch "main". To review against this checkout\'s copy, use refs/remotes/origin/main.';
		expect(await resolve({ kind: "branch", branchBase })).toEqual({ error: withCopy, remoteError: withCopy });

		repositoryGit("update-ref", "-d", "refs/remotes/origin/main");
		const withoutCopy = 'origin has no branch "main".';
		expect(await resolve({ kind: "branch", branchBase })).toEqual({ error: withoutCopy, remoteError: withoutCopy });
	});

	it("reviews every offered name against its branch, or names a ref that does", async () => {
		const offered: Array<{ name: string; commit: string; stops?: true }> = [
			{ name: "main", commit: commits.mainOnRemote },
			{ name: "heads/v1.0", commit: commits.v1 },
			{ name: "heads/v2.0", commit: commits.v2OnRemote },
			{ name: "kept", commit: commits.kept, stops: true },
			{ name: "origin/foo", commit: commits.foo },
			{ name: "pruned", commit: commits.pruned, stops: true },
			{ name: "old/left", commit: commits.left, stops: true },
			{ name: "origin/gone", commit: commits.gone, stops: true },
		];
		const refs = repositoryGit("for-each-ref");
		expect(await listBaseBranches(harness.tempDir)).toEqual(offered.map(({ name }) => name));

		for (const { name, commit, stops } of offered) {
			let base = name;
			if (stops) {
				const stopped = await resolve({ kind: "branch", base });
				if (!("error" in stopped)) throw new Error(`${name} was reviewed`);
				expect(stopped.remoteError, name).toBe(stopped.error);
				base = / use (refs\/\S+)\.$/.exec(stopped.error)?.[1] ?? "";
				expect(base, `${name}: ${stopped.error}`).not.toBe("");
				repositoryGit("show-ref", "--verify", base);
			}
			expect((await review(base)).baseCommit, name).toBe(commit);
		}

		expect(repositoryGit("for-each-ref")).toBe(refs);
		expect(existsSync(join(harness.tempDir, ".git", "FETCH_HEAD"))).toBe(false);
	});

	it("asks the remote once for a branch it does not have", async () => {
		const trace = join(remote, "trace.log");
		vi.stubEnv("GIT_TRACE", trace);
		const stopped = await resolve({ kind: "branch", base: "kept" });
		vi.unstubAllEnvs();

		expect(stopped).toMatchObject({ error: expect.stringContaining("use refs/heads/kept.") });
		const commands = readFileSync(trace, "utf8")
			.split(/\r?\n/)
			.filter((line) => /built-in: git (?:fetch|ls-remote)\b/.test(line));
		expect(commands).toHaveLength(1);
		expect(commands[0]).toContain("git fetch");
	});
});
