import { execFileSync } from "node:child_process";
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
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { openDaemonConversation } from "../../../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../../../src/client/protocol-client.ts";
import { IrohRemoteAuditLogger } from "../../../src/core/remote/iroh/audit.ts";
import { writeIrohRemoteHostState } from "../../../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../../../src/core/remote/iroh/state-manager.ts";
import { getDefaultSessionDirPath, SessionManager } from "../../../src/core/session-manager.ts";
import { acquireSharedSQLiteSessionStore } from "../../../src/core/session-store/index.ts";
import { WORK_DIRECTORY_ENTRY_TYPE } from "../../../src/core/work-directory.ts";
import { DEFAULT_REGENERABLE_IGNORED } from "../../../src/daemon/state.ts";
import { classifyWorktreeStatus } from "../../../src/daemon/worktree-lifecycle.ts";
import {
	createDefaultWorktreeGitRunner,
	type WorktreeGitRunner,
	WorktreeManager,
} from "../../../src/daemon/worktree-manager.ts";
import { createIrohRemoteHostStateFixture } from "../../utilities/iroh-host-state.ts";
import { createDaemonHarness } from "../daemon-harness.ts";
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

async function fixture(
	options: { maxWorktreesPerWorkspace?: number; regenerableIgnored?: string[]; runGit?: WorktreeGitRunner } = {},
) {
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
		runGit: options.runGit,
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
		await manager.bindSession(workspace.name, result.worktree, `session-${id}`);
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
		await manager.bindSession(workspace.name, record, `session-${id}`);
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

	it("protects tracked descendants of a collapsed ignored directory, including case aliases", () => {
		for (const tracked of ["dist/README.md", "Dist/nested/README.md"]) {
			expect(classifyWorktreeStatus(status("!! dist/"), ["dist/"], [tracked])).toEqual({
				clean: false,
				regenerablePaths: [],
			});
		}
	});

	it("never widens a directory allowance past a negated exception", () => {
		for (const entry of ["!! dist/keep.txt", "!! dist/"]) {
			expect(classifyWorktreeStatus(status(entry), ["dist/", "!dist/keep.txt"], [])).toEqual({
				clean: false,
				regenerablePaths: [],
			});
		}
	});

	it("never broadens Git's byte or escape semantics into cleanup permission", () => {
		for (const [pattern, path] of [
			["cache-[!x]/", "cache-x/"],
			["cache-?/", "cache-é/"],
			["cache-\\?/", "cache-x/"],
			["cache/\t", "cache/"],
			["cache /", "cache/"],
		]) {
			expect(classifyWorktreeStatus(status(`!! ${path}`), [pattern], []).clean, pattern).toBe(false);
		}
		expect(classifyWorktreeStatus(status("!! !cache/"), ["\\!cache/"], []).clean).toBe(true);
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

	it("refuses a checkout replaced by a link to another clean repository", async () => {
		const f = await fixture();
		const record = await f.create("replaced");
		renameSync(record.path, join(f.root, "original"));
		addGeneratedOutput(f.source);
		symlinkSync(f.source, record.path, "junction");
		expect(await f.manager.remove(f.workspace, record.id)).toMatchObject({ ok: false, error: "worktree_dirty" });
		expect(existsSync(join(f.source, "node_modules", "pkg", "index.js"))).toBe(true);
		expect(await f.manager.listRecoveryCheckouts()).toEqual([]);
	});

	it("preserves recovery if a reported output's parent becomes a link after inspection", async () => {
		const gitRunner = createDefaultWorktreeGitRunner();
		let outside: string;
		let swapped = false;
		const f = await fixture({
			runGit: async (args, cwd, options) => {
				const result = await gitRunner(args, cwd, options);
				if (args.includes("submodule") && args[1].includes("recovery")) {
					const parent = join(args[1], "packages", "a");
					renameSync(parent, `${parent}-original`);
					symlinkSync(outside, parent, "junction");
					swapped = true;
				}
				return result;
			},
		});
		outside = join(f.root, "outside");
		mkdirSync(join(outside, "dist"), { recursive: true });
		writeFileSync(join(outside, "dist", "keep"), "private");
		const record = await f.create("changed");
		addGeneratedOutput(record.path);
		const result = await f.manager.remove(f.workspace, record.id);
		expect(swapped).toBe(true);
		expect(readFileSync(join(outside, "dist", "keep"), "utf8")).toBe("private");
		expect(result).toMatchObject({ ok: false, error: "worktree_dirty" });
		const [recovery] = await f.manager.listRecoveryCheckouts();
		expect((await f.manager.findWorktree(f.workspace.name, record.id))?.path).toBe(recovery);
		expect(existsSync(join(recovery, "node_modules"))).toBe(true);
	});

	it.each(["worktree", "repository"])("protects a nested Git %s inside ignored output", async (kind) => {
		const f = await fixture();
		const record = await f.create("outer");
		const nested = join(record.path, "dist", "subproject");
		if (kind === "worktree") {
			git(f.source, "worktree", "add", "--detach", nested, "HEAD");
			git(f.source, "worktree", "lock", nested);
		} else {
			git(f.source, "init", nested);
		}
		writeFileSync(join(nested, "notes"), "uncommitted");
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "dirty",
		});
		expect(await f.manager.remove(f.workspace, record.id)).toMatchObject({ ok: false, error: "worktree_dirty" });
		expect(readFileSync(join(nested, "notes"), "utf8")).toBe("uncommitted");
	});

	it.each([false, true])("keeps nested history in a tracked sibling (generated output: %s)", async (built) => {
		const f = await fixture();
		const record = await f.create("sibling");
		const nested = join(record.path, "packages", "build");
		git(nested, "init");
		git(nested, "add", "package.json");
		git(
			nested,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.test",
			"commit",
			"--no-gpg-sign",
			"-m",
			"local",
		);
		const head = git(nested, "rev-parse", "HEAD");
		if (built) addGeneratedOutput(record.path);
		expect(git(record.path, "status", "--porcelain", "--ignored=matching")).not.toContain("packages/build");
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "dirty",
		});
		expect(await f.manager.remove(f.workspace, record.id)).toMatchObject({ ok: false, error: "worktree_dirty" });
		expect(git(nested, "rev-parse", "HEAD")).toBe(head);
	});

	it("protects a nested checkout above separately reported output", async () => {
		const f = await fixture();
		const record = await f.create("tracked-parent");
		const parent = join(record.path, "packages", "build");
		git(parent, "init");
		mkdirSync(join(parent, "dist"));
		const draft = join(parent, "dist", "draft");
		writeFileSync(draft, "local work");
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "dirty",
		});
		expect(await f.manager.remove(f.workspace, record.id)).toMatchObject({ ok: false, error: "worktree_dirty" });
		expect(readFileSync(draft, "utf8")).toBe("local work");
	});

	it("keeps an exception inside a collapsed ignored directory for both cleanup paths", async () => {
		const f = await fixture({ regenerableIgnored: ["dist/", "!dist/keep.txt"] });
		const record = await f.create("excluded");
		mkdirSync(join(record.path, "dist"));
		writeFileSync(join(record.path, "dist", "keep.txt"), "keep");
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "dirty",
		});
		expect(await f.manager.remove(f.workspace, record.id)).toMatchObject({ ok: false, error: "worktree_dirty" });
		expect(readFileSync(join(record.path, "dist", "keep.txt"), "utf8")).toBe("keep");
	});

	it("does not strip a directory excluded by a negated Git character class", async () => {
		const f = await fixture({ regenerableIgnored: ["cache-[!x]/"] });
		writeFileSync(join(f.source, ".git", "info", "exclude"), "cache-x/\n");
		const record = await f.create("cache");
		mkdirSync(join(record.path, "cache-x"));
		const keep = join(record.path, "cache-x", "keep");
		writeFileSync(keep, "local");
		expect(git(record.path, "status", "--porcelain", "--ignored=matching")).toBe("!! cache-x/");
		expect(await f.manager.remove(f.workspace, record.id)).toMatchObject({ ok: false, error: "worktree_dirty" });
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "dirty",
		});
		expect(readFileSync(keep, "utf8")).toBe("local");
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

	it.each(["default", "custom"])("reclaims a checkout after deleting a %s-store TUI conversation", async (store) => {
		const daemon = await createDaemonHarness();
		cleanups.push(() => daemon.dispose());
		const { agentDir, stateManager, auditLogger } = daemon.services;
		seed.copyTo(daemon.workspacePath, join(agentDir, "remote.git"));
		const workspace = { name: daemon.workspaceName, path: daemon.workspacePath };
		const manager = new WorktreeManager({
			agentDir,
			stateManager,
			auditLogger,
			reserveSessionsForRemoval: () => () => {},
		});
		const created = await manager.create(workspace, { id: "tui" });
		if (!created.ok) throw new Error(created.error);
		const sessionDir = store === "custom" ? join(agentDir, "custom") : undefined;
		const { opened, transport } = await openDaemonConversation(await daemon.connect("tui"), {
			target: { kind: "new", sessionDir },
			spawn: { env: {}, config: {}, cwd: created.worktree.path, persist: true, session: {} },
			clientKey: "worktree-tui",
		});
		const client = new ProtocolClient({ followMoves: "reconnect" });
		await client.connect(transport);
		await client.stop();
		await daemon.workers.stopAll();
		const ref = await SessionManager.findForResume(
			sessionDir ?? getDefaultSessionDirPath(agentDir),
			opened.sessionId,
		);
		expect(await SessionManager.delete(ref!)).toBe(true);
		expect(await stateManager.findWorktreeForSession(workspace.name, opened.sessionId)).toMatchObject(
			store === "custom" ? { customSessionRefs: [ref] } : { defaultSessionIds: [opened.sessionId] },
		);
		expect(await manager.archiveDisposable(workspace.name, "tui")).toEqual({ removed: true });
		expect(existsSync(created.worktree.path)).toBe(false);
	});

	it("reclaims a checkout again after deleting an unbound conversation an earlier archive kept", async () => {
		const f = await fixture();
		const record = await f.create("adopted");
		// A resumed TUI conversation works in the checkout without a binding.
		await f.storeSession(record.path, "session-unbound");
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
		// Resuming that conversation restores the checkout it worked in.
		expect(await f.manager.resolveSessionWorktree(f.workspace.name, "session-unbound")).toMatchObject({
			path: record.path,
		});
		expect(existsSync(record.path)).toBe(true);

		const ref = await SessionManager.findForResume(getDefaultSessionDirPath(f.agentDir), "session-unbound");
		expect(await SessionManager.delete(ref!)).toBe(true);
		expect(await f.manager.create(f.workspace, { id: "next" })).toMatchObject({ ok: true });
		expect(existsSync(record.path)).toBe(false);
	});

	it("does not infer an ID-only binding's store from a same-ID default conversation an archive found", async () => {
		const f = await fixture();
		const record = await f.create("id-only");
		const custom = await SessionManager.create(record.path, join(f.root, "custom"));
		const sessionId = custom.getSessionId();
		await custom.closePersistence();
		await f.state.bindWorktreeSession(f.workspace.name, record.id, sessionId);
		await f.storeSession(record.path, sessionId);
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
		expect(await f.manager.resolveSessionWorktree(f.workspace.name, "session-id-only")).toMatchObject({
			path: record.path,
		});

		const ref = await SessionManager.findForResume(getDefaultSessionDirPath(f.agentDir), sessionId);
		expect(await SessionManager.delete(ref!)).toBe(true);
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "session_directory",
		});
		expect(existsSync(record.path)).toBe(true);
	});

	it("reclaims an ID-only creator's checkout when Git can restore every directory", async () => {
		const f = await fixture();
		const created = await f.manager.create(f.workspace, { id: "clean", createdBySessionId: "unknown" });
		if (!created.ok) throw new Error(created.error);
		const scratch = join(created.worktree.path, "scratch");
		mkdirSync(scratch);
		expect(await f.manager.archiveDisposable(f.workspace.name, "clean")).toEqual({
			removed: false,
			reason: "session_directory",
		});
		rmSync(scratch, { recursive: true });
		writeFileSync(join(f.source, ".git", "info", "exclude"), "*.tsbuildinfo\n");
		const output = join(created.worktree.path, "build", "out.tsbuildinfo");
		symlinkSync("../packages", output, "dir");
		expect(await f.manager.archiveDisposable(f.workspace.name, "clean")).toEqual({
			removed: false,
			reason: "session_directory",
		});
		rmSync(output);
		writeFileSync(output, "generated");
		expect(await f.manager.create(f.workspace, { id: "next" })).toMatchObject({ ok: true });
		expect(existsSync(created.worktree.path)).toBe(false);
	});

	it("does not infer an ID-only creator's store from either a default miss or a same-ID hit", async () => {
		const f = await fixture();
		const creator = await SessionManager.create(f.source, join(f.root, "custom"));
		const createdBySessionId = creator.getSessionId();
		const created = await f.manager.create(f.workspace, { id: "unknown", createdBySessionId });
		if (!created.ok) throw new Error(created.error);
		const { id, path } = created.worktree;
		const output = join(path, "dist");
		mkdirSync(output);
		await creator.logWriter.appendCustomEntry(WORK_DIRECTORY_ENTRY_TYPE, {
			managed: true,
			worktreeRoot: path,
			worktreeId: id,
			path: output,
		});
		await creator.closePersistence();
		const blocked = { removed: false, reason: "session_directory" };
		expect(await f.manager.archiveDisposable(f.workspace.name, id)).toEqual(blocked);
		await f.storeSession(f.source, createdBySessionId);
		expect(await f.manager.archiveDisposable(f.workspace.name, id)).toEqual(blocked);
		expect(existsSync(output)).toBe(true);
	});

	it.each(["default", "custom"])("frees capacity after confirmed deletion of a %s-store creator", async (store) => {
		const f = await fixture();
		const dir = store === "default" ? getDefaultSessionDirPath(f.agentDir) : join(f.root, "custom");
		const creator = await SessionManager.create(f.source, dir);
		const ref = creator.getSessionRef()!;
		await creator.closePersistence();
		const created = await f.manager.create(f.workspace, {
			id: "deleted",
			createdBySessionId: ref.sessionId,
			createdBySessionRef: ref,
		});
		if (!created.ok) throw new Error(created.error);
		expect(await SessionManager.delete(ref)).toBe(true);
		expect(await f.manager.create(f.workspace, { id: "next" })).toMatchObject({ ok: true });
		expect(existsSync(created.worktree.path)).toBe(false);
	});

	it("does not mistake a missing store, a different store or a replacement creator for deletion", async () => {
		const f = await fixture();
		const store = join(f.root, "custom");
		const creator = await SessionManager.create(f.source, store);
		const ref = creator.getSessionRef()!;
		await creator.closePersistence();
		const created = await f.manager.create(f.workspace, {
			id: "replaced",
			createdBySessionId: ref.sessionId,
			createdBySessionRef: ref,
		});
		if (!created.ok) throw new Error(created.error);
		const blocked = { removed: false, reason: "session_directory" };
		renameSync(store, `${store}-original`);
		expect(await f.manager.archiveDisposable(f.workspace.name, "replaced")).toEqual(blocked);
		expect(existsSync(store)).toBe(false);
		const other = await SessionManager.create(f.source, store);
		await other.closePersistence();
		expect(await f.manager.archiveDisposable(f.workspace.name, "replaced")).toEqual(blocked);
		renameSync(store, `${store}-other`);
		renameSync(`${store}-original`, store);
		await SessionManager.delete(ref);
		const replacement = await SessionManager.create(f.source, store, { id: ref.sessionId });
		await replacement.closePersistence();
		expect(await f.manager.archiveDisposable(f.workspace.name, "replaced")).toEqual(blocked);
		expect(existsSync(created.worktree.path)).toBe(true);
	});

	it("keeps the creator's ignored link to a tracked package until it enters the package directly", async () => {
		const f = await fixture();
		const creator = await SessionManager.create(f.source, getDefaultSessionDirPath(f.agentDir));
		const ref = creator.getSessionRef()!;
		const created = await f.manager.create(f.workspace, {
			id: "link",
			createdBySessionId: ref.sessionId,
			createdBySessionRef: ref,
		});
		if (!created.ok) throw new Error(created.error);
		const { id, path } = created.worktree;
		const named = join(path, "node_modules", "pkg");
		mkdirSync(join(path, "node_modules"));
		symlinkSync("../packages/build", named, "dir");
		const move = { managed: true, worktreeRoot: path, worktreeId: id };
		await creator.logWriter.appendCustomEntry(WORK_DIRECTORY_ENTRY_TYPE, { ...move, path: named });
		await creator.closePersistence();
		expect(await f.manager.archiveDisposable(f.workspace.name, id)).toEqual({
			removed: false,
			reason: "session_directory",
		});
		expect(existsSync(join(named, "package.json"))).toBe(true);
		// A different case spelling on Windows, unlike the link, survives restoration.
		const target = join(path, process.platform === "win32" ? "PACKAGES" : "packages", "build");
		expect(realpathSync.native(target)).toBe(realpathSync.native(named));
		const resumed = await SessionManager.open(ref);
		await resumed.logWriter.appendCustomEntry(WORK_DIRECTORY_ENTRY_TYPE, { ...move, path: target });
		await resumed.closePersistence();
		expect(await f.manager.archiveDisposable(f.workspace.name, id)).toEqual({ removed: true });
		const release = await f.manager.acquireLocalSessionWorktree(f.workspace.name, ref, target);
		release();
		expect(existsSync(join(target, "package.json"))).toBe(true);
	});

	it("restores a creator's path through a tracked link to a tracked directory", async () => {
		const f = await fixture();
		const creator = await SessionManager.create(f.source, getDefaultSessionDirPath(f.agentDir));
		const ref = creator.getSessionRef()!;
		const created = await f.manager.create(f.workspace, {
			id: "tracked-link",
			createdBySessionId: ref.sessionId,
			createdBySessionRef: ref,
		});
		if (!created.ok) throw new Error(created.error);
		const { id, path } = created.worktree;
		git(path, "config", "core.symlinks", "true");
		symlinkSync("packages", join(path, "alias"), "dir");
		git(path, "add", "alias");
		git(path, "commit", "-m", "track package alias");
		const named = join(path, "alias", "build");
		await creator.logWriter.appendCustomEntry(WORK_DIRECTORY_ENTRY_TYPE, {
			managed: true,
			worktreeRoot: path,
			worktreeId: id,
			path: named,
		});
		await creator.closePersistence();
		expect(await f.manager.archiveDisposable(f.workspace.name, id)).toEqual({ removed: true });
		const release = await f.manager.acquireLocalSessionWorktree(f.workspace.name, ref, named);
		release();
		expect(existsSync(join(named, "package.json"))).toBe(true);
	});

	it.each(["default", "custom"])("protects the %s-store creator's active branch without binding it", async (store) => {
		const f = await fixture();
		const creator = await SessionManager.create(
			f.source,
			store === "custom" ? join(f.root, "custom-sessions") : getDefaultSessionDirPath(f.agentDir),
		);
		const ref = creator.getSessionRef()!;
		if (store === "custom") await f.storeSession(f.source, ref.sessionId);
		const created = await f.manager.create(f.workspace, {
			id: "visited",
			createdBySessionId: ref.sessionId,
			createdBySessionRef: ref,
		});
		if (!created.ok) throw new Error(created.error);
		const { path, id } = created.worktree;
		addGeneratedOutput(path);
		const output = join(path, "packages", "a", "dist");
		await creator.logWriter.appendCustomEntry(WORK_DIRECTORY_ENTRY_TYPE, {
			managed: true,
			worktreeRoot: path,
			worktreeId: id,
			path: output,
		});
		await creator.closePersistence();
		expect(await f.manager.archiveDisposable(f.workspace.name, id)).toEqual({
			removed: false,
			reason: "session_directory",
		});
		expect(existsSync(output)).toBe(true);
		const resumed = await SessionManager.open(ref);
		await resumed.logWriter.appendCustomEntry(WORK_DIRECTORY_ENTRY_TYPE, { managed: false, path: f.source });
		await resumed.closePersistence();
		expect(await f.manager.archiveDisposable(f.workspace.name, id)).toEqual({ removed: true });
		expect(await f.state.findWorktreeForSession(f.workspace.name, ref.sessionId)).toBeUndefined();
	});

	it.each(["dist", "build"])("checks the bound custom-store cwd in %s without a default store", async (name) => {
		const f = await fixture();
		const record = await f.create("custom");
		const cwd = join(record.path, name);
		mkdirSync(cwd, { recursive: true });
		const session = await SessionManager.create(cwd, join(f.root, "custom-sessions"));
		const ref = session.getSessionRef()!;
		await session.closePersistence();
		await f.state.bindWorktreeSession(f.workspace.name, record.id, ref);
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual(
			name === "dist" ? { removed: false, reason: "session_directory" } : { removed: true },
		);
		const release = await f.manager.acquireLocalSessionWorktree(f.workspace.name, ref, cwd);
		release();
		expect(existsSync(cwd)).toBe(true);
	});

	it("defers an unlocated binding until it can verify the session directory", async () => {
		const f = await fixture();
		const record = await f.create("unlocated");
		addGeneratedOutput(record.path);
		const session = await SessionManager.create(join(record.path, "build"), join(f.root, "custom"));
		const ref = session.getSessionRef()!;
		await session.closePersistence();
		await f.state.bindWorktreeSession(f.workspace.name, record.id, ref.sessionId);
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "session_directory",
		});
		await f.state.bindWorktreeSession(f.workspace.name, record.id, ref);
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({ removed: true });
	});

	it("never treats a session database in ignored output as regenerable", async () => {
		const f = await fixture();
		const record = await f.create("store-inside");
		const session = await SessionManager.create(join(record.path, "build"), join(record.path, "dist", "sessions"));
		const ref = session.getSessionRef()!;
		await session.closePersistence();
		await f.state.bindWorktreeSession(f.workspace.name, record.id, ref);
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toMatchObject({ removed: false });
		expect(await f.manager.remove(f.workspace, record.id)).toMatchObject({ ok: false, error: "worktree_dirty" });
		const reopened = await SessionManager.openReadOnly(ref);
		await reopened.closePersistence();
	});

	// Windows cannot rename a directory containing an open SQLite database.
	it.skipIf(process.platform === "win32")(
		"checks the current custom store even with a lease on the old one",
		async () => {
			const f = await fixture();
			const record = await f.create("swapped");
			const store = join(f.root, "custom");
			const original = await SessionManager.create(record.path, store);
			const ref = original.getSessionRef()!;
			await original.closePersistence();
			await f.state.bindWorktreeSession(f.workspace.name, record.id, ref);
			const cwd = join(record.path, "dist");
			mkdirSync(cwd);
			const replacement = await SessionManager.create(cwd, `${store}-new`, { id: ref.sessionId });
			await replacement.closePersistence();
			const held = await acquireSharedSQLiteSessionStore(store);
			try {
				expect(await SessionManager.delete(ref)).toBe(true);
				renameSync(store, `${store}-old`);
				renameSync(`${store}-new`, store);
				expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
					removed: false,
					reason: "session_directory",
				});
				expect(existsSync(cwd)).toBe(true);
			} finally {
				await held.release();
			}
		},
	);

	it("does not trust a replacement session of the same id to establish a custom cwd", async () => {
		const f = await fixture();
		const record = await f.create("reused");
		const store = join(f.root, "custom");
		const output = join(record.path, "dist");
		mkdirSync(output);
		const original = await SessionManager.create(output, store);
		const ref = original.getSessionRef()!;
		await original.closePersistence();
		await f.state.bindWorktreeSession(f.workspace.name, record.id, ref);
		await SessionManager.delete(ref);
		const replacement = await SessionManager.create(record.path, store, { id: ref.sessionId });
		await replacement.closePersistence();
		expect(await f.manager.archiveDisposable(f.workspace.name, record.id)).toEqual({
			removed: false,
			reason: "session_directory",
		});
		expect(existsSync(output)).toBe(true);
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
