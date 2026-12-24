import { KeybindingsManager, setKeybindings } from "@hansjm10/volt-tui";
import { beforeAll, describe, expect, it } from "vitest";
import type { GoalState } from "../src/core/goal.ts";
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

	it("shows how far a goal is, and how to stop or resume it when no turn runs", () => {
		const label = (status: GoalState["status"], streaming: boolean, done = 1, hasText = false) =>
			editorTopBorderLabelForState({
				bashMode: false,
				streaming,
				hasText,
				agentMode: "build",
				planReady: false,
				goal: {
					id: "goal",
					sessionId: "session",
					objective: "Complete it",
					status,
					items: Array.from({ length: done * 3 }, (_, index) => ({
						id: `${index}`,
						text: `Outcome ${index}`,
						status: index < done ? "done" : "open",
					})),
					assumptions: [],
					checks: 0,
				},
			});
		expect(label("active", true)).toBe("GOAL · 1/3");
		expect(label("active", true, 0)).toBe("GOAL");
		expect(label("active", true, 1, true)).toContain("STEER");
		expect(label("active", false)).toBe(`GOAL · 1/3 · waiting · ${keyDisplayText("app.interrupt")} stop`);
		expect(label("stopped", false)).toBe("GOAL · 1/3 · stopped · /goal resumes");
		expect(label("complete", false)).toBe("ASK VOLT · BUILD");
		expect(label("incomplete", false)).toBe("ASK VOLT · BUILD");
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
