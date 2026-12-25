/**
 * What the regressions of starting a review share: a conversation in a repository with one change, an engine to review
 * it on, a phone on the conversation, and a look at the snapshots its reviews capture.
 */

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { onTestFinished, vi } from "vitest";
import { githubCliCodeHostProvider } from "../../src/core/code-host/index.ts";
import { serveIrohRemoteConnection } from "../../src/core/remote/iroh/connection.ts";
import { executeReviewWorkflow, prepareReviewWorkflow, type ReviewTarget } from "../../src/core/review.ts";
import type { ReviewEngineContext, ReviewEngineDeclaration } from "../../src/core/review-engine.ts";
import * as snapshots from "../../src/core/review-snapshot.ts";
import {
	type ConversationReviewOptions,
	type ReviewPipeline,
	startConversationReview,
} from "../../src/core/review-start.ts";
import { getReviewRun } from "../../src/core/review-state.ts";
import { createIrohStreamPair } from "../utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type RemotePhone } from "../utilities/remote-phone.ts";
import { createHostHarness, type HostHarnessOptions } from "./host-harness.ts";

export const LOOK = "ext:reviewer/look";
export const UNCOMMITTED: ReviewTarget = { kind: "uncommitted" };
export const PATHS = ["built-in", "engine"] as const;
export type ReviewPath = (typeof PATHS)[number];
/** What a start on `path` names besides its target. */
export const on = (path: ReviewPath) => (path === "engine" ? { engine: LOOK } : {});

/** A trusted project with one uncommitted change, and its conversation. */
export async function fixture(options: HostHarnessOptions = {}) {
	const harness = await createHostHarness({ whenUnattached: "keep", ...options });
	onTestFinished(() => harness.cleanup());
	const source = await harness.openStartup();
	const { session, cwd } = source;
	const { work, sessionManager: manager } = session;
	session.settingsManager.setProjectTrusted(true);
	const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
	const file = join(cwd, "value.ts");
	git("init", "--initial-branch=main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	git("config", "commit.gpgsign", "false");
	git("config", "core.autocrlf", "false");
	// The harness keeps its session database in the working directory.
	writeFileSync(join(cwd, ".gitignore"), "sessions/\n");
	git("add", ".gitignore");
	git("commit", "-m", "initial");
	writeFileSync(file, "export const value = 1;\n");
	git("add", "value.ts");
	git("commit", "-m", "base");
	writeFileSync(file, "export const value = 2;\n");

	const register = (run: ReviewEngineDeclaration["run"], overrides: Partial<ReviewEngineDeclaration> = {}) =>
		session.reviewEngines.register({
			id: LOOK,
			label: "Look",
			description: "Looks once.",
			targets: ["uncommitted", "commit", "pr"],
			remoteSafe: true,
			run,
			...overrides,
		});
	const start = (
		target: ReviewTarget,
		options: Partial<ConversationReviewOptions> = {},
		pipeline: ReviewPipeline = { prepare: prepareReviewWorkflow, execute: executeReviewWorkflow },
	) =>
		startConversationReview(session, { cwd, agentDir: harness.tempDir }, pipeline, target, {
			remote: false,
			...options,
		});
	const ended = async (workId: string) => {
		await work.settled(workId);
		return { workId, work: work.get(workId), record: getReviewRun(manager, workId) };
	};
	return {
		harness,
		source,
		session,
		cwd,
		file,
		git,
		register,
		start,
		ended,
		/** Start a review and wait for its end. */
		review: async (...args: Parameters<typeof start>) => ended((await start(...args)).workId),
		reviews: () => work.list().filter((item) => item.kind === "review"),
	};
}

export type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A paired phone on the conversation that may observe and control it. */
export async function connectPhone({ harness, source, cwd }: Fixture): Promise<RemotePhone> {
	const pair = createIrohStreamPair();
	const connection = serveIrohRemoteConnection({
		host: harness.host,
		conversation: source,
		stream: pair.host,
		grant: { schemaVersion: 1, revision: 1, capabilities: ["conversation.observe.v1", "conversation.control.v1"] },
		redaction: { workspacePath: cwd },
		redirect: {},
	});
	onTestFinished(() => connection.close());
	const phone = connectRemotePhone(pair.phone);
	await phone.hello();
	await phone.subscribe(source.id);
	return phone;
}

/** What each review captured, with how often the host disposed it. */
export function watchSnapshots() {
	const captured: Array<{ snapshot: snapshots.ReviewSnapshot; disposals: () => number }> = [];
	const resolve = snapshots.resolveReviewSnapshot;
	const capture = vi.spyOn(snapshots, "resolveReviewSnapshot").mockImplementation(async (...args) => {
		const snapshot = await resolve(...args);
		if (!("error" in snapshot)) {
			const dispose = vi.spyOn(snapshot, "dispose");
			captured.push({ snapshot, disposals: () => dispose.mock.calls.length });
		}
		return snapshot;
	});
	return { capture, captured, disposals: () => captured.map((entry) => entry.disposals()) };
}

/** An engine's review of every hunk: with one finding when `found`, and each previous finding fixed. */
export async function submit(ctx: ReviewEngineContext, found = false): Promise<void> {
	const files = ctx.changedFiles();
	ctx.pass().diff(
		files.flatMap((file) => file.hunks.map((hunk) => hunk.id)),
		64 * 1024,
	);
	const checked = { method: "Read it.", rationale: "It is there.", confidence: 0.9 };
	await ctx.submit({
		candidates: {
			summary: "Looked.",
			limitations: [],
			candidates: found
				? [
						{
							candidateId: "c1",
							title: "Value changed",
							body: "The constant changed from 1 to 2.",
							trigger: "Read the constant.",
							impact: "Callers see 2.",
							category: "correctness",
							rootCauseKey: "value-changed",
							priority: 1,
							confidence: 0.9,
							changeLocation: { path: "value.ts", side: "head", startLine: 1, endLine: 1 },
							evidenceLocations: [],
						},
					]
				: [],
		},
		verification: {
			summary: "Checked.",
			assessment: "complete",
			decisions: found ? [{ candidateId: "c1", outcome: "accept", ...checked }] : [],
			priorFindingDecisions: ctx.previousFindings.map(({ id }) => ({
				findingId: id,
				outcome: "fixed" as const,
				...checked,
			})),
			limitations: [],
		},
	});
}

/** The model's answers in a built-in review that completes with nothing found. */
export function nothingFound() {
	const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
		fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
	return [
		call("report_review_candidates", { summary: "None.", candidates: [], limitations: [] }),
		call("review_changed_files", {}),
		call("review_diff", { path: "value.ts" }),
		call("report_review_verification", {
			summary: "Done.",
			assessment: "complete",
			decisions: [],
			priorFindingDecisions: [],
			limitations: [],
		}),
	];
}

/** The conversation is bound to a pull request whose head it has checked out; its history is fetched locally. */
export async function boundPullRequest(f: Fixture) {
	f.git("checkout", "-b", "topic");
	f.git("commit", "-am", "change");
	f.git("remote", "add", "origin", "https://github.com/volt-hq/project.git");
	const head = f.git("rev-parse", "topic");
	const pullRequest = {
		providerId: "github",
		number: 1271,
		title: "Change",
		body: "",
		url: "https://github.com/volt-hq/project/pull/1271",
		baseRefName: "main",
		headRefName: "topic",
		baseRefOid: f.git("rev-parse", "main"),
		headRefOid: head,
	};
	const fetchPlan = {
		remote: "origin",
		remoteUrl: f.cwd,
		base: { remoteRef: "refs/heads/main", localRef: "refs/review/base" },
		head: { remoteRef: "refs/heads/topic", localRef: "refs/review/head" },
		diffCommand: "git diff main...topic",
	};
	const manifest = {
		status: "complete" as const,
		capturedAt: new Date().toISOString(),
		linkedIssueCount: 0,
		discussionEntryCount: 0,
		renderedLinkedIssueCount: 0,
		renderedDiscussionEntryCount: 0,
		renderedBytes: 0,
		limitations: [],
		fingerprint: "d".repeat(64),
	};
	const context = vi.spyOn(githubCliCodeHostProvider, "capturePullRequestContext").mockResolvedValue({
		ok: true,
		pullRequest,
		fetchPlan,
		context: { manifest, linkedIssues: [], discussionEntries: [], rendered: "" },
	});
	const identity = vi
		.spyOn(githubCliCodeHostProvider, "capturePullRequestIdentity")
		.mockResolvedValue({ ok: true, pullRequest, fetchPlan });
	const verify = vi.spyOn(githubCliCodeHostProvider, "verifyPullRequestHead").mockResolvedValue();
	await f.session.sessionWriter.recordPrReviewBinding({
		workspaceName: "project",
		workspaceGeneration: 1,
		worktreeId: "review-1271",
		cwd: f.cwd,
		sourceCwd: f.cwd,
		commonDirectory: join(f.cwd, ".git"),
		pullRequest: {
			provider: "github",
			url: pullRequest.url,
			number: pullRequest.number,
			title: pullRequest.title,
			repository: "volt-hq/project",
			headRefName: "topic",
			headRefOid: head,
		},
		repositoryId: "github:github.com/volt-hq/project",
		headRepositoryId: "github:github.com/volt-hq/project",
		remote: "origin",
	});
	return { context, identity, verify };
}
