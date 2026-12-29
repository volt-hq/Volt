import type { ImageContent } from "@hansjm10/volt-ai";
import {
	type Component,
	Container,
	createRenderFrame,
	getCapabilities,
	getImageDimensions,
	Image,
	Markdown,
	type MarkdownTheme,
	mapRenderFrameLines,
	prefixRenderFrame,
	type RenderFrame,
	truncateToWidth,
} from "@hansjm10/volt-tui";
import { getMarkdownTheme, theme } from "../../../core/theme/runtime.ts";
import { blendRgb, isLightTheme, isNoColor, RESET_FG, resolveThemeRgb, rgbToAnsiFg } from "./art/braille-canvas.ts";
import { markPrompt } from "./prompt-mark.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const DEFAULT_IMAGE_WIDTH_CELLS = 60;

export interface UserMessageImageOptions {
	readonly images?: readonly ImageContent[];
	readonly showImages?: boolean;
	readonly imageWidthCells?: number;
}

/** The rule above a prompt, which shows where each turn starts: in the prompt mark's color, dimmed. */
class UserMessageRule implements Component {
	invalidate(): void {
		// The rule reads the theme at every render.
	}

	render(width: number): RenderFrame {
		const rule = "─".repeat(Math.max(0, width));
		if (isNoColor()) return createRenderFrame([theme.fg("borderAccent", rule)]);
		const light = isLightTheme();
		const color = blendRgb(
			resolveThemeRgb("borderAccent", light ? "#7c3aed" : "#e066ff"),
			resolveThemeRgb("userMessageBg", light ? "#e8e8e8" : "#322c44"),
			0.5,
		);
		return createRenderFrame([`${rgbToAnsiFg(color, theme.getColorMode())}${rule}${RESET_FG}`]);
	}
}

class UserMessagePrompt implements Component {
	private content: Component;

	constructor(content: Component) {
		this.content = content;
	}

	render(width: number): RenderFrame {
		if (width <= 2) return this.content.render(width);
		return markPrompt(this.content.render(width - 2), "borderAccent", 2);
	}

	invalidate(): void {
		this.content.invalidate();
	}
}

class UserMessageImageBlock implements Component {
	private readonly image: ImageContent;
	private readonly getShowImages: () => boolean;
	private readonly getImageWidthCells: () => number;
	private readonly leadingPromptMark: boolean;
	private view: Image | undefined;
	private builtWidthCells: number | undefined;
	private description: string | undefined;

	constructor(
		image: ImageContent,
		getShowImages: () => boolean,
		getImageWidthCells: () => number,
		leadingPromptMark: boolean,
	) {
		this.image = image;
		this.getShowImages = getShowImages;
		this.getImageWidthCells = getImageWidthCells;
		this.leadingPromptMark = leadingPromptMark;
	}

	invalidate(): void {
		this.view?.invalidate();
	}

	dispose(): void {
		this.view?.dispose();
		this.view = undefined;
		this.builtWidthCells = undefined;
	}

	render(width: number): RenderFrame {
		const innerWidth = width <= 2 ? width : width - 2;
		const showImages = this.getShowImages();
		const widthCells = this.getImageWidthCells();
		if (showImages && getCapabilities().images !== null) {
			if (this.view === undefined || this.builtWidthCells !== widthCells) {
				this.view?.dispose();
				this.view = new Image(
					this.image.data,
					this.image.mimeType,
					{ fallbackColor: (text) => theme.fg("muted", text) },
					{ maxWidthCells: widthCells },
				);
				this.builtWidthCells = widthCells;
			}
			const frame = this.view.render(innerWidth);
			if (frame.images.length > 0) {
				return this.indent(frame, width);
			}
		}
		this.description ??= this.describe();
		const fallback = createRenderFrame([theme.fg("muted", truncateToWidth(this.description, innerWidth, "…"))]);
		return this.indent(fallback, width);
	}

	private indent(frame: RenderFrame, width: number): RenderFrame {
		if (width <= 2) return frame;
		return this.leadingPromptMark ? markPrompt(frame, "borderAccent", 2) : prefixRenderFrame(frame, "  ");
	}

	private describe(): string {
		const dimensions = getImageDimensions(this.image.data, this.image.mimeType);
		const parts = [
			`[${this.image.mimeType}]`,
			...(dimensions ? [`${dimensions.widthPx}x${dimensions.heightPx}`] : []),
		];
		return `[Image: ${parts.join(" ")}]`;
	}
}

/**
 * Component that renders a user message, including inline attached images.
 */
export class UserMessageComponent extends Container {
	private showImages: boolean;
	private imageWidthCells: number;
	private readonly imageBlocks: UserMessageImageBlock[] = [];

	constructor(
		text: string,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
		imageOptions?: UserMessageImageOptions,
	) {
		super();
		const images = imageOptions?.images ?? [];
		this.showImages = imageOptions?.showImages ?? true;
		this.imageWidthCells = Math.max(1, Math.floor(imageOptions?.imageWidthCells ?? DEFAULT_IMAGE_WIDTH_CELLS));
		this.addChild(new UserMessageRule());

		const hasText = text.length > 0;
		if (hasText || images.length === 0) {
			this.addChild(
				new UserMessagePrompt(
					new Markdown(
						text,
						0,
						0,
						markdownTheme,
						{
							color: (content: string) => theme.fg("userMessageText", content),
							bold: true,
						},
						{ preserveOrderedListMarkers: true },
					),
				),
			);
		}
		for (const [index, image] of images.entries()) {
			const block = new UserMessageImageBlock(
				image,
				() => this.showImages,
				() => this.imageWidthCells,
				!hasText && index === 0,
			);
			this.imageBlocks.push(block);
			this.addChild(block);
		}
	}

	setShowImages(show: boolean): void {
		if (this.showImages === show) return;
		this.showImages = show;
		if (!show) {
			for (const block of this.imageBlocks) block.dispose();
		}
	}

	setImageWidthCells(width: number): void {
		const cells = Math.max(1, Math.floor(width));
		if (this.imageWidthCells === cells) return;
		this.imageWidthCells = cells;
		for (const block of this.imageBlocks) block.dispose();
	}

	dispose(): void {
		for (const block of this.imageBlocks) block.dispose();
	}

	override render(width: number): RenderFrame {
		const frame = super.render(width);
		if (frame.lines.length === 0) return frame;
		return mapRenderFrameLines(frame, (line, row) => {
			if (row === 0) return OSC133_ZONE_START + line;
			if (row === frame.lines.length - 1) return OSC133_ZONE_END + OSC133_ZONE_FINAL + line;
			return line;
		});
	}
}
