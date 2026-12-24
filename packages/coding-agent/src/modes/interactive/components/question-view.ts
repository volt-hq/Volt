import { type Component, createRenderFrame, ScrollView, truncateToWidth, VStack } from "@hansjm10/volt-tui";
import { theme } from "../../../core/theme/runtime.ts";
import { primaryKeyText } from "./keybinding-hints.ts";

/**
 * A question in fullscreen mode. One taller than the terminal opens at its
 * end, where its answers are, and scrolls; a row above it says how much text
 * is hidden there.
 */
export class QuestionView extends VStack {
	private readonly scrollView: ScrollView;

	constructor(question: Component) {
		const scrollView = new ScrollView(question, { follow: "end", primary: true });
		const hiddenAbove: Component = {
			invalidate: () => {},
			render: (width) => {
				if (scrollView.scrollTop === 0) return createRenderFrame([]);
				const hint = ` ↑ ${scrollView.scrollTop} more · ${primaryKeyText("tui.altScreen.pageUp")} scroll`;
				return createRenderFrame([truncateToWidth(theme.fg("muted", hint), width)]);
			},
		};
		super([
			{ component: hiddenAbove, shrink: 0 },
			{ component: scrollView, grow: 1, shrink: 1, minSize: 0 },
		]);
		this.scrollView = scrollView;
	}

	/** Scroll back to the end of the question, where its answers are. */
	showAnswers(): void {
		this.scrollView.scrollToEnd();
	}
}
