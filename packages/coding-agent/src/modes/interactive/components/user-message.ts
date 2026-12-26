import type { ImageContent } from "@hansjm10/volt-ai";
import type { UiImageNode, UiNode } from "@hansjm10/volt-protocol";
import {
	type Component,
	Container,
	concatRenderFrames,
	createRenderFrame,
	getCapabilities,
	Markdown,
	type MarkdownTheme,
	mapRenderFrameLines,
	prefixRenderFrame,
	type RenderFrame,
	type TUI,
	type ViewReconciler,
} from "@hansjm10/volt-tui";
import type { ImageWidthSetting } from "../../../core/settings-manager.ts";
import { getMarkdownTheme, theme } from "../../../core/theme/runtime.ts";
import { convertToPng } from "../../../utils/image-convert.ts";
import { createUiNodeView } from "../ui-node/registry.ts";
import { blendRgb, isLightTheme, isNoColor, RESET_FG, resolveThemeRgb, rgbToAnsiFg } from "./art/braille-canvas.ts";
import { markPrompt } from "./prompt-mark.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";
const IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export interface UserMessageOptions {
	readonly images?: readonly ImageContent[];
	readonly ui?: TUI;
	readonly showImages?: boolean;
	readonly imageWidthCells?: ImageWidthSetting;
	readonly trueColorFallback?: boolean;
	readonly onChange?: () => void;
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

class UserMessageCaption implements Component {
	private readonly text: string;

	constructor(text: string) {
		this.text = text;
	}

	invalidate(): void {}

	render(_width: number): RenderFrame {
		return createRenderFrame([theme.fg("muted", this.text)]);
	}
}

class UserMessageImages implements Component {
	private readonly sourceImages: readonly ImageContent[];
	private readonly ui: TUI | undefined;
	private readonly onChange: (() => void) | undefined;
	private showImages: boolean;
	private imageWidthCells: ImageWidthSetting;
	private trueColorFallback: boolean;
	private view: ViewReconciler<UiNode>;
	private readonly converted = new Map<string, { data: string; mimeType: UiImageNode["mimeType"] }>();
	private conversions = 0;
	private disposed = false;

	constructor(images: readonly ImageContent[], options: UserMessageOptions) {
		this.sourceImages = images;
		this.ui = options.ui;
		this.onChange = options.onChange;
		this.showImages = options.showImages ?? true;
		this.imageWidthCells = options.imageWidthCells ?? "auto";
		this.trueColorFallback = options.trueColorFallback ?? false;
		this.view = this.createView();
		this.convertImages();
		this.sync();
	}

	get settled(): boolean {
		return this.disposed || this.conversions === 0;
	}

	setShowImages(show: boolean): void {
		if (this.showImages === show) return;
		this.showImages = show;
		this.replaceView();
	}

	setImageWidthCells(width: ImageWidthSetting): void {
		const normalized: ImageWidthSetting = width === "auto" ? "auto" : Math.max(1, Math.floor(width));
		if (this.imageWidthCells === normalized) return;
		this.imageWidthCells = normalized;
		this.replaceView();
	}

	setTrueColorFallback(enabled: boolean): void {
		if (this.trueColorFallback === enabled) return;
		this.trueColorFallback = enabled;
		if (enabled) this.convertImages();
		this.replaceView();
	}

	invalidate(): void {
		this.view.invalidate();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.view.dispose();
		this.converted.clear();
	}

	render(width: number): RenderFrame {
		if (this.disposed || !this.showImages || this.sourceImages.length === 0) {
			return createRenderFrame([]);
		}
		const contentWidth = Math.max(1, width - 2);
		const frame = this.view.render(contentWidth);
		if (frame.lines.length === 0) return frame;
		return concatRenderFrames([createRenderFrame([""]), prefixRenderFrame(frame, "  ")]);
	}

	private needsPngConversion(): boolean {
		const caps = getCapabilities();
		return (
			caps.images === "kitty" ||
			caps.images === "sixel" ||
			(caps.images === null && this.trueColorFallback && caps.trueColor)
		);
	}

	private createView(): ViewReconciler<UiNode> {
		return createUiNodeView({
			showImages: this.showImages,
			imageWidthCells: this.imageWidthCells,
			trueColorFallback: this.trueColorFallback,
		});
	}

	private replaceView(): void {
		if (this.disposed) return;
		this.view.dispose();
		this.view = this.createView();
		this.sync();
		this.onChange?.();
	}

	private sync(): void {
		if (this.disposed) return;
		const pngOnly = this.needsPngConversion();
		const nodes: UiNode[] = [];
		this.sourceImages.forEach((image, index) => {
			if (!IMAGE_MIME_TYPES.has(image.mimeType)) return;
			if (!pngOnly || image.mimeType === "image/png") {
				nodes.push({
					type: "image",
					key: `user-image:${index}`,
					mimeType: image.mimeType as UiImageNode["mimeType"],
					data: image.data,
				});
				return;
			}
			const converted = this.converted.get(image.data);
			if (converted) {
				nodes.push({
					type: "image",
					key: `user-image:${index}`,
					mimeType: converted.mimeType,
					data: converted.data,
				});
			}
		});
		this.view.update(nodes);
	}

	private convertImages(): void {
		if (!this.needsPngConversion()) return;
		for (const image of this.sourceImages) {
			if (
				!IMAGE_MIME_TYPES.has(image.mimeType) ||
				image.mimeType === "image/png" ||
				this.converted.has(image.data)
			) {
				continue;
			}
			const source = image.data;
			this.conversions++;
			void convertToPng(source, image.mimeType)
				.then((converted) => {
					if (this.disposed) return;
					const { data, mimeType } = converted ?? image;
					this.converted.set(source, { data, mimeType: mimeType as UiImageNode["mimeType"] });
					this.sync();
					this.onChange?.();
				})
				.catch(() => {})
				.finally(() => {
					this.conversions--;
					if (!this.disposed) this.ui?.requestRender();
				});
		}
	}
}

/**
 * Component that renders a user message, including inline user-attached images.
 */
export class UserMessageComponent extends Container {
	private readonly imageBlock: UserMessageImages | undefined;

	constructor(text: string, markdownTheme: MarkdownTheme = getMarkdownTheme(), options: UserMessageOptions = {}) {
		super();
		const images = options.images ?? [];
		this.addChild(new UserMessageRule());
		if (text.trim().length > 0 || images.length === 0) {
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
		} else {
			this.addChild(
				new UserMessagePrompt(
					new UserMessageCaption(`${images.length} attached image${images.length > 1 ? "s" : ""}`),
				),
			);
		}
		if (images.length > 0) {
			this.imageBlock = new UserMessageImages(images, options);
			this.addChild(this.imageBlock);
		}
	}

	get settled(): boolean {
		return this.imageBlock?.settled ?? true;
	}

	setShowImages(show: boolean): void {
		this.imageBlock?.setShowImages(show);
	}

	setImageWidthCells(width: ImageWidthSetting): void {
		this.imageBlock?.setImageWidthCells(width);
	}

	setTrueColorFallback(enabled: boolean): void {
		this.imageBlock?.setTrueColorFallback(enabled);
	}

	dispose(): void {
		this.imageBlock?.dispose();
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
