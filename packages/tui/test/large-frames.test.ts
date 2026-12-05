import assert from "node:assert";
import { describe, it } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { TerminalOutput } from "../src/components/terminal-output.ts";
import { VStack } from "../src/components/v-stack.ts";
import { renderLayoutFrame } from "../src/layout.ts";
import { concatRenderFrames, createRenderFrame, type ImagePlacement, type RenderFrame } from "../src/render-frame.ts";
import { PLAIN_SEMANTIC_THEME } from "../src/styled-text.ts";
import { type Component, Container } from "../src/tui.ts";

// More lines than V8 accepts as call arguments (about 125k at stack depth 0), so a spread of one frame throws.
const LARGE = 300_000;

class LinesComponent implements Component {
	private readonly lines: readonly string[];

	constructor(lines: readonly string[]) {
		this.lines = lines;
	}

	render(): RenderFrame {
		return createRenderFrame(this.lines);
	}

	invalidate(): void {}
}

function numberedLines(count: number, prefix = "line"): string[] {
	return Array.from({ length: count }, (_, index) => `${prefix} ${index}`);
}

/** A transcript as the TUI builds it: many small rows in one container, nested in a document with a header. */
function transcriptDocument(totalLines: number): Container {
	const chat = new Container();
	const rowLines = 10;
	for (let row = 0; row < totalLines / rowLines; row++) {
		chat.addChild(new LinesComponent(numberedLines(rowLines, `row ${row}`)));
	}
	const document = new Container();
	document.addChild(new LinesComponent(["header"]));
	document.addChild(chat);
	return document;
}

describe("frames past the call-argument limit", () => {
	it("concatenates a frame of 300k lines and translates images below it", () => {
		const image: ImagePlacement = {
			top: 0,
			anchor: 0,
			left: 0,
			columns: 1,
			rows: 1,
			protocol: "kitty",
			sequence: "",
			exactSequence: false,
		};
		const frame = concatRenderFrames([
			createRenderFrame(["first"]),
			createRenderFrame(numberedLines(LARGE)),
			createRenderFrame(["last"], [image]),
		]);
		assert.strictEqual(frame.lines.length, LARGE + 2);
		assert.strictEqual(frame.lines[1], "line 0");
		assert.strictEqual(frame.lines[LARGE], `line ${LARGE - 1}`);
		assert.strictEqual(frame.lines[LARGE + 1], "last");
		assert.deepStrictEqual(
			frame.images.map((placement) => [placement.top, placement.anchor]),
			[[LARGE + 1, LARGE + 1]],
		);
	});

	it("renders a container nesting a 300k-line transcript", () => {
		const lines = transcriptDocument(LARGE).render(80).lines;
		assert.strictEqual(lines.length, LARGE + 1);
		assert.strictEqual(lines[0], "header");
		assert.strictEqual(lines[LARGE], `row ${LARGE / 10 - 1} 9`);
	});

	it("renders a VStack child of 300k lines", () => {
		const stack = new VStack([{ component: new LinesComponent(numberedLines(LARGE)) }], { gap: 1 });
		const lines = stack.render(80).lines;
		assert.strictEqual(lines.length, LARGE);
		assert.strictEqual(lines[LARGE - 1], `line ${LARGE - 1}`);
	});

	it("lays out and scrolls a 300k-line transcript in a scroll view", () => {
		const scrollView = new ScrollView(transcriptDocument(LARGE), { follow: "end", primary: true });
		const atEnd = renderLayoutFrame(scrollView, 80, 3, () => {});
		assert.deepStrictEqual(atEnd.lines, [
			`row ${LARGE / 10 - 1} 7`,
			`row ${LARGE / 10 - 1} 8`,
			`row ${LARGE / 10 - 1} 9`,
		]);

		scrollView.scrollToStart();
		const atStart = renderLayoutFrame(scrollView, 80, 3, () => {});
		assert.deepStrictEqual(atStart.lines, ["header", "row 0 0", "row 0 1"]);
	});

	it("appends 300k terminal output lines at once", () => {
		const output = new TerminalOutput(PLAIN_SEMANTIC_THEME, { lines: [], maxLines: LARGE });
		output.appendLines(numberedLines(LARGE));
		const lines = output.render(80).lines;
		assert.strictEqual(lines.length, LARGE);
		assert.strictEqual(lines[LARGE - 1], `line ${LARGE - 1}`);
	});
});
