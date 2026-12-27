import assert from "node:assert";
import { describe, it } from "node:test";
import { Box } from "../src/components/box.ts";
import { HStack } from "../src/components/h-stack.ts";
import { Image } from "../src/components/image.ts";
import { Text } from "../src/components/text.ts";
import {
	concatRenderFrames,
	createRenderFrame,
	type ImagePlacement,
	mapRenderFrameLines,
	padRenderFrameRows,
	prefixRenderFrame,
	type RenderFrame,
	sliceRenderFrame,
	spliceRenderFrameRows,
	translateRenderFrame,
} from "../src/render-frame.ts";
import { resetCapabilitiesCache, setCapabilities, setCellDimensions } from "../src/terminal-image.ts";
import { solidPngBase64 } from "./test-png.ts";

const sequence = "\x1b]1337;File=inline=1:AAAA\x07";
const itermPlacement: ImagePlacement = {
	top: 0,
	left: 0,
	columns: 4,
	rows: 3,
	protocol: "iterm2",
	hiddenTopRows: 0,
	contentKey: "iterm-test",
	renderSequence: (hiddenTopRows, visibleRows) => (hiddenTopRows === 0 && visibleRows === 3 ? sequence : null),
};
const imageFrame = createRenderFrame(["", "", ""], [itermPlacement]);

function expectITermPlacement(
	frame: RenderFrame,
	expected: { top: number; left: number; rows: number; hiddenTopRows: number },
): void {
	const placement = frame.images.find((image) => image.protocol === "iterm2");
	assert.ok(placement);
	assert.deepStrictEqual(
		{
			top: placement.top,
			left: placement.left,
			rows: placement.rows,
			hiddenTopRows: placement.hiddenTopRows,
		},
		expected,
	);
	assert.ok(placement.renderSequence(placement.hiddenTopRows, placement.rows)?.includes("\x1b]1337;File="));
	assert.ok(frame.lines.every((line) => !line.includes("\x1b]1337;File=")));
}

describe("render-frame composition", () => {
	it("composes real iTerm2 Image output out-of-band through stacks and frame transforms", () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				solidPngBase64(20, 30),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3 },
			);
			const horizontal = new HStack([
				{ component: image, basis: 6, shrink: 0 },
				{ component: new Text("right", 0, 0), basis: 6, shrink: 0 },
			]).render(12);
			expectITermPlacement(horizontal, { top: 0, left: 0, rows: 3, hiddenTopRows: 0 });

			const vertical = concatRenderFrames([createRenderFrame(["header"]), horizontal]);
			expectITermPlacement(vertical, { top: 1, left: 0, rows: 3, hiddenTopRows: 0 });
			const prefixed = prefixRenderFrame(vertical, "│ ");
			expectITermPlacement(prefixed, { top: 1, left: 2, rows: 3, hiddenTopRows: 0 });
			const spliced = spliceRenderFrameRows(prefixed, 1, 0, createRenderFrame(["inserted"]));
			expectITermPlacement(spliced, { top: 2, left: 2, rows: 3, hiddenTopRows: 0 });
			const sliced = sliceRenderFrame(spliced, 1, 5);
			expectITermPlacement(sliced, { top: 1, left: 2, rows: 3, hiddenTopRows: 0 });
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("translates placements through vertical, horizontal, slice, splice, and padding transforms", () => {
		const stacked = concatRenderFrames([createRenderFrame(["header"]), imageFrame, createRenderFrame(["tail"])]);
		assert.deepStrictEqual(
			stacked.images.map(({ top, left, rows, hiddenTopRows }) => ({ top, left, rows, hiddenTopRows })),
			[{ top: 1, left: 0, rows: 3, hiddenTopRows: 0 }],
		);

		const prefixed = prefixRenderFrame(stacked, "│ ");
		assert.strictEqual(prefixed.images[0]?.left, 2);

		const sliced = sliceRenderFrame(stacked, 1, 4);
		assert.deepStrictEqual(
			sliced.images.map(({ top, rows, hiddenTopRows }) => ({ top, rows, hiddenTopRows })),
			[{ top: 0, rows: 3, hiddenTopRows: 0 }],
		);
		const partialITerm = sliceRenderFrame(imageFrame, 1);
		assert.deepStrictEqual(partialITerm.images, []);

		const kittyPlacement: ImagePlacement = {
			top: 0,
			left: 2,
			columns: 4,
			rows: 3,
			protocol: "kitty",
			imageId: 9,
			hiddenTopRows: 0,
			contentKey: "kitty-test",
			renderSequence: (hidden, vis) => `kitty:${hidden}:${vis}`,
		};
		const clippedKitty = sliceRenderFrame(createRenderFrame(["", "", ""], [kittyPlacement]), 1, 3);
		assert.deepStrictEqual(
			clippedKitty.images.map(({ top, left, rows, hiddenTopRows }) => ({ top, left, rows, hiddenTopRows })),
			[{ top: 0, left: 2, rows: 2, hiddenTopRows: 1 }],
		);
		assert.strictEqual(clippedKitty.images[0]?.renderSequence(1, 2), "kitty:1:2");

		const spliced = spliceRenderFrameRows(stacked, 1, 0, createRenderFrame(["inserted"]));
		assert.deepStrictEqual(
			spliced.images.map(({ top }) => top),
			[2],
		);

		const padded = padRenderFrameRows(imageFrame, 2, 1);
		assert.deepStrictEqual(
			padded.images.map(({ top }) => top),
			[2],
		);

		const translated = translateRenderFrame(imageFrame, 3, 5);
		assert.deepStrictEqual(
			translated.images.map(({ top, left }) => ({ top, left })),
			[{ top: 3, left: 5 }],
		);
	});

	it("preserves out-of-band placements across mapRenderFrameLines", () => {
		const mapped = mapRenderFrameLines(imageFrame, (line) => `prefix:${line}`);
		assert.deepStrictEqual(mapped.lines, ["prefix:", "prefix:", "prefix:"]);
		assert.strictEqual(mapped.images.length, 1);
		assert.strictEqual(mapped.images[0]?.top, 0);
	});

	it("invalidates Box caches when placement metadata changes without line changes", () => {
		let childFrame = imageFrame;
		const box = new Box(1, 0);
		box.addChild({
			render: () => childFrame,
			invalidate: () => {},
		});
		assert.strictEqual(box.render(20).images[0]?.left, 1);
		childFrame = translateRenderFrame(imageFrame, 0, 3);
		assert.strictEqual(box.render(20).images[0]?.left, 4);
	});

	it("rejects row splices that split an image", () => {
		assert.throws(() => spliceRenderFrameRows(imageFrame, 1, 0, createRenderFrame(["inserted"])), /splits an image/);
	});
});
