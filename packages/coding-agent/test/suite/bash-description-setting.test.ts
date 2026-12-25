import { fauxAssistantMessage, fauxToolCall } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { Settings } from "../../src/core/settings-manager.ts";
import { createHarness, getMessageText, type Harness } from "./harness.ts";

describe("requireBashDescription setting", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	});

	/** The result of one bash call the model makes with `args`, in a session with `settings`. */
	async function bashResult(settings: Partial<Settings>, args: Record<string, string>) {
		const harness = await createHarness({ settings });
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("bash", args)], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("run it");
		const [result] = harness.session.messages.filter((message) => message.role === "toolResult");
		return { isError: result?.isError, text: result ? getMessageText(result) : "" };
	}

	// The harness turns the requirement off for other tests' faux calls; these leave the key out of settings as users do.
	const defaults: Partial<Settings> = { requireBashDescription: undefined };

	it("rejects a bash call without a description by default, without running it", async () => {
		const result = await bashResult(defaults, { command: "echo ran-$((20+22))" });
		expect(result.isError).toBe(true);
		expect(result.text).toContain("must have required properties description");
		expect(result.text).not.toContain("ran-42");
	});

	it("runs a bash call that gives a description by default", async () => {
		const result = await bashResult(defaults, { command: "echo ran-$((20+22))", description: "Print a marker" });
		expect(result).toEqual({ isError: false, text: expect.stringContaining("ran-42") });
	});

	it("runs a bash call without a description when the setting is false", async () => {
		const result = await bashResult({ requireBashDescription: false }, { command: "echo ran-$((20+22))" });
		expect(result).toEqual({ isError: false, text: expect.stringContaining("ran-42") });
	});
});
