/**
 * #1390: a phone lists a checkout's base branches before any conversation
 * exists. The `review_refs` query on a `review` workspace stream reads the
 * directory a conversation opened at the source would run in, and lists what
 * the `review` intent's `base` completions list there.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { uuidv7 } from "@hansjm10/volt-agent-core";
import { QUERY_SCHEMAS, type QueryResult } from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { afterEach, describe, expect, it } from "vitest";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import { nativeIrohAvailable, type PairedPhone, pairPhone } from "../../utilities/daemon-phone.ts";
import type { RemotePhone } from "../../utilities/remote-phone.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";

type ReviewRefs = QueryResult<"review_refs">;

const ANSWER = Compile(QUERY_SCHEMAS.review_refs.result);

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function git(cwd: string, args: readonly string[], input?: string): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		...(input === undefined ? {} : { input }),
		stdio: ["pipe", "pipe", "pipe"],
	}).trim();
}

/** A repository at `path` without a remote: one commit on `main`, which `refs` (full names) are at too. */
function repository(path: string, refs: readonly string[] = []): string {
	mkdirSync(path, { recursive: true });
	git(path, ["init", "-q", "--initial-branch=main"]);
	writeFileSync(join(path, "file.txt"), "content\n");
	git(path, ["add", "file.txt"]);
	const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false"];
	git(path, [...identity, "commit", "-qm", "base"]);
	const head = git(path, ["rev-parse", "HEAD"]);
	git(path, ["update-ref", "--stdin"], refs.map((ref) => `create ${ref} ${head}\n`).join(""));
	return path;
}

async function daemon(): Promise<DaemonHarness> {
	const harness = await createDaemonHarness({ extensions: [createIrohDaemonService({ relayMode: "disabled" })] });
	cleanups.push(() => harness.dispose());
	return harness;
}

async function pair(harness: DaemonHarness): Promise<PairedPhone> {
	const paired = await pairPhone(harness);
	cleanups.push(() => paired.close());
	return paired;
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

const reviewStream = (paired: PairedPhone): Promise<RemotePhone> =>
	workspaceStream(paired, "workspaceDiscovery", "review");

/** What `review_refs` answers for `source`, checked against the contract. */
async function reviewRefs(phone: RemotePhone, source?: object): Promise<ReviewRefs> {
	const outcome = await phone.query("review_refs", source);
	if (outcome.type !== "result") throw new Error(`review_refs failed: ${JSON.stringify(outcome.reason)}`);
	expect(ANSWER.Check(outcome.data), JSON.stringify(outcome.data)).toBe(true);
	return outcome.data as ReviewRefs;
}

/** A new conversation at `placement`, and what its `review` intent completes an empty `base` with. */
async function conversationAt(
	paired: PairedPhone,
	placement: { workingDirectory?: string; worktreeId?: string } = {},
): Promise<{ phone: RemotePhone; baseCompletions: string[] }> {
	const stream = await paired.openConversation({ target: "new", sessionId: uuidv7(), ...placement });
	expect(stream.handshake).toMatchObject({ success: true });
	const phone = stream.phone!;
	await phone.hello();
	const outcome = await phone.query("intent_completions", { intent: "review", field: "base", prefix: "" });
	if (outcome.type !== "result") throw new Error(`No completions: ${JSON.stringify(outcome.reason)}`);
	const { completions } = outcome.data as QueryResult<"intent_completions">;
	return { phone, baseCompletions: completions.map((completion) => completion.value) };
}

/** A managed worktree of the repository at `workingDirectory`, created as a phone does. */
async function createWorktree(paired: PairedPhone, worktreeName: string, workingDirectory: string): Promise<string> {
	const phone = await workspaceStream(paired, "workspaceManagement", "manage_worktrees");
	const created = await phone.intent("create_worktree", { worktreeName, workingDirectory, baseRef: "main" });
	expect(created).toMatchObject({ type: "accepted" });
	return (created as { result: { worktree: { branch: string } } }).result.worktree.branch;
}

const unavailable = { type: "query_error", reason: { code: "unavailable" } };
const failed = { type: "query_error", reason: { code: "failed", message: "review_refs_failed" } };

describe.runIf(nativeIrohAvailable)("#1390 review_refs on a review workspace stream", () => {
	it("lists each source's base branches as a conversation there completes them, and opens none", async () => {
		const harness = await daemon();
		repository(harness.workspacePath, ["refs/heads/zeta", "refs/heads/root-only"]);
		repository(join(harness.workspacePath, "nested"), [
			"refs/heads/develop",
			"refs/heads/nested-only",
			"refs/remotes/origin/develop",
			"refs/remotes/origin/release/2026.12",
		]);
		const paired = await pair(harness);
		const worktreeBranch = await createWorktree(paired, "fix-login", "nested");

		const phone = await reviewStream(paired);
		const root = await reviewRefs(phone);
		const nested = await reviewRefs(phone, { workingDirectory: "nested" });
		const worktree = await reviewRefs(phone, { sourceWorktreeId: "fix-login" });

		expect(root).toEqual({
			workspaceName: harness.workspaceName,
			baseBranches: ["main", "root-only", "zeta"],
			truncated: false,
		});
		expect(nested.workspaceName).toBe(harness.workspaceName);
		// The local `develop` stands for its origin twin too.
		expect(nested.baseBranches).toEqual(["main", "develop", "nested-only", worktreeBranch, "origin/release/2026.12"]);
		// A worktree has its repository's branches, not those of the workspace root.
		expect(worktree).toEqual(nested);

		// The other purposes serve no `review_refs`, and none of this opened a conversation.
		for (const [mode, purpose] of [
			["workspaceDiscovery", "list_sessions"],
			["workspaceManagement", "manage_worktrees"],
		] as const) {
			const other = await workspaceStream(paired, mode, purpose);
			expect(await other.query("review_refs"), purpose).toMatchObject(unavailable);
		}
		expect((await harness.status()).workers).toEqual([]);
		expect(await harness.services.workspaceSessions.list(harness.workspaceName)).toEqual([]);

		for (const { placement, refs } of [
			{ placement: {}, refs: root },
			{ placement: { workingDirectory: "nested" }, refs: nested },
			{ placement: { worktreeId: "fix-login" }, refs: worktree },
		]) {
			const conversation = await conversationAt(paired, placement);
			expect(conversation.baseCompletions, JSON.stringify(placement)).toEqual(refs.baseBranches);
			expect(await conversation.phone.query("review_refs")).toMatchObject(unavailable);
		}
	}, 120_000);

	it("reads the repository a workspace folder is inside, as a conversation there does", async () => {
		const harness = await daemon();
		repository(dirname(harness.workspacePath), ["refs/heads/outer"]);
		const paired = await pair(harness);
		const { baseBranches } = await reviewRefs(await reviewStream(paired));
		expect(baseBranches).toEqual(["main", "outer"]);
		expect((await conversationAt(paired)).baseCompletions).toEqual(baseBranches);
	}, 120_000);

	it("answers an empty list outside Git only: a source it cannot read fails with one code and no host path", async () => {
		const harness = await daemon();
		const paired = await pair(harness);
		const outside = await reviewStream(paired);
		expect(await reviewRefs(outside)).toEqual({
			workspaceName: harness.workspaceName,
			baseBranches: [],
			truncated: false,
		});

		const broken = join(harness.workspacePath, "broken");
		mkdirSync(broken);
		writeFileSync(join(broken, ".git"), `gitdir: ${join(harness.workspacePath, "gone.git")}\n`);
		repository(join(harness.workspacePath, "nested"));
		await createWorktree(paired, "removed", "nested");
		const removed = await harness.services.stateManager.listWorktrees(harness.workspaceName);
		expect(removed.map((worktree) => worktree.id)).toEqual(["removed"]);
		for (const { path } of removed) rmSync(path, { recursive: true });

		const phone = await reviewStream(paired);
		for (const source of [
			{ workingDirectory: "broken" },
			{ workingDirectory: "missing" },
			{ sourceWorktreeId: "unknown" },
			{ sourceWorktreeId: "removed" },
		]) {
			expect(await phone.query("review_refs", source), JSON.stringify(source)).toMatchObject(failed);
		}
		expect(
			await phone.query("review_refs", { workingDirectory: "nested", sourceWorktreeId: "removed" }),
		).toMatchObject({ type: "query_error", reason: { code: "invalid_input" } });
		// A workspace whose folder is gone is not a folder outside Git.
		rmSync(harness.workspacePath, { recursive: true });
		expect(await phone.query("review_refs")).toMatchObject(failed);

		const frames = JSON.stringify([...outside.frames, ...phone.frames]);
		for (const path of [dirname(harness.workspacePath), harness.workspacePath, harness.agentDir]) {
			expect(frames).not.toContain(path);
			// As JSON writes it, with a Windows path's separators escaped.
			expect(frames).not.toContain(JSON.stringify(path).slice(1, -1));
		}
	}, 120_000);

	it("lists 50 branches and says when there are more, to a phone that may only observe", async () => {
		const harness = await daemon();
		const topics = Array.from({ length: 50 }, (_, index) => `topic-${String(index).padStart(2, "0")}`);
		// A name the completions leave out is not one more branch to tell of.
		const unlisted = `long-${"x".repeat(80)}`;
		repository(
			harness.workspacePath,
			[...topics, unlisted].map((name) => `refs/heads/${name}`),
		);
		const paired = await pair(harness);
		expect(await reviewRefs(await reviewStream(paired))).toEqual({
			workspaceName: harness.workspaceName,
			baseBranches: ["main", ...topics.slice(0, 49)],
			truncated: true,
		});

		git(harness.workspacePath, ["branch", "-D", topics[0]!]);
		const client = await harness.services.stateManager.getClient(paired.nodeId);
		if (client === undefined) throw new Error("The phone is not paired");
		expect(
			await harness.control.request({
				type: "client_access_update",
				clientNodeId: paired.nodeId,
				expectedRevision: client.rpcGrant.revision,
				allowedTools: ["read"],
				rpcCapabilities: ["conversation.observe.v1"],
			}),
		).toMatchObject({ type: "client_access_updated" });
		expect(await reviewRefs(await reviewStream(paired))).toEqual({
			workspaceName: harness.workspaceName,
			baseBranches: ["main", ...topics.slice(1)],
			truncated: false,
		});
	}, 120_000);
});
