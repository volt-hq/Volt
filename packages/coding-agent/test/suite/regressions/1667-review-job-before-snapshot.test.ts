/**
 * Regression for #1667: a review is a job as soon as its request is accepted, and captures what it reviews inside that
 * job. Until then there was no job to show, follow, or cancel for the seconds a capture takes, and the start held the
 * connection it came on.
 */

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import type { HostFrame, IntentInput } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createLoopbackClient } from "../../../src/client/protocol-client.ts";
import { githubCliCodeHostProvider } from "../../../src/core/code-host/index.ts";
import type { ExtensionContext, ExtensionReviewEnd, ExtensionReviewRun } from "../../../src/core/extensions/types.ts";
import { PR_CHECKOUT_CHANGED } from "../../../src/core/pr-review-binding.ts";
import { executeReviewWorkflow, prepareReviewWorkflow, type ReviewTarget } from "../../../src/core/review.ts";
import type { ConversationReviewOptions } from "../../../src/core/review-start.ts";
import { holdGit } from "../../utilities/node-command-shim.ts";
import {
	boundPullRequest,
	connectPhone,
	type Fixture,
	fixture,
	LOOK,
	nothingFound,
	on,
	PATHS,
	submit,
	UNCOMMITTED,
	watchSnapshots,
} from "../review-start-fixture.ts";

const CLIENTS = ["a local client", "a phone"] as const;
const STARTERS = [...CLIENTS, "an extension"] as const;
const CAPTURING = "Capturing uncommitted changes…";
const UNAVAILABLE = { code: "unavailable", message: "Review files are unavailable for this run" };

afterEach(() => vi.restoreAllMocks());

/** Someone who starts reviews in the conversation, sees them, and cancels them. */
interface Starter {
	start(target: ReviewTarget, options?: { readonly engine?: string }): Promise<string>;
	cancel(workId: string): Promise<unknown>;
}

/** A client on the conversation, with every frame it got. */
interface Client extends Starter {
	readonly frames: readonly HostFrame[];
	intent(type: "prompt" | "review_rerun", input: object): Promise<{ readonly result?: unknown }>;
	/** What `review.files` answers: the files, or why there are none. */
	files(runId: string): Promise<unknown>;
}

/** The intent input that names `target`. */
function reviewInput(target: ReviewTarget, options: { readonly engine?: string } = {}): IntentInput<"review"> {
	const fields =
		target.kind === "commit"
			? { target: target.kind, ref: target.sha }
			: target.kind === "pr"
				? { target: target.kind, number: target.number }
				: { target: target.kind };
	return { ...fields, ...options } as IntentInput<"review">;
}

async function connect(f: Fixture, who: (typeof CLIENTS)[number]): Promise<Client> {
	if (who === "a phone") {
		const phone = await connectPhone(f);
		const intent = async (type: string, input: object) => {
			const outcome = await phone.intent(type, input);
			if (outcome.type === "rejected") throw new Error(outcome.reason.message);
			return outcome;
		};
		return {
			frames: phone.frames,
			intent,
			start: async (target, options) =>
				((await intent("review", reviewInput(target, options))).result as { workId: string }).workId,
			cancel: (workId) => intent("cancel_work", { workId }),
			files: async (runId) => {
				const outcome = await phone.query("review.files", { runId });
				return outcome.type === "result" ? (outcome.data as { files: unknown }).files : outcome.reason;
			},
		};
	}
	const frames: HostFrame[] = [];
	const client = await createLoopbackClient(f.harness.host, f.source, {
		anchor: false,
		onFrame: (frame) => frames.push(frame),
	});
	onTestFinished(() => client.stop());
	return {
		frames,
		intent: (type, input) => client.intent(type, input as never),
		start: async (target, options) => (await client.intent("review", reviewInput(target, options))).result!.workId!,
		cancel: (workId) => client.intent("cancel_work", { workId }),
		files: (runId) =>
			client.query("review.files", { runId }).then(
				({ files }) => files,
				({ code, message }: { code: string; message: string }) => ({ code, message }),
			),
	};
}

/** The conversation with an extension that starts reviews, and the reviews' ends by work id. */
async function extensionFixture() {
	const context = Promise.withResolvers<ExtensionContext>();
	const f = await fixture({
		extensions: [
			{
				manifest: { id: "starter", displayName: "Starter", permissions: ["exec"] },
				factory: (volt) => {
					volt.on("session_start", (_event, ctx) => context.resolve(ctx));
				},
			},
		],
	});
	// The extensions start once a client attaches.
	const client = await createLoopbackClient(f.harness.host, f.source, { anchor: false });
	onTestFinished(() => client.stop());
	const { reviews } = await context.promise;
	const ends = new Map<string, Promise<ExtensionReviewEnd>>();
	const extension: Starter = {
		async start(target, options) {
			const named =
				target.kind === "commit"
					? { kind: target.kind, ref: target.sha }
					: target.kind === "pr"
						? { kind: target.kind, number: Number(target.number) }
						: target;
			const review: ExtensionReviewRun = await reviews.start({ target: named as never, ...options });
			ends.set(review.id, review.ended);
			return review.id;
		},
		cancel: (workId) => reviews.cancel(workId),
	};
	return { ...f, client, extension, end: (workId: string) => ends.get(workId)! };
}

/** Give the host a temporary folder of the test's own; returns what it has of review snapshots. */
function watchTemporaryFolders(): () => string[] {
	const folder = mkdtempSync(join(tmpdir(), "volt-1667-"));
	onTestFinished(() => rmSync(folder, { recursive: true, force: true, maxRetries: 10 }));
	useTemporaryFolder(folder);
	return () => readdirSync(folder).filter((name) => name.startsWith("volt-review-"));
}

function useTemporaryFolder(folder: string): void {
	for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, folder);
	onTestFinished(() => {
		vi.unstubAllEnvs();
	});
}

/** Hold the code host's answer to a pull request's capture: it comes only when the capture is cancelled. */
function holdCodeHost(): { held: () => Promise<void> } {
	const asked = vi.fn();
	const wait = ({ signal }: { signal?: AbortSignal }) => {
		asked();
		return new Promise<{ ok: false; error: string }>((resolve) =>
			signal?.addEventListener("abort", () => resolve({ ok: false, error: "aborted" }), { once: true }),
		);
	};
	vi.spyOn(githubCliCodeHostProvider, "capturePullRequestContext").mockImplementation(wait);
	vi.spyOn(githubCliCodeHostProvider, "capturePullRequestIdentity").mockImplementation(wait);
	return { held: () => vi.waitFor(() => expect(asked).toHaveBeenCalled(), { timeout: 10_000 }) };
}

/** The progress of `workId` a client was shown, in order. */
function progressOf(frames: readonly HostFrame[], workId: string): string[] {
	return frames.flatMap((frame) =>
		frame.type !== "live"
			? []
			: frame.items.flatMap((item) =>
					item.type === "set" && item.value.kind === "work" && item.value.workId === workId
						? (item.value.progress?.text ?? [])
						: [],
				),
	);
}

/** How `workId` ended, as a client was told. */
async function finished(frames: readonly HostFrame[], workId: string): Promise<unknown> {
	return await vi.waitFor(
		() => {
			for (const frame of frames) {
				if (frame.type !== "entry" || frame.entry.type !== "work_finished") continue;
				const payload = frame.entry.payload as { workId: string };
				if (payload.workId === workId) return payload;
			}
			throw new Error(`${workId} has not finished`);
		},
		{ timeout: 10_000 },
	);
}

describe("while its snapshot is captured", () => {
	it.each(PATHS)("a review on the %s path has its work id and is running under its title", async (path) => {
		const f = await extensionFixture();
		f.register(async (ctx) => await submit(ctx));
		const local = await connect(f, "a local client");
		const git = holdGit("add");
		const title = `Review uncommitted changes${path === "engine" ? " with Look" : ""}`;
		for (const starter of [local, f.extension]) {
			const workId = await starter.start(UNCOMMITTED, on(path));
			expect(f.session.work.get(workId)).toMatchObject({ kind: "review", state: "running", title });
			await git.held();
			expect(f.session.work.get(workId)?.outcome).toBeUndefined();
			await starter.cancel(workId);
			expect((await f.ended(workId)).work?.outcome).toBe("cancelled");
		}
	});

	it("a rerun has its work id and is running under its title", async () => {
		const f = await fixture();
		f.harness.faux.setResponses(nothingFound());
		const first = await f.review(UNCOMMITTED);
		expect(first.record?.status).toBe("completed");
		const local = await connect(f, "a local client");
		const git = holdGit("add");
		const { workId } = (await local.intent("review_rerun", { runId: first.workId })).result as { workId: string };
		await git.held();
		expect(f.session.work.get(workId)).toMatchObject({ state: "running", title: "Review uncommitted changes" });
		await local.cancel(workId);
		expect((await f.ended(workId)).work?.outcome).toBe("cancelled");
	});

	it.each(CLIENTS)("%s reads the step of the capture", async (who) => {
		const f = await fixture();
		const client = await connect(f, who);
		const folders = watchTemporaryFolders();
		const shows = async (target: ReviewTarget, step: string): Promise<void> => {
			const workId = await client.start(target);
			await vi.waitFor(() => expect(progressOf(client.frames, workId)).toContain(step), { timeout: 10_000 });
			expect(f.session.work.get(workId)).toMatchObject({ state: "running" });
			await client.cancel(workId);
			expect((await f.ended(workId)).work?.outcome).toBe("cancelled");
			expect(folders()).toEqual([]);
		};
		holdGit("add", "fetch");
		await shows(UNCOMMITTED, CAPTURING);
		await boundPullRequest(f);
		await shows({ kind: "pr" }, "Fetching pull request history…");
	});

	it("a prompt sent right after the start on the same connection is admitted", async () => {
		const f = await fixture();
		f.harness.faux.setResponses([fauxAssistantMessage("Still here.")]);
		const phone = await connect(f, "a phone");
		const git = holdGit("add");
		const review = phone.start(UNCOMMITTED);
		const prompt = phone.intent("prompt", { message: "Are you there?" });
		const workId = await review;
		await prompt;
		await f.session.waitForIdle();
		expect(JSON.stringify(f.session.messages.at(-1))).toContain("Still here.");
		await git.held();
		expect(f.session.work.get(workId)).toMatchObject({ state: "running" });
		expect(progressOf(phone.frames, workId)).toContain(CAPTURING);
		await phone.cancel(workId);
		await f.ended(workId);
	});

	it.each(CLIENTS)("%s is told that its files are unavailable, and gets them from then on", async (who) => {
		const f = await fixture();
		const reviewing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		onTestFinished(() => release.resolve());
		f.register(async (ctx) => {
			reviewing.resolve();
			await release.promise;
			await submit(ctx);
		});
		const client = await connect(f, who);
		const git = holdGit("add");
		const workId = await client.start(UNCOMMITTED, on("engine"));
		await git.held();
		expect(await client.files(workId)).toEqual(UNAVAILABLE);
		git.release();
		await reviewing.promise;
		const files = {
			totalCount: 1,
			projectedCount: 1,
			omittedCount: 0,
			isComplete: true,
			additions: 1,
			deletions: 1,
			items: [{ path: "value.ts", status: "modified", additions: 1, deletions: 1 }],
		};
		expect(await client.files(workId)).toEqual(files);
		release.resolve();
		expect((await f.ended(workId)).work?.outcome).toBe("completed");
		expect(await client.files(workId)).toEqual(files);
	});
});

describe("stopped while its snapshot is captured, a review leaves nothing behind", () => {
	describe.each(PATHS)("on the %s path", (path) => {
		it.each(STARTERS.flatMap((who) => (["uncommitted", "pr"] as const).map((kind) => [who, kind] as const)))(
			"when %s cancels its review of target %s",
			async (who, kind) => {
				const f = await extensionFixture();
				const run = vi.fn(async () => {});
				f.register(run);
				if (kind === "pr") await boundPullRequest(f);
				const starter = who === "an extension" ? f.extension : await connect(f, who);
				const holds = { taken: 0, released: 0 };
				const hold = f.session.holdWorkDirectory.bind(f.session);
				vi.spyOn(f.session, "holdWorkDirectory").mockImplementation(() => {
					const release = hold();
					holds.taken++;
					return () => {
						holds.released++;
						release();
					};
				});
				const folders = watchTemporaryFolders();
				const capture = kind === "pr" ? holdCodeHost() : holdGit("add");

				const target: ReviewTarget = kind === "pr" ? { kind, number: "1271" } : { kind };
				const workId = await starter.start(target, on(path));
				await capture.held();
				// The capture of uncommitted changes has made its folder; a pull request's comes after the code host.
				expect(folders()).toHaveLength(kind === "pr" ? 0 : 1);
				// A pull request review runs where the conversation started and holds no worktree.
				const taken = kind === "pr" ? 0 : 1;
				expect(holds).toEqual({ taken, released: 0 });
				await starter.cancel(workId);
				const { work, record } = await f.ended(workId);
				expect(work).toMatchObject({ outcome: "cancelled" });
				expect(record).toBeUndefined();
				expect(folders()).toEqual([]);
				expect(holds).toEqual({ taken, released: taken });
				expect(run).not.toHaveBeenCalled();
				expect(f.harness.faux.state.callCount).toBe(0);
				if (who === "an extension") expect(await f.end(workId)).toEqual({ status: "cancelled" });
			},
		);
	});

	it("when the conversation closes", async () => {
		const f = await fixture();
		const folders = watchTemporaryFolders();
		const git = holdGit("add");
		const { workId } = await f.start(UNCOMMITTED);
		await git.held();
		expect(folders()).toHaveLength(1);
		await f.source.close({ reason: "quit" });
		expect(f.session.work.get(workId)?.outcome).toBe("interrupted");
		expect(folders()).toEqual([]);
	});

	it("when the extension that started it is disabled", async () => {
		const f = await extensionFixture();
		const folders = watchTemporaryFolders();
		const git = holdGit("add");
		const workId = await f.extension.start(UNCOMMITTED);
		await git.held();
		expect(folders()).toHaveLength(1);
		await f.client.intent("set_extension_enabled", { id: "starter", enabled: false, scope: "global" });
		await f.session.extensionRegistry.settled();
		expect((await f.ended(workId)).work?.outcome).toBe("cancelled");
		expect(folders()).toEqual([]);
	});
});

it("cancels a review whose engine's extension was disabled during the capture, never running the engine", async () => {
	const run = vi.fn(async () => {});
	const f = await fixture({
		extensions: [
			{
				manifest: { id: "engines", displayName: "Engines" },
				factory: (volt) => {
					volt.registerReviewEngine("look", {
						label: "Look",
						description: "Looks.",
						targets: ["uncommitted"],
						run,
					});
				},
			},
		],
	});
	const client = await createLoopbackClient(f.harness.host, f.source, { anchor: false });
	onTestFinished(() => client.stop());
	const git = holdGit("add");
	const { result } = await client.intent("review", { target: "uncommitted", engine: "ext:engines/look" });
	await git.held();
	await client.intent("set_extension_enabled", { id: "engines", enabled: false, scope: "global" });
	await f.session.extensionRegistry.settled();
	git.release();
	expect(await f.ended(result!.workId!)).toMatchObject({
		work: { outcome: "cancelled" },
		record: { status: "cancelled" },
	});
	expect(run).not.toHaveBeenCalled();
});

describe("a snapshot that cannot be captured ends the review failed, without a run record", () => {
	const UNKNOWN_COMMIT = "Commit ref was not found or does not resolve to a commit.";

	it.each(CLIENTS)("and %s reads why there is nothing to review", async (who) => {
		const f = await fixture();
		const client = await connect(f, who);
		const fails = async (target: ReviewTarget, error: string): Promise<void> => {
			const workId = await client.start(target);
			expect(await finished(client.frames, workId)).toMatchObject({ outcome: "failed", error });
			expect((await f.ended(workId)).record).toBeUndefined();
		};
		await fails({ kind: "commit", sha: "0000000" }, UNKNOWN_COMMIT);
		f.git("commit", "-am", "clean");
		await fails(UNCOMMITTED, "No uncommitted changes to review.");
	});

	it("and the extension that started it learns why from its end", async () => {
		const f = await extensionFixture();
		const unknown = await f.extension.start({ kind: "commit", sha: "0000000" });
		expect(await f.end(unknown)).toEqual({ status: "failed", error: UNKNOWN_COMMIT });
		f.git("commit", "-am", "clean");
		const nothing = await f.extension.start(UNCOMMITTED);
		expect(await f.end(nothing)).toEqual({ status: "failed", error: "No uncommitted changes to review." });
	});

	it.each(PATHS)("and a phone reads that the bound pull request moved on, on the %s path", async (path) => {
		const f = await fixture();
		f.register(async (ctx) => await submit(ctx));
		const { context, identity } = await boundPullRequest(f);
		for (const capture of [context, identity]) {
			const captured = await capture.getMockImplementation()!({} as never);
			if (!captured.ok) throw new Error(captured.error);
			const pullRequest = { ...captured.pullRequest, headRefOid: "f".repeat(40) };
			capture.mockResolvedValue({ ...captured, pullRequest } as never);
		}
		const phone = await connect(f, "a phone");
		const workId = await phone.start({ kind: "pr" }, on(path));
		expect(await finished(phone.frames, workId)).toMatchObject({ outcome: "failed", error: PR_CHECKOUT_CHANGED });
	});

	it("and a phone reads nothing of an unexpected error, which a local user reads", async () => {
		const f = await fixture();
		const phone = await connect(f, "a phone");
		const local = await connect(f, "a local client");
		// Outside the workspace, whose paths a phone's frames have redacted anyway.
		const missing = join(tmpdir(), "volt-1667-missing", "folder");
		useTemporaryFolder(missing);

		const remote = await phone.start(UNCOMMITTED);
		const error = "Could not capture the review snapshot.";
		expect(await finished(phone.frames, remote)).toMatchObject({ outcome: "failed", error });
		expect(JSON.stringify(phone.frames)).not.toContain("volt-1667-missing");

		const workId = await local.start(UNCOMMITTED);
		const told = (await finished(local.frames, workId)) as { outcome: string; error: string };
		expect(told.outcome).toBe("failed");
		expect(told.error).toContain("ENOENT");
		expect(told.error).toContain(missing);
	});
});

describe("a start that needs no capture to be refused", () => {
	it.each<[string, Partial<ConversationReviewOptions>, string, ((f: Fixture) => void)?]>([
		[
			"a phone's review of an untrusted project",
			{ remote: true },
			"Project trust is required before running a remote review.",
			(f) => f.session.settingsManager.setProjectTrusted(false),
		],
		[
			"controls over their bounds",
			{ controls: { focus: "x".repeat(4_001) } },
			"Review focus must be at most 4000 UTF-8 bytes.",
		],
		["an unknown previous run", { previousRunId: "review:nowhere" }, "Unknown review run: review:nowhere"],
		[
			"no model available",
			{},
			"No model available for review. Use /model to select one.",
			(f) => void vi.spyOn(f.session, "model", "get").mockReturnValue(undefined),
		],
	])("captures nothing and creates no work for %s", async (_name, options, message, given) => {
		const f = await fixture();
		given?.(f);
		const { capture } = watchSnapshots();
		await expect(f.start(UNCOMMITTED, options)).rejects.toThrow(new Error(message));
		expect(capture).not.toHaveBeenCalled();
		expect(f.reviews()).toEqual([]);
	});
});

describe("what a review is called", () => {
	const remoteBase = { kind: "remote", remote: "origin", remoteRef: "refs/heads/release/1" } as const;
	const localBase = { kind: "local", ref: "refs/heads/main" } as const;

	it.each<[string, ReviewTarget, Partial<ConversationReviewOptions>?]>([
		["uncommitted changes", UNCOMMITTED],
		["branch changes vs main", { kind: "branch", base: "main" }],
		["branch changes", { kind: "branch" }],
		["branch and uncommitted changes vs main", { kind: "branch_uncommitted", base: "main" }],
		["branch and uncommitted changes", { kind: "branch_uncommitted" }],
		["branch changes vs origin/release/1", { kind: "branch", branchBase: remoteBase }],
		["branch and uncommitted changes vs refs/heads/main", { kind: "branch_uncommitted", branchBase: localBase }],
		["PR #12", { kind: "pr", number: "12" }],
		["this branch's PR", { kind: "pr" }],
		["commit v1.2.3", { kind: "commit", sha: "v1.2.3" }],
		[
			"uncommitted changes (streamlined verification)",
			UNCOMMITTED,
			{ engine: undefined, engineParams: { streamlined: true } },
		],
		["commit HEAD with Look", { kind: "commit", sha: "HEAD" }, { engine: LOOK }],
	])("before its capture: Review %s", async (name, target, options) => {
		const f = await fixture();
		f.register(async () => {});
		const release = Promise.withResolvers<never>();
		const { workId } = await f.start(target, options, {
			prepare: () => release.promise,
			execute: executeReviewWorkflow,
		});
		expect(f.session.work.get(workId)).toMatchObject({ state: "running", title: `Review ${name}` });
		release.reject(new Error("Nothing was captured"));
		expect((await f.ended(workId)).work).toMatchObject({ outcome: "failed", error: "Nothing was captured" });
	});

	it.each(PATHS)("after its capture: the exact target, on the %s path", async (path) => {
		const f = await fixture();
		f.register(async (ctx) => await submit(ctx));
		f.harness.faux.setResponses(nothingFound());
		const shown: Array<string | undefined> = [];
		const { work, record } = await f.review({ kind: "commit", sha: "HEAD" }, on(path), {
			prepare: prepareReviewWorkflow,
			execute: async (options) => {
				const { progress } = options.work!;
				options.work!.progress = (value, detail) => {
					shown.push(value.text);
					progress(value, detail);
				};
				return await executeReviewWorkflow(options);
			},
		});
		const commit = `commit ${f.git("rev-parse", "HEAD")}`;
		const ending = path === "engine" ? " with Look" : "";
		expect(work).toMatchObject({
			title: `Review commit HEAD${ending}`,
			outcome: "completed",
			result: { data: { target: `${commit}${ending}` } },
		});
		expect(shown[0]).toBe(`Reviewing ${commit}${ending}`);
		expect(record?.target.description).toBe(commit);
	});
});
