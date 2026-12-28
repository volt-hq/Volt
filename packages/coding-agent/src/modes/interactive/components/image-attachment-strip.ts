/**
 * Compact composer attachment strip shown directly above the editor when one or
 * more `[Image #N]` draft attachments are active.
 */

import { type Component, createRenderFrame, type RenderFrame, truncateToWidth, visibleWidth } from "@hansjm10/volt-tui";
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
}

export class ImageAttachmentStrip implements Component {
	private readonly getAttachments: () => readonly DraftImageAttachment[];
	private readonly isVisible: (() => boolean) | undefined;

	constructor(options: ImageAttachmentStripOptions) {
		this.getAttachments = options.getAttachments;
		this.isVisible = options.isVisible;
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
		let current = "";
		let currentWidth = 0;

		const pushLine = (line: string) => {
			lines.push(` ${truncateToWidth(line, innerWidth, "…")}`);
		};

		for (let i = 0; i < chips.length; i++) {
			const chip = chips[i]!;
			const chipWidth = visibleWidth(chip);
			if (currentWidth === 0) {
				current = chip;
				currentWidth = chipWidth;
				continue;
			}
			if (currentWidth + sepWidth + chipWidth <= innerWidth) {
				current += separator + chip;
				currentWidth += sepWidth + chipWidth;
				continue;
			}
			if (lines.length + 1 >= MAX_STRIP_LINES) {
				const remaining = attachments.length - i;
				if (remaining > 0) {
					const more = theme.fg("muted", `+${remaining} more`);
					if (currentWidth + sepWidth + visibleWidth(more) <= innerWidth) {
						current += separator + more;
						currentWidth += sepWidth + visibleWidth(more);
					}
				}
				break;
			}
			pushLine(current);
			current = chip;
			currentWidth = chipWidth;
		}

		if (currentWidth > 0) {
			const hintGap = "  ";
			const hintWidth = visibleWidth(inspectHint);
			if (currentWidth + hintGap.length + hintWidth <= innerWidth) {
				current += hintGap + inspectHint;
			}
			pushLine(current);
		}

		return createRenderFrame(lines);
	}
}
