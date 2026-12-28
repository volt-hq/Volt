/** Planning state across terminal moves, worker replacement and daemon restart (#2032). */
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { expect, vi } from "vitest";
import type { ProtocolClient } from "../../src/client/protocol-client.ts";
import type { GoalState } from "../../src/core/goal.ts";
import type { DaemonHarness } from "./daemon-harness.ts";

const WAIT = { timeout: 15_000 };

/** Follow /clear or /resume until the destination snapshot has arrived. */
export async function move(client: ProtocolClient, sessionId?: string): Promise<string> {
	const { conversation } =
		sessionId === undefined
			? await client.intent("new_session", {})
			: await client.intent("switch_session", { sessionId });
	if (conversation === undefined) throw new Error("The terminal did not move");
	if (sessionId !== undefined) expect(conversation).toBe(sessionId);
	await vi.waitFor(() => {
		expect(client.conversation).toBe(conversation);
		expect(client.moving).toBeUndefined();
	}, WAIT);
	await client.caughtUp();
	return conversation;
}

export function planningSnapshot(client: ProtocolClient) {
	const { planning, entries } = client.state;
	return { planning, ids: entries.filter((entry) => entry.type === "planning_state_change").map((entry) => entry.id) };
}

/** A response that fails and is not repeated: the goal waits a minute, and the turn does not count against it. */
export const overloaded = (): AssistantMessage =>
	fauxAssistantMessage("", {
		stopReason: "error",
		error: { kind: "overloaded", retryable: false, message: "overloaded_error" },
	});

export async function goalWithOutcome(
	harness: DaemonHarness,
	client: ProtocolClient,
	status: "incomplete" | "active" | "stopped",
): Promise<GoalState> {
	const objective = "Review the notes";
	const outcome = "Check the dates";
	const { callCount } = harness.faux.state;
	harness.faux.setResponses([
		fauxAssistantMessage(fauxToolCall("update_goal", { add: [outcome] }), { stopReason: "toolUse" }),
		// Finish the tool turn, then five unchanged turns, or pause after the tool.
		...(status === "incomplete" ? Array.from({ length: 6 }, () => fauxAssistantMessage("Reading.")) : [overloaded]),
	]);
	await client.intent("start_goal", { objective });
	if (status !== "incomplete") {
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(callCount + 2), WAIT);
		if (status === "stopped") {
			await client.waitForIdle();
			await client.intent("abort");
		}
	}
	await vi.waitFor(() => expect(client.state.planning?.goal?.status).toBe(status), WAIT);
	await client.waitForIdle();
	expect(client.state.planning).toMatchObject({
		mode: "build",
		goal: {
			id: expect.any(String),
			sessionId: client.conversation,
			objective,
			status,
			items: [{ text: outcome, status: "open" }],
			...(status === "incomplete" ? { reason: "no progress in 5 turns in a row" } : {}),
		},
	});
	return client.state.planning!.goal!;
}

export async function resumeGoal(harness: DaemonHarness, client: ProtocolClient, goal: GoalState): Promise<void> {
	const { callCount } = harness.faux.state;
	harness.faux.setResponses([overloaded]);
	await client.intent("start_goal", {});
	await vi.waitFor(() => expect(harness.faux.state.callCount).toBe(callCount + 1), WAIT);
	await client.waitForIdle();
	expect(client.state.planning?.goal).toMatchObject({
		id: goal.id,
		objective: goal.objective,
		items: goal.items,
		status: "active",
	});
}
