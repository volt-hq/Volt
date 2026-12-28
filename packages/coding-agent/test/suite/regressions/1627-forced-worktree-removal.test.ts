/**
 * #1627: `git worktree remove --force` gives a worktree up even when it cannot
 * delete all of its files, as while a program still writes there. A forced
 * removal then deletes what is left and drops the record. It keeps both while
 * Git may still know the worktree.
 */

import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ControlResponse, ControlWorktreeStatus } from "../../../src/daemon/control-protocol.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { parseVoltdState } from "../../../src/daemon/state.ts";
import { tryAcquireWorktreeLock } from "../../../src/daemon/worktree-lock.ts";
import {
	createDefaultWorktreeGitRunner,
	getWorktreesRoot,
	WorktreeManager,
} from "../../../src/daemon/worktree-manager.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";

/** Files the removal has to delete first, so that the program writes all the while Git deletes the folder. */
const OUTPUT_FILES = 4000;

/** Write a new file into the folder every 5 ms, until it is gone. The folder is never created again. */
const WRITER = `
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");
let count = 0;
setInterval(() => {
	try {
		writeFileSync(join(process.argv[1], "written-" + count++), "output");
	} catch {
		process.exit(0);
	}
}, 5);
`;

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/** Make `directory` a Git repository with one commit, that ignores `.next/`. */
function commitRepository(directory: string): void {
	writeFileSync(join(directory, "README.md"), "repository\n");
	writeFileSync(join(directory, ".gitignore"), ".next/\n");
	git(directory, "init", "-q", "--initial-branch=main");
	git(directory, "add", "README.md", ".gitignore");
	const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false"];
	git(directory, ...identity, "commit", "-q", "-m", "base");
}

/** A daemon whose workspace is a Git repository. */
async function daemon(): Promise<DaemonHarness> {
	const harness = await createDaemonHarness({ extensions: [createIrohDaemonService({ relayMode: "disabled" })] });
	cleanups.push(() => harness.dispose());
	commitRepository(harness.workspacePath);
	return harness;
}

const linkType = process.platform === "win32" ? "junction" : "dir";

function linkWorktreesRoot(harness: DaemonHarness, name = "elsewhere"): void {
	const root = getWorktreesRoot(harness.agentDir);
	const elsewhere = join(dirname(harness.workspacePath), name);
	rmSync(root, { recursive: true, force: true });
	mkdirSync(elsewhere);
	symlinkSync(elsewhere, root, linkType);
}

/** A managed worktree's checkout path. */
async function createWorktree(harness: DaemonHarness, worktreeName: string): Promise<string> {
	const { workspaceName } = harness;
	const created = await harness.control.request({ type: "worktree_create", workspaceName, worktreeName });
	if (created.type !== "worktree_result") throw new Error(`not created: ${JSON.stringify(created)}`);
	return created.worktree.path;
}

/** A Git worktree which Volt adopted as `adopted`. */
async function adoptWorktree(
	harness: DaemonHarness,
	path = join(dirname(harness.workspacePath), "outside"),
): Promise<string> {
	git(harness.workspacePath, "worktree", "add", "-q", path, "-b", "adopted");
	const adopted = await harness.control.request({
		type: "worktree_adopt",
		workspaceName: harness.workspaceName,
		path,
		worktreeName: "adopted",
	});
	if (adopted.type !== "worktree_result") throw new Error(`not adopted: ${JSON.stringify(adopted)}`);
	return path;
}

const remove = (harness: DaemonHarness, worktreeId: string, force: boolean): Promise<ControlResponse> =>
	harness.control.request({ type: "worktree_remove", workspaceName: harness.workspaceName, worktreeId, force });

async function list(harness: DaemonHarness): Promise<ControlWorktreeStatus[]> {
	const listed = await harness.control.request({ type: "worktree_list", workspaceName: harness.workspaceName });
	if (listed.type !== "worktrees_result") throw new Error(`not listed: ${JSON.stringify(listed)}`);
	return listed.worktrees;
}

/** A refusal must preserve the entire record both in memory and across a daemon restart. */
async function records(harness: DaemonHarness) {
	const current = await harness.services.stateManager.listWorktrees(harness.workspaceName);
	expect(parseVoltdState(JSON.parse(readFileSync(harness.services.paths.statePath, "utf8"))).worktrees).toEqual(
		current,
	);
	return current;
}

const recorded = async (harness: DaemonHarness): Promise<string[]> =>
	(await records(harness)).map((worktree) => worktree.id);

/** The paths of the worktrees Git knows. */
const knownToGit = (harness: DaemonHarness): string[] =>
	git(harness.workspacePath, "worktree", "list", "--porcelain", "-z")
		.split("\0")
		.filter((line) => line.startsWith("worktree "))
		.map((line) => resolve(line.slice("worktree ".length)));

/** Every file below `directory` with its content. */
function contents(directory: string): Record<string, string> {
	return Object.fromEntries(
		readdirSync(directory, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => join(entry.parentPath, entry.name))
			.sort()
			.map((path) => [path, readFileSync(path, "utf8")]),
	);
}

async function expectRefusal(harness: DaemonHarness, id: string, path: string) {
	const before = contents(path);
	const original = await records(harness);
	expect(original).toMatchObject([{ id, path }]);
	const result = await remove(harness, id, true);
	expect.soft(result).toMatchObject({ type: "error", code: "git_failed" });
	expect.soft(await records(harness)).toEqual(original);
	expect(contents(path)).toEqual(before);
}

describe("#1627 a forced worktree removal", () => {
	it("succeeds while a program writes into an ignored folder", async () => {
		const harness = await daemon();
		const path = await createWorktree(harness, "dev");
		const head = git(path, "rev-parse", "HEAD");
		const output = join(path, ".next");
		mkdirSync(output);
		for (let index = 0; index < OUTPUT_FILES; index++) writeFileSync(join(output, `chunk-${index}`), "chunk");
		const writer = spawn(process.execPath, ["-e", WRITER, output], {
			cwd: dirname(harness.workspacePath),
			stdio: "ignore",
		});
		const exited = once(writer, "exit");
		cleanups.push(async () => {
			writer.kill();
			await exited;
		});
		await expect.poll(() => existsSync(join(output, "written-0")), { timeout: 10_000 }).toBe(true);

		expect(await remove(harness, "dev", true)).toMatchObject({ type: "ok" });
		expect(await list(harness)).toEqual([]);
		expect(await records(harness)).toEqual([]);
		expect(knownToGit(harness)).not.toContain(path);
		expect(git(harness.workspacePath, "rev-parse", "refs/heads/volt/dev")).toBe(head);
		await exited;
		expect(existsSync(path)).toBe(false);
	}, 60_000);

	it.each([
		{ name: "an earlier failed removal left", files: { ".git": "", "README.md": "repository\n" }, linked: false },
		{ name: "a program wrote again", files: { [join(".next", "out.txt")]: "output" }, linked: false },
		{ name: "left under a linked root", files: { ".git": "", [join(".next", "out.txt")]: "output" }, linked: true },
	])(
		"deletes the folder $name, which a removal without force keeps",
		async ({ files, linked }) => {
			const harness = await daemon();
			if (linked) linkWorktreesRoot(harness);
			const path = await createWorktree(harness, "again");
			const physical = realpathSync.native(path);
			const head = git(path, "rev-parse", "HEAD");
			// Names the worktree's Git directory, which goes with the removal.
			// Exercise a relative pointer from the physical checkout, not the location of the link.
			const pointer = linked
				? `gitdir: ${relative(physical, git(path, "rev-parse", "--absolute-git-dir").trimEnd())}\n`
				: readFileSync(join(path, ".git"), "utf8");
			git(harness.workspacePath, "worktree", "remove", "--force", path);
			for (const [file, content] of Object.entries(files)) {
				mkdirSync(dirname(join(path, file)), { recursive: true });
				writeFileSync(join(path, file), file === ".git" ? pointer : content);
			}
			const left = contents(path);
			expect(Object.keys(left)).toHaveLength(Object.keys(files).length);
			expect(await list(harness)).toMatchObject([{ id: "again", available: false }]);

			expect(await remove(harness, "again", false)).toMatchObject({ type: "error", code: "worktree_dirty" });
			expect(contents(path)).toEqual(left);
			expect(await recorded(harness)).toEqual(["again"]);

			expect(await remove(harness, "again", true)).toMatchObject({ type: "ok" });
			expect(await recorded(harness)).toEqual([]);
			expect(existsSync(path)).toBe(false);
			expect(knownToGit(harness)).toEqual([harness.workspacePath]);
			expect(existsSync(physical)).toBe(false);
			expect(git(harness.workspacePath, "rev-parse", "refs/heads/volt/again")).toBe(head);
		},
		60_000,
	);

	describe("keeps a locked worktree and its files", () => {
		const keepsLocked = async (harness: DaemonHarness, missingPointer = false): Promise<void> => {
			const path = await createWorktree(harness, "held");
			writeFileSync(join(path, "README.md"), "changed\n");
			writeFileSync(join(path, "untracked.txt"), "untracked\n");
			git(harness.workspacePath, "worktree", "lock", path);
			if (missingPointer) rmSync(join(path, ".git"));
			const physical = realpathSync.native(path);
			const listed = knownToGit(harness);
			expect(listed.map((entry) => realpathSync.native(entry))).toContain(physical);
			if (physical.includes("\n")) expect(listed).toContain(physical);
			await expectRefusal(harness, "held", path);
			expect(await list(harness)).toMatchObject([{ id: "held" }]);
			expect(knownToGit(harness)).toEqual(listed);
		};

		it("in Volt's worktrees folder", async () => {
			await keepsLocked(await daemon());
		}, 60_000);

		it("where that folder is a link", async () => {
			const harness = await daemon();
			linkWorktreesRoot(harness);
			await keepsLocked(harness);
		}, 60_000);

		it("when only the separate Git directory lists the checkout", async () => {
			const harness = await daemon();
			git(
				harness.workspacePath,
				"init",
				"-q",
				"--separate-git-dir",
				join(dirname(harness.workspacePath), "metadata"),
			);
			await keepsLocked(harness, true);
		});

		it.skipIf(process.platform === "win32").each([false, true])(
			"#2079 where Git lists a physical path containing LF (missing pointer: %s)",
			async (missingPointer) => {
				const harness = await daemon();
				linkWorktreesRoot(harness, "physical\nroot");
				await keepsLocked(harness, missingPointer);
			},
			60_000,
		);
	});

	it.each([
		{ name: "Git's list cannot be read", enclosed: false },
		{ name: "only a repository around it has a list", enclosed: true },
	])(
		"keeps the worktree when $name",
		async ({ enclosed }) => {
			const harness = await daemon();
			const path = await createWorktree(harness, "kept");
			writeFileSync(join(path, "untracked.txt"), "untracked\n");
			const before = contents(path);
			if (enclosed) commitRepository(dirname(harness.workspacePath));
			renameSync(join(harness.workspacePath, ".git"), join(harness.workspacePath, "saved-git"));

			expect(await remove(harness, "kept", true)).toMatchObject({ type: "error" });
			expect(await recorded(harness)).toEqual(["kept"]);
			expect(contents(path)).toEqual(before);
		},
		60_000,
	);

	it.each([false, true])(
		"keeps the worktree when the workspace's name went to another repository (locked and missing pointer: %s)",
		async (missingPointer) => {
			const harness = await daemon();
			const path = await createWorktree(harness, "kept");
			writeFileSync(join(path, "README.md"), "changed\n");
			writeFileSync(join(path, "untracked.txt"), "untracked\n");
			if (missingPointer) {
				git(harness.workspacePath, "worktree", "lock", path);
				rmSync(join(path, ".git"));
			}
			const other = join(dirname(harness.workspacePath), "other");
			mkdirSync(other);
			commitRepository(other);
			const { workspaceName, workspacePath } = harness;
			// The name only leaves a folder that is gone (#1639).
			const aside = join(dirname(workspacePath), "aside");
			renameSync(workspacePath, aside);
			expect(
				await harness.control.request({ type: "workspace_register", name: workspaceName, path: other }),
			).toMatchObject({ type: "ok" });
			renameSync(aside, workspacePath);

			const listing = git(workspacePath, "worktree", "list", "--porcelain", "-z");
			if (missingPointer) expect(listing.split("\0")).toContain("locked");
			await expectRefusal(harness, "kept", path);
			expect(git(workspacePath, "worktree", "list", "--porcelain", "-z")).toBe(listing);
		},
		60_000,
	);

	it.each([false, true])(
		"drops only the record of a stale adoption (inside managed root: %s)",
		async (inside) => {
			const harness = await daemon();
			const path = await adoptWorktree(
				harness,
				inside ? join(getWorktreesRoot(harness.agentDir), "group", "adopted") : undefined,
			);
			git(harness.workspacePath, "worktree", "remove", "--force", path);
			mkdirSync(path);
			writeFileSync(join(path, "notes.txt"), "notes\n");

			expect(await remove(harness, "adopted", true)).toMatchObject({ type: "ok" });
			expect(await recorded(harness)).toEqual([]);
			expect(contents(path)).toEqual({ [join(path, "notes.txt")]: "notes\n" });
		},
		60_000,
	);

	it("deletes an adopted worktree Git knows", async () => {
		const harness = await daemon();
		const path = await adoptWorktree(harness);
		writeFileSync(join(path, "notes.txt"), "notes\n");

		expect(await remove(harness, "adopted", true)).toMatchObject({ type: "ok" });
		expect(await recorded(harness)).toEqual([]);
		expect(existsSync(path)).toBe(false);
		expect(knownToGit(harness)).not.toContain(path);
	}, 60_000);
});

describe("#2079 verifying leftovers after Git refuses removal", () => {
	async function relinquish(harness: DaemonHarness) {
		const path = await createWorktree(harness, "stale");
		git(harness.workspacePath, "worktree", "remove", "--force", path);
		expect(knownToGit(harness)).toEqual([harness.workspacePath]);
		return path;
	}

	async function expectPointerCleanup(harness: DaemonHarness, source: string, path: string) {
		const head = git(path, "rev-parse", "HEAD");
		const pointer = readFileSync(join(path, ".git"), "utf8");
		if (source.includes("\n")) expect(pointer).toContain(source);
		git(source, "worktree", "remove", "--force", path);
		const listing = git(source, "worktree", "list", "--porcelain", "-z");
		mkdirSync(path);
		writeFileSync(join(path, ".git"), pointer);
		writeFileSync(join(path, "output.txt"), "left behind\n");

		expect(await remove(harness, "stale", true)).toMatchObject({ type: "ok" });
		expect(existsSync(path)).toBe(false);
		expect(await records(harness)).toEqual([]);
		expect(git(source, "worktree", "list", "--porcelain", "-z")).toBe(listing);
		expect(git(source, "rev-parse", "refs/heads/volt/stale")).toBe(head);
	}

	it.each(["prunable", "Unicode branch"])("cleans up despite an unrelated sibling: %s", async (kind) => {
		const harness = await daemon();
		const source = harness.workspacePath;
		const path = await createWorktree(harness, "stale");
		const sibling = join(dirname(source), "sibling");
		const branch = kind === "prunable" ? "missing" : "資料　整理";
		git(source, "worktree", "add", "-q", sibling, "-b", branch);
		if (kind === "prunable") rmSync(sibling, { recursive: true });
		const listing = git(source, "worktree", "list", "--porcelain", "-z");
		expect(listing.split("\0")).toContain(`branch refs/heads/${branch}`);
		if (kind === "prunable") expect(listing).toContain("\0prunable ");
		await expectPointerCleanup(harness, source, path);
	});

	it("cleans up when Git lists the separate Git directory as the main worktree", async () => {
		const harness = await daemon();
		const metadata = join(dirname(harness.workspacePath), "metadata");
		git(harness.workspacePath, "init", "-q", "--separate-git-dir", metadata);
		expect(knownToGit(harness)).toEqual([metadata]);
		await expectPointerCleanup(harness, harness.workspacePath, await createWorktree(harness, "stale"));
	});

	it.skipIf(process.platform === "win32")("cleans up an original stale pointer containing LF", async () => {
		const harness = await daemon();
		const source = join(dirname(harness.workspacePath), "source\nrepository");
		renameSync(harness.workspacePath, source);
		expect(
			await harness.control.request({ type: "workspace_register", name: harness.workspaceName, path: source }),
		).toMatchObject({ type: "ok" });
		await expectPointerCleanup(harness, source, await createWorktree(harness, "stale"));
	});

	it("checks the registered workspace's folder even when the source is a nested repository", async () => {
		const harness = await daemon();
		const { agentDir, workspaceName, workspacePath, services } = harness;
		const source = join(workspacePath, "nested");
		mkdirSync(source);
		commitRepository(source);
		const manager = new WorktreeManager({
			agentDir,
			stateManager: services.stateManager,
			auditLogger: services.auditLogger,
		});
		const created = await manager.create(
			{ name: workspaceName, path: workspacePath },
			{ id: "stale", workingDirectory: "nested" },
		);
		if (!created.ok) throw new Error(created.error);
		expect(created.worktree.sourceRootRelativePath).toBe("nested");
		await expectPointerCleanup(harness, source, created.worktree.path);
	});

	function redirectParent(path: string, target: string) {
		const parent = dirname(path);
		renameSync(parent, `${parent}-aside`);
		const other = join(target, basename(path));
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, "notes.txt"), "unrelated\n");
		symlinkSync(target, parent, linkType);
		return other;
	}

	it.each([
		{ linked: false, inside: false },
		{ linked: false, inside: true },
		{ linked: true, inside: false },
		{ linked: true, inside: true },
	])("refuses a redirected parent (linked root: $linked, inside: $inside)", async ({ linked, inside }) => {
		const harness = await daemon();
		if (linked) linkWorktreesRoot(harness);
		const path = await relinquish(harness);
		const root = inside ? realpathSync.native(getWorktreesRoot(harness.agentDir)) : dirname(harness.workspacePath);
		const other = redirectParent(path, join(root, "other"));
		expect(realpathSync.native(path)).toBe(other);
		await expectRefusal(harness, "stale", path);
		expect(readFileSync(join(other, "notes.txt"), "utf8")).toBe("unrelated\n");
	});

	it.each(["same repository", "another repository"])("preserves a usable unlisted checkout: %s", async (kind) => {
		const harness = await daemon();
		const path = await relinquish(harness);
		mkdirSync(path);
		if (kind === "same repository") {
			const other = join(dirname(path), "other");
			git(harness.workspacePath, "worktree", "add", "-q", other, "-b", "other");
			writeFileSync(join(path, ".git"), readFileSync(join(other, ".git")));
		} else {
			commitRepository(path);
		}
		writeFileSync(join(path, "notes.txt"), "keep\n");
		expect(git(path, "rev-parse", "--is-inside-work-tree").trim()).toBe("true");
		expect(knownToGit(harness)).not.toContain(path);
		await expectRefusal(harness, "stale", path);
	});

	it.each(["malformed", "directory", "incomplete target", "ambiguous whitespace", "invalid encoding"])(
		"preserves ambiguous .git metadata: %s",
		async (kind) => {
			const harness = await daemon();
			const path = await relinquish(harness);
			mkdirSync(path);
			const marker = join(path, ".git");
			const target = join(harness.workspacePath, ".git", "worktrees", basename(path));
			if (kind === "directory") mkdirSync(marker);
			else if (kind === "malformed") writeFileSync(marker, "not a pointer\n");
			else if (kind === "ambiguous whitespace") writeFileSync(marker, `gitdir:  ${target}\n`);
			else if (kind === "invalid encoding")
				writeFileSync(marker, Buffer.concat([Buffer.from(`gitdir: ${target}`), Buffer.of(0xff)]));
			else {
				mkdirSync(target, { recursive: true });
				writeFileSync(marker, `gitdir: ${target}\n`);
			}
			writeFileSync(join(path, "notes.txt"), "keep\n");
			await expectRefusal(harness, "stale", path);
		},
	);

	it.each([
		"failed",
		"empty",
		"truncated",
		"malformed",
		"dangling prunable sibling",
		"missing source",
		"source replaced",
		"redirect",
		"replacement",
	])("refuses inconclusive verification under the removal lock: %s", async (kind) => {
		const harness = await daemon();
		const path = await relinquish(harness);
		mkdirSync(path);
		writeFileSync(join(path, "notes.txt"), "original\n");
		const before = await records(harness);
		const gitRunner = createDefaultWorktreeGitRunner();
		const { agentDir, workspaceName, workspacePath, services } = harness;
		let locked: boolean | undefined;
		const manager = new WorktreeManager({
			agentDir,
			stateManager: services.stateManager,
			auditLogger: services.auditLogger,
			runGit: async (args, cwd, options) => {
				const result = await gitRunner(args, cwd, options);
				if (args[0] === "worktree" && args[1] === "remove")
					return { ...result, stderr: `removal refused: ${path}` };
				if (args[0] !== "worktree" || args[1] !== "list") return result;
				const pin = tryAcquireWorktreeLock(agentDir, path, true);
				locked = pin === undefined;
				pin?.close();
				switch (kind) {
					case "failed":
						return { ...result, ok: false, code: 1, stderr: "listing failed" };
					case "empty":
						return { ...result, stdout: "" };
					case "truncated":
						return { ...result, stdout: result.stdout.slice(0, -1) };
					case "malformed":
						return { ...result, stdout: `${result.stdout}worktree relative\0\0` };
					case "dangling prunable sibling": {
						const sibling = join(dirname(path), "sibling");
						symlinkSync(join(dirname(path), "missing"), sibling, linkType);
						const entry = result.stdout.replace(/^worktree [^\0]+/, `worktree ${sibling}`);
						return { ...result, stdout: `${result.stdout}${entry.slice(0, -1)}prunable missing\0\0` };
					}
					case "missing source":
						return {
							...result,
							stdout: result.stdout.replace(/^worktree [^\0]+/, `worktree ${dirname(workspacePath)}`),
						};
					case "source replaced":
						renameSync(join(workspacePath, ".git"), join(workspacePath, "old-git"));
						commitRepository(workspacePath);
						break;
					case "redirect":
						redirectParent(path, join(dirname(workspacePath), "other"));
						break;
					case "replacement":
						renameSync(path, `${path}-aside`);
						mkdirSync(path);
						writeFileSync(join(path, "notes.txt"), "unrelated\n");
				}
				return result;
			},
		});
		const result = await manager.remove({ name: workspaceName, path: workspacePath }, "stale", { force: true });
		expect(locked).toBe(true);
		expect(result).toEqual({ ok: false, error: "git_failed", detail: "removal refused: <redacted>" });
		expect(await records(harness)).toEqual(before);
		const replaced = kind === "redirect" || kind === "replacement";
		expect(readFileSync(join(path, "notes.txt"), "utf8")).toBe(replaced ? "unrelated\n" : "original\n");
		if (kind === "redirect") {
			unlinkSync(dirname(path));
			renameSync(`${dirname(path)}-aside`, dirname(path));
		}
		const pin = tryAcquireWorktreeLock(agentDir, path, true);
		pin?.close();
		expect(pin).toBeDefined();
	});
});
