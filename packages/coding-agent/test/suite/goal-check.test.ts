import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	type JsonObject,
} from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { createAgentSession } from "../../src/core/sdk.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createAgentSessionTestControl } from "../agent-session-test-control.ts";
import { createTestResourceLoader } from "../utilities.ts";
import { createFauxModelRegistry, createHarness, getMessageText, type Harness } from "./harness.ts";

function call(name: string, input: JsonObject): AssistantMessage {
	return fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
}

const finish = () =>
	call("update_goal", { update: [{ id: "1", status: "done", note: "The test passes" }], finish: true });

describe("a goal's final check", () => {
	const cleanups: Array<() => Promise<void>> = [];
	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	});

	/** A session as the SDK creates it, which brings the checker, over the harness's faux provider. */
	async function open(): Promise<{ harness: Harness; session: AgentSession }> {
		const harness = await createHarness();
		cleanups.push(() => harness.cleanup());
		const { session } = await createAgentSession({
			cwd: harness.tempDir,
			agentDir: harness.tempDir,
			authStorage: harness.authStorage,
			modelRegistry: createFauxModelRegistry(harness),
			settingsManager: harness.settingsManager,
			model: harness.getModel(),
			sessionManager: SessionManager.inMemory(harness.tempDir),
			resourceLoader: {
				...createTestResourceLoader(),
				getAgentsFiles: () => ({ agentsFiles: [{ path: "AGENTS.md", content: "Project rule 7" }] }),
			},
			disableMcp: true,
		});
		cleanups.push(async () => {
			session.dispose();
			await session.waitForClosed();
		});
		await session.setSessionName("Goal check tests");
		return { harness, session };
	}

	/** Answer requests in order, recording the ones the checker sends. */
	function script(harness: Harness, responses: AssistantMessage[]): Context[] {
		const checks: Context[] = [];
		harness.setResponses(
			responses.map(
				(response): FauxResponseStep =>
					(context) => {
						if (context.tools?.some((tool) => tool.name === "report_goal_check")) checks.push(context);
						return response;
					},
			),
		);
		return checks;
	}

	it("reads the workspace in a separate session and completes the goal", async () => {
		const { harness, session } = await open();
		writeFileSync(join(harness.tempDir, "retry.txt"), "count = 0");
		await createAgentSessionTestControl(session).planning.startGoal("Complete the retry fix");
		const checks = script(harness, [
			call("bash", { command: "cat retry.txt" }),
			call("bash", { command: "exit 3" }),
			call("update_goal", { add: ["A success resets the count"], assumptions: ["The limit stays at 6"] }),
			finish(),
			call("read", { path: "retry.txt" }),
			call("report_goal_check", { gaps: [] }),
			fauxAssistantMessage("Done and verified."),
		]);
		await session.prompt("Private conversation text");

		expect(session.planningState.goal).toMatchObject({ status: "complete", checks: 0 });
		expect(harness.getPendingResponseCount()).toBe(0);
		expect(checks).toHaveLength(2);
		expect(checks[0]!.tools!.map((tool) => tool.name).sort()).toEqual([
			"find",
			"grep",
			"inspect",
			"ls",
			"read",
			"report_goal_check",
		]);
		expect(checks[0]!.systemPrompt).toContain("Project rule 7");
		const request = checks[0]!.messages.map(getMessageText).join("\n");
		for (const text of [
			"Complete the retry fix",
			"A success resets the count",
			"The test passes",
			"The limit stays at 6",
			"ok: cat retry.txt",
			"failed: exit 3",
		]) {
			expect(request).toContain(text);
		}
		expect(request).not.toContain("Private conversation text");
		expect(getMessageText(checks[1]!.messages.at(-1))).toContain("count = 0");
	});

	it("returns the gaps to the goal, which fixes them and finishes", async () => {
		const { harness, session } = await open();
		await createAgentSessionTestControl(session).planning.startGoal("Complete the retry fix");
		const checks = script(harness, [
			call("update_goal", { add: ["A success resets the count"] }),
			finish(),
			call("report_goal_check", {
				gaps: [
					{ outcomeId: "1", reason: "The test is skipped" },
					{ outcomeId: "99", reason: "The docs still say 3" },
				],
			}),
			call("update_goal", {
				update: [
					{ id: "1", status: "done", note: "Unskipped; it passes" },
					{ id: "2", status: "done", note: "Docs say 6" },
				],
				finish: true,
			}),
			call("report_goal_check", { gaps: [] }),
			fauxAssistantMessage("Done."),
		]);
		await session.prompt("Go");

		expect(checks).toHaveLength(2);
		expect(session.planningState.goal).toMatchObject({
			status: "complete",
			checks: 1,
			items: [
				{ id: "1", status: "done", note: "Unskipped; it passes" },
				{ id: "2", text: "The docs still say 3", status: "done" },
			],
		});
	});

	it("asks once more for a missing report, then leaves the goal active", async () => {
		const { harness, session } = await open();
		await createAgentSessionTestControl(session).planning.startGoal("Complete the retry fix");
		await session.updateGoal({ add: ["Outcome"] }, undefined, () => {});
		const checks = script(harness, [fauxAssistantMessage("Looks good"), fauxAssistantMessage("Still good")]);
		await expect(
			session.updateGoal(
				{ update: [{ id: "1", status: "done", note: "Verified" }], finish: true },
				undefined,
				() => {},
			),
		).rejects.toThrow("returned no report");
		expect(checks).toHaveLength(2);
		expect(session.planningState.goal).toMatchObject({ status: "active", checks: 0 });
	});

	it("stops when the goal's run is aborted", async () => {
		const { harness, session } = await open();
		await createAgentSessionTestControl(session).planning.startGoal("Complete the retry fix");
		await session.updateGoal({ add: ["Outcome"] }, undefined, () => {});
		const controller = new AbortController();
		harness.setResponses([
			() => {
				controller.abort(new Error("stopped"));
				return fauxAssistantMessage("Never mind");
			},
		]);
		await expect(
			session.updateGoal(
				{ update: [{ id: "1", status: "done", note: "Verified" }], finish: true },
				controller.signal,
				() => {},
			),
		).rejects.toThrow("stopped");
		expect(session.planningState.goal).toMatchObject({ status: "active", checks: 0 });
	});
});
