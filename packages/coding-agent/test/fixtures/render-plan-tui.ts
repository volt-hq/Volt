import { PRESENTATION_MAX_SERIALIZED_BYTES } from "@hansjm10/volt-protocol";
import {
	type Component,
	Container,
	createRenderFrame,
	Editor,
	isViewportTUI,
	ProcessTerminal,
	type RenderFrame,
	ScrollView,
	setKeybindings,
	Text,
	type TUI,
	TuiAltScreen,
	TuiMainScreen,
	VStack,
} from "@hansjm10/volt-tui";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import type { PlanningState, PlanPhase, PlanState } from "../../src/core/planning.ts";
import { getEditorTheme, initTheme, theme } from "../../src/core/theme/runtime.ts";
import { BUILTIN_PRESENTERS } from "../../src/core/tools/presenters.ts";
import { presentToolCall, type ToolPresentResult } from "../../src/core/ui/presentation.ts";
import { TranscriptRows } from "../../src/modes/interactive/client/transcript-rows.ts";
import { editorTopBorderLabelForState } from "../../src/modes/interactive/components/keybinding-hints.ts";
import { PlanInspectorComponent } from "../../src/modes/interactive/components/plan-inspector.ts";
import { PlanDetailsComponent, PlanStatusComponent } from "../../src/modes/interactive/components/plan-status.ts";
import { ResponsivePlanLayoutComponent } from "../../src/modes/interactive/components/responsive-plan-layout.ts";
import { ToolCallRow } from "../../src/modes/interactive/components/tool-call-row.ts";

class FixtureFooter implements Component {
	invalidate(): void {
		// Theme styling is resolved during render.
	}

	render(width: number): RenderFrame {
		const left = "workspace · main";
		const right = "fixture-model";
		return createRenderFrame([
			theme.fg("dim", left) + " ".repeat(Math.max(1, width - left.length - right.length)) + theme.fg("text", right),
		]);
	}
}

const width = process.stdout.columns || 160;
const height = process.stdout.rows || 36;
const hold = process.env.VOLT_PLAN_HOLD === "1";
const fullscreen = process.env.VOLT_TUI_MODE === "fullscreen";
initTheme(process.env.VOLT_PLAN_THEME === "light" ? "light" : "dark");
const keybindings = new KeybindingsManager();
setKeybindings(keybindings);

const requestedPhase = process.env.VOLT_PLAN_PHASE;
const phase: PlanPhase =
	requestedPhase === "draft" ||
	requestedPhase === "active" ||
	requestedPhase === "completed" ||
	requestedPhase === "handed_off"
		? requestedPhase
		: "ready";
const execution =
	phase === "active" || phase === "completed" || phase === "handed_off"
		? {
				id: "fixture-execution",
				approvedRevision: 7,
				strategy: "retain_context" as const,
				sourceSessionId: "fixture-source-session",
				targetSessionId: "fixture-target-session",
			}
		: undefined;
const plan: PlanState = {
	id: "plan-native-mode",
	revision: 7,
	phase,
	title: "Responsive Two-Pane Plan Lifecycle TUI With Readable Wrapped Content at Every Terminal Width",
	summary: [
		"**Why:** `/plan` output must stay readable at every width, without truncating authored content or changing approval semantics.",
		"",
		"**Approach**",
		"- Keep canonical planning state beside the conversation, so `PlanInspectorComponent` and `PlanDetailsComponent` show the same body.",
		"- Render **every** lifecycle phase, with `ready` waiting on the user.",
		"",
		"## Constraints",
		"1. Leave approval semantics alone.",
		"2. See the [layout notes](https://example.com/layout) for the split.",
		"",
		"| Mode | Body |",
		"| --- | --- |",
		"| regular | `render()` |",
		"| fullscreen | `getFullscreenLayout()` |",
		"",
		"```ts",
		'const phase: PlanPhase = "ready";',
		"```",
	].join("\n"),
	steps: [
		{ id: "step-1", text: "Define the `129x24` width and height contract", status: "completed" },
		{ id: "step-2", text: "Preserve branch-local planning state outside compaction", status: "completed" },
		{ id: "step-3", text: "Compose ANSI-safe conversation and inspector lines", status: "completed" },
		{ id: "step-4", text: "Keep the footer full-width below both panes", status: "completed" },
		{
			id: "step-5",
			text: "Integrate the hierarchical plan presentation",
			status: phase === "completed" || phase === "handed_off" ? "completed" : "in_progress",
			substeps: [
				{
					id: "step-5-1",
					text: "Keep working drafts compact without hiding canonical state",
					status: "completed",
					note: "Verified against exact responsive boundaries and compact fallback",
				},
				{
					id: "step-5-2",
					text: "Render grouped outcomes with `renderPlanBody`",
					detail:
						"Wrap substeps under their text in `plan-content.ts`; every `*.test.ts` file of the plan views covers a narrow and a wide width.",
					status: phase === "completed" || phase === "handed_off" ? "completed" : "in_progress",
				},
				{
					id: "step-5-3",
					text: "Collapse inactive execution groups while retaining their progress",
					status: phase === "completed" || phase === "handed_off" ? "completed" : "pending",
				},
			],
		},
		{
			id: "step-6",
			text: "Verify streaming, selectors, extension UI, images, themes, ASCII, and scrollback",
			status: phase === "completed" || phase === "handed_off" ? "completed" : "pending",
		},
		{ id: "step-7", text: "Capture narrow and wide lifecycle states", status: "pending" },
		{ id: "step-8", text: "Prepare focused release notes and review evidence", status: "pending" },
	],
	...(execution ? { execution } : {}),
};

const planning: PlanningState = { mode: phase === "draft" || phase === "ready" ? "plan" : "build", plan };
const terminal = hold ? new ProcessTerminal() : new VirtualTerminal(width, height);
const tui: TUI = fullscreen ? new TuiAltScreen(terminal) : new TuiMainScreen(terminal);
const details = new PlanDetailsComponent({
	plan,
	getTerminalRows: () => tui.terminal.rows,
	onAction: () => undefined,
	onClose: () => undefined,
	requestRender: () => tui.requestRender(),
});
const detailsContainer = new Container();
if (process.env.VOLT_PLAN_DETAILS === "1") detailsContainer.addChild(details);
const editor = new Editor(tui, getEditorTheme(), { placeholder: "Tell Volt what to change" });
if (planning.mode === "plan") editor.borderColor = theme.getPlanModeBorderColor();
const labelEditor = (planChooserFocused: boolean) =>
	editor.setTopBorderLabel(
		editorTopBorderLabelForState({
			bashMode: false,
			streaming: false,
			hasText: false,
			agentMode: planning.mode,
			planReady: phase === "ready",
			planChooserFocused,
		}),
	);
const actionMessage = new Text("", 1, 0);
let inspector: PlanInspectorComponent;
const focusEditor = () => {
	transcriptScroll.setPrimary(true);
	tui.setFocus(editor);
	labelEditor(false);
};
const toggleFocus = () => {
	if (inspector.focused) focusEditor();
	else {
		transcriptScroll.setPrimary(false);
		inspector.setFullscreenActive(fullscreen);
		tui.setFocus(inspector);
		labelEditor(true);
	}
	tui.requestRender();
};
inspector = new PlanInspectorComponent({
	planning,
	onAction: (action) => {
		actionMessage.setText(theme.fg("accent", `Selected ready action: ${action}`));
		tui.requestRender();
	},
	onReturnFocus: focusEditor,
	onToggleFocus: toggleFocus,
	requestRender: () => tui.requestRender(),
});
const status = new PlanStatusComponent(planning, { getTerminalRows: () => tui.terminal.rows });
const tool = new ToolCallRow("update_plan", tui);
const result: ToolPresentResult = {
	content: [{ type: "text", text: JSON.stringify({ mode: planning.mode, planId: plan.id, steps: plan.steps }) }],
	details: planning,
	isError: false,
	partial: false,
};
tool.update({
	presentation: presentToolCall(
		BUILTIN_PRESENTERS.tool("update_plan"),
		"update_plan",
		{
			args: {
				title: plan.title,
				summary: plan.summary,
				steps: plan.steps.map((step) => ({
					id: step.id,
					text: step.text,
					...(step.substeps
						? { substeps: step.substeps.map((substep) => ({ id: substep.id, text: substep.text })) }
						: {}),
				})),
			},
			argsComplete: true,
			state: "done",
			result,
			cwd: process.cwd(),
		},
		PRESENTATION_MAX_SERIALIZED_BYTES,
	),
	state: "done",
	isError: result.isError,
	content: result.content,
});
tool.setExpanded(process.env.VOLT_PLAN_EXPANDED === "1");

const transcript = new TranscriptRows(new Container());
transcript.addChild(
	new Text(
		theme.fg("muted", "Conversation transcript remains available while planning state stays accessible."),
		1,
		0,
	),
);
if (process.env.VOLT_PLAN_SCENARIO === "tools") transcript.addChild(tool);
if (process.env.VOLT_PLAN_SCENARIO === "scrollback") {
	transcript.addChild(
		new Text(Array.from({ length: 40 }, (_, index) => `Conversation history row ${index + 1}`).join("\n"), 1, 0),
	);
}
const streamingText = new Text("Assistant stream: chunk 1", 1, 0);
if (process.env.VOLT_PLAN_STREAM === "1") transcript.addChild(streamingText);
const statusContainer = new Container();
// Plan Details replaces the status strip while it shows, as in the TUI.
if (process.env.VOLT_PLAN_DETAILS !== "1") statusContainer.addChild(status);
const editorContainer = new Container();
editorContainer.addChild(actionMessage);
editorContainer.addChild(editor);
const footer = new FixtureFooter();
const transcriptScroll = new ScrollView(transcript, { follow: "end", primary: true });
let layout: ResponsivePlanLayoutComponent;
// Fullscreen Plan Details takes the transcript's place, as in the TUI.
const showsDetails = process.env.VOLT_PLAN_DETAILS === "1";
details.setFullscreenActive(fullscreen);
const fullscreenConversation = new VStack([
	{
		component: showsDetails ? details.getFullscreenLayout() : transcriptScroll,
		basis: 0,
		grow: 1,
		shrink: 1,
		minSize: 0,
	},
	{
		component: statusContainer,
		shrink: 2,
		minSize: 0,
		visible: () => !layout.isTerminalSplit(),
	},
	{ component: editorContainer, shrink: 1, minSize: 1 },
]);
layout = new ResponsivePlanLayoutComponent({
	planning,
	transcript,
	controlComponents: [editorContainer],
	compactComponents: [statusContainer, detailsContainer, editorContainer],
	fullscreenConversation,
	inspector,
	footer,
	getTerminalColumns: () => tui.terminal.columns,
	getTerminalRows: () => tui.terminal.rows,
	onSplitChange: () => undefined,
});
if (tui instanceof TuiMainScreen) tui.setScrollback(layout);

tui.addChild(layout);
if (isViewportTUI(tui)) tui.setLayoutRoot(layout.getFullscreenLayout());
if (process.env.VOLT_PLAN_FOCUSED === "1") {
	transcriptScroll.setPrimary(false);
	inspector.setFullscreenActive(fullscreen);
	tui.setFocus(inspector);
	labelEditor(true);
} else {
	tui.setFocus(editor);
	labelEditor(false);
}
tui.addInputListener((data) => {
	if (!keybindings.matches(data, "app.plan.togglePane")) return undefined;
	toggleFocus();
	return { consume: true };
});

tui.start();
if (hold) {
	let streamChunk = 1;
	const streamTimer =
		process.env.VOLT_PLAN_STREAM === "1"
			? setInterval(() => {
					streamChunk += 1;
					streamingText.setText(`Assistant stream: chunk ${streamChunk}`);
					tui.requestRender();
				}, 1000)
			: undefined;
	process.on("SIGTERM", () => {
		if (streamTimer) clearInterval(streamTimer);
		tui.stop({ preserveScreen: true });
		process.exit(0);
	});
} else {
	if (!(terminal instanceof VirtualTerminal)) throw new Error("Expected virtual terminal");
	await terminal.waitForRender();
	const output = terminal.getViewport().map((line) => `${line}\u001b[0m`);
	tui.stop({ preserveScreen: true });
	process.stdout.write(`\u001b[2J${output.map((line, index) => `\u001b[${index + 1};1H${line}`).join("")}`);
}
