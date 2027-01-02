import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import * as github from "../src/core/code-host/github-cli.ts";
import * as githubDiscovery from "../src/core/code-host/github-cli-discovery.ts";
import { probeBatch } from "../src/core/review-probe/blobs.ts";
import { type ProbeApproval, prepareProbeInputs } from "../src/core/review-probe/layout.ts";
import { ProbeVerification } from "../src/core/review-probe/verification.ts";
import {
	exportReviewProbeInputs,
	isReviewProbeEligible,
	type ResolveReviewSnapshotOptions,
	type ReviewSnapshot,
	type ReviewTarget,
	resolveReviewSnapshot,
} from "../src/core/review-snapshot.ts";
import { createReviewSnapshotTools, deliverReviewDiff, ReviewCoverageTracker } from "../src/core/review-tools.ts";

vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof fs>();
	return { ...actual, link: vi.fn(actual.link) };
});

const gitPath = execFileSync(process.platform === "win32" ? "where.exe" : "which", ["git"], { encoding: "utf8" })
	.trim()
	.split(/\r?\n/)[0];
const probeGit = spawnSync(gitPath, ["--no-replace-objects", "--no-lazy-fetch", "version"], { encoding: "utf8" });
const supportsProbeGit = probeGit.status === 0 && probeGit.stdout.startsWith("git version ");
const subject = "Sources/Record+Decode.swift";
const directories: string[] = [];
const snapshots: ReviewSnapshot[] = [];
const seedRepositories = new Map<"sha1" | "sha256", string>();
let defaultLayoutSeed: string | undefined;

afterAll(() => {
	for (const seed of seedRepositories.values()) rmSync(seed, { recursive: true, force: true, maxRetries: 5 });
	seedRepositories.clear();
	if (defaultLayoutSeed) {
		rmSync(defaultLayoutSeed, { recursive: true, force: true, maxRetries: 5 });
		defaultLayoutSeed = undefined;
	}
});

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	vi.mocked(fs.link).mockReset();
	for (const snapshot of snapshots.splice(0)) await snapshot.dispose();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync(gitPath, args, { cwd, encoding: "utf8" }).trim();
}

function write(repo: string, path: string, content: string | Buffer) {
	mkdirSync(dirname(join(repo, path)), { recursive: true });
	writeFileSync(join(repo, path), content);
}

function initSeedRepository(format: "sha1" | "sha256"): string {
	let seed = seedRepositories.get(format);
	if (!seed) {
		seed = mkdtempSync(join(tmpdir(), `volt-probe-seed-${format}-`));
		git(seed, "init", "-q", "--initial-branch=main", `--object-format=${format}`);
		git(seed, "config", "user.name", "Review Test");
		git(seed, "config", "user.email", "review@example.com");
		git(seed, "config", "commit.gpgsign", "false");
		git(seed, "config", "core.autocrlf", "false");
		seedRepositories.set(format, seed);
	}
	return seed;
}

function repository(format: "sha1" | "sha256" = "sha1") {
	const seed = initSeedRepository(format);
	const repo = mkdtempSync(join(tmpdir(), "volt-probe-"));
	directories.push(repo);
	cpSync(join(seed, ".git"), join(repo, ".git"), { recursive: true, force: false, errorOnExist: true });
	return repo;
}

function commit(repo: string, content: string) {
	write(repo, subject, content);
	git(repo, "add", ".");
	git(repo, "commit", "-qm", "snapshot");
	return git(repo, "rev-parse", "HEAD");
}

async function capture(
	repo: string,
	target: ReviewTarget = { kind: "uncommitted" },
	overrides: Partial<ResolveReviewSnapshotOptions> = {},
) {
	const result = await resolveReviewSnapshot(target, repo, {
		maxCommitRefBytes: 1024,
		maxPullRequestNumber: 2147483647,
		trustedProbeGit: gitPath,
		...overrides,
	});
	if ("error" in result) throw new Error(result.error);
	snapshots.push(result);
	return result;
}

const mapping = { path: subject, subject: "Record", recipe: "swift-decode", fixture: "id" };
function selection(base = 1, head = base) {
	return { ...mapping, base: { startLine: base, endLine: base }, head: { startLine: head, endLine: head } };
}

function verifier(
	snapshot: ReviewSnapshot,
	scope = new Set(snapshot.changedFiles.flatMap((f) => f.hunks.map((h) => h.id))),
) {
	const pass = { runId: "run", round: 1, passId: 2, trustedRoot: snapshot.root };
	const verification = new ProbeVerification(
		snapshot,
		pass,
		scope,
		(bound) => bound.passId === pass.passId && bound.round === pass.round && bound.runId === pass.runId,
	);
	return { verification, pass, scope };
}

async function page(snapshot: ReviewSnapshot, tracker: ReviewCoverageTracker, path = subject, partial = false) {
	const tool = createReviewSnapshotTools(snapshot, tracker).find((t) => t.name === "review_diff")!;
	let cursor: string | undefined;
	do {
		const result = await tool.execute("diff", { path, cursor, maxBytes: 100 }, undefined, undefined, {} as never);
		cursor = (result.details as { nextCursor?: string }).nextCursor;
		if (partial) break;
	} while (cursor);
}

const slice = {
	...mapping,
	scope: "linux-slice",
	language: "swift",
	generatedPaths: ["main.swift"],
	support: [],
} as const satisfies ProbeApproval;

function pin(content: string) {
	return {
		oid: createHash("sha1")
			.update(`blob ${Buffer.byteLength(content)}\0${content}`)
			.digest("hex"),
		sha256: createHash("sha256").update(content).digest("hex"),
	};
}

async function layoutFixture(before: string | Buffer = "old resource\n", after: string | Buffer = "new resource\n") {
	let repo: string;
	if (before === "old resource\n") {
		if (!defaultLayoutSeed) {
			defaultLayoutSeed = mkdtempSync(join(tmpdir(), "volt-probe-layout-seed-"));
			cpSync(join(initSeedRepository("sha1"), ".git"), join(defaultLayoutSeed, ".git"), {
				recursive: true,
				force: false,
				errorOnExist: true,
			});
			write(defaultLayoutSeed, "Package.swift", "manifest");
			write(defaultLayoutSeed, "Package.resolved", "lock");
			write(defaultLayoutSeed, "Sources/data.txt", before);
			write(defaultLayoutSeed, "Support.swift", "helper\n");
			commit(defaultLayoutSeed, "old\n");
		}
		repo = mkdtempSync(join(tmpdir(), "volt-probe-"));
		directories.push(repo);
		cpSync(defaultLayoutSeed, repo, { recursive: true, force: false, errorOnExist: true });
	} else {
		repo = repository();
		write(repo, "Package.swift", "manifest");
		write(repo, "Package.resolved", "lock");
		write(repo, "Sources/data.txt", before);
		write(repo, "Support.swift", "helper\n");
		commit(repo, "old\n");
	}
	write(repo, subject, "new\n");
	write(repo, "Sources/data.txt", after);
	const snapshot = await capture(repo);
	const { verification, scope } = verifier(snapshot);
	await page(snapshot, verification.tracker);
	const tree = async (revision: "base" | "head") =>
		new Map((await snapshot.listFiles({ revision })).map((entry) => [entry.path, { ...entry }]));
	const trees = { base: await tree("base"), head: await tree("head") };
	const prepare = (approval: ProbeApproval, max = 16 * 1024 * 1024) =>
		prepareProbeInputs(snapshot, verification, selection(), approval, trees, max);
	return { snapshot, verification, scope, trees, prepare };
}

const product = {
	...mapping,
	language: "swift",
	generatedPaths: [],
	scope: "darwin-product",
	roots: ["Sources"],
	files: [{ path: "Sources/data.txt", role: "resource" }],
	manifest: pin("manifest"),
	lock: pin("lock"),
} as const satisfies ProbeApproval;
const support = { path: "Support.swift", range: { startLine: 1, endLine: 1 }, ...pin("helper\n") };

/** mktree can store modes that the index would normalize before writing the tree. */
function commitWithModes(repo: string, value: string, modes: Record<string, string>, parent?: string) {
	const tree = (entries: string[]) =>
		execFileSync(gitPath, ["mktree"], { cwd: repo, input: `${entries.join("\n")}\n`, encoding: "utf8" }).trim();
	const file = (path: string, content: string) => {
		const oid = execFileSync(gitPath, ["hash-object", "-w", "--stdin"], {
			cwd: repo,
			input: content,
			encoding: "utf8",
		});
		return `${modes[path] ?? "100644"} blob ${oid.trim()}\t${path.split("/").at(-1)}`;
	};
	const sources = tree([file(subject, value), file("Sources/data.txt", "data")]);
	const root = tree([
		file("Package.swift", "manifest"),
		file("Package.resolved", "lock"),
		file(support.path, "helper\n"),
		`040000 tree ${sources}\tSources`,
	]);
	return git(repo, "commit-tree", root, ...(parent ? ["-p", parent] : []), "-m", "modes");
}

describe.runIf(supportsProbeGit)("snapshot export end to end", () => {
	it.each([
		{ side: "base", path: subject, approval: slice },
		{ side: "head", path: support.path, approval: { ...slice, support: [support] } },
		{ side: "base", path: "Package.swift", approval: product },
		{ side: "head", path: "Sources/data.txt", approval: product },
	])("rejects a normalized mode on $side for $path", async ({ side, path, approval }) => {
		const repo = repository();
		const invalid = { [path]: "100664" };
		const base = commitWithModes(repo, "old\n", side === "base" ? invalid : {});
		const sha = commitWithModes(repo, "new\n", side === "head" ? invalid : {}, base);
		const snapshot = await capture(repo, { kind: "commit", sha });
		const { verification } = verifier(snapshot);
		await page(snapshot, verification.tracker);
		expect(snapshot.changedFiles.map((file) => file.path)).toEqual([subject]);
		await expect(
			exportReviewProbeInputs(snapshot, verification, selection(), approval, new AbortController().signal),
		).rejects.toThrow("Review probe inputs unavailable.");
	});

	it("allows executable blobs and ignores noncanonical modes outside the slice", async () => {
		const repo = repository("sha256");
		const modes = { [subject]: "100755", "Sources/data.txt": "100664" };
		const base = commitWithModes(repo, "old\n", modes);
		const sha = commitWithModes(repo, "new\n", modes, base);
		const snapshot = await capture(repo, { kind: "commit", sha });
		const { verification } = verifier(snapshot);
		await page(snapshot, verification.tracker);
		const pair = await exportReviewProbeInputs(
			snapshot,
			verification,
			selection(),
			slice,
			new AbortController().signal,
		);
		expect(pair.head.map((file) => file.content.toString())).toEqual(["new\n"]);
	});

	it.each(["sha1", "sha256"] as const)(
		"exports %s object bytes, not checkout attributes or subsequent writes",
		async (format) => {
			const repo = repository(format);
			write(repo, ".gitattributes", "*.swift text eol=crlf filter=probe\n");
			write(repo, "unapproved.swift", "sibling\r\n");
			commit(repo, "old\r\nunchanged\r\n");
			write(repo, subject, "new\r\nunchanged\r\n");
			const snapshot = await capture(repo);
			const { verification } = verifier(snapshot);
			await page(snapshot, verification.tracker);
			const before = verification.tracker.snapshot();
			const checkout = vi.spyOn(snapshot, "materializeHead");
			const file = snapshot.changedFiles.find((f) => f.path === subject)!;
			const expected = { base: Buffer.from("old\nunchanged\n"), head: Buffer.from("new\nunchanged\n") };
			write(repo, subject, "later\n");
			git(repo, "config", "filter.probe.smudge", "echo called > filter-ran; exit 1");
			git(repo, "config", "filter.probe.clean", "echo called > filter-ran; exit 1");
			git(repo, "config", "filter.probe.required", "true");
			vi.stubEnv("GIT_DIR", join(repo, "not-a-repo"));
			vi.stubEnv("GIT_TRACE", join(repo, "git-trace"));
			const run = () =>
				exportReviewProbeInputs(snapshot, verification, selection(), slice, new AbortController().signal);
			const pair = await run();
			expect(pair.pins).toMatchObject({
				baseBlob: file.base!.oid,
				headBlob: file.head!.oid,
				snapshot: { baseTree: snapshot.identity.baseTree, headTree: snapshot.identity.headTree },
			});
			for (const side of ["base", "head"] as const) {
				const content = expected[side];
				const oid = createHash(format).update(`blob ${content.length}\0`).update(content).digest("hex");
				expect(pair[side]).toEqual([
					{
						path: subject,
						role: "subject",
						oid,
						content,
						sha256: createHash("sha256").update(content).digest("hex"),
					},
				]);
			}
			expect(pair.digests.baseInput).not.toBe(pair.digests.headInput);
			pair.head[0].content.fill(0);
			const second = await run();
			expect(second.digests).toEqual(pair.digests);
			expect(second.head[0].content).toEqual(expected.head);
			expect(checkout).not.toHaveBeenCalled();
			expect(existsSync(join(repo, "filter-ran"))).toBe(false);
			expect(existsSync(join(repo, "git-trace"))).toBe(false);
			expect(verification.tracker.snapshot()).toEqual(before);
		},
	);

	it.each([
		{ format: "sha1", links: true },
		{ format: "sha256", links: true },
		{ format: "sha1", links: false },
	] as const)(
		"reads a repacked $format base and loose worktree head (hard links: $links)",
		async ({ format, links }) => {
			const repo = repository(format);
			commit(repo, "old\n");
			write(repo, subject, "new\n");
			const snapshot = await capture(repo);
			const { verification } = verifier(snapshot);
			await page(snapshot, verification.tracker);
			git(repo, "repack", "-ad");
			const oid = snapshot.changedFiles[0].base!.oid;
			expect(existsSync(join(repo, ".git/objects", oid.slice(0, 2), oid.slice(2)))).toBe(false);
			if (!links)
				vi.mocked(fs.link).mockRejectedValue(Object.assign(new Error("Unsupported"), { code: "EOPNOTSUPP" }));
			const pair = await exportReviewProbeInputs(
				snapshot,
				verification,
				selection(),
				slice,
				new AbortController().signal,
			);
			expect(pair.base[0].content).toEqual(Buffer.from("old\n"));
			expect(pair.head[0].content).toEqual(Buffer.from("new\n"));
		},
	);

	it.each([
		{ format: "sha1", links: false },
		{ format: "sha256", links: true },
	] as const)(
		"exports $format sides from separate packs without pinning unrelated history (hard links: $links)",
		async ({ format, links }) => {
			const repo = repository(format);
			git(repo, "config", "maintenance.auto", "false");
			const packs = join(repo, ".git/objects/pack");
			const pack = (version: 1 | 2) =>
				git(repo, "pack-objects", "--all", "--incremental", `--index-version=${version}`, join(packs, "pack"));
			commit(repo, "unrelated\n");
			const unrelated = pack(2);
			commit(repo, "old\n");
			pack(format === "sha1" ? 1 : 2);
			const sha = commit(repo, "new\n");
			const head = pack(2);
			git(repo, "prune-packed");
			expect((await fs.readdir(packs)).filter((name) => name.endsWith(".pack"))).toHaveLength(3);
			const snapshot = await capture(repo, { kind: "commit", sha });
			const { verification } = verifier(snapshot);
			await page(snapshot, verification.tracker);
			const path = join(packs, `pack-${unrelated}.pack`);
			await fs.chmod(path, 0o600);
			if (!links) {
				// Keep the real index but simulate a pack larger than the scratch budget without writing its contents.
				await fs.truncate(path, 128 * 1024 * 1024 + 1);
				vi.mocked(fs.link).mockRejectedValue(Object.assign(new Error("Cross-device"), { code: "EXDEV" }));
			}
			// Search the unrelated pack first, regardless of directory iteration order.
			const newest = new Date(Date.now() + 60_000);
			await fs.utimes(path, newest, newest);
			const run = () =>
				exportReviewProbeInputs(snapshot, verification, selection(), slice, new AbortController().signal);
			const pair = await run();
			expect(pair.base[0].content).toEqual(Buffer.from("old\n"));
			expect(pair.head[0].content).toEqual(Buffer.from("new\n"));
			expect(fs.link).not.toHaveBeenCalledWith(expect.stringContaining(unrelated), expect.anything());

			// An unreadable index must not hide healthy matches in other packs.
			const index = join(packs, `pack-${unrelated}.idx`);
			await fs.chmod(index, 0o600);
			await fs.truncate(index, 10);
			expect(await run()).toEqual(pair);

			// The index alone cannot supply the head. Never return just the available base.
			rmSync(join(packs, `pack-${head}.pack`));
			await expect(run()).rejects.toThrow("Review probe inputs unavailable.");
		},
	);

	it("prefers a newer intact pack over an older damaged duplicate", async () => {
		const repo = repository();
		git(repo, "config", "maintenance.auto", "false");
		const packs = join(repo, ".git/objects/pack");
		const pack = () => join(packs, `pack-${git(repo, "pack-objects", "--all", join(packs, "pack"))}`);
		commit(repo, "old\n");
		const sha = commit(repo, "new\n");
		const damaged = pack();
		// A later commit gives the complete second pack a different name.
		commit(repo, "later\n");
		const intact = pack();
		git(repo, "prune-packed");
		const snapshot = await capture(repo, { kind: "commit", sha });
		const { verification } = verifier(snapshot);
		await page(snapshot, verification.tracker);
		await fs.chmod(`${damaged}.pack`, 0o600);
		await fs.truncate(`${damaged}.pack`, 10);
		const now = Date.now() / 1000;
		await fs.utimes(`${damaged}.pack`, now - 60, now - 60);
		await fs.utimes(`${intact}.pack`, now, now);
		const pair = await exportReviewProbeInputs(
			snapshot,
			verification,
			selection(),
			slice,
			new AbortController().signal,
		);
		expect(pair.base[0].content).toEqual(Buffer.from("old\n"));
		expect(pair.head[0].content).toEqual(Buffer.from("new\n"));
		expect(fs.link).not.toHaveBeenCalledWith(expect.stringContaining(damaged), expect.anything());
	});

	it("leaves unrelated packs untouched when the requested objects are loose", async () => {
		const repo = repository();
		commit(repo, "unrelated\n");
		git(repo, "repack", "-ad");
		const pack = (await fs.readdir(join(repo, ".git/objects/pack"))).find((name) => name.endsWith(".pack"))!;
		const path = join(repo, ".git/objects/pack", pack);
		commit(repo, "old\n");
		write(repo, subject, "new\n");
		const snapshot = await capture(repo);
		const { verification } = verifier(snapshot);
		await page(snapshot, verification.tracker);
		const before = statSync(path, { bigint: true });
		await exportReviewProbeInputs(snapshot, verification, selection(), slice, new AbortController().signal);
		expect(statSync(path, { bigint: true }).ctimeNs).toBe(before.ctimeNs);
	});

	it("pairs an isolated fetched base with a worktree blob after local objects disappear", async () => {
		const remote = repository();
		commit(remote, "parent\n");
		commit(remote, "before\n");
		const repo = repository();
		git(repo, "remote", "add", "origin", remote);
		git(repo, "fetch", "-q", "--depth=1", "origin", "+refs/heads/main:refs/remotes/origin/main");
		git(repo, "checkout", "-q", "-b", "feature", "origin/main");
		write(repo, subject, "after\n");
		const snapshot = await capture(repo, { kind: "branch_uncommitted", base: "origin/main" });
		const { verification } = verifier(snapshot);
		await page(snapshot, verification.tracker);
		const objects = join(repo, ".git/objects");
		renameSync(objects, join(repo, ".git/saved"));
		mkdirSync(objects);
		write(repo, subject, "not the captured bytes\n");
		const result = await exportReviewProbeInputs(
			snapshot,
			verification,
			selection(),
			slice,
			new AbortController().signal,
		);
		expect(result.base[0].content.toString()).toBe("before\n");
		expect(result.head[0].content.toString()).toBe("after\n");
	});

	it("preserves raw CRLF, ignores a same-length replacement and refuses a swapped identity", async () => {
		const repo = repository();
		write(repo, ".gitattributes", "*.swift -text\n");
		commit(repo, "old\r\n");
		const sha = commit(repo, "new\r\n");
		const snapshot = await capture(repo, { kind: "commit", sha });
		const { verification } = verifier(snapshot);
		await page(snapshot, verification.tracker);
		const file = snapshot.changedFiles[0];
		git(repo, "replace", file.head!.oid, file.base!.oid);
		const run = () =>
			exportReviewProbeInputs(snapshot, verification, selection(), slice, new AbortController().signal);
		expect((await run()).head[0].content).toEqual(Buffer.from("new\r\n"));
		snapshot.identity = { ...snapshot.identity, headTree: snapshot.identity.baseTree };
		await expect(run()).rejects.toThrow("Review probe inputs unavailable.");
	});

	it("exports a complete paged product in deterministic order and preserves binary resources", async () => {
		const repo = repository();
		write(repo, "Package.swift", "manifest");
		write(repo, "Package.resolved", "lock");
		write(repo, "Sources/data.txt", "before\n");
		write(repo, "Sources/raw", Buffer.of(0, 255, 10));
		commit(repo, "old\n");
		write(repo, subject, "new\n");
		write(repo, "Sources/data.txt", "after \uFFFD\n");
		const snapshot = await capture(repo);
		const { verification } = verifier(snapshot);
		for (const file of snapshot.changedFiles) await page(snapshot, verification.tracker, file.path);
		const files = [{ path: "Sources/raw", role: "resource" as const }, ...product.files];
		const run = () =>
			exportReviewProbeInputs(
				snapshot,
				verification,
				selection(),
				{ ...product, files },
				new AbortController().signal,
			);
		const first = await run();
		expect(first.head.map((file) => file.path)).toEqual([
			subject,
			"Package.resolved",
			"Package.swift",
			"Sources/data.txt",
			"Sources/raw",
		]);
		expect(first.head[3].content).toEqual(Buffer.from("after \uFFFD\n"));
		expect(first.head.at(-1)?.content).toEqual(Buffer.of(0, 255, 10));
		function expectedDigest(record: string, data: string) {
			const fields = [
				subject,
				record,
				"Package.resolved",
				"lock",
				"Package.swift",
				"manifest",
				"Sources/data.txt",
				data,
				"Sources/raw",
				Buffer.of(0, 255, 10),
			];
			const framed = fields.flatMap((field) => {
				const bytes = typeof field === "string" ? Buffer.from(field) : field;
				const length = Buffer.alloc(4);
				length.writeUInt32BE(bytes.length);
				return [length, bytes];
			});
			return createHash("sha256").update(Buffer.concat(framed)).digest("hex");
		}
		expect(first.digests).toEqual({
			baseInput: expectedDigest("old\n", "before\n"),
			headInput: expectedDigest("new\n", "after \uFFFD\n"),
		});
		files.reverse();
		expect(await run()).toEqual(first);
	});

	it.each(["\r", "\u2028", "\u2029"])("requires both product hunks with %j in function context", async (separator) => {
		const context = `function before${separator}after`;
		const gap = `  a\n  b\n  c\n${context}\n  d\n  e\n  f\n`;
		const after = `new\n${gap}second change\n`;
		const { snapshot, verification, scope } = await layoutFixture(`old\n${gap}second\n`, after);
		const resource = snapshot.changedFiles.find((file) => file.path === "Sources/data.txt")!;
		expect(resource.hunks).toHaveLength(2);
		expect(resource.hunks[1].header).toContain(context);
		await page(snapshot, verification.tracker, resource.path);
		const run = () =>
			exportReviewProbeInputs(snapshot, verification, selection(), product, new AbortController().signal);
		expect((await run()).head.at(-1)?.content).toEqual(Buffer.from(after));
		scope.delete(resource.hunks[1].id);
		await expect(run()).rejects.toThrow("Review probe inputs unavailable.");
	});

	it.skipIf(process.platform === "win32").each([
		{ path: "Sources/data.txt", approval: product },
		{ path: subject, approval: slice },
	])("rejects a paged $path when Git omits a deletion from the patch", async ({ path, approval }) => {
		const repo = repository();
		write(repo, "Package.swift", "manifest");
		write(repo, "Package.resolved", "lock");
		const gap = "context\n".repeat(10);
		const before = `old\n${gap}removed\n`;
		if (path !== subject) write(repo, path, before);
		commit(repo, path === subject ? before : "old\n");
		if (path !== subject) write(repo, subject, "new\n");
		write(repo, path, `new\n${gap}`);
		const shim = join(repo, ".git/short-patch");
		writeFileSync(
			shim,
			`#!/bin/sh
case "$*" in *--patch*) "${gitPath}" "$@" | sed '/^@@ -9,/,$d'; exit $?;; esac
exec "${gitPath}" "$@"
`,
			{ mode: 0o755 },
		);
		const snapshot = await capture(repo, undefined, { trustedProbeGit: shim });
		const { verification } = verifier(snapshot);
		for (const file of snapshot.changedFiles) await page(snapshot, verification.tracker, file.path);
		const change = snapshot.changedFiles.find((file) => file.path === path)!;
		expect(change).toMatchObject({ additions: 1, deletions: 2, hunks: [expect.anything()] });
		expect(verification.tracker.snapshot().diffFilesFullyRead).toContain(path);
		const input = selection();
		if (path === subject) input.base.endLine = 12;
		await expect(
			exportReviewProbeInputs(snapshot, verification, input, approval, new AbortController().signal),
		).rejects.toThrow("Review probe inputs unavailable.");
	});

	it.each([
		[Buffer.of(0xfe, 10), Buffer.of(0xff, 10)],
		[Buffer.of(0xfe, 10), Buffer.from("\uFFFD\n")],
		[Buffer.from("\uFFFD\n"), Buffer.of(0xff, 10)],
	])("rejects a fully paged resource with lossy UTF-8 on either side (%#)", async (before, after) => {
		const { snapshot, verification } = await layoutFixture(before, after);
		const path = "Sources/data.txt";
		const resource = snapshot.changedFiles.find((file) => file.path === path)!;
		expect(resource).toMatchObject({ binary: false, reviewable: true, additions: 1, deletions: 1 });
		expect(resource.hunks[0].patch).toContain("-\uFFFD\n+\uFFFD");
		expect(await snapshot.readFile("base", path)).toMatchObject({ content: before });
		expect(await snapshot.readFile("head", path)).toMatchObject({ content: after });
		await page(snapshot, verification.tracker, path);
		expect(verification.tracker.snapshot().diffFilesFullyRead).toEqual([subject, path]);
		await expect(
			exportReviewProbeInputs(snapshot, verification, selection(), product, new AbortController().signal),
		).rejects.toThrow("Review probe inputs unavailable.");
	});

	it("rejects an unapproved alternate added after capture even when all objects are present", async () => {
		const repo = repository();
		commit(repo, "old\n");
		write(repo, subject, "new\n");
		const snapshot = await capture(repo);
		const { verification } = verifier(snapshot);
		await page(snapshot, verification.tracker);
		write(repo, ".git/objects/info/alternates", `${join(repository(), ".git/objects")}\n`);
		await expect(
			exportReviewProbeInputs(snapshot, verification, selection(), slice, new AbortController().signal),
		).rejects.toThrow("Review probe inputs unavailable.");
	});

	it.skipIf(process.platform === "win32")("rejects a loose object redirected outside the pinned store", async () => {
		const repo = repository();
		commit(repo, "old\n");
		const sha = commit(repo, "new\n");
		const snapshot = await capture(repo, { kind: "commit", sha });
		const { verification } = verifier(snapshot);
		await page(snapshot, verification.tracker);
		const oid = snapshot.changedFiles[0].head!.oid;
		const loose = join(repo, ".git/objects", oid.slice(0, 2), oid.slice(2));
		const moved = join(repo, ".git/moved");
		renameSync(loose, moved);
		symlinkSync(moved, loose);
		await expect(
			exportReviewProbeInputs(snapshot, verification, selection(), slice, new AbortController().signal),
		).rejects.toThrow("Review probe inputs unavailable.");
	});

	it.skipIf(process.platform === "win32")(
		"cannot borrow a missing head from a transient alternate at batch start",
		async () => {
			const repo = repository();
			commit(repo, "old\n");
			const sha = commit(repo, "new\n");
			const other = repository();
			commit(other, "new\n");
			const file = join(repo, ".git/objects/info/alternates");
			const shim = join(repo, ".git/late-alternate");
			writeFileSync(
				shim,
				`#!/bin/sh
case "$*" in *--batch*)
  if test -f "${shim}.base"; then
    echo "${join(other, ".git/objects")}" > "${file}"
    "${gitPath}" "$@" > "${shim}.head" || exit 1
    rm "${file}"
    exec cat "${shim}.head"
  fi
  touch "${shim}.base";;
esac
exec "${gitPath}" "$@"
`,
				{ mode: 0o755 },
			);
			const snapshot = await capture(repo, { kind: "commit", sha }, { trustedProbeGit: shim });
			const { verification } = verifier(snapshot);
			await page(snapshot, verification.tracker);
			const oid = snapshot.changedFiles[0].head!.oid;
			rmSync(join(repo, ".git/objects", oid.slice(0, 2), oid.slice(2)));
			await expect(
				exportReviewProbeInputs(snapshot, verification, selection(), slice, new AbortController().signal),
			).rejects.toThrow("Review probe inputs unavailable.");
			expect(readFileSync(`${shim}.head`, "latin1")).toContain(`${oid} missing\n`);
			expect(existsSync(file)).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")(
		"denies lazy fetch, transport, inherited config and partial results for a missing head",
		async () => {
			const repo = repository();
			commit(repo, "old\n");
			const sha = commit(repo, "new\n");
			const shim = join(repo, ".git/check-git");
			const log = `${shim}.log`;
			writeFileSync(
				shim,
				`#!/bin/sh
case "$*" in *--batch*)
  test "$GIT_NO_REPLACE_OBJECTS" = 1 && test "$GIT_NO_LAZY_FETCH" = 1 && test "$GIT_TERMINAL_PROMPT" = 0 &&
  test "$GIT_CONFIG_NOSYSTEM" = 1 && test "$GIT_CONFIG_GLOBAL" = /dev/null && test "\${GIT_ALLOW_PROTOCOL-absent}" = "" &&
  test -z "$GIT_CONFIG_COUNT" && test -z "$GIT_ASKPASS" || exit 1
  echo batch >> "${log}";;
esac
exec "${gitPath}" "$@"
`,
				{ mode: 0o755 },
			);
			const snapshot = await capture(repo, { kind: "commit", sha }, { trustedProbeGit: shim });
			const { verification } = verifier(snapshot);
			await page(snapshot, verification.tracker);
			const oid = snapshot.changedFiles[0].head!.oid;
			const missing = join(repo, ".git/objects", oid.slice(0, 2), oid.slice(2));
			rmSync(missing);
			const sentinel = `${shim}.fetch`;
			git(repo, "remote", "add", "origin", repository());
			git(repo, "config", "remote.origin.promisor", "true");
			git(repo, "config", "remote.origin.uploadpack", `echo attempted > '${sentinel}'; exit 1`);
			vi.stubEnv("GIT_CONFIG_COUNT", "1");
			vi.stubEnv("GIT_ASKPASS", "PRIVATE-CANARY");
			await expect(
				exportReviewProbeInputs(snapshot, verification, selection(), slice, new AbortController().signal),
			).rejects.toThrow(/^Review probe inputs unavailable\.$/);
			expect(readFileSync(log, "utf8")).toBe("batch\nbatch\n");
			expect(existsSync(sentinel)).toBe(false);
			expect(existsSync(missing)).toBe(false);
		},
	);
});

describe("verified blob export", () => {
	it("requires ordered, exact batch output, including split headers, binary data, delimiters and EOF", () => {
		const raw = "a\0\nb";
		const file = { path: "file", role: "resource" as const, mode: "100644", ...pin(raw), size: 4, allowBinary: true };
		const header = `${file.oid} blob 4\n`;
		const record = `${header}${raw}\n`;
		const batch = probeBatch([file], false, 0);
		for (const byte of Buffer.from(record)) batch.push(Buffer.of(byte));
		expect(batch.finish().files[0].content).toEqual(Buffer.from(raw));
		for (const output of [
			"",
			`${file.oid} missing\n`,
			record.slice(1),
			record.replace("blob", "tree"),
			record.replace("blob 4", "blob 5"),
			record.replace(raw, "xxxx"),
			record.slice(0, -2),
			record.slice(0, -1),
			`${record}x`,
		]) {
			const invalid = probeBatch([{ ...file, sha256: undefined }], false, 0);
			expect(() => {
				invalid.push(Buffer.from(output));
				invalid.finish();
			}).toThrow();
		}
	});

	it("checks tree bytes, object identity and metadata limits without exporting the tree", () => {
		const file = { path: "file", role: "subject" as const, mode: "100644", ...pin("x"), size: 1, allowBinary: false };
		const raw = Buffer.concat([Buffer.from("100644 file\0"), Buffer.from(file.oid, "hex")]);
		const oid = createHash("sha1").update(`tree ${raw.length}\0`).update(raw).digest("hex");
		const tree = { oid, entries: new Map([[file.path, file]]) };
		const record = Buffer.concat([
			Buffer.from(`${oid} tree ${raw.length}\n`),
			raw,
			Buffer.from(`\n${file.oid} blob 1\nx\n`),
		]);
		const batch = probeBatch([tree, file], true, raw.length);
		for (const byte of record) batch.push(Buffer.of(byte));
		expect(batch.finish().files.map(({ path }) => path)).toEqual([file.path]);
		expect(() => probeBatch([tree, file], true, raw.length - 1).push(record)).toThrow();
		const wrong = "0".repeat(40);
		const forged = Buffer.from(record);
		forged.write(wrong);
		expect(() => probeBatch([{ ...tree, oid: wrong }, file], true, raw.length).push(forged)).toThrow();
	});

	it("rejects LFS pointers and invalid UTF-8 code and charges exact line bytes", () => {
		function read(content: Buffer, endLine = 1) {
			const oid = createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
			const batch = probeBatch(
				[
					{
						path: subject,
						role: "subject",
						mode: "100644",
						oid,
						size: content.length,
						allowBinary: false,
						range: { startLine: 1, endLine },
					},
				],
				true,
				0,
			);
			batch.push(Buffer.concat([Buffer.from(`${oid} blob ${content.length}\n`), content, Buffer.of(10)]));
			return batch.finish().files[0].content;
		}
		expect(() => read(Buffer.of(255))).toThrow();
		const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 3\n`;
		for (const prefix of ["", "\n", " \t\r\n", "\u0085", " ".repeat(160)]) {
			expect(() => read(Buffer.from(prefix + pointer))).toThrow();
		}
		const example = Buffer.from(`example:\n${pointer}`);
		expect(read(example)).toEqual(example);
		expect(() => read(Buffer.from("line\n"), 2)).toThrow();
		const limit = Buffer.from(`${"x".repeat(65534)}\r\n`);
		expect(read(limit).equals(limit)).toBe(true);
		expect(() => read(Buffer.concat([Buffer.of(65), limit]))).toThrow();
	});

	it.runIf(supportsProbeGit)("checks support digests, EOF and pass freshness without partial output", async () => {
		const { snapshot, verification, scope } = await layoutFixture();
		const signal = new AbortController().signal;
		const run = (approval: ProbeApproval, endLine = 1) =>
			exportReviewProbeInputs(
				snapshot,
				verification,
				{ ...selection(), head: { startLine: 1, endLine } },
				approval,
				signal,
			);
		const before = verification.tracker.snapshot();
		const valid = await run({ ...slice, support: [support] });
		expect(valid.head.map((file) => file.content.toString())).toEqual(["new\n", "helper\n"]);
		expect(valid.base.map((file) => file.content.toString())).toEqual(["old\n", "helper\n"]);
		await expect(run({ ...slice, support: [{ ...support, sha256: "0".repeat(64) }] })).rejects.toThrow(
			"Review probe inputs unavailable.",
		);
		await expect(run(slice, 2)).rejects.toThrow();
		const stale = run(slice);
		scope.clear();
		await expect(stale).rejects.toThrow();
		expect(verification.tracker.snapshot()).toEqual(before);
		await snapshot.dispose();
		await expect(run(slice)).rejects.toThrow();
	});

	it.runIf(supportsProbeGit)("limits a slice to 256 lines even when line 257 exists", async () => {
		const repo = repository();
		const rest = "x\n".repeat(256);
		commit(repo, `old\n${rest}`);
		write(repo, subject, `new\n${rest}`);
		const snapshot = await capture(repo);
		const { verification } = verifier(snapshot);
		await page(snapshot, verification.tracker);
		const run = (endLine: number) =>
			exportReviewProbeInputs(
				snapshot,
				verification,
				{ ...selection(), head: { startLine: 1, endLine } },
				slice,
				new AbortController().signal,
			);
		expect((await run(256)).head[0].content).toEqual(Buffer.from(`new\n${rest}`));
		await expect(run(257)).rejects.toThrow("Review probe inputs unavailable.");
	});

	it.skipIf(!supportsProbeGit || process.platform === "win32").each(["caller", "dispose"])(
		"stops and drains a pending Git read on %s cancellation",
		async (mode) => {
			const repo = repository();
			commit(repo, "old\n");
			write(repo, subject, "new\n");
			const shim = join(repo, ".git", "shim");
			const ready = `${shim}.ready`;
			const stopped = `${shim}.stopped`;
			writeFileSync(
				shim,
				`#!/bin/sh
case "$*" in
  write-tree) echo "$GIT_OBJECT_DIRECTORY" > "${shim}.captured";;
  *--batch*) exec "${process.execPath}" "${shim}.cjs";;
esac
exec "${gitPath}" "$@"
`,
				{ mode: 0o755 },
			);
			writeFileSync(
				`${shim}.cjs`,
				`const fs = require('node:fs');
process.on('SIGTERM', () => {
  fs.writeFileSync(${JSON.stringify(stopped)}, String(fs.existsSync(process.env.GIT_OBJECT_DIRECTORY)));
  fs.writeSync(1, '${pin("old\n").oid} blob 4\\nold\\n\\n');
  process.exit(0);
});
fs.writeFileSync(${JSON.stringify(ready)}, process.env.GIT_OBJECT_DIRECTORY);
setInterval(() => {}, 1000);`,
			);
			const snapshot = await capture(repo, undefined, { trustedProbeGit: shim });
			const { verification } = verifier(snapshot);
			await page(snapshot, verification.tracker);
			const controller = new AbortController();
			const run = () => exportReviewProbeInputs(snapshot, verification, selection(), slice, controller.signal);
			const rejected = expect(run()).rejects.toMatchObject({ name: "AbortError" });
			await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5000 });
			if (mode === "caller") controller.abort();
			else await snapshot.dispose();
			await rejected;
			expect(readFileSync(stopped, "utf8")).toBe("true");
			expect(existsSync(readFileSync(ready, "utf8"))).toBe(false);
			expect(existsSync(readFileSync(`${shim}.captured`, "utf8").trimEnd())).toBe(mode === "caller");
			await expect(run()).rejects.toThrow();
		},
	);
});

describe.runIf(supportsProbeGit)("approved layouts", () => {
	it("keeps + and only approved support, rejecting path aliases, reserved names, invalid modes and drift", async () => {
		const { prepare, trees } = await layoutFixture();
		const approved = { ...slice, support: [support] };
		expect(prepare(approved).base.map((f) => f.path)).toEqual([subject, support.path]);
		expect(() => prepare({ ...slice, language: "c" })).toThrow();
		for (const name of [
			subject,
			subject.toLowerCase(),
			"Sources",
			"sources/driver",
			`${subject}/file`,
			"./driver",
			"-driver",
			"dir ",
			"dir.",
			".git/config",
			"bad%FF",
			"café",
			"dir//file",
			"../file",
			"a".repeat(129),
			`${"a/".repeat(24)}b`,
			`${`${"a".repeat(127)}/`.repeat(8)}b`,
		]) {
			expect(() => prepare({ ...slice, generatedPaths: [name] }), name).toThrow();
		}
		const entry = trees.head.get(support.path)!;
		for (const bad of [
			{ mode: "120000" },
			{ mode: "160000", type: "commit" as const },
			{ oid: "a".repeat(40) },
			{ size: undefined },
		]) {
			trees.head.set(support.path, { ...entry, ...bad });
			expect(() => prepare(approved)).toThrow();
		}
		trees.head.delete(support.path);
		expect(() => prepare(approved)).toThrow();
	});

	it("requires an exact product, unchanged controls and complete in-scope paging for changed resources", async () => {
		const { snapshot, verification, prepare, trees, scope } = await layoutFixture();
		expect(() => prepare(product)).toThrow();
		await page(snapshot, verification.tracker, "Sources/data.txt");
		expect(prepare(product).base.map((f) => f.path)).toEqual([
			subject,
			"Package.resolved",
			"Package.swift",
			"Sources/data.txt",
		]);
		expect(() => prepare({ ...product, files: [] })).toThrow();
		expect(() => prepare({ ...product, lock: pin("wrong") })).toThrow();
		expect(() => prepare({ ...product, roots: ["Other"] })).toThrow();
		trees.head.set("Sources/extra", trees.head.get(subject)!);
		expect(() => prepare(product)).toThrow();
		trees.head.delete("Sources/extra");
		scope.delete(snapshot.changedFiles.find((f) => f.path === "Sources/data.txt")!.hunks[0].id);
		expect(() => prepare(product)).toThrow();
	});

	it("rejects product root aliases and alternate SwiftPM manifests in either inventory", async () => {
		const { snapshot, verification, prepare, trees } = await layoutFixture();
		await page(snapshot, verification.tracker, "Sources/data.txt");
		const asset = { path: "Assets/Icons/icon.png", role: "resource" } as const;
		const approved = { ...product, roots: [...product.roots, "Assets/Icons"], files: [...product.files, asset] };
		for (const tree of [trees.base, trees.head]) {
			tree.set(asset.path, { ...tree.get(support.path)!, path: asset.path });
		}
		for (const tree of [trees.base, trees.head]) {
			const entry = tree.get(subject)!;
			for (const path of ["SourcesExtra/Extra.swift", "Assets/Other/icon.png", "Fixtures/Package@swift-5.9.swift"]) {
				tree.set(path, { ...entry, path });
			}
			expect(prepare(approved).head).toHaveLength(5);
			for (const path of [
				"sources/Extra.swift",
				"\u017Fources/Extra.swift",
				"SOURCES",
				"assets",
				"Assets/icons/extra.png",
				"A\u00DFets/Icons/extra.png",
				"package.swift",
				"PACKAGE.RESOLVED",
				"Package@swift-5.swift",
				"Package@swift-5.9.swift",
				"package@SWIFT-5.9.1.SWIFT",
				"Pac\u212Aage@swift-6.swift",
			]) {
				tree.set(path, { ...entry, path });
				expect(() => prepare(approved), path).toThrow();
				tree.delete(path);
			}
		}
	});

	it("bounds support count, snapshot size, individual and aggregate sizes before reading", async () => {
		const { prepare, trees } = await layoutFixture();
		const limit = 8 * 1024 * 1024;
		expect(prepare(slice, 4).head[0].size).toBe(4);
		expect(() => prepare(slice, 3)).toThrow();
		const files = Array.from({ length: 9 }, (_, i) => ({ ...support, path: `${i}.swift` }));
		for (const tree of [trees.base, trees.head]) {
			for (const [i, file] of files.entries())
				tree.set(file.path, {
					...tree.get(support.path)!,
					path: file.path,
					size: i < 3 ? limit : i === 3 ? limit - 4 : 0,
				});
		}
		const approved = { ...slice, support: files.slice(0, 8) };
		expect(prepare(approved).head.reduce((sum, f) => sum + f.size, 0)).toBe(4 * limit);
		expect(() => prepare({ ...slice, support: files })).toThrow();
		trees.head.get("3.swift")!.size = limit - 3;
		expect(() => prepare(approved)).toThrow();
		trees.base.get("0.swift")!.size = limit + 1;
		expect(() => prepare({ ...slice, support: [files[0]] })).toThrow();
	});

	it("counts the subject and control files toward the 1024-file product cap", async () => {
		const { snapshot, verification, prepare, trees } = await layoutFixture();
		await page(snapshot, verification.tracker, "Sources/data.txt");
		const files = [
			...product.files,
			...Array.from({ length: 1020 }, (_, i) => ({ path: `Sources/${i}`, role: "resource" as const })),
		];
		for (const tree of [trees.base, trees.head]) {
			for (const { path } of files.slice(1)) tree.set(path, { ...tree.get(support.path)!, path });
		}
		expect(prepare({ ...product, files }).base).toHaveLength(1024);
		for (const tree of [trees.base, trees.head])
			tree.set("Sources/more", { ...tree.get(support.path)!, path: "Sources/more" });
		expect(() => prepare({ ...product, files: [...files, { path: "Sources/more", role: "resource" }] })).toThrow();
	});
});

describe.runIf(supportsProbeGit)("verifier evidence", () => {
	it.each([subject, "Sources/data.txt"])("cannot earn coverage for %s by swapping the inventory", async (path) => {
		const { snapshot } = await layoutFixture();
		const { verification } = verifier(snapshot);
		const files = snapshot.changedFiles;
		const file = files.find((entry) => entry.path === path)!;
		for (const other of files) if (other !== file) await page(snapshot, verification.tracker, other.path);
		const substitute = [{ ...file, hunks: [] }];
		expect(Reflect.set(snapshot, "changedFiles", substitute)).toBe(false);
		expect(Reflect.defineProperty(snapshot, "changedFiles", { get: () => substitute })).toBe(false);
		await page(snapshot, verification.tracker, path, true);
		const run = () =>
			exportReviewProbeInputs(snapshot, verification, selection(), product, new AbortController().signal);
		await expect(run()).rejects.toThrow("Review probe inputs unavailable.");
		expect(verification.tracker.snapshot().diffFilesFullyRead).not.toContain(path);
		await page(snapshot, verification.tracker, path);
		expect((await run()).head[0].content).toEqual(Buffer.from("new\n"));
	});

	it("requires this verifier to page this snapshot and rejects stale passes", async () => {
		const repo = repository();
		commit(repo, "old\n");
		write(repo, subject, "new\n");
		const snapshot = await capture(repo);
		const other = await capture(repo);
		const { verification, pass, scope } = verifier(snapshot);
		const input = selection();
		const bind = () => verification.bind(snapshot, input, mapping);
		await page(snapshot, new ReviewCoverageTracker());
		deliverReviewDiff(snapshot, verification.tracker, [...scope], 1024);
		expect(bind).toThrow();
		await expect(page(other, verification.tracker)).rejects.toThrow();
		await page(snapshot, verification.tracker, subject, true);
		expect(bind).toThrow();
		await page(snapshot, verification.tracker);
		const before = verification.tracker.snapshot();
		expect(() => verification.bind(other, input, mapping)).toThrow();
		expect(() => verification.bind(snapshot, input, { ...mapping, fixture: "different" })).toThrow();
		const binding = bind();
		input.base.startLine = 7;
		expect(binding.pins.selector.base.startLine).toBe(1);
		expect(binding.pins.hunkId).toBe([...scope][0]);
		pass.passId++;
		expect(binding.recheck).toThrow();
		expect(() => verification.bind(snapshot, selection(), mapping)).toThrow();
		expect(verification.tracker.snapshot()).toEqual(before);
	});

	it("pairs changed lines of one in-scope hunk, not context or changes in other hunks", async () => {
		const repo = repository();
		const gap = "context\n".repeat(10);
		commit(repo, `old\n${gap}old\n${gap}`);
		write(repo, subject, `new\n${gap}new\n${gap}added\n`);
		const snapshot = await capture(repo);
		const { verification, scope } = verifier(snapshot);
		await page(snapshot, verification.tracker);
		for (const input of [
			selection(2),
			selection(1, 12),
			selection(1, 23),
			selection(22, 23),
			selection(0),
			{ ...selection(), path: `./${subject}` },
		]) {
			expect(() => verification.bind(snapshot, input, mapping)).toThrow();
		}
		const binding = verification.bind(snapshot, selection(12), mapping);
		scope.delete(binding.pins.hunkId);
		expect(binding.recheck).toThrow();
		expect(() => verification.bind(snapshot, selection(12), mapping)).toThrow();
		expect(verification.bind(snapshot, selection(), mapping).pins.hunkId).toBe(snapshot.changedFiles[0].hunks[0].id);
	});
});

describe("native review capture", () => {
	it("leaves ordinary review available without a capable host-pinned Git or with an ambiguous source", async () => {
		const repo = repository();
		commit(repo, "before\n");
		write(repo, subject, "after\n");
		const unavailable = [undefined, "git", process.execPath, join(repo, "missing")];
		if (!supportsProbeGit) unavailable.push(gitPath);
		for (const trustedProbeGit of unavailable) {
			const snapshot = await capture(repo, undefined, { trustedProbeGit });
			expect(isReviewProbeEligible(snapshot)).toBe(false);
			expect(snapshot.changedFiles[0].hunks[0].patch).toContain("+after");
		}
		vi.stubEnv("GIT_REPLACE_REF_BASE", "refs/other/");
		expect(isReviewProbeEligible(await capture(repo))).toBe(false);
		vi.unstubAllEnvs();
		write(repo, ".git/objects/info/alternates", `${join(repository(), ".git/objects")}\n`);
		expect(isReviewProbeEligible(await capture(repo))).toBe(false);
	});

	it.runIf(supportsProbeGit)("resolves a clean parent with a small Git stderr budget", async () => {
		const repo = repository();
		git(repo, "config", "advice.graftFileDeprecated", "true");
		const parent = commit(repo, "parent\n");
		const sha = commit(repo, "head\n");
		const snapshot = await capture(repo, { kind: "commit", sha }, { limits: { maxStderrBytes: 128 } });
		expect(snapshot.identity.baseCommit).toBe(parent);
		expect(isReviewProbeEligible(snapshot)).toBe(true);
	});

	it.runIf(supportsProbeGit).each(["branch", "branch_uncommitted"] as const)(
		"ignores a late ambient shallow boundary for pinned %s capture only",
		async (kind) => {
			const repo = repository();
			const base = commit(repo, "before\n");
			git(repo, "branch", "base");
			const head = commit(repo, "after\n");
			const override = join(repo, ".git/custom-shallow");
			writeFileSync(override, `${head}\n`);
			const target = { kind, base: "refs/heads/base" };
			const snapshot = await capture(repo, target, {
				onProgress(message) {
					if (message === "Resolving branch history…") vi.stubEnv("GIT_SHALLOW_FILE", override);
				},
			});
			expect(isReviewProbeEligible(snapshot)).toBe(true);
			expect(snapshot.identity.mergeBaseCommit).toBe(base);
			await expect(capture(repo, target, { trustedProbeGit: undefined })).rejects.toThrow("Deepen or unshallow");
		},
	);

	it.runIf(supportsProbeGit)("does not let a late empty override hide a real shallow boundary", async () => {
		const repo = repository();
		commit(repo, "base\n");
		git(repo, "branch", "base");
		const head = commit(repo, "head\n");
		write(repo, ".git/shallow", `${head}\n`);
		await expect(
			capture(
				repo,
				{ kind: "branch", base: "refs/heads/base" },
				{
					onProgress(message) {
						if (message === "Resolving branch history…") vi.stubEnv("GIT_SHALLOW_FILE", "");
					},
				},
			),
		).rejects.toThrow("Deepen or unshallow");
	});

	it.runIf(supportsProbeGit).each(["commit", "branch"] as const)(
		"ignores mid-capture grafts for %s and keeps a grafted repository ordinary",
		async (kind) => {
			const repo = repository();
			git(repo, "config", "advice.graftFileDeprecated", "false");
			const other = commit(repo, "other\n");
			const parent = commit(repo, "parent\n");
			git(repo, "branch", "base");
			const sha = commit(repo, "head\n");
			const target: ReviewTarget = kind === "commit" ? { kind, sha } : { kind, base: "refs/heads/base" };
			const during = await capture(repo, target, {
				onProgress(message) {
					if (message === "Resolving repository…") write(repo, ".git/info/grafts", `${sha} ${other}\n`);
				},
			});
			expect(isReviewProbeEligible(during)).toBe(true);
			expect(during.identity.baseTree).toBe(git(repo, "rev-parse", `${parent}^{tree}`));
			const ordinary = await capture(repo, target);
			expect(isReviewProbeEligible(ordinary)).toBe(false);
			expect(ordinary.identity.baseTree).toBe(git(repo, "rev-parse", `${other}^{tree}`));
		},
	);

	it.skipIf(!supportsProbeGit || process.platform === "win32").each([
		{ target: "current", number: undefined, pullRequestContext: true },
		{ target: "numbered", number: "5", pullRequestContext: false },
	])(
		"uses pinned Git for discovery and capture of a $target PR despite a conflicting PATH",
		async ({ number, pullRequestContext }) => {
			const repo = repository();
			const baseRefOid = commit(repo, "base\n");
			git(repo, "checkout", "-qb", "topic");
			const headRefOid = commit(repo, "head\n");
			git(repo, "update-ref", "refs/pull/5/head", headRefOid);
			git(repo, "remote", "add", "origin", repo);
			git(repo, "config", "branch.topic.remote", "origin");
			git(repo, "config", "branch.topic.merge", "refs/heads/topic");
			const canonicalize = githubDiscovery.canonicalizeGitHubRemoteUrl;
			vi.spyOn(githubDiscovery, "canonicalizeGitHubRemoteUrl").mockImplementation((url) =>
				canonicalize(url === repo ? "https://github.com/owner/project.git" : url),
			);
			const pullRequest = {
				id: "PR_5",
				number: 5,
				title: "Local",
				body: "",
				state: "OPEN",
				url: "https://github.com/owner/project/pull/5",
				baseRefName: "main",
				headRefName: "topic",
				baseRefOid,
				headRefOid,
				headRepository: { name: "project" },
				headRepositoryOwner: { login: "owner" },
			};
			const empty = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
			const node = { closingIssuesReferences: empty, comments: empty, reviews: empty, reviewThreads: empty };
			vi.spyOn(github, "runGitHubCli").mockImplementation(async (args) => {
				const response =
					args[1] === "list"
						? [pullRequest]
						: args[1] === "view"
							? { headRefOid }
							: { data: { repository: { pullRequest }, node } };
				return {
					ok: true,
					stdout: Buffer.from(JSON.stringify(response)),
					stderr: "",
					outputLimited: false,
					timedOut: false,
				};
			});
			const bin = join(repo, ".git");
			writeFileSync(
				join(bin, "git"),
				`#!/bin/sh
case "$1" in symbolic-ref|for-each-ref|config|remote) echo "$1" >> "${bin}/ambient.log";; esac
case "$*" in "remote get-url "*) echo https://github.com/other/repo.git; exit 0;; esac
exec "${gitPath}" "$@"
`,
				{ mode: 0o755 },
			);
			const trustedProbeGit = join(bin, "pinned");
			writeFileSync(
				trustedProbeGit,
				`#!/bin/sh
test "$GIT_NO_REPLACE_OBJECTS" = 1 && test "$GIT_GRAFT_FILE" = /dev/null || exit 1
exec "${gitPath}" "$@"
`,
				{ mode: 0o755 },
			);
			vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH}`);
			vi.stubEnv("GIT_ALLOW_PROTOCOL", "file");
			const snapshot = await capture(repo, { kind: "pr", number }, { trustedProbeGit, pullRequestContext });
			expect(existsSync(join(bin, "ambient.log"))).toBe(false);
			expect(!!snapshot.codeHostContext).toBe(pullRequestContext);
			expect(snapshot.identity.pullRequest?.url).toBe(pullRequest.url);
			expect(snapshot.identity.headCommit).toBe(headRefOid);
			expect(isReviewProbeEligible(snapshot)).toBe(true);
		},
	);

	it.runIf(supportsProbeGit).each(["commit", "tree", "blob"])(
		"pins the original %s across a mid-capture replacement and refuses pre-existing replacements",
		async (type) => {
			const repo = repository();
			commit(repo, "before\n");
			const sha = commit(repo, "after!\n");
			// Use a sibling, not a replacement whose parent is itself.
			git(repo, "checkout", "-q", "--detach", "HEAD^");
			const other = commit(repo, "bogus!\n");
			const suffix = type === "commit" ? "" : type === "tree" ? "^{tree}" : `:${subject}`;
			const from = git(repo, "rev-parse", sha + suffix);
			const to = git(repo, "rev-parse", other + suffix);
			const target = { kind: "commit", sha } as const;
			const pinned = await capture(repo, target);
			expect(isReviewProbeEligible(pinned)).toBe(true);
			const during = await capture(repo, target, {
				onProgress(message) {
					if (message === "Resolving commit…") git(repo, "replace", from, to);
				},
			});
			expect(isReviewProbeEligible(during)).toBe(true);
			expect(during.identity).toEqual(pinned.identity);
			expect(during.changedFiles).toEqual(pinned.changedFiles);
			expect(during.changedFiles[0].hunks[0].patch).toContain("+after!");
			const ordinary = await capture(repo, target);
			expect(isReviewProbeEligible(ordinary)).toBe(false);
			expect(ordinary.changedFiles[0].hunks[0].patch).toContain("+bogus!");
			git(repo, "update-ref", "-d", `refs/replace/${from}`);
			expect(isReviewProbeEligible(ordinary)).toBe(false);
			git(repo, "replace", from, to);
			expect(await pinned.readFile("head", subject)).toMatchObject({
				available: true,
				content: Buffer.from("after!\n"),
			});
			expect((await pinned.search({ revision: "head", query: "after!", limit: 1 })).matches).toHaveLength(1);
			await pinned.dispose();
			expect(isReviewProbeEligible(pinned)).toBe(false);
		},
	);
});
