/**
 * The Review screen's backend (`components/review-screen-backend.ts`): the conversation's reviews from its work and
 * its durable runs, and what the host backend asks the protocol client, the work source and the settings for.
 */

import { INTENT_SCHEMAS, type IntentDescriptor, type RpcReviewEngine } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ProtocolClient } from "../src/client/protocol-client.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import {
	HostReviewBackend,
	mergeReviews,
	omittedReviewToolsWarning,
} from "../src/modes/interactive/components/review-screen-backend.ts";
import type {
	WorkItemView,
	WorkOpenResult,
	WorkOutputTail,
	WorkSource,
} from "../src/modes/interactive/components/work-inspector.ts";
import { NOW, reviewFiles, reviewItem, reviewResult, reviewRun, reviewView } from "./review-screen-fixtures.ts";

type Answer = unknown | ((params: unknown) => unknown);

/** A protocol client that answers each query and intent from a table, and keeps what it was asked. */
class FakeClient {
	readonly asked: Array<{ query: string; params: unknown }> = [];
	readonly sent: Array<{ intent: string; input: unknown }> = [];
	readonly queries: Record<string, Answer> = {};
	readonly intents: Record<string, Answer> = {};

	readonly query = async (name: string, params?: unknown): Promise<unknown> => {
		this.asked.push({ query: name, params });
		return this.answer(this.queries, name, params);
	};

	readonly intent = async (name: string, input?: unknown): Promise<unknown> => {
		this.sent.push({ intent: name, input });
		return this.answer(this.intents, name, input);
	};

	get client(): ProtocolClient {
		return this as unknown as ProtocolClient;
	}

	asks(name: string): unknown[] {
		return this.asked.filter((entry) => entry.query === name).map((entry) => entry.params);
	}

	private answer(table: Record<string, Answer>, name: string, params: unknown): unknown {
		if (!Object.hasOwn(table, name)) throw new Error(`The host does not answer ${name}`);
		const answer = table[name];
		const value = typeof answer === "function" ? (answer as (params: unknown) => unknown)(params) : answer;
		if (value instanceof Error) throw value;
		return value;
	}
}

class FakeWork implements WorkSource {
	views: WorkItemView[] = [];
	readonly tails = new Map<string, WorkOutputTail>();
	readonly tailOptions: Array<{ retryFailed?: boolean } | undefined> = [];
	readonly cancel = vi.fn(async (_workId: string) => {});
	readonly resume = vi.fn(async (_workId: string) => {});
	readonly open = vi.fn(async (_workId: string): Promise<WorkOpenResult> => ({ kind: "moved" }));
	readonly listeners = new Set<() => void>();

	items(): readonly WorkItemView[] {
		return this.views;
	}

	subscribe(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	newestOutputTail(workId: string, options?: { retryFailed?: boolean }): WorkOutputTail | undefined {
		this.tailOptions.push(options);
		return this.tails.get(workId);
	}
}

/** The `review` intent as the host's catalog declares it. */
function reviewIntent(input: object = INTENT_SCHEMAS.review.input): IntentDescriptor {
	return { name: "review", input: JSON.parse(JSON.stringify(input)) } as unknown as IntentDescriptor;
}

function engine(name: string): RpcReviewEngine {
	return {
		id: `ext:swarm-review/${name}`,
		name,
		extension: "swarm-review",
		label: name,
		description: `The ${name} engine.`,
		targets: ["uncommitted", "branch"],
		remoteSafe: false,
	};
}

function backend(options: { settings?: SettingsManager; intents?: IntentDescriptor[] } = {}) {
	const host = new FakeClient();
	const work = new FakeWork();
	const state = {
		client: host,
		settings: options.settings ?? SettingsManager.inMemory(),
		intents: options.intents ?? [reviewIntent()],
		reloads: 0,
		reload: async (): Promise<boolean> => true,
	};
	const subject = new HostReviewBackend({
		client: () => state.client.client,
		intents: () => state.intents,
		reloadIntents: () => {
			state.reloads++;
			return state.reload();
		},
		work,
		settings: () => state.settings,
	});
	return { subject, host, work, state };
}

afterEach(() => {
	vi.useRealTimers();
});

describe("the conversation's reviews", () => {
	const at = (minutesAgo: number): number => NOW - minutesAgo * 60_000;

	test("are its review work and its durable runs, newest first", () => {
		const reviews = mergeReviews(
			[
				reviewView(reviewItem("w-old", { outcome: "completed" }), { startedAt: at(30) }),
				reviewView(reviewItem("w-new"), { startedAt: at(1) }),
			],
			[
				reviewRun("r-middle", { startedAt: at(10), endedAt: at(8) }),
				reviewRun("r-oldest", { startedAt: at(90), endedAt: at(80) }),
			],
		);
		expect(reviews.map((entry) => entry.id)).toEqual(["w-new", "r-middle", "w-old", "r-oldest"]);
		expect(reviews.map((entry) => [entry.work !== undefined, entry.run !== undefined])).toEqual([
			[true, false],
			[false, true],
			[true, false],
			[false, true],
		]);
		expect(reviews.map((entry) => entry.startedAt)).toEqual([at(1), at(10), at(30), at(90)]);
	});

	test("are one entry for a review's work and the run it ended with", () => {
		const view = reviewView(reviewItem("run-1", { outcome: "completed" }), { startedAt: at(10), finishedAt: at(5) });
		const run = reviewRun("run-1", { startedAt: at(10), endedAt: at(5) });
		const reviews = mergeReviews([view], [run, reviewRun("run-0", { startedAt: at(60), endedAt: at(50) })]);
		expect(reviews).toHaveLength(2);
		expect(reviews[0]).toEqual({ id: "run-1", work: view, run, startedAt: at(10) });
	});

	test("take a run's start for work the log gave no time", () => {
		const view = reviewView(reviewItem("run-1", { outcome: "completed" }));
		expect(mergeReviews([view], [reviewRun("run-1", { startedAt: at(10) })])[0]?.startedAt).toBe(at(10));
	});

	test("put a review that has only just started, and so has no time, first", () => {
		const reviews = mergeReviews(
			[
				reviewView(reviewItem("timed"), { startedAt: at(0) }),
				reviewView(reviewItem("untimed-1", { startedOrdinal: 7 })),
				reviewView(reviewItem("untimed-2", { startedOrdinal: 9 })),
			],
			[],
		);
		// Among those, the one the log started later.
		expect(reviews.map((entry) => entry.id)).toEqual(["untimed-2", "untimed-1", "timed"]);
		expect(reviews[0]).not.toHaveProperty("startedAt");
	});

	test("leave out work that is not a review", () => {
		const job = reviewView(reviewItem("job-1", { kind: "job", title: "npm run check" }), { startedAt: at(1) });
		expect(mergeReviews([job, reviewView(reviewItem("run-1"), { startedAt: at(2) })], [])).toHaveLength(1);
		expect(mergeReviews([], [])).toEqual([]);
	});

	test("names the configured tools a review started without", () => {
		expect(omittedReviewToolsWarning([])).toBeUndefined();
		expect(omittedReviewToolsWarning(["bash", "edit\x1b[31m"])).toBe(
			"Not available to reviews, left out: bash, edit",
		);
	});
});

describe("the review command's grammar", () => {
	test("is read from the review intent the conversation declares", async () => {
		const { subject, state } = backend();
		const command = await subject.loadCommand();
		expect(command.name).toBe("review");
		expect(command.keyword?.field).toBe("target");
		expect(command.keyword?.positional.get("branch")).toBe("base");
		expect(command.fields.map((field) => field.name)).toEqual(expect.arrayContaining(["effort", "engine"]));
		// `/review tools` is the client's own word.
		expect(subject.readCommand()?.localKeywords.map((keyword) => keyword.word)).toEqual(["tools"]);
		expect(state.reloads).toBe(0);
	});

	test("loads the intents again when the client has none yet, as just after it moved", async () => {
		const { subject, state } = backend({ intents: [] });
		expect(subject.readCommand()).toBeUndefined();
		state.reload = async () => {
			state.intents = [reviewIntent()];
			return true;
		};
		expect((await subject.loadCommand()).name).toBe("review");
		expect(state.reloads).toBe(1);
	});

	test("rejects with what to show when the host declares no review, or the reload fails", async () => {
		const { subject, state } = backend({ intents: [] });
		const message = "This host does not describe how /review reads its arguments, so /review cannot run here.";
		await expect(subject.loadCommand()).rejects.toThrow(message);
		state.reload = async () => false;
		await expect(subject.loadCommand()).rejects.toThrow(message);
		state.reload = async () => {
			throw new Error("disconnected");
		};
		await expect(subject.loadCommand()).rejects.toThrow(message);
		expect(state.reloads).toBe(3);
	});

	test("rejects with the fault when the host's declaration does not fit its schema", async () => {
		const input = JSON.parse(JSON.stringify(INTENT_SCHEMAS.review.input)) as {
			"x-volt-command": { keyword: { field: string } };
		};
		input["x-volt-command"].keyword.field = "nope";
		const { subject } = backend({ intents: [reviewIntent(input)] });
		await expect(subject.loadCommand()).rejects.toThrow(/^This host describes \/review wrongly: .*not a property/);
	});
});

describe("what the host offers a review", () => {
	test("reads the engines once for a few seconds, and again when asked afresh or on another client", async () => {
		vi.useFakeTimers({ now: NOW });
		const { subject, host, state } = backend();
		host.queries["review.engines"] = { engines: [engine("swarm")] };
		expect(await subject.engines()).toEqual([engine("swarm")]);
		expect(await subject.engines()).toEqual([engine("swarm")]);
		expect(host.asks("review.engines")).toHaveLength(1);

		host.queries["review.engines"] = { engines: [engine("swarm"), engine("deep")] };
		expect(await subject.engines(true)).toHaveLength(2);
		expect(host.asks("review.engines")).toHaveLength(2);

		vi.setSystemTime(NOW + 5_000);
		await subject.engines();
		expect(host.asks("review.engines")).toHaveLength(3);

		const moved = new FakeClient();
		moved.queries["review.engines"] = { engines: [] };
		state.client = moved;
		expect(await subject.engines()).toEqual([]);
		expect(moved.asks("review.engines")).toHaveLength(1);
	});

	test("has no engines, choices or models when the host cannot say", async () => {
		const { subject } = backend();
		expect(await subject.engines()).toEqual([]);
		expect(await subject.completions("base")).toEqual([]);
		expect(await subject.models()).toEqual([]);
	});

	test("asks for a field's choices by the typed prefix", async () => {
		const { subject, host } = backend();
		host.queries.intent_completions = { completions: [{ value: "main" }, { value: "master" }] };
		host.queries.models = { models: [{ id: "claude" }] };
		expect(await subject.completions("base", "ma")).toEqual([{ value: "main" }, { value: "master" }]);
		await subject.completions("ref");
		expect(host.asks("intent_completions")).toEqual([
			{ intent: "review", field: "base", prefix: "ma" },
			{ intent: "review", field: "ref", prefix: "" },
		]);
		expect(await subject.models()).toEqual([{ id: "claude" }]);
	});
});

describe("the review settings", () => {
	test("are the host's models and the TUI's engine, tools and setup", async () => {
		const settings = SettingsManager.inMemory({
			reviewEngine: "swarm",
			reviewTools: ["lsp", "web_search"],
			reviewSetup: { command: "npm ci --ignore-scripts", timeoutMs: 60_000 },
		});
		const { subject, host } = backend({ settings });
		host.queries.settings = { reviewModel: "anthropic/claude-opus", reviewVerifierModel: null };
		expect(await subject.settings()).toEqual({
			models: { review: "anthropic/claude-opus", verifier: null },
			engine: "swarm",
			tools: ["lsp", "web_search"],
			setup: "npm ci --ignore-scripts",
		});
	});

	test("say a review falls back where the host names no model, and leave the models out when it cannot say", async () => {
		const { subject, host } = backend();
		host.queries.settings = {};
		expect(await subject.settings()).toEqual({ models: { review: null, verifier: null }, tools: [] });
		delete host.queries.settings;
		expect(await subject.settings()).toEqual({ tools: [] });
	});

	test("remember a review's options for its engine, in the settings the TUI has now", () => {
		const first = SettingsManager.inMemory();
		const { subject, state } = backend({ settings: first });
		expect(subject.lastOptions("standard")).toEqual({});
		subject.rememberOptions("standard", { effort: "high", includeOptional: true });
		subject.rememberOptions("ext:swarm-review/swarm", { workers: 12 });
		expect(subject.lastOptions("standard")).toEqual({ effort: "high", includeOptional: true });
		expect(subject.lastOptions("ext:swarm-review/swarm")).toEqual({ workers: 12 });
		expect(first.getReviewLastOptions("standard")).toEqual({ effort: "high", includeOptional: true });

		// The TUI shows a conversation elsewhere: its settings are another manager.
		state.settings = SettingsManager.inMemory({ reviewTools: ["lsp"] });
		expect(subject.lastOptions("standard")).toEqual({});
	});
});

describe("a conversation's review work and runs", () => {
	test("lists the review work of the work source, and hears of its changes", () => {
		const { subject, work } = backend();
		const review = reviewView(reviewItem("run-1"));
		work.views = [reviewView(reviewItem("job-1", { kind: "job" })), review];
		expect(subject.work()).toEqual([review]);

		const listener = vi.fn();
		const unsubscribe = subject.subscribe(listener);
		for (const notify of work.listeners) notify();
		expect(listener).toHaveBeenCalledTimes(1);
		unsubscribe();
		expect(work.listeners.size).toBe(0);
	});

	test("reads a review's output and cancels it through the work source", async () => {
		const { subject, work } = backend();
		const tail = { text: "pass 1", truncated: false, partial: false, final: false };
		work.tails.set("run-1", tail);
		expect(subject.outputTail("run-1")).toBe(tail);
		expect(subject.outputTail("run-2", { retryFailed: true })).toBeUndefined();
		expect(work.tailOptions).toEqual([undefined, { retryFailed: true }]);
		await subject.cancel("run-1");
		expect(work.cancel).toHaveBeenCalledExactlyOnceWith("run-1");
	});

	test("reads the newest runs, one run's result, and the files a review captured", async () => {
		const { subject, host } = backend();
		const result = reviewResult("run-1");
		host.queries["review.runs"] = { runs: [reviewRun("run-1")] };
		host.queries["review.result"] = result;
		host.queries["review.files"] = { files: reviewFiles() };
		expect(await subject.runs()).toEqual([reviewRun("run-1")]);
		expect(await subject.result("run-1")).toBe(result);
		expect(await subject.files("run-1")).toEqual(reviewFiles());
		expect(host.asked).toEqual([
			{ query: "review.runs", params: { limit: 50 } },
			{ query: "review.result", params: { runId: "run-1" } },
			{ query: "review.files", params: { runId: "run-1" } },
		]);
	});

	test("has no files for a review that captured none yet, and passes a failed read of the runs on", async () => {
		const { subject, host } = backend();
		host.queries["review.files"] = () => new Error("The review has no snapshot yet");
		expect(await subject.files("run-1")).toBeUndefined();
		await expect(subject.runs()).rejects.toThrow("The host does not answer review.runs");
		await expect(subject.result("run-1")).rejects.toThrow("The host does not answer review.result");
	});
});

describe("starting a review", () => {
	const tool = (name: string, reviewable: boolean) => ({ name, reviewable });

	test("sends the review's own fields and the engine's options, without asking for tools none are configured", async () => {
		const { subject, host } = backend();
		host.intents.review = { result: { workId: "run-1" } };
		const started = await subject.start({
			input: { target: "branch", base: "main", engine: "ext:swarm-review/swarm" },
			engineParams: { workers: 12 },
		});
		expect(started).toEqual({ workId: "run-1", omittedTools: [] });
		expect(host.sent).toEqual([
			{
				intent: "review",
				input: { target: "branch", base: "main", engine: "ext:swarm-review/swarm", engineParams: { workers: 12 } },
			},
		]);
		expect(host.asks("tools")).toEqual([]);
	});

	test("sends the configured tools the host lets a review use, and names the others", async () => {
		const settings = SettingsManager.inMemory({ reviewTools: ["lsp", "bash", "web_search", "gone"] });
		const { subject, host } = backend({ settings });
		host.queries.tools = {
			tools: [tool("web_search", true), tool("bash", false), tool("lsp", true), tool("mcp", true)],
		};
		host.intents.review = { result: { workId: "run-1" } };
		expect(await subject.start({ input: { target: "uncommitted" } })).toEqual({
			workId: "run-1",
			omittedTools: ["bash", "gone"],
		});
		// In the order they are configured in, and no engine options when the start has none.
		expect(host.sent[0]?.input).toEqual({ target: "uncommitted", tools: ["lsp", "web_search"] });
	});

	test("sends the checkout's setup only with tools to run in it", async () => {
		const setup = { command: "npm ci --ignore-scripts", timeoutMs: 60_000 };
		const withTools = backend({ settings: SettingsManager.inMemory({ reviewTools: ["lsp"], reviewSetup: setup }) });
		withTools.host.queries.tools = { tools: [tool("lsp", true)] };
		withTools.host.intents.review = { result: { workId: "run-1" } };
		await withTools.subject.start({ input: { target: "uncommitted" } });
		expect(withTools.host.sent[0]?.input).toEqual({ target: "uncommitted", tools: ["lsp"], setup });

		const unusable = backend({ settings: SettingsManager.inMemory({ reviewTools: ["bash"], reviewSetup: setup }) });
		unusable.host.queries.tools = { tools: [tool("bash", false)] };
		unusable.host.intents.review = { result: { workId: "run-2" } };
		expect(await unusable.subject.start({ input: { target: "uncommitted" } })).toEqual({
			workId: "run-2",
			omittedTools: ["bash"],
		});
		expect(unusable.host.sent[0]?.input).toEqual({ target: "uncommitted" });

		const none = backend({ settings: SettingsManager.inMemory({ reviewSetup: setup }) });
		none.host.intents.review = { result: { workId: "run-3" } };
		await none.subject.start({ input: { target: "uncommitted" } });
		expect(none.host.sent[0]?.input).toEqual({ target: "uncommitted" });
	});

	test("rejects with the host's refusal, and when the host started nothing", async () => {
		const { subject, host } = backend();
		host.intents.review = () => new Error("Three reviews are already running");
		await expect(subject.start({ input: { target: "uncommitted" } })).rejects.toThrow(
			"Three reviews are already running",
		);
		host.intents.review = {};
		await expect(subject.start({ input: { target: "uncommitted" } })).rejects.toThrow("The review did not start");
	});

	test("does not start a review when the host cannot say which tools it may use", async () => {
		const { subject, host } = backend({ settings: SettingsManager.inMemory({ reviewTools: ["lsp"] }) });
		host.intents.review = { result: { workId: "run-1" } };
		await expect(subject.start({ input: { target: "uncommitted" } })).rejects.toThrow(
			"The host does not answer tools",
		);
		expect(host.sent).toEqual([]);
	});
});

describe("a finished review", () => {
	test("is reviewed again in the mode asked for, which gives the new review's work", async () => {
		const { subject, host } = backend();
		host.intents.review_rerun = { result: { workId: "run-2" } };
		expect(await subject.rerun("run-1", "incremental")).toBe("run-2");
		// The host asked to confirm and the user declined: nothing started.
		host.intents.review_rerun = {};
		expect(await subject.rerun("run-1", "full")).toBeUndefined();
		expect(host.sent).toEqual([
			{ intent: "review_rerun", input: { runId: "run-1", mode: "incremental" } },
			{ intent: "review_rerun", input: { runId: "run-1", mode: "full" } },
		]);
	});

	test("records what the user decided about a finding", async () => {
		const { subject, host } = backend();
		host.intents.review_record_finding_outcome = {};
		await subject.recordOutcome("run-1", "F1", { status: "dismissed", reason: "false_positive" });
		await subject.recordOutcome("run-1", "F1", { status: "accepted" });
		expect(host.sent.map((entry) => entry.input)).toEqual([
			{ runId: "run-1", findingId: "F1", status: "dismissed", reason: "false_positive" },
			{ runId: "run-1", findingId: "F1", status: "accepted" },
		]);
		host.intents.review_record_finding_outcome = () => new Error("Unknown finding");
		await expect(subject.recordOutcome("run-1", "F9", { status: "accepted" })).rejects.toThrow("Unknown finding");
	});
});
