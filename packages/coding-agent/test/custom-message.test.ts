import type { JsonValue } from "@hansjm10/volt-ai";
import type { WorkNoticeDetails } from "@hansjm10/volt-protocol";
import { type Container, getKeybindings, setKeybindings, visibleWidth } from "@hansjm10/volt-tui";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { CustomMessage } from "../src/core/messages.ts";
import { createPlanExecutionMessage, type PlanState } from "../src/core/planning.ts";
import { SessionPresenters } from "../src/core/session/presenters.ts";
import { initTheme } from "../src/core/theme/runtime.ts";
import { workNoticeOwnText } from "../src/core/ui/message-presenters.ts";
import { HOST_UI_POLICY } from "../src/core/ui/presentation.ts";
import type { PresentedMessageComponent } from "../src/modes/interactive/components/presented-message.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createTuiHarness, waitForScreen } from "./suite/tui-harness.ts";
import { presentedMessage } from "./utilities/test-presenters.ts";

const reviewSummary = [
	"**Review · PR #346 · eec0db3c22ef**",
	"No verified P0-P2 findings in the selected change.",
	"",
	"Static review only. This review did not run tests or runtime checks.",
	"Model-reported limits are recorded in details.",
].join("\n");
const retainedFiles = Array.from({ length: 33 }, (_, index) => `src/retained-file-${index}.ts`);
const retainedHunks = Array.from({ length: 56 }, (_, index) => `retained-hunk-${index}`);
const fullReport = [
	"# Full public review report",
	"",
	"## Coverage evidence",
	"",
	...retainedFiles.map((file) => `- ${file}`),
	...retainedHunks.map((hunk) => `- ${hunk}`),
	"",
	"Model-reported limits: discovery: 2; verification: 1.",
	"",
	"Ask which findings to fix before editing files.",
].join("\n");

function createReviewMessage(): CustomMessage {
	return {
		role: "custom",
		customType: "review",
		content: fullReport,
		display: true,
		details: { summary: reviewSummary, target: "PR #346", completionStatus: "complete", findings: [] },
		timestamp: 0,
	};
}

const previousKeybindings = getKeybindings();
beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});
afterEach(() => {
	setKeybindings(previousKeybindings);
});

const draw = presentedMessage;

describe("custom messages in the transcript", () => {
	test("draws a message without a presenter as a quiet labeled transcript entry", () => {
		const component = draw({
			role: "custom",
			customType: "session",
			content: "Context compacted",
			display: true,
			timestamp: 0,
		});

		const lines = component.render(40).lines.map(stripAnsi);
		expect(lines).toHaveLength(3);
		expect(lines[1]).toContain("session");
		expect(lines[2]).toContain("Context compacted");
	});

	test.each(["edit", "write"])("shows a late %s recovery on one row without the model's attribution", (trigger) => {
		const path = "packages/coding-agent/test/first-time-setup.test.ts";
		const toolCallId = `call_${"a".repeat(80)}|fc_123`;
		const report = `${path.replaceAll("/", "\\")}: 1 diagnostic present before this edit no longer reported (fresh snapshot; not a build check).`;
		const content = `Late diagnostics for ${trigger} of ${path} (tool call ${toolCallId}):\n${report}`;
		const message: CustomMessage = {
			role: "custom",
			customType: "lsp_diagnostics",
			content,
			display: true,
			details: { path, trigger, toolCallId, operationId: "op-1" },
			timestamp: 0,
		};
		const component = draw(message);
		const collapsed = component.render(80).lines.map(stripAnsi);
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0]).toContain("first-time-setup.test.ts");
		expect(collapsed[0]).toContain("1 cleared");
		expect(collapsed[0]).not.toMatch(/lsp_diagnostics|tool call|Late diagnostics|snapshot|build check|call_aaa/);
		const narrow = component.render(32).lines;
		expect(narrow).toHaveLength(1);
		expect(visibleWidth(narrow[0]!)).toBeLessThanOrEqual(32);
		expect(stripAnsi(narrow[0]!)).toContain("1 cleared");
		component.setExpanded(true);
		const expanded = component.render(160).lines.map(stripAnsi).join("\n");
		expect(expanded).toContain(report);
		expect(expanded).not.toMatch(/tool call|Late diagnostics|call_aaa/);
		component.setExpanded(false);
		expect(component.render(80).lines.map(stripAnsi)).toEqual(collapsed);
		expect(message.content).toBe(content);
		component.dispose();
	});

	test("leads with the actual finding even when a cross-file report starts with a recovery", () => {
		const report = [
			"src/a.ts: 2 previously reported diagnostics no longer reported (fresh snapshot; not a build check).",
			"Newly failing in other open files:",
			"Best-effort diagnostics (unversioned; freshness: unverified):",
			"src/b.ts(7,2): error: Unknown **name** [ts 2304]",
			"src/b.ts(9,1): warning: Unused variable",
		];
		const component = draw({
			role: "custom",
			customType: "lsp_diagnostics",
			content: `Late diagnostics for edit of src/a.ts (tool call call_1):\n${report.join("\n")}`,
			details: { trigger: "edit", path: "src/a.ts", toolCallId: "call_1" },
			display: true,
			timestamp: 0,
		});
		const collapsed = component.render(120).lines.map(stripAnsi);
		expect(collapsed).toHaveLength(1);
		expect(collapsed[0]).toContain("error +1 more");
		expect(collapsed[0]).toContain("b.ts:7:2");
		expect(collapsed[0]).toContain("Unknown **name**");
		expect(collapsed[0]).toContain("unverified");
		expect(collapsed[0]).not.toMatch(/call_1|Late diagnostics|no longer reported/);
		component.setExpanded(true);
		const expanded = component.render(120).lines.map(stripAnsi).join("\n");
		for (const line of report) expect(expanded).toContain(line);
		component.dispose();
	});

	test.each(["regular", "fullscreen"] as const)("groups late reports and expands them in %s mode", async (tuiMode) => {
		const harness = await createTuiHarness({
			globalSettings: { theme: "dark", quietStartup: true, lsp: { enabled: false } },
		});
		try {
			for (const path of ["src/a.ts", "src/b.ts"]) {
				const toolCallId = `call_${path}`;
				await harness.startup.session.sessionWriter.appendCustomMessageEntry(
					"lsp_diagnostics",
					`Late diagnostics for edit of ${path} (tool call ${toolCallId}):\nNew diagnostics (fresh):\n${path}(1,2): error: Missing name`,
					true,
					{ path, toolCallId, trigger: "edit" },
				);
			}
			const tui = await harness.startMode({ tuiMode, columns: 80, rows: 24 });
			const collapsed = await waitForScreen(tui, "a.ts:1:2", "b.ts:1:2");
			expect(collapsed).toMatch(
				/a\.ts:1:2 · Missing name *\n +lsp error · b\.ts:1:2 · Missing name ctrl\+o to expand/,
			);
			expect(collapsed).not.toMatch(/lsp_diagnostics|tool call|Late diagnostics|New diagnostics/);
			tui.terminal.sendInput("\x0f");
			const expanded = await waitForScreen(tui, "src/a.ts(1,2)", "src/b.ts(1,2)");
			expect(expanded).toContain("New diagnostics (fresh):");
			expect(expanded).not.toContain("tool call");
		} finally {
			await harness.cleanup();
		}
	});

	test.each([80, 40])("presents a compact review without overflowing %s columns", (width) => {
		const message = createReviewMessage();
		const component = draw(message);
		const frame = component.render(width);
		const lines = frame.lines.map(stripAnsi);
		const text = lines.join(" ").replace(/\s+/g, " ");

		if (width === 80) expect(lines.length).toBeLessThanOrEqual(10);
		expect(frame.lines.every((line) => visibleWidth(line) <= width)).toBe(true);
		expect(frame.images).toEqual([]);
		expect(text).toContain("Review · PR #346 · eec0db3c22ef");
		expect(text).toContain("No verified P0-P2 findings in the selected change.");
		expect(text).toContain("Static review only. This review did not run tests or runtime checks.");
		expect(text).toContain("Model-reported limits are recorded in details.");
		expect(text).toContain("ctrl+o to expand");
		expect(text).not.toContain("Coverage evidence");
		expect(text).not.toContain("retained-file-");
		expect(text).not.toContain("retained-hunk-");
		expect(text).not.toContain("Ask which findings to fix");
		expect(message.content).toBe(fullReport);
	});

	test.each([80, 40])("expands all public content and recollapses at %s columns", (width) => {
		const component = draw(createReviewMessage());
		const collapsed = component.render(width).lines.map(stripAnsi);

		component.setExpanded(true);
		const lines = component.render(width).lines.map(stripAnsi);
		const text = lines.join(" ").replace(/\s+/g, " ");
		expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
		expect(text).toContain("Full public review report");
		for (const evidence of [...retainedFiles, ...retainedHunks]) expect(text).toContain(evidence);
		expect(text).toContain("Model-reported limits: discovery: 2; verification: 1.");
		expect(text).toContain("Ask which findings to fix before editing files.");
		expect(text).not.toContain("No verified P0-P2 findings");

		component.setExpanded(false);
		expect(component.render(width).lines.map(stripAnsi)).toEqual(collapsed);
		component.invalidate();
		expect(component.render(width).lines.map(stripAnsi)).toEqual(collapsed);
	});

	test("presents a review restored from serialized metadata as the original", () => {
		const message = createReviewMessage();
		const restored = JSON.parse(JSON.stringify(message)) as CustomMessage;
		const original = draw(message);
		const reconstructed = draw(restored);
		expect(reconstructed.render(80)).toEqual(original.render(80));
		original.setExpanded(true);
		reconstructed.setExpanded(true);
		expect(reconstructed.render(80)).toEqual(original.render(80));
	});

	test("keeps a review a host message: an extension's presenter for its type is refused", () => {
		const presenters = new SessionPresenters({
			tool: () => undefined,
			message: () => ({ present: () => ({ body: [{ type: "text", text: "restyled" }] }), extensionId: "styler" }),
			ownsWork: () => false,
		});
		expect(presenters.message("review")?.policy).toEqual(HOST_UI_POLICY);
		expect(presenters.message("work_notice")?.policy).toEqual(HOST_UI_POLICY);
		expect(presenters.message("subagent_recovery")).toBeUndefined();
		expect(presenters.message("volt-plan-execution")?.policy).toEqual(HOST_UI_POLICY);
		expect(presenters.message("deploy-note")?.policy).toMatchObject({ owner: "extension", extensionId: "styler" });
	});

	const invalidReviewMetadata: (JsonValue | undefined)[] = [
		undefined,
		null,
		"not metadata",
		false,
		[],
		{},
		{ summary: 42 },
		{ summary: null },
		{ summary: [] },
	];
	test.each(invalidReviewMetadata)("presents a review with invalid metadata as its text: %j", (details) => {
		const component = draw({
			...createReviewMessage(),
			content: "Ordinary review content",
			details,
		});
		const collapsed = component.render(40).lines.map(stripAnsi);
		expect(collapsed).toHaveLength(3);
		expect(collapsed[1]).toContain("review");
		expect(collapsed[2]).toContain("Ordinary review content");
		component.setExpanded(true);
		expect(component.render(40).lines.map(stripAnsi)).toEqual(collapsed);
	});

	test("does not use summary metadata for other custom message types", () => {
		const component = draw({
			...createReviewMessage(),
			customType: "session",
			content: [
				{ type: "text", text: "First text part" },
				{ type: "image", mimeType: "image/png", data: "AAAA" },
				{ type: "text", text: "Second text part" },
			],
		});
		const collapsed = component.render(40).lines.map(stripAnsi);
		const text = collapsed.join("\n");
		expect(text).toContain("session");
		expect(text).toContain("First text part");
		expect(text).toContain("Second text part");
		expect(text).not.toContain("Review · PR");
		expect(text).not.toContain("to expand");
		component.setExpanded(true);
		expect(component.render(40).lines.map(stripAnsi)).toEqual(collapsed);
	});

	test("uses an empty string summary without showing full content by default", () => {
		const component = draw({ ...createReviewMessage(), details: { summary: "" } });
		const text = component.render(80).lines.map(stripAnsi).join("\n");
		expect(text).not.toContain("Full public review report");
		expect(text).toContain("ctrl+o to expand");
	});

	test("resolves current configured expansion keys when rebuilding", () => {
		const keybindings = new KeybindingsManager({ "app.tools.expand": ["ctrl+shift+x", "f8"] });
		setKeybindings(keybindings);
		const component = draw(createReviewMessage());
		expect(component.render(80).lines.map(stripAnsi).join("\n")).toContain("ctrl+shift+x/f8 to expand");

		keybindings.setUserBindings({ "app.tools.expand": "f6" });
		component.invalidate();
		const rebuilt = component.render(80).lines.map(stripAnsi).join("\n");
		expect(rebuilt).toContain("f6 to expand");
		expect(rebuilt).not.toContain("ctrl+o");
		expect(rebuilt).not.toContain("ctrl+shift+x");
	});

	test("presents a plan execution as the approved plan, not the model's instructions and ids", () => {
		const plan: PlanState = {
			id: "plan-7f40940c",
			revision: 3,
			phase: "active",
			title: "Append gamma to notes.txt",
			summary: "Append `gamma` as the last line of notes.txt.",
			steps: [
				{
					id: "outcome-be2a0e3a",
					text: "notes.txt ends with gamma",
					status: "pending",
					substeps: [
						{ id: "task-4661a044", text: "Append gamma after beta", status: "pending" },
						{ id: "task-a781bffb", text: "Verify notes.txt", status: "pending" },
					],
				},
			],
			execution: {
				id: "execution-1",
				approvedRevision: 2,
				strategy: "retain_context",
				sourceSessionId: "session-1",
				targetSessionId: "session-1",
			},
		};
		// As the log holds it: JSON data.
		const logged = (input: ReturnType<typeof createPlanExecutionMessage>) =>
			JSON.parse(JSON.stringify({ role: "custom", ...input, timestamp: 0 })) as CustomMessage;
		const message = createPlanExecutionMessage(plan);
		const component = draw(logged(message));
		const internals = ["TRUSTED HOST", "(id:", "plan-7f40940c", "task-4661a044", "update_plan_progress"];

		const collapsed = component.render(80).lines.map(stripAnsi).join("\n");
		expect(collapsed).toContain("execute plan · Append gamma to notes.txt");
		expect(collapsed).toContain("APPROVED · executing · 1 outcome · 2 tasks");
		expect(collapsed).toContain("ctrl+o to expand");
		expect(collapsed).not.toContain("volt-plan-execution");
		for (const internal of internals) expect(collapsed).not.toContain(internal);

		component.setExpanded(true);
		const expanded = component.render(80).lines.map(stripAnsi).join("\n");
		expect(expanded).toContain("Append gamma after beta");
		expect(expanded).toContain("Verify notes.txt");
		for (const internal of internals) expect(expanded).not.toContain(internal);
		// The model still receives the full instructions and checkpoint.
		expect(message.content).toContain("(id: task-4661a044)");

		// A plan executed in a new session says so.
		const handedOff = createPlanExecutionMessage({
			...plan,
			execution: { ...plan.execution!, strategy: "new_session", targetSessionId: "session-2" },
		});
		expect(draw(logged(handedOff)).render(80).lines.map(stripAnsi).join("\n")).toContain(
			"APPROVED · executing in a new session",
		);

		// Without the plan in its details, only the text's first line shows.
		const bare = draw({
			role: "custom",
			customType: message.customType,
			content: message.content,
			display: true,
			timestamp: 0,
		})
			.render(80)
			.lines.map(stripAnsi)
			.join("\n");
		expect(bare).toContain("Execute the approved plan: Append gamma to notes.txt");
		for (const internal of internals) expect(bare).not.toContain(internal);
	});

	test("presents a work notice: the line naming the work literal, the kind's own text as Markdown", () => {
		const details = {
			workId: "ext-1",
			kind: "ext:swarm-review/run",
			title: "Swarm **review**",
			outcome: "completed",
			summary: "2 findings",
		};
		const heading = "Swarm **review** (ext:swarm-review/run ext-1) completed.";
		const notice = (content: string, noticeDetails: JsonValue | undefined = details) =>
			draw({
				role: "custom",
				customType: "work_notice",
				content,
				display: true,
				...(noticeDetails === undefined ? {} : { details: noticeDetails }),
				timestamp: 0,
			});
		const text = (component: PresentedMessageComponent) => component.render(80).lines.map(stripAnsi).join("\n");

		const plain = text(notice(`${heading}\n2 findings`));
		expect(plain).toContain("Swarm **review** (ext:swarm-review/run ext-1) completed.");
		expect(plain).toContain("2 findings");
		expect(workNoticeOwnText(`${heading}\n2 findings`, details as WorkNoticeDetails)).toBeUndefined();

		const own = `${heading}\n## Findings\n- **High:** token leak`;
		expect(workNoticeOwnText(own, details as WorkNoticeDetails)).toBe("## Findings\n- **High:** token leak");
		const rendered = text(notice(own));
		// The heading names the work as data; the kind's text is Markdown.
		expect(rendered).toContain("Swarm **review** (ext:swarm-review/run ext-1) completed.");
		expect(rendered).toContain("High: token leak");
		expect(rendered).not.toContain("**High:**");
		expect(rendered).not.toContain("## Findings");

		// The kind's text loses terminal controls before it renders.
		const escaped = notice(`${heading}\nReport \x1b[31mred\x1b[0m done \x07`);
		expect(escaped.render(80).lines.join("\n")).not.toMatch(/\x1b\[31m|\x07/);
		expect(text(escaped)).toContain("Report red done");

		// A notice whose text does not start with its heading stays literal.
		expect(text(notice("**not** the heading"))).toContain("**not** the heading");
		expect(text(notice("**literal**", undefined))).toContain("**literal**");
	});

	test.each(["regular", "fullscreen"] as const)(
		"retains review metadata and global expansion through %s transcript reconstruction",
		async (tuiMode) => {
			const message = createReviewMessage();
			const harness = await createTuiHarness({
				globalSettings: { theme: "dark", quietStartup: true, lsp: { enabled: false } },
			});
			try {
				await harness.startup.session.sessionWriter.appendCustomMessageEntry(
					message.customType,
					message.content,
					message.display,
					message.details,
				);
				const tui = await harness.startMode({ tuiMode, columns: 80, rows: 24 });
				const access = tui.mode as unknown as {
					chatContainer: Container;
					transcript: { rebuild(): void };
					setToolsExpanded(expanded: boolean): void;
				};
				const chat = () => access.chatContainer.render(80).lines.map(stripAnsi);
				await tui.terminal.waitForRender();
				expect(tui.screen()).toContain("Review · PR #346");
				expect(tui.screen()).not.toContain("Coverage evidence");
				const collapsed = chat();
				expect(collapsed.length).toBeLessThanOrEqual(10);

				access.setToolsExpanded(true);
				const expanded = chat();
				expect(expanded.join("\n")).toContain(retainedHunks.at(-1));
				access.transcript.rebuild();
				expect(chat()).toEqual(expanded);

				access.setToolsExpanded(false);
				access.transcript.rebuild();
				expect(chat()).toEqual(collapsed);
				tui.ui.requestRender();
				await tui.terminal.waitForRender();
				expect(tui.screen()).toContain("ctrl+o to expand");
				expect(tui.screen()).not.toContain("Coverage evidence");
			} finally {
				await harness.cleanup();
			}
		},
	);
});
