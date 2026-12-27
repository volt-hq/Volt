import type { AssistantMessage, DeepReadonly } from "@hansjm10/volt-ai";
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	mapRenderFrameLines,
	prefixRenderFrame,
	type RenderFrame,
	Spacer,
	Text,
} from "@hansjm10/volt-tui";
import { getMarkdownTheme, theme } from "../../../core/theme/runtime.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

/**
 * The markdown theme for thinking blocks: markdown structure and emphasis stay,
 * but every element renders in the thinking text color instead of its reply color.
 */
function createThinkingMarkdownTheme(base: MarkdownTheme): MarkdownTheme {
	const thinkingText = (text: string) => theme.fg("thinkingText", text);
	return {
		...base,
		heading: thinkingText,
		link: thinkingText,
		linkUrl: thinkingText,
		code: thinkingText,
		codeBlock: thinkingText,
		codeBlockBorder: thinkingText,
		quote: thinkingText,
		quoteBorder: thinkingText,
		hr: thinkingText,
		listBullet: thinkingText,
		highlightCode: (code: string) => code.split("\n").map((line) => thinkingText(line)),
		// The base may read it from the settings as it draws: a copy would keep the value it has now.
		get codeBlockIndent() {
			return base.codeBlockIndent;
		},
	};
}

/** Why a response failed or was stopped, as a transcript says it; undefined for one that did neither. */
export function assistantFailureText(
	message: DeepReadonly<Pick<AssistantMessage, "stopReason" | "error">>,
): string | undefined {
	const reason = message.error?.message;
	if (message.stopReason === "aborted") {
		return `[aborted] ${reason && reason !== "Request was aborted" ? reason : "Operation aborted"}`;
	}
	return message.stopReason === "error" ? `[failure] ${reason || "Unknown error"}` : undefined;
}

/** The mark of a thinking block, in the margin of the reply's text. */
const THINKING_MARK = "⠔⠔";

/** What a thinking block's text moves in by: it sits under its label, as a tool call's content sits under its title. */
const THINKING_INDENT = "  ";

/** A thinking block's text, under its label. */
class ThinkingText implements Component {
	private readonly markdown: Markdown;
	private indented: { source: RenderFrame; frame: RenderFrame } | undefined;

	constructor(markdown: Markdown) {
		this.markdown = markdown;
	}

	setText(text: string): void {
		this.markdown.setText(text);
	}

	invalidate(): void {
		this.markdown.invalidate();
	}

	render(width: number): RenderFrame {
		const source = this.markdown.render(this.textWidth(width));
		if (this.indented?.source !== source) {
			this.indented = { source, frame: prefixRenderFrame(source, THINKING_INDENT) };
		}
		return this.indented.frame;
	}

	settledLines(width: number): number {
		return this.markdown.settledLines(this.textWidth(width));
	}

	private textWidth(width: number): number {
		return Math.max(1, width - THINKING_INDENT.length);
	}
}

/**
 * Component that renders a complete assistant message
 */
export class AssistantMessageComponent extends Container {
	private contentContainer: Container;
	private hideThinkingBlock: boolean;
	private markdownTheme: MarkdownTheme;
	private thinkingMarkdownTheme: MarkdownTheme;
	private lastMessage?: DeepReadonly<AssistantMessage>;
	private contentDirty = false;
	private hasToolCalls = false;
	/**
	 * The Markdown view of each text and thinking block, by content index. A streaming message is
	 * rebuilt on every update; keeping the views lets each one reuse what it already rendered.
	 */
	private readonly blockViews = new Map<string, { text: string; view: Markdown | ThinkingText }>();

	constructor(
		message?: DeepReadonly<AssistantMessage>,
		hideThinkingBlock = false,
		markdownTheme: MarkdownTheme = getMarkdownTheme(),
	) {
		super();

		this.hideThinkingBlock = hideThinkingBlock;
		this.markdownTheme = markdownTheme;
		this.thinkingMarkdownTheme = createThinkingMarkdownTheme(markdownTheme);

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) {
			this.updateContent(message);
		}
	}

	override invalidate(): void {
		super.invalidate();
		this.contentDirty = true;
	}

	setHideThinkingBlock(hide: boolean): void {
		if (this.hideThinkingBlock === hide) return;
		this.hideThinkingBlock = hide;
		this.contentDirty = true;
	}

	override render(width: number): RenderFrame {
		if (this.contentDirty) {
			this.rebuildContent();
		}
		const frame = super.render(width);
		if (this.hasToolCalls || frame.lines.length === 0) return frame;
		return mapRenderFrameLines(frame, (line, row) => {
			if (row === 0) return OSC133_ZONE_START + line;
			if (row === frame.lines.length - 1) return OSC133_ZONE_END + OSC133_ZONE_FINAL + line;
			return line;
		});
	}

	/**
	 * How many of the first lines of `render(width)` stay as they are while the message streams on: every part before
	 * the last one, and what the last one settled itself.
	 */
	settledLines(width: number): number {
		if (this.contentDirty) {
			this.rebuildContent();
		}
		const parts = this.contentContainer.children;
		const last = parts.at(-1);
		let settled = last instanceof Markdown || last instanceof ThinkingText ? last.settledLines(width) : 0;
		for (const part of parts.slice(0, -1)) settled += part.render(width).lines.length;
		return settled;
	}

	updateContent(message: DeepReadonly<AssistantMessage>): void {
		this.lastMessage = message;
		this.contentDirty = true;
	}

	private rebuildContent(): void {
		this.contentDirty = false;
		this.contentContainer.clear();
		const message = this.lastMessage;
		if (!message) {
			this.blockViews.clear();
			return;
		}

		const shown = new Set<string>();
		const blockView = (key: string, text: string, create: () => Markdown | ThinkingText): Markdown | ThinkingText => {
			shown.add(key);
			const existing = this.blockViews.get(key);
			if (!existing) {
				const view = create();
				this.blockViews.set(key, { text, view });
				return view;
			}
			if (existing.text !== text) {
				existing.text = text;
				existing.view.setText(text);
			}
			return existing.view;
		};

		const hasVisibleContent = message.content.some(
			(c) => (c.type === "text" && c.text.trim()) || (c.type === "thinking" && c.thinking.trim()),
		);

		if (hasVisibleContent) {
			this.contentContainer.addChild(new Spacer(1));
		}

		// Render content in order
		for (let i = 0; i < message.content.length; i++) {
			const content = message.content[i];
			if (content.type === "text" && content.text.trim()) {
				// Assistant text messages with no background - trim the text
				// Set paddingY=0 to avoid extra spacing before tool executions
				const text = content.text.trim();
				this.contentContainer.addChild(
					blockView(`text:${i}`, text, () => new Markdown(text, 1, 0, this.markdownTheme)),
				);
			} else if (content.type === "thinking" && content.thinking.trim()) {
				// Add spacing only when another visible assistant content block follows.
				// This avoids a superfluous blank line before separately-rendered tool execution blocks.
				const hasVisibleContentAfter = message.content
					.slice(i + 1)
					.some((c) => (c.type === "text" && c.text.trim()) || (c.type === "thinking" && c.thinking.trim()));

				const thinkingMark = theme.fg("accent", THINKING_MARK);
				if (this.hideThinkingBlock) {
					this.contentContainer.addChild(
						new Text(`${thinkingMark} ${theme.italic(theme.fg("thinkingText", "Thinking..."))}`, 0, 0),
					);
					if (hasVisibleContentAfter) {
						this.contentContainer.addChild(new Spacer(1));
					}
				} else {
					this.contentContainer.addChild(
						new Text(`${thinkingMark} ${theme.italic(theme.fg("accent", "thinking"))}`, 0, 0),
					);
					const thinking = content.thinking.trim();
					this.contentContainer.addChild(
						blockView(
							`thinking:${i}`,
							thinking,
							() =>
								new ThinkingText(
									new Markdown(thinking, 1, 0, this.thinkingMarkdownTheme, {
										color: (text: string) => theme.fg("thinkingText", text),
										italic: true,
									}),
								),
						),
					);
					if (hasVisibleContentAfter) {
						this.contentContainer.addChild(new Spacer(1));
					}
				}
			}
		}

		for (const key of this.blockViews.keys()) {
			if (!shown.has(key)) this.blockViews.delete(key);
		}

		// Check if aborted - show after partial content
		// But only if there are no tool calls (tool execution components will show the error)
		const hasToolCalls = message.content.some((c) => c.type === "toolCall");
		this.hasToolCalls = hasToolCalls;
		const failure = hasToolCalls ? undefined : assistantFailureText(message);
		if (failure !== undefined) {
			this.contentContainer.addChild(new Spacer(1));
			this.contentContainer.addChild(new Text(theme.fg("error", failure), 1, 0));
		}
	}
}
