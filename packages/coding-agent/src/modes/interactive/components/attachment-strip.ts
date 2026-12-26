/**
 * Compact composer attachment strip rendered above the input editor while
 * image attachments are staged. Displays one pill per active `[Image #N]`
 * marker with filename, dimensions, and fullscreen mouse hit targets to
 * inspect or remove each attachment.
 */

import {
	type Component,
	createRenderFrame,
	type MouseEvent,
	type RenderFrame,
	truncateToWidth,
	visibleWidth,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import type { ComposerImageAttachment } from "../composer-images.ts";

export interface AttachmentStripOptions {
	readonly getAttachments: () => readonly ComposerImageAttachment[];
	readonly isVisible?: () => boolean;
	readonly getInspectHint?: () => string | undefined;
	readonly onRemove?: (id: number) => void;
	readonly onInspect?: (id: number) => void;
}

interface PillHitRegion {
	readonly id: number;
	readonly row: number;
	readonly startCol: number;
	readonly endCol: number;
	readonly removeStartCol: number;
	readonly removeEndCol: number;
}

const MAX_LABEL_WIDTH = 28;
const MAX_STRIP_ROWS = 3;
const PILL_GAP = "  ";
const LEFT_PAD = " ";

function formatAttachmentLabel(label: string): string {
	if (visibleWidth(label) <= MAX_LABEL_WIDTH) return label;
	return truncateToWidth(label, MAX_LABEL_WIDTH, "…");
}

export class AttachmentStripComponent implements Component {
	private readonly options: AttachmentStripOptions;
	private hitRegions: PillHitRegion[] = [];

	constructor(options: AttachmentStripOptions) {
		this.options = options;
	}

	invalidate(): void {
		// Styled dynamically from theme and current store state.
	}

	handleMouse(event: MouseEvent): boolean | undefined {
		if (event.kind !== "down" || event.button !== "left") return undefined;
		for (const region of this.hitRegions) {
			if (event.y !== region.row || event.x < region.startCol || event.x >= region.endCol) continue;
			if (event.x >= region.removeStartCol && event.x < region.removeEndCol) {
				this.options.onRemove?.(region.id);
				return true;
			}
			this.options.onInspect?.(region.id);
			return true;
		}
		return undefined;
	}

	render(width: number): RenderFrame {
		this.hitRegions = [];
		if (width <= 2 || this.options.isVisible?.() === false) {
			return createRenderFrame([]);
		}
		const attachments = this.options.getAttachments();
		if (attachments.length === 0) {
			return createRenderFrame([]);
		}

		const maxContentWidth = Math.max(1, width - LEFT_PAD.length);
		const lines: string[] = [];
		let currentLine = LEFT_PAD;
		let currentCol = LEFT_PAD.length;
		let row = 0;
		let hiddenCount = 0;

		for (let i = 0; i < attachments.length; i++) {
			const item = attachments[i]!;
			const badgePlain = `[Image #${item.id}]`;
			const labelPlain = formatAttachmentLabel(item.label);
			const dimsPlain = item.widthPx && item.heightPx ? ` ${item.widthPx}x${item.heightPx}` : "";
			const removePlain = " ×";
			const bodyPlain = `${badgePlain} ${labelPlain}${dimsPlain}`;
			const fullPlainWidth = visibleWidth(bodyPlain) + visibleWidth(removePlain);

			const needsGap = currentCol > LEFT_PAD.length;
			const gapWidth = needsGap ? PILL_GAP.length : 0;

			if (needsGap && currentCol + gapWidth + fullPlainWidth > width) {
				if (row + 1 >= MAX_STRIP_ROWS) {
					hiddenCount = attachments.length - i;
					break;
				}
				lines.push(currentLine);
				row++;
				currentLine = LEFT_PAD;
				currentCol = LEFT_PAD.length;
			}

			if (currentCol > LEFT_PAD.length) {
				currentLine += PILL_GAP;
				currentCol += PILL_GAP.length;
			}

			const available = Math.max(1, width - currentCol);
			let pillText: string;
			let pillWidth: number;
			let removeStartCol: number;
			let removeEndCol: number;

			if (fullPlainWidth <= available) {
				const styledBadge = theme.fg("accent", badgePlain);
				const styledLabel = theme.fg("text", labelPlain);
				const styledDims = dimsPlain ? theme.fg("muted", dimsPlain) : "";
				const styledRemove = theme.fg("dim", removePlain);
				pillText = `${styledBadge} ${styledLabel}${styledDims}${styledRemove}`;
				pillWidth = fullPlainWidth;
				removeStartCol = currentCol + visibleWidth(bodyPlain);
				removeEndCol = currentCol + fullPlainWidth;
			} else {
				const truncated = truncateToWidth(`${bodyPlain}${removePlain}`, available, "…");
				pillText = theme.fg("accent", truncated);
				pillWidth = visibleWidth(truncated);
				removeStartCol = -1;
				removeEndCol = -1;
			}

			this.hitRegions.push({
				id: item.id,
				row,
				startCol: currentCol,
				endCol: currentCol + pillWidth,
				removeStartCol,
				removeEndCol,
			});

			currentLine += pillText;
			currentCol += pillWidth;
		}

		if (hiddenCount > 0) {
			const overflow = ` +${hiddenCount} more`;
			if (currentCol + overflow.length <= width) {
				currentLine += theme.fg("muted", overflow);
				currentCol += overflow.length;
			}
		}

		const hint = this.options.getInspectHint?.();
		if (hint) {
			const hintText = `· ${hint}`;
			const needed = PILL_GAP.length + visibleWidth(hintText);
			if (currentCol + needed <= width && needed <= maxContentWidth) {
				currentLine += PILL_GAP + theme.fg("dim", hintText);
			}
		}

		lines.push(currentLine);
		return createRenderFrame(lines);
	}
}
