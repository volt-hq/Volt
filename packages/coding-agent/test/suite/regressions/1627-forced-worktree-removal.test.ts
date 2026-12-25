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
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ControlResponse, ControlWorktreeStatus } from "../../../src/daemon/control-protocol.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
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
	}).trim();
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

/** A managed worktree's checkout path. */
async function createWorktree(harness: DaemonHarness, worktreeName: string): Promise<string> {
	const { workspaceName } = harness;
	const created = await harness.control.request({ type: "worktree_create", workspaceName, worktreeName });
	if (created.type !== "worktree_result") throw new Error(`not created: ${JSON.stringify(created)}`);
	return created.worktree.path;
}

/** A Git worktree beside the workspace, which Volt adopted as `adopted`. */
async function adoptWorktree(harness: DaemonHarness): Promise<string> {
	const path = join(dirname(harness.workspacePath), "outside");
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

/** The ids of the worktrees the daemon keeps a record of. */
const recorded = async (harness: DaemonHarness): Promise<string[]> =>
	(await harness.services.stateManager.listWorktrees(harness.workspaceName)).map((worktree) => worktree.id);

/** The paths of the worktrees Git knows. */
const knownToGit = (harness: DaemonHarness): string[] =>
	git(harness.workspacePath, "worktree", "list", "--porcelain")
		.split("\n")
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

describe("#1627 a forced worktree removal", () => {
	it("succeeds while a program writes into an ignored folder", async () => {
		const harness = await daemon();
		const path = await createWorktree(harness, "dev");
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
		expect(knownToGit(harness)).not.toContain(path);
		await exited;
		expect(existsSync(path)).toBe(false);
	}, 60_000);

	it.each([
		{ name: "an earlier failed removal left", files: { ".git": "", "README.md": "repository\n" } },
		{ name: "a program wrote again", files: { [join(".next", "out.txt")]: "output" } },
	])(
		"deletes the folder $name, which a removal without force keeps",
		async ({ files }) => {
			const harness = await daemon();
			const path = await createWorktree(harness, "again");
			// Names the worktree's Git directory, which goes with the removal.
			const pointer = readFileSync(join(path, ".git"), "utf8");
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
		},
		60_000,
	);

	describe("keeps a locked worktree and its files", () => {
		const keepsLocked = async (harness: DaemonHarness): Promise<void> => {
			const path = await createWorktree(harness, "held");
			writeFileSync(join(path, "README.md"), "changed\n");
			writeFileSync(join(path, "untracked.txt"), "untracked\n");
			git(harness.workspacePath, "worktree", "lock", path);
			const before = contents(path);

			expect(await remove(harness, "held", true)).toMatchObject({ type: "error", code: "git_failed" });
			expect(await list(harness)).toMatchObject([{ id: "held" }]);
			expect(contents(path)).toEqual(before);
		};

		it("in Volt's worktrees folder", async () => {
			await keepsLocked(await daemon());
		}, 60_000);

		// Git lists the real path then, and the record has the one through the link.
		it.skipIf(process.platform === "win32")(
			"where that folder is a symbolic link",
			async () => {
				const harness = await daemon();
				const worktrees = join(realpathSync.native(harness.agentDir), "worktrees");
				const elsewhere = join(dirname(harness.workspacePath), "elsewhere");
				rmSync(worktrees, { recursive: true, force: true });
				mkdirSync(elsewhere);
				symlinkSync(elsewhere, worktrees, "dir");
				await keepsLocked(harness);
				expect(readdirSync(elsewhere)).toHaveLength(1);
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

	it("keeps the worktree when the workspace's name went to another repository", async () => {
		const harness = await daemon();
		const path = await createWorktree(harness, "kept");
		writeFileSync(join(path, "untracked.txt"), "untracked\n");
		const before = contents(path);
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

		expect(await remove(harness, "kept", true)).toMatchObject({ type: "error", code: "git_failed" });
		expect(await recorded(harness)).toEqual(["kept"]);
		expect(contents(path)).toEqual(before);
	}, 60_000);

	it("drops the record of an adopted worktree Git no longer knows, and leaves the folder", async () => {
		const harness = await daemon();
		const path = await adoptWorktree(harness);
		git(harness.workspacePath, "worktree", "remove", "--force", path);
		mkdirSync(path);
		writeFileSync(join(path, "notes.txt"), "notes\n");

		expect(await remove(harness, "adopted", true)).toMatchObject({ type: "ok" });
		expect(await recorded(harness)).toEqual([]);
		expect(contents(path)).toEqual({ [join(path, "notes.txt")]: "notes\n" });
	}, 60_000);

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
