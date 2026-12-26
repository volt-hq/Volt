/**
 * What says that something happened keeps its line on the screen (#1802): the
 * info notices of extensions and Volt's own lines about ended work. Only
 * Volt's answers to a key or a command replace each other.
 */

import type { TuiMode } from "@hansjm10/volt-tui";
import chalk from "chalk";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionDefinition, ExtensionFactory } from "../../../src/core/extensions/index.ts";
import { scout } from "../delegated-subagents.ts";
import {
	createTuiHarness,
	type TuiHarness,
	type TuiHarnessOptions,
	type TuiModeFixture,
	waitForScreen,
} from "../tui-harness.ts";

const CTRL_P = "\x10";

const chalkLevel = chalk.level;
const harnesses: TuiHarness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	chalk.level = chalkLevel;
});

async function start(tuiMode: TuiMode, options: TuiHarnessOptions): Promise<TuiModeFixture> {
	const harness = await createTuiHarness({
		globalSettings: {
			theme: "dark",
			quietStartup: true,
			lsp: { enabled: false },
			compaction: { enabled: false },
			retry: { enabled: false },
		},
		models: ["faux-1", "faux-2", "faux-3"].map((id) => ({ id, reasoning: false })),
		subagents: [scout()],
		whenUnattached: "keep",
		permissions: ["exec"],
		...options,
	});
	harnesses.push(harness);
	return await harness.startMode({ tuiMode, columns: 100, rows: 40 });
}

/** Wait until the terminal shows each of `lines`; resolves the rows that hold one, from the top. */
async function rowsOf(tui: TuiModeFixture, ...lines: string[]): Promise<string[]> {
	return (await waitForScreen(tui, ...lines))
		.split("\n")
		.map((row) => row.trim())
		.filter((row) => lines.some((line) => row.includes(line)));
}

/** The style of the cell where `text` starts on the screen. */
function styleOf(tui: TuiModeFixture, text: string): ReturnType<TuiModeFixture["terminal"]["getCellStyle"]> {
	const rows = tui.terminal.getViewport();
	const row = rows.findIndex((shown) => shown.includes(text));
	if (row === -1) throw new Error(`The terminal does not show ${text}:\n${rows.join("\n")}`);
	return tui.terminal.getCellStyle(rows[row]!.indexOf(text), row);
}

/** `/run <task>` runs a subagent to its end and says so; `/quiet <task>` does without saying it. */
const runs: ExtensionFactory = (volt) => {
	volt.registerCommand("run", {
		handler: async (task, ctx) => {
			const run = await ctx.subagents.start({ agent: "scout", task });
			await run.ended;
			ctx.ui.notify(`${task} ended`);
		},
	});
	volt.registerCommand("quiet", {
		handler: async (task, ctx) => {
			const run = await ctx.subagents.start({ agent: "scout", task });
			await run.ended;
		},
	});
};

/** Says in `model_select` which model was picked. */
const announcing = (id: string): ExtensionDefinition => ({
	manifest: { id, displayName: id },
	factory: (volt) => {
		volt.on("model_select", (event, ctx) => ctx.ui.notify(`${id} saw ${event.model.id}`));
	},
});

describe.each(["regular", "fullscreen"] as const)("regression #1802: a notice keeps its line (%s)", (tuiMode) => {
	it("beside Volt's line about the run whose end it tells", async () => {
		const tui = await start(tuiMode, { extension: runs });
		await tui.submit("/run alpha");
		expect(await rowsOf(tui, "alpha ended", "scout: alpha completed")).toHaveLength(2);
	});

	it("as each notice of an extension's own work does, before Volt's line about its end", async () => {
		const tui = await start(tuiMode, {
			extension: (volt) => {
				volt.registerWorkKind("lead");
				volt.registerCommand("lead", {
					handler: async (_args, ctx) => {
						await ctx.startWork("lead", { title: "The lead" }, async () => {
							for (const decision of ["first", "second", "third"]) ctx.ui.notify(`Decided the ${decision}`);
							return { outcome: "completed" };
						});
					},
				});
			},
		});
		await tui.submit("/lead");
		const lines = ["Decided the first", "Decided the second", "Decided the third", "The lead completed"];
		expect(await rowsOf(tui, ...lines)).toEqual(lines);
	});

	it("and so does Volt's line about each of two runs that end one after the other", async () => {
		const tui = await start(tuiMode, { extension: runs });
		await tui.submit("/quiet alpha");
		await waitForScreen(tui, "scout: alpha completed");
		await tui.submit("/quiet beta");
		expect(await rowsOf(tui, "scout: alpha completed", "scout: beta completed")).toHaveLength(2);
	});

	it("beside another extension's in the same event, and Volt's answer to /model", async () => {
		const tui = await start(tuiMode, { extensions: [announcing("one"), announcing("two")] });
		await tui.submit("/model faux-2");
		const lines = ["Model: faux-2", "one saw faux-2", "two saw faux-2"];
		expect((await rowsOf(tui, ...lines)).sort()).toEqual(lines);
	});

	it("before one status line, which each Ctrl+P rewrites", async () => {
		const tui = await start(tuiMode, {
			extension: (volt) => {
				volt.registerCommand("twice", {
					handler: async (_args, ctx) => {
						ctx.ui.notify("First of two");
						ctx.ui.notify("Second of two");
					},
				});
			},
		});
		await tui.submit("/twice");
		await waitForScreen(tui, "Second of two");
		for (const model of ["faux-2", "faux-3", "faux-1"]) {
			tui.terminal.sendInput(CTRL_P);
			await vi.waitFor(() => expect(tui.store.state.model?.modelId).toBe(model));
			await waitForScreen(tui, `Switched to ${model}`);
		}
		expect(await rowsOf(tui, "First of two", "Second of two", "Switched to")).toEqual([
			"First of two",
			"Second of two",
			"Switched to faux-1",
		]);
	});

	it("in the looks it had: dimmed, with its styled spans, and without a prefix", async () => {
		// Without a terminal, chalk draws no bold text.
		chalk.level = 3;
		const tui = await start(tuiMode, {
			extension: (volt) => {
				volt.registerWorkKind("deploy");
				volt.registerCommand("deploy", {
					handler: async (_args, ctx) => {
						ctx.ui.notify([{ text: "Deployed", token: "success", bold: true }, { text: " to staging" }]);
						await ctx.startWork("deploy", { title: "Deploy web" }, async () => ({ outcome: "completed" }));
					},
				});
			},
		});
		await tui.submit("/deploy");
		expect(await rowsOf(tui, "Deployed to staging", "Deploy web completed")).toEqual([
			"Deployed to staging",
			"Deploy web completed",
		]);
		tui.terminal.sendInput(CTRL_P);
		await waitForScreen(tui, "Switched to faux-2");
		expect(styleOf(tui, "Deployed").bold).toBe(true);
		expect(styleOf(tui, "to staging").bold).toBe(false);
		expect(styleOf(tui, "Deployed").foreground).not.toBe(styleOf(tui, "to staging").foreground);
		expect(styleOf(tui, "Deploy web completed")).toEqual(styleOf(tui, "Switched to"));
	});

	it("and work that delivers a notice to the agent still gets no line about its end", async () => {
		const tui = await start(tuiMode, {
			extension: (volt) => {
				volt.registerWorkKind("sweep", { delivery: "message" });
				volt.registerCommand("sweep", {
					handler: async (_args, ctx) => {
						await ctx.startWork("sweep", { title: "Sweep the repo" }, async () => ({ outcome: "completed" }));
					},
				});
			},
		});
		await tui.submit("/sweep");
		await waitForScreen(tui, "Notice for the next turn: Sweep the repo completed");
		expect(await rowsOf(tui, "Sweep the repo completed")).toEqual([
			"Notice for the next turn: Sweep the repo completed",
		]);
	});
});
