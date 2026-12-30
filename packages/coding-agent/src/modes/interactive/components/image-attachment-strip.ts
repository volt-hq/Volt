/**
 * Compact composer attachment strip shown directly above the editor when one or
 * more `[Image #N]` draft attachments are active.
 */

import {
	type Component,
	createRenderFrame,
	type InlineButton,
	type RenderFrame,
	truncateToWidth,
	visibleWidth,
	withInlineButtons,
} from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import type { DraftImageAttachment } from "../draft-image-attachments.ts";
import { MAX_PROMPT_IMAGE_ATTACHMENTS } from "../prompt-image-attachments.ts";
import { keyHint } from "./keybinding-hints.ts";

const MAX_STRIP_LINES = 3;
const MAX_LABEL_WIDTH = 28;

function formatCompactBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatAttachmentChip(attachment: DraftImageAttachment): string {
	const marker = theme.fg("accent", attachment.marker);
	const label = theme.fg("text", truncateToWidth(attachment.label, MAX_LABEL_WIDTH, "…"));
	const detail = attachment.dimensions
		? `${attachment.dimensions.widthPx}×${attachment.dimensions.heightPx}`
		: formatCompactBytes(attachment.sizeBytes);
	return `${marker} ${label} ${theme.fg("muted", `(${detail})`)}`;
}

export interface ImageAttachmentStripOptions {
	getAttachments: () => readonly DraftImageAttachment[];
	isVisible?: () => boolean;
	onInspect?: (attachmentIndex?: number) => void;
}

export class ImageAttachmentStrip implements Component {
	private readonly getAttachments: () => readonly DraftImageAttachment[];
	private readonly isVisible: (() => boolean) | undefined;
	private readonly onInspect: ((attachmentIndex?: number) => void) | undefined;

	constructor(options: ImageAttachmentStripOptions) {
		this.getAttachments = options.getAttachments;
		this.isVisible = options.isVisible;
		this.onInspect = options.onInspect;
	}

	hasAttachments(): boolean {
		return (this.isVisible?.() ?? true) && this.getAttachments().length > 0;
	}

	invalidate(): void {
		// Reads current draft attachments and theme dynamically.
	}

	render(width: number): RenderFrame {
		if (width <= 2 || !this.hasAttachments()) {
			return createRenderFrame([]);
		}
		const attachments = this.getAttachments();
		const innerWidth = Math.max(1, width - 2);
		const separator = theme.fg("dim", " · ");
		const sepWidth = visibleWidth(separator);

		const chips = attachments.map(formatAttachmentChip);
		if (attachments.length > MAX_PROMPT_IMAGE_ATTACHMENTS) {
			chips.push(theme.fg("warning", `(max ${MAX_PROMPT_IMAGE_ATTACHMENTS})`));
		}
		const inspectHint = keyHint("app.images.inspect", "to inspect");

		const lines: string[] = [];
		const buttons: InlineButton[] = [];
		let current = "";
		let currentWidth = 0;

		const recordButton = (startCol: number, spanWidth: number, row: number, onPress: () => void): void => {
			if (startCol >= innerWidth || spanWidth <= 0) return;
			const clippedWidth = Math.min(spanWidth, innerWidth - startCol);
			if (clippedWidth > 0) buttons.push({ x: 1 + startCol, y: row, width: clippedWidth, onPress });
		};

		const pushLine = (line: string) => {
			lines.push(` ${truncateToWidth(line, innerWidth, "…")}`);
		};

		for (let i = 0; i < chips.length; i++) {
			const chip = chips[i]!;
			const chipWidth = visibleWidth(chip);
			const isAttachmentChip = i < attachments.length;
			const marker = isAttachmentChip ? attachments[i]!.marker : undefined;
			const onPress =
				this.onInspect && isAttachmentChip
					? () => {
							const currentIndex = this.getAttachments().findIndex((item) => item.marker === marker);
							if (currentIndex === -1) return;
							this.onInspect?.(currentIndex);
						}
					: undefined;
			if (currentWidth === 0) {
				if (onPress) recordButton(0, chipWidth, lines.length, onPress);
				current = chip;
				currentWidth = chipWidth;
				continue;
			}
			if (currentWidth + sepWidth + chipWidth <= innerWidth) {
				if (onPress) recordButton(currentWidth + sepWidth, chipWidth, lines.length, onPress);
				current += separator + chip;
				currentWidth += sepWidth + chipWidth;
				continue;
			}
			if (lines.length + 1 >= MAX_STRIP_LINES) {
				const remaining = attachments.length - i;
				if (remaining > 0) {
					const more = theme.fg("muted", `+${remaining} more`);
					if (currentWidth + sepWidth + visibleWidth(more) <= innerWidth) {
						if (this.onInspect) {
							recordButton(currentWidth + sepWidth, visibleWidth(more), lines.length, () => this.onInspect?.());
						}
						current += separator + more;
						currentWidth += sepWidth + visibleWidth(more);
					}
				}
				break;
			}
			pushLine(current);
			if (onPress) recordButton(0, chipWidth, lines.length, onPress);
			current = chip;
			currentWidth = chipWidth;
		}

		if (currentWidth > 0) {
			const hintGap = "  ";
			const hintWidth = visibleWidth(inspectHint);
			if (currentWidth + hintGap.length + hintWidth <= innerWidth) {
				if (this.onInspect) {
					recordButton(currentWidth + hintGap.length, hintWidth, lines.length, () => this.onInspect?.());
				}
				current += hintGap + inspectHint;
			}
			pushLine(current);
		}

		const frame = createRenderFrame(lines);
		return buttons.length > 0 ? withInlineButtons(frame, buttons) : frame;
	}
}
