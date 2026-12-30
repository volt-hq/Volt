import assert from "node:assert/strict";
import { it } from "node:test";
import { decorateHover, hoverTargetAt, type PointerScene, visibleHoverRuns } from "../src/alt-screen-pointer.ts";
import { HStack } from "../src/components/h-stack.ts";
import { withInlineButtons } from "../src/inline-buttons.ts";
import { renderLayoutFrame } from "../src/layout.ts";
import { compositeLayoutLine, FrameLinks } from "../src/line-compositor.ts";
import { createRenderFrame } from "../src/render-frame.ts";
import { hyperlink } from "../src/terminal-image.ts";
import { stripTerminalSequences, wrapTextWithAnsi } from "../src/utils.ts";

const url = "https://example.org/";

it("splits a covered opening without conflating adjacent same-URL links", () => {
	const links = new FrameLinks();
	const base = hyperlink("ABCDE", url) + hyperlink("F", url);
	links.set(0, base, 6);
	const result = compositeLayoutLine(base, hyperlink("x", url), 2, 1, 6, links, 0);
	assert.equal(stripTerminalSequences(result), "ABxDEF");
	const first = links.at(0, 0);
	assert.equal(first?.url, url);
	assert.equal(links.at(0, 4), first);
	assert.equal(links.at(0, 2)?.url, url);
	assert.notEqual(links.at(0, 2), first);
	assert.equal(links.at(0, 5)?.url, url);
	assert.notEqual(links.at(0, 5), first);
	assert.ok(first);
	assert.deepEqual(links.runs(0, first), [
		{ start: 0, end: 2, link: first },
		{ start: 3, end: 5, link: first },
	]);
});

it("resolves one physical opening at a time and masks an overlapping button", () => {
	const lines = wrapTextWithAnsi(hyperlink("ABCDEFGH", url), 4);
	const frame = withInlineButtons(createRenderFrame(lines), [{ x: 1, y: 0, width: 2, onPress() {} }]);
	const layout = renderLayoutFrame({ render: () => frame, invalidate() {} }, 4, 2, () => {});
	const scene: PointerScene = { layout, focusedOverlay: undefined, overlay: false, linksEnabled: true };
	const first = hoverTargetAt(scene, 0, 0);
	assert.ok(first);
	const second = hoverTargetAt(scene, 0, 1);
	assert.ok(second);
	assert.notEqual(second, first);
	assert.deepEqual(visibleHoverRuns(scene, 1, second), [{ start: 0, end: 4 }]);
	assert.equal(hoverTargetAt(scene, 3, 0), first);
	assert.deepEqual(visibleHoverRuns(scene, 0, first), [
		{ start: 0, end: 1 },
		{ start: 3, end: 4 },
	]);
	assert.deepEqual(visibleHoverRuns({ ...scene, overlay: true }, 0, first), [{ start: 0, end: 4 }]);
	assert.equal(hoverTargetAt({ ...scene, linksEnabled: false }, 0, 0), undefined);
});

it("masks earlier registrations, deeper buttons, handlers and flashes inside a parent", () => {
	const text = { render: () => createRenderFrame(["abc"]), invalidate() {} };
	const child = { ...text, render: () => withInlineButtons(text.render(), [{ x: 1, y: 0, width: 2, onPress() {} }]) };
	const opaque = {
		...text,
		handleMouse() {
			assert.fail("must not probe a handler");
		},
	};
	const root = new HStack([text, child, opaque, text], {
		buttons: () => [
			{ x: 1, y: 0, width: 1, onPress() {} },
			{ x: 0, y: 0, width: 12, onPress() {} },
		],
	});
	const layout = renderLayoutFrame(root, 12, 1, () => {});
	layout.root.flashStarts = new Map([[0, 11]]);
	const scene: PointerScene = { layout, focusedOverlay: undefined, overlay: false, linksEnabled: true };
	const parent = hoverTargetAt(scene, 0, 0);
	assert.ok(parent);
	assert.equal(hoverTargetAt(scene, 7, 0), undefined);
	assert.deepEqual(visibleHoverRuns(scene, 0, parent), [
		{ start: 0, end: 1 },
		{ start: 2, end: 4 },
		{ start: 9, end: 11 },
	]);
});

it("protects higher-priority styles only on surviving cells after overlays and top cropping", () => {
	const line = hyperlink("ABCDE", url);
	const layout = renderLayoutFrame({ render: () => createRenderFrame(["", line]), invalidate() {} }, 5, 2, () => {});
	const { links } = layout.root;
	links.protect(1, { start: 1, end: 4 });
	const painted = compositeLayoutLine(line, hyperlink("X", url), 2, 1, 5, links, 1);
	links.cropTop(1);
	links.protect(0, { start: 3, end: 5 });
	const scene: PointerScene = { layout, overlay: true, focusedOverlay: undefined, linksEnabled: true };
	const original = hoverTargetAt(scene, 1, 0);
	const top = hoverTargetAt(scene, 2, 0);
	assert.ok(original && top);
	assert.equal(decorateHover(painted, scene, 0, original), painted.replace("AB", "\x1b[4mA\x1b[24mB"));
	assert.equal(decorateHover(painted, scene, 0, top), painted.replace("X", "\x1b[4mX\x1b[24m"));
});

it("excludes both cells of a clipped glyph and keeps the suffix in place", () => {
	for (const x of [1, 2]) {
		const links = new FrameLinks();
		const base = hyperlink("a界b", url);
		links.set(0, base, 4);
		const result = compositeLayoutLine(base, "x", x, 1, 4, links, 0);
		assert.equal(stripTerminalSequences(result), x === 1 ? "ax b" : "a xb");
		assert.equal(links.at(0, 1), undefined);
		assert.equal(links.at(0, 2), undefined);
		const first = links.at(0, 0);
		assert.ok(first);
		assert.equal(first.url, url);
		assert.equal(links.at(0, 3), first);
		assert.deepEqual(links.runs(0, first), [
			{ start: 0, end: 1, link: first },
			{ start: 3, end: 4, link: first },
		]);
	}
	for (const x of [1, 2]) {
		const links = new FrameLinks();
		const base = hyperlink("a界", url);
		links.set(0, base, 3);
		const first = links.at(0, 0);
		const result = compositeLayoutLine(base, "x", x, 1, 3, links, 0);
		assert.equal(stripTerminalSequences(result), x === 1 ? "ax " : "a x");
		assert.equal(links.at(0, 0), first);
		assert.equal(links.at(0, 1), undefined);
		assert.equal(links.at(0, 2), undefined);
	}
	const clipped = new FrameLinks();
	clipped.set(0, hyperlink("a界", url), 2);
	assert.equal(clipped.at(0, 1), undefined);
});
