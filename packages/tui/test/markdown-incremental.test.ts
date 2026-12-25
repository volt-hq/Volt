import assert from "node:assert";
import { describe, it } from "node:test";
import { type DefaultTextStyle, Markdown, type MarkdownTheme } from "../src/components/markdown.ts";
import { defaultMarkdownTheme } from "./test-themes.ts";

// A streamed message is rendered again after every update. Markdown keeps the lines of each
// top-level block between renders, so these tests hold that reuse to two things: the output is
// exactly what a fresh render gives, and an unchanged block is not rendered a second time.

const DOCUMENT = [
	"# Streaming *notes*",
	"",
	"A paragraph with **bold**, `code`, a [link](https://example.com), and a [reference][ref] that",
	"wraps across more than one line of the terminal when the width is small enough.",
	"",
	"- first item",
	"- second item",
	"    - nested item with a longer line that has to wrap somewhere",
	"",
	"3. third",
	"4. fourth",
	"",
	"```ts",
	"export function add(left: number, right: number) {",
	"\treturn left + right;",
	"}",
	"```",
	"",
	"> A quoted observation",
	"> with a continuation.",
	"",
	"| Metric | Value |",
	"| --- | ---: |",
	"| frames | bounded |",
	"",
	"---",
	"",
	"<details>raw html</details>",
	"",
	"Unicode stays intact: 東京, café.",
	"",
	"[ref]: https://example.com/reference",
	"",
	"A closing paragraph after the definition.",
	"",
].join("\n");

function fresh(text: string, width: number, style?: DefaultTextStyle, paddingY = 0): readonly string[] {
	return new Markdown(text, 1, paddingY, defaultMarkdownTheme, style).render(width).lines;
}

/** A theme that counts how many code blocks it was asked to highlight. */
function countingTheme(): { theme: MarkdownTheme; highlighted: () => number } {
	let highlighted = 0;
	return {
		theme: {
			...defaultMarkdownTheme,
			highlightCode: (code) => {
				highlighted += 1;
				return code.split("\n");
			},
		},
		highlighted: () => highlighted,
	};
}

describe("Markdown incremental rendering", () => {
	it("matches a fresh render at every prefix of a growing document", () => {
		const markdown = new Markdown("", 1, 0, defaultMarkdownTheme);
		for (let length = 1; length <= DOCUMENT.length; length++) {
			const prefix = DOCUMENT.slice(0, length);
			markdown.setText(prefix);
			assert.deepStrictEqual(markdown.render(60).lines, fresh(prefix, 60), `prefix of ${length} characters`);
		}
	});

	it("matches a fresh render with a default text style, a background, and vertical padding", () => {
		const style: DefaultTextStyle = {
			color: (text) => `\x1b[36m${text}\x1b[39m`,
			bgColor: (text) => `\x1b[44m${text}\x1b[49m`,
			italic: true,
		};
		const markdown = new Markdown("", 1, 1, defaultMarkdownTheme, style);
		for (let length = 7; length <= DOCUMENT.length; length += 7) {
			const prefix = DOCUMENT.slice(0, length);
			markdown.setText(prefix);
			assert.deepStrictEqual(
				markdown.render(48).lines,
				fresh(prefix, 48, style, 1),
				`prefix of ${length} characters`,
			);
		}
	});

	it("matches a fresh render when the width changes between updates", () => {
		const markdown = new Markdown("", 1, 0, defaultMarkdownTheme);
		const widths = [80, 40, 40, 100, 24];
		let step = 0;
		for (let length = 11; length <= DOCUMENT.length; length += 11) {
			const prefix = DOCUMENT.slice(0, length);
			const width = widths[step++ % widths.length] ?? 80;
			markdown.setText(prefix);
			assert.deepStrictEqual(markdown.render(width).lines, fresh(prefix, width), `width ${width} at ${length}`);
		}
	});

	it("matches a fresh render when the text is replaced or shortened", () => {
		const markdown = new Markdown(DOCUMENT, 1, 0, defaultMarkdownTheme);
		markdown.render(60);
		const edited = DOCUMENT.replace("second item", "second item, edited").replace("| frames | bounded |\n", "");
		for (const text of [edited, DOCUMENT.slice(0, 200), "", "short", DOCUMENT]) {
			markdown.setText(text);
			assert.deepStrictEqual(markdown.render(60).lines, fresh(text, 60));
		}
	});

	it("renders an earlier paragraph again when a link definition for it arrives", () => {
		const markdown = new Markdown("See the [guide][g] first.\n\nMore text.\n", 1, 0, defaultMarkdownTheme);
		const before = markdown.render(60).lines.join("\n");
		assert.ok(before.includes("[guide][g]"), "an unresolved reference is shown as written");

		const withDefinition = "See the [guide][g] first.\n\nMore text.\n\n[g]: https://example.com/guide\n";
		markdown.setText(withDefinition);
		const after = markdown.render(60).lines;
		assert.deepStrictEqual(after, fresh(withDefinition, 60));
		assert.ok(!after.join("\n").includes("[guide][g]"), "the reference now renders as a link");
	});

	it("does not render an unchanged block again as the document grows", () => {
		const { theme, highlighted } = countingTheme();
		let text = "Intro.\n\n```ts\nconst value = 1;\n```\n\n";
		const markdown = new Markdown(text, 1, 0, theme);
		markdown.render(60);
		assert.strictEqual(highlighted(), 1);

		for (const addition of ["First ", "paragraph.\n\n", "Second paragraph", " keeps growing.\n"]) {
			text += addition;
			markdown.setText(text);
			markdown.render(60);
		}
		assert.strictEqual(highlighted(), 1, "the code block was highlighted once for five renders");
	});

	it("renders every block again after invalidate, and at a new width", () => {
		const { theme, highlighted } = countingTheme();
		const markdown = new Markdown("```ts\nconst value = 1;\n```\n\nTail.\n", 1, 0, theme);
		markdown.render(60);
		markdown.invalidate();
		markdown.render(60);
		assert.strictEqual(highlighted(), 2, "a theme change must not reuse lines rendered with the old theme");
		markdown.render(40);
		assert.strictEqual(highlighted(), 3, "lines rendered for another width are not reused");
	});
});

/** The output line as text: no styles and no padding. */
function plain(line: string): string {
	return line.replace(/\x1b\[[\d;]*m/g, "").trim();
}

/**
 * Grow `text` one character at a time, and hold every render to the settled lines of all renders before it: they stay
 * its first lines. Returns the lines that were settled before the last character.
 */
function settledWhileGrowing(text: string, width: number): string[] {
	const markdown = new Markdown("", 1, 0, defaultMarkdownTheme);
	let settled: readonly string[] = [];
	for (let length = 0; length <= text.length; length++) {
		const prefix = text.slice(0, length);
		markdown.setText(prefix);
		const { lines } = markdown.render(width);
		assert.deepStrictEqual(
			lines.slice(0, settled.length),
			settled,
			`width ${width}, after ${JSON.stringify(prefix)}`,
		);
		const count = markdown.settledLines(width);
		if (length < text.length && count > settled.length) settled = lines.slice(0, count);
	}
	return settled.map(plain).filter((line) => line !== "");
}

const TABLE = ["| Name | Value |", "| --- | --- |", "| a | short |", "| longer name | a much wider value |"].join("\n");

/** Texts as a reply streams them, and the lines of each that settled before its last character, at 60 columns. */
const GROWING: readonly (readonly [name: string, text: string, settled: readonly string[]])[] = [
	["paragraphs", "First\nparagraph.\n\nSecond one.\n\nThird.", ["First", "paragraph.", "Second one."]],
	["a heading and a rule", "# Title\n\nText.\n\n---\n\nMore.", ["Title", "Text.", "─".repeat(58)]],
	["a tight list", "Intro:\n- one\n- two\n- three", ["Intro:"]],
	["a list that turns loose", "- one\n- two\n\n- three\n\nAfter.", ["- one", "- two", "- three"]],
	["a nested list", "1. one\n   - inner\n   - more\n2. two\n\nAfter.", ["1. one", "- inner", "- more", "2. two"]],
	["a table", `Intro.\n\n${TABLE}`, ["Intro."]],
	[
		"a table with text after it",
		`${TABLE}\n\nAfter.`,
		[
			"┌─────────────┬────────────────────┐",
			"│ Name        │ Value              │",
			"├─────────────┼────────────────────┤",
			"│ a           │ short              │",
			"├─────────────┼────────────────────┤",
			"│ longer name │ a much wider value │",
			"└─────────────┴────────────────────┘",
		],
	],
	[
		"fenced code",
		"Text.\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```",
		["Text.", "```ts", "const a = 1;", "const b = 2;"],
	],
	["code whose fence closes", "```\na\nb\n```\n\nAfter.", ["```", "a", "b", "```"]],
	["indented code", "Text.\n\n    a = 1\n    b = 2\n    c = 3", ["Text.", "```", "a = 1", "b = 2"]],
	["a quote", "> quoted\n> text\nlazily continued\n\nAfter.", ["│ quoted", "│ text", "│ lazily continued"]],

	// The first characters of a line can still join it to the block before.
	["a number that becomes the list's next item", "Text.\n\n1. a\n2. b\n\n3. c", ["Text."]],
	["a number that stays text", "1. a\n2. b\n\n3 things", ["1. a", "2. b"]],
	["a # that becomes text", "Text.\n\nFixes\n#123", ["Text."]],
	["a rule that becomes text", "Text.\n\nsome\n***bold***", ["Text."]],
	["a rule that becomes a list item", "- a\n- b\n\n- - - c", []],
	["a list item that becomes a rule", "Text\n* * *\n\nAfter.", ["Text", "─".repeat(58)]],
	["a # that becomes a table row", "| a |\n| - |\n| b |\n#1", []],
	["half a table delimiter row", "Text.\n\nabove\na | b\n--|-- no", ["Text."]],
	["a table under text", "Text.\n\nabove\na | b\n--|--\nx | y", ["Text.", "above"]],
	["an opening fence that is inline code", "Text.\n\nsee\n```x```", ["Text."]],
	["a rule in a text that an underline makes a heading", "Text.\n\nab\n***\nTitle\n===", ["Text."]],
	["a bare list marker in such a text", "Text.\n\nab\n***\n1.\nTitle\n===", ["Text."]],
];

describe("Markdown settled lines", () => {
	for (const [name, text, settled] of GROWING) {
		it(`never change as the text grows: ${name}`, () => {
			assert.deepStrictEqual(settledWhileGrowing(text, 60), settled);
			settledWhileGrowing(text, 12);
		});
	}

	it("never change in a document of every block, with vertical padding counted", () => {
		// Without its link definition, which changes the paragraph that refers to it.
		const text = DOCUMENT.replace("[ref]: https://example.com/reference\n\n", "");
		for (const width of [60, 24]) assert.ok(settledWhileGrowing(text, width).length > 20);

		const padded = new Markdown("First.\n\nSecond.", 1, 2, defaultMarkdownTheme);
		assert.deepStrictEqual(padded.render(20).lines.slice(0, padded.settledLines(20)).map(plain), [
			"",
			"",
			"First.",
			"",
		]);
	});

	it("leave out every row of the code line being written, and an opening line without its line break", () => {
		const markdown = new Markdown("", 0, 0, { ...defaultMarkdownTheme, codeBlockIndent: "" });
		const settled = (text: string): string[] => {
			markdown.setText(text);
			return markdown.render(10).lines.slice(0, markdown.settledLines(10)).map(plain);
		};
		assert.deepStrictEqual(settled("```j"), []);
		assert.deepStrictEqual(settled("```js\n"), ["```js"]);
		assert.deepStrictEqual(settled("```js\n0123456789abcdefghij0123"), ["```js"]);
		assert.deepStrictEqual(settled("```js\n0123456789abc\nnext"), ["```js", "0123456789", "abc"]);
		assert.deepStrictEqual(settled("```js\n0123456789abc\nnext\n```"), ["```js", "0123456789", "abc"]);
	});

	it("are none for empty text, and follow the text and the width", () => {
		const markdown = new Markdown("", 0, 1, defaultMarkdownTheme);
		assert.strictEqual(markdown.settledLines(20), 0);
		markdown.setText("one two three\n\nlast");
		assert.strictEqual(markdown.settledLines(20), 3);
		assert.strictEqual(markdown.settledLines(6), 5);
		markdown.setText(" \n ");
		assert.strictEqual(markdown.settledLines(6), 0);
	});
});
