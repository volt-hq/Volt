import type { GoalItemStatus, GoalStatus } from "@hansjm10/volt-protocol";
import { KeybindingsManager, setKeybindings } from "@hansjm10/volt-tui";
import { beforeAll, describe, expect, it } from "vitest";
import { KEYBINDINGS } from "../src/core/keybindings.ts";
import {
	editorTopBorderLabel,
	editorTopBorderLabelForState,
	keyDisplayText,
} from "../src/modes/interactive/components/keybinding-hints.ts";

describe("editorTopBorderLabel", () => {
	beforeAll(() => {
		setKeybindings(new KeybindingsManager(KEYBINDINGS));
	});

	it("uses configured controls to explain steering while a turn is active", () => {
		const label = editorTopBorderLabel("steer");

		expect(label).toContain("STEER");
		expect(label).toContain(`${keyDisplayText("tui.input.submit")} now`);
		expect(label).toContain(`${keyDisplayText("app.message.followUp")} later`);
		expect(label).toContain(`${keyDisplayText("app.interrupt")} stop`);
	});

	it("shows steering controls only while streaming with editor text", () => {
		expect(
			editorTopBorderLabelForState({
				bashMode: false,
				streaming: true,
				hasText: false,
				agentMode: "build",
				planReady: false,
			}),
		).toBe("ASK VOLT · BUILD");
		expect(
			editorTopBorderLabelForState({
				bashMode: false,
				streaming: false,
				hasText: true,
				agentMode: "build",
				planReady: false,
			}),
		).toBe("ASK VOLT · BUILD");
		expect(
			editorTopBorderLabelForState({
				bashMode: false,
				streaming: true,
				hasText: true,
				agentMode: "build",
				planReady: false,
			}),
		).toContain("STEER");
		expect(
			editorTopBorderLabelForState({
				bashMode: false,
				streaming: false,
				hasText: false,
				agentMode: "plan",
				planReady: false,
			}),
		).toBe("PLAN · READ-ONLY");
	});

	it("asks for a ready-plan decision with configured keys once the run settles", () => {
		setKeybindings(new KeybindingsManager(KEYBINDINGS, { "app.plan.togglePane": "alt+x" }));
		try {
			for (const agentMode of ["plan", "build"] as const) {
				const label = editorTopBorderLabelForState({
					bashMode: false,
					streaming: false,
					hasText: true,
					agentMode,
					planReady: true,
				});
				expect(label).toBe(
					`PLAN READY · ${keyDisplayText("app.plan.togglePane")} choose next step · ${keyDisplayText("tui.input.submit")} send feedback`,
				);
				expect(label).toMatch(/(Alt|Option)\+X choose next step/);
				// With the chooser focused, its own keys pick the step; typing still reaches the composer.
				expect(
					editorTopBorderLabelForState({
						bashMode: false,
						streaming: false,
						hasText: false,
						agentMode,
						planReady: true,
						planChooserFocused: true,
					}),
				).toBe("PLAN READY · Type to send feedback");
			}
		} finally {
			setKeybindings(new KeybindingsManager(KEYBINDINGS));
		}

		expect(
			editorTopBorderLabelForState({
				bashMode: false,
				streaming: true,
				hasText: false,
				agentMode: "plan",
				planReady: true,
			}),
		).toBe("PLAN · READ-ONLY");
		expect(
			editorTopBorderLabelForState({
				bashMode: true,
				streaming: false,
				hasText: true,
				agentMode: "plan",
				planReady: true,
			}),
		).toBe("SHELL");
	});

	const goal = (status: GoalStatus, items: GoalItemStatus[] = ["done", "open", "done", "unfinished", "open"]) => ({
		status,
		items: items.map((item, index) => ({ id: `${index + 1}`, text: `Outcome ${index + 1}`, status: item })),
	});
	const IDLE = { bashMode: false, streaming: false, hasText: false, agentMode: "build", planReady: false } as const;

	it.each([
		{ when: "its turn runs", state: { goal: goal("active"), streaming: true }, label: "GOAL · 2/5" },
		{ when: "it waits", state: { goal: goal("active") }, label: "GOAL · 2/5 · waiting · Escape stop" },
		{
			when: "it waits and the user types",
			state: { goal: goal("active"), hasText: true },
			label: "GOAL · 2/5 · waiting · Escape stop",
		},
		{ when: "it is stopped", state: { goal: goal("stopped") }, label: "GOAL · 2/5 · stopped · /goal resumes" },
		{
			when: "it is incomplete",
			state: { goal: goal("incomplete") },
			label: "GOAL · 2/5 · incomplete · /goal resumes",
		},
		{ when: "it is complete", state: { goal: goal("complete", ["done"]) }, label: "ASK VOLT · BUILD" },
		{ when: "its turn runs without outcomes", state: { goal: goal("active", []), streaming: true }, label: "GOAL" },
		{ when: "it waits without outcomes", state: { goal: goal("active", []) }, label: "GOAL · waiting · Escape stop" },
		{
			when: "it is stopped without outcomes",
			state: { goal: goal("stopped", []) },
			label: "GOAL · stopped · /goal resumes",
		},
		{ when: "a shell command is typed", state: { goal: goal("active"), bashMode: true }, label: "SHELL" },
	])("shows a goal when $when: $label", ({ state, label }) => {
		expect(editorTopBorderLabelForState({ ...IDLE, ...state })).toBe(label);
	});

	it("puts the steering label before a goal's while the user types during its turn", () => {
		const label = editorTopBorderLabelForState({ ...IDLE, goal: goal("active"), streaming: true, hasText: true });
		expect(label).toBe(editorTopBorderLabel("steer"));
	});

	it("names the interrupt key the user bound for a goal that waits", () => {
		setKeybindings(new KeybindingsManager(KEYBINDINGS, { "app.interrupt": "ctrl+x" }));
		try {
			expect(editorTopBorderLabelForState({ ...IDLE, goal: goal("active") })).toBe(
				"GOAL · 2/5 · waiting · Ctrl+X stop",
			);
		} finally {
			setKeybindings(new KeybindingsManager(KEYBINDINGS));
		}
	});

	it("says that the plan has no room whatever the label would be otherwise", () => {
		const idle = { bashMode: false, streaming: false, hasText: true, agentMode: "build", planReady: false } as const;
		for (const state of [
			idle,
			{ ...idle, bashMode: true },
			{ ...idle, agentMode: "plan" },
			{ ...idle, planReady: true },
			{ ...idle, planReady: true, planChooserFocused: true },
			{ ...idle, streaming: true },
			{ ...idle, goal: goal("active") },
		] as const) {
			expect(editorTopBorderLabelForState(state)).not.toContain("No room");
			expect(editorTopBorderLabelForState({ ...state, planHasNoRoom: true })).toMatch(/^No room to show the plan/);
		}
	});

	it("keeps idle and shell labels concise", () => {
		expect(editorTopBorderLabel("ask")).toBe("ASK VOLT");
		expect(
			editorTopBorderLabelForState({
				bashMode: true,
				streaming: true,
				hasText: true,
				agentMode: "plan",
				planReady: false,
			}),
		).toBe("SHELL");
	});
});
