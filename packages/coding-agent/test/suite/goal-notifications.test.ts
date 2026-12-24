import { type AssistantMessage, fauxAssistantMessage, fauxToolCall, type JsonObject } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachCompletionNotifications } from "../../src/core/remote/iroh/completion-notifications.ts";
import type { IrohRemotePushNotificationIntent } from "../../src/core/remote/iroh/push.ts";
import { createHostHarness } from "./host-harness.ts";

function call(name: string, input: JsonObject): AssistantMessage {
	return fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
}

describe("a phone's push for a goal it started", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	it("comes once, after the goal's last turn", async () => {
		const harness = await createHostHarness({ whenUnattached: "keep" });
		cleanups.push(() => harness.cleanup());
		const conversation = await harness.openStartup();
		const { session } = conversation;
		await session.setSessionName("Goal push");
		const delivered: Array<{ notification: IrohRemotePushNotificationIntent; reported: boolean }> = [];
		const reported = () => JSON.stringify(session.messages.at(-1)).includes("Report");
		const notifications = attachCompletionNotifications(conversation, {
			hostNodeId: "a".repeat(64),
			clientNodeId: "paired-client",
			delivery: {
				deliverNotification: async (notification) => {
					delivered.push({ notification, reported: reported() });
					return "sent";
				},
			},
		});
		cleanups.push(() => notifications.detach());
		harness.faux.setResponses([
			call("update_goal", { add: ["Outcome"] }),
			fauxAssistantMessage("One step done."),
			fauxAssistantMessage("Another step done."),
			call("update_goal", { update: [{ id: "1", status: "done", note: "Verified" }], finish: true }),
			call("report_goal_check", { gaps: [] }),
			fauxAssistantMessage("Report"),
		]);
		await session.startGoal("Complete the retry fix");
		notifications.inputAccepted();

		await vi.waitFor(() => expect(delivered).toHaveLength(1), { timeout: 5_000 });
		expect(delivered[0]).toMatchObject({ notification: { kind: "conversation_completed" }, reported: true });
		expect(session.planningState.goal?.status).toBe("complete");
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(delivered).toHaveLength(1);
	});
});
