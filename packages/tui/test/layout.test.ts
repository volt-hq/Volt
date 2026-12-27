import assert from "node:assert";
import { describe, it } from "node:test";
import { HStack } from "../src/components/h-stack.ts";
import { Image } from "../src/components/image.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { getScrollersAt, hitTestBox, type LayoutBox, type LayoutRect, renderLayoutFrame } from "../src/layout.ts";
import { concatRenderFrames, createRenderFrame, type ImagePlacement } from "../src/render-frame.ts";
import { resetCapabilitiesCache, setCapabilities, setCellDimensions } from "../src/terminal-image.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { solidPngBase64 } from "./test-png.ts";

function visibleLines(lines: string[]): string[] {
	return lines.map((line) => stripTerminalSequences(line).trimEnd());
}

function assertImageWithRightSibling(image: Image, protocol: "kitty" | "sixel"): void {
	const stack = new HStack([
		{ component: image, basis: 6, shrink: 0 },
		{ component: new Text("right", 0, 0), basis: 6, shrink: 0 },
	]);
	const direct = stack.render(12);
	const constrained = renderLayoutFrame(stack, 12, 1, () => {});

	for (const frame of [direct, constrained]) {
		assert.strictEqual(frame.images.length, 1);
		assert.strictEqual(frame.images[0]?.protocol, protocol);
		assert.strictEqual(frame.images[0]?.left, 0);
		assert.strictEqual(stripTerminalSequences(frame.lines[0] ?? "").trimEnd(), "      right");
	}
}

function renderHStackTopCrop(image: Image): { line: string; placement: ImagePlacement | undefined } {
	const row = new HStack([
		{ component: image, basis: 6, shrink: 0 },
		{ component: new Text("one\ntwo\nthree\nfour", 0, 0), basis: 6, shrink: 0 },
	]);
	const scrollView = new ScrollView(row);
	renderLayoutFrame(scrollView, 12, 2, () => {});
	scrollView.scrollTo(2);
	const frame = renderLayoutFrame(scrollView, 12, 2, () => {});
	return { line: frame.lines[0] ?? "", placement: frame.images[0] };
}

function renderInsetTopCrop(image: Image): { line: string; placement: ImagePlacement | undefined } {
	const scrollView = new ScrollView({
		render: (width) => concatRenderFrames([image.render(width), createRenderFrame(["tail"])]),
		invalidate: () => image.invalidate(),
	});
	const root = new HStack([
		{ component: new Text("L\nL", 0, 0), basis: 3, shrink: 0 },
		{ component: scrollView, basis: 6, shrink: 0 },
		{ component: new Text("R\nR", 0, 0), basis: 3, shrink: 0 },
	]);
	renderLayoutFrame(root, 12, 2, () => {});
	scrollView.scrollTo(1);
	const frame = renderLayoutFrame(root, 12, 2, () => {});
	return { line: frame.lines[0] ?? "", placement: frame.images[0] };
}

describe("viewport layout", () => {
	it("allocates vertical grow space deterministically", () => {
		const frame = renderLayoutFrame(
			new VStack([
				{ component: new Text("top", 0, 0), basis: 1, shrink: 0 },
				{ component: new Text("body", 0, 0), basis: 0, grow: 1 },
			]),
			10,
			4,
			() => {},
		);

		assert.deepStrictEqual(
			frame.root.children.map((child) => child.rect.height),
			[1, 3],
		);
		assert.deepStrictEqual(visibleLines(frame.lines), ["top", "body", "", ""]);
	});

	it("distributes equal grow weights evenly", () => {
		const frame = renderLayoutFrame(
			new VStack([
				{ component: new Text("first", 0, 0), basis: 0, grow: 1 },
				{ component: new Text("second", 0, 0), basis: 0, grow: 1 },
			]),
			10,
			10,
			() => {},
		);

		assert.deepStrictEqual(
			frame.root.children.map((child) => child.rect.height),
			[5, 5],
		);
	});

	it("distributes equal shrink weights evenly", () => {
		const content = Array.from({ length: 10 }, (_, index) => `line ${index}`).join("\n");
		const frame = renderLayoutFrame(
			new VStack([
				{ component: new Text(content, 0, 0), shrink: 1 },
				{ component: new Text(content, 0, 0), shrink: 1 },
			]),
			10,
			10,
			() => {},
		);

		assert.deepStrictEqual(
			frame.root.children.map((child) => child.rect.height),
			[5, 5],
		);
	});

	it("does not render fixed-basis scroll content during stack measurement", () => {
		let renderCount = 0;
		const transcript = new ScrollView({
			render: () => {
				renderCount += 1;
				return createRenderFrame(["one", "two", "three"]);
			},
			invalidate: () => {},
		});
		const root = new VStack([
			{ component: transcript, basis: 0, grow: 1 },
			{ component: new Text("dock", 0, 0), basis: "auto" },
		]);
		renderLayoutFrame(root, 10, 3, () => {});
		assert.strictEqual(renderCount, 2);

		renderLayoutFrame(root, 10, 3, () => {});
		assert.strictEqual(renderCount, 3);
	});

	it("renders flexible scroll content once per layout pass beneath nested stacks", () => {
		const renderedWidths: number[] = [];
		const transcript = new ScrollView(
			{
				render: (width) => {
					renderedWidths.push(width);
					return createRenderFrame(["one", "two", "three", "four", "five"]);
				},
				invalidate: () => {},
			},
			{ follow: "end", primary: true },
		);
		const slot = new VStack([{ component: transcript, grow: 1, shrink: 1, minSize: 0 }]);
		const body = new HStack([{ component: slot, basis: 0, grow: 1, shrink: 1, minSize: 0 }], { gap: 1 });
		const root = new VStack([
			{ component: body, basis: 0, grow: 1, shrink: 1, minSize: 0 },
			{ component: new Text("dock", 0, 0), shrink: 1, minSize: 0 },
		]);
		renderLayoutFrame(root, 10, 3, () => {});

		renderedWidths.length = 0;
		const frame = renderLayoutFrame(root, 10, 3, () => {});

		assert.deepStrictEqual(renderedWidths, [10]);
		assert.deepStrictEqual(visibleLines(frame.lines), ["four", "five", "dock"]);
	});

	it("renders flexible scroll content once at the width its scrollbar leaves", () => {
		const renderedWidths: number[] = [];
		const transcript = new ScrollView(
			{
				render: (width) => {
					renderedWidths.push(width);
					return createRenderFrame(["one", "two", "three", "four", "five"]);
				},
				invalidate: () => {},
			},
			{ scrollbar: "always" },
		);
		const root = new VStack([{ component: transcript, grow: 1, shrink: 1, minSize: 0 }]);
		renderLayoutFrame(root, 10, 3, () => {});

		renderedWidths.length = 0;
		renderLayoutFrame(root, 10, 3, () => {});

		assert.deepStrictEqual(renderedWidths, [9]);
	});

	it("aligns unstretched HStack children by their natural height", () => {
		const root = new HStack(
			[
				{ component: new Text("A\nB\nC", 0, 0), basis: 5 },
				{ component: new Text("X", 0, 0), basis: 5 },
			],
			{ align: "end" },
		);

		const frame = renderLayoutFrame(root, 10, 4, () => {});

		assert.deepStrictEqual(visibleLines(frame.lines), ["", "A", "B", "C    X"]);
	});

	it("sizes an unconstrained HStack by its tallest child", () => {
		const row = new HStack([new Text("a\nb\nc", 0, 0), new Text("x", 0, 0)]);
		const frame = renderLayoutFrame(new ScrollView(row), 10, 5, () => {});

		assert.strictEqual(frame.root.children[0]?.rect.height, 3);
	});

	it("settles current scroll geometry before returning a frame", () => {
		let metadataRenderCount = 0;
		let requestedRenders = 0;
		const scrollView = new ScrollView(new Text("1\n2\n3\n4\n5\n6", 0, 0));
		const metadata = {
			render: () => {
				metadataRenderCount += 1;
				return createRenderFrame([`viewport ${scrollView.viewportHeight}`]);
			},
			invalidate: () => {},
		};
		const root = new VStack([metadata, { component: scrollView, basis: 0, grow: 1 }]);
		const requestRender = () => {
			requestedRenders += 1;
		};

		const first = renderLayoutFrame(root, 12, 4, requestRender);
		assert.deepStrictEqual(visibleLines(first.lines), ["viewport 3", "1", "2", "3"]);
		assert.strictEqual(metadataRenderCount, 2);
		assert.strictEqual(requestedRenders, 0);

		metadataRenderCount = 0;
		renderLayoutFrame(root, 12, 4, requestRender);
		assert.strictEqual(metadataRenderCount, 1);

		metadataRenderCount = 0;
		const resized = renderLayoutFrame(root, 12, 6, requestRender);
		assert.deepStrictEqual(visibleLines(resized.lines), ["viewport 5", "1", "2", "3", "4", "5"]);
		assert.strictEqual(metadataRenderCount, 2);
		assert.strictEqual(requestedRenders, 0);
	});

	it("settles follow-end position after content changes", () => {
		const content = new Text("1\n2\n3\n4", 0, 0);
		const scrollView = new ScrollView(content, { follow: "end" });
		const metadata = {
			render: () => createRenderFrame([`top ${scrollView.scrollTop}`]),
			invalidate: () => {},
		};
		const root = new VStack([metadata, { component: scrollView, basis: 0, grow: 1 }]);

		assert.deepStrictEqual(visibleLines(renderLayoutFrame(root, 10, 3, () => {}).lines), ["top 2", "3", "4"]);
		content.setText("1\n2\n3\n4\n5");
		assert.deepStrictEqual(visibleLines(renderLayoutFrame(root, 10, 3, () => {}).lines), ["top 3", "4", "5"]);
	});

	it("fails boundedly when scroll geometry does not converge", () => {
		let renderCount = 0;
		let requestedRenders = 0;
		let scrollView: ScrollView;
		const content = {
			render: () => {
				renderCount += 1;
				return createRenderFrame(scrollView.scrollTop === 0 ? ["one", "two"] : ["one"]);
			},
			invalidate: () => {},
		};
		scrollView = new ScrollView(content, { follow: "end" });

		assert.throws(
			() =>
				renderLayoutFrame(scrollView, 10, 1, () => {
					requestedRenders += 1;
				}),
			/Viewport layout did not stabilize after 8 passes/,
		);
		assert.strictEqual(renderCount, 8);
		assert.strictEqual(requestedRenders, 0);
	});

	it("paints only clipped rows from very large scroll content", () => {
		const lineCount = 1_000_000_000;
		const lines: string[] = [];
		lines.length = lineCount;
		lines[lineCount - 4] = "before";
		lines[lineCount - 3] = "visible 1";
		lines[lineCount - 2] = "visible 2";
		lines[lineCount - 1] = "visible 3";
		const transcript = new ScrollView(
			{
				render: () => createRenderFrame(lines),
				invalidate: () => {},
			},
			{ follow: "end" },
		);

		const frame = renderLayoutFrame(transcript, 10, 3, () => {});
		assert.deepStrictEqual(visibleLines(frame.lines), ["visible 1", "visible 2", "visible 3"]);
	});

	it("shrinks entries to their minimum sizes", () => {
		const frame = renderLayoutFrame(
			new VStack([
				{ component: new Text("a1\na2\na3", 0, 0), shrink: 1, minSize: 1 },
				{ component: new Text("b1\nb2\nb3", 0, 0), shrink: 0 },
			]),
			10,
			4,
			() => {},
		);

		assert.deepStrictEqual(
			frame.root.children.map((child) => child.rect.height),
			[1, 3],
		);
		assert.deepStrictEqual(visibleLines(frame.lines), ["a1", "b1", "b2", "b3"]);
	});

	it("includes nested minimum sizes in intrinsic stack measurement", () => {
		const dock = new VStack([
			new Text("top1\ntop2\ntop3", 0, 0),
			{ component: new Text("selector", 0, 0), minSize: 3 },
			new Text("below", 0, 0),
			{ component: new Text("footer", 0, 0), minSize: 1 },
		]);
		const frame = renderLayoutFrame(
			new VStack([
				{ component: new Text("body", 0, 0), basis: 0, grow: 1, minSize: 1 },
				{ component: dock, basis: "auto", minSize: 1 },
			]),
			10,
			9,
			() => {},
		);

		assert.deepStrictEqual(visibleLines(frame.lines), [
			"body",
			"top1",
			"top2",
			"top3",
			"selector",
			"",
			"",
			"below",
			"footer",
		]);
	});

	it("omits gaps around invisible entries", () => {
		const stack = new VStack(
			[new Text("one", 0, 0), { component: new Text("hidden", 0, 0), visible: () => false }, new Text("two", 0, 0)],
			{ gap: 1 },
		);
		assert.deepStrictEqual(
			stack.render(10).lines.map((line) => line.trimEnd()),
			["one", "", "two"],
		);
	});

	it("crops Kitty images at a scroll view's lower boundary", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				solidPngBase64(20, 30),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3, imageId: 124 },
			);
			const transcript = new ScrollView({
				render: (width) => concatRenderFrames([createRenderFrame(["one", "two"]), image.render(width)]),
				invalidate: () => image.invalidate(),
			});
			const frame = renderLayoutFrame(
				new VStack([{ component: transcript, basis: 0, grow: 1 }, new Text("dock", 0, 0)]),
				20,
				4,
				() => {},
			);

			const placement = frame.images[0];
			assert.ok(placement);
			assert.deepStrictEqual(
				{ top: placement.top, rows: placement.rows, hiddenTopRows: placement.hiddenTopRows },
				{ top: 2, rows: 1, hiddenTopRows: 0 },
			);
			const seq = placement.renderSequence(placement.hiddenTopRows, placement.rows) ?? "";
			assert.ok(seq.includes("i=124"));
			assert.ok(seq.includes("y=0,h=10"));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("re-encodes Sixel images at a scroll view's lower boundary", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 6 });
		try {
			const image = new Image(
				solidPngBase64(2, 18),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3 },
			);
			const transcript = new ScrollView({
				render: (width) => concatRenderFrames([createRenderFrame(["one", "two"]), image.render(width)]),
				invalidate: () => image.invalidate(),
			});
			const frame = renderLayoutFrame(
				new VStack([{ component: transcript, basis: 0, grow: 1 }, new Text("dock", 0, 0)]),
				20,
				4,
				() => {},
			);

			const placement = frame.images[0];
			assert.ok(placement);
			assert.deepStrictEqual(
				{
					top: placement.top,
					columns: placement.columns,
					rows: placement.rows,
					hiddenTopRows: placement.hiddenTopRows,
				},
				{ top: 2, columns: 2, rows: 1, hiddenTopRows: 0 },
			);
			const seq = placement.renderSequence(placement.hiddenTopRows, placement.rows) ?? "";
			assert.ok(seq.includes('"1;1;2;6'));
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("preserves HStack text beside a Kitty image", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				solidPngBase64(20, 10),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 1, imageId: 125 },
			);
			assertImageWithRightSibling(image, "kitty");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("preserves HStack text beside a Sixel image", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const image = new Image(
				solidPngBase64(2, 1),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 1 },
			);
			assertImageWithRightSibling(image, "sixel");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("renders a top-cropped Kitty image inside an inset ScrollView", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				solidPngBase64(20, 30),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3, imageId: 126 },
			);
			const { line, placement } = renderInsetTopCrop(image);
			assert.ok(placement);
			assert.deepStrictEqual(
				{ top: placement.top, left: placement.left, rows: placement.rows, hiddenTopRows: placement.hiddenTopRows },
				{ top: 0, left: 3, rows: 2, hiddenTopRows: 1 },
			);
			const seq = placement.renderSequence(placement.hiddenTopRows, placement.rows) ?? "";
			assert.ok(seq.includes("i=126"));
			assert.ok(seq.includes("y=10,h=20"));
			assert.strictEqual(stripTerminalSequences(line).trimEnd(), "L        R");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("renders a top-cropped Sixel image inside an inset ScrollView", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 4 });
		try {
			const image = new Image(
				solidPngBase64(2, 12),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 3 },
			);
			const { line, placement } = renderInsetTopCrop(image);
			assert.ok(placement);
			assert.deepStrictEqual(
				{
					top: placement.top,
					left: placement.left,
					columns: placement.columns,
					rows: placement.rows,
					hiddenTopRows: placement.hiddenTopRows,
				},
				{ top: 0, left: 3, columns: 2, rows: 2, hiddenTopRows: 1 },
			);
			const seq = placement.renderSequence(placement.hiddenTopRows, placement.rows) ?? "";
			assert.ok(seq.includes('"1;1;2;8'));
			assert.strictEqual(stripTerminalSequences(line).trimEnd(), "L        R");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("keeps a top-cropped Kitty image beside multiline HStack text", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const image = new Image(
				solidPngBase64(2, 4),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 4 },
			);
			const { line, placement } = renderHStackTopCrop(image);
			assert.ok(placement);
			assert.deepStrictEqual(
				{ top: placement.top, left: placement.left, rows: placement.rows, hiddenTopRows: placement.hiddenTopRows },
				{ top: 0, left: 0, rows: 2, hiddenTopRows: 2 },
			);
			const seq = placement.renderSequence(placement.hiddenTopRows, placement.rows) ?? "";
			assert.ok(seq.includes("y=2,h=2"));
			assert.strictEqual(stripTerminalSequences(line).trimEnd(), "      three");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("keeps a top-cropped Sixel image beside multiline HStack text", () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const image = new Image(
				solidPngBase64(2, 4),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 4 },
			);
			const { line, placement } = renderHStackTopCrop(image);
			assert.ok(placement);
			assert.deepStrictEqual(
				{
					top: placement.top,
					left: placement.left,
					columns: placement.columns,
					rows: placement.rows,
					hiddenTopRows: placement.hiddenTopRows,
				},
				{ top: 0, left: 0, columns: 2, rows: 2, hiddenTopRows: 2 },
			);
			const seq = placement.renderSequence(placement.hiddenTopRows, placement.rows) ?? "";
			assert.ok(seq.includes('"1;1;2;2'));
			assert.strictEqual(stripTerminalSequences(line).trimEnd(), "      three");
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("composes horizontal children at allocated widths", () => {
		const frame = renderLayoutFrame(
			new HStack([
				{ component: new Text("left", 0, 0), basis: 6, shrink: 0 },
				{ component: new Text("right", 0, 0), basis: 6, shrink: 0 },
			]),
			12,
			1,
			() => {},
		);
		assert.deepStrictEqual(visibleLines(frame.lines), ["left  right"]);
	});

	it("does not paint zero-width horizontal children", () => {
		const frame = renderLayoutFrame(
			new HStack([
				{ component: new Text("hidden", 0, 0), basis: 0, shrink: 0 },
				{ component: new Text("shown", 0, 0), basis: 0, grow: 1 },
			]),
			5,
			1,
			() => {},
		);
		assert.deepStrictEqual(visibleLines(frame.lines), ["shown"]);
	});

	it("tracks follow-end state and returns unused scroll delta", () => {
		const scrollView = new ScrollView(new Text("1\n2\n3\n4\n5\n6", 0, 0), {
			follow: "end",
			primary: true,
		});
		renderLayoutFrame(scrollView, 10, 3, () => {});
		assert.strictEqual(scrollView.scrollTop, 3);
		assert.strictEqual(scrollView.isFollowingEnd, true);

		assert.strictEqual(scrollView.scrollBy(-2), 0);
		assert.strictEqual(scrollView.scrollTop, 1);
		assert.strictEqual(scrollView.isFollowingEnd, false);
		assert.strictEqual(scrollView.scrollBy(-3), -2);
		assert.strictEqual(scrollView.scrollTop, 0);
		assert.strictEqual(scrollView.scrollBy(10), 7);
		assert.strictEqual(scrollView.scrollTop, 3);
		assert.strictEqual(scrollView.isFollowingEnd, true);
	});

	it("renders a transient proportional scrollbar without replacing cell content", async () => {
		const sourceLines = ["abcd界", "abcde2", "abcde3", "abcde4", "abcde5", "abcde6", "abcde7", "abcde8"];
		const contentBackground = "\x1b[42m";
		const scrollbarBackground = "\x1b[48;5;1m";
		const scrollbarStyle = (text: string) => `${scrollbarBackground}${text}\x1b[49m`;
		const content = new Text(sourceLines.join("\n"), 0, 0, (text) => `${contentBackground}${text}\x1b[49m`);
		const scrollView = new ScrollView(content, {
			scrollbar: "auto",
			scrollbarStyle,
			scrollbarHideDelayMs: 10,
		});
		const render = () => renderLayoutFrame(scrollView, 6, 4, () => {}).lines;
		const thumbRows = (lines: string[]) => lines.map((line) => line.includes(scrollbarBackground));

		let lines = render();
		assert.deepStrictEqual(thumbRows(lines), [false, false, false, false]);
		assert.deepStrictEqual(lines.map(stripTerminalSequences), sourceLines.slice(0, 4));

		scrollView.scrollBy(2);
		lines = render();
		assert.deepStrictEqual(thumbRows(lines), [false, true, true, false]);
		assert.deepStrictEqual(lines.map(stripTerminalSequences), sourceLines.slice(2, 6));
		assert.ok(lines[1]!.lastIndexOf(contentBackground) < lines[1]!.lastIndexOf(scrollbarBackground));

		await new Promise((resolve) => setTimeout(resolve, 30));
		lines = render();
		assert.deepStrictEqual(thumbRows(lines), [false, false, false, false]);

		scrollView.scrollToEnd();
		lines = render();
		assert.deepStrictEqual(thumbRows(lines), [false, false, true, true]);
		assert.deepStrictEqual(lines.map(stripTerminalSequences), sourceLines.slice(4));

		const followedContent = new Text(sourceLines.join("\n"), 0, 0);
		const followed = new ScrollView(followedContent, {
			follow: "end",
			scrollbar: "auto",
			scrollbarStyle,
		});
		renderLayoutFrame(followed, 6, 4, () => {});
		assert.strictEqual(followed.scrollTop, 4);
		followedContent.setText(`${sourceLines.join("\n")}\nabcde9`);
		const growthFrame = renderLayoutFrame(followed, 6, 4, () => {});
		assert.strictEqual(followed.scrollTop, 5);
		assert.ok(growthFrame.lines.every((line) => !line.includes(scrollbarBackground)));

		const fittingContent = new Text("1\n2", 0, 0);
		const automatic = new ScrollView(fittingContent, { scrollbar: "auto", scrollbarStyle });
		renderLayoutFrame(automatic, 6, 4, () => {});
		automatic.scrollBy(1);
		assert.ok(
			renderLayoutFrame(automatic, 6, 4, () => {}).lines.every((line) => !line.includes(scrollbarBackground)),
		);

		const alwaysFitting = new ScrollView(fittingContent, { scrollbar: "always", scrollbarStyle });
		const alwaysFittingFrame = renderLayoutFrame(alwaysFitting, 6, 4, () => {});
		assert.strictEqual(alwaysFittingFrame.root.children[0]?.rect.width, 5);
		assert.ok(alwaysFittingFrame.lines.every((line) => line.includes(scrollbarBackground)));

		const alwaysOverflowing = new ScrollView(content, { scrollbar: "always", scrollbarStyle });
		const alwaysOverflowingFrame = renderLayoutFrame(alwaysOverflowing, 6, 4, () => {});
		assert.strictEqual(alwaysOverflowingFrame.root.children[0]?.rect.width, 5);
		assert.strictEqual(alwaysOverflowingFrame.lines.filter((line) => line.includes(scrollbarBackground)).length, 2);

		const thumbHeightFor = (contentHeight: number) => {
			const sized = new ScrollView(new Text(Array.from({ length: contentHeight }, () => "x").join("\n"), 0, 0), {
				scrollbar: "auto",
				scrollbarStyle,
			});
			renderLayoutFrame(sized, 6, 20, () => {});
			sized.scrollBy(1);
			return renderLayoutFrame(sized, 6, 20, () => {}).lines.filter((line) => line.includes(scrollbarBackground))
				.length;
		};
		assert.strictEqual(thumbHeightFor(21), 19);
		assert.strictEqual(thumbHeightFor(40), 10);
		assert.strictEqual(thumbHeightFor(100), 4);
		assert.strictEqual(thumbHeightFor(400), 2);
	});

	it("updates reserved scrollbar layout at runtime", () => {
		const scrollView = new ScrollView(new Text("123456", 0, 0), { scrollbar: "always" });
		const render = () => renderLayoutFrame(new HStack([scrollView], { align: "start" }), 6, 2, () => {});
		const always = render();
		assert.deepStrictEqual(visibleLines(always.lines), ["12345", "6"]);
		assert.strictEqual(always.root.children[0]?.rect.width, 6);
		assert.strictEqual(always.root.children[0]?.children[0]?.rect.width, 5);

		scrollView.setScrollbar("hidden");
		assert.strictEqual(render().root.children[0]?.children[0]?.rect.width, 6);
		assert.strictEqual(scrollView.isScrollbarVisible, false);
	});

	it("measures nested scroll content from constrained child geometry", () => {
		const inner = new ScrollView(new Text("1\n2\n3\n4\n5\n6", 0, 0));
		const outer = new ScrollView(new VStack([{ component: inner, basis: 2 }, new Text("tail", 0, 0)]));
		renderLayoutFrame(outer, 10, 2, () => {});

		assert.strictEqual(inner.viewportHeight, 2);
		assert.strictEqual(outer.scrollBy(10), 9);
		assert.strictEqual(outer.scrollTop, 1);
	});

	it("rebuilds geometry after content changes", () => {
		const text = new Text("one", 0, 0);
		const root = new VStack([text]);
		const first = renderLayoutFrame(root, 10, 4, () => {});
		text.setText("one\ntwo\nthree");
		const second = renderLayoutFrame(root, 10, 4, () => {});

		assert.strictEqual(first.root.children[0]?.lines?.length, 1);
		assert.strictEqual(second.root.children[0]?.lines?.length, 3);
	});

	it("applies responsive visibility without leaving gaps", () => {
		const root = new VStack(
			[
				new Text("always", 0, 0),
				{ component: new Text("wide", 0, 0), visible: ({ width }) => width >= 20 },
				new Text("tail", 0, 0),
			],
			{ gap: 1 },
		);
		assert.deepStrictEqual(visibleLines(renderLayoutFrame(root, 10, 5, () => {}).lines), [
			"always",
			"",
			"tail",
			"",
			"",
		]);
		assert.deepStrictEqual(visibleLines(renderLayoutFrame(root, 20, 5, () => {}).lines), [
			"always",
			"",
			"wide",
			"",
			"tail",
		]);
	});

	it("clips leaf content around the cursor marker", () => {
		const cursorLeaf = {
			render: () => createRenderFrame(["one", "two", "three", `four\x1b_pi:c\x07`]),
			invalidate: () => {},
		};
		const frame = renderLayoutFrame(new VStack([{ component: cursorLeaf, basis: 2 }]), 10, 2, () => {});
		assert.deepStrictEqual(visibleLines(frame.lines), ["three", "four"]);
		assert.ok(frame.lines[1]?.includes("\x1b_pi:c\x07"));
	});

	it("routes nested hits deepest-first while retaining the primary scroll view", () => {
		const inner = new ScrollView(new Text("inner 1\ninner 2\ninner 3", 0, 0), { overscroll: "contain" });
		const primary = new ScrollView(new VStack([{ component: inner, basis: 2 }, new Text("tail", 0, 0)]), {
			primary: true,
			overscroll: "chain",
		});
		const frame = renderLayoutFrame(primary, 10, 2, () => {});
		assert.deepStrictEqual(getScrollersAt(frame, 0, 0), [inner, primary]);
		assert.strictEqual(frame.primaryScroller, primary);
		assert.strictEqual(inner.overscroll, "contain");
		assert.strictEqual(primary.overscroll, "chain");
		assert.strictEqual(inner.scrollBy(-1), -1);
	});

	it("hit-tests nested stacks deepest first", () => {
		const left = new Text("left", 0, 0);
		const right = new Text("right", 0, 0);
		const row = new HStack(
			[
				{ component: left, basis: 4, shrink: 0 },
				{ component: right, basis: 6, shrink: 0 },
			],
			{ gap: 2 },
		);
		const root = new VStack([
			{ component: new Text("header", 0, 0), basis: 1, shrink: 0 },
			{ component: row, basis: 2, shrink: 0 },
		]);
		const { root: box } = renderLayoutFrame(root, 12, 4, () => {});
		const componentsAt = (x: number, y: number) => hitTestBox(box, x, y).map((hit) => hit.component);

		assert.deepStrictEqual(componentsAt(3, 1), [left, row, root]);
		assert.deepStrictEqual(componentsAt(6, 2), [right, row, root]);
		assert.deepStrictEqual(componentsAt(4, 1), [row, root]);
		assert.deepStrictEqual(componentsAt(0, 3), [root]);
		for (const [x, y] of [
			[-1, 0],
			[12, 0],
			[0, -1],
			[0, 4],
		] as const) {
			assert.deepStrictEqual(componentsAt(x, y), []);
		}
	});

	it("hit-tests only the visible part of scrolled content", () => {
		const items = Array.from({ length: 6 }, (_, index) => new Text(`item ${index}`, 0, 0));
		const content = new VStack(items);
		const scrollView = new ScrollView(content);
		const dock = new Text("dock", 0, 0);
		const root = new VStack([
			{ component: scrollView, basis: 0, grow: 1 },
			{ component: dock, basis: 1, shrink: 0 },
		]);
		const componentsAt = (y: number) =>
			hitTestBox(renderLayoutFrame(root, 10, 4, () => {}).root, 0, y).map((hit) => hit.component);

		assert.deepStrictEqual(componentsAt(0), [items[0], content, scrollView, root]);
		// The fourth item is laid out on the dock's row, but the scroll view clips it there.
		assert.deepStrictEqual(componentsAt(3), [dock, root]);

		scrollView.scrollTo(2);
		assert.deepStrictEqual(componentsAt(0), [items[2], content, scrollView, root]);
		assert.deepStrictEqual(componentsAt(3), [dock, root]);
	});

	it("hit-tests a box where its clip is, and a higher layer before a deeper box", () => {
		const box = (rect: LayoutRect, layer: number, children: LayoutBox[] = []): LayoutBox => ({
			component: new Text("", 0, 0),
			rect,
			clip: rect,
			children,
			layer,
		});
		const deep = box({ x: 0, y: 0, width: 4, height: 2 }, 0);
		const parent = box({ x: 0, y: 0, width: 6, height: 2 }, 0, [deep]);
		const raised = { ...box({ x: 2, y: 0, width: 6, height: 2 }, 1), clip: { x: 2, y: 0, width: 3, height: 2 } };
		const root = box({ x: 0, y: 0, width: 10, height: 2 }, 0, [parent, raised]);

		const boxesAt = (x: number) => hitTestBox(root, x, 0).map((hit) => [deep, parent, raised, root].indexOf(hit));
		assert.deepStrictEqual(boxesAt(3), [2, 0, 1, 3]);
		assert.deepStrictEqual(boxesAt(1), [0, 1, 3]);
		assert.deepStrictEqual(boxesAt(6), [3]);
	});

	it("updates the primary scroll view when pane focus changes", () => {
		const conversation = new ScrollView(new Text("conversation", 0, 0), { primary: true });
		const inspector = new ScrollView(new Text("inspector", 0, 0));
		const root = new HStack([conversation, inspector]);

		assert.strictEqual(renderLayoutFrame(root, 20, 2, () => {}).primaryScroller, conversation);
		conversation.setPrimary(false);
		inspector.setPrimary(true);
		assert.strictEqual(renderLayoutFrame(root, 20, 2, () => {}).primaryScroller, inspector);
	});

	it("keeps ANSI-safe horizontal composition within its allocation", () => {
		const frame = renderLayoutFrame(
			new HStack([
				{ component: new Text("\x1b[31mleft\x1b[0m", 0, 0), basis: 6 },
				{ component: new Text("界x", 0, 0), basis: 3 },
			]),
			9,
			1,
			() => {},
		);
		assert.strictEqual(stripTerminalSequences(frame.lines[0] ?? "").trimEnd(), "left  界x");
	});

	it("measures intrinsic image width in auto-sized HStack children and clips overflowing images to box.clip", () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const image = new Image(
				solidPngBase64(40, 20),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 4, maxHeightCells: 2, imageId: 701 },
			);
			const stack = new HStack([image, { component: new Text("caption", 0, 0), basis: 0, grow: 1 }], { gap: 1 });

			// Direct HStack.render() and renderLayoutFrame() must both measure the auto-sized Image (> 0) instead of omitting it.
			const direct = stack.render(20);
			assert.strictEqual(direct.images.length, 1);
			assert.strictEqual(direct.images[0]?.left, 0);
			assert.ok((direct.images[0]?.columns ?? 0) > 0);
			assert.ok(direct.lines[0]?.includes("caption"));

			const laidOut = renderLayoutFrame(stack, 20, 2, () => {});
			assert.strictEqual(laidOut.images.length, 1);
			assert.strictEqual(laidOut.images[0]?.left, 0);
			assert.ok((laidOut.images[0]?.columns ?? 0) > 0);
			assert.ok(laidOut.lines[0]?.includes("caption"));

			// A fixed 4-column image component without explicit basis measures as 4 columns and places sibling after gap.
			const exactImageComponent = {
				render: () =>
					createRenderFrame(
						["", ""],
						[
							{
								top: 0,
								left: 0,
								columns: 4,
								rows: 2,
								protocol: "kitty" as const,
								imageId: 703,
								hiddenTopRows: 0,
								contentKey: "exact-703",
								renderSequence: () => "\x1b_Ga=T,f=100,q=2,C=1,c=4,r=2,i=703;AAAA\x1b\\",
							},
						],
					),
				invalidate: () => {},
			};
			const exactStack = new HStack([exactImageComponent, { component: new Text("cap", 0, 0), basis: 0, grow: 1 }], {
				gap: 1,
			});
			const exactDirect = exactStack.render(20);
			assert.deepStrictEqual(
				{ left: exactDirect.images[0]?.left, columns: exactDirect.images[0]?.columns },
				{ left: 0, columns: 4 },
			);
			assert.strictEqual(stripTerminalSequences(exactDirect.lines[0] ?? "").indexOf("cap"), 5);
			const exactLaidOut = renderLayoutFrame(exactStack, 20, 2, () => {});
			assert.deepStrictEqual(
				{ left: exactLaidOut.images[0]?.left, columns: exactLaidOut.images[0]?.columns },
				{ left: 0, columns: 4 },
			);
			assert.strictEqual(stripTerminalSequences(exactLaidOut.lines[0] ?? "").indexOf("cap"), 5);

			// An image overflowing its split-pane clip width must be dropped rather than bleeding into the sibling pane.
			const overflowingComponent = {
				render: () =>
					createRenderFrame(
						["", ""],
						[
							{
								top: 0,
								left: 0,
								columns: 12,
								rows: 2,
								protocol: "kitty" as const,
								imageId: 702,
								hiddenTopRows: 0,
								contentKey: "overflow-702",
								renderSequence: () => "\x1b_Ga=T,f=100,q=2,C=1,c=12,r=2,i=702;AAAA\x1b\\",
							},
						],
					),
				invalidate: () => {},
			};
			const split = new HStack([
				{ component: overflowingComponent, basis: 6, shrink: 0 },
				{ component: new Text("sibling", 0, 0), basis: 10, shrink: 0 },
			]);
			assert.strictEqual(renderLayoutFrame(split, 16, 2, () => {}).images.length, 0);
			assert.strictEqual(split.render(16).images.length, 0);
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});
});
