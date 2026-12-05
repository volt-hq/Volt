// Upstream Pi regression: https://github.com/earendil-works/pi/issues/3686

import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../../src/index.ts";
import { createHarness, type Harness } from "../../harness.ts";

describe("regression #3686: session name changes emit an event", () => {
	const harnesses: Harness[] = [];

	afterEach(async () => {
		while (harnesses.length > 0) {
			await harnesses.pop()?.cleanup();
		}
	});

	it("emits session_info_changed when AgentSession.setSessionName is called", async () => {
		const harness = await createHarness();
		harnesses.push(harness);

		await harness.session.setSessionName("hello world");

		expect(harness.sessionManager.getSessionName()).toBe("hello world");
		expect(harness.eventsOfType("session_info_changed").map((event) => event.name)).toEqual(["hello world"]);
	});

	it("emits session_info_changed when an extension calls volt.setSessionName", async () => {
		let api: ExtensionAPI | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(volt) => {
					api = volt;
				},
			],
		});
		harnesses.push(harness);

		await api?.setSessionName("from extension");

		expect(harness.sessionManager.getSessionName()).toBe("from extension");
		expect(harness.eventsOfType("session_info_changed").map((event) => event.name)).toEqual(["from extension"]);
	});
});
