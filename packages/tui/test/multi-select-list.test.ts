import assert from "node:assert";
import { describe, it } from "node:test";
import { MultiSelectList } from "../src/components/multi-select-list.ts";
import { PLAIN_SEMANTIC_THEME } from "../src/styled-text.ts";
import { visibleWidth } from "../src/utils.ts";
import { KEYS, showTags, tagTheme } from "./semantic-test-theme.ts";

const items = [
	{ value: "lint", label: "Lint", description: "Run biome over the workspace" },
	{ value: "types", label: "Typecheck", description: "Run tsc --noEmit" },
	{ value: "e2e", label: "End-to-end", disabled: true },
	{ value: "unit", label: "Unit tests" },
];

describe("MultiSelectList", () => {
	it("renders checkboxes and descriptions within the width", () => {
		const list = new MultiSelectList(PLAIN_SEMANTIC_THEME, { items, selected: ["types"] });
		assert.deepStrictEqual(list.render(60).lines, [
			"› [ ] Lint        Run biome over the workspace",
			"  [x] Typecheck   Run tsc --noEmit",
			"  [ ] End-to-end",
			"  [ ] Unit tests",
		]);
		const narrow = list.render(20).lines;
		assert.deepStrictEqual(narrow[0], "› [ ] Lint");
		for (const line of narrow) assert.ok(visibleWidth(line) <= 20, line);
	});

	it("toggles items, skips disabled ones, and submits checked values in item order", () => {
		const list = new MultiSelectList(PLAIN_SEMANTIC_THEME, { items });
		const changes: string[][] = [];
		const submitted: string[][] = [];
		let cancelled = 0;
		list.onChange = (values) => changes.push(values);
		list.onSubmit = (values) => submitted.push(values);
		list.onCancel = () => cancelled++;

		list.handleInput(KEYS.up);
		list.handleInput(KEYS.space);
		list.handleInput(KEYS.up);
		list.handleInput(KEYS.space);
		list.handleInput(KEYS.down);
		list.handleInput(KEYS.down);
		list.handleInput(KEYS.space);
		list.handleInput(KEYS.enter);
		list.handleInput(KEYS.escape);

		assert.deepStrictEqual(changes, [["unit"], ["lint", "unit"]]);
		assert.deepStrictEqual(submitted, [["lint", "unit"]]);
		assert.strictEqual(cancelled, 1);
	});

	it("reports the item the cursor is on", () => {
		const list = new MultiSelectList(PLAIN_SEMANTIC_THEME, { items });
		assert.strictEqual(list.getCurrentItem()?.value, "lint");
		list.handleInput(KEYS.down);
		assert.strictEqual(list.getCurrentItem()?.value, "types");
		list.handleInput(KEYS.up);
		list.handleInput(KEYS.up);
		assert.strictEqual(list.getCurrentItem()?.value, "unit");
		list.setProps({ items: items.slice(0, 2) });
		assert.strictEqual(list.getCurrentItem()?.value, "types");
		assert.strictEqual(new MultiSelectList(PLAIN_SEMANTIC_THEME, { items: [] }).getCurrentItem(), undefined);
	});

	it("scrolls long lists and reports the position", () => {
		const many = Array.from({ length: 10 }, (_, index) => ({ value: `v${index}`, label: `Item ${index}` }));
		const list = new MultiSelectList(tagTheme, { items: many, maxVisible: 3 });
		list.handleInput(KEYS.pageDown);
		const firstPage = list.render(30).lines.map(showTags);
		assert.strictEqual(firstPage.length, 4);
		assert.ok(
			firstPage[2]!.startsWith("<accent>› </accent><accent>[ ] </accent><accent>Item 2</accent>"),
			firstPage[2],
		);
		assert.strictEqual(firstPage[3], "<muted>  (3/10)</muted>");

		list.handleInput(KEYS.pageDown);
		const secondPage = list.render(30).lines.map(showTags);
		assert.strictEqual(secondPage.length, 4);
		assert.ok(secondPage[0]!.includes("Item 2"), secondPage[0]);
		assert.ok(
			secondPage[2]!.startsWith("<accent>› </accent><accent>[ ] </accent><accent>Item 4</accent>"),
			secondPage[2],
		);
		assert.strictEqual(secondPage[3], "<muted>  (5/10)</muted>");
	});

	it("keeps user checks and the cursor across updates unless the selected prop changes", () => {
		const selected = ["lint"];
		const list = new MultiSelectList(PLAIN_SEMANTIC_THEME, { items, selected });
		list.handleInput(KEYS.down);
		list.handleInput(KEYS.space);
		list.setProps({ items: [{ value: "new", label: "New" }, ...items], selected });
		assert.deepStrictEqual(list.getSelectedValues(), ["lint", "types"]);
		assert.ok(list.render(40).lines[2]!.startsWith("› [x] Typecheck"));

		list.setProps({ items, selected: ["unit"] });
		assert.deepStrictEqual(list.getSelectedValues(), ["unit"]);
	});
});
