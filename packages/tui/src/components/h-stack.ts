import { getInlineButtons, type InlineButton, withInlineButtons } from "../inline-buttons.ts";
import { compositeLayoutLine } from "../line-compositor.ts";
import { createRenderFrame, type ImagePlacement, type RenderFrame } from "../render-frame.ts";
import { visibleWidth } from "../utils.ts";
import { allocateStackSizes, Stack, type StackChild, type StackOptions, visibleStackEntries } from "./stack.ts";

export class HStack extends Stack {
	protected readonly layoutType = "hstack" as const;

	constructor(children: StackChild[] = [], options: StackOptions = {}) {
		super(children, options);
	}

	override render(width: number): RenderFrame {
		const safeWidth = Math.max(1, width);
		const viewport = { width: safeWidth, height: Number.MAX_SAFE_INTEGER };
		const entries = visibleStackEntries(this.entries, viewport);
		if (entries.length === 0) return createRenderFrame([]);

		const intrinsicWidths = entries.map((entry) => {
			const frame = entry.component.render(safeWidth);
			let max = 0;
			for (const line of frame.lines) max = Math.max(max, visibleWidth(line));
			for (const image of frame.images) max = Math.max(max, image.left + image.columns);
			return max;
		});
		const widths = allocateStackSizes(entries, intrinsicWidths, safeWidth, this.gap);
		const rendered = entries.map((entry, index) =>
			widths[index] === 0 ? createRenderFrame([]) : entry.component.render(widths[index]!),
		);
		const height = rendered.reduce((max, frame) => Math.max(max, frame.lines.length), 0);
		const result = Array.from({ length: height }, () => "");
		const images: ImagePlacement[] = [];
		const buttons: InlineButton[] = [];
		let x = 0;
		for (let index = 0; index < rendered.length; index++) {
			const frame = rendered[index]!;
			const childWidth = widths[index]!;
			let offset = 0;
			if (this.align === "center") offset = Math.floor((height - frame.lines.length) / 2);
			else if (this.align === "end") offset = height - frame.lines.length;
			for (let row = 0; row < frame.lines.length; row++) {
				const target = row + offset;
				if (target < 0 || target >= result.length) continue;
				result[target] = compositeLayoutLine(result[target]!, frame.lines[row]!, x, childWidth, safeWidth);
			}
			for (const image of frame.images) {
				if (image.columns <= 0 || image.left < 0 || image.left + image.columns > childWidth) continue;
				const left = image.left + x;
				if (left + image.columns > safeWidth) continue;
				images.push({
					...image,
					top: image.top + offset,
					left,
				});
			}
			for (const button of getInlineButtons(frame)) {
				if (button.y >= frame.lines.length) continue;
				const targetY = button.y + offset;
				if (targetY < 0 || targetY >= result.length) continue;
				const localStart = Math.max(0, button.x);
				const localEnd = Math.min(childWidth, button.x + button.width);
				const start = Math.max(0, x + localStart);
				const end = Math.min(safeWidth, x + localEnd);
				if (end <= start) continue;
				buttons.push({ ...button, x: start, y: targetY, width: end - start });
			}
			x += childWidth + this.gap;
		}
		if (this.buttons && safeWidth > 0 && result.length > 0) {
			for (const button of this.buttons({ width: safeWidth, height: result.length })) {
				buttons.push(button);
			}
		}
		const output = createRenderFrame(result, images);
		return buttons.length > 0 ? withInlineButtons(output, buttons) : output;
	}
}
