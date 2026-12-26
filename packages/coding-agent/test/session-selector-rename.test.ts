import { setKeybindings, visibleWidth } from "@hansjm10/volt-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationLockedError } from "../src/core/conversation-log/conversation-lock.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import {
	SessionSelectorComponent,
	type SessionSelectorItem,
} from "../src/modes/interactive/components/session-selector.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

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

function makeSession(overrides: Partial<SessionSelectorItem> & { id: string }): SessionSelectorItem {
	return {
		key: overrides.key ?? overrides.id,
		location: overrides.location ?? "/tmp/sessions",
		id: overrides.id,
		cwd: overrides.cwd ?? "",
		name: overrides.name,
		created: overrides.created ?? new Date(0),
		modified: overrides.modified ?? new Date(0),
		messageCount: overrides.messageCount ?? 1,
		firstMessage: overrides.firstMessage ?? "hello",
	};
}

function renderRows(selector: SessionSelectorComponent): string[] {
	return selector.render(80).lines.map(stripAnsi);
}

// Kitty keyboard protocol encoding for Ctrl+R
const CTRL_R = "\x1b[114;5u";
const CTRL_D = "\x04";
const DOWN = "\x1b[B";

describe("session selector rename", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		// Ensure test isolation: keybindings are a global singleton
		setKeybindings(new KeybindingsManager());
	});

	it("shows rename hint in interactive /resume picker configuration", async () => {
		const sessions = [makeSession({ id: "a" })];
		const keybindings = new KeybindingsManager();
		const selector = new SessionSelectorComponent(
			async () => sessions,
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ showRenameHint: true, keybindings },
		);
		await flushPromises();

		const output = selector.render(120).lines.join("\n");
		expect(output).toContain("ctrl+r");
		expect(output).toContain("rename");
	});

	it("shows rename hint in --resume picker configuration, which only gives a way to rename", async () => {
		const sessions = [makeSession({ id: "a" })];
		const keybindings = new KeybindingsManager();
		const selector = new SessionSelectorComponent(
			async () => sessions,
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ renameSession: async () => {}, keybindings },
		);
		await flushPromises();

		const output = selector.render(120).lines.join("\n");
		expect(output).toContain("ctrl+r");
		expect(output).toContain("rename");
	});

	it("reruns an active deep search after rename refresh", async () => {
		const target = makeSession({
			id: "target",
			name: "Old",
			modified: new Date("2026-01-01T00:00:00.000Z"),
			firstMessage: "summary without the query",
		});
		const second = makeSession({
			id: "second",
			name: "Second Deep Match",
			modified: new Date("2026-01-02T00:00:00.000Z"),
			firstMessage: "another summary without the query",
		});
		let renamedName = target.name;
		let searchCalls = 0;
		const renameSession = vi.fn(async (_session: SessionSelectorItem, nextName: string) => {
			renamedName = nextName;
		});
		const keybindings = new KeybindingsManager();
		const selector = new SessionSelectorComponent(
			async (_onProgress, query) => {
				if (query) {
					searchCalls++;
					return [{ ...target, name: renamedName }, second];
				}
				return [{ ...target, name: renamedName }, second];
			},
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ renameSession, showRenameHint: true, keybindings },
		);
		await flushPromises();

		const list = selector.getSessionList();
		for (const character of "deepterm") list.handleInput(character);
		await waitForDebouncedSearch();
		expect(searchCalls).toBe(1);
		expect(list.getSelectedSession()?.id).toBe("target");

		list.handleInput(CTRL_R);
		selector.handleInput("X");
		selector.handleInput("\r");
		await flushPromises();

		expect(renameSession).toHaveBeenCalledWith(expect.objectContaining({ key: "target" }), "XOld");
		expect(searchCalls).toBe(2);
		expect(list.getSearchQuery()).toBe("deepterm");
		expect(list.getSelectedSession()?.id).toBe("target");
		const output = selector.render(120).lines.join("\n");
		expect(output).toContain("XOld");
		expect(output).toContain("Second Deep Match");
		expect(output.indexOf("XOld")).toBeLessThan(output.indexOf("Second Deep Match"));
	});

	it("enters rename mode on Ctrl+R and submits with Enter", async () => {
		const sessions = [makeSession({ id: "a", name: "Old" })];
		const renameSession = vi.fn(async () => {});

		const keybindings = new KeybindingsManager();
		const selector = new SessionSelectorComponent(
			async () => sessions,
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ renameSession, showRenameHint: true, keybindings },
		);
		await flushPromises();

		selector.getSessionList().handleInput(CTRL_R);
		await flushPromises();

		// Rename mode layout
		const output = selector.render(120).lines.join("\n");
		expect(output).toContain("Rename Session");
		expect(output).not.toContain("Resume Session");

		// Type and submit
		selector.handleInput("X");
		selector.handleInput("\r");
		await flushPromises();

		expect(renameSession).toHaveBeenCalledTimes(1);
		expect(renameSession).toHaveBeenCalledWith(sessions[0], "XOld");
	});

	it("keeps the list open and says that the session is open in another Volt, as for a delete (#1790)", async () => {
		const id = "0198c0de-1790-7000-8000-000000000001";
		const refuse = async () => {
			throw new ConversationLockedError(id, "another_process");
		};
		const selector = new SessionSelectorComponent(
			async () => [makeSession({ id, name: "Old" })],
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{ renameSession: refuse, deleteSession: refuse, keybindings: new KeybindingsManager() },
		);
		await flushPromises();
		const listRows = renderRows(selector);
		const headerRow = listRows.findIndex((row) => row.includes("Resume Session"));

		const expectRefusal = (action: string) => {
			const rows = renderRows(selector);
			expect(rows.slice(headerRow + 1, headerRow + 3).join(" ")).toContain(
				`Failed to ${action}: Session ${id} is open in another Volt process`,
			);
			for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(80);
			// Only the two rows under the title differ from the list before
			expect(rows.toSpliced(headerRow + 1, 2)).toEqual(listRows.toSpliced(headerRow + 1, 2));
		};

		selector.handleInput(CTRL_R);
		selector.handleInput("X");
		selector.handleInput("\r");
		await flushPromises();
		expectRefusal("rename");

		selector.handleInput(CTRL_D);
		selector.handleInput("\r");
		await flushPromises();
		expectRefusal("delete");
	});

	it("shows any other failure to rename and still takes keys (#1790)", async () => {
		const selector = new SessionSelectorComponent(
			async () => [
				makeSession({ id: "a", name: "Old", modified: new Date(1) }),
				makeSession({ id: "b", name: "Other" }),
			],
			async () => [],
			() => {},
			() => {},
			() => {},
			() => {},
			{
				renameSession: async () => {
					throw new Error("disk full");
				},
				keybindings: new KeybindingsManager(),
			},
		);
		await flushPromises();

		selector.handleInput(CTRL_R);
		selector.handleInput("X");
		selector.handleInput("\r");
		await flushPromises();

		const output = renderRows(selector).join("\n");
		expect(output).toContain("Resume Session");
		expect(output).toContain("Failed to rename: disk full");
		expect(output).toContain("› Old");

		selector.handleInput(DOWN);
		expect(renderRows(selector).join("\n")).toContain("› Other");
	});
});
