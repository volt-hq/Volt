/**
 * #1390, #1569: a phone lists a checkout's base branches and recent commits
 * before any conversation exists. The `review_refs` query on a `review`
 * workspace stream reads the directory a conversation opened at the source
 * would run in, and lists what the `review` intent's `base` and `ref`
 * completions list there: commits only for a phone that may start a review, in
 * a trusted project.
 *
 * #1627: a worktree's folder that is no Git checkout is refused to a phone as a
 * missing one is, also inside another repository, whose refs stay private.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { uuidv7 } from "@hansjm10/volt-agent-core";
import { type IntentOption, QUERY_SCHEMAS, type QueryResult } from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { afterEach, describe, expect, it } from "vitest";
import { getDefaultSessionDir, SessionManager } from "../../../src/core/session-manager.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import type { ExtensionInventoryProbeOutput } from "../../../src/daemon/extension-inventory.ts";
import { createIrohDaemonService } from "../../../src/daemon/iroh-service.ts";
import type {
	ExtensionInventoryLaunchRequest,
	LaunchedExtensionInventory,
	WorkerLauncher,
} from "../../../src/daemon/worker-launcher.ts";
import { WorktreeManager } from "../../../src/daemon/worktree-manager.ts";
import { nativeIrohAvailable, type PairedPhone, pairPhone } from "../../utilities/daemon-phone.ts";
import type { RemotePhone } from "../../utilities/remote-phone.ts";
import { createDaemonHarness, type DaemonHarness } from "../daemon-harness.ts";
import { InProcessWorkerLauncher } from "../in-process-worker-launcher.ts";

type ReviewRefs = QueryResult<"review_refs">;

const ANSWER = Compile(QUERY_SCHEMAS.review_refs.result);

/** When every commit here was made: past five years, Git's relative date is whole years, the same in every read. */
const COMMIT_DATE = "2015-03-01T12:00:00Z";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

function git(cwd: string, args: readonly string[], input?: string): string {
	return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		encoding: "utf8",
		env: { ...process.env, GIT_AUTHOR_DATE: COMMIT_DATE, GIT_COMMITTER_DATE: COMMIT_DATE },
		...(input === undefined ? {} : { input }),
		stdio: ["pipe", "pipe", "pipe"],
	}).trim();
}

/** Commit at `path` with `subject` as the whole message, before a first read there: reads are kept for 5 seconds. */
function commit(path: string, subject: string): void {
	const identity = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false"];
	git(path, [...identity, "commit", "-q", "--allow-empty", "--allow-empty-message", "-F", "-"], subject);
}

/**
 * A repository at `path` without a remote: a commit for each of `subjects`, oldest first, on `main`, which `refs`
 * (full names) are at too.
 */
function repository(path: string, refs: readonly string[] = [], subjects: readonly string[] = ["base"]): string {
	mkdirSync(path, { recursive: true });
	git(path, ["init", "-q", "--initial-branch=main"]);
	for (const subject of subjects) commit(path, subject);
	git(path, ["update-ref", "--stdin"], refs.map((ref) => `create ${ref} HEAD\n`).join(""));
	return path;
}

/** The settings that make the project at `path` need trust. */
function projectSettings(path: string): void {
	mkdirSync(join(path, ".volt"));
	writeFileSync(join(path, ".volt", "settings.json"), "{}\n");
}

/** Hosts conversations in this process, and answers an inventory with the trust the daemon decided for it. */
class TrustEchoLauncher extends InProcessWorkerLauncher {
	launchExtensionInventory({ projectTrusted }: ExtensionInventoryLaunchRequest): LaunchedExtensionInventory {
		const output: ExtensionInventoryProbeOutput = { ok: true, projectTrusted, extensions: [], reviewEngines: [] };
		return { result: Promise.resolve(output), kill: () => {} };
	}
}

async function daemon(workerLauncher?: WorkerLauncher): Promise<DaemonHarness> {
	const harness = await createDaemonHarness({
		extensions: [createIrohDaemonService({ relayMode: "disabled" })],
		...(workerLauncher === undefined ? {} : { workerLauncher }),
	});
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

/** A new conversation at `placement`, and what its `review` intent completes an empty `base` and `ref` with. */
async function conversationAt(
	paired: PairedPhone,
	placement: { workingDirectory?: string; worktreeId?: string } = {},
): Promise<{ phone: RemotePhone; baseCompletions: string[]; refCompletions: IntentOption[] }> {
	const stream = await paired.openConversation({ target: "new", sessionId: uuidv7(), ...placement });
	expect(stream.handshake).toMatchObject({ success: true });
	const phone = stream.phone!;
	await phone.hello();
	const complete = async (field: "base" | "ref"): Promise<IntentOption[]> => {
		const outcome = await phone.query("intent_completions", { intent: "review", field, prefix: "" });
		if (outcome.type !== "result") throw new Error(`No completions: ${JSON.stringify(outcome.reason)}`);
		return (outcome.data as QueryResult<"intent_completions">).completions;
	};
	const baseCompletions = (await complete("base")).map((completion) => completion.value);
	return { phone, baseCompletions, refCompletions: await complete("ref") };
}

/** The `ref` completions that name `commits`. */
const asCompletions = (commits: ReviewRefs["commits"]) =>
	commits.map(({ sha, subject, date }) => ({ value: sha, label: subject, description: date }));

/** A managed worktree of the repository at `workingDirectory` (the workspace root's without), created as a phone does. */
async function createWorktree(paired: PairedPhone, worktreeName: string, workingDirectory?: string): Promise<string> {
	const phone = await workspaceStream(paired, "workspaceManagement", "manage_worktrees");
	const created = await phone.intent("create_worktree", {
		worktreeName,
		baseRef: "main",
		...(workingDirectory === undefined ? {} : { workingDirectory }),
	});
	expect(created).toMatchObject({ type: "accepted" });
	return (created as { result: { worktree: { branch: string } } }).result.worktree.branch;
}

/** The checkout path of the harness workspace's worktree `id`. */
async function checkoutPath(harness: DaemonHarness, id: string): Promise<string> {
	const worktrees = await harness.services.stateManager.listWorktrees(harness.workspaceName);
	return worktrees.find((worktree) => worktree.id === id)!.path;
}

/** A stored conversation in the worktree `worktreeId`, bound to it. */
async function boundSession(harness: DaemonHarness, worktreeId: string): Promise<string> {
	const manager = await SessionManager.create(
		await checkoutPath(harness, worktreeId),
		getDefaultSessionDir(harness.agentDir),
	);
	await manager.logWriter.appendMessage({ role: "user", content: "work there", timestamp: Date.now() });
	const { sessionId } = manager.getSessionRef()!;
	await manager.closePersistence();
	const { workspaceName } = harness;
	const bound = await harness.control.request({ type: "worktree_bind", workspaceName, worktreeId, sessionId });
	expect(bound).toMatchObject({ type: "ok" });
	return sessionId;
}

const unavailable = { type: "query_error", reason: { code: "unavailable" } };
const failed = { type: "query_error", reason: { code: "failed", message: "review_refs_failed" } };

describe.runIf(nativeIrohAvailable)("#1390 review_refs on a review workspace stream", () => {
	it("lists each source's branches and commits as a conversation there completes them, and opens none", async () => {
		const harness = await daemon();
		// One more than an answer carries, so the oldest is left out.
		const changes = Array.from({ length: 28 }, (_, index) => `change ${index + 1}`);
		repository(
			harness.workspacePath,
			["refs/heads/zeta", "refs/heads/root-only"],
			[...changes, `long ${"x".repeat(100)}`, "read /srv/app/config.json first", ""],
		);
		const nestedPath = repository(join(harness.workspacePath, "nested"), [
			"refs/heads/develop",
			"refs/heads/nested-only",
			"refs/remotes/origin/develop",
			"refs/remotes/origin/release/2026.12",
		]);
		const paired = await pair(harness);
		const worktreeBranch = await createWorktree(paired, "fix-login", "nested");
		commit(nestedPath, "after the worktree");
		// A conversation in a folder loads the workspace root's project, so what the folder holds needs no trust.
		projectSettings(nestedPath);

		const phone = await reviewStream(paired);
		const root = await reviewRefs(phone);
		const nested = await reviewRefs(phone, { workingDirectory: "nested" });
		const worktree = await reviewRefs(phone, { sourceWorktreeId: "fix-login" });

		expect(root).toEqual({
			workspaceName: harness.workspaceName,
			baseBranches: ["main", "root-only", "zeta"],
			commits: expect.any(Array),
			truncated: false,
		});
		expect(root.commits.map((listed) => listed.sha)).toEqual(
			git(harness.workspacePath, ["log", "-n", "30", "--format=%h"]).split("\n"),
		);
		expect(root.commits.map((listed) => listed.subject)).toEqual([
			undefined,
			"read [redacted path] first",
			`long ${"x".repeat(72)}...`,
			...changes.slice(1).reverse(),
		]);
		for (const { date } of root.commits) expect(date).toMatch(/^\d+ years ago$/);
		expect(nested.workspaceName).toBe(harness.workspaceName);
		// The local `develop` stands for its origin twin too.
		expect(nested.baseBranches).toEqual(["main", "develop", "nested-only", worktreeBranch, "origin/release/2026.12"]);
		expect(nested.commits.map((listed) => listed.subject)).toEqual(["after the worktree", "base"]);
		// A worktree has its repository's branches, not those of the workspace root, and its own checkout's commits.
		expect(worktree).toEqual({ ...nested, commits: nested.commits.slice(1) });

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
			expect(conversation.refCompletions, JSON.stringify(placement)).toEqual(asCompletions(refs.commits));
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

	it("reads commits only where the project a conversation there would load is trusted", async () => {
		const harness = await daemon(new TrustEchoLauncher());
		repository(harness.workspacePath);
		const paired = await pair(harness);
		await createWorktree(paired, "fetched");
		const checkout = (await harness.services.stateManager.listWorktrees(harness.workspaceName))[0]!.path;
		projectSettings(checkout);
		const inventories = await workspaceStream(paired, "workspaceDiscovery", "extensions");
		const inventoryTrust = async (params: object): Promise<boolean> => {
			const outcome = await inventories.query("extension_inventory", params);
			if (outcome.type !== "result") throw new Error(`No inventory: ${JSON.stringify(outcome.reason)}`);
			return (outcome.data as QueryResult<"extension_inventory">).projectTrusted;
		};
		const source = { sourceWorktreeId: "fetched" };
		const phone = await reviewStream(paired);

		// Nothing in the workspace itself needs trust.
		expect(await inventoryTrust({})).toBe(true);
		expect((await reviewRefs(phone)).commits.map((listed) => listed.subject)).toEqual(["base"]);

		expect(await inventoryTrust({ worktreeId: "fetched" })).toBe(false);
		expect((await conversationAt(paired, { worktreeId: "fetched" })).refCompletions).toEqual([]);
		const withheld = await reviewRefs(phone, source);
		expect(withheld).toMatchObject({ baseBranches: ["main", expect.any(String)], commits: [] });

		// Had the withheld answer read the commits, the next would still be that read, without the new one.
		commit(checkout, "after the withheld answer");
		new ProjectTrustStore(harness.agentDir).set(harness.workspacePath, true);
		const listed = await reviewRefs(phone, source);
		expect(listed.commits.map(({ subject }) => subject)).toEqual(["after the withheld answer", "base"]);
		expect(listed.baseBranches).toEqual(withheld.baseBranches);
		expect(await inventoryTrust({ worktreeId: "fetched" })).toBe(true);
	}, 120_000);

	it("answers empty lists where there is nothing to list: a source it cannot read fails with one code and no host path", async () => {
		const harness = await daemon();
		const paired = await pair(harness);
		const outside = await reviewStream(paired);
		expect(await reviewRefs(outside)).toEqual({
			workspaceName: harness.workspaceName,
			baseBranches: [],
			commits: [],
			truncated: false,
		});
		// A repository without a commit yet.
		repository(join(harness.workspacePath, "unborn"), [], []);
		expect(await reviewRefs(outside, { workingDirectory: "unborn" })).toEqual({
			workspaceName: harness.workspaceName,
			baseBranches: [],
			commits: [],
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

	it("lists 50 branches and says when there are more, and no commits to a phone that may only observe", async () => {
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
			commits: [{ sha: expect.any(String), subject: "base", date: expect.any(String) }],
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
			commits: [],
			truncated: false,
		});
	}, 120_000);

	it.each([{ around: "no repository" }, { around: "another repository" }])(
		"refuses a worktree's folder that is no checkout as a missing one, with $around around it",
		async ({ around }) => {
			const harness = await daemon(new TrustEchoLauncher());
			repository(harness.workspacePath);
			const paired = await pair(harness);
			const worktrees: Array<{ id: string; path: string; sessionId: string }> = [];
			for (const id of ["missing", "stale", "rewritten"]) {
				await createWorktree(paired, id);
				const sessionId = await boundSession(harness, id);
				worktrees.push({ id, path: await checkoutPath(harness, id), sessionId });
			}
			const enclosing = dirname(harness.workspacePath);
			if (around === "another repository") {
				repository(enclosing, ["refs/heads/enclosing-branch"], ["enclosing subject"]);
			}
			for (const { id, path } of worktrees) {
				const pointer = readFileSync(join(path, ".git"));
				git(harness.workspacePath, ["worktree", "remove", "--force", path]);
				if (id === "missing") continue;
				mkdirSync(path);
				// What a failed removal leaves, and what a program writes there after one that worked.
				if (id === "stale") writeFileSync(join(path, ".git"), pointer);
				writeFileSync(join(path, "output.txt"), "output\n");
			}

			const reviews = await reviewStream(paired);
			const inventories = await workspaceStream(paired, "workspaceDiscovery", "extensions");
			const handshakes: unknown[] = [];
			for (const { id, sessionId } of worktrees) {
				const created = await paired.openConversation({ target: "new", sessionId: uuidv7(), worktreeId: id });
				expect(created.handshake, id).toMatchObject({ success: false, outcome: "invalid_conversation_target" });
				const resumed = await paired.openConversation({ target: "session", sessionId });
				expect(resumed.handshake, id).toMatchObject({ success: false, outcome: "session_unavailable" });
				handshakes.push(created.handshake, resumed.handshake);
				expect(await reviews.query("review_refs", { sourceWorktreeId: id }), id).toMatchObject(failed);
				expect(await inventories.query("extension_inventory", { worktreeId: id }), id).toMatchObject({
					type: "query_error",
					reason: { code: "failed", message: "worktree_not_found" },
				});
			}
			expect((await harness.status()).workers).toEqual([]);

			if (around === "another repository") {
				const received = JSON.stringify([...handshakes, ...reviews.frames, ...inventories.frames]);
				const commitId = git(enclosing, ["rev-parse", "--short", "HEAD"]);
				for (const text of ["enclosing-branch", "enclosing subject", commitId])
					expect(received).not.toContain(text);
			}
		},
		120_000,
	);

	it("opens an adopted worktree and a restored one, and lists their refs", async () => {
		const harness = await daemon();
		repository(harness.workspacePath, ["refs/heads/topic"]);
		const paired = await pair(harness);
		const { workspaceName } = harness;
		const outside = join(dirname(harness.workspacePath), "outside");
		git(harness.workspacePath, ["worktree", "add", "-q", outside, "-b", "adopted"]);
		expect(
			await harness.control.request({
				type: "worktree_adopt",
				workspaceName,
				path: outside,
				worktreeName: "adopted",
			}),
		).toMatchObject({ type: "worktree_result" });
		const restoredBranch = await createWorktree(paired, "restored");
		const sessionId = await boundSession(harness, "restored");
		const path = await checkoutPath(harness, "restored");
		const archiver = new WorktreeManager({
			agentDir: harness.agentDir,
			stateManager: harness.services.stateManager,
			auditLogger: harness.services.auditLogger,
			reserveSessionsForRemoval: () => () => {},
		});
		expect(await archiver.archiveDisposable(workspaceName, "restored")).toEqual({ removed: true });
		expect(existsSync(path)).toBe(false);

		const branches = ["main", "adopted", "topic", restoredBranch];
		expect((await conversationAt(paired, { worktreeId: "adopted" })).baseCompletions).toEqual(branches);
		const resumed = await paired.openConversation({ target: "session", sessionId });
		expect(resumed.handshake).toMatchObject({ success: true, sessionId });
		expect(existsSync(path)).toBe(true);

		const reviews = await reviewStream(paired);
		for (const sourceWorktreeId of ["adopted", "restored"]) {
			expect((await reviewRefs(reviews, { sourceWorktreeId })).baseBranches, sourceWorktreeId).toEqual(branches);
		}
	}, 120_000);
});
