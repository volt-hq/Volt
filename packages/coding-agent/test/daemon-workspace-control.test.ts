import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createDaemonHarness, type DaemonClientHarness, daemonImplementations } from "./suite/daemon-harness.ts";
import { gitFixture } from "./utilities/git-fixture.ts";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const initRepository = gitFixture((cwd) => {
	git(cwd, "init", "-q", "--template=", "--initial-branch=main");
	git(cwd, "config", "core.hooksPath", "/dev/null");
	git(cwd, "config", "commit.gpgsign", "false");
	git(cwd, "config", "user.name", "Test");
	git(cwd, "config", "user.email", "test@example.test");
	writeFileSync(join(cwd, "tracked.txt"), "base");
	git(cwd, "add", "tracked.txt");
	git(cwd, "commit", "-q", "-m", "base");
});

async function createCheckout({ control, workspaceName, workspacePath }: DaemonClientHarness) {
	initRepository(workspacePath);
	const created = await control.request({
		type: "worktree_create",
		workspaceName,
		worktreeName: "topic",
		baseRef: "main",
	});
	expect(created).toMatchObject({
		type: "worktree_result",
		worktree: { workspaceName, id: "topic", branch: "volt/topic", baseRef: "main", sessionIds: [] },
	});
	if (created.type !== "worktree_result") throw new Error(`Unexpected ${created.type}`);
	const { path, branch } = created.worktree;
	expect(git(path, "branch", "--show-current")).toBe(branch);
	expect(git(path, "rev-parse", "HEAD")).toBe(git(workspacePath, "rev-parse", "main"));
	return created.worktree;
}

describe.each(daemonImplementations())("[%s] workspace control", (implementation) => {
	let harness: DaemonClientHarness;
	beforeEach(async () => {
		harness = await createDaemonHarness({ implementation, remote: { pullRequestDiscovery: false } });
		return () => harness.dispose();
	});

	it("reserves a live workspace name until it is unregistered", async () => {
		const { control, workspaceName: name, workspacePath } = harness;
		const other = join(dirname(workspacePath), "other");
		mkdirSync(other);
		const register = (path: string) => control.request({ type: "workspace_register", name, path });
		expect(await register(workspacePath)).toMatchObject({ type: "ok" });
		expect(await register(other)).toMatchObject({ type: "error", code: "workspace_name_taken" });
		expect((await harness.status()).workspaces).toMatchObject([{ name, path: workspacePath }]);
		expect(await control.request({ type: "workspace_unregister", name })).toMatchObject({ type: "ok" });
		expect((await harness.status()).workspaces).toEqual([]);
		expect(await register(other)).toMatchObject({ type: "ok" });
		expect((await harness.status()).workspaces).toMatchObject([{ name, path: other }]);
	});

	it("resolves a nested checkout directory and binds a session exactly once", async () => {
		const { control, workspaceName, workspacePath } = harness;
		const { id, path, branch } = await createCheckout(harness);
		const list = () => control.request({ type: "worktree_list", workspaceName });
		expect(await list()).toMatchObject({
			type: "worktrees_result",
			worktrees: [{ id, path, branch, workspaceName, available: true, dirty: false, sessionIds: [] }],
		});
		const nested = join(path, "src", "nested");
		mkdirSync(nested, { recursive: true });
		expect(await control.request({ type: "worktree_resolve", path: nested })).toMatchObject({
			type: "worktree_resolve_result",
			workspaceName,
			workspacePath,
			worktreeId: id,
			worktreePath: path,
		});
		const { sessionId } = await harness.createSession();
		const bind = (worktreeId: string) =>
			control.request({ type: "worktree_bind", workspaceName, worktreeId, sessionId });
		expect(await bind(id)).toMatchObject({ type: "ok" });
		expect(await bind(id)).toMatchObject({ type: "ok" });
		expect(await bind("missing")).toMatchObject({ type: "error", code: "worktree_not_found" });
		expect(await list()).toMatchObject({ type: "worktrees_result", worktrees: [{ id, sessionIds: [sessionId] }] });
	});

	it("protects dirty worktrees and leaves the branch after clean removal", async () => {
		const { control, workspaceName, workspacePath } = harness;
		const { id, path, branch } = await createCheckout(harness);
		const unregister = () => control.request({ type: "workspace_unregister", name: workspaceName });
		const remove = () => control.request({ type: "worktree_remove", workspaceName, worktreeId: id });
		const file = join(path, "tracked.txt");
		writeFileSync(file, "local edits");
		expect(await unregister()).toMatchObject({ type: "error", code: "workspace_has_worktrees" });
		expect(await remove()).toMatchObject({ type: "error", code: "worktree_dirty" });
		expect((await harness.status()).workspaces).toMatchObject([{ name: workspaceName, path: workspacePath }]);
		expect(await control.request({ type: "worktree_list", workspaceName })).toMatchObject({
			type: "worktrees_result",
			worktrees: [{ id, path, available: true, dirty: true }],
		});
		expect(readFileSync(file, "utf8")).toBe("local edits");

		writeFileSync(file, "base");
		expect(await remove()).toMatchObject({ type: "ok" });
		expect(existsSync(path)).toBe(false);
		expect(git(workspacePath, "rev-parse", "--verify", `refs/heads/${branch}`)).toBe(
			git(workspacePath, "rev-parse", "main"),
		);
		expect(await control.request({ type: "worktree_list", workspaceName })).toMatchObject({
			type: "worktrees_result",
			worktrees: [],
		});
		expect(await unregister()).toMatchObject({ type: "ok" });
		expect((await harness.status()).workspaces).toEqual([]);
	});
});
