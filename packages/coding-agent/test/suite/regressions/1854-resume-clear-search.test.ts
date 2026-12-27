/**
 * Clearing a search in `/resume` and `volt -r` (#1854): with nothing typed, the
 * picker lists every conversation of the scope it shows, and loads that list
 * when it is not there yet or could not be loaded.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setKeybindings, type TuiMode } from "@hansjm10/volt-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { selectSession } from "../../../src/cli/session-picker.ts";
import { ENV_AGENT_DIR } from "../../../src/config.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import type { LogWriter } from "../../../src/core/session-writer.ts";
import { initTheme } from "../../../src/core/theme/runtime.ts";
import { type TerminalView, views } from "../../../src/modes/interactive/terminal-view.ts";
import { createTuiHarness } from "../tui-harness.ts";

const ENTER = "\r";
const TAB = "\t";
const CTRL_D = "\x04";
const CTRL_E = "\x05";
const CTRL_R = "\x1b[114;5u";
const CTRL_U = "\x15";

const SIZE = { columns: 110, rows: 40 };
const SETTINGS = {
	theme: "dark",
	quietStartup: true,
	lsp: { enabled: false },
	compaction: { enabled: false },
	retry: { enabled: false },
};

/** What the conversations' messages say, the oldest first: `orchard` alone is in another folder. */
const MESSAGES = { zebra: "a harbor at night", lantern: "two harbors", orchard: "the harbor again" };
type Name = keyof typeof MESSAGES;
const HERE = ["lantern", "zebra"];
const EVERYWHERE = ["orchard", ...HERE];

/** The store's own loaders, which both surfaces reach in this process and a test counts, holds or fails. */
const LOADERS = { list: SessionManager.list, listAll: SessionManager.listAll, searchAll: SessionManager.searchAll };
type Loader = keyof typeof LOADERS;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "volt-1854-"));
	cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
}

async function write(writer: LogWriter, name: Name): Promise<void> {
	const timestamp = Date.UTC(2026, 0, 1, 0, Object.keys(MESSAGES).indexOf(name));
	await writer.appendMessage({ role: "user", content: MESSAGES[name], timestamp });
	await writer.appendSessionInfo(name);
}

async function store(sessionDir: string, cwd: string, name: Name): Promise<void> {
	const manager = await SessionManager.create(cwd, sessionDir);
	try {
		await write(manager.logWriter, name);
	} finally {
		await manager.closePersistence();
	}
}

/** The picker on a terminal, over a store with the three conversations. */
class Picker {
	/** Open the picker. */
	readonly open: () => void;
	/** Ask the program that loads the lists for something else: it was asked for every list before that by then. */
	readonly roundTrip: () => Promise<unknown>;
	private readonly terminal: VirtualTerminal;

	constructor(terminal: VirtualTerminal, open: () => void, roundTrip: () => Promise<unknown>) {
		this.terminal = terminal;
		this.open = open;
		this.roundTrip = roundTrip;
	}

	press(...keys: readonly string[]): void {
		for (const key of keys) this.terminal.sendInput(key);
	}

	async screen(): Promise<string> {
		await this.terminal.waitForRender();
		return this.terminal.getViewport().join("\n");
	}

	async waitFor(...texts: readonly string[]): Promise<void> {
		await vi.waitFor(async () => {
			const screen = await this.screen();
			for (const text of texts) expect(screen).toContain(text);
		});
	}

	/** Until the picker shows `scope`, loads nothing, and lists exactly `names`, in this order. */
	async lists(scope: "Current Folder" | "All", names: readonly string[]): Promise<void> {
		await vi.waitFor(async () => {
			const screen = await this.screen();
			expect(screen).toContain(`Resume Session (${scope})`);
			expect(screen).not.toContain("Loading");
			expect(listed(screen)).toEqual(names);
			expect(screen.includes("No sessions")).toBe(names.length === 0);
		});
	}
}

/** The names of the conversations on the screen: such a row ends with a message count and an age. */
function listed(screen: string): string[] {
	return screen.split("\n").flatMap((row) => /^[› ] (\S+) .* \d+ (?:now|\d+(?:mo|[mhdwy]))\s*$/.exec(row)?.[1] ?? []);
}

/** `/resume` in a conversation that is `zebra`. */
async function startResume(tuiMode: TuiMode): Promise<Picker> {
	const harness = await createTuiHarness({
		globalSettings: SETTINGS,
		startup: { seed: (writer) => write(writer, "zebra") },
	});
	cleanups.push(() => harness.cleanup());
	await store(harness.sessionDir, harness.startup.cwd, "lantern");
	await store(harness.sessionDir, temporaryDirectory(), "orchard");
	const tui = await harness.startMode({ tuiMode, ...SIZE });
	return new Picker(
		tui.terminal,
		() => {
			tui.terminal.sendInput("/resume");
			tui.terminal.sendInput(ENTER);
		},
		() => tui.store.client.query("conversation_info"),
	);
}

/** The picker of `volt -r`, with the loaders `cli/tui-startup.ts` gives it. */
async function startVoltR(): Promise<Picker> {
	const agentDir = temporaryDirectory();
	const cwd = temporaryDirectory();
	const sessionDir = join(agentDir, "sessions");
	vi.stubEnv(ENV_AGENT_DIR, agentDir);
	initTheme("dark");
	await store(sessionDir, cwd, "zebra");
	await store(sessionDir, cwd, "lantern");
	await store(sessionDir, temporaryDirectory(), "orchard");
	const terminal = new VirtualTerminal(SIZE.columns, SIZE.rows);
	const disconnect = new AbortController();
	const view: TerminalView = {
		terminal,
		env: process.env,
		disconnected: disconnect.signal,
		finished: Promise.resolve(),
		finish: () => {},
		foreground: async () => "not started",
	};
	return new Picker(
		terminal,
		() => {
			const selected = views.run(view, () =>
				selectSession(
					(onProgress, query) =>
						query
							? SessionManager.search(cwd, query, sessionDir)
							: SessionManager.list(cwd, sessionDir, onProgress),
					(onProgress, query) =>
						query ? SessionManager.searchAll(query, sessionDir) : SessionManager.listAll(sessionDir, onProgress),
					join(agentDir, "scratch"),
					cwd,
				),
			);
			cleanups.push(async () => {
				disconnect.abort();
				await selected;
				setKeybindings(new KeybindingsManager());
			});
		},
		// The picker calls the loaders itself, as a key is pressed.
		async () => {},
	);
}

const spied = (loader: Loader) => vi.spyOn(SessionManager, loader);

function failNext(loader: Loader, reason: string): void {
	spied(loader).mockRejectedValueOnce(new Error(reason));
}

/** Hold the next call of `loader` until the returned function is called. */
function holdNext(loader: Loader): () => void {
	const held = Promise.withResolvers<void>();
	const load = LOADERS[loader] as (...args: unknown[]) => ReturnType<typeof SessionManager.list>;
	spied(loader).mockImplementationOnce(async (...args: unknown[]) => {
		await held.promise;
		return load(...args);
	});
	cleanups.push(held.resolve);
	return held.resolve;
}

describe.each([
	{ surface: "/resume in regular mode", start: () => startResume("regular") },
	{ surface: "/resume in fullscreen mode", start: () => startResume("fullscreen") },
	{ surface: "volt -r", start: startVoltR },
])("clearing a search in $surface (#1854)", ({ start }) => {
	/** The picker once it lists the conversations of the current folder. */
	async function opened(): Promise<Picker> {
		const picker = await start();
		picker.open();
		await picker.lists("Current Folder", HERE);
		return picker;
	}

	it.each([
		{ word: "orchard", found: ["orchard"] },
		{ word: "qqxxqq", found: [] },
	])("lists all conversations after a search under All for $word", async ({ word, found }) => {
		const picker = await opened();
		picker.press(...word);
		await picker.waitFor("Press Tab to view all");
		picker.press(TAB);
		await picker.lists("All", found);
		picker.press(CTRL_U);
		await picker.lists("All", EVERYWHERE);
	});

	it("lists all conversations when the text is deleted before the search starts", async () => {
		const searchAll = spied("searchAll");
		const picker = await opened();
		picker.press(..."orchard", TAB, CTRL_U);
		await picker.lists("All", EVERYWHERE);
		expect(searchAll).not.toHaveBeenCalled();
	});

	it("lists all conversations when the text is deleted before the search has answered", async () => {
		const picker = await opened();
		const release = holdNext("searchAll");
		const searchAll = spied("searchAll");
		picker.press(..."orchard", TAB);
		await vi.waitFor(() => expect(searchAll).toHaveBeenCalledOnce());
		picker.press(CTRL_U);
		release();
		expect(await searchAll.mock.results[0]!.value).toHaveLength(1);
		await picker.roundTrip();
		await picker.lists("All", EVERYWHERE);
	});

	it("says Loading for as long as the list is being loaded", async () => {
		const picker = await opened();
		const release = holdNext("listAll");
		picker.press(..."orchard", TAB, CTRL_U);
		await picker.waitFor("Resume Session (All)", "Loading");
		picker.press(TAB);
		await picker.lists("Current Folder", HERE);
		picker.press(TAB);
		await picker.waitFor("Resume Session (All)", "Loading");
		release();
		await picker.lists("All", EVERYWHERE);
	});

	it("says why the list could not be loaded, and loads it again at the next clearing", async () => {
		const picker = await opened();
		const listAll = spied("listAll");
		const reasons = ["the disk is gone", "the disk is still gone"];
		for (const reason of reasons) failNext("listAll", reason);
		for (const [index, reason] of reasons.entries()) {
			picker.press(..."orchard");
			if (index === 0) picker.press(TAB);
			picker.press(CTRL_U);
			await picker.waitFor("Resume Session (All)", `Failed to load sessions: ${reason}`);
			expect(await picker.screen()).not.toContain("Loading");
			expect(listAll).toHaveBeenCalledTimes(index + 1);
		}
		picker.press(..."orchard", CTRL_U);
		await picker.lists("All", EVERYWHERE);
		expect(listAll).toHaveBeenCalledTimes(3);
	});

	it("loads the current folder again at Tab when that failed, and shows no other folder meanwhile", async () => {
		const picker = await start();
		const list = spied("list");
		failNext("list", "the disk is gone");
		picker.open();
		await picker.waitFor("Resume Session (Current Folder)", "Failed to load sessions: the disk is gone");
		picker.press(TAB);
		await picker.lists("All", EVERYWHERE);
		const release = holdNext("list");
		picker.press(TAB);
		await picker.waitFor("Resume Session (Current Folder)", "Loading");
		expect(listed(await picker.screen())).toEqual([]);
		release();
		await picker.lists("Current Folder", HERE);
		expect(list).toHaveBeenCalledTimes(2);
	});

	it("loads the current folder again when a search there is cleared after that failed", async () => {
		const picker = await start();
		failNext("list", "the disk is gone");
		picker.open();
		await picker.waitFor("Failed to load sessions: the disk is gone");
		picker.press(..."zebra", CTRL_U);
		await picker.lists("Current Folder", HERE);
	});

	it("loads each list once, whatever is typed, cleared and switched after that", async () => {
		const list = spied("list");
		const listAll = spied("listAll");
		const picker = await start();
		list.mockClear();
		picker.open();
		await picker.lists("Current Folder", HERE);
		picker.press(..."orchard", TAB, CTRL_U);
		await picker.lists("All", EVERYWHERE);
		picker.press(TAB);
		await picker.lists("Current Folder", HERE);
		picker.press(..."zebra", CTRL_U, TAB, ..."zebra", CTRL_U);
		await picker.roundTrip();
		await picker.lists("All", EVERYWHERE);
		expect(list).toHaveBeenCalledOnce();
		expect(listAll).toHaveBeenCalledOnce();
	});

	it("starts no second load while the list is being loaded", async () => {
		const picker = await opened();
		const listAll = spied("listAll");
		const release = holdNext("listAll");
		picker.press(TAB);
		await vi.waitFor(() => expect(listAll).toHaveBeenCalledOnce());
		picker.press(..."orchard", CTRL_U, TAB, TAB);
		await picker.waitFor("Resume Session (All)", "Loading");
		release();
		await picker.roundTrip();
		await picker.lists("All", EVERYWHERE);
		expect(listAll).toHaveBeenCalledOnce();
	});

	it("still searches the other scope at Tab while text is typed, and lists what the search answers", async () => {
		const picker = await opened();
		const listAll = spied("listAll");
		// The whole word comes before the start of one, and the newer before the older.
		picker.press(..."harbor");
		await picker.lists("Current Folder", ["zebra", "lantern"]);
		picker.press(TAB);
		await picker.lists("All", ["orchard", "zebra", "lantern"]);
		picker.press(TAB);
		await picker.lists("Current Folder", ["zebra", "lantern"]);
		expect(listAll).not.toHaveBeenCalled();
		picker.press(TAB, CTRL_U);
		await picker.lists("All", EVERYWHERE);
		expect(listAll).toHaveBeenCalledOnce();
	});

	it("lists all others after one was deleted during a search under All", async () => {
		const picker = await opened();
		picker.press(..."lantern", TAB);
		await picker.lists("All", ["lantern"]);
		picker.press(CTRL_D);
		await picker.waitFor("Delete session?");
		picker.press(ENTER);
		await picker.lists("All", []);
		picker.press(CTRL_U);
		await picker.lists("All", ["orchard", "zebra"]);
	});
});

it.each(["regular", "fullscreen"] as const)(
	"lists all conversations after one was renamed during a search under All in /resume in %s mode (#1854)",
	async (tuiMode) => {
		const picker = await startResume(tuiMode);
		picker.open();
		await picker.lists("Current Folder", HERE);
		picker.press(..."lantern", TAB);
		await picker.lists("All", ["lantern"]);
		picker.press(CTRL_R);
		await picker.waitFor("Rename Session");
		picker.press(CTRL_E, ..."-two", ENTER);
		await picker.lists("All", ["lantern-two"]);
		picker.press(CTRL_U);
		await picker.lists("All", ["orchard", "lantern-two", "zebra"]);
	},
);
