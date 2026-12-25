/**
 * A managed worktree a conversation created for itself with its `worktree`
 * tool (`createdBySessionId`): the daemon reclaims it like a bound session's
 * once that conversation is idle, restores it for that conversation, and never
 * binds the conversation to it, whose cwd stays where it started.
 */

import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { IrohRemoteAuditLogger } from "../src/core/remote/iroh/audit.ts";
import { writeIrohRemoteHostState } from "../src/core/remote/iroh/state.ts";
import { IrohRemoteHostStateManager } from "../src/core/remote/iroh/state-manager.ts";
import { getDefaultSessionDirPath, SessionManager } from "../src/core/session-manager.ts";
import { WorktreeManager } from "../src/daemon/worktree-manager.ts";
import { createHarness } from "./suite/harness.ts";
import { createPrReviewGitSeed } from "./suite/pr-review-git-fixture.ts";
import { createIrohRemoteHostStateFixture } from "./utilities/iroh-host-state.ts";

let seed: ReturnType<typeof createPrReviewGitSeed>;
beforeAll(() => {
	seed = createPrReviewGitSeed("base\n", "PR head");
});
afterAll(() => seed.dispose());
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
	const harness = await createHarness({ settings: { lsp: { enabled: false } } });
	cleanups.push(() => harness.cleanup());
	// Native: the daemon spells checkout paths with short names expanded.
	const root = realpathSync.native(harness.tempDir);
	const source = join(root, "workspace");
	seed.copyTo(source, join(root, "remote.git"));
	const workspace = { name: "project", path: source };
	const agentDir = join(root, "agent");
	mkdirSync(agentDir);
	const statePath = join(root, "state.json");
	await writeIrohRemoteHostState(statePath, createIrohRemoteHostStateFixture({ workspaces: [workspace] }));
	const state = new IrohRemoteHostStateManager({ statePath });
	const active = new Set<string>();
	const manager = new WorktreeManager({
		agentDir,
		stateManager: state,
		auditLogger: new IrohRemoteAuditLogger({ sink: { write: () => {} } }),
		hasActiveRuntimeForSession: (_workspace, id) => active.has(id),
		reserveSessionsForRemoval: (_workspace, ids) => (ids.some((id) => active.has(id)) ? undefined : () => {}),
	});
	/** A stored conversation that started in the workspace's own checkout. */
	const conversation = async () => {
		const session = await SessionManager.create(source, getDefaultSessionDirPath(agentDir));
		const ref = session.getSessionRef()!;
		await session.closePersistence();
		return ref;
	};
	return { source, workspace, state, manager, active, conversation };
}

describe("a managed worktree a conversation created for itself", () => {
	it("is reclaimed once that conversation is idle, without binding the conversation to it", async () => {
		const f = await fixture();
		const creator = await f.conversation();
		const created = await f.manager.create(f.workspace, {
			id: "visited",
			createdBySessionId: creator.sessionId,
			createdBySessionRef: creator,
		});
		if (!created.ok) throw new Error(created.error);
		expect(created.worktree).toMatchObject({ createdBySessionId: creator.sessionId, sessionIds: [] });
		// Without a creator, the checkout may still await its first attach and stays.
		const orphan = await f.manager.create(f.workspace, { id: "orphan" });
		if (!orphan.ok) throw new Error(orphan.error);
		expect(await f.manager.archiveDisposable(f.workspace.name, "orphan")).toEqual({
			removed: false,
			reason: "pending_launch",
		});

		f.active.add(creator.sessionId);
		expect(await f.manager.archiveDisposable(f.workspace.name, "visited")).toEqual({
			removed: false,
			reason: "busy",
		});
		expect(existsSync(created.worktree.path)).toBe(true);

		f.active.delete(creator.sessionId);
		expect(await f.manager.archiveDisposable(f.workspace.name, "visited")).toEqual({ removed: true });
		expect(existsSync(created.worktree.path)).toBe(false);
		const archived = (await f.state.listWorktrees()).find((record) => record.id === "visited");
		expect(archived).toMatchObject({ createdBySessionId: creator.sessionId, sessionIds: [] });
		expect(archived?.checkoutArchive).toBeDefined();
		// The conversation lives where it started: resuming it does not land in the worktree.
		expect(await f.state.findWorktreeForSession(f.workspace.name, creator.sessionId)).toBeUndefined();
	});

	it("is restored for the conversation that created it, and for no other", async () => {
		const f = await fixture();
		const creator = await f.conversation();
		const other = await f.conversation();
		const created = await f.manager.create(f.workspace, {
			id: "parked",
			createdBySessionId: creator.sessionId,
			createdBySessionRef: creator,
		});
		if (!created.ok) throw new Error(created.error);
		const path = created.worktree.path;
		expect(await f.manager.archiveDisposable(f.workspace.name, "parked")).toEqual({ removed: true });

		await expect(f.manager.acquireLocalSessionWorktree(f.workspace.name, other, path)).rejects.toThrow(
			"does not match its stored cwd",
		);
		expect(existsSync(path)).toBe(false);

		const release = await f.manager.acquireLocalSessionWorktree(f.workspace.name, creator, path);
		try {
			expect(existsSync(path)).toBe(true);
			expect((await f.state.listWorktrees())[0].checkoutArchive).toBeUndefined();
			// Pinned for the conversation until it releases the pin.
			expect(await f.manager.archiveDisposable(f.workspace.name, "parked")).toEqual({
				removed: false,
				reason: "busy",
			});
		} finally {
			release();
		}
		expect(await f.manager.archiveDisposable(f.workspace.name, "parked")).toEqual({ removed: true });
	});
});
