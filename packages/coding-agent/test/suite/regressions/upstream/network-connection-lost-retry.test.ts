// Upstream Pi regression: https://github.com/earendil-works/pi/issues/3317

import { classifyProviderError, fauxAssistantMessage } from "@hansjm10/volt-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, getAssistantTexts, type Harness } from "../../harness.ts";

describe("issue #3317 network connection lost retry", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) {
			await harnesses.pop()?.cleanup();
		}
	});

	it("classifies transport connection-loss errors as retryable network failures and retries to recovery", async () => {
		const transportError = Object.assign(new Error("Network connection lost."), { code: "ECONNRESET" });
		const classified = classifyProviderError(transportError);
		expect(classified).toEqual({
			kind: "network",
			retryable: true,
			message: "Network connection lost.",
		});

		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", error: classified }),
			fauxAssistantMessage("recovered after reconnect"),
		]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(2);
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.errorMessage)).toEqual([
			"Network connection lost.",
		]);
		expect(harness.eventsOfType("auto_retry_end").map((event) => event.success)).toEqual([true]);
		expect(getAssistantTexts(harness)).toContain("recovered after reconnect");
	});

	it("does not retry non-retryable auth failures", async () => {
		const authError = classifyProviderError(Object.assign(new Error("Unauthorized"), { status: 401 }));
		expect(authError.retryable).toBe(false);

		const harness = await createHarness({
			settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 } },
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", error: authError }),
			fauxAssistantMessage("should not be reached"),
		]);

		await harness.session.prompt("test");

		expect(harness.faux.state.callCount).toBe(1);
		expect(harness.eventsOfType("auto_retry_start")).toEqual([]);
	});
});
