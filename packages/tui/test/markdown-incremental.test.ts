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
