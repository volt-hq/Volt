/**
 * Searching in `/resume` and `volt -r` (#1839): the sessions that hold what is
 * typed are listed, by where they hold it, and the first one is selected. Only
 * where none does do letters scattered over a session's text count.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setKeybindings } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionSelectorItem } from "../../../src/cli/session-picker.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { initTheme } from "../../../src/core/theme/runtime.ts";
import {
	SessionSelectorComponent,
	type SessionSelectorItem,
} from "../../../src/modes/interactive/components/session-selector.ts";

const DOWN = "\x1b[B";
const ENTER = "\r";
const TAB = "\t";
const BACKSPACE = "\x7f";
const CTRL_S = "\x13";
const CTRL_U = "\x15";
const CTRL_W = "\x17";

/** The folder is searched too, so it is a fixed one: a random name could hold what a test types. */
const CWD = resolve("/workspace/project");
const JOBS = Array.from({ length: 14 }, (_, index) => `job ${String(index + 1).padStart(2, "0")}`);

interface Stored {
	readonly name?: string;
	readonly messages?: readonly string[];
	readonly cwd?: string;
	readonly id?: string;
}

interface Row {
	readonly title: string;
	readonly selected: boolean;
}

type Search = (query: string) => Promise<SessionSelectorItem[]>;

const roots: string[] = [];

/** Store sessions a minute apart, the oldest first, under IDs that begin alike and hold `03`. */
async function store(...sessions: readonly Stored[]): Promise<string> {
	const root = mkdtempSync(join(tmpdir(), "volt-1839-"));
	roots.push(root);
	const sessionDir = join(root, "sessions");
	for (const [index, { name, messages = ["hello there"], cwd = CWD, id }] of sessions.entries()) {
		const manager = await SessionManager.create(cwd, sessionDir, {
			id: id ?? `019b5e03-0000-7000-8000-${String(index).padStart(12, "0")}`,
		});
		try {
			if (name !== undefined) await manager.logWriter.appendSessionInfo(name);
			const timestamp = Date.UTC(2026, 0, 1, 0, index);
			for (const content of messages) await manager.logWriter.appendMessage({ role: "user", content, timestamp });
		} finally {
			await manager.closePersistence();
		}
	}
	return sessionDir;
}

const storeJobs = (): Promise<string> => store(...JOBS.map((name) => ({ name })));

/** What the full search of the folder's sessions lists: a session's name, else its first message. */
async function found(sessionDir: string, query: string): Promise<string[]> {
	return (await SessionManager.search(CWD, query, sessionDir)).map((info) => info.name ?? info.firstMessage);
}

/** The picker as `volt -r` opens it on a store. `search` answers in place of the store's search. */
class Picker {
	readonly opened: string[] = [];
	private readonly selector: SessionSelectorComponent;
	private loading = 0;
	private answered: string | undefined;

	constructor(sessionDir: string, options: { search?: Search; keybindings?: KeybindingsManager } = {}) {
		const keybindings = options.keybindings ?? new KeybindingsManager();
		setKeybindings(keybindings);
		const { search } = options;
		const items = async (infos: ReturnType<typeof SessionManager.list>) => (await infos).map(sessionSelectorItem);
		const loader =
			(list: () => Promise<SessionSelectorItem[]>, find: Search) =>
			async (_onProgress?: unknown, query?: string): Promise<SessionSelectorItem[]> => {
				this.loading++;
				try {
					const sessions = await (query ? (search ?? find)(query) : list());
					if (query) this.answered = query;
					return sessions;
				} finally {
					this.loading--;
				}
			};
		this.selector = new SessionSelectorComponent(
			loader(
				() => items(SessionManager.list(CWD, sessionDir)),
				(query) => items(SessionManager.search(CWD, query, sessionDir)),
			),
			loader(
				() => items(SessionManager.listAll(sessionDir)),
				(query) => items(SessionManager.searchAll(query, sessionDir)),
			),
			(session) => this.opened.push(session.name ?? session.firstMessage),
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		this.selector.showEntries(20);
	}

	/** Until the list being loaded is shown. */
	async loaded(): Promise<this> {
		await vi.waitFor(() => expect(this.loading).toBe(0), { timeout: 10_000 });
		await new Promise<void>((done) => setImmediate(done));
		return this;
	}

	/** Until the full search for the typed text is shown. */
	async searched(): Promise<this> {
		const query = this.selector.getSessionList().getSearchQuery();
		await vi.waitFor(() => expect(this.answered).toBe(query), { timeout: 10_000 });
		return this.loaded();
	}

	press(...keys: readonly string[]): this {
		for (const key of keys) this.selector.handleInput(key);
		return this;
	}

	type(text: string): this {
		this.answered = undefined;
		return this.press(...text);
	}

	/** The listed sessions, read off the screen: each row ends with its message count and its age. */
	rows(): Row[] {
		return this.selector
			.render(160)
			.lines.map((line) => line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trimEnd())
			.filter((line) => / \d+ (?:now|\d+(?:mo|[mhdwy]))$/.test(line))
			.map((line) => ({ title: line.slice(2).split(/\s{2,}/)[0]!, selected: line.startsWith("›") }));
	}

	titles(): string[] {
		return this.rows().map((row) => row.title);
	}
}

const only = (title: string): Row[] => [{ title, selected: true }];

describe("searching in the session picker (#1839)", () => {
	beforeAll(() => initTheme("dark"));

	beforeEach(() => setKeybindings(new KeybindingsManager()));

	afterEach(() => {
		for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	});

	it("lists only the session whose name is typed, and selects it", async () => {
		const sessionDir = await storeJobs();
		for (const name of JOBS) expect(await found(sessionDir, name)).toEqual([name]);

		const picker = await new Picker(sessionDir).loaded();
		expect(picker.titles()).toEqual([...JOBS].reverse());
		for (const name of JOBS) expect(picker.press(CTRL_U).type(name).rows()).toEqual(only(name));

		picker.press(CTRL_U).type("job 03");
		expect((await picker.searched()).rows()).toEqual(only("job 03"));
	});

	it("lists only the session one of whose messages holds the word, whichever message it is", async () => {
		const sessionDir = await store(
			{ name: "kitchen", messages: ["hello there", "look at the zebrafish table"] },
			{ name: "scattered", messages: ["a zebra lives in a fish tank"] },
			{ name: "other" },
		);
		const picker = await new Picker(sessionDir).loaded();
		expect((await picker.type("zebrafish").searched()).rows()).toEqual(only("kitchen"));
	});

	it("orders by name, then messages, then folder, whatever the dates and the kind of word", async () => {
		const sessionDir = await store(
			{ name: "nine odd ends and needles" },
			{ name: "message", messages: ["not every deed ends well", "a needle"] },
			{ name: "folder", cwd: resolve("/workspace/needle") },
		);
		const picker = (await new Picker(sessionDir).loaded()).press(TAB);
		await picker.loaded();
		expect((await picker.type("needle").searched()).titles()).toEqual([
			"nine odd ends and needles",
			"message",
			"folder",
		]);
	});

	it("orders within a field by whole word, start of a word, inside a word, and then by date", async () => {
		const sessionDir = await store(
			{ name: "older whole", messages: ["not before the end of it, on the net"] },
			{ name: "whole", messages: ["cabinets, then networks, and then a net/work"] },
			{ name: "start", messages: ["cabinets of networks"] },
			{ name: "inside", messages: ["cabinets"] },
		);
		expect(await found(sessionDir, "net")).toEqual(["whole", "older whole", "start", "inside"]);
	});

	it("puts a name that holds all words in their order before one that has them the other way round", async () => {
		const sessionDir = await store({ name: "fix the login page" }, { name: "login fix" });
		expect(await found(sessionDir, "fix login")).toEqual(["fix the login page", "login fix"]);
		expect(await found(sessionDir, "login fix")).toEqual(["login fix", "fix the login page"]);
	});

	it("lists for a word that no session holds the ones that have its letters in order, their IDs aside", async () => {
		const sessionDir = await store(
			{ messages: ["the face card is done"] },
			{ messages: ["hello there"], id: "019cfac0-d000-7000-8000-000000000001" },
		);
		const picker = await new Picker(sessionDir).loaded();
		expect(picker.type("facd").rows()).toEqual(only("the face card is done"));
		expect((await picker.searched()).rows()).toEqual(only("the face card is done"));
	});

	it("puts the sessions that hold one of two words first when no session holds the other", async () => {
		const sessionDir = await store(
			{ name: "older", messages: ["look, the face card is done, and long after it came the kernel"] },
			{ name: "newer", messages: ["keen ribbon elk, face card done"] },
		);
		const picker = await new Picker(sessionDir).loaded();
		expect((await picker.type("kernel facd").searched()).titles()).toEqual(["older", "newer"]);
	});

	it("finds a session by the first 8 or more characters of its ID, and by no other part of it", async () => {
		const sessionDir = await store(...JOBS.map((name) => ({ name })), {
			name: "by its id",
			id: "FEEDC0DE-0000-7000-8000-000000000003",
		});
		expect(await found(sessionDir, "03")).toEqual(["job 03"]);
		for (const typed of ["feedc0de", "FEEDC0DE", "feedc0de-0000"]) {
			expect(await found(sessionDir, typed)).toEqual(["by its id"]);
		}
		for (const typed of ["feedc0d", "eedc0de-", "000000000003"]) expect(await found(sessionDir, typed)).toEqual([]);

		const without = await store({ name: "one" }, { name: "two" });
		expect(await found(without, "03")).toEqual([]);
		expect((await new Picker(without).loaded()).type("03").rows()).toEqual([]);
	});

	it("selects the first row when the text changes, and Enter opens it", async () => {
		const sessionDir = await storeJobs();
		const picker = await new Picker(sessionDir).loaded();
		picker.press(DOWN, DOWN, DOWN).type("job 03").press(ENTER);
		expect(picker.opened).toEqual(["job 03"]);

		// The same after an answer, whose rows no longer fit the text once it changes.
		await picker.press(CTRL_U).type("job").searched();
		picker.press(DOWN, DOWN, DOWN);
		expect(picker.rows()[3]).toEqual({ title: "job 11", selected: true });
		expect(picker.type(" 1").rows()[0]).toEqual({ title: "job 14", selected: true });
		expect((await picker.searched()).rows()[0]).toEqual({ title: "job 14", selected: true });
	});

	it("still looks for a text in quotes as it is", async () => {
		const sessionDir = await storeJobs();
		const picker = await new Picker(sessionDir).loaded();
		expect(picker.type('"job 03"').rows()).toEqual(only("job 03"));
		expect((await picker.searched()).rows()).toEqual(only("job 03"));
	});

	it("lists the same sessions in every sort mode, and in Recent the newest first", async () => {
		const sessionDir = await store(
			{ name: "needle in the name" },
			{ name: "message", messages: ["a needle"] },
			{ name: "folder", cwd: resolve("/workspace/needle") },
			{ name: "scattered", messages: ["not every deed ends well"] },
		);
		const byRelevance = ["needle in the name", "message", "folder"];
		const picker = (await new Picker(sessionDir).loaded()).press(TAB);
		await picker.loaded();
		const inEverySortMode = () => {
			// Threaded, Recent, relevance, and Threaded again.
			expect(picker.titles()).toEqual(byRelevance);
			expect(picker.press(CTRL_S).titles()).toEqual([...byRelevance].reverse());
			expect(picker.press(CTRL_S).titles()).toEqual(byRelevance);
			expect(picker.press(CTRL_S).titles()).toEqual(byRelevance);
		};
		picker.type("needle");
		inEverySortMode();
		await picker.searched();
		inEverySortMode();
	});

	it("follows the same rule in the list it shows before the full search answers", async () => {
		const sessionDir = await storeJobs();
		const answers = new Map<string, () => void>();
		const picker = await new Picker(sessionDir, {
			search: async (query) => {
				await new Promise<void>((answer) => answers.set(query, answer));
				return (await SessionManager.search(CWD, query, sessionDir)).map(sessionSelectorItem);
			},
		}).loaded();
		const answer = async (query: string) => {
			await vi.waitFor(() => expect(answers.has(query)).toBe(true), { timeout: 10_000 });
			answers.get(query)!();
			answers.delete(query);
			await picker.searched();
		};

		expect(picker.type("job 03").rows()).toEqual(only("job 03"));
		picker.press(CTRL_U).type("job");
		await answer("job");
		expect(picker.titles()).toHaveLength(14);
		expect(picker.type(" 03").rows()).toEqual(only("job 03"));
		await answer("job 03");
		expect(picker.rows()).toEqual(only("job 03"));
		expect(picker.press(BACKSPACE, BACKSPACE, BACKSPACE).titles()).toHaveLength(14);

		// The All list was never loaded: what is typed there filters the rows that are shown.
		await answer("job");
		expect(picker.press(TAB).type(" 03").rows()).toEqual(only("job 03"));
		await answer("job 03");
	});

	it("searches again when the key that deletes on an empty search edits the text", async () => {
		const sessionDir = await storeJobs();
		const picker = await new Picker(sessionDir, {
			keybindings: new KeybindingsManager({ "app.session.deleteNoninvasive": "ctrl+w" }),
		}).loaded();
		await picker.type("job 03").searched();
		expect(picker.press(CTRL_W).titles()).toHaveLength(14);
	});
});
