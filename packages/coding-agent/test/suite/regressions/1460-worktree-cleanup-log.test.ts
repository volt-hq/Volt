/**
 * Automatic worktree cleanup writes one audit entry for each result, and a
 * skipped worktree's entry gives the real reason (#1460). The whole daemon runs
 * here, because how it wires cleanup decides how often a result is logged.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IrohRemoteAuditEvent } from "../../../src/core/remote/iroh/audit.ts";
import type { IrohRemoteWorkspaceWorktree } from "../../../src/core/remote/iroh/state.ts";
import { createDaemonClient } from "../../../src/daemon/control-client.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { runVoltDaemon } from "../../../src/daemon/main.ts";
import { getDaemonPaths } from "../../../src/daemon/paths.ts";
import { probeDaemon } from "../../../src/daemon/spawn.ts";
import { tryAcquireWorktreeLock } from "../../../src/daemon/worktree-lock.ts";
import { getWorktreeCheckoutPath } from "../../../src/daemon/worktree-manager.ts";
import { writeDaemonStateFile } from "../../utilities/iroh-host-state.ts";
import { createPrReviewGitSeed } from "../pr-review-git-fixture.ts";

const WORKTREE_IDS = ["clean", "changed", "moved", "old-record", "held"] as const;
type WorktreeId = (typeof WORKTREE_IDS)[number];

let seed: ReturnType<typeof createPrReviewGitSeed>;
beforeAll(() => {
	seed = createPrReviewGitSeed("base\n", "PR head");
});
afterAll(() => seed?.dispose());
const cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: ["ignore", "pipe", "pipe"] });
}

/** Five worktrees past their retention deadline, recorded in the state file a daemon will start from. */
async function seedOverdueWorktrees() {
	const root = realpathSync.native(mkdtempSync(join(tmpdir(), "volt-1460-")));
	cleanups.push(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	const workspace = { name: "project", path: join(root, "workspace") };
	seed.copyTo(workspace.path, join(root, "remote.git"));
	writeFileSync(join(workspace.path, ".git", "info", "exclude"), "node_modules/\n");

	const checkout = (id: WorktreeId) => getWorktreeCheckoutPath(agentDir, workspace.path, id);
	const createdAt = Date.now() - 2 * 60 * 60 * 1000;
	const worktrees = WORKTREE_IDS.map((id): IrohRemoteWorkspaceWorktree => {
		const branch = `volt/${id}`;
		git(workspace.path, "worktree", "add", checkout(id), "-b", branch);
		const sessionId = `session-${id}`;
		return {
			id,
			workspaceName: workspace.name,
			path: checkout(id),
			branch,
			createdAt,
			disposable: true,
			// Records from before #1405 name their creator, but not where it worked.
			...(id === "old-record"
				? { sessionIds: [], createdBySessionId: sessionId }
				: { sessionIds: [sessionId], defaultSessionIds: [sessionId] }),
		};
	});
	writeFileSync(join(checkout("changed"), "notes.txt"), "unsaved\n");
	git(checkout("moved"), "switch", "-c", "elsewhere");
	mkdirSync(join(checkout("old-record"), "node_modules"));
	writeFileSync(join(checkout("old-record"), "node_modules", "index.js"), "\n");
	await writeDaemonStateFile(agentDir, { workspaces: [workspace], worktrees });
	return { agentDir, checkout };
}

/** Run a daemon without a network endpoint; resolves once it answers, with what stops it. */
async function startDaemon(agentDir: string): Promise<{ stop(): Promise<number> }> {
	const daemon = runVoltDaemon({ agentDir, foreground: false }, [
		createIrohDaemonService({ relayMode: "disabled" }, { loadIrohModule: () => ({}) }),
	]);
	await vi.waitFor(async () => expect((await probeDaemon(agentDir)).healthy).toBe(true), { timeout: 20_000 });
	const probe = await probeDaemon(agentDir);
	let stopped: Promise<number> | undefined;
	const stop = () => {
		stopped ??= (async () => {
			const client = createDaemonClient({
				socketPath: probe.socketPath,
				client: "cli",
				version: "test",
				...(probe.authToken === undefined ? {} : { authToken: probe.authToken }),
				reconnect: false,
			});
			try {
				await client.connect();
				await client.request({ type: "shutdown" });
				return await daemon;
			} finally {
				await client.close();
			}
		})();
		return stopped;
	};
	cleanups.push(stop);
	return { stop };
}

function readCleanupEntries(agentDir: string): IrohRemoteAuditEvent[] {
	return readFileSync(getDaemonPaths(agentDir).auditPath, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as IrohRemoteAuditEvent)
		.filter((event) => event.type.startsWith("worktree_retention_"));
}

describe("#1460 worktree cleanup audit log", () => {
	it("logs each result once and names a skip by its real reason", async () => {
		const { agentDir, checkout } = await seedOverdueWorktrees();
		// What a Volt process with a conversation open in the checkout holds.
		const lock = tryAcquireWorktreeLock(agentDir, checkout("held"), true);
		if (!lock) throw new Error("The worktree lock was not acquired");
		cleanups.push(() => lock.close());

		const daemon = await startDaemon(agentDir);
		await vi.waitFor(
			() => {
				const logged = new Set(readCleanupEntries(agentDir).map((event) => event.details?.worktreeId));
				expect([...logged].sort()).toEqual([...WORKTREE_IDS].sort());
			},
			{ timeout: 30_000, interval: 100 },
		);
		// The log is complete only once the daemon has stopped: a repeated entry follows the first.
		expect(await daemon.stop()).toBe(0);

		const skipped = (id: WorktreeId, reason: string) => ({
			type: "worktree_retention_skipped",
			workspace: "project",
			success: false,
			details: { worktreeId: id, reason },
		});
		const entries = readCleanupEntries(agentDir).map(({ timestamp: _timestamp, ...entry }) => entry);
		// Cleanups may finish in any order.
		entries.sort((a, b) => String(a.details?.worktreeId).localeCompare(String(b.details?.worktreeId)));
		expect(entries).toEqual([
			skipped("changed", "dirty"),
			{
				type: "worktree_retention_removed",
				workspace: "project",
				success: true,
				details: { worktreeId: "clean" },
			},
			skipped("held", "busy"),
			skipped("moved", "ownership_changed"),
			skipped("old-record", "session_directory"),
		]);

		expect(WORKTREE_IDS.filter((id) => existsSync(checkout(id)))).toEqual(["changed", "moved", "old-record", "held"]);
	}, 90_000);
});
