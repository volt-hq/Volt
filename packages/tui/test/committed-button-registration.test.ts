import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import {
	Box,
	type Component,
	concatRenderFrames,
	createRenderFrame,
	getInlineButtons,
	HStack,
	type ImagePlacement,
	type InlineButton,
	inlineButtonAt,
	mapRenderFrameLines,
	ProcessTerminal,
	padRenderFrameRows,
	prefixRenderFrame,
	type RenderFrame,
	ScrollView,
	sliceRenderFrame,
	spliceRenderFrameRows,
	Text,
	TuiAltScreen,
	translateRenderFrame,
	VirtualList,
	VStack,
	withInlineButtons,
	withTerminalContext,
} from "../src/index.ts";
import { stripTerminalSequences } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

function sgr(button: number, x: number, y: number, end: "M" | "m" = "M"): string {
	return `\x1b[<${button};${x + 1};${y + 1}${end}`;
}

function click(terminal: VirtualTerminal, x: number, y: number): void {
	terminal.sendInput(sgr(0, x, y, "M"));
	terminal.sendInput(sgr(0, x, y, "m"));
}

describe("immutable frame button registration", () => {
	it("copies descriptors, preserves images and callbacks, and treats empty lists as authoritative", () => {
		const image: ImagePlacement = {
			top: 0,
			left: 0,
			columns: 2,
			rows: 1,
			protocol: "kitty",
			imageId: 7,
			hiddenTopRows: 0,
			contentKey: "img",
			renderSequence: () => "seq",
		};
		const base = createRenderFrame(["abcdef", "second"], [image]);
		const log: string[] = [];
		const first = () => log.push("first");
		const second = () => log.push("second");
		const hover = () => log.push("hover");
		const mutableDescriptor = { x: 1, y: 0, width: 4, onPress: first, onHover: hover };
		const mutableList: InlineButton[] = [
			mutableDescriptor,
			{ x: 2, y: 0, width: 3, onPress: second },
			{ x: 0, y: 0, width: 0, onPress: () => log.push("empty") },
			{ x: 0, y: -1, width: 2, onPress: () => log.push("negRow") },
			{ x: 0, y: -0.5, width: 2, onPress: () => log.push("negFracRow") },
			{ x: -2, y: 1, width: 5, onPress: second },
		];

		const registered = withInlineButtons(base, mutableList);
		mutableDescriptor.x = 99;
		mutableDescriptor.width = 0;
		mutableList.length = 0;

		assert.notEqual(registered, base);
		assert.deepEqual(getInlineButtons(base), []);
		assert.equal(registered.images[0], image);
		assert.equal(getInlineButtons(registered).length, 3);

		// First matching registration wins for overlapping spans within the same owner.
		assert.equal(inlineButtonAt(registered, 0, 0), undefined);
		assert.equal(inlineButtonAt(registered, 1, 0)?.onPress, first);
		assert.equal(inlineButtonAt(registered, 1, 0)?.onHover, hover);
		assert.equal(inlineButtonAt(registered, 3, 0)?.onPress, first);
		assert.equal(inlineButtonAt(registered, 5, 0), undefined);
		// Negative start column clamps to 0 with remaining positive width.
		assert.equal(inlineButtonAt(registered, 0, 1)?.onPress, second);
		assert.equal(inlineButtonAt(registered, 2, 1)?.onPress, second);
		assert.equal(inlineButtonAt(registered, 3, 1), undefined);
		// Out-of-frame rows never match.
		assert.equal(inlineButtonAt(registered, 0, 2), undefined);

		const cleared = withInlineButtons(registered, []);
		assert.deepEqual(getInlineButtons(cleared), []);
		assert.equal(inlineButtonAt(cleared, 2, 0), undefined);
		assert.equal(cleared.images[0], image);
		// Original registered frame remains intact.
		assert.equal(inlineButtonAt(registered, 2, 0)?.onPress, first);

		const negZero = withInlineButtons(base, [{ x: -0, y: -0, width: 2, onPress: first }]);
		const [zeroBtn] = getInlineButtons(negZero);
		assert.ok(zeroBtn);
		assert.equal(Object.is(zeroBtn.x, 0), true);
		assert.equal(Object.is(zeroBtn.y, 0), true);
	});

	it("snapshots normalized hover insets without shrinking the committed press target", async (t) => {
		const hoverInset = { left: 3.9, right: 1.5 };
		let presses = 0;
		const onPress = () => presses++;
		const frame = withInlineButtons(createRenderFrame(["abcd", "efgh", "ijkl"]), [
			{ x: -2, y: 0, width: 8, hoverInset, onPress },
			{ x: 0, y: 1, width: 4, hoverInset: { left: -1, right: Number.POSITIVE_INFINITY }, onPress },
			{ x: 0, y: 2, width: 4, hoverInset: { left: 8, right: 1 }, onPress },
		]);
		hoverInset.left = 0;
		hoverInset.right = 0;
		const [first, second] = getInlineButtons(frame);
		// Two cells of the left inset were already removed by normalization at column zero.
		assert.deepEqual(first?.hoverInset, { left: 1, right: 1 });
		assert.ok(Object.isFrozen(first?.hoverInset));
		assert.deepEqual(second?.hoverInset, { left: 0, right: 0 });

		const terminal = new VirtualTerminal(4, 3);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot({ render: () => frame, invalidate() {} });
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		// The right inset falls outside the screen, so the last visible cell still paints.
		const placed = tui.buttonAt(0, 0);
		assert.equal(placed?.button, first);
		assert.equal(tui.buttonAt(3, 0), placed);
		assert.deepEqual(placed?.hoverRange, { start: 1, end: 4 });
		assert.ok(Object.isFrozen(placed?.hoverRange));
		assert.deepEqual(tui.buttonAt(0, 1)?.hoverRange, { start: 0, end: 4 });
		assert.deepEqual(tui.buttonAt(0, 2)?.hoverRange, { start: 4, end: 4 });
		click(terminal, 0, 0);
		click(terminal, 3, 0);
		click(terminal, 0, 2);
		assert.equal(presses, 3);
	});

	it("isolates one component instance rendered at multiple widths and multiple placements", async (t) => {
		const pressed: string[] = [];
		const shared: Component = {
			invalidate() {},
			render(width) {
				const label = `go${width}`.padEnd(width, ".");
				return withInlineButtons(createRenderFrame([label]), [
					{ x: 0, y: 0, width, onPress: () => pressed.push(`w:${width}`) },
				]);
			},
		};

		const terminal = new VirtualTerminal(17, 3);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(
			new VStack([
				{
					component: new HStack(
						[
							{ component: shared, basis: 6, shrink: 0 },
							{ component: shared, basis: 10, shrink: 0 },
						],
						{ gap: 1 },
					),
					basis: 1,
				},
				{ component: shared, basis: 1 },
				{ component: shared, basis: 1 },
			]),
		);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		click(terminal, 2, 0);
		click(terminal, 10, 0);
		click(terminal, 4, 1);
		click(terminal, 4, 2);
		assert.deepEqual(pressed, ["w:6", "w:10", "w:17", "w:17"]);
	});

	it("preserves callbacks across component-owned caches on A -> B -> A width transitions", async (t) => {
		const pressed: number[] = [];
		class WidthCachedButton implements Component {
			private readonly cache = new Map<number, RenderFrame>();

			invalidate(): void {
				this.cache.clear();
			}

			render(width: number): RenderFrame {
				const cached = this.cache.get(width);
				if (cached) return cached;
				const label = `go${width}`;
				const frame = withInlineButtons(createRenderFrame([label]), [
					{ x: 0, y: 0, width: label.length, onPress: () => pressed.push(width) },
				]);
				this.cache.set(width, frame);
				return frame;
			}
		}

		const terminal = new VirtualTerminal(24, 2);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(new WidthCachedButton());
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[0], "go24");
		click(terminal, 1, 0);

		terminal.resize(16, 2);
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[0], "go16");
		click(terminal, 1, 0);

		terminal.resize(24, 2);
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[0], "go24");
		click(terminal, 1, 0);

		assert.deepEqual(pressed, [24, 16, 24]);
	});

	it("keeps committed registrations during measurement, suspended renders, and in-flight writes (Old, Old, New)", async (t) => {
		const pressed: string[] = [];
		let phase = "Old";
		let clickInsideWrite = false;
		const control: Component = {
			invalidate() {},
			render(width) {
				const current = phase;
				return withInlineButtons(createRenderFrame([current.padEnd(Math.min(width, 6), ".")]), [
					{ x: 0, y: 0, width: 3, onPress: () => pressed.push(current) },
				]);
			},
		};

		const terminal = new VirtualTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(control);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		// 1. Committed Old frame.
		click(terminal, 1, 0);

		// 2. Mutate to New and force off-screen/measurement renders while rendering is suspended.
		const lease = tui.suspendRendering();
		phase = "New";
		tui.requestRender();
		control.render(20);
		control.render(12);
		click(terminal, 1, 0);

		// Also verify input arriving synchronously inside terminal.write before commit still sees Old.
		const originalWrite = terminal.write.bind(terminal);
		clickInsideWrite = true;
		terminal.write = (data: string) => {
			if (clickInsideWrite && data.includes("New")) {
				clickInsideWrite = false;
				click(terminal, 1, 0);
			}
			originalWrite(data);
		};
		lease.release();
		await terminal.waitForRender();
		terminal.write = originalWrite;

		// 3. Committed New frame.
		click(terminal, 1, 0);
		assert.deepEqual(pressed, ["Old", "Old", "Old", "New"]);
	});

	it("publishes replaced callbacks on identical visible text only when the frame commits", async (t) => {
		const pressed: string[] = [];
		let version = "v1";
		const control: Component = {
			invalidate() {},
			render() {
				const current = version;
				return withInlineButtons(createRenderFrame(["same"]), [
					{ x: 0, y: 0, width: 4, onPress: () => pressed.push(current) },
				]);
			},
		};

		const terminal = new VirtualTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(control);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		const lease = tui.suspendRendering();
		version = "v2";
		tui.requestRender();
		control.render(20);
		click(terminal, 1, 0);
		lease.release();
		await terminal.waitForRender();
		click(terminal, 1, 0);

		assert.deepEqual(pressed, ["v1", "v2"]);
	});

	it("discards candidate registrations from multi-pass ScrollView stabilization", async (t) => {
		const seenWidths: number[] = [];
		const pressed: number[] = [];
		const child: Component = {
			invalidate() {},
			render(width) {
				seenWidths.push(width);
				return withInlineButtons(createRenderFrame(Array.from({ length: 8 }, (_, row) => `row-${row}-${width}`)), [
					{ x: 0, y: 7, width, onPress: () => pressed.push(width) },
				]);
			},
		};
		// Pass 1 renders at scrollTop=0; follow="end" updates scrollTop to 5 on pass 1 and triggers pass 2.
		const view = new ScrollView(child, { follow: "end", scrollbar: "always" });
		const terminal = new VirtualTerminal(16, 3);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(view);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		assert.ok(seenWidths.length >= 2);
		assert.equal(tui.buttonAt(0, 2)?.end, 15);
		assert.equal(tui.buttonAt(15, 2), undefined);
		click(terminal, 2, 2);
		assert.deepEqual(pressed, [15]);
	});

	it("never publishes candidate registrations across failed writes, resizes, root swaps, or session restarts", (t) => {
		const input = new PassThrough();
		const output = Object.assign(new PassThrough(), { columns: 20, rows: 2 });
		const terminal = new ProcessTerminal({ input, output });
		const tui = new TuiAltScreen(terminal);
		t.after(() => {
			tui.stop({ preserveScreen: true });
			input.destroy();
			output.destroy();
		});

		const pressed: string[] = [];
		let label = "first";
		const makeControl = (tag: string): Component => ({
			invalidate() {},
			render() {
				const current = `${tag}:${label}`;
				return withInlineButtons(createRenderFrame([current]), [
					{ x: 0, y: 0, width: 8, onPress: () => pressed.push(current) },
				]);
			},
		});

		tui.setLayoutRoot(makeControl("rootA"));
		tui.start();
		tui.renderNow();
		input.write(sgr(0, 1, 0, "M") + sgr(0, 1, 0, "m"));
		assert.deepEqual(pressed, ["rootA:first"]);

		// A failed write must not publish candidate registrations or leave stale screen coordinates active.
		label = "failed";
		const realWrite = terminal.write.bind(terminal);
		terminal.write = () => {
			terminal.write = realWrite;
			throw new Error("write failed");
		};
		assert.throws(() => tui.renderNow(), /write failed/);
		assert.equal(tui.buttonAt(1, 0), undefined);
		input.write(sgr(0, 1, 0, "M") + sgr(0, 1, 0, "m"));
		assert.deepEqual(pressed, ["rootA:first"]);

		// Next successful render recovers and publishes the new frame.
		label = "recovered";
		tui.renderNow();
		input.write(sgr(0, 1, 0, "M") + sgr(0, 1, 0, "m"));
		assert.deepEqual(pressed, ["rootA:first", "rootA:recovered"]);

		// Resize invalidates button resolution until repaint.
		output.columns = 24;
		output.emit("resize");
		assert.equal(tui.buttonAt(1, 0), undefined);
		input.write(sgr(0, 1, 0, "M") + sgr(0, 1, 0, "m"));
		assert.deepEqual(pressed, ["rootA:first", "rootA:recovered"]);
		tui.renderNow();
		input.write(sgr(0, 1, 0, "M") + sgr(0, 1, 0, "m"));
		assert.deepEqual(pressed, ["rootA:first", "rootA:recovered", "rootA:recovered"]);

		// Root replacement clears committed buttons until the replacement paints.
		tui.setLayoutRoot(makeControl("rootB"));
		assert.equal(tui.buttonAt(1, 0), undefined);
		input.write(sgr(0, 1, 0, "M") + sgr(0, 1, 0, "m"));
		assert.deepEqual(pressed, ["rootA:first", "rootA:recovered", "rootA:recovered"]);
		tui.renderNow();
		input.write(sgr(0, 1, 0, "M") + sgr(0, 1, 0, "m"));
		assert.deepEqual(pressed, ["rootA:first", "rootA:recovered", "rootA:recovered", "rootB:recovered"]);

		// Stopping and restarting inside write discards the interrupted session's layout commit.
		let restarted = false;
		terminal.write = (data: string) => {
			realWrite(data);
			if (!restarted && stripTerminalSequences(data).includes("restarting")) {
				restarted = true;
				tui.stop({ preserveScreen: true });
				tui.start();
			}
		};
		label = "restarting";
		tui.renderNow();
		terminal.write = realWrite;
		assert.equal(restarted, true);
		assert.equal(tui.buttonAt(1, 0), undefined);
	});

	it("resolves nested structural parent buttons, child imperative handlers, and stale-route guards", async (t) => {
		const events: string[] = [];
		let childMode: "consume" | "decline" | "replace" = "consume";
		const terminal = new VirtualTerminal(24, 4);
		const tui = new TuiAltScreen(terminal);

		const childButton: Component = {
			invalidate() {},
			render() {
				return withInlineButtons(createRenderFrame(["[child]"]), [
					{ x: 0, y: 0, width: 7, onPress: () => events.push("child-button") },
				]);
			},
			handleMouse(event) {
				if (event.button === "right" && event.kind === "down") {
					events.push("child-right");
					return true;
				}
				return false;
			},
		};

		const imperativeChild: Component = {
			invalidate() {},
			render: () => createRenderFrame(["imperative"]),
			handleMouse(event) {
				if (event.kind !== "down") return false;
				events.push(`imperative:${childMode}`);
				if (childMode === "consume") return true;
				if (childMode === "replace") {
					tui.setLayoutRoot(new Text("replaced", 0, 0));
					return false;
				}
				return false;
			},
		};

		const card = new VStack(
			[
				{ component: new Text("card header", 0, 0), basis: 1 },
				// The exposed part of the card must not be inside the child's imperative handler.
				{
					component: new HStack([
						{ component: childButton, basis: 7 },
						{ component: new Text(" rest", 0, 0), basis: 0, grow: 1 },
					]),
					basis: 1,
				},
				{ component: imperativeChild, basis: 1 },
			],
			{
				buttons: ({ width, height }) =>
					Array.from({ length: height }, (_, y) => ({
						x: 0,
						y,
						width,
						onPress: () => events.push(`card:${y}`),
						onHover: () => events.push(`hover:${y}`),
					})),
			},
		);

		tui.setLayoutRoot(card);
		withTerminalContext({ TERM: "foot" }, () => tui.start());
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		// Deepest eligible button wins on [child], while uncovered cells on the same row hit the parent card button.
		assert.equal(tui.buttonAt(2, 1)?.end, 7);
		assert.equal(tui.buttonAt(9, 1)?.end, 24);
		terminal.sendInput(sgr(35, 9, 1, "M"));
		terminal.sendInput(sgr(35, 2, 1, "M"));
		assert.deepEqual(events, ["hover:1"], "a press-only child still owns its cells");
		events.length = 0;
		click(terminal, 2, 1);
		click(terminal, 9, 1);
		click(terminal, 2, 0);
		assert.deepEqual(events, ["child-button", "card:1", "card:0"]);
		events.length = 0;

		// Non-left events are not consumed by buttons and fall through to imperative handleMouse.
		terminal.sendInput(sgr(2, 2, 1, "M"));
		terminal.sendInput(sgr(2, 2, 1, "m"));
		assert.deepEqual(events, ["child-right"]);
		events.length = 0;

		// An ordinary handler can veto the click, so don't advertise the fallback even if it declines a move.
		terminal.sendInput(sgr(35, 2, 2, "M"));
		assert.deepEqual(events, []);
		// Imperative child handler runs before parent structural button: consume stops, decline bubbles, stale route stops.
		childMode = "consume";
		click(terminal, 2, 2);
		childMode = "decline";
		click(terminal, 2, 2);
		childMode = "replace";
		click(terminal, 2, 2);
		await terminal.waitForRender();
		assert.deepEqual(events, ["imperative:consume", "imperative:decline", "card:2", "imperative:replace"]);
	});

	it("projects viewport-local VirtualList structural buttons across partial multi-line row offsets and scrollbar thumbs", async (t) => {
		const events: string[] = [];
		const rows = Array.from({ length: 6 }, (_, index) => ({
			key: `item-${index}`,
			component: {
				invalidate() {},
				render: (width: number) =>
					createRenderFrame([
						`item-${index}-a`.padEnd(width, "."),
						`item-${index}-b`.padEnd(width, "."),
						`item-${index}-c`.padEnd(width, "."),
					]),
			},
		}));
		const list = new VirtualList(rows, {
			scrollbar: "always",
			buttons: ({ width, height }) =>
				Array.from({ length: height }, (_, y) => ({
					x: 0,
					y,
					width,
					onPress: () => events.push(`press:${y}`),
					onHover: () => events.push(`hover:${y}`),
				})),
		});

		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(list);
		withTerminalContext({ TERM: "foot" }, () => tui.start());
		t.after(() => {
			tui.stop({ preserveScreen: true });
			list.dispose();
		});
		await terminal.waitForRender();

		// Scroll 1 line into the 3-line top item so viewport.lineOffset === 1 while buttons remain viewport-local (0..3).
		list.scrollBy(1);
		await terminal.waitForRender();
		assert.equal(terminal.getViewport()[0]?.startsWith("item-0-b"), true);
		for (let y = 0; y < 4; y++) {
			assert.equal(tui.buttonAt(2, y)?.row, y);
			assert.equal(tui.buttonAt(2, y)?.start, 0);
			assert.equal(tui.buttonAt(2, y)?.end, 20);
		}
		// Thumb at column 19 takes precedence over the list's structural button on thumb rows.
		assert.equal(tui.buttonAt(19, 0), undefined);
		terminal.sendInput(sgr(35, 4, 1, "M"));
		click(terminal, 4, 0);
		click(terminal, 4, 3);
		assert.deepEqual(events, ["hover:1", "press:0", "press:3"]);
	});

	it("gives scrollbar thumbs precedence over underlying buttons and recomputes stationary ownership without callbacks", async (t) => {
		let presses = 0;
		let hovers = 0;
		let showButtons = true;
		const view = new ScrollView(
			{
				invalidate() {},
				render(width) {
					const lines = Array.from({ length: 12 }, (_, row) => `row-${row}`.padEnd(width, "."));
					if (!showButtons) return createRenderFrame(lines);
					return withInlineButtons(
						createRenderFrame(lines),
						lines.map((_, y) => ({
							x: width - 4,
							y,
							width: 4,
							onPress: () => presses++,
							onHover: () => hovers++,
						})),
					);
				},
			},
			{ scrollbar: "auto", scrollbarHideDelayMs: 60_000 },
		);

		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(view);
		withTerminalContext({ TERM: "foot" }, () => tui.start());
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		// Stationary lookup before auto scrollbar appears.
		assert.equal(tui.buttonAt(19, 0)?.start, 16);
		assert.equal(tui.buttonAt(19, 0)?.end, 20);

		// Scrolling reveals the auto thumb at column 19, row 0..1; thumb takes precedence over underlying button.
		view.scrollTo(1);
		await terminal.waitForRender();
		assert.equal(tui.buttonAt(18, 0)?.start, 16);
		assert.equal(tui.buttonAt(19, 0), undefined);
		terminal.sendInput(sgr(35, 18, 0, "M"));
		assert.equal(hovers, 1);
		hovers = 0;
		terminal.sendInput(sgr(35, 19, 0, "M"));
		assert.equal(hovers, 0, "moving onto the thumb must not hover the button underneath");
		// Dragging the thumb scrolls instead of pressing the button beneath column 19.
		terminal.sendInput(sgr(0, 19, 0, "M"));
		terminal.sendInput(sgr(32, 19, 3, "M"));
		terminal.sendInput(sgr(0, 19, 3, "m"));
		await terminal.waitForRender();
		assert.equal(view.scrollTop, 8);
		assert.equal(presses, 0);
		// Row 0 is no longer under the thumb at scrollTop=8, so column 19 resolves to the button again.
		assert.equal(tui.buttonAt(19, 0)?.end, 20);
		assert.equal(tui.buttonAt(19, 3), undefined);

		// Overlays suspend layout button ownership until hidden.
		const modal = tui.showOverlay(new Text("modal", 0, 0));
		await terminal.waitForRender();
		assert.equal(tui.buttonAt(17, 0), undefined);
		modal.hide();
		await terminal.waitForRender();
		assert.equal(tui.buttonAt(17, 0)?.start, 16);

		// Removing buttons clears ownership cleanly without invoking any callbacks.
		showButtons = false;
		tui.invalidate();
		tui.requestRender();
		await terminal.waitForRender();
		assert.equal(tui.buttonAt(17, 0), undefined);
		click(terminal, 17, 0);
		assert.equal(presses, 0);
		assert.equal(hovers, 0);
	});

	it("snapshots popup buttons per overlay entry, clips to fitted bounds, and isolates popup replacement and dismissal", async (t) => {
		const actions: string[] = [];
		const anchor: Component = {
			invalidate() {},
			render: () =>
				withInlineButtons(createRenderFrame(["anchor"]), [
					{ x: 0, y: 0, width: 6, onPress: () => actions.push("anchor") },
				]),
		};
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(
			new VStack([
				{ component: new Text("top", 0, 0), basis: 0, grow: 1 },
				{ component: anchor, basis: 1, shrink: 0 },
			]),
		);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		tui.setFocus(anchor);
		await terminal.waitForRender();

		const makePopup = (name: string): Component => ({
			invalidate() {},
			render() {
				return withInlineButtons(
					createRenderFrame([`${name}-0`, `${name}-1`, `${name}-2`, `${name}-3`]),
					[0, 1, 2, 3].map((y) => ({
						x: 0,
						y,
						width: 12,
						onPress: () => actions.push(`${name}:${y}`),
					})),
				);
			},
		});

		// Anchor is at row 3, maxHeight=2 clips rows 2..3, fitContentWidth shrinks width to 6 ("popA-0") at columns 14..19.
		const handleA = tui.showOverlay(makePopup("popA"), {
			width: 12,
			maxHeight: 2,
			fitContentWidth: true,
			popup: {
				anchor: () => anchor,
				onHeight() {},
				onDismiss: () => handleA.hide(),
			},
		});
		await terminal.waitForRender();

		assert.deepEqual(
			{ row: tui.buttonAt(15, 1)?.row, start: tui.buttonAt(15, 1)?.start, end: tui.buttonAt(15, 1)?.end },
			{ row: 1, start: 14, end: 20 },
		);
		assert.equal(tui.buttonAt(13, 1), undefined);
		assert.equal(tui.buttonAt(15, 0), undefined);

		click(terminal, 14, 1);
		click(terminal, 19, 2);
		assert.deepEqual(actions, ["popA:0", "popA:1"]);
		actions.length = 0;

		// Replace Popup A with Popup B while rendering is suspended: uncommitted Popup B must neither trigger Popup A nor anchor.
		const lease = tui.suspendRendering();
		handleA.hide();
		const handleB = tui.showOverlay(makePopup("popB"), {
			width: 12,
			maxHeight: 2,
			fitContentWidth: true,
			popup: {
				anchor: () => anchor,
				onHeight() {},
				onDismiss: () => handleB.hide(),
			},
		});
		assert.equal(tui.buttonAt(15, 1), undefined);
		click(terminal, 15, 1);
		click(terminal, 1, 3);
		assert.deepEqual(actions, []);

		lease.release();
		await terminal.waitForRender();
		click(terminal, 15, 1);
		assert.deepEqual(actions, ["popB:0"]);
		actions.length = 0;

		// Outside press over the anchor dismisses Popup B without activating the anchor button beneath it.
		click(terminal, 1, 3);
		await terminal.waitForRender();
		assert.equal(tui.hasOverlay(), false);
		assert.deepEqual(actions, []);

		// Next press reaches the anchor button normally.
		click(terminal, 1, 3);
		assert.deepEqual(actions, ["anchor"]);
	});

	it("propagates inline buttons through RenderFrame combinators and Box/VStack/HStack", () => {
		const events: string[] = [];
		const a = () => events.push("a");
		const b = () => events.push("b");
		const frameA = withInlineButtons(createRenderFrame(["aaa", "bbb"]), [
			{ x: 0, y: 0, width: 3, onPress: a },
			{ x: 1, y: 1, width: 2, onPress: b },
		]);
		const frameB = withInlineButtons(createRenderFrame(["ccc"]), [{ x: 0, y: 0, width: 2, onPress: b }]);

		const translated = translateRenderFrame(frameA, 2, 3);
		assert.equal(getInlineButtons(translated)[0]?.x, 3);
		assert.equal(getInlineButtons(translated)[0]?.y, 2);

		const concatenated = concatRenderFrames([frameA, frameB], 1);
		assert.deepEqual(
			getInlineButtons(concatenated).map((btn) => [btn.x, btn.y, btn.width]),
			[
				[0, 0, 3],
				[1, 1, 2],
				[0, 3, 2],
			],
		);

		const sliced = sliceRenderFrame(concatenated, 1, 4);
		assert.deepEqual(
			getInlineButtons(sliced).map((btn) => [btn.x, btn.y, btn.width]),
			[
				[1, 0, 2],
				[0, 2, 2],
			],
		);

		const spliced = spliceRenderFrameRows(
			concatenated,
			1,
			1,
			withInlineButtons(createRenderFrame(["x", "y"]), [{ x: 0, y: 1, width: 1, onPress: a }]),
		);
		assert.deepEqual(
			getInlineButtons(spliced).map((btn) => [btn.x, btn.y, btn.width]),
			[
				[0, 0, 3],
				[0, 2, 1],
				[0, 4, 2],
			],
		);

		const mapped = mapRenderFrameLines(frameA, (line) => line.toUpperCase());
		assert.equal(getInlineButtons(mapped).length, 2);

		const prefixed = prefixRenderFrame(frameA, ">> ");
		assert.equal(getInlineButtons(prefixed)[0]?.x, 3);
		assert.equal(getInlineButtons(prefixed)[1]?.x, 4);

		const padded = padRenderFrameRows(frameA, 2, 1);
		assert.equal(getInlineButtons(padded)[0]?.y, 2);
		assert.equal(getInlineButtons(padded)[1]?.y, 3);

		// Box preserves buttons and invalidates its cache when button callbacks change on identical text.
		let boxCallback = a;
		const box = new Box(2, 1);
		box.addChild({
			invalidate() {},
			render: () => withInlineButtons(createRenderFrame(["hi"]), [{ x: 0, y: 0, width: 2, onPress: boxCallback }]),
		});
		const boxFrame1 = box.render(10);
		assert.equal(getInlineButtons(boxFrame1)[0]?.x, 2);
		assert.equal(getInlineButtons(boxFrame1)[0]?.y, 1);
		assert.equal(getInlineButtons(boxFrame1)[0]?.onPress, a);
		boxCallback = b;
		const boxFrame2 = box.render(10);
		assert.equal(getInlineButtons(boxFrame2)[0]?.onPress, b);

		// VStack.render and HStack.render propagate child buttons with gap and alignment.
		const childA: Component = {
			invalidate() {},
			render: () => withInlineButtons(createRenderFrame(["AA"]), [{ x: 0, y: 0, width: 2, onPress: a }]),
		};
		const childB: Component = {
			invalidate() {},
			render: () => withInlineButtons(createRenderFrame(["BB"]), [{ x: 0, y: 0, width: 2, onPress: b }]),
		};
		const vstack = new VStack([childA, childB], { gap: 1 });
		assert.deepEqual(
			getInlineButtons(vstack.render(10)).map((btn) => [btn.x, btn.y, btn.width]),
			[
				[0, 0, 2],
				[0, 2, 2],
			],
		);
		const hstack = new HStack(
			[
				{ component: childA, basis: 4, shrink: 0 },
				{ component: childB, basis: 4, shrink: 0 },
			],
			{ gap: 1 },
		);
		assert.deepEqual(
			getInlineButtons(hstack.render(10)).map((btn) => [btn.x, btn.y, btn.width]),
			[
				[0, 0, 2],
				[5, 0, 2],
			],
		);
	});

	it("routes VirtualList row-level buttons with scroll clipping, scrollbar exclusion, and structural fallback", async (t) => {
		const events: string[] = [];
		const list = new VirtualList(
			[
				{
					key: "r0",
					component: {
						invalidate() {},
						render: () =>
							withInlineButtons(createRenderFrame(["row0"]), [
								{ x: 0, y: 0, width: 10, onPress: () => events.push("row0") },
							]),
					},
				},
				{
					key: "r1",
					component: {
						invalidate() {},
						render: () =>
							withInlineButtons(createRenderFrame(["row1"]), [
								{ x: 0, y: 0, width: 4, onPress: () => events.push("row1") },
							]),
					},
				},
				{
					key: "r2",
					component: {
						invalidate() {},
						render: () => createRenderFrame(["row2"]),
					},
				},
				{
					key: "r3",
					component: {
						invalidate() {},
						render: () => createRenderFrame(["row3"]),
					},
				},
			],
			{
				scrollbar: "always",
				buttons: () => [{ x: 0, y: 0, width: 10, onPress: () => events.push("structural") }],
			},
		);

		const terminal = new VirtualTerminal(10, 2);
		const tui = new TuiAltScreen(terminal);
		tui.setLayoutRoot(list);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		// Row button beats structural button; column 9 is scrollbar thumb, excluded from row buttons.
		click(terminal, 1, 0);
		assert.deepEqual(events, ["row0"]);
		assert.equal(tui.buttonAt(9, 0), undefined);
		click(terminal, 1, 1);
		assert.deepEqual(events, ["row0", "row1"]);

		// Scroll down so r0 scrolls off; r1 is now at y=0, r2 (no row button) is at y=1.
		list.scrollTo(1);
		await terminal.waitForRender();
		click(terminal, 1, 0);
		assert.deepEqual(events, ["row0", "row1", "row1"]);
		assert.equal(tui.buttonAt(1, 1), undefined);
	});

	it("routes buttons, wheel, and outside dismiss/block on non-popup overlays and preserves search outside wheel", async (t) => {
		const events: string[] = [];
		const scroll = new ScrollView(
			{
				invalidate() {},
				render: () =>
					withInlineButtons(createRenderFrame(Array.from({ length: 20 }, (_, i) => `line ${i}`)), [
						{ x: 0, y: 0, width: 6, onPress: () => events.push("underlying") },
					]),
			},
			{ primary: true },
		);

		const terminal = new VirtualTerminal(40, 8);
		const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true });
		tui.setLayoutRoot(scroll);
		tui.start();
		t.after(() => tui.stop({ preserveScreen: true }));
		await terminal.waitForRender();

		// 1. Modal overlay without onDismiss blocks underlying buttons/wheel and handles its own buttons and wheel.
		const modal = tui.showOverlay(
			{
				invalidate() {},
				handleWheel: (event) => {
					events.push(`wheel:${event.direction}`);
					return true;
				},
				render: () =>
					withInlineButtons(createRenderFrame(["[ Ok ]"]), [
						{ x: 0, y: 0, width: 6, onPress: () => events.push("ok") },
					]),
			},
			{
				row: 2,
				col: 4,
				width: 10,
			},
		);
		await terminal.waitForRender();
		click(terminal, 0, 0);
		assert.equal(tui.hasOverlay(), true);
		click(terminal, 5, 2);
		terminal.sendInput(sgr(65, 5, 2, "M"));
		terminal.sendInput(sgr(65, 0, 0, "M"));
		assert.equal(scroll.scrollTop, 0);
		assert.deepEqual(events, ["ok", "wheel:1"]);
		modal.hide();
		await terminal.waitForRender();

		// 2. Non-popup overlay with onDismiss closes on outside press.
		const dismissible = tui.showOverlay(
			{
				invalidate() {},
				render: () => createRenderFrame(["notice"]),
			},
			{
				row: 2,
				col: 4,
				width: 10,
				onDismiss: () => {
					events.push("dismiss");
					dismissible.hide();
				},
			},
		);
		await terminal.waitForRender();
		click(terminal, 0, 0);
		await terminal.waitForRender();
		assert.equal(tui.hasOverlay(), false);
		assert.deepEqual(events, ["ok", "wheel:1", "dismiss"]);

		// 3. AltScreen search overlay lets wheel events outside the search bar scroll the transcript.
		terminal.sendInput("\x1b[102;6u"); // ctrl+shift+f
		await terminal.waitForRender();
		assert.equal(tui.hasOverlay(), true);
		assert.equal(scroll.scrollTop, 0);
		terminal.sendInput(sgr(65, 0, 7, "M")); // wheel down outside top-right search bar
		await terminal.waitForRender();
		assert.ok(scroll.scrollTop > 0);
	});
});
