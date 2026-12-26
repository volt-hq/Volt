// Regression: https://github.com/volt-hq/Volt/issues/1803
import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { type HostFrame, type LiveItem, REMOTE_CAPABILITIES } from "@hansjm10/volt-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import type { HostedConversation } from "../../../src/core/host/hosted-conversation.ts";
import { localProfile, type Profile, remoteProfile } from "../../../src/core/protocol/profiles.ts";
import { type ServeConnectionOptions, serveConnection } from "../../../src/core/protocol/server/connection.ts";
import { createLoopbackRpcTransportPair } from "../../../src/core/protocol/transport/index.ts";
import { createHostHarness, type HostHarness } from "../host-harness.ts";
import { createTuiHarness, type TuiHarnessOptions, type TuiModeFixture, waitForScreen } from "../tui-harness.ts";

type Notice = Extract<LiveItem, { type: "notice" }>;

const HELLO = { type: "hello", protocol: 1, client: { name: "test", version: "1" }, accepts: { hostRequests: [] } };

/** The last notice a test raises: what did not arrive before it never does. */
const FENCE = "fence";

/** Says one notice of each level, then fails, each naming why the session started. */
function speakAndThrow(volt: ExtensionAPI): void {
	volt.on("session_start", (event, ctx) => {
		ctx.ui.notify(`info ${event.reason}`, "info");
		ctx.ui.notify(`warning ${event.reason}`, "warning");
		ctx.ui.notify(`error ${event.reason}`, "error");
		throw new Error(`thrown ${event.reason}`);
	});
}

/** What `speakAndThrow` says as notices. */
function spoken(reason: string): Array<[string, unknown]> {
	return [
		["info", `info ${reason}`],
		["warning", `warning ${reason}`],
		["error", `error ${reason}`],
		["error", `session_start: thrown ${reason}`],
	];
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
	vi.restoreAllMocks();
});

describe("notices of session_start on the protocol", () => {
	async function start(
		extension: (volt: ExtensionAPI) => void,
	): Promise<{ harness: HostHarness; conversation: HostedConversation }> {
		const harness = await createHostHarness({ extension, extensionMode: "rpc", whenUnattached: "keep" });
		cleanups.push(() => harness.cleanup());
		return { harness, conversation: await harness.openStartup() };
	}

	/** A client that said hello and subscribes when the test does. */
	function greet(
		harness: HostHarness,
		conversation: HostedConversation,
		profile: Profile = localProfile,
		options: ServeConnectionOptions = {},
	) {
		const pair = createLoopbackRpcTransportPair();
		const frames: HostFrame[] = [];
		pair.client.onValue?.((value) => {
			frames.push(value as HostFrame);
		});
		const connection = serveConnection(pair.server, profile, { host: harness.host, conversation, ...options });
		cleanups.push(() => connection.close());
		const send = (frame: object): void => void pair.client.write(frame);
		const live = (subscriptionId: string) =>
			frames.flatMap((frame) => (frame.type === "live" && frame.subscriptionId === subscriptionId ? [frame] : []));
		const items = (subscriptionId: string): Notice[] =>
			live(subscriptionId).flatMap((frame) => frame.items.filter((item) => item.type === "notice"));
		send(HELLO);
		return {
			connection,
			frames,
			send,
			live,
			items,
			notices: (subscriptionId: string) =>
				items(subscriptionId).map((item): [string, unknown] => [item.level, item.message]),
			/** Subscribe from a snapshot; resolves once the host wrote it, and the live reset. */
			async subscribe(subscriptionId: string, to: string, options: { live?: boolean } = {}): Promise<void> {
				send({ type: "subscribe", subscriptionId, conversation: to, after: "snapshot", ...options });
				await vi.waitFor(() => {
					expect(
						frames.some((frame) => frame.type === "snapshot" && frame.subscriptionId === subscriptionId),
					).toBe(true);
					if (options.live !== false) expect(live(subscriptionId).length).toBeGreaterThan(0);
				});
			},
		};
	}

	it.each([
		{ name: "local", stack: true },
		{ name: "remote", stack: false },
	])("reach the first live subscription of a $name client, after its reset", async ({ name, stack }) => {
		const { harness, conversation } = await start(speakAndThrow);
		const profile =
			name === "local"
				? localProfile
				: remoteProfile({
						grant: { schemaVersion: 1, revision: 1, capabilities: [...REMOTE_CAPABILITIES] },
						redaction: { workspacePath: conversation.cwd },
						bound: conversation.id,
					});
		const peer = greet(harness, conversation, profile);
		await peer.connection.ready;

		// A subscription without the live lane shows no notices, and takes none.
		await peer.subscribe("log", conversation.id, { live: false });
		await peer.subscribe("shown", conversation.id);
		conversation.liveState.notice("info", FENCE);
		await vi.waitFor(() => expect(peer.notices("shown")).toContainEqual(["info", FENCE]));

		expect(peer.notices("shown")).toEqual([...spoken("startup"), ["info", FENCE]]);
		expect(peer.live("log")).toEqual([]);
		const [reset] = peer.live("shown");
		expect(reset).toMatchObject({ seq: 1, reset: true });
		expect(reset?.items.some((item) => item.type === "notice")).toBe(false);
		const thrown = peer.items("shown")[3];
		expect(thrown?.source).toBe("test-extension");
		if (stack) expect(thrown?.detail).toMatch(/thrown startup\n\s+at /);
		else expect(thrown).not.toHaveProperty("detail");
	});

	it("keep the newest 20, and do not hold up the start", async () => {
		const { harness, conversation } = await start((volt) => {
			volt.on("session_start", (_event, ctx) => {
				for (let number = 1; number <= 25; number++) ctx.ui.notify(`notice ${number}`);
			});
		});
		const peer = greet(harness, conversation);
		await peer.connection.ready;
		await peer.subscribe("shown", conversation.id);
		conversation.liveState.notice("info", FENCE);
		await vi.waitFor(() => expect(peer.notices("shown")).toContainEqual(["info", FENCE]));
		expect(peer.items("shown").map((item) => item.message)).toEqual([
			...Array.from({ length: 20 }, (_, index) => `notice ${index + 6}`),
			FENCE,
		]);
	});

	it("stay with their conversation when the client moves on before it subscribed", async () => {
		const { harness, conversation } = await start(speakAndThrow);
		const peer = greet(harness, conversation);
		peer.send({ type: "new_session", intentId: "move" });
		await vi.waitFor(() => expect(peer.frames.some((frame) => frame.type === "accepted")).toBe(true));
		const target = peer.connection.conversation;
		if (!target || target === conversation) throw new Error("The client did not move");
		expect(harness.events.map((event) => "reason" in event && event.reason)).toEqual(
			expect.arrayContaining(["startup", "new"]),
		);

		await peer.subscribe("shown", target.id);
		target.liveState.notice("info", FENCE);
		await vi.waitFor(() => expect(peer.notices("shown")).toContainEqual(["info", FENCE]));
		expect(peer.notices("shown")).toEqual([...spoken("new"), ["info", FENCE]]);
	});

	it("reach no client that attached later, and no client twice", async () => {
		const { harness, conversation } = await start(speakAndThrow);
		const first = greet(harness, conversation);
		await first.connection.ready;
		await first.subscribe("first", conversation.id);
		await vi.waitFor(() => expect(first.notices("first")).toEqual(spoken("startup")));

		const second = greet(harness, conversation, localProfile, { anchor: false });
		await second.connection.ready;
		await second.subscribe("late", conversation.id);
		first.send({ type: "unsubscribe", subscriptionId: "first" });
		await first.subscribe("again", conversation.id);
		conversation.liveState.notice("info", FENCE);
		await vi.waitFor(() => {
			expect(second.notices("late")).toContainEqual(["info", FENCE]);
			expect(first.notices("again")).toContainEqual(["info", FENCE]);
		});
		expect(second.notices("late")).toEqual([["info", FENCE]]);
		expect(first.notices("again")).toEqual([["info", FENCE]]);
	});
});

describe.each(["regular", "fullscreen"] as const)("notices of session_start in the terminal, %s mode", (tuiMode) => {
	async function startTerminal(options: Pick<TuiHarnessOptions, "extension" | "startup"> = {}, rows = 100) {
		const harness = await createTuiHarness({
			globalSettings: { theme: "dark", lsp: { enabled: false } },
			...options,
		});
		cleanups.push(() => harness.cleanup());
		return { harness, tui: await harness.startMode({ tuiMode, columns: 200, rows }) };
	}

	/**
	 * Wait until the chat shows what `speakAndThrow` says, once each, in order,
	 * with the error's stack below it; resolves the visible rows, joined.
	 */
	async function expectSpoken(tui: TuiModeFixture, reason: string): Promise<string> {
		const texts = [
			`info ${reason}`,
			`warning ${reason}`,
			`error ${reason}`,
			`Extension "test-extension" error: session_start: thrown ${reason}`,
		];
		const shown = await waitForScreen(tui, ...texts);
		for (const text of texts) expect(shown.split(text), text).toHaveLength(2);
		const rows = shown.split("\n");
		const places = texts.map((text) => rows.findIndex((row) => row.includes(text)));
		expect(places).toEqual(places.toSorted((a, b) => a - b));
		expect(rows[places[3]! + 1]).toMatch(/^\s+at /);
		return shown;
	}

	it("show at start, and after /reload, /clear and /resume", async () => {
		const { harness, tui } = await startTerminal({ extension: speakAndThrow });
		await expectSpoken(tui, "startup");

		await tui.submit("/reload");
		await waitForScreen(tui, "Reloaded keybindings");
		await expectSpoken(tui, "reload");

		await tui.submit("/clear");
		await waitForScreen(tui, "New session started");
		await expectSpoken(tui, "new");

		expect(await tui.resume(await harness.storeSession())).toMatchObject({ cancelled: false });
		await expectSpoken(tui, "resume");
	});

	it("show below the history when the terminal starts on a session that fills it", async () => {
		const rows = 50;
		const { tui } = await startTerminal(
			{
				extension: speakAndThrow,
				startup: {
					seed: async (writer) => {
						for (let turn = 1; turn <= rows; turn++) {
							await writer.appendMessage({ role: "user", content: `question ${turn}.`, timestamp: Date.now() });
							await writer.appendMessage(fauxAssistantMessage(`answer ${turn}.`));
						}
					},
				},
			},
			rows,
		);
		const shown = await expectSpoken(tui, "startup");
		expect(shown).not.toContain("question 1.");
		expect(shown).toContain(`answer ${rows}.`);
		expect(shown.indexOf(`answer ${rows}.`)).toBeLessThan(shown.indexOf("info startup"));
	});

	it("show with the reload's own error when it fails", async () => {
		const { harness, tui } = await startTerminal();
		const { session } = harness.startup;
		vi.spyOn(session, "reload").mockImplementation(async () => {
			session.liveState.notice("warning", "said while reloading", "test-extension");
			throw new Error("the reload broke");
		});
		await tui.submit("/reload");
		const shown = await waitForScreen(tui, "said while reloading", "Reload failed: the reload broke");
		expect(shown.split("said while reloading")).toHaveLength(2);
		expect(shown.indexOf("said while reloading")).toBeLessThan(shown.indexOf("Reload failed: the reload broke"));
	});
});
