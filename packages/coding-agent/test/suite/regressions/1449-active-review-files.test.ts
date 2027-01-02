import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { QUERY_SCHEMAS, type QueryResult, type RemoteCapability } from "@hansjm10/volt-protocol";
import { Compile } from "typebox/compile";
import { expect, it, onTestFinished, vi } from "vitest";
import { githubCliCodeHostProvider } from "../../../src/core/code-host/index.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { serveIrohRemoteConnection } from "../../../src/core/remote/iroh/connection.ts";
import { appendReviewRun } from "../../../src/core/review-state.ts";
import { activeReviewFiles, publishReviewFiles, reviewWorkInput } from "../../../src/core/review-work.ts";
import { createIrohStreamPair } from "../../utilities/iroh-stream-pair.ts";
import { connectRemotePhone, type RemotePhone } from "../../utilities/remote-phone.ts";
import { createHostHarness, type HostHarness, type HostHarnessOptions } from "../host-harness.ts";

const resultSchema = Compile(QUERY_SCHEMAS["review.files"].result);
const candidates = { summary: "None", candidates: [], limitations: [] };
const verification = {
	summary: "Done",
	assessment: "complete" as const,
	decisions: [],
	priorFindingDecisions: [],
	limitations: [],
};

async function connect(
	harness: HostHarness,
	conversation: HostedConversation,
	capabilities: RemoteCapability[],
	workspacePath = conversation.cwd,
) {
	const pair = createIrohStreamPair();
	const connection = serveIrohRemoteConnection({
		host: harness.host,
		conversation,
		stream: pair.host,
		grant: { schemaVersion: 1, revision: 1, capabilities },
		redaction: { workspacePath },
		redirect: {},
	});
	const phone = connectRemotePhone(pair.phone);
	onTestFinished(() => connection.close());
	await phone.hello();
	if (capabilities.includes("conversation.observe.v1")) await phone.subscribe(conversation.id);
	return phone;
}

async function filesFor(phone: RemotePhone, runId: string) {
	const response = await phone.query("review.files", { runId });
	if (response.type === "query_error") throw new Error(`${response.reason.code}: ${response.reason.message}`);
	if (!resultSchema.Check(response.data)) throw new Error(JSON.stringify(resultSchema.Errors(response.data)));
	expect(response.data.runId).toBe(runId);
	return response.data.files;
}

/** Resolves once the review captured its snapshot: until then its files are unavailable. */
async function captured({ work }: HostedConversation, runId: string): Promise<void> {
	await vi.waitFor(() => expect(activeReviewFiles(work, runId)).toBeDefined(), { timeout: 10_000 });
}

async function repository(options: HostHarnessOptions = {}) {
	const harness = await createHostHarness({ whenUnattached: "keep", ...options });
	onTestFinished(() => harness.cleanup());
	const source = await harness.openStartup();
	source.session.settingsManager.setProjectTrusted(true);
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: source.cwd, encoding: "utf8", stdio: "pipe" }).trim();
	git("init", "--initial-branch=main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	git("config", "commit.gpgsign", "false");
	// Conversion warnings for 200 long paths can exhaust the snapshot's Git stderr budget.
	git("config", "core.autocrlf", "false");
	const file = join(source.cwd, "value.txt");
	writeFileSync(file, "one\ntwo\nthree\nfour\n");
	writeFileSync(join(source.cwd, ".gitignore"), "sessions/\n");
	git("add", "value.txt", ".gitignore");
	git("commit", "-m", "base");
	return { harness, source, git, file };
}

/** Select GitHub normally, but capture locally and fetch the fixture's real Git refs without a network. */
function stubPullRequest(cwd: string, git: (...args: string[]) => string) {
	git("checkout", "-b", "topic");
	git("commit", "-am", "change");
	git("remote", "add", "origin", "https://github.com/volt-hq/project.git");
	const capture = vi.spyOn(githubCliCodeHostProvider, "capturePullRequestContext").mockResolvedValue({
		ok: true,
		pullRequest: {
			providerId: "github",
			number: 1449,
			title: "Private title",
			body: "Private body",
			url: "https://github.com/volt-hq/project/pull/1449",
			baseRefName: "main",
			headRefName: "topic",
			baseRefOid: git("rev-parse", "main"),
			headRefOid: git("rev-parse", "topic"),
		},
		context: {
			manifest: {
				status: "complete",
				capturedAt: new Date().toISOString(),
				linkedIssueCount: 0,
				discussionEntryCount: 0,
				renderedLinkedIssueCount: 0,
				renderedDiscussionEntryCount: 0,
				renderedBytes: 0,
				limitations: [],
				fingerprint: "d".repeat(64),
			},
			linkedIssues: [],
			discussionEntries: [],
			rendered: "",
		},
		fetchPlan: {
			remote: "origin",
			remoteUrl: cwd,
			base: { remoteRef: "refs/heads/main", localRef: "refs/review/base" },
			head: { remoteRef: "refs/heads/topic", localRef: "refs/review/head" },
			diffCommand: "git diff main...topic",
		},
	});
	const verify = vi.spyOn(githubCliCodeHostProvider, "verifyPullRequestHead").mockResolvedValue();
	onTestFinished(() => {
		capture.mockRestore();
		verify.mockRestore();
	});
	return capture;
}

it.each(["uncommitted", "pr"])("keeps the %s review snapshot across edits and a new phone stream", async (target) => {
	const { harness, source, file, git } = await repository();
	writeFileSync(file, "five\nsix\nseven\neight\n");
	const capture = target === "pr" ? stubPullRequest(source.cwd, git) : undefined;
	const release = Promise.withResolvers<void>();
	const inspect = () => [
		...(target === "pr" ? [fauxAssistantMessage(fauxToolCall("review_context", {}), { stopReason: "toolUse" })] : []),
		fauxAssistantMessage(fauxToolCall("review_changed_files", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage(fauxToolCall("review_diff", { path: "value.txt" }), { stopReason: "toolUse" }),
	];
	const [first, ...rest] = inspect();
	harness.faux.setResponses([
		async () => {
			await release.promise;
			return first;
		},
		...rest,
		fauxAssistantMessage(fauxToolCall("report_review_candidates", candidates), { stopReason: "toolUse" }),
		...inspect(),
		fauxAssistantMessage(fauxToolCall("report_review_verification", verification), { stopReason: "toolUse" }),
	]);
	const phone = await connect(harness, source, ["conversation.observe.v1", "conversation.control.v1"]);
	const accepted = await phone.intent("review", target === "pr" ? { target, number: "1449" } : { target });
	if (accepted.type !== "accepted") throw new Error(accepted.reason.message);
	const runId = (accepted.result as { workId: string }).workId;
	const expected = {
		totalCount: 1,
		projectedCount: 1,
		omittedCount: 0,
		isComplete: true,
		additions: 4,
		deletions: 4,
		items: [{ path: "value.txt", status: "modified", additions: 4, deletions: 4 }],
	};
	let observer: RemotePhone;
	try {
		expect(await phone.query("review.runs", {})).toMatchObject({ type: "result", data: { runs: [] } });
		expect(await phone.query("review.result", { runId })).toMatchObject({
			type: "query_error",
			reason: { message: `Unknown durable review run: ${runId}` },
		});
		// Exact equality also rules out PR text, hunks, contents and host paths.
		await captured(source, runId);
		expect(await filesFor(phone, runId)).toEqual(expected);
		writeFileSync(file, "late edit\n");
		writeFileSync(join(source.cwd, "late.txt"), "not reviewed\n");
		await phone.close();
		observer = await connect(harness, source, ["conversation.observe.v1"]);
		const live = observer.frames.flatMap((frame) => (frame.type === "live" && frame.reset ? frame.items : []));
		const ids = live.flatMap((item) =>
			item.type === "set" && item.value.kind === "work" ? [item.value.workId] : [],
		);
		expect(ids).toEqual([runId]);
		expect(await filesFor(observer, ids[0])).toEqual(expected);
		if (capture) expect(capture).toHaveBeenCalledOnce();
	} finally {
		release.resolve();
		await source.work.settled(runId);
	}
	const summary = { ...expected, projectedCount: 0, omittedCount: 1, isComplete: false, items: [] };
	expect(await observer.query("review.runs", {})).toMatchObject({
		type: "result",
		data: { runs: [{ runId, status: "completed", target: { files: summary } }] },
	});
	const stored = await filesFor(observer, runId);
	expect(stored).toEqual(expected);
	expect(await observer.query("review.result", { runId })).toMatchObject({
		type: "result",
		data: { runId, target: { files: stored } },
	});
});

it("distinguishes a known empty inventory from missing, foreign, unauthorized and malformed reads", async () => {
	const { harness, source } = await repository();
	const other = await harness.openStartup();
	const runId = "review:empty";
	const release = Promise.withResolvers<void>();
	await source.work.start(
		"review",
		reviewWorkInput("review.uncommitted", "changes"),
		async () => {
			await release.promise;
			return { outcome: "completed" };
		},
		{ workId: runId },
	);
	publishReviewFiles(source.work, runId, []);
	try {
		const observer = await connect(harness, source, ["conversation.observe.v1"]);
		expect(await filesFor(observer, runId)).toEqual({
			totalCount: 0,
			projectedCount: 0,
			omittedCount: 0,
			isComplete: true,
			additions: 0,
			deletions: 0,
			items: [],
		});
		const foreign = await connect(harness, other, ["conversation.observe.v1"]);
		const unavailable = { type: "query_error", reason: { code: "unavailable" } };
		expect(await foreign.query("review.files", { runId })).toMatchObject(unavailable);
		expect(await observer.query("review.files", { runId: "missing" })).toMatchObject(unavailable);
		const denied = await connect(harness, source, []);
		expect(await denied.query("review.files", { runId })).toMatchObject({
			type: "query_error",
			reason: { code: "not_allowed", requiredCapability: "conversation.observe.v1" },
		});
		for (const params of [{ runId: " " }, { runId: "x".repeat(257) }, { runId, extra: true }]) {
			expect(await observer.query("review.files", params)).toMatchObject({
				type: "query_error",
				reason: { code: "invalid_input" },
			});
		}
	} finally {
		release.resolve();
		await source.work.settled(runId);
	}
});

// A Windows root includes a drive colon, which cannot appear literally in a canonical review reference.
it.skipIf(process.platform === "win32").each(["path", "previousPath", "items"])(
	"bounds %s after remote redaction for running and stored reviews",
	async (bound) => {
		const harness = await createHostHarness({ whenUnattached: "keep" });
		onTestFinished(() => harness.cleanup());
		const source = await harness.openStartup();
		// A one-folder root doesn't match inside a relative path. Use two so redaction grows each reference.
		const root = "/p/ui";
		const prefix = `src${root}/`;
		const phone = await connect(harness, source, ["conversation.observe.v1"], root);
		const runId = "review:redacted";
		const rename = {
			path: `${prefix}100%25.ts`,
			previousPath: `${prefix}old.ts`,
			status: "renamed" as const,
			additions: 2,
			deletions: 1,
		};
		const changedFiles = [rename];
		if (bound === "items") {
			// The local projection already omits one file. Redaction must account for further omissions.
			for (let i = 0; i < 200; i++) {
				changedFiles.push({ ...rename, path: `src${root.repeat(40)}/${i}.ts`, previousPath: `old/${i}.ts` });
			}
		} else {
			// Both fit locally; only the ASCII case exceeds the schema's character limit after redaction.
			const long = bound === "path" ? prefix.padEnd(4096, "x") : `${prefix}${"界".repeat(1362)}`;
			changedFiles.push({ ...rename, path: "new.ts", previousPath: "old.ts", [bound]: long });
		}
		const release = Promise.withResolvers<void>();
		await source.work.start(
			"review",
			reviewWorkInput("review.uncommitted", "changes"),
			async () => {
				await release.promise;
				return { outcome: "completed" };
			},
			{ workId: runId },
		);
		publishReviewFiles(source.work, runId, changedFiles);
		let files: QueryResult<"review.files">["files"];
		try {
			files = await filesFor(phone, runId);
			expect(activeReviewFiles(source.work, runId)?.items).toEqual(changedFiles.slice(0, 200));
		} finally {
			release.resolve();
			await source.work.settled(runId);
		}
		expect(files).toMatchObject({
			totalCount: changedFiles.length,
			projectedCount: files.items.length,
			omittedCount: changedFiles.length - files.items.length,
			additions: 2 * changedFiles.length,
			deletions: changedFiles.length,
			isComplete: false,
		});
		expect(files.items[0]).toEqual({
			...rename,
			path: "src/workspace/100%25.ts",
			previousPath: "src/workspace/old.ts",
		});
		if (bound === "items") {
			const bytes = Buffer.byteLength(JSON.stringify(files.items));
			expect(bytes).toBeLessThanOrEqual(64 * 1024);
			expect(bytes).toBeGreaterThan(64 * 1024 - 512);
		} else expect(files.items).toHaveLength(1);

		await appendReviewRun(source.session.sessionWriter, {
			schemaVersion: 2,
			runId,
			workflowAction: "review.uncommitted",
			status: "completed",
			startedAt: 1,
			endedAt: 2,
			target: {
				description: "changes",
				diffCommand: "git diff base..head",
				identity: { kind: "uncommitted", baseTree: "base", headTree: "head" },
				files: changedFiles.map((file) => ({ ...file, hunkIds: [], reviewable: true })),
			},
			options: { scope: [], effort: "standard", includeOptional: false, scopeMode: "full" },
		});
		expect(await filesFor(phone, runId)).toEqual(files);
		expect(await phone.query("review.result", { runId })).toMatchObject({
			type: "result",
			data: { target: { files } },
		});
	},
);

it.each(["items", "bytes"])(
	"bounds an extension review by %s without dropping totals or rename metadata",
	async (bound) => {
		const release = Promise.withResolvers<void>();
		const { harness, source, git } = await repository({
			extension(volt) {
				volt.registerReviewEngine("held", {
					label: "Held",
					description: "Wait for the file query.",
					targets: ["uncommitted"],
					remoteSafe: true,
					async run(ctx) {
						await release.promise;
						ctx.pass().diff(
							ctx.changedFiles().flatMap((file) => file.hunks.map((hunk) => hunk.id)),
							64 * 1024,
						);
						await ctx.submit({ candidates, verification });
					},
				});
			},
		});
		git("mv", "value.txt", "a.txt");
		const segment = "界".repeat(50);
		const dir = bound === "bytes" ? `src/${segment}/${segment}` : "src";
		mkdirSync(join(source.cwd, dir), { recursive: true });
		for (let i = 0; i < 200; i++) writeFileSync(join(source.cwd, dir, `${i}.txt`), "new\nlines\n");
		git("add", "src");
		const phone = await connect(harness, source, ["conversation.observe.v1", "conversation.control.v1"]);
		const accepted = await phone.intent("review", { target: "uncommitted", engine: "ext:test-extension/held" });
		if (accepted.type !== "accepted") throw new Error(accepted.reason.message);
		const runId = (accepted.result as { workId: string }).workId;
		const totals = { totalCount: 201, additions: 400, deletions: 0, isComplete: false };
		try {
			await captured(source, runId);
			const files = await filesFor(phone, runId);
			expect(files).toMatchObject({
				...totals,
				projectedCount: files.items.length,
				omittedCount: 201 - files.items.length,
			});
			expect(files.items[0]).toEqual({
				path: "a.txt",
				previousPath: "value.txt",
				status: "renamed",
				additions: 0,
				deletions: 0,
			});
			const bytes = Buffer.byteLength(JSON.stringify(files.items));
			expect(bytes).toBeLessThanOrEqual(64 * 1024);
			if (bound === "items") expect(files.items).toHaveLength(200);
			else {
				expect(files.items.length).toBeLessThan(200);
				expect(bytes).toBeGreaterThan(64 * 1024 - 512);
			}
		} finally {
			release.resolve();
			await source.work.settled(runId);
		}
		if (bound === "bytes") {
			// Detailed identities exceed the storage limit even though a prefix fit while active.
			const stored = await filesFor(phone, runId);
			expect(stored).toEqual({ ...totals, projectedCount: 0, omittedCount: 201, items: [] });
			expect(await phone.query("review.result", { runId })).toMatchObject({
				type: "result",
				data: { target: { files: stored } },
			});
		}
	},
);
