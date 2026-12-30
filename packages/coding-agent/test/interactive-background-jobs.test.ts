import type { AgentToolResult, WorkRecord } from "@hansjm10/volt-agent-core";
import type { AssistantMessage, JsonObject } from "@hansjm10/volt-ai";
import {
	type ClientState,
	type ClientWorkItem,
	emptyClientState,
	emptyLiveFold,
	foldLiveFrame,
	foldLiveItems,
	type HostRequest,
	type HostResponse,
	type LiveFoldState,
	type PlanningState,
	PRESENTATION_MAX_SERIALIZED_BYTES,
	WORK_NOTICE_CUSTOM_TYPE,
} from "@hansjm10/volt-protocol";
import type { Component, OverlayHandle, TUI, TuiMode } from "@hansjm10/volt-tui";
import { type Container, Text } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { InProcessConnector } from "../src/client/in-process-connector.ts";
import type { ProtocolClient } from "../src/client/protocol-client.ts";
import { liveKey } from "../src/core/host/live-state.ts";
import type { HostClient } from "../src/core/host/targets.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import { type IntentContext, intentRegistry, LOCAL_INTENT_PROFILE } from "../src/core/protocol/intents/index.ts";
import { queryRegistry } from "../src/core/protocol/queries/index.ts";
import { BUILTIN_SLASH_COMMANDS } from "../src/core/slash-commands.ts";
import { stopThemeWatcher } from "../src/core/theme/runtime.ts";
import { withBackgroundJobs } from "../src/core/tools/background.ts";
import { createBashToolDefinition } from "../src/core/tools/bash.ts";
import {
	createJobsTool,
	createJobsToolDefinition,
	JOB_LIST_MAX,
	type JobSource,
	jobResult,
} from "../src/core/tools/jobs.ts";
import { presentToolCall } from "../src/core/ui/presentation.ts";
import type { TranscriptRows } from "../src/modes/interactive/client/transcript-rows.ts";
import type { TranscriptView } from "../src/modes/interactive/client/transcript-view.ts";
import { TuiStore, type TuiStoreChange } from "../src/modes/interactive/client/tui-store.ts";
import type { ConversationWork } from "../src/modes/interactive/client/work-view.ts";
import type { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { PresentedMessageComponent } from "../src/modes/interactive/components/presented-message.ts";
import type { StreamingRenderCoalescer } from "../src/modes/interactive/components/streaming-render-coalescer.ts";
import { ToolCallRow } from "../src/modes/interactive/components/tool-call-row.ts";
import { WorkInspector } from "../src/modes/interactive/components/work-inspector.ts";
import type { WorkStatus } from "../src/modes/interactive/components/work-status.ts";
import { createInteractiveTui, InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness, type Harness } from "./suite/harness.ts";
import { createFakeConversation, createFakeHost } from "./utilities/fake-conversation-host.ts";
import { createTestJobRuntime, type TestJobRuntime } from "./utilities/job-runtime.ts";
import { storeTranscript } from "./utilities/store-transcript.ts";

type View = { regularComponents: readonly Component[]; fullscreenRoot: Component };
type InteractiveTestAccess = {
	renderer: ReturnType<typeof createInteractiveTui>;
	ui: TUI;
	editor: CustomEditor;
	defaultEditor: CustomEditor;
	conversationView: View;
	chatContainer: Container;
	editorContainer: Container;
	work: ConversationWork;
	workStatus: WorkStatus;
	workInspector?: WorkInspector;
	workOverlay?: OverlayHandle;
	store: TuiStore;
	transcript: TranscriptView;
	workRowsCoalescer: StreamingRenderCoalescer<void>;
	followWork(): void;
	isInitialized: boolean;
	setupKeyHandlers(): void;
	setupEditorSubmitHandler(): void;
	showExtensionConfirm(title: string, message: string): Promise<boolean>;
	showLiveRequest(request: HostRequest, signal: AbortSignal): Promise<HostResponse | undefined>;
	activateView(view: View, focus: Component, forceRender?: boolean): void;
	handleFollowUp(): Promise<void>;
	leaveConversation(): void;
	showConversation(options: { afresh: boolean }): void;
	reloadRuntimeResources(): Promise<boolean>;
	clientConnected: PromiseWithResolvers<void>;
};

/** The tool call that launched the fixture's job. */
const LAUNCH_CALL = "live-background-launch";

const fixtures: Array<{ mode: InteractiveMode; harnesses: Harness[]; runtime: TestJobRuntime; finish: () => void }> =
	[];

afterEach(async () => {
	for (const fixture of fixtures.splice(0)) {
		fixture.mode.stop("resume-hint");
		fixture.finish();
		await fixture.runtime.close();
		for (const harness of fixture.harnesses) await harness.cleanup();
	}
	stopThemeWatcher();
	vi.restoreAllMocks();
});

/** A work record as a client folds it: metadata only, without input, output text, or result data. */
function clientWorkItem(record: WorkRecord): ClientWorkItem {
	const { summary, child, output } = record.result ?? {};
	const result = {
		...(summary === undefined ? {} : { summary }),
		...(child === undefined ? {} : { child }),
		...(output === undefined ? {} : { output: { truncated: output.truncated } }),
	};
	return {
		workId: record.workId,
		kind: record.kind,
		title: record.title,
		...(record.parentWorkId === undefined ? {} : { parentWorkId: record.parentWorkId }),
		cancellable: record.cancellable,
		delivery: record.delivery,
		resume: record.resume,
		...(record.toolCallId === undefined ? {} : { toolCallId: record.toolCallId }),
		state: record.state,
		...(record.outcome === undefined ? {} : { outcome: record.outcome }),
		...(record.progress === undefined ? {} : { progress: record.progress }),
		...(record.detail === undefined ? {} : { detail: record.detail }),
		...(Object.keys(result).length === 0 ? {} : { result }),
		...(record.error === undefined ? {} : { error: record.error }),
		startedOrdinal: record.startedOrdinal,
		updatedOrdinal: record.updatedOrdinal,
		...(record.finishedOrdinal === undefined ? {} : { finishedOrdinal: record.finishedOrdinal }),
	};
}

const READY_PLAN: PlanningState = {
	mode: "build",
	plan: {
		id: "plan-jobs",
		revision: 1,
		phase: "ready",
		title: "Keep the plan visible",
		summary: "Inspect background work without losing the plan pane.",
		steps: [{ id: "step-1", text: "Observe the job dock", status: "pending" }],
	},
};

/**
 * InteractiveMode over a session whose work is a job runtime of the fixture's.
 * The TUI's store holds what its client would: the session's log projected,
 * the runtime's work as the client fold holds it, and the runtime's live work
 * values, plus any running calls a test starts; its client reads and acts on
 * the runtime's work through the work queries and intents.
 */
async function createFixture(
	tuiMode: TuiMode,
	columns = 80,
	withPlan = false,
	outcome: "completed" | "failed" = "completed",
) {
	const harness = await createHarness({ settings: { lsp: { enabled: false }, theme: "dark", quietStartup: true } });
	const runtime = await createTestJobRuntime();
	const jobs = runtime.jobs;
	const source: JobSource = {
		list: () => jobs.list(),
		listWaits: () => jobs.listWaits(),
		get: (id) => jobs.get(id),
		cancel: (id) => jobs.cancel(id),
		subscribe: (listener) => jobs.subscribe(listener),
	};
	vi.spyOn(harness.session, "jobs", "get").mockReturnValue(source);
	// The conversation's work is the fixture's: the TUI's work inspector, footer line, and tool rows read it.
	vi.spyOn(harness.session, "work", "get").mockReturnValue(runtime.work);
	const getToolDefinition = harness.session.getToolDefinition.bind(harness.session);
	const bash = withBackgroundJobs(createBashToolDefinition(harness.tempDir), {
		start: (job) => jobs.start(job),
	});
	const jobsTool = createJobsToolDefinition({ jobs });
	vi.spyOn(harness.session, "getToolDefinition").mockImplementation((name) =>
		name === "bash" ? bash : name === "jobs" ? jobsTool : getToolDefinition(name),
	);
	// The client fold: the runtime's work, and the plan, as the store holds them.
	const foldState = (): ClientState => ({
		...emptyClientState(),
		planning: withPlan ? READY_PLAN : null,
		work: new Map(runtime.work.list().map((record) => [record.workId, clientWorkItem(record)])),
	});
	let state = foldState();
	vi.spyOn(TuiStore.prototype, "state", "get").mockImplementation(() => state);
	const host = createFakeHost({ extensionMode: "rpc" });
	// The conversation runs where its session does: `conversation_info` tells the TUI its cwd.
	const { conversation } = createFakeConversation(harness.session, { cwd: harness.session.sessionManager.getCwd() });
	const connector = InProcessConnector.start({ host: host.host, conversation });
	// Nothing here connects the TUI's client: the fixture's client runs its intents (cancel_work) as a client of its own.
	const tuiClient: HostClient = { id: "tui", move: { kind: "in_place", onMoved: () => {} } };
	// The TUI's client runs the work queries and intents on the conversation, as its host does.
	const context = (): IntentContext => ({
		target: { session: harness.session, conversation, host: host.host, client: tuiClient },
		services: {},
		profile: LOCAL_INTENT_PROFILE,
	});
	const client = {
		query: (name: "work_output", params: { workId: string; offset?: number }) =>
			queryRegistry.run(context(), name, params),
		intent: async (name: string, input: Record<string, unknown>) => {
			await intentRegistry.invokeFrame(context(), name, input);
			return { type: "accepted", intentId: name, ordinals: [] };
		},
	};
	vi.spyOn(TuiStore.prototype, "client", "get").mockReturnValue(client as unknown as ProtocolClient);
	const mode = new InteractiveMode(connector, {
		tuiMode,
		settingsScope: {
			cwd: harness.session.sessionManager.getCwd(),
			projectTrusted: harness.settingsManager.isProjectTrusted(),
		},
	});
	const access = mode as unknown as InteractiveTestAccess;
	// The commands that wait for the TUI's client to connect go out through the fixture's client at once.
	access.clientConnected.resolve();
	let shownSession = harness.session;
	let moved = false;
	let live: LiveFoldState = emptyLiveFold();
	vi.spyOn(access.store, "transcript").mockImplementation(() => storeTranscript(shownSession));
	vi.spyOn(access.store, "live", "get").mockImplementation(() => live);
	vi.spyOn(access.store, "value").mockImplementation((key) => live.values.get(key));
	const terminal = new VirtualTerminal(columns, 24);
	access.renderer = createInteractiveTui({
		tuiMode,
		showHardwareCursor: false,
		logDirectory: harness.tempDir,
		terminal,
	});
	access.setupKeyHandlers();
	access.setupEditorSubmitHandler();
	access.activateView(access.conversationView, access.editor, false);
	access.followWork();
	// What the store hears: the work entries and the runtime's live frames, as its client receives them.
	const emit = (change: TuiStoreChange): void =>
		(access.store as unknown as { emit(change: TuiStoreChange): void }).emit(change);
	const committed = (): void => {
		if (moved) return;
		state = foldState();
		emit({ type: "entries", entries: [] });
	};
	// A work entry committed (the jobs hear every commit), or an executor attached or detached.
	runtime.jobs.subscribe(committed);
	runtime.work.subscribe(committed);
	runtime.live.attach("tui", {
		acceptsHostRequest: () => true,
		apply: (update) => {
			if (moved) return;
			// The entries a work's executor wrote reach the client before its live value changes.
			state = foldState();
			live = foldLiveFrame(live, update);
			emit({ type: "live", reset: update.reset, items: update.items });
		},
	});
	access.isInitialized = true;
	access.ui.start();

	let finish!: () => void;
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let update!: (partial: AgentToolResult<unknown>) => void;
	const job = await jobs.start({
		tool: "bash",
		toolCallId: LAUNCH_CALL,
		label: "Run focused integration checks",
		run: async (_signal, onUpdate) => {
			update = onUpdate;
			onUpdate({ content: [{ type: "text", text: "first live output" }] });
			await pending;
			return { content: [{ type: "text", text: "final output" }], isError: outcome === "failed" };
		},
	});
	const fixture = { mode, harnesses: [harness], runtime, finish };
	fixtures.push(fixture);
	await vi.waitFor(() => expect(jobs.get(job.id).output).toBe("first live output"));
	access.workRowsCoalescer.flush();
	await terminal.waitForRender();
	return {
		...fixture,
		harness,
		access,
		connector,
		terminal,
		jobs,
		job,
		update,
		/** Show `session` as the conversation the client moved to. */
		showSession(session: Harness["session"]) {
			shownSession = session;
			// The client left the runtime's conversation: its frames no longer reach the store, which holds the target's.
			moved = true;
			state = emptyClientState();
			live = emptyLiveFold();
		},
		/** A call the live lane says runs, as its tool presents it. */
		run(toolCallId: string, toolName: string, args: Record<string, unknown>) {
			const presentation = presentToolCall(
				harness.session.presenters.tool(toolName),
				toolName,
				{ args, argsComplete: true, state: "running", cwd: harness.tempDir },
				PRESENTATION_MAX_SERIALIZED_BYTES,
			);
			live = foldLiveItems(live, [{ type: "tool", op: "start", toolCallId, toolName, args, presentation }]);
			access.transcript.sync();
		},
		/** The live lane drops a call once its result entry committed. */
		commit(toolCallId: string) {
			const tools = new Map(live.tools);
			tools.delete(toolCallId);
			live = { ...live, tools };
			access.transcript.sync();
		},
	};
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

/** The assistant message of the session's model calling one tool. */
function toolCallMessage(harness: Harness, toolCallId: string, name: string, args: JsonObject) {
	const model = harness.getModel();
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: toolCallId, name, arguments: args }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	} satisfies AssistantMessage;
}

/** The launch call and its result commit: the transcript draws the launch row, which shows the job it started. */
async function acknowledgeLaunch(fixture: Fixture): Promise<ToolCallRow> {
	const { harness, access, job } = fixture;
	const result = jobResult(job);
	await harness.session.sessionWriter.appendMessage(
		toolCallMessage(harness, LAUNCH_CALL, "bash", { command: job.label, background: true }),
	);
	await harness.session.sessionWriter.appendMessage({
		...result,
		role: "toolResult",
		toolCallId: LAUNCH_CALL,
		toolName: "bash",
		isError: false,
		timestamp: Date.now(),
	});
	access.transcript.sync();
	access.workRowsCoalescer.flush();
	const card = access.chatContainer.children.find((child) => child instanceof ToolCallRow);
	if (!card) throw new Error("Expected the live background launch card");
	return card;
}

function toolRows(access: InteractiveTestAccess): ToolCallRow[] {
	return access.chatContainer.children.filter((child): child is ToolCallRow => child instanceof ToolCallRow);
}

/**
 * The launch card in regular mode, showing its job's live output, above two rows: the last row never goes to
 * scrollback, so the one before it shows whether the card holds back what follows.
 */
async function launchAboveRows(outcome: "completed" | "failed" = "completed") {
	const fixture = await createFixture("regular", 80, false, outcome);
	const { access, terminal } = fixture;
	let scrollback: string[] = [];
	const rows = access.chatContainer as unknown as TranscriptRows;
	const takeCommitted = rows.takeCommitted.bind(rows);
	vi.spyOn(rows, "takeCommitted").mockImplementation((width) => {
		const commit = takeCommitted(width);
		const lines = commit.frames.flatMap((frame) => frame.lines.map((line) => stripAnsi(line).trim()));
		scrollback = commit.replay ? lines : [...scrollback, ...lines];
		return commit;
	});
	const card = await acknowledgeLaunch(fixture);
	access.chatContainer.addChild(new Text("ROW BELOW THE CARD", 0, 0));
	access.chatContainer.addChild(new Text("LAST ROW", 0, 0));
	const draw = async (): Promise<void> => {
		access.workRowsCoalescer.flush();
		access.ui.requestRender();
		await terminal.waitForRender();
	};
	await vi.waitFor(async () => {
		await draw();
		expect(stripAnsi(card.render(80).lines.join("\n"))).toContain("first live output");
	});
	const client = access.store.client;
	const read = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
	const query = vi.spyOn(client, "query");
	return {
		...fixture,
		draw,
		query,
		/** What went to scrollback, without empty lines. */
		scrollback: () => scrollback.filter((line) => line !== ""),
		/** Hold the answer to every read from now on until it is released; `answer` is what it says then. */
		hold(answer: (...args: unknown[]) => Promise<unknown> = read) {
			const gate = Promise.withResolvers<void>();
			query.mockImplementation((async (...args: unknown[]) => {
				await gate.promise;
				return await answer(...args);
			}) as typeof client.query);
			return gate;
		},
	};
}

/** The card, with `output` as its last line, went to scrollback once, and then the row below it. */
function expectCommitted(lines: readonly string[], status: string, output?: string): void {
	const card = lines.findIndex((line) => line.startsWith(`${status} · Run focused integration checks`));
	expect(card).toBeGreaterThan(0);
	expect(lines.slice(card - 1)).toEqual([
		"⠰⠆ $ Run focused integration checks",
		lines[card],
		...(output === undefined ? [] : [output]),
		"ROW BELOW THE CARD",
	]);
	expect(lines.filter((line) => line.includes("Run focused integration checks"))).toHaveLength(2);
}

/** Wait for both the job's coalesced progress and the read it triggers, even with the view paused. */
async function publishOutput({ access, job, update, terminal }: Fixture, text: string, totalBytes?: number) {
	const version = access.work.outputVersion(job.id);
	update({
		content: [{ type: "text", text }],
		...(totalBytes === undefined ? {} : { details: { truncation: { totalBytes } } }),
	});
	await vi.waitFor(() => {
		expect(access.work.items()[0]?.live).toMatchObject({
			progress: { text: text.trimEnd().split("\n").at(-1) },
			output: { bytes: totalBytes ?? Buffer.byteLength(text) },
		});
		access.workRowsCoalescer.flush();
		expect(access.work.outputVersion(job.id)).not.toBe(version);
		expect(access.work.readingOutput(job.id)).toBe(false);
	});
	await terminal.waitForRender();
}

/** Only the inspector's output rows, not the last line repeated as live progress above the range. */
function inspectorOutput(terminal: VirtualTerminal) {
	const screen = terminal.getViewport();
	const index = screen.findIndex((row) => row.includes(" · lines "));
	const range = screen[index]?.match(/(Following latest|Scroll paused).* · lines (\d+)-(\d+) \/ (\d+)/);
	if (!range) throw new Error(`Missing inspector range:\n${screen.join("\n")}`);
	const count = Number(range[3]) - Number(range[2]) + 1;
	const rows = screen.slice(index + 1, index + 1 + count).map((line) => line.slice(2, -2).trimEnd());
	return { heading: range[0], rows };
}

const dropped = " · older output dropped";
const partial = " · newest part";
// Four digits, padding and a newline: 5, 100 or 40 scalars. The 100-scalar lines wrap into two rows.
const padding = `${"x".repeat(34)}𐐀`;
const outputWindows = [
	{
		shape: "line retention",
		pad: "",
		start: 2100,
		end: 4300,
		first: 101,
		rows: 2000,
		notice: dropped,
		next: dropped,
	},
	{
		shape: "byte retention with wrapping",
		pad: "x".repeat(95),
		start: 600,
		end: 1200,
		first: 481,
		rows: 240,
		notice: dropped,
		next: dropped,
	},
	{
		shape: "sliding scalar window",
		pad: padding,
		start: 400,
		end: 800,
		first: 101,
		rows: 300,
		notice: partial,
		next: partial,
	},
	{
		shape: "complete to partial",
		pad: padding,
		start: 80,
		end: 400,
		first: 1,
		rows: 80,
		notice: "",
		next: partial,
	},
	{
		shape: "partial to truncated",
		pad: padding,
		start: 400,
		end: 1400,
		first: 101,
		rows: 300,
		notice: partial,
		next: dropped,
	},
	{ shape: "complete to complete", pad: "", start: 80, end: 120, first: 1, rows: 80, notice: "", next: "" },
];

const lineNumber = (n: number) => String(n).padStart(4, "0");

function publishWindow(fixture: Fixture, count: number, pad: string) {
	const text = Array.from({ length: count }, (_, i) => `${lineNumber(i + 1)}${pad}\n`).join("");
	return publishOutput(fixture, text, Buffer.byteLength(text));
}

describe.each(["regular", "fullscreen"] as const)("%s /work output", (tuiMode) => {
	describe.each([
		["Page Up", "\x1b[5~"],
		["Home", "\x1b[H"],
	])("paused with %s", (_name, key) => {
		it.each(outputWindows)("keeps the displayed rows and range across $shape", async (sample) => {
			const { pad, start, end, first, rows, notice, next } = sample;
			const fixture = await createFixture(tuiMode);
			const { access, terminal } = fixture;
			await publishWindow(fixture, start, pad);
			const query = vi.spyOn(access.store.client, "query");
			await access.defaultEditor.onSubmit?.("/work");
			await terminal.waitForRender();
			const press = async (data: string) => {
				terminal.sendInput(data);
				await terminal.waitForRender();
				return inspectorOutput(terminal);
			};
			const initial = await press("\r");
			expect(initial.heading).toContain(`Following latest${notice} · lines `);
			expect(initial.heading).toContain(`-${rows} / ${rows}`);
			expect(initial.rows.join("")).toContain(lineNumber(start));
			const before = await press(key);
			expect(before.heading).toContain(`Scroll paused${notice} · lines `);
			expect(before.rows).not.toEqual(initial.rows);
			await publishWindow(fixture, end, pad);
			expect(terminal.getViewport().join("\n")).toContain(lineNumber(end));
			expect(inspectorOutput(terminal)).toEqual(before);

			const top = await press("\x1b[H");
			expect(top.heading).toContain(`Scroll paused${notice} · lines 1-`);
			expect(top.rows[0]).toMatch(new RegExp(`^${lineNumber(first)}`));
			expect((await press("\x1b[B")).rows[0]).toBe(top.rows[1]);
			const resumed = await press("\x1b[F");
			expect(resumed.heading).toContain(`Following latest${next} · lines `);
			expect(resumed.rows.join("")).toContain(lineNumber(end));
			// Opening, scrolling and resuming share the launch row's read, including the newest-offset query.
			expect(query.mock.calls.filter(([name]) => name === "work_output")).toHaveLength(pad ? 2 : 1);
		});
	});

	it("shares equal-byte job replacements with the launch card without moving paused text", async () => {
		const fixture = await createFixture(tuiMode);
		const { access, terminal } = fixture;
		const card = await acknowledgeLaunch(fixture);
		const lines = Array.from({ length: 40 }, (_, i) => `step ${i}\n`).join("");
		await publishOutput(fixture, `${lines}tool read started`);
		const query = vi.spyOn(access.store.client, "query");
		await access.defaultEditor.onSubmit?.("/work");
		await terminal.waitForRender();
		terminal.sendInput("\r");
		await terminal.waitForRender();
		expect(inspectorOutput(terminal).rows.at(-1)).toBe("tool read started");
		await publishOutput(fixture, `${lines}tool bash started`);
		expect(inspectorOutput(terminal).rows.at(-1)).toBe("tool bash started");
		terminal.sendInput("\x1b[5~");
		await terminal.waitForRender();
		const before = inspectorOutput(terminal);
		await publishOutput(fixture, `${lines}tool edit started`);
		expect(stripAnsi(card.render(80).lines.join("\n"))).toContain("tool edit started");
		expect(inspectorOutput(terminal)).toEqual(before);
		terminal.sendInput("\x1b[F");
		await terminal.waitForRender();
		expect(inspectorOutput(terminal).rows.at(-1)).toBe("tool edit started");
		expect(query.mock.calls.filter(([name]) => name === "work_output")).toHaveLength(2);
	});
});

describe("fullscreen job tab output", () => {
	/** Only the tab, not the strip, status, or the launch card on Main. */
	function tabOutput(terminal: VirtualTerminal) {
		const screen = terminal.getViewport();
		const index = screen.findIndex((row) => row.includes(" · read-only · "));
		const strip = screen.findIndex((row) => row.startsWith("[ Main ]"));
		if (index < 0 || strip <= index) throw new Error(`Missing job tab:\n${screen.join("\n")}`);
		return { heading: screen[index]!.split(" · read-only · ")[1], rows: screen.slice(index + 1, strip) };
	}

	async function press(terminal: VirtualTerminal, data: string) {
		terminal.sendInput(data);
		await terminal.waitForRender();
		return tabOutput(terminal);
	}

	it.each(outputWindows)(
		"keeps the displayed rows and notice across $shape",
		async ({ pad, start, end, first, notice, next }) => {
			const fixture = await createFixture("fullscreen");
			const { access, terminal, jobs, job } = fixture;
			await publishWindow(fixture, start, pad);
			const query = vi.spyOn(access.store.client, "query");
			const reads = () => query.mock.calls.filter(([name]) => name === "work_output").map(([, params]) => params);
			const initial = await press(terminal, "\x1bj");
			expect(initial.heading).toBe(`Following latest${notice}`);
			expect(initial.rows.join("")).toContain(`${lineNumber(start)}${pad}`);
			const top = await press(terminal, "\x1b[H");
			expect(top.heading).toBe(`Scroll paused${notice}`);
			expect(top.rows[1]).toMatch(new RegExp(`^${lineNumber(first)}`));
			expect(reads()).toEqual([]);

			await publishWindow(fixture, end, pad);
			expect(tabOutput(terminal)).toEqual(top);
			terminal.sendInput("\x1b");
			await terminal.waitForRender();
			expect(access.ui.getFocusedComponent()).toBe(access.editor);
			expect(await press(terminal, "\x1bj")).toEqual(top);
			const resumed = await press(terminal, "f");
			expect(resumed.heading).toBe(`Following latest${next}`);
			expect(resumed.rows.join("")).toContain(`${lineNumber(end)}${pad}`);
			const workId = job.id;
			const offset = Array.from(jobs.get(workId).output).length - 12_000;
			expect(reads()).toEqual(offset > 0 ? [{ workId }, { workId, offset }] : [{ workId }]);
		},
	);

	it("shares a pending read, keeps the last good tail on failure and recovers on the next revision", async () => {
		const fixture = await createFixture("fullscreen");
		const { access, terminal, job, update } = fixture;
		await publishWindow(fixture, 400, padding);
		const version = access.work.outputVersion(job.id);
		const pending = Promise.withResolvers<never>();
		const query = vi.spyOn(access.store.client, "query").mockReturnValueOnce(pending.promise);
		update({ content: [{ type: "text", text: "unavailable output" }] });
		await vi.waitFor(() => {
			access.workRowsCoalescer.flush();
			expect(access.work.readingOutput(job.id)).toBe(true);
		});
		const held = await press(terminal, "\x1bj");
		expect(held.heading).toBe(`Following latest${partial}`);
		expect(held.rows.join("")).toContain("0400");
		expect(query).toHaveBeenCalledOnce();
		pending.reject(new Error("Read failed"));
		await vi.waitFor(() => {
			expect(access.work.outputVersion(job.id)).not.toBe(version);
			expect(access.work.readingOutput(job.id)).toBe(false);
		});
		access.workRowsCoalescer.flush();
		await terminal.waitForRender();
		expect(tabOutput(terminal)).toEqual(held);
		expect(query).toHaveBeenCalledOnce();

		await publishWindow(fixture, 1400, padding);
		const recovered = tabOutput(terminal);
		expect(recovered.heading).toBe(`Following latest${dropped}`);
		expect(recovered.rows.join("")).toContain("1400");
		expect(query).toHaveBeenCalledTimes(3);
	});
});

describe("interactive background jobs", () => {
	it("registers /work, and no longer /jobs or /subagents, as a built-in local command", () => {
		expect(BUILTIN_SLASH_COMMANDS.find((command) => command.name === "work")?.description).toContain("jobs");
		expect(BUILTIN_SLASH_COMMANDS.some((command) => command.name === "jobs" || command.name === "subagents")).toBe(
			false,
		);
	});

	it.each(["regular", "fullscreen"] as const)(
		"opens /work during a foreground wait without cancelling work (%s)",
		async (tuiMode) => {
			const { harness, access, jobs, job, terminal, update, finish } = await createFixture(tuiMode);
			vi.spyOn(harness.session, "isStreaming", "get").mockReturnValue(true);
			const prompt = vi.spyOn(harness.session, "prompt");
			const abort = vi.spyOn(harness.session, "abort");
			const cancel = vi.spyOn(jobs, "cancel");
			let waitSettled = false;
			const waiting = jobs.wait([job.id]).then(() => {
				waitSettled = true;
			});

			await access.defaultEditor.onSubmit?.(" /work ");
			await terminal.waitForRender();
			expect(access.ui.getFocusedComponent()).toBeInstanceOf(WorkInspector);
			terminal.sendInput("\r");
			await vi.waitFor(async () => {
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).toContain("first live output");
			});
			update({ content: [{ type: "text", text: "latest inspector output" }] });
			// The job keeps its output itself: the inspector reads it again while it runs.
			await vi.waitFor(
				async () => {
					await terminal.waitForRender();
					expect(terminal.getViewport().join("\n")).toContain("latest inspector output");
				},
				{ timeout: 3000 },
			);
			expect(waitSettled).toBe(false);
			expect(prompt).not.toHaveBeenCalled();

			terminal.sendInput("\x1b");
			terminal.sendInput("\x1b");
			await terminal.waitForRender();
			expect(access.ui.getFocusedComponent()).toBe(access.editor);
			expect(access.workInspector).toBeUndefined();
			expect(abort).not.toHaveBeenCalled();
			expect(cancel).not.toHaveBeenCalled();
			expect(jobs.get(job.id).status).toBe("running");
			finish();
			await waiting;
		},
	);

	it("says how work ended when no notice or tool call reports it", async () => {
		const { access, runtime, terminal } = await createFixture("regular");
		runtime.work.register({
			kind: "ext:test/install",
			delivery: "none",
			cancellable: true,
			maxActive: 2,
			title: () => "Install rust-analyzer",
		});
		const installed = await runtime.work.start("ext:test/install", null, async () => ({
			outcome: "completed",
			result: { summary: "rust-analyzer is ready\nmore detail" },
		}));
		const denied = await runtime.work.start("ext:test/install", null, async () => ({
			outcome: "failed",
			error: "denied",
		}));
		await runtime.work.settled(installed.workId);
		await runtime.work.settled(denied.workId);
		await vi.waitFor(async () => {
			await terminal.waitForRender();
			const chat = stripAnsi(access.chatContainer.render(100).lines.join("\n"));
			expect(chat).toContain("Install rust-analyzer completed: rust-analyzer is ready");
			expect(chat).toContain("Install rust-analyzer failed: denied");
			expect(chat).not.toContain("more detail");
		});
		// The job its tool call reports says nothing here.
		expect(stripAnsi(access.chatContainer.render(100).lines.join("\n"))).not.toContain(
			"Run focused integration checks",
		);
	});

	it.each(["regular", "fullscreen"] as const)(
		"keeps a one-row work line in the footer below the editor beside a wide plan (%s)",
		async (tuiMode) => {
			const { access, terminal, runtime, job } = await createFixture(tuiMode, 160, true);
			// A job's last output line is its progress, which its live work value carries a coalescing
			// interval after the output: wait for it, so the line is read as it settles.
			await vi.waitFor(() =>
				expect(runtime.live.get(liveKey("work", job.id))).toMatchObject({
					progress: { text: "first live output" },
				}),
			);
			await terminal.waitForRender();
			const viewport = terminal.getViewport();
			const status = tuiMode === "regular" ? "Work · ⠊⠱ running" : "Viewing Main conversation · 1 job";
			const statusRow = viewport.findIndex((line) => line.includes(status));
			const editorRow = viewport.findIndex((line) => line.includes("ASK VOLT"));
			expect(statusRow).toBeGreaterThanOrEqual(0);
			expect(statusRow).toBeGreaterThan(editorRow);
			expect(viewport.join("\n")).toContain("Keep the plan visible");
			expect(viewport.filter((line) => line.includes(status))).toHaveLength(1);
			// The output shows only as the work line's progress: not in the transcript or the plan pane.
			const progress = viewport.filter((line) => line.includes("first live output"));
			if (tuiMode === "regular") {
				expect(viewport[statusRow]).toMatch(/Run focused integration checks · (?:\d+s · )?first live output/);
				expect(progress).toEqual([viewport[statusRow]]);
			} else {
				expect(viewport[editorRow - 1]).toMatch(
					/^\[ Main \] \[ . Job: Run focused integration checks (?:\d+s )?\]/,
				);
				expect(progress).toEqual([]);
			}
			expect(access.workStatus.render(80).lines).toHaveLength(1);

			access.ui.setFocus(access.editor);
			// Alt+J switches tabs in fullscreen while work is open; Alt+Shift+J opens the inspector everywhere.
			const inspectorKey = tuiMode === "regular" ? "\x1bj" : "\x1bJ";
			terminal.sendInput(inspectorKey);
			await terminal.waitForRender();
			expect(access.ui.getFocusedComponent()).toBeInstanceOf(WorkInspector);
			terminal.sendInput(inspectorKey);
			await terminal.waitForRender();
			expect(access.ui.getFocusedComponent()).toBe(access.editor);
		},
	);

	it.each(["regular", "fullscreen"] as const)(
		"removes the work line once the job finished and keeps it in the inspector (%s)",
		async (tuiMode) => {
			const { access, terminal, jobs, job, finish } = await createFixture(tuiMode);
			const status = tuiMode === "regular" ? "Work · " : "Viewing Main conversation · ";
			expect(terminal.getViewport().join("\n")).toContain(
				`${status}${tuiMode === "regular" ? "⠊⠱ running" : "1 job"}`,
			);
			expect(terminal.getViewport().join("\n")).not.toContain("first live output");
			finish();
			await jobs.wait([job.id]);
			access.workRowsCoalescer.flush();
			await terminal.waitForRender();
			const settled = terminal.getViewport().join("\n");
			expect(settled).not.toContain(status);
			expect(settled).not.toContain("[ Main ]");
			expect(settled).not.toContain("final output");
			expect(access.workStatus.render(80).lines).toEqual([]);
			expect(access.ui.getFocusedComponent()).toBe(access.editor);
			await access.defaultEditor.onSubmit?.("/work");
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("⠰⠆ completed");
			terminal.sendInput("\r");
			await vi.waitFor(async () => {
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).toContain("final output");
			});
		},
	);

	it.each(["regular", "fullscreen"] as const)(
		"shows one main failed-job card, its notice, and a compact inspection (%s)",
		async (tuiMode) => {
			const fixture = await createFixture(tuiMode, 80, false, "failed");
			const { access, harness, terminal, jobs, job, finish } = fixture;
			await acknowledgeLaunch(fixture);
			finish();
			await jobs.wait([job.id]);
			const notice: CustomMessage = {
				role: "custom",
				customType: WORK_NOTICE_CUSTOM_TYPE,
				content: `${job.label} (job ${job.id}) failed.`,
				display: true,
				details: { workId: job.id, kind: "job", title: job.label, outcome: "failed" },
				timestamp: Date.now(),
			};
			await harness.session.sessionWriter.appendCustomMessageEntry(
				notice.customType,
				notice.content,
				notice.display,
				notice.details,
			);
			access.transcript.sync();
			access.workRowsCoalescer.flush();
			const notification = access.chatContainer.children.find((child) => child instanceof PresentedMessageComponent);
			expect(
				stripAnsi(notification?.render(120).lines.join(" ") ?? "")
					.replace(/\s+/g, " ")
					.trim(),
			).toContain(`(job ${job.id}) failed.`);
			const launch = harness.sessionManager
				.getConversationState()
				.context.messages.find((message) => message.role === "assistant");
			if (!launch || launch.role !== "assistant") throw new Error("Expected launch message");
			const args = { action: "wait" as const, ids: [job.id] };
			const toolCallId = "collect-failed-job";
			await harness.session.sessionWriter.appendMessage({
				...launch,
				content: [{ type: "toolCall", name: "jobs", id: toolCallId, arguments: args }],
			});
			fixture.run(toolCallId, "jobs", args);
			const result = await createJobsTool({ jobs }).execute(toolCallId, args);
			await harness.session.sessionWriter.appendMessage({
				...result,
				role: "toolResult",
				toolName: "jobs",
				toolCallId,
				isError: true,
				timestamp: Date.now(),
			});
			fixture.commit(toolCallId);
			await terminal.waitForRender();
			const collapsed = stripAnsi(access.chatContainer.render(80).lines.join("\n"));
			// The launch's title and its job's line, the notice, and the wait's title and table row.
			expect(collapsed.match(/Run focused integration checks/g)).toHaveLength(5);
			expect(collapsed.match(/final output/g)).toHaveLength(1);
			expect(collapsed).toContain("$ Run focused integration checks");
			expect(collapsed).toContain("Failed · Run focused integration checks");
			expect(collapsed).toContain("wait for Run focused integration checks");
			expect(collapsed).toContain("1 failed");
			expect(collapsed).not.toContain("terminal (any)");
			const saved = harness.sessionManager.getConversationState().context;
			terminal.sendInput("\x0f");
			await terminal.waitForRender();
			const expanded = stripAnsi(access.chatContainer.render(80).lines.join("\n"));
			expect(expanded).toContain("wait for Run focused integration checks");
			expect(expanded).toContain(job.id);
			expect(expanded.match(/final output/g)).toHaveLength(2);
			terminal.sendInput("\x0f");
			access.transcript.rebuild();
			expect(stripAnsi(access.chatContainer.render(80).lines.join("\n"))).toBe(collapsed);
			expect(harness.sessionManager.getConversationState().context).toEqual(saved);
		},
	);

	it.each(["regular", "fullscreen"] as const)(
		"keeps confirmations visible and prevents inspection keys from approving them (%s)",
		async (tuiMode) => {
			const { access, terminal, jobs, job } = await createFixture(tuiMode);
			await access.defaultEditor.onSubmit?.("/work");
			await terminal.waitForRender();
			let resolved = false;
			const confirmation = access
				.showExtensionConfirm("Permission required", "Allow the requested action?")
				.then((value) => {
					resolved = true;
					return value;
				});
			await terminal.waitForRender();
			expect(access.workInspector).toBeUndefined();
			expect(terminal.getViewport().join("\n")).toContain("Permission required");
			expect(resolved).toBe(false);
			// Opening the inspector above a visible pending confirmation must keep its input separate.
			terminal.sendInput("\x1bj");
			await terminal.waitForRender();
			terminal.sendInput("\r");
			await vi.waitFor(async () => {
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).toContain("Following latest");
			});
			expect(resolved).toBe(false);
			terminal.sendInput("\x1bj");
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("Permission required");
			terminal.sendInput("\x1b");
			expect(await confirmation).toBe(false);
			await terminal.waitForRender();
			expect(access.ui.getFocusedComponent()).toBe(access.editor);
			expect(jobs.get(job.id).status).toBe("running");
		},
	);

	it.each([
		["regular", false],
		["regular", true],
		["fullscreen", false],
		["fullscreen", true],
	] as const)(
		"restores login input after account selection interrupts work inspection (%s, cancel: %s)",
		async (tuiMode, cancel) => {
			const { access, terminal, jobs, job } = await createFixture(tuiMode);
			const input = vi.fn();
			const dialog = Object.assign(new Text("Waiting for login input", 0, 0), { handleInput: input });
			access.activateView({ regularComponents: [dialog], fullscreenRoot: dialog }, dialog);
			terminal.sendInput("\x1bj");
			await terminal.waitForRender();
			expect(access.ui.getFocusedComponent()).toBeInstanceOf(WorkInspector);
			// A provider login asks which account as a host request of its client.
			const selected = access.showLiveRequest(
				{ kind: "select", title: "Choose an account", options: ["First account"] },
				new AbortController().signal,
			);
			await terminal.waitForRender();
			expect(access.workInspector).toBeUndefined();
			expect(terminal.getViewport().join("\n")).toContain("Choose an account");
			terminal.sendInput(cancel ? "\x1b" : "\r");
			expect(await selected).toEqual(cancel ? { cancelled: true } : { value: "First account" });
			await terminal.waitForRender();
			expect(access.ui.getFocusedComponent()).toBe(dialog);
			terminal.sendInput("login input");
			terminal.sendInput("\x1b");
			expect(input).toHaveBeenCalledWith("login input");
			expect(input).toHaveBeenCalledWith("\x1b");
			expect(jobs.get(job.id).status).toBe("running");
		},
	);

	it.each(["regular", "fullscreen"] as const)(
		"preserves the live target and output of pending waits through reconstruction (%s)",
		async (tuiMode) => {
			const fixture = await createFixture(tuiMode);
			const { access, terminal, harness, jobs, job, update, finish } = fixture;
			await acknowledgeLaunch(fixture);
			const assistant = harness.sessionManager
				.getConversationState()
				.context.messages.find((message) => message.role === "assistant");
			if (!assistant || assistant.role !== "assistant") throw new Error("Expected launch message");
			const toolCallId = "pending-job-wait";
			const args = { action: "wait" as const, ids: [job.id] };
			await harness.session.sessionWriter.appendMessage({
				...assistant,
				content: [{ type: "toolCall", id: toolCallId, name: "jobs", arguments: args }],
			});
			fixture.run(toolCallId, "jobs", args);
			const waiting = createJobsTool({ jobs }).execute(toolCallId, args);
			for (let index = 0; index < 3; index++) {
				// Ctrl+T draws the transcript afresh; the running wait is the live lane's.
				terminal.sendInput("\x14");
				update({ content: [{ type: "text", text: `live wait output ${index}` }] });
				await vi.waitFor(() => expect(jobs.get(job.id).output).toBe(`live wait output ${index}`));
				access.workRowsCoalescer.flush();
				await terminal.waitForRender();
				const card = toolRows(access).at(-1);
				if (!card) throw new Error("Expected pending wait card");
				const output = stripAnsi(card.render(80).lines.join("\n"));
				expect(output).toContain("Waiting for background job");
				expect(output).toContain("wait for");
				// The job's own launch card above shows it live, as the job reports it.
				const transcript = stripAnsi(access.chatContainer.render(80).lines.join("\n"));
				expect(transcript).toContain(`Running · ${job.label}`);
				expect(transcript).not.toMatch(/Running\s+Command/);
			}
			finish();
			const result = await waiting;
			await harness.session.sessionWriter.appendMessage({
				...result,
				role: "toolResult",
				toolName: "jobs",
				toolCallId,
				isError: false,
				timestamp: Date.now(),
			});
			fixture.commit(toolCallId);
			const card = toolRows(access).at(-1);
			if (!card) throw new Error("Expected completed wait card");
			const collapsed = stripAnsi(card.render(80).lines.join("\n"));
			expect(collapsed).toContain("completed");
			expect(collapsed).not.toContain("final output");
			card.setExpanded(true);
			const output = stripAnsi(card.render(80).lines.join("\n"));
			expect(output).toContain("final output");
			expect(output).not.toContain("live status unavailable");
		},
	);

	it.each(["regular", "fullscreen"] as const)(
		"dismisses inspection when a cached host focus callback restores input (%s)",
		async (tuiMode) => {
			const { access, terminal, jobs, job } = await createFixture(tuiMode);
			const loader = new Text("Asynchronous host operation", 0, 0);
			access.editorContainer.clear();
			access.editorContainer.addChild(loader);
			access.ui.setFocus(loader);
			const restoreFocus = access.ui.setFocus;
			let release!: () => void;
			const pending = new Promise<void>((resolve) => {
				release = resolve;
			});
			const operation = pending.then(() => {
				access.editorContainer.clear();
				access.editorContainer.addChild(access.editor);
				restoreFocus(access.editor);
				access.ui.requestRender();
			});
			try {
				terminal.sendInput("\x1bj");
				await terminal.waitForRender();
				const inspector = access.ui.getFocusedComponent();
				expect(inspector).toBeInstanceOf(WorkInspector);
				access.ui.setFocus(inspector);
				expect(access.workInspector).toBe(inspector);
				release();
				await operation;
				await terminal.waitForRender();
				expect(access.workInspector).toBeUndefined();
				expect(access.ui.getFocusedComponent()).toBe(access.editor);
				terminal.sendInput("visible draft");
				await terminal.waitForRender();
				expect(access.editor.getText()).toBe("visible draft");
				expect(terminal.getViewport().join("\n")).toContain("visible draft");
				expect(jobs.get(job.id).status).toBe("running");
			} finally {
				release();
				await operation;
			}
		},
	);

	it.each([
		["regular", false],
		["regular", true],
		["fullscreen", false],
		["fullscreen", true],
	] as const)(
		"restores visible editor input when reload settles after inspection opens (%s, failure: %s)",
		async (tuiMode, failed) => {
			const { harness, access, terminal, jobs, job, finish } = await createFixture(tuiMode);
			finish();
			await jobs.wait([job.id]);
			let entered!: () => void;
			const started = new Promise<void>((resolve) => {
				entered = resolve;
			});
			let release!: () => void;
			const pending = new Promise<void>((resolve) => {
				release = resolve;
			});
			vi.spyOn(harness.session, "reload").mockImplementation(async () => {
				entered();
				await pending;
				if (failed) throw new Error("Controlled reload failure");
			});
			const reloading = access.reloadRuntimeResources();
			try {
				await started;
				terminal.sendInput("\x1bj");
				await terminal.waitForRender();
				expect(access.ui.getFocusedComponent()).toBeInstanceOf(WorkInspector);
				expect(access.workInspector).toBeDefined();
				release();
				expect(await reloading).toBe(!failed);
				await terminal.waitForRender();
				expect(access.workInspector).toBeUndefined();
				expect(access.ui.getFocusedComponent()).toBe(access.editor);
				terminal.sendInput("draft after reload");
				await terminal.waitForRender();
				expect(access.editor.getText()).toBe("draft after reload");
				expect(terminal.getViewport().join("\n")).toContain("draft after reload");
				expect(jobs.get(job.id).status).toBe("completed");
			} finally {
				release();
				await reloading;
			}
		},
	);

	it("keeps follow-up /work local and cancels only the selected job after confirmation", async () => {
		const { harness, access, jobs, terminal, job } = await createFixture("fullscreen");
		vi.spyOn(harness.session, "isStreaming", "get").mockReturnValue(true);
		const prompt = vi.spyOn(harness.session, "prompt");
		const other = await jobs.start({
			tool: "bash",
			toolCallId: "second",
			label: "Other job",
			run: async () => ({ content: [] }),
		});
		await jobs.wait([other.id]);
		access.editor.setText("/work");
		await access.handleFollowUp();
		await terminal.waitForRender();
		expect(prompt).not.toHaveBeenCalled();
		// The running job is listed first, and selected.
		expect(terminal.getViewport().join("\n")).toContain("1 running · 1 completed");
		terminal.sendInput("\x0b");
		await terminal.waitForRender();
		expect(terminal.getViewport().join("\n")).toContain("Cancel this work?");
		await terminal.waitForRender();
		expect(jobs.get(job.id).status).toBe("running");
		terminal.sendInput("\r");
		await terminal.waitForRender();
		await vi.waitFor(() => expect(jobs.get(job.id).status).toBe("cancelling"));
		expect(jobs.get(other.id).status).toBe("completed");
		terminal.sendInput("\x1b");
		await terminal.waitForRender();
	});

	it("coalesces live launch-card invalidation after acknowledgement without rebuilding history", async () => {
		const fixture = await createFixture("regular");
		const { access, job, jobs, update, finish } = fixture;
		const history = new Text("STATIC HISTORY", 0, 0);
		access.chatContainer.addChild(history);
		const card = await acknowledgeLaunch(fixture);
		const invalidate = vi.spyOn(card, "invalidate");
		const invalidateHistory = vi.spyOn(history, "invalidate");
		for (let index = 0; index < 100; index++) update({ content: [{ type: "text", text: `output ${index}` }] });
		// The job's live work value carries its progress a coalescing interval after the output.
		await vi.waitFor(() =>
			expect(fixture.runtime.live.get(liveKey("work", job.id))).toMatchObject({ progress: { text: "output 99" } }),
		);
		access.workRowsCoalescer.flush();
		expect(invalidate).toHaveBeenCalled();
		expect(invalidate.mock.calls.length).toBeLessThanOrEqual(3);
		expect(invalidateHistory).not.toHaveBeenCalled();
		expect(access.chatContainer.children).toContain(history);
		// The card's output arrives through `work_output` once the item changed.
		await vi.waitFor(() => {
			access.workRowsCoalescer.flush();
			expect(stripAnsi(card.render(100).lines.join("\n"))).toContain("output 99");
		});
		expect(invalidateHistory).not.toHaveBeenCalled();
		finish();
		await jobs.wait([job.id]);
		await vi.waitFor(() => {
			access.workRowsCoalescer.flush();
			expect(stripAnsi(card.render(100).lines.join("\n"))).toContain("Completed");
		});
		invalidate.mockClear();
		access.workRowsCoalescer.flush();
		expect(invalidate).not.toHaveBeenCalled();
	});

	it("does not invalidate completed inspections while their worker remains active", async () => {
		const fixture = await createFixture("regular");
		const { access, harness, jobs, job, update } = fixture;
		const launch = await acknowledgeLaunch(fixture);
		for (let index = 0; index < 20; index++) {
			const toolCallId = `completed-inspection-${index}`;
			const args: { action: "read"; id: string } | { action: "wait"; ids: string[]; timeoutMs: number } =
				index % 2 === 0 ? { action: "read", id: job.id } : { action: "wait", ids: [job.id], timeoutMs: 0 };
			await harness.session.sessionWriter.appendMessage(toolCallMessage(harness, toolCallId, "jobs", args));
			const result = await createJobsTool({ jobs }).execute(toolCallId, args);
			await harness.session.sessionWriter.appendMessage({
				...result,
				role: "toolResult",
				toolName: "jobs",
				toolCallId,
				isError: false,
				timestamp: Date.now(),
			});
		}
		access.transcript.sync();
		access.workRowsCoalescer.flush();
		const inspections = toolRows(access).filter((row) => row !== launch);
		expect(inspections).toHaveLength(20);
		const invalidations = inspections.map((component) => vi.spyOn(component, "invalidate"));
		const launchInvalidation = vi.spyOn(launch, "invalidate");
		await harness.session.sessionWriter.appendMessage(
			toolCallMessage(harness, "pending-inspection", "jobs", { action: "wait", ids: [job.id] }),
		);
		fixture.run("pending-inspection", "jobs", { action: "wait", ids: [job.id] });
		const pending = toolRows(access).at(-1);
		if (!pending) throw new Error("Expected pending inspection");
		for (let index = 0; index < 10; index++)
			update({ content: [{ type: "text", text: `latest live output ${index}` }] });
		await vi.waitFor(() => expect(jobs.get(job.id).output).toBe("latest live output 9"));
		access.workRowsCoalescer.flush();
		await new Promise((resolve) => setTimeout(resolve, 1100));
		for (const invalidate of invalidations) expect(invalidate).not.toHaveBeenCalled();
		expect(launchInvalidation).toHaveBeenCalled();
		// The launch card shows the job's live output; a pending wait shows what it waits for.
		expect(stripAnsi(launch.render(80).lines.join("\n"))).toContain("latest live output 9");
		expect(stripAnsi(pending.render(80).lines.join("\n"))).toContain("Waiting for background job");
		expect(stripAnsi(inspections[0].render(80).lines.join("\n"))).not.toContain("first live output");
		inspections[0].setExpanded(true);
		expect(stripAnsi(inspections[0].render(80).lines.join("\n"))).toContain("first live output");
	});

	it.each(["completed", "failed"] as const)(
		"preserves %s launch status and final output through repeated transcript reconstruction",
		async (outcome) => {
			const fixture = await createFixture("regular", 80, false, outcome);
			const { access, harness, terminal, job, jobs, finish } = fixture;
			await acknowledgeLaunch(fixture);
			const transcript = harness.sessionManager.getConversationState().context;
			const modelMessages = harness.session.messages;
			finish();
			await jobs.wait([job.id]);
			// The final output arrives through `work_output`; reconstructions keep it from then on.
			await vi.waitFor(async () => {
				await terminal.waitForRender();
				expect(terminal.getViewport().join("\n")).toContain("final output");
			});
			// The first reconstruction must also flush any queued terminal-status repaint.
			for (let index = 0; index < 3; index++) {
				// Ctrl+T reconstructs the transcript, and opens the transcript viewer over the rows in scrollback.
				terminal.sendInput("\x14");
				await terminal.waitForRender();
				expect(access.ui.getFocusedComponent()).not.toBe(access.editor);
				const viewer = terminal.getViewport().join("\n");
				// Escape closes the viewer, and the main screen repaints.
				terminal.sendInput("\x1b");
				await terminal.waitForRender();
				for (const output of [viewer, terminal.getViewport().join("\n")]) {
					expect(output).toContain(outcome === "completed" ? "Completed" : "Failed");
					expect(output).toContain("final output");
					expect(output).not.toMatch(/Running\s+Command/);
				}
				expect(access.ui.getFocusedComponent()).toBe(access.editor);
			}
			expect(harness.sessionManager.getConversationState().context).toEqual(transcript);
			expect(harness.session.messages).toEqual(modelMessages);
			const card = toolRows(access)[0];
			if (!card) throw new Error("Expected the launch card");
			const invalidate = vi.spyOn(card, "invalidate");
			const repaint = vi.spyOn(access.ui, "requestRender");
			await new Promise((resolve) => setTimeout(resolve, 1100));
			expect(repaint).not.toHaveBeenCalled();
			const other = await jobs.start({
				tool: "bash",
				toolCallId: "unrelated-work",
				label: "Unrelated work",
				run: async (_signal, update) => {
					for (let index = 0; index < 100; index++)
						update({ content: [{ type: "text", text: `unrelated output ${index}` }] });
					return { content: [] };
				},
			});
			await jobs.wait([other.id]);
			access.workRowsCoalescer.flush();
			expect(invalidate).not.toHaveBeenCalled();
			expect(stripAnsi(access.chatContainer.render(100).lines.join("\n"))).toContain("final output");
		},
	);

	it.each([
		["completed", "Completed"],
		["failed", "Failed"],
	] as const)("writes the card of a %s job to scrollback once it shows its final output", async (outcome, status) => {
		const { terminal, jobs, job, finish, draw, hold, scrollback } = await launchAboveRows(outcome);
		const answers = hold();
		finish();
		await jobs.wait([job.id]);
		await draw();
		expect(terminal.getViewport().join("\n")).toContain(`${status} · Run focused integration checks`);
		expect(terminal.getViewport().join("\n")).toContain("first live output");
		expect(scrollback()).toEqual([]);

		answers.resolve();
		await vi.waitFor(async () => {
			await draw();
			expectCommitted(scrollback(), status, "final output");
		});
	});

	it("writes the card of a cancelled job to scrollback once it shows its recorded output", async () => {
		const { terminal, jobs, job, finish, draw, query, hold, scrollback } = await launchAboveRows();
		const answers = hold();
		await jobs.cancel(job.id);
		await draw();
		expect(query).toHaveBeenCalled();
		finish();
		await jobs.wait([job.id]);
		await draw();
		expect(terminal.getViewport().join("\n")).toContain("Cancelled · Run focused integration checks");
		expect(terminal.getViewport().join("\n")).toContain("first live output");
		expect(scrollback()).toEqual([]);

		answers.resolve();
		await vi.waitFor(async () => {
			await draw();
			expectCommitted(scrollback(), "Cancelled", "final output");
		});
	});

	it("writes the card of an interrupted job to scrollback with what it printed, without reading its record", async () => {
		const { runtime, jobs, job, finish, draw, hold, scrollback } = await launchAboveRows();
		// No answer comes from here on.
		hold();
		const closing = runtime.close();
		finish();
		await closing;
		expect(jobs.get(job.id).status).toBe("interrupted");
		await vi.waitFor(async () => {
			await draw();
			expectCommitted(scrollback(), "Interrupted", "first live output");
		});
	});

	it.each(["regular", "fullscreen"] as const)(
		"shows the recorded output of a cancelled job on its card, also once drawn afresh (%s)",
		async (tuiMode) => {
			const fixture = await createFixture(tuiMode);
			const { access, terminal, jobs, job, finish } = fixture;
			await acknowledgeLaunch(fixture);
			await jobs.cancel(job.id);
			finish();
			await jobs.wait([job.id]);
			const expectCard = () =>
				vi.waitFor(async () => {
					access.workRowsCoalescer.flush();
					await terminal.waitForRender();
					expect(terminal.getViewport().join("\n")).toContain("Cancelled · Run focused integration checks");
					expect(terminal.getViewport().join("\n")).toContain("final output");
				});
			await expectCard();
			access.transcript.rebuild();
			await expectCard();
		},
	);

	it("writes the card to scrollback with what it last had when its output cannot be read", async () => {
		const { terminal, jobs, job, finish, draw, hold, scrollback } = await launchAboveRows();
		const answers = hold();
		finish();
		await jobs.wait([job.id]);
		await draw();
		expect(terminal.getViewport().join("\n")).toContain("Completed · Run focused integration checks");
		expect(scrollback()).toEqual([]);

		answers.reject(new Error("The host did not answer"));
		await vi.waitFor(async () => {
			await draw();
			expectCommitted(scrollback(), "Completed", "first live output");
		});
	});

	it("writes the card of a job without output to scrollback once the job ended", async () => {
		const { jobs, job, finish, draw, hold, scrollback } = await launchAboveRows();
		hold(async () => ({
			workId: job.id,
			text: "",
			offset: 0,
			nextOffset: null,
			totalScalars: 0,
			truncated: false,
			final: true,
		})).resolve();
		finish();
		await jobs.wait([job.id]);
		await vi.waitFor(async () => {
			await draw();
			expectCommitted(scrollback(), "Completed");
		});
	});

	it("replays a settled launch's recorded outcome once its job left the jobs list", async () => {
		const fixture = await createFixture("regular");
		const { access, jobs, job, finish } = fixture;
		await acknowledgeLaunch(fixture);
		finish();
		await jobs.wait([job.id]);
		for (let index = 0; index < JOB_LIST_MAX; index++) {
			const other = await jobs.start({
				tool: "bash",
				toolCallId: `newer-work-${index}`,
				label: "New work",
				run: async () => ({ content: [] }),
			});
			await jobs.wait([other.id]);
		}
		expect(jobs.list()).toHaveLength(JOB_LIST_MAX);
		expect(jobs.list().some((listed) => listed.id === job.id)).toBe(false);
		// The finished job's output arrives through `work_output`.
		await vi.waitFor(() =>
			expect(stripAnsi(access.chatContainer.render(100).lines.join("\n"))).toContain("final output"),
		);
		for (let index = 0; index < 2; index++) {
			access.transcript.rebuild();
			// A finished job's card shows its recorded outcome, not the running state it captured.
			const output = stripAnsi(access.chatContainer.render(100).lines.join("\n"));
			expect(output).toContain("Completed · Run focused integration checks");
			expect(output).toContain("final output");
			expect(output).not.toMatch(/Running\s+Command/);
		}
		expect(jobs.get(job.id).status).toBe("completed");
	});

	it.each(["regular", "fullscreen"] as const)(
		"covers both transcript edges in the work inspector and restores editor input (%s)",
		async (tuiMode) => {
			const { access, terminal } = await createFixture(tuiMode);
			access.chatContainer.addChild(new Text(Array.from({ length: 30 }, () => "X".repeat(80)).join("\n"), 0, 0));
			access.ui.requestRender();
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("X".repeat(80));
			terminal.sendInput("\x1bJ");
			await terminal.waitForRender();
			expect(terminal.getViewport().slice(1, -1).join("\n")).not.toContain("X");
			expect(access.ui.getFocusedComponent()).toBeInstanceOf(WorkInspector);
			terminal.sendInput("\x1b");
			terminal.sendInput("editor restored");
			await terminal.waitForRender();
			expect(access.ui.getFocusedComponent()).toBe(access.editor);
			expect(access.editor.getText()).toBe("editor restored");
		},
	);

	it.each([false, true])(
		"leaves the work and launch cards of the conversation it moves away from (settled: %s)",
		async (settled) => {
			const fixture = await createFixture("regular");
			const { harnesses, access, terminal, update, finish, jobs, job } = fixture;
			const card = await acknowledgeLaunch(fixture);
			if (settled) {
				finish();
				await jobs.wait([job.id]);
				access.workRowsCoalescer.flush();
			}
			const dispose = vi.spyOn(card, "dispose");
			await access.defaultEditor.onSubmit?.("/work");
			await terminal.waitForRender();
			expect(access.workInspector).toBeDefined();
			// The client moves: the store's `moving`.
			access.leaveConversation();
			expect(access.workInspector).toBeUndefined();
			const replacement = await createHarness({
				settings: { lsp: { enabled: false }, theme: "dark", quietStartup: true },
			});
			harnesses.push(replacement);
			// The conversation it moved to shows from its snapshot: the store's `reset`.
			const moved = createFakeConversation(replacement.session).conversation;
			vi.spyOn(fixture.connector, "conversation", "get").mockReturnValue(moved);
			fixture.showSession(replacement.session);
			access.showConversation({ afresh: true });
			expect(dispose).toHaveBeenCalledOnce();
			update({ content: [{ type: "text", text: "stale runtime output" }] });
			await terminal.waitForRender();
			expect(access.workStatus.render(80).lines).toEqual([]);
			expect(terminal.getViewport().join("\n")).not.toContain("stale runtime output");
			await access.defaultEditor.onSubmit?.("/work");
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("No work in this conversation.");
		},
	);
});
