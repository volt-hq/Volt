/**
 * #108: a workspace can hold several repositories, and a phone lists all of
 * its worktrees at once. Each worktree's summary names the repository it was
 * made from in `repositoryPath`, as the `repositories` query names it, and
 * nothing a phone receives tells where a checkout is on the host.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	INTENT_SCHEMAS,
	type IrohRemoteWorktreeSummary,
	QUERY_SCHEMAS,
	type QueryResult,
} from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { nativeIrohAvailable, type PairedPhone, pairPhone } from "../../utilities/daemon-phone.ts";
import type { RemotePhone } from "../../utilities/remote-phone.ts";
import { createDaemonHarness } from "../daemon-harness.ts";

const CREATED = Compile(INTENT_SCHEMAS.create_worktree.output);
const LISTED = Compile(QUERY_SCHEMAS.worktrees.result);

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
	vi.unstubAllEnvs();
});

function git(cwd: string, ...args: string[]): void {
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, stdio: ["ignore", "ignore", "pipe"] });
}

/** A repository at `path` with one commit, which holds `file`. */
function repository(path: string, file: string): void {
	mkdirSync(dirname(join(path, file)), { recursive: true });
	writeFileSync(join(path, file), "content\n");
	git(path, "init", "-q", "--initial-branch=main");
	git(path, "add", file);
	const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false"];
	git(path, ...identity, "commit", "-qm", "base");
}

/** No global Git configuration, which could rewrite a repository's remote. */
function withoutGlobalGitConfig(): void {
	const home = mkdtempSync(join(tmpdir(), "volt-worktree-repository-"));
	cleanups.push(async () => rmSync(home, { recursive: true, force: true }));
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
}

async function workspaceStream(
	paired: PairedPhone,
	mode: "workspaceDiscovery" | "workspaceManagement",
	purpose: string,
): Promise<RemotePhone> {
	const stream = await paired.openWorkspace(mode, purpose);
	expect(stream.handshake).toMatchObject({ success: true });
	const phone = stream.phone!;
	await phone.hello();
	return phone;
}

/** The summary `create_worktree` answers, checked against the contract. */
async function createWorktree(
	phone: RemotePhone,
	worktreeName: string,
	workingDirectory?: string,
): Promise<IrohRemoteWorktreeSummary> {
	const outcome = await phone.intent("create_worktree", {
		worktreeName,
		...(workingDirectory === undefined ? {} : { workingDirectory }),
	});
	if (outcome.type !== "accepted") throw new Error(`create_worktree failed: ${JSON.stringify(outcome.reason)}`);
	expect(CREATED.Check(outcome.result), JSON.stringify(outcome.result)).toBe(true);
	return (outcome.result as { worktree: IrohRemoteWorktreeSummary }).worktree;
}

async function query<K extends "worktrees" | "repositories">(phone: RemotePhone, name: K): Promise<QueryResult<K>> {
	const outcome = await phone.query(name);
	if (outcome.type !== "result") throw new Error(`${name} failed: ${JSON.stringify(outcome.reason)}`);
	return outcome.data as QueryResult<K>;
}

describe.runIf(nativeIrohAvailable)("#108 the source repository of a worktree", () => {
	it("tells a paired phone which repository each worktree was made from, and no host path", async () => {
		withoutGlobalGitConfig();
		const harness = await createDaemonHarness({ extensions: [createIrohDaemonService({ relayMode: "disabled" })] });
		cleanups.push(() => harness.dispose());
		repository(harness.workspacePath, "README.md");
		const nestedPath = join(harness.workspacePath, "Volt");
		repository(nestedPath, join("packages", "x", "index.ts"));
		git(nestedPath, "remote", "add", "origin", "https://github.com/owner/volt.git");
		const paired = await pairPhone(harness);
		cleanups.push(() => paired.close());

		const management = await workspaceStream(paired, "workspaceManagement", "manage_worktrees");
		const created = [
			await createWorktree(management, "from-root"),
			await createWorktree(management, "from-repository", "Volt"),
			await createWorktree(management, "from-folder", "Volt/packages/x"),
		];
		const listed = await query(management, "worktrees");
		expect(LISTED.Check(listed), JSON.stringify(listed)).toBe(true);

		for (const summaries of [created, listed.worktrees]) {
			const byId = new Map(summaries.map((summary) => [summary.id, summary]));
			expect([...byId.keys()].sort()).toEqual(["from-folder", "from-repository", "from-root"]);
			expect(byId.get("from-root")).not.toHaveProperty("repositoryPath");
			expect(byId.get("from-repository")).toHaveProperty("repositoryPath", "Volt");
			expect(byId.get("from-folder")).toHaveProperty("repositoryPath", "Volt");
		}

		const review = await workspaceStream(paired, "workspaceDiscovery", "review");
		const { repositories } = await query(review, "repositories");
		expect(repositories.map(({ repository, workingDirectory }) => ({ repository, workingDirectory }))).toEqual([
			{ repository: "owner/volt", workingDirectory: "Volt" },
		]);

		const checkouts = (await harness.services.stateManager.listWorktrees(harness.workspaceName)).map(
			(worktree) => worktree.path,
		);
		expect(checkouts).toHaveLength(3);
		const frames = JSON.stringify([...management.frames, ...review.frames]);
		for (const path of [dirname(harness.workspacePath), harness.workspacePath, harness.agentDir, ...checkouts]) {
			expect(frames).not.toContain(path);
			// As JSON writes it, with a Windows path's separators escaped.
			expect(frames).not.toContain(JSON.stringify(path).slice(1, -1));
		}
		expect(frames).not.toContain("sourceRootRelativePath");
	}, 120_000);
});
