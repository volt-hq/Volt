import { mkdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ExtensionContext } from "../../../src/core/extensions/index.ts";
import * as review from "../../../src/core/review.ts";
import { issueReviewOrigin, prepareProbeAdmission } from "../../../src/core/review-probe/admission.ts";
import { startConversationReview } from "../../../src/core/review-start.ts";
import { getReviewRun } from "../../../src/core/review-state.ts";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";
import { getWorktreeCheckoutPath } from "../../../src/daemon/worktree-manager.ts";
import { writeDaemonStateFile } from "../../utilities/iroh-host-state.ts";
import { probeHost, supportsProbeGit } from "../../utilities/probe-host.ts";
import { probeFixture, standard } from "../probe-fixture.ts";

afterEach(() => vi.restoreAllMocks());

it.runIf(supportsProbeGit).each(["local", "remote"] as const)(
	"binds the direct %s intent without a confirmation dialog or a new public field",
	async (profile) => {
		const f = await probeFixture(profile);
		const prepare = vi.spyOn(review, "prepareReviewWorkflow");
		const reply = Promise.withResolvers<void>();
		f.respond(() => reply.promise);
		const runId = await f.start({ ...standard, engine: "standard" });
		try {
			await f.expectLiveProgress(runId);
		} finally {
			reply.resolve();
		}
		const prepared = await prepare.mock.results[0].value;
		expect(prepared.probe?.runId).toBe(runId);
		expect(prepared.probe?.policy.root.path).toBe(f.root);
		expect(prepared.probe?.revision.headTree).toBe(prepared.resolution.identity.headTree);
		await f.source.work.settled(runId);
		const record = getReviewRun(f.source.session.sessionManager, runId);
		expect(record?.status).toBe("completed");
		const published = JSON.stringify([
			f.frames,
			f.source.session.sessionManager.getEntries(),
			f.source.work.get(runId),
		]);
		for (const privateValue of [
			"probeOrigin",
			"probeStart",
			"review origin",
			prepared.probe?.policy.digest,
			f.pack.manifestSha256,
			f.pack.volume,
			f.pack.installRoot,
			f.project.allow[0].recipeId,
		])
			expect(published).not.toContain(JSON.stringify(privateValue).slice(1, -1));
		f.respond();
		const rerun = await f.start({ runId, mode: "full" }, "review_rerun");
		await f.source.work.settled(rerun);
		expect((await prepare.mock.results[1].value).probe).toBeUndefined();
	},
);

it.each([false, true])("declines native permission with async store checks (also has authority: %s)", async (both) => {
	let current = true;
	const f = await probeFixture("remote", {
		revalidate: async () => current,
		...(both ? { authority: () => undefined } : {}),
	});
	const read = vi.spyOn(f.host, "readPolicy");
	f.respond(async () => {
		current = false;
	});
	const id = await f.start();
	await f.source.work.settled(id);
	expect(read).not.toHaveBeenCalled();
	expect(getReviewRun(f.source.session.sessionManager, id)?.status).toBe("completed");
});

it("rejects a remote starter without control and never reads policy", async () => {
	const f = await probeFixture("observe");
	const read = vi.spyOn(f.host, "readPolicy");
	expect((await f.send()).type).toBe("rejected");
	expect(read).not.toHaveBeenCalled();
});

it("does not treat a remote confirmation flag or implicit trust as native authority", async () => {
	const f = await probeFixture("remote");
	const prepare = vi.spyOn(review, "prepareReviewWorkflow");
	f.project.allowRemote = false;
	const id = await f.start();
	await f.source.work.settled(id);
	expect(getReviewRun(f.source.session.sessionManager, id)?.status).toBe("completed");
	f.project.allowRemote = true;
	f.decisions.clear();
	f.respond();
	await f.source.work.settled(await f.start());
	for (const result of prepare.mock.results) expect((await result.value).probe).toBeUndefined();
});

it.runIf(supportsProbeGit).each([null, false, true])(
	"requires exact saved approval for a remote probe under a trusted parent (project decision: %s)",
	async (decision) => {
		const f = await probeFixture("remote");
		const prepare = vi.spyOn(review, "prepareReviewWorkflow");
		f.decisions.clear();
		const store = new ProjectTrustStore(f.source.services.agentDir);
		store.set(dirname(f.root), true);
		if (decision !== null) store.set(f.root, decision);

		const id = await f.start();
		await f.source.work.settled(id);
		expect(getReviewRun(f.source.session.sessionManager, id)?.status).toBe("completed");
		const { probe } = await prepare.mock.results[0].value;
		if (decision === true) expect(probe?.runId).toBe(id);
		else expect(probe).toBeUndefined();
	},
);

it("does not grant ordinary, tool, setup, SDK or extension starts", async () => {
	const context = Promise.withResolvers<ExtensionContext>();
	const f = await probeFixture("local", {
		extension: (volt) => {
			volt.on("session_start", (_event, ctx) => context.resolve(ctx));
		},
	});
	const prepare = vi.spyOn(review, "prepareReviewWorkflow");
	const execute = vi.spyOn(review, "executeReviewWorkflow").mockImplementation(async ({ prepared }) => {
		await prepared.resolution.dispose();
		return { status: "cancelled" };
	});
	for (const input of [
		{ target: "uncommitted" },
		{ ...standard, tools: ["bash"] },
		{ ...standard, tools: ["bash"], setup: { command: "unused" } },
	]) {
		await f.source.work.settled(await f.start(input));
	}
	const { source } = f;
	for (const origin of [undefined, Symbol("review origin")]) {
		const { workId } = await startConversationReview(
			source.session,
			source.services,
			{ prepare, execute },
			{ kind: "uncommitted" },
			{ remote: false, engineParams: { streamlined: true } },
			origin,
		);
		await source.work.settled(workId);
	}
	const extensionRun = await (await context.promise).reviews.start({ target: { kind: "uncommitted" } });
	await source.work.settled(extensionRun.id);
	expect(prepare).toHaveBeenCalledTimes(6);
	for (const result of prepare.mock.results) expect((await result.value).probe).toBeUndefined();
});

it("requires the registered PR checkout and its distinct workspace trust subject; origins are single-use", async () => {
	const { source, root: repo } = await probeFixture();
	const agentDir = source.services.agentDir;
	const path = getWorktreeCheckoutPath(agentDir, repo, "head");
	mkdirSync(path, { recursive: true });
	const root = realpathSync.native(path);
	const { host } = probeHost(root, repo);
	const token = () => issueReviewOrigin(source, { profile: "local", host, revoked: new AbortController().signal });
	const options = {
		cwd: root,
		target: { kind: "pr" } as const,
		sessionManager: source.session.sessionManager,
		settingsManager: source.session.settingsManager,
		modelRegistry: source.session.modelRegistry,
	};
	expect(prepareProbeAdmission(token(), options)).toBeUndefined();
	await writeDaemonStateFile(agentDir, {
		workspaces: [{ name: "ws", path: repo }],
		worktrees: [
			{
				id: "head",
				workspaceName: "ws",
				path: root,
				branch: "volt/head",
				createdAt: 1,
				sessionIds: [],
				prReviewLaunches: [
					{
						sessionId: "review-session",
						requestFingerprint: "a".repeat(64),
						disposition: "created",
						sessionGeneration: "generation-1",
						storeId: "store-1",
						placement: {
							workspaceName: "ws",
							workspaceGeneration: 1,
							worktreeId: "head",
							cwd: root,
							sourceCwd: repo,
							commonDirectory: join(repo, ".git"),
							repositoryId: "github:github.com/owner/repo",
							headRepositoryId: "github:github.com/owner/repo",
							remote: "origin",
							pullRequest: {
								provider: "github",
								url: "https://github.com/owner/repo/pull/7",
								number: 7,
								title: "Change",
								repository: "owner/repo",
								headRefName: "topic",
								headRefOid: "b".repeat(40),
							},
						},
					},
				],
			},
		],
	});
	const snapshot = { root, identity: { kind: "pr" as const, baseTree: "a".repeat(40), headTree: "b".repeat(40) } };
	const once = token();
	const admit = prepareProbeAdmission(once, options)?.admit;
	expect(prepareProbeAdmission(once, options)).toBeUndefined();
	const grant = admit?.("run", snapshot);
	expect(grant?.policy.trust.path).toBe(repo);
	expect(admit?.("again", snapshot)).toBeUndefined();
	expect(prepareProbeAdmission(token(), options)?.admit("wrong", { ...snapshot, root: repo })).toBeUndefined();
	await writeDaemonStateFile(agentDir, {});
	expect(grant?.current()).toBe(false);
});
