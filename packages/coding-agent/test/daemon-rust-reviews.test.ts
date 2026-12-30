import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import {
	QUERY_SCHEMAS,
	ReviewStartedSchema,
	RpcListPullRequestsResponseSchema,
	RpcListRepositoriesResponseSchema,
	RpcPreparePrReviewResponseSchema,
	RpcResolvePrReviewResponseSchema,
	RpcStartReviewDiscussionsSchema,
} from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { describe, expect, it, type TestContext } from "vitest";
import { openDaemonConversation } from "../src/client/daemon-conversation.ts";
import { ProtocolClient } from "../src/client/protocol-client.ts";
import { PR_CHECKOUT_CHANGED } from "../src/core/pr-review-binding.ts";
import { getReviewRun, REVIEW_ACKNOWLEDGMENT_CUSTOM_ENTRY_TYPE } from "../src/core/review-state.ts";
import { findSessionLocation, getDefaultSessionDir, SessionManager } from "../src/core/session-manager.ts";
import { ProjectTrustStore } from "../src/core/trust-manager.ts";
import { getDaemonPaths } from "../src/daemon/paths.ts";
import { parseVoltdState } from "../src/daemon/state.ts";
import { connectHeadlessTui, createDaemonHarness, daemonImplementations } from "./suite/daemon-harness.ts";
import { createPrReviewGitSeed } from "./suite/pr-review-git-fixture.ts";
import { nativeIrohAvailable, type PairedPhone, pairPhone } from "./utilities/daemon-phone.ts";
import type { RemotePhone } from "./utilities/remote-phone.ts";
import { seedSession } from "./utilities/seed-log.ts";

async function fixture(folder = "app") {
	const harness = await createDaemonHarness({
		implementation: "rust",
		restartable: true,
		loopbackIroh: true,
		remote: { pullRequestDiscovery: false },
	});
	try {
		const source = join(harness.workspacePath, folder);
		const remote = join(harness.agentDir, "remote.git").replaceAll("\\", "/");
		const seed = createPrReviewGitSeed("base\n", "PR head");
		let commits: ReturnType<typeof seed.copyTo>;
		try {
			commits = seed.copyTo(source, remote);
		} finally {
			seed.dispose();
		}
		const { head, base } = commits;
		// Retention checks ignore host Git config. Keep .gitattributes itself LF in linked checkouts too.
		execFileSync("git", ["config", "--local", "core.autocrlf", "false"], { cwd: source, windowsHide: true });
		execFileSync("git", ["remote", "add", "origin", remote], { cwd: source, windowsHide: true });
		writeFileSync(join(remote, "head-oid"), head);
		harness.workerEnv.VOLT_TEST_REVIEW_REMOTE = remote;
		harness.workerEnv.GIT_ALLOW_PROTOCOL = "file";
		harness.workerEnv.NODE_OPTIONS = `--import=${new URL("./fixtures/daemon-review-preload.mjs", import.meta.url).href}`;
		await harness.restart("clean");
		const selector = { number: "414", ...(folder ? { workingDirectory: folder } : {}) };
		const expectedPullRequest = { url: "https://github.com/example/project/pull/414", headRefOid: head };
		const sessionId = randomUUID();
		const input = { ...selector, sessionId, expectedPullRequest };
		const statePath = getDaemonPaths(harness.agentDir).statePath;
		const state = () => parseVoltdState(JSON.parse(readFileSync(statePath, "utf8")));
		return { harness, source, remote, base, head, selector, input, state, statePath };
	} catch (error) {
		await harness.dispose();
		throw error;
	}
}

async function adopt({ harness, source }: Awaited<ReturnType<typeof fixture>>, id: string, ...branch: string[]) {
	const path = join(harness.agentDir, id);
	execFileSync("git", ["-c", "core.hooksPath=/dev/null", "worktree", "add", ...branch, "--", path, "topic"], {
		cwd: source,
		env: harness.workerEnv,
		windowsHide: true,
	});
	expect(
		await harness.control.request({
			type: "worktree_adopt",
			workspaceName: harness.workspaceName,
			worktreeName: id,
			path,
		}),
	).toMatchObject({ type: "worktree_result", worktree: { id, path } });
	return path;
}

async function saveOrdinary(store: string, cwd: string, message?: string, id?: string) {
	const log = await SessionManager.create(cwd, store, { id });
	try {
		if (message) await seedSession(log, (seed) => seed.user(message));
		return log.getSessionRef()!;
	} finally {
		await log.closePersistence();
	}
}

async function runReview(phone: RemotePhone, number: string) {
	const accepted = await phone.intent("review", { target: "pr", number });
	if (accepted.type !== "accepted" || !Compile(ReviewStartedSchema).Check(accepted.result)) {
		throw new Error(JSON.stringify(accepted));
	}
	const { workId } = accepted.result;
	const finished = () => {
		for (const frame of phone.frames) {
			if (frame.type !== "entry" || frame.entry.type !== "work_finished") continue;
			const payload = frame.entry.payload as { workId: string };
			if (payload.workId === workId) return payload;
		}
	};
	await expect.poll(finished, { timeout: 45_000 }).toBeDefined();
	return { runId: workId, finished: finished() };
}

// Preparation spans provider resolution, fetch, checkout and a final provider recheck.
const unfenced = { expectedOrdinal: null, timeout: 45_000 };
const prepare = "prepare_pr_review";

async function verifiedReview(onTestFinished: TestContext["onTestFinished"]) {
	const setup = await fixture();
	const { harness, source, remote, base, input, head } = setup;
	onTestFinished(() => harness.dispose());
	new ProjectTrustStore(harness.agentDir).set(source, true);
	writeFileSync(join(remote, "source"), source);
	execFileSync("git", ["update-ref", "refs/heads/main", base], { cwd: remote, windowsHide: true });
	const paired = await pairPhone(harness);
	onTestFinished(() => paired.close());
	const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
	await management.hello();
	const prepared = await management.intent(prepare, input, unfenced);
	if (prepared.type !== "accepted" || !Compile(RpcPreparePrReviewResponseSchema).Check(prepared.result))
		throw new Error(JSON.stringify(prepared));
	const { sessionId, worktreeId, workingDirectory } = prepared.result;
	const opened = await paired.openConversation({ target: "new", sessionId, worktreeId, workingDirectory });
	expect(opened.handshake).toMatchObject({ success: true });
	const phone = opened.phone!;
	await phone.hello();
	await phone.subscribe(sessionId);
	const prose = {
		title: "The default value has changed",
		body: "The new line replaces the default marker with a PR label.",
		trigger: "Read value.txt as the default marker.",
		impact: "The reader no longer sees the expected base marker.",
		category: "correctness",
		rootCauseKey: "default-marker-overwritten",
	};
	const candidateId = "candidate-1";
	const rationale = "The diff replaces base with PR head on line one.";
	const inspect = () => [
		fauxAssistantMessage(fauxToolCall("review_context", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("review_changed_files", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("review_diff", { path: "value.txt" }), { stopReason: "toolUse" }),
	];
	harness.faux.setResponses([
		...inspect(),
		fauxAssistantMessage(
			fauxToolCall("report_review_candidates", {
				summary: "Changed default",
				candidates: [
					{
						...prose,
						candidateId,
						priority: 2,
						confidence: 0.95,
						changeLocation: { path: "value.txt", side: "head", startLine: 1, endLine: 1 },
						evidenceLocations: [],
					},
				],
				limitations: [],
			}),
			{ stopReason: "toolUse" },
		),
		...inspect(),
		fauxAssistantMessage(
			fauxToolCall("report_review_verification", {
				summary: "Verified the change",
				assessment: "complete",
				decisions: [{ candidateId, outcome: "accept", method: "Compared the diff", rationale, confidence: 0.98 }],
				priorFindingDecisions: [],
				limitations: [],
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage(fauxToolCall("review_diff", { path: "value.txt" }), { stopReason: "toolUse" }),
		(context) => {
			const presentationId = /presentationId.{0,20}?([0-9a-f]{8}-[0-9a-f-]{27,})/i.exec(
				JSON.stringify(context.messages),
			)?.[1];
			if (!presentationId) throw new Error("Missing review presentation ID");
			return fauxAssistantMessage(
				fauxToolCall("report_review_presentations", {
					findings: [{ ...prose, presentationId, rationale }],
				}),
				{ stopReason: "toolUse" },
			);
		},
	]);
	const { runId, finished } = await runReview(phone, input.number);
	expect(finished, JSON.stringify(finished)).toMatchObject({ workId: runId, outcome: "completed" });
	expect(harness.faux.getPendingResponseCount()).toBe(0);
	const result = await phone.query("review.result", { runId });
	if (result.type !== "result" || !Compile(QUERY_SCHEMAS["review.result"].result).Check(result.data))
		throw new Error(JSON.stringify(result));
	expect(result.data).toMatchObject({
		runId,
		status: "completed",
		completionStatus: "complete",
		target: { pullRequest: { headRefOid: head } },
		findings: [
			{
				title: prose.title,
				changeLocation: { path: "value.txt", startLine: 1 },
				verification: { outcome: "accepted" },
			},
		],
	});
	const finding = result.data.findings![0]!;
	return { ...setup, paired, opened, phone, runId, sessionId, worktreeId, finding };
}

type Review = Awaited<ReturnType<typeof verifiedReview>>;

async function attach(
	review: Review,
	sessionId: string,
	target: "session" | "last" = "session",
	paired: PairedPhone = review.paired,
) {
	const stream = await paired.openConversation(target === "last" ? { target } : { target, sessionId });
	expect(stream.handshake).toMatchObject({
		success: true,
		sessionId,
		conversation: { sessionId, worktreeId: review.worktreeId, selection: "resumed" },
	});
	const phone = stream.phone!;
	await phone.hello();
	await phone.subscribe(sessionId);
	return phone;
}

async function redirect(
	phone: RemotePhone,
	intent: "review_open_session" | "review_open_findings_chat",
	runId: string,
	replaces?: string,
) {
	const accepted = await phone.intent(intent, { runId, replaces });
	if (accepted.type !== "accepted" || !accepted.conversation) throw new Error(JSON.stringify(accepted));
	await phone.ended;
	const target = accepted.conversation;
	expect(phone.frames.at(-1)).toMatchObject({ type: "ended", reason: "moved", target });
	expect(phone.frames.indexOf(accepted)).toBeLessThan(phone.frames.length - 1);
	return target;
}

async function discussion(review: Review) {
	const { harness, phone, runId, finding, sessionId } = review;
	const input = { runId, findingIds: [finding.id], requestId: randomUUID() };
	const before = harness.faux.state.callCount;
	harness.faux.setResponses([fauxAssistantMessage("Discussion kickoff reply")]);
	const outcome = await phone.intent("review_start_discussions", input);
	if (outcome.type !== "accepted" || !Compile(RpcStartReviewDiscussionsSchema).Check(outcome.result))
		throw new Error(JSON.stringify(outcome));
	const first = outcome.result.results[0]!;
	expect(first).toMatchObject({ outcome: "created", findingId: finding.id });
	const child = first.discussion!.sessionId;
	expect(child).not.toBe(sessionId);
	const link = {
		sessionId: child,
		sourceSessionId: sessionId,
		runId,
		findingId: finding.id,
		discussionId: first.discussion!.discussionId,
	};
	const sibling = await attach(review, child);
	await expect.poll(() => JSON.stringify(sibling.frames), { timeout: 15_000 }).toContain("Discussion kickoff reply");
	expect(await sibling.query("review.discussion_source", {})).toMatchObject({
		type: "result",
		data: { discussion: link },
	});
	expect(await phone.intent("review_start_discussions", input)).toMatchObject({
		type: "accepted",
		result: { results: [{ outcome: "existing", discussion: link }] },
	});
	expect(harness.faux.state.callCount).toBe(before + 1);
	return link;
}

async function restartReview(review: Review) {
	const { harness, state, paired } = review;
	const pairing = state().clients.find((client) => client.nodeId === paired.nodeId)!;
	await harness.restart("clean");
	await paired.refreshAddress();
	expect(state().clients).toMatchObject([{ nodeId: paired.nodeId, pairedAt: pairing.pairedAt }]);
	expect(state().pendingPairingTickets).toHaveLength(0);
}

async function seedInfo(review: Review, sessionId: string) {
	const location = await findSessionLocation(getDefaultSessionDir(review.harness.agentDir), sessionId);
	expect(location?.cwd).toBe(review.state().worktrees[0]!.path);
	const log = await SessionManager.openReadOnly(location!.ref);
	try {
		const entries = log.getEntries();
		const seeds = entries.filter((entry) => entry.type === "custom_message" && entry.customType === "review");
		expect(seeds).toHaveLength(1);
		expect(JSON.stringify(seeds)).toContain(review.finding.title);
		const acknowledgments = entries.filter(
			(entry) => entry.type === "custom" && entry.customType === REVIEW_ACKNOWLEDGMENT_CUSTOM_ENTRY_TYPE,
		);
		expect(acknowledgments).toHaveLength(1);
		const acknowledgedAt = getReviewRun(log, review.runId)?.acknowledgedAt;
		expect(acknowledgedAt).toEqual(expect.any(Number));
		return { ref: location!.ref, acknowledgedAt, messages: entries.filter((entry) => entry.type === "message") };
	} finally {
		await log.closePersistence();
	}
}

describe.runIf(daemonImplementations().includes("rust") && nativeIrohAvailable)("Rust Iroh PR reviews", () => {
	it("persists a verified finding from the pinned PR review worker", async ({ onTestFinished }) => {
		const { harness, sessionId, runId, finding } = await verifiedReview(onTestFinished);
		const saved = await findSessionLocation(getDefaultSessionDir(harness.agentDir), sessionId);
		const log = await SessionManager.openReadOnly(saved!.ref);
		try {
			expect(log.getReviewState().anchors.has(runId)).toBe(true);
			expect(finding.id).not.toBe("");
		} finally {
			await log.closePersistence();
		}
	}, 120_000);

	it("routes fresh fixes and one finding discussion only to the verified nested checkout", async ({
		onTestFinished,
	}) => {
		const review = await verifiedReview(onTestFinished);
		const { harness, paired, phone, sessionId, runId, worktreeId, state } = review;
		const link = await discussion(review);
		const before = harness.faux.state.callCount;
		const fix = await redirect(phone, "review_open_session", runId);
		const resumed = await attach(review, fix, "last");
		expect((await seedInfo(review, fix)).messages).toHaveLength(0);
		const second = await redirect(await attach(review, sessionId), "review_open_session", runId);
		expect(new Set([fix, second, link.sessionId, sessionId]).size).toBe(4);
		expect((await seedInfo(review, second)).messages).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(before);
		const { path } = state().worktrees[0]!;
		const other = await SessionManager.create(path, getDefaultSessionDir(harness.agentDir));
		const unrelated = other.getSessionRef()!.sessionId;
		await seedSession(other, (log) => log.user("unrelated log"));
		await other.closePersistence();
		expect((await paired.openConversation({ target: "session", sessionId: unrelated })).handshake.success).toBe(
			false,
		);
		const browser = (await paired.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
		await browser.hello();
		const page = await browser.query("sessions", { limit: 1 });
		expect(page).toMatchObject({ data: { sessions: [{ sessionId: second, worktreeId, workingDirectory: "app" }] } });
		const list = await resumed.query("sessions");
		expect(JSON.stringify(list)).not.toMatch(/commonDirectory|sourceCwd|unrelated log|storeId/);
		expect(list).toMatchObject({
			data: {
				sessions: expect.arrayContaining(
					[fix, second, link.sessionId].map((id) =>
						expect.objectContaining({ sessionId: id, worktreeId, workingDirectory: "app" }),
					),
				),
			},
		});
		const contexts = (await paired.openWorkspace("workspaceDiscovery", "session_contexts")).phone!;
		await contexts.hello();
		expect(await contexts.query("session_contexts", { sessionIds: [fix, link.sessionId, unrelated] })).toMatchObject({
			data: {
				contexts: [
					{ sessionId: fix, runtime: expect.any(Object) },
					{ sessionId: link.sessionId, runtime: expect.any(Object) },
					{ sessionId: unrelated, runtime: null, startingGitContext: null },
				],
			},
		});
		const tui = await connectHeadlessTui(harness);
		const spawn = { cwd: harness.workspacePath, env: harness.workerEnv, persist: true, config: {}, session: {} };
		expect(
			await tui.request({
				type: "conversation_open",
				clientKey: "terminal",
				target: { kind: "session", sessionId: unrelated },
				spawn,
			}),
		).toMatchObject({ type: "error", code: "worktree_restore_failed" });
		writeFileSync(join(path, "value.txt"), "intentional edit\n");
		const { transport } = await openDaemonConversation(tui, {
			clientKey: "terminal",
			target: { kind: "session", sessionId: second },
			spawn,
		});
		const client = new ProtocolClient({ followMoves: "reconnect" });
		onTestFinished(() => client.stop());
		await client.connect(transport);
		expect(client.live.values.get("work_directory")).toMatchObject({ path });
		expect(readFileSync(join(path, "value.txt"), "utf8")).toBe("intentional edit\n");
		expect(state().worktrees[0]!.prReviewLaunches).toHaveLength(1);
	}, 150_000);

	it("links one acknowledged findings chat per pairing without starting inference", async ({ onTestFinished }) => {
		const review = await verifiedReview(onTestFinished);
		const { harness, paired, sessionId, phone, runId, state } = review;
		const before = harness.faux.state.callCount;
		const first = await redirect(phone, "review_open_findings_chat", runId);
		const other = await pairPhone(harness, { label: "other" });
		onTestFinished(() => other.close());
		const second = await redirect(
			await attach(review, sessionId, "session", other),
			"review_open_findings_chat",
			runId,
		);
		expect(new Set([sessionId, first, second]).size).toBe(3);
		const source = await findSessionLocation(getDefaultSessionDir(harness.agentDir), sessionId);
		const log = await SessionManager.openReadOnly(source!.ref);
		try {
			const acknowledgedAt = getReviewRun(log, runId)?.acknowledgedAt;
			for (const [device, chat] of [
				[paired, first],
				[other, second],
			] as const) {
				const seed = await seedInfo(review, chat);
				expect(seed.messages).toHaveLength(0);
				expect(seed.acknowledgedAt).toBe(acknowledgedAt);
				const client = state().clients.find((entry) => entry.nodeId === device.nodeId)!;
				expect(client.reviewFindingsChats).toMatchObject([
					{
						workspace: harness.workspaceName,
						runId,
						sourceSessionId: sessionId,
						sourceSessionGeneration: source!.ref.sessionGeneration,
						sessionId: chat,
						sessionGeneration: seed.ref.sessionGeneration,
					},
				]);
			}
		} finally {
			await log.closePersistence();
		}
		expect(harness.faux.state.callCount).toBe(before);
	}, 120_000);

	it("retries one chat across restarts and continues its phone turn in the TUI", async ({ onTestFinished }) => {
		const review = await verifiedReview(onTestFinished);
		const { harness, state, phone, sessionId, runId, finding } = review;
		const link = await discussion(review);
		const before = harness.faux.state.callCount;
		const alias = await redirect(phone, "review_open_session", runId);
		const chat = await redirect(await attach(review, sessionId), "review_open_findings_chat", runId);
		expect([sessionId, alias, link.sessionId]).not.toContain(chat);
		const saved = await seedInfo(review, chat);
		const linked = state().clients[0]!.reviewFindingsChats;
		expect(linked).toMatchObject([{ sessionId: chat, sessionGeneration: saved.ref.sessionGeneration, runId }]);
		await restartReview(review);
		const onChat = await attach(review, chat, "last");
		expect(await onChat.intent("review_open_findings_chat", { runId })).toMatchObject({
			type: "accepted",
			conversation: chat,
		});
		expect(onChat.frames.some((frame) => frame.type === "ended")).toBe(false);
		for (const id of [sessionId, alias]) {
			expect(await redirect(await attach(review, id), "review_open_findings_chat", runId)).toBe(chat);
		}
		const sibling = await attach(review, link.sessionId);
		expect(await sibling.query("review.discussion_source", {})).toMatchObject({ data: { discussion: link } });
		expect(JSON.stringify(sibling.frames)).toContain("Discussion kickoff reply");
		expect(await seedInfo(review, chat)).toEqual(saved);
		expect(state().clients[0]!.reviewFindingsChats).toEqual(linked);
		expect(harness.faux.state.callCount).toBe(before);
		harness.faux.setResponses([
			fauxAssistantMessage("phone finding reply"),
			fauxAssistantMessage("terminal finding reply"),
		]);
		expect(await onChat.intent("prompt", { message: "Explain this finding from my phone" })).toMatchObject({
			type: "accepted",
		});
		await expect.poll(() => JSON.stringify(onChat.frames), { timeout: 15_000 }).toContain("phone finding reply");
		await restartReview(review);
		const tui = await connectHeadlessTui(harness);
		const { opened, transport } = await openDaemonConversation(tui, {
			clientKey: "terminal",
			target: { kind: "session", sessionId: chat },
			spawn: { cwd: harness.workspacePath, env: harness.workerEnv, persist: true, config: {}, session: {} },
		});
		expect(opened).toMatchObject({ selection: "resumed", sessionId: chat });
		const client = new ProtocolClient({ followMoves: "reconnect" });
		onTestFinished(() => client.stop());
		await client.connect(transport);
		expect(client.live.values.get("work_directory")).toMatchObject({ path: state().worktrees[0]!.path });
		const history = JSON.stringify(client.state.entries);
		for (const text of [finding.title, "Explain this finding from my phone", "phone finding reply"])
			expect(history).toContain(text);
		await client.promptAndWait("Continue from my terminal");
		expect(JSON.stringify(client.state.entries)).toContain("terminal finding reply");
		const back = await attach(review, chat);
		expect(JSON.stringify(back.frames)).toContain("terminal finding reply");
		const continued = await seedInfo(review, chat);
		expect(continued.ref).toEqual(saved.ref);
		expect(continued.messages).toHaveLength(4);
		expect(state().clients[0]!.reviewFindingsChats).toEqual(linked);
		expect(harness.faux.state.callCount).toBe(before + 2);
	}, 240_000);

	it("recovers interrupted reservations and replaces a deleted chat only once under contention", async ({
		onTestFinished,
	}) => {
		const review = await verifiedReview(onTestFinished);
		const { harness, state, statePath, phone, sessionId, runId } = review;
		const store = getDefaultSessionDir(harness.agentDir);
		const before = harness.faux.state.callCount;
		const alias = await redirect(phone, "review_open_session", runId);
		const chat = await redirect(await attach(review, sessionId), "review_open_findings_chat", runId);
		const partial = await seedInfo(review, chat);
		async function interruptLink() {
			// Model a crash between writing the log and publishing its generation.
			expect(await harness.shutdown()).toBe(0);
			const snapshot = state();
			const reservation = snapshot.clients[0]!.reviewFindingsChats![0]!;
			expect(reservation.sessionId).toBe(chat);
			delete reservation.sessionGeneration;
			writeFileSync(statePath, JSON.stringify(snapshot));
			await restartReview(review);
		}
		await interruptLink();
		expect(await redirect(await attach(review, sessionId), "review_open_findings_chat", runId)).toBe(chat);
		const rebuilt = await seedInfo(review, chat);
		expect(rebuilt.ref.sessionGeneration).not.toBe(partial.ref.sessionGeneration);
		expect(rebuilt.messages).toHaveLength(0);
		expect(harness.faux.state.callCount).toBe(before);
		const prompted = await attach(review, chat, "last");
		harness.faux.setResponses([fauxAssistantMessage("Preserved answer")]);
		expect(await prompted.intent("prompt", { message: "Preserve this turn" })).toMatchObject({ type: "accepted" });
		await expect.poll(() => JSON.stringify(prompted.frames), { timeout: 15_000 }).toContain("Preserved answer");
		await interruptLink();
		expect(await redirect(await attach(review, alias), "review_open_findings_chat", runId)).toBe(chat);
		const preserved = await seedInfo(review, chat);
		expect(preserved.ref).toEqual(rebuilt.ref);
		expect(JSON.stringify(preserved.messages)).toContain("Preserved answer");
		const linked = state().clients[0]!.reviewFindingsChats;
		expect(linked).toMatchObject([{ sessionId: chat, sessionGeneration: preserved.ref.sessionGeneration }]);
		expect(await harness.shutdown()).toBe(0);
		expect(await SessionManager.delete(preserved.ref)).toBe(true);
		await restartReview(review);
		const source = await attach(review, sessionId);
		const unavailable = await source.intent("review_open_findings_chat", { runId });
		expect(unavailable).toMatchObject({ type: "accepted", result: { unavailable: true, conversation: chat } });
		expect(unavailable).not.toHaveProperty("conversation");
		expect(source.frames.some((frame) => frame.type === "ended")).toBe(false);
		expect(state().clients[0]!.reviewFindingsChats).toEqual(linked);
		const ids = async () =>
			(await SessionManager.listAll(store, undefined, { includeMessageFreeDurable: true }))
				.map((session) => session.id)
				.sort();
		const previous = await ids();
		const fromAlias = await attach(review, alias);
		const [winner, other] = await Promise.all(
			[source, fromAlias].map((peer) => redirect(peer, "review_open_findings_chat", runId, chat)),
		);
		expect(winner).toBe(other);
		expect([sessionId, alias, chat]).not.toContain(winner);
		expect(await redirect(await attach(review, sessionId), "review_open_findings_chat", runId, chat)).toBe(winner);
		const replacement = await seedInfo(review, winner!);
		expect(replacement.messages).toHaveLength(0);
		expect(state().clients[0]!.reviewFindingsChats).toMatchObject([
			{ sessionId: winner, sessionGeneration: replacement.ref.sessionGeneration },
		]);
		expect(await ids()).toEqual([...previous, winner].sort());
		expect(await findSessionLocation(store, chat)).toBeUndefined();
		expect(harness.faux.state.callCount).toBe(before + 1);
	}, 240_000);

	it("lists only owned checkouts, preferring root and main copies before limiting the list", async ({
		onTestFinished,
	}) => {
		const harness = await createDaemonHarness({
			implementation: "rust",
			loopbackIroh: true,
			remote: { pullRequestDiscovery: false },
		});
		onTestFinished(() => harness.dispose());
		const { workspacePath, agentDir, workspaceName } = harness;
		const main = join(workspacePath, "app");
		const seed = createPrReviewGitSeed("base\n", "head");
		try {
			seed.copyTo(main, join(agentDir, "remote.git"));
		} finally {
			seed.dispose();
		}
		const template = join(agentDir, "empty");
		execFileSync("git", ["init", "--template=", template], { windowsHide: true });
		function checkout(folder: string, name: string) {
			const cwd = join(workspacePath, folder);
			if (cwd !== main) cpSync(template, cwd, { recursive: true });
			appendFileSync(
				join(cwd, ".git", "config"),
				`\n[remote "origin"]\n\turl = https://github.com/example/${name}.git\n`,
			);
			return cwd;
		}
		checkout("", "root");
		checkout("app", "app");
		execFileSync("git", ["worktree", "add", "--detach", join(workspacePath, "a-link")], {
			cwd: main,
			windowsHide: true,
		});
		checkout("duplicate", "root");
		checkout(".hidden", "hidden");
		checkout("deep/child", "child");
		const nested = checkout("a-foreign", "private");
		expect(
			await harness.control.request({ type: "workspace_register", name: "foreign", path: nested }),
		).toMatchObject({ type: "ok" });
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const review = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		const sessions = (await paired.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
		await Promise.all([review.hello(), sessions.hello()]);
		expect(await sessions.query("repositories")).toMatchObject({
			type: "query_error",
			reason: { code: "unavailable" },
		});
		expect(await review.query("sessions")).toMatchObject({ type: "query_error", reason: { code: "unavailable" } });
		expect(await review.query("repositories", { workingDirectory: "app" })).toMatchObject({
			type: "query_error",
			reason: { code: "invalid_input", message: "request_failed" },
		});
		const schema = Compile(RpcListRepositoriesResponseSchema);
		const result = await review.query("repositories");
		if (result.type !== "result" || !schema.Check(result.data)) throw new Error(JSON.stringify(result));
		expect(result.data).toMatchObject({
			workspaceName,
			truncated: false,
			repositories: [
				{
					repository: "example/root",
					provider: "github",
					codeHost: { name: "GitHub" },
					capabilities: { pullRequests: true, issues: true },
				},
				{ repository: "example/app", workingDirectory: "app" },
			],
		});
		expect(result.data.repositories[0]).not.toHaveProperty("workingDirectory");
		for (let i = 0; i < 31; i++) checkout(`project-${i}`, `project-${i}`);
		review.send({ type: "query", queryId: "many", query: "repositories", params: {} });
		await expect
			.poll(() => review.frames.at(-1), { timeout: 35_000 })
			.toMatchObject({ type: "result", queryId: "many" });
		const many = review.frames.at(-1);
		if (many?.type !== "result" || !schema.Check(many.data)) throw new Error("Invalid repository list");
		expect(many.data.repositories).toHaveLength(32);
		expect(many.data.truncated).toBe(true);
		for (let i = 0; i < 64; i++) mkdirSync(join(workspacePath, `000-${i}`));
		expect(await review.query("repositories")).toMatchObject({
			data: { repositories: [{ repository: "example/root" }], truncated: true },
		});
		expect(await sessions.query("sessions")).toMatchObject({ data: { sessions: [] } });
		expect((await harness.status()).workers).toHaveLength(0);
		expect(parseVoltdState(JSON.parse(readFileSync(getDaemonPaths(agentDir).statePath, "utf8"))).worktrees).toEqual(
			[],
		);
	}, 90_000);

	it("counts a separately registered folder toward the 64 visible folders before probing repositories", async ({
		onTestFinished,
	}) => {
		const { harness } = await fixture("z-last");
		onTestFinished(() => harness.dispose());
		const nested = join(harness.workspacePath, "a-foreign");
		mkdirSync(nested);
		expect(
			await harness.control.request({ type: "workspace_register", name: "foreign", path: nested }),
		).toMatchObject({ type: "ok" });
		mkdirSync(join(harness.workspacePath, ".hidden"));
		for (let i = 0; i < 62; i++) mkdirSync(join(harness.workspacePath, `middle-${i}`));
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const review = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		await review.hello();
		expect(await review.query("repositories")).toMatchObject({
			data: { repositories: [{ workingDirectory: "z-last" }], truncated: false },
		});
		mkdirSync(join(harness.workspacePath, "middle-more"));
		expect(await review.query("repositories")).toMatchObject({ data: { repositories: [], truncated: true } });
	}, 60_000);

	it("lists open PRs for an observer and resolves a listed number again before preparing", async ({
		onTestFinished,
	}) => {
		const { harness, state, remote, base, head } = await fixture();
		onTestFinished(() => harness.dispose());
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		expect(
			await harness.control.request({
				type: "client_access_update",
				clientNodeId: paired.nodeId,
				expectedRevision: 1,
				allowedTools: [],
				rpcCapabilities: ["conversation.observe.v1"],
			}),
		).toMatchObject({ type: "client_access_updated" });
		const review = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		await review.hello();
		const source = { workingDirectory: "app" };
		for (const params of [
			{ ...source, sourceWorktreeId: "other" },
			{ number: "414" },
			{ workingDirectory: "../app" },
		]) {
			expect(await review.query("pull_requests", params)).toMatchObject({
				type: "query_error",
				reason: { code: "invalid_input" },
			});
		}
		const schema = Compile(RpcListPullRequestsResponseSchema);
		const result = await review.query("pull_requests", source);
		if (result.type !== "result" || !schema.Check(result.data)) throw new Error(JSON.stringify(result));
		expect(result.data).toMatchObject({
			provider: "github",
			repository: "example/project",
			viewer: { login: "bob", canMerge: true },
			truncated: false,
			pullRequests: [
				{
					number: 414,
					isDraft: true,
					title: "Review /workspace",
					headRefOid: head,
					baseRefName: "main",
					checks: { state: "failing", totalCount: 3, passedCount: 1, failedCount: 1, pendingCount: 1 },
					reviewDecision: "changes_requested",
					mergeBlocker: "draft",
					viewerReviewRequested: true,
				},
				{ number: 400, isDraft: false },
			],
		});
		expect(result.data.pullRequests[1]).not.toHaveProperty("checks");
		expect(JSON.stringify(result)).not.toMatch(/mergeMethods|remoteUrl|repositoryId|remote\.git/);
		const number = String(result.data.pullRequests[0]!.number);
		writeFileSync(join(remote, "head-oid"), base);
		expect(await review.query("pr_review", { ...source, number })).toMatchObject({
			data: { pullRequest: { number: 414, headRefOid: base } },
		});
		writeFileSync(join(remote, "listing"), "large");
		const large = await review.query("pull_requests", source);
		if (large.type !== "result" || !schema.Check(large.data)) throw new Error("Invalid large PR list");
		expect(Buffer.byteLength(JSON.stringify(large))).toBeGreaterThan(65_536);
		expect(large.data.pullRequests).toHaveLength(50);
		expect(large.data.truncated).toBe(true);
		expect(state().worktrees).toEqual([]);
		expect((await harness.status()).workers).toHaveLength(0);
	}, 60_000);

	it("lists from root and managed sources, maps provider errors and drops revoked reads", async ({
		onTestFinished,
	}) => {
		const { harness, remote } = await fixture("");
		onTestFinished(() => harness.dispose());
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const review = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await Promise.all([review.hello(), management.hello()]);
		expect(await management.query("pull_requests")).toMatchObject({
			type: "query_error",
			reason: { code: "unavailable" },
		});
		const root = await review.query("pull_requests");
		expect(root).toMatchObject({ type: "result", data: { repository: "example/project" } });
		expect(JSON.stringify(root)).not.toContain("mergeMethods");
		const created = await harness.control.request({
			type: "worktree_create",
			workspaceName: harness.workspaceName,
			worktreeName: "inspect",
		});
		if (created.type !== "worktree_result") throw new Error(JSON.stringify(created));
		const source = { sourceWorktreeId: created.worktree.id };
		expect(await review.query("pull_requests", source)).toMatchObject({
			type: "result",
			data: { repository: "example/project" },
		});
		expect(await review.query("pull_requests", { sourceWorktreeId: "unknown" })).toMatchObject({
			type: "query_error",
			reason: { code: "failed", message: "pull_request_list_failed" },
		});
		for (const [mode, suffix] of [
			["unsupported_repository", "unsupported"],
			["not_authenticated", "not_authenticated"],
			["failed", "failed"],
		] as const) {
			writeFileSync(join(remote, "listing"), mode);
			expect(await review.query("pull_requests")).toMatchObject({
				type: "query_error",
				reason: { code: "failed", message: `pull_request_list_${suffix}` },
			});
		}
		writeFileSync(join(remote, "listing"), "hold");
		review.send({ type: "query", queryId: "held", query: "pull_requests", params: source });
		const marker = join(remote, "listing-started");
		await expect.poll(() => existsSync(marker)).toBe(true);
		expect(readFileSync(marker, "utf8")).toBe(created.worktree.path);
		expect(await harness.control.request({ type: "client_revoke", clientNodeId: paired.nodeId })).toMatchObject({
			type: "ok",
		});
		await expect.poll(() => existsSync(join(remote, "listing-cancelled"))).toBe(true);
		await review.ended;
		expect(review.frames).not.toContainEqual(expect.objectContaining({ type: "result", queryId: "held" }));
	}, 60_000);

	it.for(["resolve", "fetch", "create", "created", "validate"])(
		"cancels disconnected PR preparation at %s and can retry the same session",
		{ timeout: 90_000 },
		async (stage, { onTestFinished }) => {
			const { harness, source, input, state, remote } = await fixture();
			onTestFinished(() => harness.dispose());
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const attempt = await paired.openWorkspace("workspaceManagement", "manage_worktrees");
			await attempt.phone!.hello();
			const hold = join(remote, "hold");
			writeFileSync(hold, stage);
			attempt.phone!.send({ type: prepare, intentId: "held", input });
			const marker = join(remote, `${stage}-started`);
			await expect.poll(() => existsSync(marker), { timeout: 25_000 }).toBe(true);
			const created = stage === "created" || stage === "validate";
			const checkout = stage === "created" ? readFileSync(marker, "utf8") : undefined;
			if (checkout) {
				expect(state().worktrees).toEqual([]);
				expect(readFileSync(join(checkout, "value.txt"), "utf8")).toBe("PR head\n");
				writeFileSync(join(checkout, "value.txt"), "local change\n");
			}
			await attempt.close();
			if (stage !== "created") {
				await expect.poll(() => existsSync(join(remote, `${stage}-cancelled`))).toBe(true);
			}
			if (created) {
				await expect
					.poll(() => state().worktrees)
					.toMatchObject([{ prReviewLaunches: [{ sessionId: input.sessionId, disposition: "created" }] }]);
				expect(state().worktrees[0]!.prReviewLaunches![0]!.sessionGeneration).toBeUndefined();
			} else {
				expect(state().worktrees).toEqual([]);
				expect(
					execFileSync("git", ["branch", "--list", "volt/review-*"], {
						cwd: source,
						encoding: "utf8",
						windowsHide: true,
					}),
				).toBe("");
			}
			const before = state().worktrees;
			writeFileSync(hold, "");
			const retry = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
			await retry.hello();
			if (checkout) {
				expect(before[0]!.path).toBe(checkout);
				expect(await retry.intent(prepare, input, unfenced)).toMatchObject({
					type: "rejected",
					reason: { message: "review_preparation_stale" },
				});
				expect(readFileSync(join(checkout, "value.txt"), "utf8")).toBe("local change\n");
				writeFileSync(join(checkout, "value.txt"), "PR head\n");
			}
			expect(await retry.intent(prepare, input, unfenced)).toMatchObject({
				type: "accepted",
				result: { disposition: "created", sessionId: input.sessionId },
			});
			expect(state().worktrees).toHaveLength(1);
			if (created) expect(state().worktrees).toEqual(before);
		},
	);

	it("runs a discovered PR review through the worker, persists it and refuses a moved head before inference", async ({
		onTestFinished,
	}) => {
		const { harness, source, base, head, remote } = await fixture();
		onTestFinished(() => harness.dispose());
		new ProjectTrustStore(harness.agentDir).set(source, true);
		writeFileSync(join(remote, "source"), source);
		execFileSync("git", ["update-ref", "refs/heads/main", base], { cwd: remote, windowsHide: true });
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const review = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await Promise.all([review.hello(), management.hello()]);
		const repos = await review.query("repositories", {});
		if (repos.type !== "result" || !Compile(RpcListRepositoriesResponseSchema).Check(repos.data))
			throw new Error(JSON.stringify(repos));
		const { workingDirectory } = repos.data.repositories[0]!;
		expect(workingDirectory).toBe("app");
		const list = await review.query("pull_requests", { workingDirectory });
		if (list.type !== "result" || !Compile(RpcListPullRequestsResponseSchema).Check(list.data))
			throw new Error(JSON.stringify(list));
		const number = String(list.data.pullRequests[0]!.number);
		expect(number).toBe("414");
		const resolved = await review.query("pr_review", { workingDirectory, number });
		if (resolved.type !== "result" || !Compile(RpcResolvePrReviewResponseSchema).Check(resolved.data))
			throw new Error(JSON.stringify(resolved));
		const { url, headRefOid } = resolved.data.pullRequest;
		const prepared = await management.intent(
			prepare,
			{ workingDirectory, number, sessionId: randomUUID(), expectedPullRequest: { url, headRefOid } },
			unfenced,
		);
		if (prepared.type !== "accepted" || !Compile(RpcPreparePrReviewResponseSchema).Check(prepared.result))
			throw new Error(JSON.stringify(prepared));
		const { sessionId, worktreeId } = prepared.result;
		const opened = await paired.openConversation({
			target: "new",
			sessionId,
			worktreeId,
			workingDirectory: prepared.result.workingDirectory,
		});
		expect(opened.handshake).toMatchObject({ success: true });
		const phone = opened.phone!;
		await phone.hello();
		await phone.subscribe(sessionId);
		const inspect = () => [
			fauxAssistantMessage(fauxToolCall("review_context", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("review_changed_files", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage(fauxToolCall("review_diff", { path: "value.txt" }), { stopReason: "toolUse" }),
		];
		harness.faux.setResponses([
			...inspect(),
			fauxAssistantMessage(
				fauxToolCall("report_review_candidates", { summary: "None", candidates: [], limitations: [] }),
				{ stopReason: "toolUse" },
			),
			...inspect(),
			fauxAssistantMessage(
				fauxToolCall("report_review_verification", {
					summary: "Done",
					assessment: "complete",
					decisions: [],
					priorFindingDecisions: [],
					limitations: [],
				}),
				{ stopReason: "toolUse" },
			),
		]);
		const { runId, finished } = await runReview(phone, number);
		expect(finished, JSON.stringify(finished)).toMatchObject({ workId: runId, outcome: "completed" });
		expect(harness.faux.getPendingResponseCount()).toBe(0);
		await opened.close();
		await harness.restart("clean");
		const next = await pairPhone(harness);
		onTestFinished(() => next.close());
		const resumed = (await next.openConversation({ target: "session", sessionId })).phone!;
		await resumed.hello();
		await resumed.subscribe(sessionId);
		const pullRequest = { provider: "github", number: 414, headRefOid: head };
		const runs = {
			type: "result",
			data: { runs: [{ runId, status: "completed", target: { pullRequest, files: { totalCount: 1 } } }] },
		};
		expect(await resumed.query("review.runs", {})).toMatchObject(runs);
		expect(await resumed.query("review.result", { runId })).toMatchObject({
			type: "result",
			data: {
				runId,
				status: "completed",
				completionStatus: "complete",
				findings: [],
				target: {
					pullRequest,
					identity: { kind: "pr", headCommit: head, baseCommit: base },
					files: { totalCount: 1, items: [{ path: "value.txt", status: "modified", additions: 1, deletions: 1 }] },
				},
				coverage: { context: { discoveryInspectionComplete: true, verificationInspectionComplete: true } },
			},
		});
		const before = harness.faux.state.callCount;
		execFileSync("git", ["update-ref", "refs/pull/414/head", base, head], { cwd: remote, windowsHide: true });
		writeFileSync(join(remote, "head-oid"), base);
		const stale = await runReview(resumed, number);
		expect(stale.finished).toMatchObject({ outcome: "failed", error: PR_CHECKOUT_CHANGED });
		expect(harness.faux.state.callCount).toBe(before);
		expect(await resumed.query("review.result", { runId: stale.runId })).toMatchObject({ type: "query_error" });
		expect(await resumed.query("review.runs", {})).toMatchObject(runs);
	}, 150_000);

	it("serializes concurrent retries on one adopted checkout across restart", async ({ onTestFinished }) => {
		const setup = await fixture("");
		const { harness, input, state } = setup;
		onTestFinished(() => harness.dispose());
		const path = await adopt(setup, "existing");
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		async function management() {
			const phone = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
			await phone.hello();
			return phone;
		}
		// One stream processes frames serially. Two independent streams race for the same receipt.
		const left = await management();
		const right = await management();
		const request = { ...input, sourceWorktreeId: "existing" };
		const [first, second] = await Promise.all([
			left.intent(prepare, request, unfenced),
			right.intent(prepare, request, unfenced),
		]);
		expect(first).toMatchObject({ type: "accepted", result: { disposition: "reused", worktreeId: "existing" } });
		expect(second).toEqual({ ...first, intentId: expect.any(String) });
		await harness.restart("clean");
		await paired.refreshAddress();
		const restarted = await management();
		expect(await restarted.intent(prepare, request, unfenced)).toEqual({ ...first, intentId: expect.any(String) });
		expect(state().worktrees).toMatchObject([
			{ id: "existing", path, prReviewLaunches: [{ sessionId: input.sessionId, placement: { cwd: path } }] },
		]);
	}, 60_000);

	it("resumes V1 default-store bindings while a reused review is pending and after it completes", async ({
		onTestFinished,
	}) => {
		const setup = await fixture("");
		const { harness, input, state, statePath } = setup;
		onTestFinished(() => harness.dispose());
		const worktreeId = "existing";
		const path = await adopt(setup, worktreeId);
		const store = getDefaultSessionDir(harness.agentDir);
		const { sessionId } = await saveOrdinary(store, path, "saved before review");
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await management.hello();
		expect(await management.intent(prepare, input, unfenced)).toMatchObject({
			type: "accepted",
			result: { disposition: "reused", worktreeId },
		});
		expect(await harness.shutdown()).toBe(0);
		// Seed the V1 record: reuse appends the launch without adding exact
		// references for sessions already bound to the default store.
		const snapshot = state();
		const tree = snapshot.worktrees[0]!;
		const late = randomUUID();
		tree.sessionIds = [sessionId, late];
		tree.defaultSessionIds = [sessionId];
		delete tree.customSessionRefs;
		writeFileSync(statePath, JSON.stringify(snapshot));
		await saveOrdinary(store, path, "later namesake of an ID-only binding", late);
		await harness.restart("clean");
		await paired.refreshAddress();
		const browser = (await paired.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
		await browser.hello();
		expect(await browser.query("sessions", { limit: 1 })).toMatchObject({
			data: { sessions: [{ sessionId, worktreeId }], hasMore: false },
		});
		expect((await paired.openConversation({ target: "session", sessionId: late })).handshake.success).toBe(false);
		const resumed = await paired.openConversation({ target: "session", sessionId });
		expect(resumed.handshake).toMatchObject({ success: true, conversation: { selection: "resumed", worktreeId } });
		await resumed.phone!.hello();
		await resumed.phone!.subscribe(sessionId);
		expect(JSON.stringify(resumed.phone!.frames)).toContain("saved before review");
		expect(state().worktrees[0]!.prReviewLaunches![0]!.sessionGeneration).toBeUndefined();
		await resumed.close();
		const review = await paired.openConversation({ target: "new", sessionId: input.sessionId, worktreeId });
		expect(review.handshake.success).toBe(true);
		await review.close();
		await harness.restart("clean");
		expect(state().worktrees[0]!.prReviewLaunches![0]!.sessionGeneration).toBeDefined();
		const tui = await connectHeadlessTui(harness);
		const { transport } = await openDaemonConversation(tui, {
			clientKey: "terminal",
			target: { kind: "session", sessionId },
			spawn: { cwd: harness.workspacePath, env: harness.workerEnv, persist: true, config: {}, session: {} },
		});
		const client = new ProtocolClient({ followMoves: "reconnect" });
		onTestFinished(() => client.stop());
		await client.connect(transport);
		expect(client.live.values.get("work_directory")).toMatchObject({ path });
		expect(JSON.stringify(client.state.entries)).toContain("saved before review");
		expect(state().worktrees[0]!.customSessionRefs).toBeUndefined();
	}, 120_000);

	it("reuses an idle checkout without losing ordinary logs or admitting later namesakes", async ({
		onTestFinished,
	}) => {
		const setup = await fixture("");
		const { harness, input, state } = setup;
		onTestFinished(() => harness.dispose());
		const worktreeId = "existing";
		const path = await adopt(setup, worktreeId);
		const store = getDefaultSessionDir(harness.agentDir);
		const sub = join(path, "sub");
		mkdirSync(sub);
		const existing = await saveOrdinary(store, path, "ordinary before review");
		const unbound = await saveOrdinary(store, sub);
		const late = randomUUID();
		for (const sessionId of [existing.sessionId, late]) {
			expect(
				await harness.control.request({
					type: "worktree_bind",
					workspaceName: harness.workspaceName,
					worktreeId,
					sessionId,
				}),
			).toMatchObject({ type: "ok" });
		}
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		async function reuse(sessionId: string) {
			const phone = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
			await phone.hello();
			expect(await phone.intent(prepare, { ...input, sessionId }, unfenced)).toMatchObject({
				type: "accepted",
				result: { disposition: "reused", worktreeId, sessionId },
			});
		}
		await reuse(input.sessionId);
		const tree = state().worktrees[0]!;
		expect(tree.customSessionRefs).toEqual(expect.arrayContaining([existing, unbound]));
		expect(tree.defaultSessionIds).toEqual(expect.arrayContaining([existing.sessionId, unbound.sessionId]));
		expect(tree.defaultSessionIds).not.toContain(late);
		// A prior message-free session may resume while the review itself is still pending.
		const old = await paired.openConversation({ target: "session", sessionId: unbound.sessionId });
		expect(old.handshake).toMatchObject({
			success: true,
			conversation: { selection: "resumed", worktreeId, workingDirectory: "sub" },
		});
		await old.phone!.hello();
		expect(state().worktrees[0]!.prReviewLaunches![0]!.sessionGeneration).toBeUndefined();
		await old.close();
		const opened = await paired.openConversation({ target: "new", worktreeId, sessionId: input.sessionId });
		expect(opened.handshake).toMatchObject({ success: true, conversation: { selection: "created", worktreeId } });
		await opened.phone!.hello();
		await opened.close();
		expect(await harness.shutdown()).toBe(0);
		expect(await SessionManager.delete(unbound)).toBe(true);
		const replaced = await saveOrdinary(store, sub, "replaced ordinary", unbound.sessionId);
		expect(replaced.sessionGeneration).not.toBe(unbound.sessionGeneration);
		await saveOrdinary(store, path, "unrelated late log", late);
		await harness.restart("clean");
		await paired.refreshAddress();
		// Further reviews must not refresh the original allowlist from the directory.
		await reuse(randomUUID());
		const fresh = randomUUID();
		expect((await paired.openConversation({ target: "new", sessionId: fresh, worktreeId })).handshake.success).toBe(
			false,
		);
		expect(await findSessionLocation(store, fresh)).toBeUndefined();
		const browser = (await paired.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
		await browser.hello();
		const page = await browser.query("sessions");
		expect(page).toMatchObject({
			data: {
				sessions: expect.arrayContaining([expect.objectContaining({ sessionId: existing.sessionId, worktreeId })]),
			},
		});
		expect(JSON.stringify(page)).not.toMatch(/replaced ordinary|unrelated late log|storeId|sessionDirectory/);
		const tui = await connectHeadlessTui(harness);
		const spawn = { cwd: harness.workspacePath, env: harness.workerEnv, persist: true, config: {}, session: {} };
		for (const sessionId of [replaced.sessionId, late]) {
			expect((await paired.openConversation({ target: "session", sessionId })).handshake.success).toBe(false);
			expect(
				await tui.request({
					type: "conversation_open",
					clientKey: "terminal",
					target: { kind: "session", sessionId },
					spawn,
				}),
			).toMatchObject({ type: "error", code: "worktree_restore_failed" });
		}
		const { transport } = await openDaemonConversation(tui, {
			clientKey: "terminal",
			target: { kind: "session", sessionId: existing.sessionId },
			spawn,
		});
		const client = new ProtocolClient({ followMoves: "reconnect" });
		onTestFinished(() => client.stop());
		await client.connect(transport);
		expect(client.live.values.get("work_directory")).toMatchObject({ path });
		expect(JSON.stringify(client.state.entries)).toContain("ordinary before review");
		expect((await findSessionLocation(store, existing.sessionId))?.ref).toEqual(existing);
		const log = await SessionManager.openReadOnly(existing);
		try {
			expect(log.getPrReviewBinding()).toBeUndefined();
		} finally {
			await log.closePersistence();
		}
	}, 150_000);

	it.for(["dirty", "active", "missing a default log"])(
		"skips a different branch at the same commit and a matching checkout that is %s",
		{ timeout: 60_000 },
		async (kind, { onTestFinished }) => {
			const setup = await fixture("");
			const { harness, input, state, statePath } = setup;
			onTestFinished(() => harness.dispose());
			await adopt(setup, "other", "-b", "other");
			const path = await adopt(setup, "existing");
			if (kind === "missing a default log") {
				expect(await harness.shutdown()).toBe(0);
				const snapshot = state();
				const tree = snapshot.worktrees.find((entry) => entry.path === path)!;
				tree.sessionIds = [randomUUID()];
				tree.defaultSessionIds = [...tree.sessionIds];
				writeFileSync(statePath, JSON.stringify(snapshot));
				await harness.restart("clean");
			}
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const dirty = join(path, "local.txt");
			if (kind === "dirty") writeFileSync(dirty, "keep");
			else if (kind === "active") {
				const live = await paired.openConversation({
					target: "new",
					sessionId: randomUUID(),
					worktreeId: "existing",
				});
				expect(live.handshake).toMatchObject({ success: true });
				await live.phone!.hello();
			}
			const phone = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
			await phone.hello();
			expect(await phone.intent(prepare, input, unfenced)).toMatchObject({
				type: "accepted",
				result: { disposition: "created" },
			});
			const ordinary = state().worktrees.filter((tree) => !tree.prReviewLaunches);
			expect(ordinary.map((tree) => tree.id)).toEqual(["other", "existing"]);
			if (kind === "dirty") expect(readFileSync(dirty, "utf8")).toBe("keep");
		},
	);

	it("rejects a provider head change after creation and keeps the pinned checkout retryable", async ({
		onTestFinished,
	}) => {
		const { harness, input, remote, state, base, head } = await fixture();
		onTestFinished(() => harness.dispose());
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const phone = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await phone.hello();
		const recheck = join(remote, "recheck-head-oid");
		writeFileSync(recheck, base);
		expect(await phone.intent(prepare, input, unfenced)).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "review_preparation_stale" },
		});
		const tree = state().worktrees[0]!;
		expect(tree.prReviewLaunches![0]!.sessionGeneration).toBeUndefined();
		expect(readFileSync(join(tree.path, "value.txt"), "utf8")).toBe("PR head\n");
		expect(await findSessionLocation(getDefaultSessionDir(harness.agentDir), input.sessionId)).toBeUndefined();
		writeFileSync(recheck, head);
		expect(await phone.intent(prepare, input, unfenced)).toMatchObject({
			type: "accepted",
			result: { disposition: "created", worktreeId: tree.id },
		});
		expect(state().worktrees).toEqual([tree]);
	}, 60_000);

	it.for([false, true])(
		"reclaims one idle checkout for review only with explicit retention (configured: %s)",
		{ timeout: 120_000 },
		async (configured, { onTestFinished }) => {
			const { harness, input, state, statePath } = await fixture("");
			onTestFinished(() => harness.dispose());
			if (configured) {
				await harness.shutdown();
				const snapshot = state();
				snapshot.settings.worktreeCleanup = { retention: { enabled: true, ttlMs: 1 } };
				writeFileSync(statePath, JSON.stringify(snapshot));
				await harness.restart("clean");
			}
			// Fill the workspace after startup so its scheduled sweep cannot take credit for admission.
			const store = getDefaultSessionDir(harness.agentDir);
			for (let i = 0; i < 16; i++) {
				const created = await harness.control.request({
					type: "worktree_create",
					workspaceName: harness.workspaceName,
					worktreeName: `ordinary-${i}`,
				});
				if (created.type !== "worktree_result") throw new Error(JSON.stringify(created));
				if (i < 3) {
					// Real stored sessions distinguish idle checkouts from pending launches.
					const session = await SessionManager.create(created.worktree.path, store);
					await session.closePersistence();
				}
			}
			const paired = await pairPhone(harness);
			onTestFinished(() => paired.close());
			const phone = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
			await phone.hello();
			const result = await phone.intent(prepare, { ...input, sourceWorktreeId: "ordinary-0" }, unfenced);
			const { worktrees } = state();
			if (configured) {
				const retention = harness.audit().filter((event) => event.type.startsWith("worktree_retention_"));
				expect(result, JSON.stringify({ result, retention })).toMatchObject({
					type: "accepted",
					result: { disposition: "created" },
				});
				// The oldest checkout is the source and must stay pinned; only the next one may be reclaimed.
				expect(worktrees.filter((tree) => tree.checkoutArchive).map((tree) => tree.id)).toEqual(["ordinary-1"]);
			} else {
				expect(result).toMatchObject({ type: "rejected", reason: { message: "worktree_limit_reached" } });
				expect(worktrees.some((tree) => tree.checkoutArchive || tree.prReviewLaunches)).toBe(false);
			}
			expect(worktrees.filter((tree) => existsSync(tree.path))).toHaveLength(16);
		},
	);

	it("uses workspace trust for nested PR source resources on phone open and resume", async ({ onTestFinished }) => {
		const { harness, source, input } = await fixture();
		onTestFinished(() => harness.dispose());
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await management.hello();
		const prepared = await management.intent(prepare, input, unfenced);
		if (prepared.type !== "accepted" || !Compile(RpcPreparePrReviewResponseSchema).Check(prepared.result))
			throw new Error(JSON.stringify(prepared));
		const { sessionId, worktreeId, workingDirectory } = prepared.result;

		// Only the source needs trust. Probing the workspace root or checkout would grant it implicitly.
		const marker = "nested-review-source-marker";
		mkdirSync(join(source, ".volt"));
		writeFileSync(join(source, ".volt", "APPEND_SYSTEM.md"), marker);
		const trust = new ProjectTrustStore(harness.agentDir);
		const loaded: boolean[] = [];
		async function prompt(target: "new" | "session", workspaceApproved: boolean) {
			trust.setMany([
				{ path: harness.workspacePath, decision: workspaceApproved },
				{ path: source, decision: !workspaceApproved },
			]);
			const opened = await paired.openConversation(
				target === "new" ? { target, sessionId, worktreeId, workingDirectory } : { target, sessionId },
			);
			expect(opened.handshake).toMatchObject({ success: true, conversation: { sessionId, worktreeId } });
			const phone = opened.phone!;
			await phone.hello();
			await phone.subscribe(sessionId);
			const reply = `Review reply for ${target}`;
			harness.faux.setResponses([
				(context) => {
					loaded.push((context.systemPrompt ?? "").includes(marker));
					return fauxAssistantMessage(reply);
				},
			]);
			expect(await phone.intent("prompt", { message: "Review this change" })).toMatchObject({ type: "accepted" });
			await expect.poll(() => JSON.stringify(phone.frames), { timeout: 15_000 }).toContain(reply);
			await opened.close();
		}
		await prompt("new", false);
		await harness.restart("clean");
		await paired.refreshAddress();
		await prompt("session", true);
		expect(loaded).toEqual([false, true]);
	}, 120_000);

	it("prepares a pinned nested checkout and reopens the bound review from the TUI after restart", async ({
		onTestFinished,
	}) => {
		const { harness, source, selector, input, state, head } = await fixture();
		onTestFinished(() => harness.dispose());
		const { workspaceName, agentDir } = harness;
		const { sessionId, expectedPullRequest } = input;
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const discovery = (await paired.openWorkspace("workspaceDiscovery", "review")).phone!;
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await Promise.all([discovery.hello(), management.hello()]);
		const resolved = await discovery.query("pr_review", selector);
		expect(resolved).toMatchObject({
			type: "result",
			data: { workspaceName, pullRequest: { ...expectedPullRequest, number: 414, provider: "github" } },
		});
		expect(state().worktrees).toEqual([]);
		const result = await management.intent(prepare, input, unfenced);
		expect(result).toMatchObject({
			type: "accepted",
			ordinals: [],
			result: {
				workspaceName,
				sessionId,
				workingDirectory: "app",
				disposition: "created",
				pullRequest: expectedPullRequest,
			},
		});
		expect(JSON.stringify(result)).not.toMatch(/sourceCwd|commonDirectory|remoteUrl|repositoryId|requestFingerprint/);
		const tree = state().worktrees[0]!;
		const { path, id: worktreeId } = tree;
		const target = { target: "new", sessionId, worktreeId, workingDirectory: "app" };
		expect(tree.prReviewLaunches).toMatchObject([
			{ sessionId, placement: { sourceCwd: source, cwd: path, worktreeId } },
		]);
		expect(tree.prReviewLaunches![0]!.sessionGeneration).toBeUndefined();
		expect(tree.baseRef).toBe(head);
		expect(readFileSync(join(path, "value.txt"), "utf8")).toBe("PR head\n");
		expect(readFileSync(join(source, "value.txt"), "utf8")).toBe("base\n");
		expect((await harness.status()).workers).toHaveLength(0);
		const store = getDefaultSessionDir(agentDir);
		expect(await findSessionLocation(store, sessionId)).toBeUndefined();
		expect(await management.intent(prepare, input, unfenced)).toEqual({ ...result, intentId: expect.any(String) });
		expect(await management.intent(prepare, { ...input, number: "415" }, unfenced)).toMatchObject({
			type: "rejected",
			reason: { code: "failed", message: "review_preparation_conflict" },
		});
		expect((await paired.openConversation({ ...target, workingDirectory: "other" })).handshake.success).toBe(false);
		expect((await paired.openConversation({ ...target, sessionId: randomUUID() })).handshake.success).toBe(false);
		const opened = await paired.openConversation(target);
		expect(opened.handshake).toMatchObject({
			success: true,
			conversation: { selection: "created", sessionId, worktreeId },
		});
		const saved = await findSessionLocation(store, sessionId);
		expect(saved?.cwd).toBe(path);
		const receipt = state().worktrees[0]!.prReviewLaunches![0]!;
		expect(receipt).toMatchObject({ sessionGeneration: saved!.ref.sessionGeneration, storeId: saved!.ref.storeId });
		await opened.phone!.hello();
		await opened.phone!.subscribe(sessionId);
		harness.faux.setResponses([fauxAssistantMessage("review in progress")]);
		expect(await opened.phone!.intent("prompt", { message: "Review this change" })).toMatchObject({
			type: "accepted",
		});
		await expect.poll(() => JSON.stringify(opened.phone!.frames)).toContain("review in progress");
		expect(await opened.phone!.query("sessions")).toMatchObject({ data: { sessions: [{ sessionId, worktreeId }] } });
		await opened.close();
		await harness.restart("clean");
		const log = await SessionManager.openReadOnly(saved!.ref);
		try {
			expect(log.getPrReviewBinding()).toEqual(receipt.placement);
		} finally {
			await log.closePersistence();
		}
		const next = await pairPhone(harness);
		onTestFinished(() => next.close());
		const retry = (await next.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await retry.hello();
		expect(await retry.intent(prepare, input, unfenced)).toEqual({ ...result, intentId: expect.any(String) });
		const another = randomUUID();
		expect(await retry.intent(prepare, { ...input, sessionId: another }, unfenced)).toMatchObject({
			type: "accepted",
			result: { worktreeId, sessionId: another, disposition: "reused" },
		});
		expect(state().worktrees).toHaveLength(1);
		const tui = await connectHeadlessTui(harness);
		const { transport } = await openDaemonConversation(tui, {
			clientKey: "terminal",
			target: { kind: "session", sessionId },
			spawn: { cwd: harness.workspacePath, env: harness.workerEnv, persist: true, config: {}, session: {} },
		});
		const client = new ProtocolClient({ followMoves: "reconnect" });
		onTestFinished(() => client.stop());
		await client.connect(transport);
		expect(client.live.values.get("work_directory")).toMatchObject({ path });
		expect(JSON.stringify(client.state.entries)).toContain("review in progress");
		const resumed = await next.openConversation({ target: "session", sessionId });
		expect(resumed.handshake).toMatchObject({
			success: true,
			conversation: { selection: "resumed", sessionId, worktreeId },
		});
	}, 120_000);

	it("rejects the wrong stream, a missing grant and an unverified PR head before creating a checkout", async ({
		onTestFinished,
	}) => {
		const { harness, input, base, remote, state } = await fixture();
		onTestFinished(() => harness.dispose());
		const limited = await pairPhone(harness, { access: "chat" });
		onTestFinished(() => limited.close());
		const denied = (await limited.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		const discovery = (await limited.openWorkspace("workspaceDiscovery", "review")).phone!;
		await Promise.all([denied.hello(), discovery.hello()]);
		expect(await denied.intent(prepare, input, unfenced)).toMatchObject({
			type: "rejected",
			reason: { code: "not_allowed", requiredCapability: "worktrees.manage.v1" },
		});
		expect(await discovery.intent(prepare, input, unfenced)).toMatchObject({
			type: "rejected",
			reason: { code: "unavailable" },
		});
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await management.hello();
		expect(await management.intent(prepare, { ...input, sourceWorktreeId: "other" }, unfenced)).toMatchObject({
			type: "rejected",
			reason: { code: "invalid_input" },
		});
		const stale = { ...input, expectedPullRequest: { ...input.expectedPullRequest, headRefOid: base } };
		const failure = { type: "rejected", reason: { code: "failed", message: "review_preparation_stale" } };
		expect(await management.intent(prepare, stale, unfenced)).toMatchObject(failure);
		// Now the provider agrees, but the fetched ref still names the original head.
		writeFileSync(join(remote, "head-oid"), base);
		expect(await management.intent(prepare, stale, unfenced)).toMatchObject(failure);
		expect(state().worktrees).toEqual([]);
		expect((await harness.status()).workers).toHaveLength(0);
	}, 60_000);

	it("recovers an interrupted review binding but never follows a moved head or a replaced log", async ({
		onTestFinished,
	}) => {
		const { harness, input, state, statePath, remote, head, base } = await fixture();
		onTestFinished(() => harness.dispose());
		const paired = await pairPhone(harness);
		onTestFinished(() => paired.close());
		const management = (await paired.openWorkspace("workspaceManagement", "manage_worktrees")).phone!;
		await management.hello();
		expect(await management.intent(prepare, input, unfenced)).toMatchObject({ type: "accepted" });
		const { path, id: worktreeId } = state().worktrees[0]!;
		const { sessionId } = input;
		const target = { target: "new", sessionId, worktreeId, workingDirectory: "app" };
		const store = getDefaultSessionDir(harness.agentDir);
		const limited = await pairPhone(harness, { access: "chat" });
		onTestFinished(() => limited.close());
		expect((await limited.openConversation(target)).handshake.success).toBe(false);
		writeFileSync(join(remote, "head-oid"), base);
		expect((await paired.openConversation(target)).handshake.success).toBe(false);
		writeFileSync(join(remote, "head-oid"), head);
		writeFileSync(join(path, "value.txt"), "uncommitted\n");
		expect((await paired.openConversation(target)).handshake.success).toBe(false);
		expect(await findSessionLocation(store, sessionId)).toBeUndefined();
		expect((await harness.status()).workers).toHaveLength(0);
		writeFileSync(join(path, "value.txt"), "PR head\n");
		// Crash window: the session exists, but admission has not yet written its binding.
		const pending = await SessionManager.create(path, store, { id: sessionId });
		const ref = pending.getSessionRef()!;
		await pending.closePersistence();
		await harness.restart("clean");
		const owner = await pairPhone(harness);
		onTestFinished(() => owner.close());
		const resume = { target: "session", sessionId };
		const recovered = await owner.openConversation(resume);
		expect(recovered.handshake).toMatchObject({
			success: true,
			conversation: { sessionId, worktreeId, selection: "resumed" },
		});
		await recovered.close();
		await harness.shutdown();
		const snapshot = state();
		const receipt = snapshot.worktrees[0]!.prReviewLaunches![0]!;
		expect(receipt.sessionGeneration).toBe(ref.sessionGeneration);
		const saved = await SessionManager.openReadOnly(ref);
		try {
			expect(saved.getPrReviewBinding()).toEqual(receipt.placement);
		} finally {
			await saved.closePersistence();
		}
		// Completed reviews can have intentional fixes and a stale upstream head.
		writeFileSync(join(path, "value.txt"), "intentional fix\n");
		writeFileSync(join(remote, "head-oid"), base);
		await harness.restart("clean");
		const after = await pairPhone(harness);
		onTestFinished(() => after.close());
		expect((await after.openConversation(resume)).handshake.success).toBe(true);
		await harness.shutdown();
		const changed = state();
		changed.worktrees[0]!.prReviewLaunches![0]!.sessionGeneration = randomUUID();
		writeFileSync(statePath, JSON.stringify(changed));
		await harness.restart("clean");
		const observer = await pairPhone(harness);
		onTestFinished(() => observer.close());
		expect((await observer.openConversation(resume)).handshake.success).toBe(false);
		const browser = (await observer.openWorkspace("workspaceDiscovery", "list_sessions")).phone!;
		await browser.hello();
		expect(await browser.query("sessions")).toMatchObject({ data: { sessions: [] } });
		expect(readFileSync(join(path, "value.txt"), "utf8")).toBe("intentional fix\n");
	}, 120_000);
});
