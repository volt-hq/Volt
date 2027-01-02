/**
 * The TUI follows its moves by reconnecting (architecture rewrite Phase 7,
 * slice 3): while its client moves, the store holds nothing and the TUI
 * waits for the conversation it moves to. What the user sends meanwhile goes
 * there once it shows, and the interrupt key stops nothing.
 */

import { type FauxResponseFactory, fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResumingConnector } from "./resuming-connector.ts";
import {
	createTuiHarness,
	renderedScreen,
	type TuiHarness,
	type TuiModeFixture,
	waitForScreen,
} from "./tui-harness.ts";

const SETTINGS = { theme: "dark", quietStartup: true, lsp: { enabled: false }, compaction: { enabled: false } };
const ESCAPE = "\x1b";

/** A faux response that waits until released. */
function held(text: string): { step: FauxResponseFactory; started: Promise<void>; release(): void } {
	const started = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	return {
		step: () =>
			new Promise((resolve) => {
				started.resolve();
				void released.promise.then(() => resolve(fauxAssistantMessage(text)));
			}),
		started: started.promise,
		release: () => released.resolve(),
	};
}

/** Let the harness's connector reach the conversation a move leads to only once released. */
function holdMoves({ connector }: TuiHarness): { release(): void } {
	const reach = Promise.withResolvers<void>();
	const open = connector.open.bind(connector);
	vi.spyOn(connector, "open").mockImplementation(async (target, options) => {
		if (target.kind === "session") await reach.promise;
		return open(target, options);
	});
	return { release: () => reach.resolve() };
}

describe("the TUI while its client moves", () => {
	const harnesses: TuiHarness[] = [];

	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
		vi.restoreAllMocks();
	});

	it("queues what the user sends until the conversation it moves to shows, and Esc stops nothing", async () => {
		const harness = await createTuiHarness({ globalSettings: SETTINGS, responses: ["first reply", "second reply"] });
		harnesses.push(harness);
		const tui = await harness.startMode({ columns: 100, rows: 30 });
		await tui.submit("first question");
		await waitForScreen(tui, "first reply");
		await tui.store.client.waitForIdle();
		const source = harness.startup;
		const moves = holdMoves(harness);
		const intents = vi.spyOn(tui.store.client, "intent");

		const moving = tui.submit("/clear");
		await vi.waitFor(() => expect(tui.store.moving).toBeDefined());
		const target = tui.store.moving;
		const typed = tui.submit("typed while moving");
		tui.terminal.sendInput(ESCAPE);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(intents.mock.calls.map(([name]) => name)).toEqual(["new_session"]);

		moves.release();
		await moving;
		await typed;
		await waitForScreen(tui, "typed while moving", "second reply");
		expect(tui.store.conversation).toBe(target);
		expect(harness.connector.conversation.id).toBe(target);
		await vi.waitFor(() => expect(source.closed).toBe(true));
		expect(intents.mock.calls.map(([name]) => name)).toEqual(["new_session", "prompt"]);
		const userTexts = harness.connector.conversation.session.messages.flatMap((message) => {
			if (message.role !== "user") return [];
			if (typeof message.content === "string") return [message.content];
			return [message.content.map((block) => (block.type === "text" ? block.text : "")).join("")];
		});
		expect(userTexts).toEqual(["typed while moving"]);
	});

	it.each<{
		how: string;
		when: "right after choosing it" | "while it opens";
		ask: (tui: TuiModeFixture) => Promise<void> | void;
	}>(
		(["right after choosing it", "while it opens"] as const).flatMap((when) => [
			{ how: "/plan", when, ask: (tui: TuiModeFixture) => tui.submit("/plan") },
			{ how: "Shift+Tab", when, ask: (tui: TuiModeFixture) => tui.terminal.sendInput("\x1b[Z") },
		]),
	)("applies $how, asked $when, to a conversation whose branch had switched before", async ({ how, when, ask }) => {
		const harness = await createTuiHarness({ globalSettings: SETTINGS });
		harnesses.push(harness);
		const { session } = harness.startup;
		await session.sessionWriter.appendCustomEntry("shared");
		const shared = session.sessionManager.getLeafId()!;
		// The branch switches later in its log than the conversation the user leaves is long.
		for (let entry = 0; entry < 20; entry++) await session.sessionWriter.appendCustomEntry("abandoned");
		await session.navigateTree(shared, { summarize: false });
		const switched = session.conversationGenerationRevision;
		const ref = session.sessionManager.getSessionRef()!;
		const tui = await harness.startMode({ columns: 100, rows: 30 });
		await tui.submit("/clear");
		await vi.waitFor(() => expect(harness.startup.closed).toBe(true));
		expect(tui.store.state.ordinal).toBeLessThan(switched);

		const moves = holdMoves(harness);
		const { client } = tui.store;
		const send = client.intent.bind(client);
		/** Each intent the TUI sent, with where the TUI was moving then. */
		const sent: Array<[name: string, moving: string | undefined]> = [];
		const asking: Array<Promise<void> | void> = [];
		vi.spyOn(client, "intent").mockImplementation((name: string, input?: Record<string, unknown>, options?) => {
			sent.push([name, tui.store.moving]);
			const answer = send(name, input, options);
			if (name === "switch_session" && when === "right after choosing it") asking.push(ask(tui));
			return answer;
		});
		const resuming = tui.resume(ref);
		await vi.waitFor(() => expect(tui.store.moving).toBe(ref.sessionId));
		if (when === "while it opens") asking.push(ask(tui));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(tui.store.moving).toBe(ref.sessionId);
		// /plan is absolute. Shift+Tab must read the destination's mode before sending a change.
		expect(sent).toEqual([
			["switch_session", undefined],
			...(how === "/plan" && when === "right after choosing it" ? [["set_agent_mode", undefined]] : []),
		]);
		moves.release();
		await Promise.all([resuming, ...asking]);

		const screen = await waitForScreen(tui, "PLAN · READ-ONLY");
		expect(sent).toEqual([
			["switch_session", undefined],
			["set_agent_mode", undefined],
		]);
		if (how === "Shift+Tab") {
			expect(client.intent).toHaveBeenCalledWith(
				"set_agent_mode",
				{ mode: "plan" },
				{ conversation: ref.sessionId },
			);
		}
		expect(screen).not.toContain("moved to another branch");
		expect(harness.connector.conversation.id).toBe(ref.sessionId);
		expect(harness.connector.conversation.session.planningState).toEqual({ mode: "plan", plan: null });
	});

	it("shows a session whose queued input it recovers at startup while that input runs", async () => {
		const harness = await createTuiHarness({
			globalSettings: SETTINGS,
			// Durable input a previous run queued and never delivered.
			startup: {
				seed: async (writer) => {
					await writer.queueHostMessages("steer", [
						{
							role: "custom",
							customType: "test-queued",
							content: "queued before startup",
							display: true,
							timestamp: 0,
						},
					]);
				},
			},
		});
		harnesses.push(harness);
		const reply = held("recovered reply");
		harness.faux.setResponses([reply.step]);

		const tui = await harness.startMode({ columns: 100, rows: 30 });

		await reply.started;
		await waitForScreen(tui, "queued before startup");
		expect(tui.store.phase?.busy).toBe(true);
		reply.release();
		await waitForScreen(tui, "recovered reply");
	});
});

describe.each(["regular", "fullscreen"] as const)("the TUI on its way back from a move, %s mode (#1814)", (tuiMode) => {
	const harnesses: TuiHarness[] = [];

	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
		vi.restoreAllMocks();
	});

	it.each(["/resume", "/clear"] as const)(
		"shows that the host restarts while %s cannot go back yet, then the conversation it left and why",
		async (command) => {
			const lastAnswer = "answer 20.";
			const reason = "Could not open the conversation: the daemon stops";
			const harness = await createTuiHarness({
				globalSettings: SETTINGS,
				whenUnattached: "keep",
				startup: {
					// More than the screen holds.
					seed: async (writer) => {
						for (let turn = 1; turn <= 20; turn++) {
							await writer.appendMessage({ role: "user", content: `question ${turn}.`, timestamp: turn });
							await writer.appendMessage(fauxAssistantMessage(`answer ${turn}.`));
						}
					},
				},
			});
			harnesses.push(harness);
			// A conversation the terminal leaves stays open, as in the daemon.
			const connector = Object.assign(new ResumingConnector(harness.connector, { keepsOpen: true }), {
				hostRestarting: async () => true,
			});
			const tui = await harness.startMode({ tuiMode, columns: 100, rows: 30, connector });
			await waitForScreen(tui, lastAnswer);
			const stored = await harness.storeSession();
			const back = Promise.withResolvers<void>();
			let tries = 0;
			const open = connector.open.bind(connector);
			vi.spyOn(connector, "open").mockImplementation(async (target, options) => {
				if (target.kind !== "session" || target.sessionId !== harness.startup.id)
					throw new Error("the daemon stops");
				tries++;
				if (tries === 1) throw new Error("no daemon yet");
				await back.promise;
				return open(target, options);
			});

			const moving = command === "/clear" ? tui.submit(command) : tui.resume(stored);
			await vi.waitFor(() => expect(tries).toBe(2), { timeout: 5_000 });
			await waitForScreen(tui, "Host restarting", command === "/clear" ? "Starting a new session" : reason);

			back.resolve();
			await moving;
			await waitForScreen(tui, lastAnswer, reason);
			expect(tui.store.conversation).toBe(harness.startup.id);
			expect(await renderedScreen(tui)).not.toContain("Host restarting");
			const written = tui.terminal.getScrollBuffer().join("\n");
			for (const text of [lastAnswer, reason]) expect(written.split(text), text).toHaveLength(2);
			expect(written.indexOf(lastAnswer)).toBeLessThan(written.indexOf(reason));
			expect(written).not.toContain("Host restarting");
		},
	);
});
