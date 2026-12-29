import { fauxAssistantMessage } from "@hansjm10/volt-ai";
import { setKeybindings, visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionSelectorItem } from "../../../src/cli/session-picker.ts";
import { createGoal, formatGoalCheckpoint, GOAL_CUSTOM_TYPE, updatedGoal } from "../../../src/core/goal.ts";
import { listSessionSummaries } from "../../../src/core/host/session-summaries.ts";
import { KeybindingsManager } from "../../../src/core/keybindings.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { initTheme } from "../../../src/core/theme/runtime.ts";
import { sessionItem } from "../../../src/modes/interactive/client/session-commands.ts";
import {
	SessionSelectorComponent,
	type SessionSelectorItem,
} from "../../../src/modes/interactive/components/session-selector.ts";
import { stripAnsi } from "../../../src/utils/ansi.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

const REFUNDS = "Add tests for refunds";
const TAXES = "Add tests for taxes";
const keybindings = new KeybindingsManager();
let current: Harness;
let sessionDir: string;

beforeAll(() => {
	initTheme("dark");
	setKeybindings(keybindings);
});

beforeEach(async () => {
	vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
	current = await createHarness({ log: "sqlite" });
	sessionDir = current.sessionManager.getSessionDir();
});

afterEach(async () => {
	vi.useRealTimers();
	await current.cleanup();
});

/** Run one turn and close the conversation before either picker lists it. */
async function storeGoal(objective: string) {
	const manager = await SessionManager.create(current.tempDir, sessionDir);
	const harness = await createHarness({ sessionManager: manager, cwd: current.tempDir });
	try {
		const requests: string[] = [];
		harness.setResponses([
			(context) => {
				requests.push(getMessageText(context.messages.at(-1)));
				return fauxAssistantMessage("Started.");
			},
		]);
		const { goal } = await harness.session.runGoal(objective);
		await harness.session.waitForIdle();
		await harness.session.stopGoal();
		const checkpoint = formatGoalCheckpoint(goal!);
		expect(requests).toEqual([checkpoint]);
		const summary = manager.getSessionEntrySummary();
		expect(summary).toMatchObject({ firstMessage: checkpoint, messageCount: 2 });
		expect(manager.getSessionName()).toBeUndefined();
		return { ref: manager.getSessionRef()!, entries: manager.getEntries(), summary };
	} finally {
		await harness.cleanup();
	}
}

async function storeCustom(content: string, options: { name?: string; user?: string; type?: string } = {}) {
	const manager = await SessionManager.create(current.tempDir, sessionDir);
	try {
		await manager.logWriter.appendCustomMessageEntry(options.type ?? GOAL_CUSTOM_TYPE, content, true);
		if (options.name) await manager.logWriter.appendSessionInfo(options.name);
		if (options.user) {
			await manager.logWriter.appendMessage({ role: "user", content: options.user, timestamp: Date.now() });
		}
	} finally {
		await manager.closePersistence();
	}
}

async function interactive(query: string) {
	const page = await listSessionSummaries(
		current.session,
		current.tempDir,
		{ start: 0 },
		{ search: query || undefined },
	);
	return page.sessions.filter((session) => !session.current).map(sessionItem);
}

async function cli(query: string) {
	const infos = query
		? await SessionManager.search(current.tempDir, query, sessionDir)
		: await SessionManager.list(current.tempDir, sessionDir);
	return infos.map(sessionSelectorItem);
}

async function openPicker(load: (query: string) => Promise<SessionSelectorItem[]>) {
	let answered: string | undefined;
	const loader = async (_progress?: unknown, query = "") => {
		const items = await load(query);
		answered = query;
		return items;
	};
	const opened: string[] = [];
	const picker = new SessionSelectorComponent(
		loader,
		loader,
		(item) => opened.push(item.id),
		() => {},
		() => {},
		() => {},
		{ keybindings },
	);
	const loaded = (query: string) => vi.waitFor(() => expect(answered).toBe(query), { timeout: 10_000 });
	await loaded("");
	return {
		picker,
		opened,
		loaded,
		rows: (width: number) =>
			picker
				.render(width)
				.lines.map(stripAnsi)
				.filter((line) => / \d+ (now|\d+h)$/.test(line)),
	};
}

describe("goal titles in /resume and --resume (#1993)", () => {
	it("lists and searches by the original checkpoints but shows the objectives and reopens the selected goal", async () => {
		const taxes = await storeGoal(TAXES);
		vi.setSystemTime(Date.now() + 3_600_000);
		const refunds = await storeGoal(REFUNDS);

		for (const load of [interactive, cli]) {
			const { picker, opened, rows, loaded } = await openPicker(load);
			const check = (onlyTaxes: boolean) => {
				for (const width of [60, 80]) {
					const taxRow = `${onlyTaxes ? "› " : "  "}${TAXES}`.padEnd(width - 4) + "2 1h";
					const refundRow = `› ${REFUNDS}`.padEnd(width - 5) + "2 now";
					expect(rows(width)).toEqual(onlyTaxes ? [taxRow] : [refundRow, taxRow]);
				}
				const selected = onlyTaxes ? taxes : refunds;
				expect(picker.getSessionList().getSelectedSession()).toMatchObject({
					id: selected.ref.sessionId,
					firstMessage: selected.summary.firstMessage,
				});
			};
			check(false);
			for (const query of ["checkpoint", "taxes"]) {
				picker.handleInput("\x15"); // Clear the search.
				for (const key of query) picker.handleInput(key);
				check(query === "taxes");
				await loaded(query);
				check(query === "taxes");
			}
			picker.handleInput("\r");
			expect(opened).toEqual([taxes.ref.sessionId]);
		}

		const reopened = await SessionManager.open(taxes.ref);
		try {
			expect(reopened.getEntries()).toEqual(taxes.entries);
			expect(reopened.getSessionEntrySummary()).toEqual(taxes.summary);
			expect(reopened.getSessionName()).toBeUndefined();
		} finally {
			await reopened.closePersistence();
		}
	});

	it("keeps names and user messages first, without naming goals or rewriting other custom text", async () => {
		const checkpoint = formatGoalCheckpoint(createGoal(REFUNDS, "session"));
		await storeCustom(checkpoint, { name: "Refund audit" });
		await storeCustom(checkpoint, { user: "Review my tests" });
		await storeCustom(checkpoint);
		const unchanged = [
			"Extension notice",
			checkpoint.slice(1),
			checkpoint.split("\n\nOutcomes:")[0]!,
			checkpoint.replace("(No outcomes yet.)", ""),
			checkpoint.replace("(No outcomes yet.)", "- [open] Missing ID"),
			`${checkpoint}\n\nAssumptions:\nNot a list`,
			checkpoint.replace(REFUNDS, " \n "),
		];
		for (const text of unchanged) await storeCustom(text, { type: "extension" });
		const { picker, rows } = await openPicker(cli);
		const titles = () => rows(200).map((row) => row.slice(2).replace(/ +\d+ now$/, ""));
		expect(titles().sort()).toEqual(
			[
				"Refund audit",
				"Review my tests",
				REFUNDS,
				...unchanged.map((text) => text.replaceAll("\n", " ").trim()),
			].sort(),
		);
		picker.handleInput("\x0e"); // Named only.
		expect(titles()).toEqual(["Refund audit"]);
	});

	it("keeps a multiline objective's own Outcomes section on one bounded Unicode row", async () => {
		const objective =
			"検証\t返金\n\nOutcomes:\nKeep this part of the objective and check the full report for every region";
		const goal = updatedGoal(createGoal(objective, "session"), {
			add: ["The suite passes", "The report exists"],
			update: [{ id: "1", status: "done", note: "Tests passed" }],
			assumptions: ["Use local data"],
		});
		await storeCustom(formatGoalCheckpoint(goal));
		const { rows } = await openPicker(interactive);
		const title = "検証 返金  Outcomes: Keep this part of the objective and check the full report for every region";
		expect(rows(240)).toEqual([`› ${title}${" ".repeat(240 - visibleWidth(title) - 7)}1 now`]);
		for (const width of [48, 60, 80]) {
			const shown = rows(width);
			expect(shown).toHaveLength(1);
			expect(shown[0]).toMatch(/^› 検証 返金 {2}Outcomes: Keep this part.*… {2}1 now$/);
			expect(visibleWidth(shown[0]!)).toBeLessThanOrEqual(width);
		}
	});
});
