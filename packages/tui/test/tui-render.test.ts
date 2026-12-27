import assert from "node:assert";
import { describe, it } from "node:test";
import type { Terminal as XtermTerminalType } from "@xterm/headless";
import { HStack } from "../src/components/h-stack.ts";
import { Image } from "../src/components/image.ts";
import { Text } from "../src/components/text.ts";
import { type Component, TuiMainScreen } from "../src/index.ts";
import { concatRenderFrames, createRenderFrame, type ImagePlacement, type RenderFrame } from "../src/render-frame.ts";
import { deleteKittyImage, resetCapabilitiesCache, setCapabilities, setCellDimensions } from "../src/terminal-image.ts";
import { solidPngBase64 } from "./test-png.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class TestComponent implements Component {
	lines: string[] = [];
	private images: RenderFrame["images"] = [];

	setFrame(frame: RenderFrame): void {
		this.lines = [...frame.lines];
		this.images = frame.images.map((image) => ({ ...image }));
	}

	render(_width: number): RenderFrame {
		return createRenderFrame(this.lines, this.images);
	}

	invalidate(): void {}
}

function kittyPlacement(top: number, rows: number, imageId: number, payload = "AAAA"): ImagePlacement {
	const sequence = `\x1b_Ga=T,f=100,q=2,C=1,c=2,r=${rows},i=${imageId};${payload}\x1b\\`;
	return {
		top,
		left: 0,
		columns: 2,
		rows,
		protocol: "kitty",
		imageId,
		hiddenTopRows: 0,
		contentKey: `kitty-${imageId}-${rows}-${payload}`,
		renderSequence: () => sequence,
	};
}

function kittyFrame(
	lines: readonly string[],
	top: number,
	rows: number,
	imageId: number,
	payload = "AAAA",
): RenderFrame {
	return createRenderFrame(lines, [kittyPlacement(top, rows, imageId, payload)]);
}

function deleteKittyPlacements(imageId: number): string {
	return `\x1b_Ga=d,d=i,i=${imageId},q=2\x1b\\`;
}

class LoggingVirtualTerminal extends VirtualTerminal {
	private writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	getWrites(): string {
		return this.writes.join("");
	}

	clearWrites(): void {
		this.writes = [];
	}
}

async function withEnv<T>(updates: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
	const previousValues = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(updates)) {
		previousValues.set(key, process.env[key]);
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}

	try {
		return await run();
	} finally {
		for (const [key, value] of previousValues) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
}

function getCellItalic(terminal: VirtualTerminal, row: number, col: number): number {
	const xterm = (terminal as unknown as { xterm: XtermTerminalType }).xterm;
	const buffer = xterm.buffer.active;
	const line = buffer.getLine(buffer.viewportY + row);
	assert.ok(line, `Missing buffer line at row ${row}`);
	const cell = line.getCell(col);
	assert.ok(cell, `Missing cell at row ${row} col ${col}`);
	return cell.isItalic();
}

function getBufferPosition(terminal: VirtualTerminal): { baseY: number; viewportY: number } {
	const xterm = (terminal as unknown as { xterm: XtermTerminalType }).xterm;
	return {
		baseY: xterm.buffer.active.baseY,
		viewportY: xterm.buffer.active.viewportY,
	};
}

function getBufferText(terminal: VirtualTerminal): string {
	const xterm = (terminal as unknown as { xterm: XtermTerminalType }).xterm;
	const buffer = xterm.buffer.active;
	return Array.from(
		{ length: buffer.length },
		(_, index) => buffer.getLine(index)?.translateToString(true) ?? "",
	).join("\n");
}

function scrollToLine(terminal: VirtualTerminal, line: number): void {
	const xterm = (terminal as unknown as { xterm: XtermTerminalType }).xterm;
	xterm.scrollToLine(line);
}

function scrollToBottom(terminal: VirtualTerminal): void {
	const xterm = (terminal as unknown as { xterm: XtermTerminalType }).xterm;
	xterm.scrollToBottom();
}

describe("TUI Kitty image cleanup", () => {
	it("clears reserved Kitty image rows before drawing appended image placements", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const image = new Image(
				solidPngBase64(20, 20),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2 },
			);
			const imageFrame = image.render(40);
			const imageSequence = imageFrame.images[0]?.renderSequence(0, 2) ?? "";
			component.setFrame(
				concatRenderFrames([createRenderFrame(["before"]), imageFrame, createRenderFrame(["after"])]),
			);
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			const reset = "\x1b[0m\x1b]8;;\x07";
			assert.ok(
				writes.includes(`\x1b[2K${reset}\r\n\x1b[2K${reset}\x1b[1A\r${imageSequence}\x1b[1B`),
				"reserved rows should be cleared before the image placement is drawn",
			);
			assert.ok(
				!writes.includes(`${imageSequence}\r\n\x1b[2K`),
				"reserved row clears must not run after the image placement is drawn",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("falls back to full redraw when Kitty image pre-clear would scroll", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 2);
			const tui = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			const redrawsBeforeImage = tui.fullRedraws;
			terminal.clearWrites();

			const image = new Image(
				solidPngBase64(30, 30),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
			);
			component.setFrame(
				concatRenderFrames([createRenderFrame(["before"]), image.render(40), createRenderFrame(["after"])]),
			);
			tui.requestRender();
			await terminal.waitForRender();

			assert.ok(tui.fullRedraws > redrawsBeforeImage, "unsafe image pre-clear should force a full redraw");
			assert.ok(terminal.getWrites().includes("\x1b[2J"), "fallback should clear and fully redraw");

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("reserves Kitty image rows before drawing during full redraw fallbacks", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["l0", "l1", "l2", "l3", "l4"];
			tui.start();
			await terminal.waitForRender();
			const redrawsBeforeImage = tui.fullRedraws;
			terminal.clearWrites();

			const image = new Image(
				solidPngBase64(30, 30),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
			);
			const imageFrame = image.render(40);
			const imageSequence = imageFrame.images[0]?.renderSequence(0, 3) ?? "";
			component.setFrame(
				concatRenderFrames([
					createRenderFrame(["l0", "l1", "l2", "l3", "l4"]),
					imageFrame,
					createRenderFrame(["after"]),
				]),
			);
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			const reset = "\x1b[0m\x1b]8;;\x07";
			assert.ok(tui.fullRedraws > redrawsBeforeImage, "scrolling image append should force a full redraw");
			assert.ok(
				writes.includes(`${reset}\r\n${reset}\r\n${reset}\x1b[2A\r${imageSequence}\x1b[2B`),
				"full redraw should reserve visible image rows before drawing the placement",
			);
			assert.ok(
				!writes.includes(`${imageSequence}\r\n\x1b[0m`),
				"full redraw must not write reserved padding rows after drawing the placement",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("slices Kitty images taller than the viewport without moving cursor up past terminal height", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const image = new Image(
				solidPngBase64(60, 60),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 6 },
			);
			const imageFrame = image.render(40);
			const imageLines = imageFrame.lines;
			const placement = imageFrame.images[0]!;
			const firstSlice =
				placement.renderSequence(0, terminal.rows, { placementOnly: false, moveCursor: false }) ?? "";
			const secondSlice =
				placement.renderSequence(terminal.rows, imageLines.length - terminal.rows, {
					placementOnly: true,
					moveCursor: false,
				}) ?? "";
			assert.ok(imageLines.length > terminal.rows, "test image should exceed the viewport height");

			component.setFrame(
				concatRenderFrames([createRenderFrame(["before"]), imageFrame, createRenderFrame(["after"])]),
			);
			tui.requestRender(true);
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(writes.includes(firstSlice), "first viewport-sized Kitty slice should be uploaded and placed");
			assert.ok(writes.includes(secondSlice), "remaining rows should be placed in a follow-up Kitty slice");
			assert.ok(
				!writes.includes(`\x1b[${imageLines.length - 1}A`),
				"taller-than-viewport images must never cursor-up past terminal height",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("deletes changed image ids before drawing moved placements", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.setFrame(kittyFrame(["top", "", ""], 1, 2, 42, "AAAA"));
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		const nextFrame = kittyFrame(["", ""], 0, 1, 42, "BBBB");
		const newImage = nextFrame.images[0]!.renderSequence(0, 1)!;
		component.setFrame(nextFrame);
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(42));
		const drawIndex = writes.indexOf(newImage);
		assert.ok(deleteIndex >= 0, "changed old image should be deleted");
		assert.ok(drawIndex >= 0, "new image should be drawn");
		assert.ok(deleteIndex < drawIndex, "old image must be deleted before the new placement is drawn");

		tui.stop();
	});

	it("redraws image lines when an earlier reserved image row changes", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const initial = kittyFrame(["", "", "below"], 0, 2, 88, "AAAA");
		const image = initial.images[0]!.renderSequence(0, 2)!;
		component.setFrame(initial);
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.setFrame(kittyFrame(["covered", "", "below"], 0, 2, 88, "AAAA"));
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(88));
		const drawIndex = writes.indexOf(image);
		assert.ok(deleteIndex >= 0, "image should be deleted when a reserved row changes");
		assert.ok(drawIndex >= 0, "unchanged image line should be redrawn after deleting the placement");
		assert.ok(deleteIndex < drawIndex, "old placement must be deleted before the image line is redrawn");
		assert.ok(!writes.includes("\x1b[2J"), "reserved row changes should not force a full redraw");

		tui.stop();
	});

	it("does not redraw an untouched image below a changed line", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const initial = kittyFrame(["header", "sep", "", ""], 2, 2, 91, "BBBB");
		const image = initial.images[0]!.renderSequence(0, 2)!;
		component.setFrame(initial);
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.setFrame(kittyFrame(["header-updated", "sep", "", ""], 2, 2, 91, "BBBB"));
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		assert.ok(writes.includes("header-updated"));
		assert.ok(!writes.includes(deleteKittyImage(91)), "untouched image below changed row must not be deleted");
		assert.ok(!writes.includes(image), "untouched image below changed row must not be redrawn");

		tui.stop();
	});

	it("trimCommittedLines keeps previousImages aligned when a committed image straddles viewport top", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const tui = new TuiMainScreen(terminal);
		const live = new TestComponent();
		live.lines = ["live-0", "live-1"];
		tui.addChild(live);

		// Committed frame: 2 header rows + 4-row Kitty image (rows 2..5).
		// With 2 live rows (total 8 rows) and terminal height 5, viewportTop = 3, which cuts through the image (rows 2..5).
		const committed = createRenderFrame(["c0", "c1", "", "", "", ""], [kittyPlacement(2, 4, 95, "CCCC")]);
		let delivered = false;
		let replayCount = 0;
		tui.setScrollback({
			requestReplay() {
				delivered = false;
				replayCount++;
			},
			takeCommitted() {
				if (delivered) return { frames: [], replay: false };
				delivered = true;
				return { frames: [committed], replay: replayCount > 0 };
			},
		});

		tui.start();
		await terminal.waitForRender();
		const redrawsAfterStart = tui.fullRedraws;
		terminal.clearWrites();

		live.lines = ["live-0", "live-1-edited"];
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		assert.strictEqual(tui.fullRedraws, redrawsAfterStart, "editing a live row must not force a scrollback replay");
		assert.ok(!writes.includes("\x1b[3J"), "must not clear scrollback");
		assert.ok(!writes.includes("\x1b_Ga=T"), "must not duplicate the straddling committed Kitty image");
		assert.ok(writes.includes("live-1-edited"));

		tui.stop();
	});

	it("fullRender slices tall Kitty/Sixel images into viewport-sized chunks and avoids overwriting tall iTerm2 images", async () => {
		const terminal = new LoggingVirtualTerminal(40, 3);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const slices: Array<{ hidden: number; visible: number; placementOnly: boolean }> = [];
		const tallKitty: ImagePlacement = {
			top: 0,
			left: 0,
			columns: 4,
			rows: 7,
			protocol: "kitty",
			imageId: 901,
			hiddenTopRows: 0,
			contentKey: "tall-kitty-901",
			renderSequence: (hidden, visible, opts) => {
				slices.push({ hidden, visible, placementOnly: opts?.placementOnly ?? false });
				return opts?.placementOnly
					? `\x1b_Ga=p,q=2,C=1,i=901,r=${visible},y=${hidden};\x1b\\`
					: `\x1b_Ga=T,f=100,q=2,C=1,i=901,r=${visible},y=${hidden};AAAA\x1b\\`;
			},
		};
		component.setFrame(createRenderFrame(["r0", "r1", "r2", "r3", "r4", "r5", "r6"], [tallKitty]));
		tui.start();
		await terminal.waitForRender();

		assert.deepStrictEqual(slices, [
			{ hidden: 0, visible: 3, placementOnly: false },
			{ hidden: 3, visible: 3, placementOnly: true },
			{ hidden: 6, visible: 1, placementOnly: true },
		]);
		const kittyWrites = terminal.getWrites();
		assert.ok(!kittyWrites.includes("\x1b[6A"), "tall image must never issue cursor-up taller than terminal height");
		tui.stop();

		const itermTerminal = new LoggingVirtualTerminal(40, 3);
		const itermTui = new TuiMainScreen(itermTerminal);
		const itermComp = new TestComponent();
		itermTui.addChild(itermComp);
		const tallIterm: ImagePlacement = {
			top: 0,
			left: 0,
			columns: 4,
			rows: 5,
			protocol: "iterm2",
			hiddenTopRows: 0,
			contentKey: "tall-iterm",
			renderSequence: () => "\x1b]1337;File=inline=1:AAAA\x07",
		};
		itermComp.setFrame(createRenderFrame(["", "", "", "", "", "after"], [tallIterm]));
		itermTui.start();
		await itermTerminal.waitForRender();

		const itermWrites = itermTerminal.getWrites();
		assert.ok(itermWrites.includes("\x1b]1337;File=inline=1:AAAA\x07"));
		assert.ok(!itermWrites.includes("\x1b7"), "tall iTerm2 emit must not save/restore cursor across scroll");
		assert.ok(
			itermWrites.includes("\x1b]1337;File=inline=1:AAAA\x07\r\nafter"),
			"must not emit extra blank rows after tall iTerm2 image",
		);
		itermTui.stop();
	});

	it("restoreRenderState retains non-Kitty images so hiding a Sixel image across a mode switch clears its rows", async () => {
		const terminal = new LoggingVirtualTerminal(40, 6);
		const firstTui = new TuiMainScreen(terminal);
		const firstComp = new TestComponent();
		firstTui.addChild(firstComp);

		const sixelPlacement: ImagePlacement = {
			top: 1,
			left: 0,
			columns: 4,
			rows: 2,
			protocol: "sixel",
			imageId: 303,
			hiddenTopRows: 0,
			contentKey: "sixel-303",
			renderSequence: () => "\x1bP0;1;0q#0;2;0;0;0#0~~\x1b\\",
		};
		firstComp.setFrame(createRenderFrame(["top", "", "", "bottom"], [sixelPlacement]));
		firstTui.start();
		await terminal.waitForRender();
		const saved = firstTui.captureRenderState();
		firstTui.stop({ preserveScreen: true });
		terminal.clearWrites();

		// Return to main screen with identical text lines, but the Sixel image has been hidden/removed.
		const secondTui = new TuiMainScreen(terminal);
		const secondComp = new TestComponent();
		secondTui.addChild(secondComp);
		secondTui.restoreRenderState(saved);
		secondComp.setFrame(createRenderFrame(["top", "", "", "bottom"], []));
		secondTui.start();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		assert.ok(writes.includes("\x1b[2K"), "removing a Sixel image across mode switch must erase its rows");
		secondTui.stop();
	});

	it("fullRender keys Kitty reuse by contentKey and avoids nested DECSC around already-wrapped Sixel sequences", async () => {
		const terminal = new LoggingVirtualTerminal(40, 3);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const makeTallKitty = (top: number, key: string, payload: string): ImagePlacement => ({
			top,
			left: 0,
			columns: 2,
			rows: 4,
			protocol: "kitty",
			imageId: 913,
			hiddenTopRows: 0,
			contentKey: key,
			renderSequence: (hidden, visible, opts) =>
				opts?.placementOnly
					? `\x1b_Ga=p,q=2,C=1,i=913,y=${hidden},r=${visible};\x1b\\`
					: `\x1b_Ga=T,f=100,q=2,C=1,i=913,y=${hidden},r=${visible};${payload}\x1b\\`,
		});
		const wrappedSixel: ImagePlacement = {
			top: 8,
			left: 4,
			columns: 2,
			rows: 1,
			protocol: "sixel",
			hiddenTopRows: 0,
			contentKey: "sixel-wrapped",
			renderSequence: () => "\x1b7\x1bP0;1;0q#0;2;0;0;0#0~~\x1b\\\x1b8",
		};
		component.setFrame(
			createRenderFrame(
				["0", "1", "2", "3", "4", "5", "6", "7", "8"],
				[makeTallKitty(0, "kA", "AAAA"), makeTallKitty(4, "kB", "BBBB"), wrappedSixel],
			),
		);
		tui.start();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		assert.ok(writes.includes("a=T,f=100,q=2,C=1,i=913,y=0,r=3;AAAA"));
		assert.ok(writes.includes("a=p,q=2,C=1,i=913,y=3,r=1;"));
		assert.ok(
			writes.includes("a=T,f=100,q=2,C=1,i=913,y=0,r=3;BBBB"),
			"second tall Kitty with different contentKey must transmit a=T",
		);
		assert.ok(writes.includes("\r\x1b[4C\x1b7\x1bP0;1;0q"), "wrapped Sixel should move right then emit single DECSC");
		assert.ok(!writes.includes("\x1b7\x1b[4C\x1b7"), "must not emit nested DECSC around already-wrapped Sixel");
		tui.stop();
	});

	it("re-emits a Sixel image when a lower HStack sibling row changes", async () => {
		setCapabilities({ images: "sixel", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 1, heightPx: 1 });
		try {
			const terminal = new LoggingVirtualTerminal(20, 8);
			const tui = new TuiMainScreen(terminal);
			const image = new Image(
				solidPngBase64(2, 4),
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2, maxHeightCells: 4 },
			);
			const sibling = new Text("one\ntwo\nthree\nfour", 0, 0);
			tui.addChild(
				new HStack([
					{ component: image, basis: 6, shrink: 0 },
					{ component: sibling, basis: 14, shrink: 0 },
				]),
			);
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			sibling.setText("one\ntwo\nCHANGED\nfour");
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(writes.includes("\x1bP0;1;0q"), "the Sixel raster should be repainted");
			assert.ok(writes.includes("CHANGED"), "the changed sibling row should be repainted");
			assert.ok(!writes.includes("\x1b[2J"), "the repaint should remain differential");
			tui.stop({ preserveScreen: true });
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("deletes previously rendered image ids during full redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.setFrame(kittyFrame(["", ""], 0, 2, 77, "AAAA"));
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.setFrame(createRenderFrame(["plain text"]));
		tui.requestRender(true);
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(77));
		const clearIndex = writes.indexOf("\x1b[2J");
		assert.ok(deleteIndex >= 0, "previous image should be deleted during full redraw");
		assert.ok(clearIndex >= 0, "full redraw should clear the screen");
		assert.ok(deleteIndex < clearIndex, "old image should be deleted before the screen is cleared");

		tui.stop();
	});

	it("replaces retained visible Kitty placements during viewport-only redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		terminal.write("SHELL_SENTINEL\r\n");
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		const frame = kittyFrame(["line 0", "line 1", "line 2", "line 3", "", "", "line 6", "line 7"], 4, 2, 101, "AAAA");
		const image = frame.images[0]!.renderSequence(0, 2)!;
		component.setFrame(frame);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		tui.resetViewportOnNextRender();
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const placementDeleteIndex = writes.indexOf(deleteKittyPlacements(101));
		const clearIndex = writes.indexOf("\x1b[2J\x1b[H");
		const drawIndex = writes.indexOf(image, clearIndex);
		assert.ok(placementDeleteIndex >= 0, "visible placement should be removed before repainting");
		assert.ok(clearIndex > placementDeleteIndex, "placement deletion should precede the viewport clear");
		assert.ok(drawIndex > clearIndex, "retained image should be redrawn after the viewport clear");
		assert.ok(!writes.includes(deleteKittyImage(101)), "retained image data should not be freed");
		assert.ok(!writes.includes("\x1b[3J"), "viewport redraw must preserve scrollback");
		assert.ok(getBufferText(terminal).includes("SHELL_SENTINEL"), "existing scrollback should remain available");

		tui.stop();
	});

	it("frees removed Kitty images during viewport-only redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		terminal.write("SHELL_SENTINEL\r\n");
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		const frame = kittyFrame(["line 0", "line 1", "line 2", "line 3", "", "", "line 6", "line 7"], 4, 2, 102, "AAAA");
		const image = frame.images[0]!.renderSequence(0, 2)!;
		component.setFrame(frame);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.setFrame(createRenderFrame(Array.from({ length: 8 }, (_, index) => `replacement ${index}`)));
		tui.resetViewportOnNextRender();
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const imageDeleteIndex = writes.indexOf(deleteKittyImage(102));
		const clearIndex = writes.indexOf("\x1b[2J\x1b[H");
		assert.ok(imageDeleteIndex >= 0, "removed image data should be freed");
		assert.ok(clearIndex > imageDeleteIndex, "image deletion should precede the viewport clear");
		assert.ok(!writes.includes(image), "removed image should not be redrawn");
		assert.ok(!writes.includes("\x1b[3J"), "viewport redraw must preserve scrollback");
		assert.ok(getBufferText(terminal).includes("SHELL_SENTINEL"), "existing scrollback should remain available");

		tui.stop();
	});

	it("leaves retained offscreen Kitty placements intact during viewport-only redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		const historical = kittyPlacement(1, 2, 103, "AAAA");
		const visible = kittyPlacement(6, 2, 104, "BBBB");
		const historicalImage = historical.renderSequence(0, 2)!;
		const visibleImage = visible.renderSequence(0, 2)!;
		const lines = ["line 0", "", "", "line 3", "line 4", "line 5", "", "", "line 8", "line 9"];
		component.setFrame(createRenderFrame(lines, [historical, visible]));
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		tui.resetViewportOnNextRender();
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		assert.ok(!writes.includes(deleteKittyPlacements(103)), "historical placement should remain in scrollback");
		assert.ok(!writes.includes(deleteKittyImage(103)), "historical image data should remain retained");
		assert.ok(writes.includes(deleteKittyPlacements(104)), "visible placement should be removed before repainting");
		assert.ok(writes.includes(visibleImage), "visible placement should be redrawn");
		assert.ok(!writes.includes(historicalImage), "historical image should not be replayed into the viewport");

		tui.stop();
	});
});

describe("TUI resize handling", () => {
	it("triggers full re-render when terminal height changes", async () => {
		await withEnv({ TERMUX_VERSION: undefined }, async () => {
			const terminal = new VirtualTerminal(40, 10);
			const tui = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["Line 0", "Line 1", "Line 2"];
			tui.start();
			await terminal.waitForRender();

			const initialRedraws = tui.fullRedraws;

			// Resize height
			terminal.resize(40, 15);
			await terminal.waitForRender();

			// Should have triggered a full redraw
			assert.ok(tui.fullRedraws > initialRedraws, "Height change should trigger full redraw");

			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("Line 0"), "Content preserved after height change");

			tui.stop();
		});
	});

	it("skips full re-render on height changes in Termux", async () => {
		await withEnv({ TERMUX_VERSION: "1" }, async () => {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = Array.from({ length: 20 }, (_, i) => `Line ${i}`);
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const initialRedraws = tui.fullRedraws;
			for (const height of [15, 8, 14, 11]) {
				terminal.resize(40, height);
				await terminal.waitForRender();
			}

			assert.strictEqual(tui.fullRedraws, initialRedraws, "Height change should not trigger full redraw");
			assert.ok(!terminal.getWrites().includes("\x1b[2J"), "Height change should not clear the screen");
			assert.ok(!terminal.getWrites().includes("\x1b[3J"), "Height change should not clear scrollback");

			const viewport = terminal.getViewport();
			assert.ok(viewport.join("\n").includes("Line 19"), "Latest content remains visible after resize");

			tui.stop();
		});
	});

	it("repaints skipped rows exposed by a Termux height increase", async () => {
		await withEnv({ TERMUX_VERSION: "1" }, async () => {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = Array.from({ length: 12 }, (_, i) => `Line ${i}`);
			tui.start();
			await terminal.waitForRender();
			const initialRedraws = tui.fullRedraws;

			component.lines[6] = "Updated line 6";
			tui.requestRender();
			await terminal.waitForRender();
			assert.deepStrictEqual(terminal.getViewport(), ["Line 7", "Line 8", "Line 9", "Line 10", "Line 11"]);

			component.lines[5] = "Updated line 5";
			component.lines[11] = "Updated line 11";
			tui.requestRender();
			await terminal.waitForRender();
			assert.deepStrictEqual(terminal.getViewport(), ["Line 7", "Line 8", "Line 9", "Line 10", "Updated line 11"]);
			assert.strictEqual(tui.fullRedraws, initialRedraws, "Skipped updates should stay differential");

			const redrawsBeforeResize = tui.fullRedraws;
			terminal.clearWrites();
			terminal.resize(40, 7);
			await terminal.waitForRender();

			assert.strictEqual(tui.fullRedraws, redrawsBeforeResize, "Height increase should stay differential");
			assert.ok(!terminal.getWrites().includes("\x1b[2J"), "Height increase should not clear the screen");
			assert.deepStrictEqual(terminal.getViewport(), [
				"Updated line 5",
				"Updated line 6",
				"Line 7",
				"Line 8",
				"Line 9",
				"Line 10",
				"Updated line 11",
			]);

			tui.stop();
		});
	});

	it("keeps markerless Termux content bottom-anchored before a height decrease", async () => {
		await withEnv({ TERMUX_VERSION: "1" }, async () => {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = Array.from({ length: 20 }, (_, i) => `Line ${i}`);
			tui.start();
			await terminal.waitForRender();
			const initialRedraws = tui.fullRedraws;

			component.lines[0] = "Updated line 0";
			component.lines[17] = "Updated line 17";
			tui.requestRender();
			await terminal.waitForRender();

			terminal.resize(40, 8);
			await terminal.waitForRender();

			assert.strictEqual(tui.fullRedraws, initialRedraws, "Height decrease should stay differential");
			assert.deepStrictEqual(terminal.getViewport(), [
				"Line 12",
				"Line 13",
				"Line 14",
				"Line 15",
				"Line 16",
				"Updated line 17",
				"Line 18",
				"Line 19",
			]);

			tui.stop();
		});
	});

	it("triggers full re-render when terminal width changes", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		// Resize width
		terminal.resize(60, 10);
		await terminal.waitForRender();

		// Should have triggered a full redraw
		assert.ok(tui.fullRedraws > initialRedraws, "Width change should trigger full redraw");

		tui.stop();
	});
});

describe("TUI content shrinkage", () => {
	it("clears empty rows when content shrinks significantly", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		// Start with many lines
		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4", "Line 5"];
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		// Shrink to fewer lines
		component.lines = ["Line 0", "Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		// Should have triggered a full redraw to clear empty rows
		assert.ok(tui.fullRedraws > initialRedraws, "Content shrinkage should trigger full redraw");

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), "First line preserved");
		assert.ok(viewport[1]?.includes("Line 1"), "Second line preserved");
		// Lines below should be empty (cleared)
		assert.strictEqual(viewport[2]?.trim(), "", "Line 2 should be cleared");
		assert.strictEqual(viewport[3]?.trim(), "", "Line 3 should be cleared");

		tui.stop();
	});

	it("handles shrink to single line", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to single line
		component.lines = ["Only line"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Only line"), "Single line rendered");
		assert.strictEqual(viewport[1]?.trim(), "", "Line 1 should be cleared");

		tui.stop();
	});

	it("handles shrink to empty", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to empty
		component.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// All lines should be empty
		assert.strictEqual(viewport[0]?.trim(), "", "Line 0 should be cleared");
		assert.strictEqual(viewport[1]?.trim(), "", "Line 1 should be cleared");

		tui.stop();
	});
});

describe("TUI differential rendering", () => {
	it("resets the active viewport without clearing existing scrollback", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		terminal.write("SHELL_SENTINEL\r\n");
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		component.lines = Array.from({ length: 30 }, (_, index) => `Old line ${index}`);
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();
		assert.ok(getBufferText(terminal).includes("SHELL_SENTINEL"));
		terminal.clearWrites();

		component.lines = Array.from({ length: 45 }, (_, index) => `New line ${index}`);
		tui.resetViewportOnNextRender();
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(terminal.getWrites().includes("\x1b[2J\x1b[H"), "viewport reset should clear the active screen");
		assert.ok(!terminal.getWrites().includes("\x1b[3J"), "viewport reset must not clear scrollback");
		assert.ok(getBufferText(terminal).includes("SHELL_SENTINEL"), "preexisting scrollback should remain available");
		assert.deepStrictEqual(
			terminal.getViewport(),
			Array.from({ length: 10 }, (_, index) => `New line ${index + 35}`),
		);

		component.lines[44] = "Updated new line 44";
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(terminal.getViewport().at(-1), "Updated new line 44");

		component.lines.push("New line 45");
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(terminal.getViewport().at(-1), "New line 45");
		assert.ok(getBufferText(terminal).includes("SHELL_SENTINEL"));

		tui.stop();
	});

	for (const protocol of ["kitty", "sixel", "iterm2"] as const) {
		it(`aligns viewport-only redraws past partial ${protocol} image blocks`, async () => {
			setCapabilities({ images: protocol, trueColor: true, hyperlinks: true });
			setCellDimensions({ widthPx: 1, heightPx: 1 });
			let image: Image | undefined;
			try {
				const terminal = new LoggingVirtualTerminal(20, 5);
				const tui = new TuiMainScreen(terminal);
				const before = new TestComponent();
				before.lines = ["before"];
				image = new Image(
					solidPngBase64(2, 3),
					"image/png",
					{ fallbackColor: (value) => value },
					{ maxWidthCells: 2, maxHeightCells: 3 },
					{ widthPx: 2, heightPx: 3 },
				);
				const imageLines = image.render(20).lines;
				assert.strictEqual(imageLines.length, 3, "test image should reserve three rows");
				const after = new TestComponent();
				after.lines = ["after 0", "after 1", "after 2"];
				tui.addChild(before);
				tui.addChild(image);
				tui.addChild(after);
				tui.start();
				await terminal.waitForRender();
				terminal.clearWrites();

				tui.resetViewportOnNextRender();
				tui.requestRender();
				await terminal.waitForRender();

				const writes = terminal.getWrites();
				const clearSequence = "\x1b[2J\x1b[H";
				const clearIndex = writes.indexOf(clearSequence);
				assert.ok(clearIndex >= 0, "viewport-only redraw should clear the active screen");
				const tailIndex = writes.indexOf("after 0", clearIndex);
				assert.ok(tailIndex >= 0, "viewport-only redraw should emit the safe transcript tail");
				assert.strictEqual(
					writes.slice(clearIndex + clearSequence.length, tailIndex),
					"\r\n\r\n",
					"redraw should skip the clipped image block without emitting its rows or anchor",
				);

				tui.stop();
			} finally {
				image?.dispose();
				resetCapabilitiesCache();
				setCellDimensions({ widthPx: 9, heightPx: 18 });
			}
		});
	}

	it("reports logical render work separately from terminal output", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		component.lines = ["Header", "Body", "Footer"];
		tui.addChild(component);

		tui.start();
		await terminal.waitForRender();
		const initial = tui.getRenderMetrics();
		assert.strictEqual(initial.frames, 1);
		assert.strictEqual(initial.generatedLines, 3);
		assert.ok(initial.terminalWrites > 0);
		assert.ok(initial.terminalBytes > 0);

		tui.requestRender();
		await terminal.waitForRender();
		const unchanged = tui.getRenderMetrics();
		assert.strictEqual(unchanged.frames, 2);
		assert.strictEqual(unchanged.generatedLines, 6);
		assert.strictEqual(unchanged.terminalWrites, initial.terminalWrites);
		assert.strictEqual(unchanged.terminalBytes, initial.terminalBytes);

		tui.stop();
	});

	it("tracks cursor correctly when content shrinks with unchanged remaining lines", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Initial render: 5 identical lines
		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to 3 lines, all identical to before (no content changes in remaining lines)
		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		// cursorRow should be 2 (last line of new content)
		// Verify by doing another render with a change on line 1
		component.lines = ["Line 0", "CHANGED", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// Line 1 should show "CHANGED", proving cursor tracking was correct
		assert.ok(viewport[1]?.includes("CHANGED"), `Expected "CHANGED" on line 1, got: ${viewport[1]}`);

		tui.stop();
	});

	it("renders correctly when only a middle line changes (spinner case)", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Initial render
		component.lines = ["Header", "Working...", "Footer"];
		tui.start();
		await terminal.waitForRender();

		// Simulate spinner animation - only middle line changes
		const spinnerFrames = ["|", "/", "-", "\\"];
		for (const frame of spinnerFrames) {
			component.lines = ["Header", `Working ${frame}`, "Footer"];
			tui.requestRender();
			await terminal.waitForRender();

			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("Header"), `Header preserved: ${viewport[0]}`);
			assert.ok(viewport[1]?.includes(`Working ${frame}`), `Spinner updated: ${viewport[1]}`);
			assert.ok(viewport[2]?.includes("Footer"), `Footer preserved: ${viewport[2]}`);
		}

		tui.stop();
	});

	it("preserves manual scroll position while stable offscreen content updates", async () => {
		const terminal = new VirtualTerminal(40, 5);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 12 }, (_, index) => `Line ${index}`);
		tui.start();
		await terminal.waitForRender();

		const initialPosition = getBufferPosition(terminal);
		assert.deepStrictEqual(initialPosition, { baseY: 7, viewportY: 7 });
		scrollToLine(terminal, 3);

		const redrawsBeforeUpdate = tui.fullRedraws;
		component.lines = component.lines.map((line, index) => {
			if (index === 0) return "Updated offscreen line";
			if (index === 9) return "Updated active line";
			return line;
		});
		tui.requestRender();
		await terminal.waitForRender();

		assert.strictEqual(tui.fullRedraws, redrawsBeforeUpdate, "Stable updates should not clear scrollback");
		assert.deepStrictEqual(
			getBufferPosition(terminal),
			{ baseY: 7, viewportY: 3 },
			"Background rendering should not move a manually scrolled viewport",
		);

		scrollToBottom(terminal);
		assert.deepStrictEqual(terminal.getViewport(), ["Line 7", "Line 8", "Updated active line", "Line 10", "Line 11"]);

		tui.stop();
	});

	it("resets styles after each rendered line", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["\x1b[3mItalic", "Plain"];
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(getCellItalic(terminal, 1, 0), 0);
		tui.stop();
	});

	it("renders correctly when first line changes but rest stays same", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Change only first line
		component.lines = ["CHANGED", "Line 1", "Line 2", "Line 3"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("CHANGED"), `First line changed: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("Line 1"), `Line 1 preserved: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("Line 3"), `Line 3 preserved: ${viewport[3]}`);

		tui.stop();
	});

	it("renders correctly when last line changes but rest stays same", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Change only last line
		component.lines = ["Line 0", "Line 1", "Line 2", "CHANGED"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), `Line 0 preserved: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("Line 1"), `Line 1 preserved: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("CHANGED"), `Last line changed: ${viewport[3]}`);

		tui.stop();
	});

	it("renders correctly when multiple non-adjacent lines change", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		// Change lines 1 and 3, keep 0, 2, 4 the same
		component.lines = ["Line 0", "CHANGED 1", "Line 2", "CHANGED 3", "Line 4"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), `Line 0 preserved: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("CHANGED 1"), `Line 1 changed: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("CHANGED 3"), `Line 3 changed: ${viewport[3]}`);
		assert.ok(viewport[4]?.includes("Line 4"), `Line 4 preserved: ${viewport[4]}`);

		tui.stop();
	});

	it("handles transition from content to empty and back to content", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Start with content
		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), "Initial content rendered");

		// Clear to empty
		component.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		// Add content back - this should work correctly even after empty state
		component.lines = ["New Line 0", "New Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("New Line 0"), `New content rendered: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("New Line 1"), `New content line 1: ${viewport[1]}`);

		tui.stop();
	});

	it("full re-renders when deleted lines move the viewport upward", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 12 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		component.lines = Array.from({ length: 7 }, (_, i) => `Line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > initialRedraws, "Shrink should trigger a full redraw");
		assert.deepStrictEqual(terminal.getViewport(), ["Line 2", "Line 3", "Line 4", "Line 5", "Line 6"]);

		tui.stop();
	});

	it("appends after a shrink without another full redraw once the viewport is reset", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 8 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		component.lines = ["Line 0", "Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > initialRedraws, "Shrink should reset the viewport with a full redraw");
		const redrawsAfterShrink = tui.fullRedraws;

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.strictEqual(tui.fullRedraws, redrawsAfterShrink, "Append should stay on the differential path");
		assert.deepStrictEqual(terminal.getViewport(), ["Line 0", "Line 1", "Line 2", "", ""]);

		tui.stop();
	});

	it("clears stale content when maxLinesRendered was inflated by a transient component", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui = new TuiMainScreen(terminal);
		const chat = new TestComponent();
		const editor = new TestComponent();
		tui.addChild(chat);
		tui.addChild(editor);

		const longChat = Array.from({ length: 15 }, (_, i) => `Chat ${i}`);
		const shortChat = Array.from({ length: 12 }, (_, i) => `Chat ${i}`);
		const editorLines = ["Editor 0", "Editor 1", "Editor 2"];
		const selectorLines = Array.from({ length: 8 }, (_, i) => `Selector ${i}`);

		chat.lines = longChat;
		editor.lines = editorLines;
		tui.start();
		await terminal.waitForRender();

		editor.lines = selectorLines;
		tui.requestRender();
		await terminal.waitForRender();

		editor.lines = editorLines;
		tui.requestRender();
		await terminal.waitForRender();

		const redrawsBeforeSwitch = tui.fullRedraws;
		chat.lines = shortChat;
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > redrawsBeforeSwitch, "Branch switch should trigger a full redraw");

		const viewport = terminal.getViewport();
		for (let i = 0; i < 10; i++) {
			const line = viewport[i] ?? "";
			assert.ok(!line.includes("Chat 12"), `Stale "Chat 12" at viewport row ${i}`);
			assert.ok(!line.includes("Chat 13"), `Stale "Chat 13" at viewport row ${i}`);
			assert.ok(!line.includes("Chat 14"), `Stale "Chat 14" at viewport row ${i}`);
		}

		assert.deepStrictEqual(viewport, [
			"Chat 5",
			"Chat 6",
			"Chat 7",
			"Chat 8",
			"Chat 9",
			"Chat 10",
			"Chat 11",
			"Editor 0",
			"Editor 1",
			"Editor 2",
		]);

		tui.stop();
	});
});
