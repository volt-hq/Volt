import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { IrohRemoteAuditLogger } from "../../../src/core/remote/iroh/audit.ts";
import { writeIrohRemoteHostState } from "../../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { getDefaultSessionDirPath, SessionManager } from "../../../src/core/session-manager.ts";
import { DEFAULT_REGENERABLE_IGNORED } from "../../../src/daemon/state.ts";
import { classifyWorktreeStatus } from "../../../src/daemon/worktree-lifecycle.ts";
import { WorktreeManager } from "../../../src/daemon/worktree-manager.ts";
import { createIrohRemoteHostStateFixture } from "../../utilities/iroh-host-state.ts";
import { createHarness } from "../harness.ts";
import { createPrReviewGitSeed } from "../pr-review-git-fixture.ts";

let seed: ReturnType<typeof createPrReviewGitSeed>;
beforeAll(() => {
	seed = createPrReviewGitSeed("base\n", "PR head");
});
afterAll(() => seed?.dispose());
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

async function fixture(options: { maxWorktreesPerWorkspace?: number; regenerableIgnored?: string[] } = {}) {
	const harness = await createHarness({ settings: { lsp: { enabled: false } } });
	cleanups.push(() => harness.cleanup());
	const root = realpathSync(harness.tempDir);
	const source = join(root, "workspace");
	seed.copyTo(source, join(root, "remote.git"));
	writeFileSync(join(source, ".gitignore"), "node_modules/\ndist/\n.env\n");
	mkdirSync(join(source, "build"));
	writeFileSync(join(source, "build", "release.sh"), "#!/bin/sh\n");
	mkdirSync(join(source, "packages", "build"), { recursive: true });
	writeFileSync(join(source, "packages", "build", "package.json"), "{}\n");
	git(source, "add", ".gitignore", "build", "packages");
	git(source, "commit", "-m", "ignore generated output");
	const base = git(source, "rev-parse", "HEAD");
	const workspace = { name: "project", path: source };
	const agentDir = join(root, "agent");
	const statePath = join(root, "state.json");
	await writeIrohRemoteHostState(statePath, createIrohRemoteHostStateFixture({ workspaces: [workspace] }));
	const state = new IrohRemoteHostStateManager({ statePath });
	const manager = new WorktreeManager({
		agentDir,
		stateManager: state,
		auditLogger: new IrohRemoteAuditLogger({ sink: { write: () => {} } }),
		maxWorktreesPerWorkspace: options.maxWorktreesPerWorkspace ?? 1,
		hasActiveRuntimeForSession: () => false,
		reserveSessionsForRemoval: () => () => {},
		...(options.regenerableIgnored === undefined
			? {}
			: { getRegenerableIgnoredPatterns: () => options.regenerableIgnored ?? [] }),
	});
	const create = async (id: string) => {
		const result = await manager.create(workspace, { id });
		if (!result.ok) throw new Error(result.error);
		await manager.bindSession(workspace.name, id, `session-${id}`);
		return result.worktree;
	};
	/** A disposable checkout the daemon made under an older per-workspace folder name. */
	const createInFolder = async (folder: string, id: string) => {
		const path = join(agentDir, "worktrees", folder, id);
		mkdirSync(join(agentDir, "worktrees", folder), { recursive: true });
		git(source, "worktree", "add", path, "-b", `volt/${id}`, "main");
		const record = {
			id,
			workspaceName: workspace.name,
			path,
			branch: `volt/${id}`,
			baseRef: "main",
			createdAt: Date.now(),
			disposable: true,
			sessionIds: [],
		};
		await state.upsertWorktree(record);
		await manager.bindSession(workspace.name, id, `session-${id}`);
		return record;
	};
	/** A stored session working in `cwd`, as a conversation opened there leaves it. */
	const storeSession = async (cwd: string, id: string) => {
		const session = await SessionManager.create(cwd, getDefaultSessionDirPath(agentDir), { id });
		await session.logWriter.appendMessage({ role: "user", content: "Retained conversation", timestamp: Date.now() });
		await session.closePersistence();
	};
	return { root, source, base, workspace, agentDir, state, manager, create, createInFolder, storeSession };
}

describe("#1404 regenerable ignored content", () => {
	const status = (...entries: string[]) => entries.map((entry) => `${entry}\0`).join("");
	const classify = (...entries: string[]) =>
		classifyWorktreeStatus(status(...entries), DEFAULT_REGENERABLE_IGNORED, []);

	it("treats ignored dependency and build output as clean", () => {
		expect(classify()).toEqual({ clean: true, regenerablePaths: [] });
		expect(
			classify(
				"!! node_modules/",
				"!! packages/ai/dist/",
				"!! packages/ai/tsconfig.build.tsbuildinfo",
				"!! .volt/npm/package.json",
				"!! build/DerivedData/",
				"!! build/DerivedData",
				"!! .husky/_/pre-commit",
			),
		).toEqual({
			clean: true,
			regenerablePaths: [
				"node_modules/",
				"packages/ai/dist/",
				"packages/ai/tsconfig.build.tsbuildinfo",
				".volt/npm/package.json",
				"build/DerivedData/",
				"build/DerivedData",
				".husky/_/pre-commit",
			],
		});
	});

	it("covers a path inside a matching directory only when that directory holds no tracked files", () => {
		const tracked = ["build/release.sh", "packages/build/package.json", ".husky/pre-commit"];
		const judge = (...entries: string[]) =>
			classifyWorktreeStatus(status(...entries), DEFAULT_REGENERABLE_IGNORED, tracked).clean;
		expect(judge("!! build/.env")).toBe(false);
		expect(judge("!! build/cache/")).toBe(false);
		// A pattern that matches the path itself still covers it under a tracked folder.
		expect(judge("!! build/node_modules/", "!! packages/build/dist/", "!! build/out.tsbuildinfo")).toBe(true);
		expect(judge("!! .husky/_/pre-commit", "!! packages/build/node_modules/pkg/index.js")).toBe(true);
		expect(judge("!! dist/.env")).toBe(true);
		// The folder on a case-insensitive disk can differ in case from the index.
		expect(
			classifyWorktreeStatus(status("!! dist/.env"), DEFAULT_REGENERABLE_IGNORED, ["Dist/README.md"]).clean,
		).toBe(false);
	});

	it("ignores trailing spaces in a directory pattern as Git does", () => {
		expect(classifyWorktreeStatus(status("!! dist/", "!! out/a.js"), ["dist/ ", "out/ "], []).clean).toBe(true);
	});

	it("matches case-sensitively", () => {
		expect(classifyWorktreeStatus(status("!! out/", "!! a/out/"), ["out/"], []).clean).toBe(true);
		for (const entry of ["!! OUT/", "!! Out/", "!! a/OUT/x.js"])
			expect(classifyWorktreeStatus(status(entry), ["out/"], []), entry).toEqual({
				clean: false,
				regenerablePaths: [],
			});
	});

	it("blocks a path that did not decode as UTF-8", () => {
		expect(classify("!! x\uFFFD.tsbuildinfo")).toEqual({ clean: false, regenerablePaths: [] });
		expect(classify("!! node_modules/", "!! \uFFFD/dist/")).toEqual({ clean: false, regenerablePaths: [] });
	});

	it("blocks on any other entry", () => {
		for (const entries of [
			["!! node_modules/", "!! .env"],
			["!! packages/a/.volt/npm/state.json"],
			["?? notes.txt"],
			[" M value.txt"],
			["R  node_modules/moved.js", "value.txt"],
			["!! ../outside/node_modules/"],
		]) {
			expect(classify(...entries)).toEqual({ clean: false, regenerablePaths: [] });
		}
		expect(
			classifyWorktreeStatus("!! node_modules/\0", ["/out/"], []),
			"a configured list replaces the default",
		).toEqual({ clean: false, regenerablePaths: [] });
	});
});

/** Dependency and build output as `npm install` and a build leave it. */
function addGeneratedOutput(checkout: string): void {
	mkdirSync(join(checkout, "node_modules", "pkg"), { recursive: true });
	writeFileSync(join(checkout, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
	mkdirSync(join(checkout, "packages", "a", "dist"), { recursive: true });
	writeFileSync(join(checkout, "packages", "a", "dist", "out.js"), "export {};\n");
}

describe("#1404 worktree capacity reclamation", () => {
	it("does not count a checkout deleted outside Volt toward capacity", async () => {
		const f = await fixture();
		const gone = await f.create("gone");
		rmSync(gone.path, { recursive: true, force: true });
		git(f.source, "worktree", "prune");

		expect(await f.manager.create(f.workspace, { id: "next" })).toMatchObject({ ok: true });
		// The stale record stays until prune; it simply no longer holds capacity.
		expect((await f.state.listWorktrees()).map((record) => record.id).sort()).toEqual(["gone", "next"]);
	});

	it("reclaims and restores a checkout in an older per-workspace folder", async () => {
		const f = await fixture();
		const record = await f.createInFolder("--legacy-workspace--", "legacy");

		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
		expect(existsSync(record.path)).toBe(false);

		const restored = await f.manager.resolveSessionWorktree(f.workspace.name, "session-legacy");
		expect(restored?.path).toBe(record.path);
		expect(restored?.checkoutArchive).toBeUndefined();
		expect(git(record.path, "rev-parse", "HEAD")).toBe(f.base);
	});

	it("never reclaims a checkout whose path is under the recovery folder", async () => {
		const f = await fixture();
		const record = await f.createInFolder("recovery", "stray");

		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "ownership_changed",
		});
		expect(existsSync(record.path)).toBe(true);
	});

	it("archives a checkout holding only regenerable ignored output", async () => {
		const f = await fixture();
		const record = await f.create("built");
		addGeneratedOutput(record.path);

		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
		expect(existsSync(record.path)).toBe(false);
		// Capacity is free again for the next checkout.
		expect(await f.manager.create(f.workspace, { id: "next" })).toMatchObject({ ok: true });
	});

	it("removes a checkout holding only regenerable output without keeping that output in recovery", async () => {
		const f = await fixture();
		const record = await f.create("built");
		addGeneratedOutput(record.path);

		expect(await f.manager.remove(f.workspace, record.id)).toEqual({ ok: true });
		expect(existsSync(record.path)).toBe(false);
		const recoveries = await f.manager.listRecoveryCheckouts();
		expect(recoveries).toHaveLength(1);
		expect(existsSync(join(recoveries[0], "value.txt"))).toBe(true);
		expect(existsSync(join(recoveries[0], "node_modules"))).toBe(false);
		expect(readdirSync(join(recoveries[0], "packages", "a"))).toEqual([]);
	});

	it("keeps a checkout whose ignored files are not regenerable", async () => {
		const f = await fixture();
		const record = await f.create("secret");
		addGeneratedOutput(record.path);
		writeFileSync(join(record.path, ".env"), "TOKEN=irreplaceable\n");

		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "dirty",
		});
		expect(await f.manager.remove(f.workspace, record.id)).toEqual({
			ok: false,
			error: "worktree_dirty",
			detail: "dirty",
		});
		expect(existsSync(join(record.path, ".env"))).toBe(true);
		expect(existsSync(join(record.path, "node_modules", "pkg", "index.js"))).toBe(true);
	});

	it("keeps an ignored file in a tracked folder named like build output", async () => {
		const f = await fixture();
		const record = await f.create("scripts");
		writeFileSync(join(record.path, "build", ".env"), "TOKEN=irreplaceable\n");

		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "dirty",
		});
		expect(await f.manager.remove(f.workspace, record.id)).toEqual({
			ok: false,
			error: "worktree_dirty",
			detail: "dirty",
		});
		expect(existsSync(join(record.path, "build", ".env"))).toBe(true);
		expect(await f.manager.listRecoveryCheckouts()).toEqual([]);
	});

	it("still reclaims dependency output inside a tracked folder named like build output", async () => {
		const f = await fixture();
		const addDependencies = (checkout: string) => {
			mkdirSync(join(checkout, "packages", "build", "node_modules", "pkg"), { recursive: true });
			writeFileSync(join(checkout, "packages", "build", "node_modules", "pkg", "index.js"), "\n");
		};
		const archived = await f.create("nested");
		addDependencies(archived.path);
		expect(await f.manager.archiveDisposable(f.workspace.name, archived.id)).toEqual({ removed: true });

		const removed = await f.create("nested-remove");
		addDependencies(removed.path);
		expect(await f.manager.remove(f.workspace, removed.id)).toEqual({ ok: true });
		const recoveries = await f.manager.listRecoveryCheckouts();
		expect(recoveries).toHaveLength(1);
		expect(existsSync(join(recoveries[0], "packages", "build", "package.json"))).toBe(true);
		expect(existsSync(join(recoveries[0], "packages", "build", "node_modules"))).toBe(false);
	});

	it("keeps a checkout whose loss would remove a session's working directory", async () => {
		const f = await fixture();
		const record = await f.create("subfolder");
		addGeneratedOutput(record.path);
		const output = join(record.path, "packages", "a", "dist");
		await f.storeSession(output, "session-in-output");

		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "session_directory",
		});
		expect(existsSync(join(output, "out.js"))).toBe(true);
		expect(await f.manager.create(f.workspace, { id: "next" })).toEqual({
			ok: false,
			error: "worktree_limit_reached",
		});

		// An empty folder Git does not report is lost the same way.
		rmSync(join(record.path, "packages", "a"), { recursive: true });
		mkdirSync(join(record.path, "scratch"));
		await f.storeSession(join(record.path, "scratch"), "session-in-scratch");
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "session_directory",
		});
		expect(existsSync(join(record.path, "scratch"))).toBe(true);
	});

	it("reclaims a checkout whose sessions work in folders restore recreates", async () => {
		const f = await fixture();
		const record = await f.create("tracked-folder");
		addGeneratedOutput(record.path);
		await f.storeSession(record.path, "session-at-root");
		await f.storeSession(join(record.path, "packages", "build"), "session-in-package");
		// A folder that is already gone is not lost by reclamation.
		await f.storeSession(join(record.path, "missing"), "session-in-missing");

		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
		const restored = await f.manager.resolveSessionWorktree(f.workspace.name, "session-in-package");
		expect(restored?.path).toBe(record.path);
		expect(existsSync(join(record.path, "packages", "build", "package.json"))).toBe(true);
	});

	it("protects every ignored file when the configured list is empty", async () => {
		const f = await fixture({ regenerableIgnored: [] });
		const record = await f.create("built");
		addGeneratedOutput(record.path);

		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "dirty",
		});
		expect(existsSync(join(record.path, "node_modules", "pkg", "index.js"))).toBe(true);
	});

	it("archives committed work that is not merged and restores its exact commit", async () => {
		const f = await fixture();
		const record = await f.create("unpublished");
		writeFileSync(join(record.path, "value.txt"), "unique work\n");
		git(record.path, "commit", "-am", "unpublished");
		const head = git(record.path, "rev-parse", "HEAD");

		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
		expect(existsSync(record.path)).toBe(false);
		expect(git(f.source, "rev-parse", record.branch)).toBe(head);

		const restored = await f.manager.resolveSessionWorktree(f.workspace.name, "session-unpublished");
		expect(restored?.path).toBe(record.path);
		expect(git(record.path, "rev-parse", "HEAD")).toBe(head);
		expect(git(record.path, "status", "--porcelain")).toBe("");
	});

	it("reclaims an idle checkout with unmerged commits to admit the next one", async () => {
		const f = await fixture();
		const record = await f.create("unpublished");
		writeFileSync(join(record.path, "value.txt"), "unique work\n");
		git(record.path, "commit", "-am", "unpublished");
		addGeneratedOutput(record.path);

		expect(await f.manager.create(f.workspace, { id: "next" })).toMatchObject({ ok: true });
		expect(existsSync(record.path)).toBe(false);
		const archived = (await f.state.listWorktrees()).find((entry) => entry.id === record.id);
		expect(archived?.checkoutArchive?.head).toBe(git(f.source, "rev-parse", record.branch));
	});
});
