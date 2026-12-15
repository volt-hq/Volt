import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import { getScratchDirectoryName, getScratchSessionsDirectory } from "../../../src/core/session-scratch.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";

// Plan mode could not draft notes, plans, or pull request text anywhere: write and edit were hidden.
describe("regression #1200: Plan mode writes inside the session scratch directory and nowhere else", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	async function planSession(): Promise<{ harness: Harness; directory: string; scratch: string }> {
		const harness = await createHarness();
		harnesses.push(harness);
		const directory = join(
			getScratchSessionsDirectory(harness.scratchRoot),
			getScratchDirectoryName(harness.session.sessionId),
		);
		await harness.session.setAgentMode("plan");
		return { harness, directory, scratch: join(directory, "scratch") };
	}

	async function callTools(harness: Harness, calls: Array<[string, JsonObject]>): Promise<void> {
		harness.setResponses([
			...calls.map(([name, input]) => fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" })),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("draft it");
	}

	function toolResults(harness: Harness) {
		return harness.session.messages.filter((message) => message.role === "toolResult");
	}

	it("offers write and edit and says writes are limited to the scratch directory", async () => {
		const { harness } = await planSession();

		expect(harness.session.getActiveToolNames()).toEqual(expect.arrayContaining(["write", "edit"]));
		expect(harness.session.getActiveToolNames()).not.toContain("bash");
		expect(harness.session.systemPrompt).toContain(
			"write/edit of files inside the session scratch directory only, for notes and drafts",
		);
	});

	it("creates and edits files in the scratch directory without counting them as research", async () => {
		const { harness, scratch } = await planSession();
		const note = join(scratch, "notes", "plan.md");

		await callTools(harness, [
			["write", { path: note, content: "draft one" }],
			["edit", { path: note, edits: [{ oldText: "one", newText: "two" }] }],
		]);

		expect(toolResults(harness).map((result) => result.isError)).toEqual([false, false]);
		expect(readFileSync(note, "utf8")).toBe("draft two");
		const draft = await harness.session.updatePlan({ title: "Draft", summary: "Draft.", steps: [{ text: "Step" }] });
		await callTools(harness, [
			[
				"submit_plan",
				{ planId: draft.id, expectedRevision: draft.revision, title: draft.title!, summary: draft.summary! },
			],
		]);
		const submitted = toolResults(harness).at(-1);
		expect(submitted?.isError).toBe(true);
		expect(getMessageText(submitted)).toContain("requires at least one successful read");
	});

	it("authorizes and executes scratch aliases against the same file, never a sibling", async () => {
		const { harness, directory, scratch } = await planSession();
		const path = "$VOLT_SCRATCH_DIR/notes/plan.md";
		await callTools(harness, [
			["write", { path, content: "draft one" }],
			["edit", { path, edits: [{ oldText: "one", newText: "two" }] }],
			["write", { path: "$VOLT_SCRATCH_DIR/../escape.txt", content: "outside" }],
		]);
		expect(toolResults(harness).map((result) => result.isError)).toEqual([false, false, true]);
		expect(readFileSync(join(scratch, "notes", "plan.md"), "utf8")).toBe("draft two");
		expect(existsSync(join(directory, "escape.txt"))).toBe(false);
	});

	it("blocks writes to the workspace, the output directory, and sibling directories", async () => {
		const { harness, directory, scratch } = await planSession();
		writeFileSync(join(harness.tempDir, "README.md"), "original");

		await callTools(harness, [
			["write", { path: "README.md", content: "changed" }],
			["write", { path: join(directory, "output", "x.txt"), content: "x" }],
			["write", { path: `${scratch}-sibling/x.txt`, content: "x" }],
			["write", { path: join(scratch, "..", "escape.txt"), content: "x" }],
			["edit", { path: "README.md", edits: [{ oldText: "original", newText: "changed" }] }],
		]);

		for (const result of toolResults(harness)) {
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toContain("Missing operation capabilities: workspace.write");
		}
		expect(readFileSync(join(harness.tempDir, "README.md"), "utf8")).toBe("original");
		expect(existsSync(join(directory, "output", "x.txt"))).toBe(false);
		expect(existsSync(`${scratch}-sibling`)).toBe(false);
		expect(existsSync(join(directory, "escape.txt"))).toBe(false);
	});

	it.skipIf(process.platform === "win32")(
		"blocks links in the scratch directory that lead into the workspace",
		async () => {
			const { harness, scratch } = await planSession();
			const target = join(harness.tempDir, "target.txt");
			writeFileSync(target, "original");
			mkdirSync(join(harness.tempDir, "dir"));
			symlinkSync(target, join(scratch, "file-link"));
			symlinkSync(join(harness.tempDir, "dir"), join(scratch, "dir-link"));
			linkSync(target, join(scratch, "hard-link"));

			await callTools(harness, [
				["write", { path: join(scratch, "file-link"), content: "changed" }],
				["write", { path: join(scratch, "dir-link", "new.txt"), content: "changed" }],
				["write", { path: join(scratch, "hard-link"), content: "changed" }],
				["edit", { path: join(scratch, "hard-link"), edits: [{ oldText: "original", newText: "changed" }] }],
			]);

			expect(toolResults(harness).map((result) => result.isError)).toEqual([true, true, true, true]);
			expect(readFileSync(target, "utf8")).toBe("original");
			expect(existsSync(join(harness.tempDir, "dir", "new.txt"))).toBe(false);
		},
	);

	it.skipIf(process.platform === "win32")(
		"checks the target again when the write runs, after a link replaced it",
		async () => {
			const { harness, scratch } = await planSession();
			const target = join(harness.tempDir, "target.txt");
			writeFileSync(target, "original");
			const swapped = join(scratch, "swapped.txt");
			// Runs after the capability profile authorized the call, before the tool executes.
			harness.session.registerTurnPolicy({
				beforeToolCall: () => {
					symlinkSync(target, swapped);
					return undefined;
				},
			});

			await callTools(harness, [["write", { path: "$VOLT_SCRATCH_DIR/swapped.txt", content: "changed" }]]);

			const [result] = toolResults(harness);
			expect(result.isError).toBe(true);
			expect(getMessageText(result)).toContain("Writes are limited to the session scratch directory");
			expect(readFileSync(target, "utf8")).toBe("original");
		},
	);

	it("writes anywhere again in Build mode", async () => {
		const { harness } = await planSession();
		await harness.session.setAgentMode("build");

		await callTools(harness, [["write", { path: "built.txt", content: "built" }]]);

		expect(toolResults(harness).map((result) => result.isError)).toEqual([false]);
		expect(readFileSync(join(harness.tempDir, "built.txt"), "utf8")).toBe("built");
	});
});
