import {
	type Component,
	Container,
	createRenderFrame,
	Markdown,
	type MarkdownTheme,
	mapRenderFrameLines,
	type RenderFrame,
} from "@hansjm10/volt-tui";
import { getMarkdownTheme, theme } from "../../../core/theme/runtime.ts";
import { blendRgb, isLightTheme, isNoColor, RESET_FG, resolveThemeRgb, rgbToAnsiFg } from "./art/braille-canvas.ts";
import { markPrompt } from "./prompt-mark.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/** The dotted rule above a prompt, which shows where each turn starts: in the prompt mark's color, dimmed. */
class UserMessageRule implements Component {
	invalidate(): void {
		// The rule reads the theme at every render.
	}

	render(width: number): RenderFrame {
		const rule = "⠒".repeat(Math.max(0, width));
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

/**
 * Component that renders a user message
 */
export class UserMessageComponent extends Container {
	constructor(text: string, markdownTheme: MarkdownTheme = getMarkdownTheme()) {
		super();
		this.addChild(new UserMessageRule());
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
