import { getInlineButtons, type InlineButton, withInlineButtons } from "../inline-buttons.ts";
import { createRenderFrame, type ImagePlacement, type RenderFrame } from "../render-frame.ts";
import { allocateStackSizes, Stack, type StackChild, type StackOptions, visibleStackEntries } from "./stack.ts";

export class VStack extends Stack {
	protected readonly layoutType = "vstack" as const;

	constructor(children: StackChild[] = [], options: StackOptions = {}) {
		super(children, options);
	}

	override render(width: number): RenderFrame {
		const viewport = { width: Math.max(1, width), height: Number.MAX_SAFE_INTEGER };
		const entries = visibleStackEntries(this.entries, viewport);
		const rendered = entries.map((entry) => entry.component.render(viewport.width));
		const sizes = allocateStackSizes(
			entries,
			rendered.map((frame) => frame.lines.length),
			undefined,
			this.gap,
		);
		const lines: string[] = [];
		const images: ImagePlacement[] = [];
		const buttons: InlineButton[] = [];
		for (let index = 0; index < entries.length; index++) {
			if (index > 0) {
				for (let gap = 0; gap < this.gap; gap++) lines.push("");
			}
			const frame = rendered[index]!;
			const childSize = sizes[index]!;
			const top = lines.length;
			const childRows = Math.min(frame.lines.length, childSize);
			for (let row = 0; row < childRows; row++) lines.push(frame.lines[row]!);
			for (const image of frame.images) {
				if (image.top >= childSize) continue;
				const visibleRows = Math.min(image.rows, childSize - image.top);
				if (visibleRows <= 0) continue;
				if (visibleRows < image.rows && image.protocol === "iterm2") continue;
				images.push({
					...image,
					top: image.top + top,
					rows: visibleRows,
				});
			}
			for (const button of getInlineButtons(frame)) {
				if (button.y < childSize) {
					buttons.push({ ...button, y: button.y + top });
				}
			}
			for (let padding = childRows; padding < childSize; padding++) lines.push("");
		}
		if (this.buttons && viewport.width > 0 && lines.length > 0) {
			for (const button of this.buttons({ width: viewport.width, height: lines.length })) {
				buttons.push(button);
			}
		}
		const result = createRenderFrame(lines, images);
		return buttons.length > 0 ? withInlineButtons(result, buttons) : result;
	}
}

export type { StackChild, StackEntry, StackEntryOptions, StackOptions } from "./stack.ts";
