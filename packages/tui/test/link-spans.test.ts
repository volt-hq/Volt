import assert from "node:assert/strict";
import { it } from "node:test";
import { compositeLayoutLine, FrameLinks } from "../src/line-compositor.ts";
import { hyperlink } from "../src/terminal-image.ts";
import { stripTerminalSequences } from "../src/utils.ts";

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
		assert.equal(links.at(0, 0)?.url, url);
		assert.equal(links.at(0, 3), links.at(0, 0));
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
