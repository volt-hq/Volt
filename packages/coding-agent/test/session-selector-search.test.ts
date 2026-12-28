import { setKeybindings } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import {
	SessionSelectorComponent,
	type SessionSelectorItem,
} from "../src/modes/interactive/components/session-selector.ts";
import { filterAndSortSessions } from "../src/modes/interactive/components/session-selector-search.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const ENTER = "\r";
const TAB = "\t";
const CTRL_D = "\x04";
const CTRL_N = "\x0e";

async function flushPromises(): Promise<void> {
	await new Promise<void>((resolve) => {
		setImmediate(resolve);
	});
}

async function waitForDebouncedSearch(): Promise<void> {
	await new Promise<void>((resolve) => {
		setTimeout(resolve, 175);
	});
	await flushPromises();
}

function makeSession(overrides: Partial<SessionSelectorItem> & { id: string; modified: Date }): SessionSelectorItem {
	return {
		key: overrides.key ?? overrides.id,
		location: overrides.location ?? "/tmp/sessions",
		id: overrides.id,
		cwd: overrides.cwd ?? "",
		name: overrides.name,
		created: overrides.created ?? new Date(0),
		modified: overrides.modified,
		messageCount: overrides.messageCount ?? 1,
		firstMessage: overrides.firstMessage ?? "(no messages)",
	};
}

function match(firstMessage: string, key = firstMessage): SessionSelectorItem {
	return makeSession({ key, id: firstMessage, firstMessage, modified: new Date(0) });
}

/** Load summaries immediately, then let each search answer separately, in any order. */
async function delayedSelector(...summaries: SessionSelectorItem[]) {
	const opened: string[] = [];
	const deleted: string[] = [];
	const deletion = Promise.withResolvers<{ trashed: boolean }>();
	const pending = new Map<string, (sessions: SessionSelectorItem[]) => void>();
	const loader = (scope: string) => (_progress?: unknown, query?: string) => {
		if (!query) return Promise.resolve(summaries);
		return new Promise<SessionSelectorItem[]>((resolve) => pending.set(`${scope}:${query}`, resolve));
	};
	const keybindings = new KeybindingsManager();
	setKeybindings(keybindings);
	const selector = new SessionSelectorComponent(
		loader("current"),
		loader("all"),
		(session) => opened.push(session.key),
		() => {},
		() => {},
		() => {},
		{
			keybindings,
			deleteSession: (session) => {
				deleted.push(session.key);
				return deletion.promise;
			},
		},
	);
	await flushPromises();
	return {
		selector,
		opened,
		deleted,
		async finishDelete() {
			deletion.resolve({ trashed: false });
			await flushPromises();
		},
		press(...keys: string[]) {
			for (const key of keys) selector.handleInput(key);
		},
		/** The list below its search field, without the count and age on the right. */
		rows() {
			return selector
				.getSessionList()
				.render(100)
				.lines.slice(2)
				.map((line) => stripAnsi(line).trim().split(/ {2,}/)[0]);
		},
		startSearch(query: string, scope = "current") {
			vi.advanceTimersByTime(150);
			const answer = pending.get(`${scope}:${query}`);
			expect(answer).toBeDefined();
			pending.delete(`${scope}:${query}`);
			return async (...sessions: SessionSelectorItem[]) => {
				answer!(sessions.map((session) => ({ ...session })));
				await flushPromises();
			};
		},
	};
}

describe("session selector search", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	it("filters by quoted phrase with whitespace normalization", () => {
		const sessions = [
			makeSession({
				id: "a",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				firstMessage: "node\n\n   cve was discussed",
			}),
			makeSession({
				id: "b",
				modified: new Date("2026-01-02T00:00:00.000Z"),
				firstMessage: "node something else",
			}),
		];

		const result = filterAndSortSessions(sessions, '"node cve"', "recent");
		expect(result.map((session) => session.id)).toEqual(["a"]);
	});

	it("filters by regex and is case-insensitive", () => {
		const sessions = [
			makeSession({
				id: "a",
				modified: new Date("2026-01-02T00:00:00.000Z"),
				firstMessage: "Brave is great",
			}),
			makeSession({
				id: "b",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				firstMessage: "bravery is not the same",
			}),
		];

		const result = filterAndSortSessions(sessions, "re:\\bbrave\\b", "recent");
		expect(result.map((session) => session.id)).toEqual(["a"]);
	});

	it("recent sort preserves input order", () => {
		const sessions = [
			makeSession({ id: "newer", modified: new Date("2026-01-03T00:00:00.000Z"), firstMessage: "brave" }),
			makeSession({ id: "older", modified: new Date("2026-01-01T00:00:00.000Z"), firstMessage: "brave" }),
			makeSession({
				id: "nomatch",
				modified: new Date("2026-01-04T00:00:00.000Z"),
				firstMessage: "something else",
			}),
		];

		const result = filterAndSortSessions(sessions, '"brave"', "recent");
		expect(result.map((session) => session.id)).toEqual(["newer", "older"]);
	});

	it("relevance sort orders by score and tie-breaks by modified desc", () => {
		const sessions = [
			makeSession({ id: "late", modified: new Date("2026-01-03T00:00:00.000Z"), firstMessage: "xxxx brave" }),
			makeSession({ id: "early", modified: new Date("2026-01-01T00:00:00.000Z"), firstMessage: "brave xxxx" }),
		];

		expect(filterAndSortSessions(sessions, '"brave"', "relevance").map((session) => session.id)).toEqual([
			"early",
			"late",
		]);

		const tieSessions = [
			makeSession({ id: "newer", modified: new Date("2026-01-03T00:00:00.000Z"), firstMessage: "brave" }),
			makeSession({ id: "older", modified: new Date("2026-01-01T00:00:00.000Z"), firstMessage: "brave" }),
		];
		expect(filterAndSortSessions(tieSessions, '"brave"', "relevance").map((session) => session.id)).toEqual([
			"newer",
			"older",
		]);
	});

	it("returns an empty list for invalid regex", () => {
		const sessions = [
			makeSession({ id: "a", modified: new Date("2026-01-01T00:00:00.000Z"), firstMessage: "brave" }),
		];
		expect(filterAndSortSessions(sessions, "re:(", "recent")).toEqual([]);
	});

	it("does not let the initial unqueried load overwrite active deep-search results", async () => {
		let resolveInitialLoad: (sessions: SessionSelectorItem[]) => void = () => {};
		const initialLoad = new Promise<SessionSelectorItem[]>((resolve) => {
			resolveInitialLoad = resolve;
		});
		const rankedSearchResults = [
			makeSession({
				id: "best",
				name: "Best Deep Match",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				firstMessage: "summary without the query",
			}),
			makeSession({
				id: "second",
				name: "Second Deep Match",
				modified: new Date("2026-01-02T00:00:00.000Z"),
				firstMessage: "another summary without the query",
			}),
		];
		let searchCalls = 0;
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const selector = new SessionSelectorComponent(
			async (_onProgress, query) => {
				if (query) {
					searchCalls++;
					return rankedSearchResults;
				}
				return initialLoad;
			},
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);

		const list = selector.getSessionList();
		for (const character of "deepterm") list.handleInput(character);
		await waitForDebouncedSearch();

		expect(searchCalls).toBe(1);
		expect(list.getSelectedSession()?.id).toBe("best");

		resolveInitialLoad([
			makeSession({
				id: "shallow",
				name: "Shallow Summary Match",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				firstMessage: "deepterm",
			}),
		]);
		await flushPromises();

		const rendered = selector.render(120).lines.join("\n");
		expect(list.getSelectedSession()?.id).toBe("best");
		expect(rendered).toContain("Best Deep Match");
		expect(rendered).toContain("Second Deep Match");
		expect(rendered).not.toContain("Shallow Summary Match");
		expect(rendered.indexOf("Best Deep Match")).toBeLessThan(rendered.indexOf("Second Deep Match"));
	});

	it("preserves worker relevance while toggling Recent without dropping deep matches", async () => {
		const relevanceRanked = [
			makeSession({
				id: "older",
				name: "Older",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				firstMessage: "summary only",
			}),
			makeSession({
				id: "newer",
				name: "Newer",
				modified: new Date("2026-01-02T00:00:00.000Z"),
				firstMessage: "summary only",
			}),
		];
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const selector = new SessionSelectorComponent(
			async () => [],
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ keybindings },
		);
		await flushPromises();

		const list = selector.getSessionList();
		list.onSearchQueryChange = undefined;
		for (const character of "deepterm") list.handleInput(character);
		list.setSessions(relevanceRanked, false, true);
		list.setSortMode("relevance");

		expect(list.getSelectedSession()?.id).toBe("older");
		const rendered = selector.render(100).lines.join("\n");
		expect(rendered).toContain("Older");
		expect(rendered).toContain("Newer");

		list.setSortMode("recent");
		expect(list.getSelectedSession()?.id).toBe("newer");
		list.setSortMode("relevance");
		expect(list.getSelectedSession()?.id).toBe("older");
	});

	describe("selection when a search answers", () => {
		beforeEach(() => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		});
		afterEach(() => {
			vi.useRealTimers();
		});

		describe.each(["during debounce", "during the request"])("navigation %s", (when) => {
			it.each([
				{ move: "Down", keys: [DOWN], chosen: "reed", visible: ["rest", "› reed", "red", "(7/8)"] },
				{ move: "Up", keys: [DOWN, UP], chosen: "red", visible: ["rest", "reed", "› red", "(8/8)"] },
				{ move: "Page Down", keys: [PAGE_DOWN], chosen: "rain", visible: ["rose", "› rain", "rest", "(5/8)"] },
				{ move: "Page Up", keys: [PAGE_DOWN, PAGE_UP], chosen: "red", visible: ["rest", "reed", "› red", "(8/8)"] },
			])("follows $move past the first window without changing the ranking", async ({ keys, chosen, visible }) => {
				const picker = await delayedSelector(
					match("red"),
					match("reed"),
					match("rest"),
					match("rain"),
					match("rose"),
				);
				picker.selector.showEntries(3);
				picker.press("r");
				if (when === "during debounce") picker.press(...keys);
				const answer = picker.startSearch("r");
				if (when === "during the request") picker.press(...keys);
				expect(picker.rows()).toContain(`› ${chosen}`);

				const ranked = ["rich", "rock", "row", "rose", "rain", "rest", "reed", "red"];
				await answer(...ranked.map((title) => match(title)));
				expect(picker.rows()).toEqual(visible);
				picker.press(ENTER);
				expect(picker.opened).toEqual([chosen]);
				picker.selector.showEntries(ranked.length);
				expect(picker.rows().map((row) => row?.replace(/^› /, ""))).toEqual(ranked);
			});
		});

		it("distinguishes sessions with the same ID and title by their keys", async () => {
			const first = match("repeat", "one");
			const second = match("repeat", "two");
			const picker = await delayedSelector(first, second);
			picker.press("r", DOWN);
			await picker.startSearch("r")(match("rise"), first, second);
			expect(picker.rows()).toEqual(["rise", "repeat", "› repeat"]);
			picker.press(ENTER);
			expect(picker.opened).toEqual(["two"]);
		});

		it("selects the first summary on editing the query and narrows ref to refunds", async () => {
			const picker = await delayedSelector(match("refunds"), match("taxes are due"));
			picker.press("r", DOWN);
			expect(picker.rows()).toEqual(["refunds", "› taxes are due"]);
			picker.press("e");
			expect(picker.rows()).toEqual(["› refunds", "taxes are due"]);
			picker.press("f");
			expect(picker.rows()).toEqual(["› refunds"]);
			await picker.startSearch("ref")(match("refunds"));
			expect(picker.rows()).toEqual(["› refunds"]);
			picker.press(ENTER);
			expect(picker.opened).toEqual(["refunds"]);
		});

		it.each([
			{ change: "adds a match", ranked: ["revenue", "refunds", "taxes are due"] },
			{ change: "replaces a match", ranked: ["revenue", "refunds"] },
		])("selects the best match by default when the answer $change", async ({ ranked }) => {
			const picker = await delayedSelector(match("refunds"), match("taxes are due"));
			picker.press("r");
			expect(picker.rows()).toEqual(["› refunds", "taxes are due"]);
			await picker.startSearch("r")(...ranked.map((title) => match(title)));
			expect(picker.rows()).toEqual(["› revenue", ...ranked.slice(1)]);
			picker.press(ENTER);
			expect(picker.opened).toEqual(["revenue"]);
		});

		it("falls back to the first match when the chosen session disappears", async () => {
			const picker = await delayedSelector(match("refunds"), match("taxes are due"));
			picker.press("r", DOWN);
			await picker.startSearch("r")(match("revenue"), match("refunds"));
			expect(picker.rows()).toEqual(["› revenue", "refunds"]);
			picker.press(ENTER);
			expect(picker.opened).toEqual(["revenue"]);
		});

		it.each([
			{ move: "Down", key: DOWN },
			{ move: "Page Down", key: PAGE_DOWN },
		])("selects the first deep match after $move on an empty list", async ({ key }) => {
			const picker = await delayedSelector(match("refunds"));
			picker.press("z", key, ENTER);
			expect(picker.opened).toEqual([]);
			await picker.startSearch("z")(match("zebra"), match("zinc"));
			expect(picker.rows()).toEqual(["› zebra", "zinc"]);
			picker.press(ENTER);
			expect(picker.opened).toEqual(["zebra"]);
		});

		it("opens nothing when neither search finds a match", async () => {
			const picker = await delayedSelector(match("refunds"));
			picker.press("z", ENTER);
			await picker.startSearch("z")();
			expect(picker.rows()).toEqual([expect.stringContaining("No sessions")]);
			picker.press(ENTER);
			expect(picker.opened).toEqual([]);
		});

		it.each(["during debounce", "during the request"])(
			"follows Down when a delete refresh takes over a search %s",
			async (when) => {
				const picker = await delayedSelector(match("old"), match("red"), match("reed"));
				picker.press(CTRL_D, ENTER, "r", DOWN);
				expect(picker.deleted).toEqual(["old"]);
				expect(picker.rows()).toEqual(["red", "› reed"]);
				const stale = when === "during the request" ? picker.startSearch("r") : undefined;
				await picker.finishDelete();
				await picker.startSearch("r")(match("reed"), match("red"));
				await stale?.(match("red"), match("reed"));
				expect(picker.rows()).toEqual(["› reed", "red"]);
				picker.press(ENTER);
				expect(picker.opened).toEqual(["reed"]);
			},
		);

		it("keeps a provisional choice when the deletion removes a row above it", async () => {
			const picker = await delayedSelector(match("red"), match("reed"), match("rose"));
			picker.press(CTRL_D, ENTER, "r", DOWN);
			expect(picker.rows()).toEqual(["red", "› reed", "rose"]);
			await picker.finishDelete();
			expect(picker.rows()).toEqual(["› reed", "rose"]);
			await picker.startSearch("r")(match("rise"), match("rose"), match("reed"));
			expect(picker.rows()).toEqual(["rise", "rose", "› reed"]);
			picker.press(ENTER);
			expect(picker.opened).toEqual(["reed"]);
		});

		it("keeps the row index for an ordinary delete refresh after the search has answered", async () => {
			const picker = await delayedSelector(match("red"), match("reed"), match("rose"));
			picker.press("r");
			await picker.startSearch("r")(match("red"), match("reed"), match("rose"));
			picker.press(DOWN, CTRL_D, ENTER);
			await picker.finishDelete();
			expect(picker.rows()).toEqual(["red", "› rose"]);
			await picker.startSearch("r")(match("rose"), match("red"));
			expect(picker.rows()).toEqual(["rose", "› red"]);
			picker.press(ENTER);
			expect(picker.opened).toEqual(["red"]);
		});

		it("keeps the delete marker on the conversation Enter deletes when All adds matches", async () => {
			const picker = await delayedSelector(match("red"), match("reed"));
			picker.press("r");
			await picker.startSearch("r")(match("red"), match("reed"));
			picker.press(DOWN, TAB, CTRL_D);
			expect(picker.rows()).toEqual(["red", "› reed"]);
			await picker.startSearch("r", "all")(match("red"), match("reed"), match("rose"));
			expect(picker.rows()).toEqual(["red", "› reed", "rose"]);
			expect(picker.selector.render(100).lines.join("\n")).toContain("Delete session?");
			picker.press(ENTER);
			expect(picker.deleted).toEqual(["reed"]);
			expect(picker.opened).toEqual([]);
		});

		it("cancels confirmation if the target disappears from the completed matches", async () => {
			const picker = await delayedSelector(match("red"), match("reed"));
			picker.press("r", DOWN, CTRL_D);
			expect(picker.selector.render(100).lines.join("\n")).toContain("Delete session?");
			await picker.startSearch("r")(match("rose"), match("red"));
			expect(picker.rows()).toEqual(["› rose", "red"]);
			expect(picker.selector.render(100).lines.join("\n")).not.toContain("Delete session?");
			picker.press(ENTER);
			expect(picker.deleted).toEqual([]);
			expect(picker.opened).toEqual(["rose"]);
		});

		it("compares only visible matches under Named", async () => {
			const refunds = { ...match("refunds"), name: "Cash" };
			const taxes = { ...match("taxes are due"), name: "Tax" };
			const picker = await delayedSelector(refunds, taxes, match("other"));
			picker.press("r", CTRL_N);
			expect(picker.rows()).toEqual(["› Cash", "Tax"]);
			await picker.startSearch("r")(match("revenue"), taxes, refunds);
			expect(picker.rows()).toEqual(["Tax", "› Cash"]);
			picker.press(ENTER);
			expect(picker.opened).toEqual(["refunds"]);
		});

		it.each([
			{ change: "query", key: "e", query: "re", scope: "current" },
			{ change: "scope", key: TAB, query: "r", scope: "all" },
		])("forgets navigation and ignores late answers after a $change change", async ({ key, query, scope }) => {
			const picker = await delayedSelector(match("refunds"), match("taxes are due"));
			picker.press("r", DOWN, UP);
			const stale = picker.startSearch("r");
			picker.press(key);
			await picker.startSearch(query, scope)(match("revenue"), match("refunds"), match("taxes are due"));
			expect(picker.rows()).toEqual(["› revenue", "refunds", "taxes are due"]);
			picker.press(DOWN);
			await stale(match("taxes are due"), match("refunds"));
			expect(picker.rows()).toEqual(["revenue", "› refunds", "taxes are due"]);
			picker.press(ENTER);
			expect(picker.opened).toEqual(["refunds"]);
		});
	});

	describe("name filter", () => {
		const sessions = [
			makeSession({
				id: "named1",
				name: "My Project",
				modified: new Date("2026-01-03T00:00:00.000Z"),
				firstMessage: "blueberry",
			}),
			makeSession({
				id: "named2",
				name: "Another Named",
				modified: new Date("2026-01-02T00:00:00.000Z"),
				firstMessage: "blueberry",
			}),
			makeSession({
				id: "other1",
				modified: new Date("2026-01-04T00:00:00.000Z"),
				firstMessage: "blueberry",
			}),
			makeSession({
				id: "other2",
				modified: new Date("2026-01-01T00:00:00.000Z"),
				firstMessage: "blueberry",
			}),
		];

		it("returns all sessions when nameFilter is all", () => {
			expect(filterAndSortSessions(sessions, "", "recent", "all").map((session) => session.id)).toEqual([
				"named1",
				"named2",
				"other1",
				"other2",
			]);
		});

		it("returns only named sessions when nameFilter is named", () => {
			expect(filterAndSortSessions(sessions, "", "recent", "named").map((session) => session.id)).toEqual([
				"named1",
				"named2",
			]);
		});

		it("applies name filter before search query", () => {
			expect(filterAndSortSessions(sessions, "blueberry", "recent", "named").map((session) => session.id)).toEqual([
				"named1",
				"named2",
			]);
		});

		it("excludes whitespace-only names from named filter", () => {
			const sessionsWithWhitespace = [
				makeSession({
					id: "whitespace",
					name: "   ",
					modified: new Date("2026-01-01T00:00:00.000Z"),
					firstMessage: "test",
				}),
				makeSession({
					id: "empty",
					name: "",
					modified: new Date("2026-01-02T00:00:00.000Z"),
					firstMessage: "test",
				}),
				makeSession({
					id: "named",
					name: "Real Name",
					modified: new Date("2026-01-03T00:00:00.000Z"),
					firstMessage: "test",
				}),
			];

			expect(
				filterAndSortSessions(sessionsWithWhitespace, "", "recent", "named").map((session) => session.id),
			).toEqual(["named"]);
		});
	});
});
