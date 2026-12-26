import { join, sep } from "node:path";
import { setKeybindings, visibleWidth } from "@hansjm10/volt-tui";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sessionSelectorItem } from "../../../src/cli/session-picker.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import type { SessionInfo } from "../../../src/core/session-manager.ts";
import { initTheme } from "../../../src/core/theme/runtime.ts";
import { SessionSelectorComponent } from "../../../src/modes/interactive/components/session-selector.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";

const TAB = "\t";
const CTRL_P = "\x10";

const STORE = join(sep, "store", "of", "sessions");
/** 80 columns. */
const LONG_FOLDER = join(
	sep,
	"work",
	"volt-workspace",
	"volt-boards.runs",
	"42",
	"checkout",
	"packages",
	"coding-agent",
	"lastfold",
);
/** 45 columns, alike up to the number. */
const FIRST_NAME = "test closed conversation 1 about folder paths";
const SECOND_NAME = "test closed conversation 2 about folder paths";

interface StoredSession {
	name?: string;
	firstMessage?: string;
	cwd: string;
	/** The index of the session it was started from. */
	parent?: number;
}

/** A picker of the sessions, listed in the given order, each of 12 messages and an hour old. */
async function openPicker(sessions: StoredSession[]) {
	const now = Date.now();
	const ref = (index: number): SessionInfo["ref"] => ({
		sessionDirectory: STORE,
		storeId: "store",
		sessionId: `session-${index}`,
		sessionGeneration: "1",
	});
	const items = sessions.map(({ parent, firstMessage = "hello", ...session }, index) =>
		sessionSelectorItem({
			...session,
			firstMessage,
			ref: ref(index),
			id: `session-${index}`,
			...(parent === undefined ? {} : { parentSessionRef: ref(parent) }),
			created: new Date(0),
			modified: new Date(now - 90 * 60_000 - index),
			messageCount: 12,
		}),
	);
	const picker = new SessionSelectorComponent(
		async () => items,
		async () => items,
		() => {},
		() => {},
		() => {},
		() => {},
		{ keybindings: new KeybindingsManager() },
	);
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
	await flush();
	return {
		press: async (key: string) => {
			picker.getSessionList().handleInput(key);
			await flush();
		},
		/** The rows of the sessions, which stand above a blank line and the border. */
		rows: (width = 80) =>
			picker
				.render(width)
				.lines.slice(-2 - items.length, -2)
				.map(stripAnsi),
	};
}

async function openAll(sessions: StoredSession[]) {
	const picker = await openPicker(sessions);
	await picker.press(TAB);
	return picker;
}

describe("session picker with long folder paths (#1860)", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("shares the row between a long name and a long path, cut from its start", async () => {
		expect(visibleWidth(LONG_FOLDER)).toBe(80);
		const picker = await openAll([
			{ name: FIRST_NAME, cwd: LONG_FOLDER },
			{ name: SECOND_NAME, cwd: LONG_FOLDER },
			{ firstMessage: "please look at the closed conversation of yesterday", cwd: LONG_FOLDER },
			{ name: "a name of exactly thirty wide!", cwd: LONG_FOLDER },
		]);

		expect(picker.rows()).toEqual([
			`› ${FIRST_NAME.slice(0, 34)}…  …${LONG_FOLDER.slice(-34)} 12 1h`,
			`  ${SECOND_NAME.slice(0, 34)}…  …${LONG_FOLDER.slice(-34)} 12 1h`,
			`  please look at the closed conversa…  …${LONG_FOLDER.slice(-34)} 12 1h`,
			`  a name of exactly thirty wide!  …${LONG_FOLDER.slice(-39)} 12 1h`,
		]);
	});

	it("shows name and path whole where both fit", async () => {
		// The last three fill the 70 columns that name and path share.
		const shortFolder = join(sep, "work", "lastfold");
		const halfFolder = join(sep, "work", "volt", "packages", "ai", "src", "lastfold");
		const wideFolder = join(sep, "work", "volt-workspace", "volt-boards.runs", "42", "checkout", "lastfold");
		const picker = await openAll([
			{ name: "short", cwd: shortFolder },
			{ name: "a name as wide as the half it keeps", cwd: halfFolder },
			{ name: "a dozen wide", cwd: wideFolder },
			{ name: "a name that is much wider than its own half of the row.", cwd: join(sep, "work", "volt", "last") },
		]);

		expect(picker.rows()).toEqual([
			`› short${" ".repeat(53)}${shortFolder} 12 1h`,
			`  a name as wide as the half it keeps  ${halfFolder} 12 1h`,
			`  a dozen wide  ${wideFolder} 12 1h`,
			`  a name that is much wider than its own half of the row.  ${join(sep, "work", "volt", "last")} 12 1h`,
		]);
	});

	it("leaves the room a short name does not use to the path", async () => {
		const picker = await openAll([{ name: "tidy", cwd: LONG_FOLDER }]);

		expect(picker.rows()).toEqual([`› tidy  …${LONG_FOLDER.slice(-65)} 12 1h`]);
	});

	it("fits wide characters and nested sessions at every width", async () => {
		const name = "会話の一覧で長い名前が読めることを確かめるための会話の名前";
		const cwd = join(
			sep,
			"work",
			"作業場所の長い名前",
			"volt-boards.runs",
			"会話の一覧の長いフォルダー",
			"最後の場所",
		);
		const picker = await openAll([
			{ name, cwd },
			{ name, cwd, parent: 0 },
			{ name, cwd, parent: 1 },
		]);

		for (let width = 60; width <= 100; width++) {
			const rows = picker.rows(width);
			for (const [index, start] of ["› ", "     └─ ", "        └─ "].entries()) {
				const row = rows[index]!;
				expect(visibleWidth(row), `width ${width}`).toBeLessThanOrEqual(width);
				expect(row.startsWith(`${start}会話の一覧で長い`), `width ${width}: ${row}`).toBe(true);
				expect(row.endsWith(`${sep}最後の場所 12 1h`), `width ${width}: ${row}`).toBe(true);
			}
		}
	});

	it("shows no folder path under Current Folder", async () => {
		const longName = `${FIRST_NAME}, and ${SECOND_NAME}`;
		const picker = await openPicker([
			{ name: "tidy", cwd: LONG_FOLDER },
			{ name: longName, cwd: LONG_FOLDER },
		]);
		expect(picker.rows()).toEqual([`› tidy${" ".repeat(69)}12 1h`, `  ${longName.slice(0, 70)}…  12 1h`]);

		await picker.press(CTRL_P);
		expect(picker.rows()).toEqual([
			`› tidy${" ".repeat(50)}${STORE} 12 1h`,
			`  ${longName.slice(0, 51)}…  ${STORE} 12 1h`,
		]);
	});

	it("keeps the path of the store whole and shortens the folder path after it", async () => {
		const picker = await openAll([{ name: FIRST_NAME, cwd: LONG_FOLDER }]);
		await picker.press(CTRL_P);

		expect(picker.rows()).toEqual([`› ${FIRST_NAME.slice(0, 25)}…  ${STORE} …${LONG_FOLDER.slice(-24)} 12 1h`]);
	});
});
