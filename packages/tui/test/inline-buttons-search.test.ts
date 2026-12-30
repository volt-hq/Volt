import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ScrollView, Text, TuiAltScreen } from "../src/index.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function sgr(button: number, x: number, y: number, end: "M" | "m" = "M"): string {
	return `\x1b[<${button};${x + 1};${y + 1}${end}`;
}

function click(terminal: VirtualTerminal, x: number, y: number): void {
	terminal.sendInput(sgr(0, x, y, "M"));
	terminal.sendInput(sgr(0, x, y, "m"));
}

describe("Slice 3 AltScreenSearchComponent inline controls", () => {
	it("opens search via public openSearch() and navigates/closes with clickable controls", async (t) => {
		const terminal = new VirtualTerminal(80, 12);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(new ScrollView(new Text("alpha first\nbeta line\nalpha second", 0, 0), { primary: true }));
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		tui.openSearch();
		await terminal.waitForRender();

		// When query is empty, only the close control is shown on the controls row.
		let lines = terminal.getViewport();
		assert.ok(lines.some((line) => line.includes("Find transcript")));
		assert.ok(lines.some((line) => line.includes("× close")));
		assert.ok(!lines.some((line) => line.includes("↑ prev")));

		terminal.sendInput("alpha");
		await terminal.waitForRender();

		const findSearch = () => {
			const viewport = terminal.getViewport();
			const titleY = viewport.findIndex((line) => line.includes("Find transcript"));
			const controlsY = viewport.findIndex((line) => line.includes("↑ prev") && line.includes("↓ next"));
			assert.ok(titleY >= 0, "expected search title row");
			assert.ok(controlsY >= 0, "expected search controls row");
			return { title: viewport[titleY]!, controlsY, controls: viewport[controlsY]! };
		};

		let search = findSearch();
		assert.ok(search.title.includes("1/2"), `expected 1/2, got ${search.title}`);
		assert.ok(search.controls.includes("×"));

		// Click next (↓ next) -> 2/2
		click(terminal, search.controls.indexOf("↓ next") + 1, search.controlsY);
		await terminal.waitForRender();
		search = findSearch();
		assert.ok(search.title.includes("2/2"), `expected 2/2, got ${search.title}`);

		// Click previous (↑ prev) -> 1/2
		click(terminal, search.controls.indexOf("↑ prev") + 1, search.controlsY);
		await terminal.waitForRender();
		search = findSearch();
		assert.ok(search.title.includes("1/2"), `expected 1/2, got ${search.title}`);

		// Click close (×) -> search overlay closes
		click(terminal, search.controls.indexOf("×"), search.controlsY);
		await terminal.waitForRender();
		lines = terminal.getViewport();
		assert.ok(!lines.some((line) => line.includes("Find transcript")));
	});
});
